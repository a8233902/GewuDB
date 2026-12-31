import { readFileSync, statSync, createReadStream, existsSync, openSync, readSync, closeSync } from 'node:fs'
import { IMPORT_LIMITS, assertImportShape, neutralizeSpreadsheetFormula, binaryText } from '../../shared/security'
import { dedupeColumnNames, unionColumns, wallClockString } from '../../shared/batchM'

/**
 * 表格类文件的统一读写：xlsx / xls / csv / json / tsv / xml。
 * 导入、导出、字段映射预检都走这里，保证格式支持一致。
 *
 * 空串与 NULL 的往返约定（各格式一致区分）：
 * - CSV / TSV：NULL = 不带引号的空字段，空串 = 带引号的 `""`
 * - XML：NULL = `<col name="x" nil="true"></col>`，空串 = `<col name="x"></col>`
 * - JSON / XLSX：原生区分（null vs "" / 空单元格 vs 空串单元格）
 */

const toArray = <T,>(v: any): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])

/* ================= 文本编码识别（E-05） =================
 * 旧实现 CSV/TSV 固定按 UTF-8 读，中文 Windows 导出的 GBK/GB18030 文件会整列乱码。
 * 这里先看 BOM，再校验是否为合法 UTF-8；不合法就按 GB18030（兼容 GBK/GB2312）解码。
 */
type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'

function bomEncoding(buf: Buffer): TextEncoding | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8'
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le'
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be'
  return null
}

/** 同步解码文本缓冲：BOM 优先，其次严格 UTF-8，失败回退 GB18030 */
function decodeTextBuffer(buf: Buffer): string {
  const bom = bomEncoding(buf)
  if (bom) return new TextDecoder(bom).decode(buf)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return new TextDecoder('gb18030').decode(buf) }
}

/** 流式识别文件编码：扫描全文判断是否合法 UTF-8（GBK 字节几乎必然非法），不靠抽样猜 */
function sniffTextEncoding(filePath: string): TextEncoding {
  const head = Buffer.alloc(4)
  const fd = openSync(filePath, 'r')
  try {
    const n = readSync(fd, head, 0, 4, 0)
    const bom = bomEncoding(head.subarray(0, n))
    if (bom) return bom
  } finally { closeSync(fd) }
  const dec = new TextDecoder('utf-8', { fatal: true })
  const fd2 = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(64 * 1024)
    let pos = 0
    for (;;) {
      const n = readSync(fd2, buf, 0, buf.length, pos)
      if (!n) break
      pos += n
      try { dec.decode(buf.subarray(0, n), { stream: true }) } catch { return 'gb18030' }
    }
    try { dec.decode() } catch { return 'gb18030' }
  } finally { closeSync(fd2) }
  return 'utf-8'
}

/** 读取表格文件为行对象数组（首行为列名） */
export function assertImportFileSize(filePath: string): void {
  const size = statSync(filePath).size
  if (size > IMPORT_LIMITS.fileBytes) throw new Error(`导入文件超过上限 ${Math.round(IMPORT_LIMITS.fileBytes / 1024 / 1024)} MB`)
}
/** 同步读取（小文件/测试用）；大文件导入走 readTableFileAsync，避免整文件同步解析冻结主进程（P2-2） */
export function readTableFile(filePath: string): Array<Record<string, any>> {
  assertImportFileSize(filePath)
  const ext = (filePath.toLowerCase().split('.').pop() || '') as string
  if (ext === 'json') {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rows) ? parsed.rows : []); assertImportShape(rows); return rows
  }
  if (ext === 'tsv' || ext === 'txt') {
    const rows = parseDelimited(decodeTextBuffer(readFileSync(filePath)), '\t'); assertImportShape(rows); return rows
  }
  if (ext === 'xml') {
    const rows = readXml(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); assertImportShape(rows); return rows
  }
  if (ext === 'csv') {
    // 自写 RFC 4180 解析：xlsx 库会把带引号的空串 "" 与 NULL 的空字段都读成 null，
    // 且把日期串读成 Excel 序列号、'00123' 读成 123。自写解析保留引号信息与原文。
    const rows = parseDelimited(decodeTextBuffer(readFileSync(filePath)), ',', true); assertImportShape(rows); return rows
  }
  const XLSX = require('xlsx') // 懒加载：csv/json/tsv/xml 导入不加载 xlsx（P2-1/P2-2）
  const wb = XLSX.readFile(filePath, { cellFormula: false, cellHTML: false })
  const sheet = wb.Sheets[wb.SheetNames[0]]
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: true })
  assertImportShape(rows)
  return rows
}

/** 纯数字文本（无前导零多位数，避免把 '00123' 这类编码误转数字） */
const NUMERIC_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/

interface DelimitedCell { value: string; quoted: boolean }

/**
 * 分隔符文本解析（CSV / TSV 共用，RFC 4180 风格）：
 * - 引号字段可含分隔符、双写引号、换行（CRLF / LF）
 * - 不带引号的空字段 → null；带引号的空字段 `""` → 空串
 * - coerceNumbers 时不带引号的纯数字 → number（与旧 xlsx 解析行为一致，
 *   保证导入自动建表时数字列仍推断为 BIGINT/DECIMAL；带引号的数字保持字符串）
 * - 行尾缺失的单元格 → null；完全空白的行跳过（引号内的换行不算行尾）
 *
 * 增量状态机（P2-2）：feed() 可按任意分块喂入（流式读文件），
 * 引号/CRLF/BOM 跨块边界都正确；同步 parseDelimited 只是整段喂入，
 * 两条路径语义逐字一致。行数/列数上限在解析中途即判定，
 * 超限立刻抛错，不必把整文件读完才发现。
 */
export class DelimitedParser {
  headers: string[] | null = null
  rowCount = 0
  private record: DelimitedCell[] = []
  private field = ''
  private quoted = false
  private inQuotes = false
  private fieldStarted = false
  /** 引号内刚见到 `"`：下一字符是 `"` 才是双写转义，否则是闭合引号（跨块等待判定） */
  private pendingQuote = false
  /** 刚以 `\r` 结束一行：下一字符若是 `\n` 属于同一 CRLF，吞掉（跨块） */
  private swallowLf = false
  private started = false

  constructor(private sep: string, private coerceNumbers = false) {}

  private pushField(): void {
    this.record.push({ value: this.field, quoted: this.quoted })
    this.field = ''; this.quoted = false; this.fieldStarted = false
  }

  private pushRecord(out: Array<Record<string, any>>): void {
    this.pushField()
    const record = this.record
    this.record = []
    // 跳过空行（单个不带引号的空字段）；只有一列且值为空串的真实行写成 "" 不会被误跳
    if (record.length === 1 && !record[0].quoted && record[0].value === '') return
    if (!this.headers) {
      this.headers = dedupeColumnNames(record.map(c => c.value)) // M11 重名表头不覆盖
      if (this.headers.length > IMPORT_LIMITS.columns) throw new Error(`导入列数超过上限 ${IMPORT_LIMITS.columns}`)
      return
    }
    if (++this.rowCount > IMPORT_LIMITS.rows) throw new Error(`导入行数超过上限 ${IMPORT_LIMITS.rows}`)
    const row: Record<string, any> = {}
    this.headers.forEach((h, i) => {
      const cell = record[i]
      if (!cell || (!cell.quoted && cell.value === '')) row[h] = null
      else if (this.coerceNumbers && !cell.quoted && NUMERIC_RE.test(cell.value)) row[h] = Number(cell.value)
      else row[h] = cell.value
    })
    out.push(row)
  }

  /** 喂入一块文本，返回本块内完成的行 */
  feed(text: string): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = []
    let src = text
    if (!this.started) {
      if (!src) return out
      this.started = true
      if (src.charCodeAt(0) === 0xfeff) src = src.slice(1)
    }
    for (let i = 0; i < src.length; i++) {
      const ch = src[i]
      if (this.swallowLf) {
        this.swallowLf = false
        if (ch === '\n') continue
      }
      if (this.pendingQuote) {
        this.pendingQuote = false
        if (ch === '"') { this.field += '"'; continue }
        this.inQuotes = false
        // 落到下面的普通字符处理（分隔符/换行/普通字符）
      } else if (this.inQuotes) {
        if (ch === '"') this.pendingQuote = true
        else this.field += ch
        continue
      }
      if (ch === '"' && !this.fieldStarted) { this.inQuotes = true; this.quoted = true; this.fieldStarted = true; continue }
      if (ch === this.sep) { this.pushField(); continue }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r') this.swallowLf = true
        this.pushRecord(out)
        continue
      }
      this.field += ch
      this.fieldStarted = true
    }
    return out
  }

  /** 文件结束：收尾最后一行（无换行结尾 / 未闭合引号按旧语义收下已读内容） */
  finish(): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = []
    this.pendingQuote = false
    this.inQuotes = false
    this.swallowLf = false
    if (this.fieldStarted || this.record.length) this.pushRecord(out)
    return out
  }
}

export function parseDelimited(text: string, sep: string, coerceNumbers = false): Array<Record<string, any>> {
  const parser = new DelimitedParser(sep, coerceNumbers)
  return [...parser.feed(text), ...parser.finish()]
}

/**
 * 读取 XML 行集。格式（本工具导出的即为该结构，也兼容 <row><列名>值</列名></row>）：
 * <rows><row><col name="id">1</col><col name="name">a</col></row></rows>
 * NULL 写成 <col name="x" nil="true"></col>，空串写成 <col name="x"></col>，两者可区分。
 */
export function readXml(text: string): Array<Record<string, any>> {
  if (Buffer.byteLength(text, 'utf8') > IMPORT_LIMITS.fileBytes) throw new Error('XML 文件超过导入上限')
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('XML 不允许 DOCTYPE/ENTITY 声明')
  const { XMLParser } = require('fast-xml-parser') // 懒加载：启动与非 XML 导入不加载
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false, processEntities: false })
  const doc = parser.parse(text) as any
  const rowNodes = toArray<any>(doc?.rows?.row ?? doc?.row ?? doc?.data?.row)
  if (!rowNodes.length) return []
  return rowNodes.map(rn => {
    const row: Record<string, any> = {}
    const cols = toArray<any>(rn?.col)
    if (cols.length) {
      for (const c of cols) {
        const name = c && c['@_name'] !== undefined ? String(c['@_name']) : ''
        if (!name) continue
        if (c && typeof c === 'object' && String(c['@_nil']) === 'true') { row[name] = null; continue }
        const val = c && typeof c === 'object' ? (c['#text'] === undefined ? '' : c['#text']) : (c === undefined ? '' : c)
        row[name] = val
      }
      return row
    }
    // 兼容 <row><id>1</id></row> 形式（空元素 = 空串；nil 属性同样认）
    for (const [k, v] of Object.entries(rn || {})) {
      if (k.startsWith('@_')) continue
      if (v && typeof v === 'object' && String((v as any)['@_nil']) === 'true') { row[k] = null; continue }
      row[k] = v && typeof v === 'object' ? ((v as any)['#text'] ?? '') : (v === undefined ? '' : v)
    }
    return row
  })
}


/* ================= 异步导入解析（P2-2） =================
 * 旧路径整文件 readFileSync + 同步解析：100MB CSV / 大 xlsx 在主进程
 * 冻结数秒，所有 IPC 无响应。新路径：
 * - CSV/TSV/TXT：createReadStream 分块喂增量状态机，每块后让出事件循环；
 * - JSON/XML/XLSX/XLS 大文件：worker_thread 内整文件解析（复用 xlsx
 *   导出 worker 的 eval + asarUnpack 路径模式），行数据分批 postMessage
 *   回主进程，避免一次性结构化克隆阻塞；小文件仍同步解析（worker
 *   启动开销不划算）。worker 失败直接抛错明示，不回落主进程同步解析。
 * 格式语义与同步版逐字一致：空串/NULL 区分、数字强制、重名表头、
 * XML nil/DOCTYPE 拒绝、xlsx defval null + raw 原值；上限 100MB/100万行。
 */
export interface ReadTableOptions {
  isCancelled?: () => boolean
  onRows?: (rowsRead: number) => void
  /** 超过该字节数 JSON/XML/XLSX 走 worker（测试可调小强制走 worker） */
  workerMinBytes?: number
}
export interface TableInspect {
  columns: string[]
  rows: number
  samples: Array<Record<string, any>>
  format: string
}

const IMPORT_WORKER_MIN_BYTES = 256 * 1024
const yieldLoop = (): Promise<void> => new Promise(r => setImmediate(r))
const extOf = (filePath: string): string => (filePath.toLowerCase().split('.').pop() || '')

/** worker 内导入解析代码（eval 注入；readXml 逻辑与主进程版等价，改一处同步另一处） */
const IMPORT_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const toArray = v => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])
function readXml(text) {
  if (Buffer.byteLength(text, 'utf8') > workerData.limits.fileBytes) throw new Error('XML 文件超过导入上限')
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('XML 不允许 DOCTYPE/ENTITY 声明')
  const { XMLParser } = require(workerData.xmlPath)
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: false, processEntities: false })
  const doc = parser.parse(text)
  const rowNodes = toArray((doc && doc.rows && doc.rows.row) ?? (doc && doc.row) ?? (doc && doc.data && doc.data.row))
  if (!rowNodes.length) return []
  return rowNodes.map(rn => {
    const row = {}
    const cols = toArray(rn && rn.col)
    if (cols.length) {
      for (const c of cols) {
        const name = c && c['@_name'] !== undefined ? String(c['@_name']) : ''
        if (!name) continue
        if (c && typeof c === 'object' && String(c['@_nil']) === 'true') { row[name] = null; continue }
        const val = c && typeof c === 'object' ? (c['#text'] === undefined ? '' : c['#text']) : (c === undefined ? '' : c)
        row[name] = val
      }
      return row
    }
    for (const [k, v] of Object.entries(rn || {})) {
      if (k.startsWith('@_')) continue
      if (v && typeof v === 'object' && String(v['@_nil']) === 'true') { row[k] = null; continue }
      row[k] = v && typeof v === 'object' ? (v['#text'] === undefined || v['#text'] === null ? '' : v['#text']) : (v === undefined ? '' : v)
    }
    return row
  })
}
try {
  let rows
  if (workerData.ext === 'json') {
    const parsed = JSON.parse(fs.readFileSync(workerData.filePath, 'utf8'))
    rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.rows) ? parsed.rows : [])
  } else if (workerData.ext === 'xml') {
    rows = readXml(fs.readFileSync(workerData.filePath, 'utf8').replace(/^\\uFEFF/, ''))
  } else {
    const XLSX = require(workerData.xlsxPath)
    const wb = XLSX.readFile(workerData.filePath, { cellFormula: false, cellHTML: false })
    const sheet = wb.Sheets[wb.SheetNames[0]]
    rows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: true })
  }
  if (rows.length > workerData.limits.rows) throw new Error('导入行数超过上限 ' + workerData.limits.rows)
  const columns = rows.length && rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : []
  if (columns.length > workerData.limits.columns) throw new Error('导入列数超过上限 ' + workerData.limits.columns)
  if (workerData.inspect) {
    parentPort.postMessage({ type: 'inspect', columns, rows: rows.length, samples: rows.slice(0, 5) })
  } else {
    for (let i = 0; i < rows.length; i += 5000) {
      parentPort.postMessage({ type: 'rows', rows: rows.slice(i, i + 5000) })
    }
    parentPort.postMessage({ type: 'done', total: rows.length })
  }
} catch (e) {
  parentPort.postMessage({ type: 'error', error: String(e && e.message || e) })
}
`

/** 打包后 worker require 的真实路径（asar 内模块 worker 读不了；xlsx/fast-xml-parser 已 asarUnpack） */
function unpackAsarPath(p: string): string {
  const sepCh = p.includes('\\') ? '\\' : '/'
  const marker = `${sepCh}app.asar${sepCh}`
  const at = p.indexOf(marker)
  if (at < 0) return p
  const candidate = p.slice(0, at) + marker.replace('app.asar', 'app.asar.unpacked') + p.slice(at + marker.length)
  return existsSync(candidate) ? candidate : p
}

async function runImportWorker(
  filePath: string, ext: string, opts: ReadTableOptions, inspect: boolean
): Promise<{ rows: Array<Record<string, any>>; inspect?: TableInspect }> {
  const { Worker } = await import('node:worker_threads')
  const worker = new Worker(IMPORT_WORKER_CODE, {
    eval: true,
    workerData: {
      filePath, ext, inspect,
      xlsxPath: unpackAsarPath(require.resolve('xlsx')),
      xmlPath: unpackAsarPath(require.resolve('fast-xml-parser')),
      limits: { fileBytes: IMPORT_LIMITS.fileBytes, rows: IMPORT_LIMITS.rows, columns: IMPORT_LIMITS.columns }
    }
  })
  const rows: Array<Record<string, any>> = []
  try {
    const result = await new Promise<{ inspect?: TableInspect }>((resolve, reject) => {
      let settled = false
      const ok = (v: { inspect?: TableInspect }) => { if (!settled) { settled = true; clearInterval(timer); resolve(v) } }
      const fail = (e: Error) => { if (!settled) { settled = true; clearInterval(timer); reject(e) } }
      const timer = setInterval(() => {
        if (opts.isCancelled?.()) fail(new Error('已取消'))
      }, 100)
      timer.unref?.()
      worker.on('message', (m: any) => {
        if (opts.isCancelled?.()) { fail(new Error('已取消')); return }
        if (m?.type === 'rows') {
          for (const r of m.rows) rows.push(r)
          if (rows.length > IMPORT_LIMITS.rows) { fail(new Error(`导入行数超过上限 ${IMPORT_LIMITS.rows}`)); return }
          opts.onRows?.(rows.length)
        } else if (m?.type === 'inspect') {
          ok({ inspect: { columns: m.columns, rows: m.rows, samples: m.samples, format: ext } })
        } else if (m?.type === 'done') ok({})
        else if (m?.type === 'error') fail(new Error(m.error || '导入解析失败'))
      })
      worker.once('error', fail)
      worker.once('exit', code => fail(new Error(`导入解析 worker 退出（${code}）`)))
    })
    return { rows, inspect: result.inspect }
  } finally {
    await worker.terminate().catch(() => { /* 已退出 */ })
  }
}

/** CSV/TSV 流式解析：分块读 + 增量状态机；inspect 时只计数/取样，不攒全表 */
async function readDelimitedStream(
  filePath: string, sep: string, coerceNumbers: boolean, opts: ReadTableOptions, inspect: boolean
): Promise<{ rows: Array<Record<string, any>>; inspect?: TableInspect }> {
  const parser = new DelimitedParser(sep, coerceNumbers)
  const rows: Array<Record<string, any>> = []
  const samples: Array<Record<string, any>> = []
  let chunks = 0
  const take = (batch: Array<Record<string, any>>): void => {
    if (inspect) {
      for (const r of batch) if (samples.length < 5) samples.push(r)
    } else {
      for (const r of batch) rows.push(r)
    }
    opts.onRows?.(parser.rowCount)
  }
  const enc = sniffTextEncoding(filePath)
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 })
  const decoder = new TextDecoder(enc)
  try {
    for await (const chunk of stream) {
      if (opts.isCancelled?.()) throw new Error('已取消')
      take(parser.feed(decoder.decode(chunk as Buffer, { stream: true })))
      if (++chunks % 16 === 0) await yieldLoop()
    }
    take(parser.feed(decoder.decode()))
    take(parser.finish())
  } finally {
    stream.destroy()
  }
  return {
    rows,
    inspect: inspect
      ? { columns: parser.headers || [], rows: parser.rowCount, samples, format: extOf(filePath) }
      : undefined
  }
}

/** 异步读取表格文件（导入作业用）：大文件不冻结主进程，可取消、报进度 */
export async function readTableFileAsync(
  filePath: string, opts: ReadTableOptions = {}
): Promise<Array<Record<string, any>>> {
  assertImportFileSize(filePath)
  const ext = extOf(filePath)
  if (ext === 'csv') return (await readDelimitedStream(filePath, ',', true, opts, false)).rows
  if (ext === 'tsv' || ext === 'txt') return (await readDelimitedStream(filePath, '\t', false, opts, false)).rows
  if (statSync(filePath).size < (opts.workerMinBytes ?? IMPORT_WORKER_MIN_BYTES)) {
    return readTableFile(filePath)
  }
  const { rows } = await runImportWorker(filePath, ext, opts, false)
  assertImportShape(rows)
  return rows
}

/** 异步预检（字段映射用）：列名/行数/前 5 行样本，大文件不攒全表、不冻结 */
export async function inspectTableFileAsync(
  filePath: string, opts: ReadTableOptions = {}
): Promise<TableInspect> {
  assertImportFileSize(filePath)
  const ext = extOf(filePath)
  if (ext === 'csv') return (await readDelimitedStream(filePath, ',', true, opts, true)).inspect!
  if (ext === 'tsv' || ext === 'txt') return (await readDelimitedStream(filePath, '\t', false, opts, true)).inspect!
  if (statSync(filePath).size < (opts.workerMinBytes ?? IMPORT_WORKER_MIN_BYTES)) {
    const rows = readTableFile(filePath)
    return {
      columns: rows.length && rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]) : [],
      rows: rows.length, samples: rows.slice(0, 5), format: ext
    }
  }
  return (await runImportWorker(filePath, ext, opts, true)).inspect!
}

const escXml = (v: any): string => {
  const bin = binaryText(v)
  const raw = bin ?? (v instanceof Date ? wallClockString(v)
    : v !== null && v !== undefined && typeof v === 'object' ? JSON.stringify(v)
      : v ?? '')
  return String(raw)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const xmlCol = (name: string, v: any): string =>
  v === null || v === undefined
    ? `    <col name="${escXml(name)}" nil="true"></col>`
    : `    <col name="${escXml(name)}">${escXml(v)}</col>`

/** 生成 XML 行集文本 */
export function toXmlText(rows: Array<Record<string, any>>): string {
  const cols = unionColumns(rows)
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<rows>']
  for (const r of rows) {
    out.push('  <row>')
    for (const c of cols) out.push(xmlCol(c, r[c]))
    out.push('  </row>')
  }
  out.push('</rows>')
  return out.join('\n')
}

/**
 * TSV 单元格：与 CSV 同约定（NULL = 空字段，空串 = `""`）；
 * 含制表/换行/引号的字段整体加引号保真，不再压成空格丢数据。
 */
export function tsvCell(v: any): string {
  if (v === null || v === undefined) return ''
  const bin = binaryText(v)
  // E-02：JSON 列对象序列化成 JSON 文本，不再 String(v) 成 [object Object]
  const s = bin ?? (v instanceof Date ? wallClockString(v)
    : typeof v === 'object' ? JSON.stringify(v)
      : typeof v === 'string' ? neutralizeSpreadsheetFormula(v) : String(v))
  if (s === '') return '""'
  return /[\t\r\n"]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** 生成 TSV 文本（制表符分隔） */
export function toTsvText(rows: Array<Record<string, any>>): string {
  const cols = unionColumns(rows)
  const lines = [cols.map(tsvCell).join('\t')]
  for (const r of rows) lines.push(cols.map(c => tsvCell(r[c])).join('\t'))
  return lines.join('\n')
}
/** XML 分片生成（与 toXmlText 输出逐字一致，供流式导出让出事件循环） */
export async function* xmlChunks(rows: Array<Record<string, any>>, chunk = 2000): AsyncGenerator<string> {
  const cols = unionColumns(rows)
  yield '<?xml version="1.0" encoding="UTF-8"?>\n<rows>'
  for (let i = 0; i < rows.length; i += chunk) {
    const out: string[] = []
    for (const r of rows.slice(i, i + chunk)) {
      out.push('  <row>')
      for (const c of cols) out.push(xmlCol(c, r[c]))
      out.push('  </row>')
    }
    yield '\n' + out.join('\n')
  }
  yield '\n</rows>'
}

/** TSV 分片生成（与 toTsvText 输出逐字一致） */
export async function* tsvChunks(rows: Array<Record<string, any>>, chunk = 2000): AsyncGenerator<string> {
  const cols = unionColumns(rows)
  yield cols.map(tsvCell).join('\t')
  for (let i = 0; i < rows.length; i += chunk) {
    yield '\n' + rows.slice(i, i + chunk).map(r => cols.map(c => tsvCell(r[c])).join('\t')).join('\n')
  }
}
