import { writeFileSync, createWriteStream, existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { neutralizeSpreadsheetFormula, binaryText } from '../../shared/security'
import { sqlLiteral, cellTextForWidth as cellText } from './valueLiteral'
import { uniqueSheetName, unionColumns, wallClockString } from '../../shared/batchM'

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'sql' | 'markdown'

type ExcelTemporalKind = 'date' | 'datetime'

/** 列类型是否属于可写进 Excel 日期单元格的时间类型（DATE / DATETIME / TIMESTAMP 等；带时区、纯 TIME 不转，按文本保留） */
function excelTemporalKind(type?: string): ExcelTemporalKind | null {
  const norm = String(type || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!norm) return null
  const base = norm.split(/[(: ]/)[0] || ''
  if (base === 'datetimeoffset' || base === 'datetimeoffsetn' || base === 'timestamptz') return null
  if (base === 'timestamp' && /with (local )?time zone/.test(norm)) return null
  if (base === 'date' || base === 'date32' || base === 'daten') return 'date'
  if (['datetime', 'datetime2', 'datetime4', 'datetime64', 'datetimen', 'smalldatetime', 'timestamp', 'timestampdty'].includes(base)) return 'datetime'
  if (base.startsWith('timestamp_')) return 'datetime'
  return null
}

/** 解析时间文本（无时区的本地时间 / 日期 / 10 或 13 位时间戳），带时区的 ISO 字符串返回 null（Excel 单元格存不住时区） */
function parseTemporalParts(raw: string): { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number } | null {
  const text = raw.trim()
  if (!text) return null
  // 纯数字时间戳：10 位秒 / 13 位毫秒（与 DBX 的 auto 单位一致，仅 1970..2100 视作时间）
  if (/^\d{10}$/.test(text) || /^\d{13}$/.test(text)) {
    const msNum = text.length === 10 ? Number(text) * 1000 : Number(text)
    const dt = new Date(msNum)
    if (!Number.isFinite(dt.getTime())) return null
    const y = dt.getFullYear()
    if (y < 1970 || y > 2100) return null
    return { y, mo: dt.getMonth() + 1, d: dt.getDate(), h: dt.getHours(), mi: dt.getMinutes(), s: dt.getSeconds(), ms: dt.getMilliseconds() }
  }
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/.exec(text)
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  const h = Number(m[4] || 0), mi = Number(m[5] || 0), s = Number(m[6] || 0)
  const frac = m[7] || ''
  const ms = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0
  // 校验真实日期（拒绝 2025-02-30 / 25:00 之类）
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms))
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d
    || check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== s) return null
  return { y, mo, d, h, mi, s, ms }
}

/** 把时间文本转成 Excel 序列号（1900 日期系统，含 1900-02-29 历史闰日修正） */
function excelSerialOf(parts: { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number }): number | null {
  const { y, mo, d, h, mi, s, ms } = parts
  if (y < 1900) return null
  const utc = Date.UTC(y, mo - 1, d, h, mi, s, ms)
  const epoch = Date.UTC(1899, 11, 31)
  let serial = (utc - epoch) / 86400000
  // Excel 把 1900-03-01 及以后整体后移一天（虚构的 1900-02-29）
  const afterFakeLeap = y > 1900 || (y === 1900 && (mo > 3 || (mo === 3 && d >= 1)))
  if (afterFakeLeap) serial += 1
  return Number.isFinite(serial) ? serial : null
}

/**
 * 对齐 DBX：把日期/时间列的文本写成真正的 Excel 日期单元格（数字序列 + 日期格式），
 * 而不是纯文本——这样在 Excel 里能排序、筛选、按日期格式显示。
 * DATE 列用 yyyy-mm-dd，DATETIME 列用 yyyy-mm-dd hh:mm:ss；无法识别/带时区的值保持文本。
 */
export function applyExcelTemporalCells(XLSX: any, ws: any, rows: Array<Record<string, any>>, columnTypes?: Record<string, string>, rowOffset = 0, headerCols?: string[]): void {
  if (!columnTypes || !rows.length) return
  // 列序必须与表头一致：异构行取列名并集，分片建表时由调用方传全表并集
  const cols = headerCols?.length ? headerCols : unionColumns(rows)
  cols.forEach((col, c) => {
    const kind = excelTemporalKind(columnTypes[col])
    if (!kind) return
    const fmt = kind === 'date' ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss'
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i]?.[col]
      if (typeof raw !== 'string') continue
      const parts = parseTemporalParts(raw)
      if (!parts) continue
      const serial = excelSerialOf(parts)
      if (serial == null) continue
      const addr = XLSX.utils.encode_cell({ r: rowOffset + i + 1, c })
      const old = ws[addr]
      ws[addr] = { t: 'n', v: serial, z: fmt, ...(old && old.s ? { s: old.s } : {}) }
    }
  })
}

/** 把结果集写入磁盘（统一在主进程完成，避免渲染层无 fs 权限）。dialect 只影响 INSERT 脚本的标识符引号 */
export function writeRowsToFile(filePath: string, rows: Array<Record<string, any>>, format: ExportFormat, tableName = 'result', dialect?: string, columnTypes?: Record<string, string>): void {
  const XLSX = require('xlsx')
  const ext = (filePath.toLowerCase().split('.').pop() || format) as string
  const data = rows.map(r => cleanRow(r, format === 'json' || ext === 'json'))

  if (format === 'json' || ext === 'json') {
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
    return
  }
  if (format === 'markdown' || ext === 'md') {
    writeFileSync(filePath, toMarkdown(data, tableName), 'utf8')
    return
  }
  if (format === 'sql' || ext === 'sql') {
    writeFileSync(filePath, toInsertSql(rows, tableName, dialect), 'utf8')
    return
  }
  // CSV 自己写：xlsx 的 csv 导出不带 BOM，Excel 双击打开中文会变乱码
  if (format === 'csv' || ext === 'csv') {
    writeFileSync(filePath, '\ufeff' + toCsv(data), 'utf8')
    return
  }

  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.json_to_sheet(data.map(neutralizeRow), { cellDates: true })
  applyExcelTemporalCells(XLSX, ws, data, columnTypes)
  applyLayout(XLSX, ws, data)
  XLSX.utils.book_append_sheet(wb, ws, sheetName(tableName))
  XLSX.writeFile(wb, filePath, { bookType: 'xlsx', cellDates: true })
}

/** 列宽按内容自适应（中文按 2 个字符宽算），并给表头挂上筛选箭头 */
function applyLayout(XLSX: any, ws: any, data: Array<Record<string, any>>): void {
  const cols = unionColumns(data)
  if (!cols.length) return
  ws['!cols'] = cols.map(c => {
    let w = displayWidth(c)
    // 只看前 500 行，几十万行的导出也没必要逐行量
    for (let i = 0; i < Math.min(data.length, 500); i++) w = Math.max(w, displayWidth(cellText(data[i][c])))
    return { wch: Math.min(60, Math.max(8, w + 2)) }
  })
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: cols.length - 1, r: data.length } }) }
}

/** 显示宽度：CJK / 全角按 2，其余按 1 */
function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) w += /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1
  return w
}

/** 工作表名要去掉 Excel 不接受的字符，且不超过 31 字 */
function sheetName(name: string): string {
  return uniqueSheetName(name)
}

function neutralizeRow(row: Record<string, any>): Record<string, any> {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'string' ? neutralizeSpreadsheetFormula(v) : v
  return out
}
function cleanRow(row: Record<string, any>, keepStructured = false): Record<string, any> {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) {
    // M17：JSON 导出保留 __binary{size,data:base64} 与嵌套对象可往返，不写占位文本
    if (v && typeof v === 'object' && (v as any).__binary) out[k] = keepStructured ? v : binaryText(v)
    else if (v instanceof Date) out[k] = v
    else if (v && typeof v === 'object') out[k] = keepStructured ? v : JSON.stringify(v)
    else out[k] = v
  }
  return out
}

/**
 * CSV 单元格（RFC 4180：含逗号/引号/换行的字段整体加引号）。
 * 空串与 NULL 必须可区分（往返保真）：NULL 写成不带引号的空字段，
 * 空串写成带引号的 `""`；导入端（tabular.parseDelimited）按此还原。
 */
export function csvCell(v: any): string {
  if (v === null || v === undefined) return ''
  // E-02：对象（JSON 列）不能 String() 成 [object Object]，序列化成 JSON 文本
  const raw = v instanceof Date ? wallClockString(v)
    : typeof v === 'object' ? JSON.stringify(v) : String(v)
  const s = typeof v === 'string' ? neutralizeSpreadsheetFormula(raw) : raw
  if (s === '') return '""'
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** CSV 文本 */
function toCsv(data: Array<Record<string, any>>): string {
  if (!data.length) return ''
  const cols = unionColumns(data)
  const lines = [cols.map(csvCell).join(',')]
  for (const r of data) lines.push(cols.map(c => csvCell(r[c])).join(','))
  return lines.join('\r\n')
}

function toInsertSql(rows: Array<Record<string, any>>, tableName: string, dialect?: string): string {
  if (!rows.length) return ''
  const cols = unionColumns(rows)
  const q = identQuoter(dialect)
  return rows.map(r => `INSERT INTO ${q(tableName)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => sqlLiteral(r[c], dialect)).join(', ')});`).join('\n')
}

/** 标识符引号按方言：MySQL/MariaDB 反引号、SQL Server 方括号、PG/SQLite 双引号，未知按 MySQL（本项目主用） */
function identQuoter(dialect?: string): (n: string) => string {
  const d = (dialect || 'mysql').toLowerCase()
  if (d === 'mssql' || d === 'sqlserver') return n => `[${n.replaceAll(']', ']]')}]`
  if (d === 'postgres' || d === 'postgresql' || d === 'sqlite' || d === 'oracle') return n => `"${n.replaceAll('"', '""')}"`
  return n => '`' + n.replaceAll('`', '``') + '`'
}

/** Markdown 单元格：NULL 显式写 NULL（与空串区分），竖线转义，换行压成 <br> 不撑破表格 */
export function markdownCell(v: any): string {
  if (v === null || v === undefined) return 'NULL'
  const raw = v instanceof Date ? wallClockString(v)
    : typeof v === 'object' ? JSON.stringify(v) : String(v)
  return raw.replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>')
}

function toMarkdown(rows: Array<Record<string, any>>, title: string): string {
  if (!rows.length) return `# ${title}\n\n(no rows)`
  const cols = unionColumns(rows)
  const lines = [`# ${title}`, '', `| ${cols.map(markdownCell).join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`]
  for (const r of rows) lines.push(`| ${cols.map(c => markdownCell(r[c])).join(' | ')} |`)
  return lines.join('\n')
}

/* ================= 异步流式导出（Top12 #8） =================
 * 旧 writeRowsToFile 全同步：10 万行 xlsx 在主进程冻结数秒，期间所有 IPC 无响应。
 * 新路径：文本格式分片序列化 + createWriteStream 流式落盘，每片后 setImmediate
 * 让出事件循环；xlsx 分片建表，大表再把「建表+压缩写出」整体放进 worker_thread
 * （行数据分片 postMessage，避免一次性结构化克隆阻塞主进程）。worker 失败
 * 直接抛错让调用方明示，不再静默回落主进程同步写把界面卡死（P1-1）；
 * 打包后 xlsx 经 asarUnpack 解包，worker 按解包路径 require。 */

const EXPORT_CHUNK = 2000
/** 超过该行数 xlsx 走 worker；小表 worker 启动/克隆开销不划算 */
const XLSX_WORKER_MIN_ROWS = 5000
const yieldLoop = () => new Promise<void>(r => setImmediate(r))

/** 分片写文本流：chunks 为惰性生成器，每片写完让出事件循环并处理背压 */
export async function streamTextChunks(filePath: string, chunks: AsyncGenerator<string>): Promise<void> {
  const ws = createWriteStream(filePath, { encoding: 'utf8' })
  let failed: Error | null = null
  ws.once('error', e => { failed = e })
  try {
    for await (const chunk of chunks) {
      if (failed) throw failed
      if (!ws.write(chunk)) await new Promise<void>(res => ws.once('drain', res))
      await yieldLoop()
    }
    await new Promise<void>(res => ws.end(() => res()))
    if (failed) throw failed
  } catch (e) { ws.destroy(); throw e }
}

async function* textChunks(rows: Array<Record<string, any>>, format: string, tableName: string, dialect?: string): AsyncGenerator<string> {
  const cols = unionColumns(rows)
  if (format === 'json') {
    if (!rows.length) { yield '[]'; return }
    yield '[\n'
    for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
      const part = rows.slice(i, i + EXPORT_CHUNK)
        .map(r => JSON.stringify(r, null, 2).split('\n').map(l => '  ' + l).join('\n')).join(',\n')
      yield (i ? ',\n' : '') + part
    }
    yield '\n]'
    return
  }
  if (format === 'markdown') {
    yield `# ${tableName}\n\n`
    if (!rows.length) { yield '(no rows)'; return }
    yield `| ${cols.map(markdownCell).join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |`
    for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
      yield '\n' + rows.slice(i, i + EXPORT_CHUNK)
        .map(r => `| ${cols.map(c => markdownCell(r[c])).join(' | ')} |`).join('\n')
    }
    return
  }
  if (format === 'sql') {
    const q = identQuoter(dialect)
    for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
      yield (i ? '\n' : '') + rows.slice(i, i + EXPORT_CHUNK)
        .map(r => `INSERT INTO ${q(tableName)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => sqlLiteral(r[c], dialect)).join(', ')});`).join('\n')
    }
    return
  }
  // csv（带 BOM，与同步版一致；空串写 ""、NULL 写空字段，见 csvCell）
  if (!rows.length) return
  yield '\ufeff' + cols.map(csvCell).join(',')
  for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
    yield '\r\n' + rows.slice(i, i + EXPORT_CHUNK).map(r => cols.map(c => csvCell(r[c])).join(',')).join('\r\n')
  }
}

/** 分片建表（进程内回落路径）：sheet_add_json 分段追加，段间让出事件循环 */
async function buildWorkbookChunked(XLSX: any, rows: Array<Record<string, any>>, tableName: string, columnTypes?: Record<string, string>): Promise<any> {
  const wb = XLSX.utils.book_new()
  const ws: any = {}
  // 表头固定为全表列名并集：只按首行/首片定表头会丢掉后出现字段、错位后续片
  const cols = unionColumns(rows)
  if (!rows.length) {
    XLSX.utils.sheet_add_json(ws, [], { cellDates: true })
  }
  for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
    const part = rows.slice(i, i + EXPORT_CHUNK)
    XLSX.utils.sheet_add_json(ws, part, i === 0
      ? { cellDates: true, header: cols }
      : { cellDates: true, header: cols, skipHeader: true, origin: i + 1 })
    applyExcelTemporalCells(XLSX, ws, part, columnTypes, i, cols)
    await yieldLoop()
  }
  applyLayout(XLSX, ws, rows)
  XLSX.utils.book_append_sheet(wb, ws, sheetName(tableName))
  return wb
}

/**
 * worker 内执行的 xlsx 导出代码（eval 注入，避免打包后 worker 文件路径问题）。
 * worker 无法 import 本模块，unionColumns 与日期单元格转换都内嵌一份等价实现
 * （改列并集/时间列规则时两处同步）；此前漏内嵌 unionColumns，worker 必失败
 * 再静默回落主进程同步写（P1-1）。
 */
const XLSX_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const XLSX = require(workerData.xlsxPath)
const rows = []
parentPort.on('message', m => {
  if (m.type === 'rows') { for (const r of m.rows) rows.push(r); return }
  if (m.type !== 'done') return
  try {
    const ws = {}
    const CH = 5000
    const kindOf = t => {
      const norm = String(t || '').trim().toLowerCase()
      if (!norm) return null
      const base = norm.split(/[(: ]/)[0] || ''
      if (base === 'datetimeoffset' || base === 'timestamptz') return null
      if (base === 'timestamp' && /with (local )?time zone/.test(norm)) return null
      if (['date','date32','daten'].includes(base)) return 'date'
      if (['datetime','datetime2','datetime4','datetime64','datetimen','smalldatetime','timestamp','timestampdty'].includes(base) || base.startsWith('timestamp_')) return 'datetime'
      return null
    }
    const serialOf = raw => {
      const text = String(raw).trim()
      let y,mo,d,h=0,mi=0,s=0,ms=0
      if (/^\\d{10}$/.test(text) || /^\\d{13}$/.test(text)) {
        const dt = new Date(text.length === 10 ? Number(text)*1000 : Number(text))
        y=dt.getFullYear(); if (y<1970||y>2100) return null
        mo=dt.getMonth()+1; d=dt.getDate(); h=dt.getHours(); mi=dt.getMinutes(); s=dt.getSeconds(); ms=dt.getMilliseconds()
      } else {
        const mm = /^(\\d{4})[-\\/](\\d{1,2})[-\\/](\\d{1,2})(?:[ T](\\d{1,2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,9}))?)?)?$/.exec(text)
        if (!mm) return null
        y=+mm[1]; mo=+mm[2]; d=+mm[3]; h=+(mm[4]||0); mi=+(mm[5]||0); s=+(mm[6]||0)
        ms = mm[7] ? Number(mm[7].slice(0,3).padEnd(3,'0')) : 0
        const chk = new Date(Date.UTC(y,mo-1,d,h,mi,s,ms))
        if (chk.getUTCFullYear()!==y||chk.getUTCMonth()!==mo-1||chk.getUTCDate()!==d||chk.getUTCHours()!==h||chk.getUTCMinutes()!==mi||chk.getUTCSeconds()!==s) return null
      }
      if (y < 1900) return null
      let serial = (Date.UTC(y,mo-1,d,h,mi,s,ms) - Date.UTC(1899,11,31)) / 86400000
      if (y > 1900 || (y === 1900 && mo >= 3)) serial += 1
      return serial
    }
    const unionColumns = rs => {
      const seen = new Set(); const out = []
      for (const r of rs || []) {
        if (!r || typeof r !== 'object') continue
        for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); out.push(k) }
      }
      return out
    }
    const cols = unionColumns(rows)
    const temporal = cols.map(c => workerData.columnTypes ? kindOf(workerData.columnTypes[c]) : null)
    if (!rows.length) XLSX.utils.sheet_add_json(ws, [], { cellDates: true })
    for (let i = 0; i < rows.length; i += CH) {
      const part = rows.slice(i, i + CH)
      XLSX.utils.sheet_add_json(ws, part, i === 0
        ? { cellDates: true, header: cols }
        : { cellDates: true, header: cols, skipHeader: true, origin: i + 1 })
      cols.forEach((c, ci) => {
        const kind = temporal[ci]; if (!kind) return
        const fmt = kind === 'date' ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss'
        part.forEach((r, ri) => {
          if (typeof r[c] !== 'string') return
          const serial = serialOf(r[c]); if (serial == null) return
          const addr = XLSX.utils.encode_cell({ r: i + ri + 1, c: ci })
          const old = ws[addr]
          ws[addr] = { t: 'n', v: serial, z: fmt, ...(old && old.s ? { s: old.s } : {}) }
        })
      })
    }
    if (workerData.cols) ws['!cols'] = workerData.cols
    if (workerData.autofilter) ws['!autofilter'] = workerData.autofilter
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, workerData.sheet)
    XLSX.writeFile(wb, workerData.filePath, { bookType: 'xlsx', cellDates: true })
    parentPort.postMessage({ ok: true })
  } catch (e) { parentPort.postMessage({ ok: false, error: String(e && e.message || e) }) }
})
`

/**
 * 打包后 worker 里 require 的 xlsx 路径：worker_thread 读不了 asar 内的模块，
 * xlsx 已在 package.json build.asarUnpack 解包，主进程 require.resolve 给出的
 * app.asar 路径要换成 app.asar.unpacked 的真实文件路径；开发/测试环境无 asar
 * 段或解包文件不存在时原样返回。
 */
export function unpackAsarPath(p: string, exists: (candidate: string) => boolean = existsSync): string {
  const marker = `${p.includes('\\') ? '\\' : '/'}app.asar${p.includes('\\') ? '\\' : '/'}`
  const at = p.indexOf(marker)
  if (at < 0) return p
  const candidate = p.slice(0, at) + marker.replace('app.asar', 'app.asar.unpacked') + p.slice(at + marker.length)
  return exists(candidate) ? candidate : p
}

async function writeXlsxInWorker(filePath: string, rows: Array<Record<string, any>>, tableName: string, columnTypes?: Record<string, string>): Promise<void> {
  const { Worker } = await import('node:worker_threads')
  const XLSX = require('xlsx')
  // 列宽/筛选只看前 500 行，主进程算好传给 worker（与 applyLayout 一致）
  const probe: any = {}
  applyLayout(XLSX, probe, rows)
  const worker = new Worker(XLSX_WORKER_CODE, {
    eval: true,
    workerData: {
      xlsxPath: unpackAsarPath(require.resolve('xlsx')), filePath, sheet: sheetName(tableName),
      columnTypes: columnTypes || null, cols: probe['!cols'] || null, autofilter: probe['!autofilter'] || null
    }
  })
  try {
    const done = new Promise<void>((res, rej) => {
      let settled = false
      const ok = () => { if (!settled) { settled = true; res() } }
      const fail = (e: Error) => { if (!settled) { settled = true; rej(e) } }
      worker.once('message', (m: any) => m?.ok ? ok() : fail(new Error(m?.error || 'xlsx worker failed')))
      worker.once('error', fail)
      // 没收到结果就退出（哪怕退出码 0）也是失败，不能让导出永远挂着
      worker.once('exit', code => fail(new Error(`xlsx worker exit ${code}`)))
    })
    // 分片发送：一次性 postMessage 10 万行结构化克隆会阻塞主进程数百 ms
    for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
      worker.postMessage({ type: 'rows', rows: rows.slice(i, i + EXPORT_CHUNK) })
      await yieldLoop()
    }
    worker.postMessage({ type: 'done' })
    await done
  } finally {
    await worker.terminate().catch(() => { /* 已退出 */ })
  }
}

/** 异步流式导出：主进程事件循环不再被整表序列化/写盘冻结（Top12 #8） */
export async function writeRowsToFileAsync(filePath: string, rows: Array<Record<string, any>>, format: ExportFormat, tableName = 'result', dialect?: string, columnTypes?: Record<string, string>): Promise<void> {
  const ext = (filePath.toLowerCase().split('.').pop() || format) as string
  const kind = format === 'json' || ext === 'json' ? 'json'
    : format === 'markdown' || ext === 'md' ? 'markdown'
    : format === 'sql' || ext === 'sql' ? 'sql'
    : format === 'csv' || ext === 'csv' ? 'csv' : 'xlsx'
  // cleanRow 也分片做，避免大表 map 一次占满事件循环
  if (kind === 'sql') { await streamTextChunks(filePath, textChunks(rows, kind, tableName, dialect)); return }
  const data: Array<Record<string, any>> = new Array(rows.length)
  for (let i = 0; i < rows.length; i += EXPORT_CHUNK) {
    const end = Math.min(rows.length, i + EXPORT_CHUNK)
    for (let j = i; j < end; j++) data[j] = cleanRow(rows[j], kind === 'json')
    if (end < rows.length) await yieldLoop()
  }
  if (kind !== 'xlsx') {
    await streamTextChunks(filePath, textChunks(data, kind, tableName, dialect))
    return
  }
  for (let i = 0; i < data.length; i += EXPORT_CHUNK) {
    const end = Math.min(data.length, i + EXPORT_CHUNK)
    for (let j = i; j < end; j++) data[j] = neutralizeRow(data[j])
    if (end < data.length) await yieldLoop()
  }
  if (data.length >= XLSX_WORKER_MIN_ROWS) {
    // 大表只走 worker：失败直接抛错由调用方明示，不静默回落主进程
    // 分片建表 + 同步压缩写出（10 万行冻结 1.6–1.9s，P1-1）
    await writeXlsxInWorker(filePath, data, tableName, columnTypes)
    return
  }
  const XLSX = require('xlsx')
  const wb = await buildWorkbookChunked(XLSX, data, tableName, columnTypes)
  const buf: Buffer = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer', cellDates: true })
  await writeFile(filePath, buf)
}

/**
 * H5：按批流式导出。文本格式逐批序列化落盘，不攒整表；
 * xlsx 仍需建工作簿，批次先收集后走原 worker/分片路径（内存峰值只剩一份行数据）。
 */
export async function writeRowBatchesToFile(
  filePath: string,
  batches: AsyncIterable<Array<Record<string, any>>>,
  format: string,
  tableName = 'result',
  dialect?: string,
  columnTypes?: Record<string, string>,
  knownColumns?: string[]
): Promise<number> {
  const kind = format === 'md' ? 'markdown' : format
  if (kind === 'xlsx') {
    const rows: Array<Record<string, any>> = []
    for await (const batch of batches) rows.push(...batch)
    await writeRowsToFileAsync(filePath, rows, 'xlsx', tableName, dialect, columnTypes)
    return rows.length
  }
  let total = 0
  let cols = knownColumns?.length ? [...knownColumns] : []
  const chunks = async function* (): AsyncGenerator<string> {
    let headerDone = false
    let firstJson = true
    for await (const rawBatch of batches) {
      if (!rawBatch.length) continue
      if (!cols.length) cols = unionColumns(rawBatch)
      const batch = kind === 'sql' ? rawBatch : rawBatch.map(r => cleanRow(r, kind === 'json'))
      total += batch.length
      if (kind === 'json') {
        if (!headerDone) { yield '[\n'; headerDone = true }
        yield (firstJson ? '' : ',\n') + batch.map(r => JSON.stringify(r, null, 2).split('\n').map(l => '  ' + l).join('\n')).join(',\n')
        firstJson = false
      } else if (kind === 'markdown') {
        if (!headerDone) { yield `# ${tableName}\n\n| ${cols.map(markdownCell).join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |`; headerDone = true }
        yield '\n' + batch.map(r => `| ${cols.map(c => markdownCell(r[c])).join(' | ')} |`).join('\n')
      } else if (kind === 'sql') {
        const q = identQuoter(dialect)
        yield (headerDone ? '\n' : '') + batch.map(r => `INSERT INTO ${q(tableName)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => sqlLiteral(r[c], dialect)).join(', ')});`).join('\n')
        headerDone = true
      } else {
        // csv
        if (!headerDone) { yield '\ufeff' + cols.map(csvCell).join(','); headerDone = true }
        yield '\r\n' + batch.map(r => cols.map(c => csvCell(r[c])).join(',')).join('\r\n')
      }
    }
    if (kind === 'json') yield headerDone ? '\n]' : '[]'
    else if (kind === 'markdown' && !headerDone) yield `# ${tableName}\n\n(no rows)`
    else if (kind === 'csv' && !headerDone && cols.length) yield '\ufeff' + cols.map(csvCell).join(',')
  }
  await streamTextChunks(filePath, chunks())
  return total
}
