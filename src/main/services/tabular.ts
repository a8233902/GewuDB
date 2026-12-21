import { readFileSync, statSync } from 'node:fs'
import { IMPORT_LIMITS, assertImportShape, neutralizeSpreadsheetFormula, binaryText } from '../../shared/security'
import { XMLParser } from 'fast-xml-parser'
import { dedupeColumnNames, unionColumns } from '../../shared/batchM'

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

/** 读取表格文件为行对象数组（首行为列名） */
export function assertImportFileSize(filePath: string): void {
  const size = statSync(filePath).size
  if (size > IMPORT_LIMITS.fileBytes) throw new Error(`导入文件超过上限 ${Math.round(IMPORT_LIMITS.fileBytes / 1024 / 1024)} MB`)
}
export function readTableFile(filePath: string): Array<Record<string, any>> {
  assertImportFileSize(filePath)
  const XLSX = require('xlsx')
  const ext = (filePath.toLowerCase().split('.').pop() || '') as string
  if (ext === 'json') {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rows) ? parsed.rows : []); assertImportShape(rows); return rows
  }
  if (ext === 'tsv' || ext === 'txt') {
    const rows = parseDelimited(readFileSync(filePath, 'utf8'), '\t'); assertImportShape(rows); return rows
  }
  if (ext === 'xml') {
    const rows = readXml(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); assertImportShape(rows); return rows
  }
  if (ext === 'csv') {
    // 自写 RFC 4180 解析：xlsx 库会把带引号的空串 "" 与 NULL 的空字段都读成 null，
    // 且把日期串读成 Excel 序列号、'00123' 读成 123。自写解析保留引号信息与原文。
    const rows = parseDelimited(readFileSync(filePath, 'utf8'), ',', true); assertImportShape(rows); return rows
  }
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
 */
export function parseDelimited(text: string, sep: string, coerceNumbers = false): Array<Record<string, any>> {
  const src = text.replace(/^\uFEFF/, '')
  const records: DelimitedCell[][] = []
  let record: DelimitedCell[] = []
  let field = ''
  let quoted = false
  let inQuotes = false
  let fieldStarted = false
  const pushField = () => { record.push({ value: field, quoted }); field = ''; quoted = false; fieldStarted = false }
  const pushRecord = () => {
    pushField()
    // 跳过空行（单个不带引号的空字段）；只有一列且值为空串的真实行写成 "" 不会被误跳
    if (!(record.length === 1 && !record[0].quoted && record[0].value === '')) records.push(record)
    record = []
  }
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
      } else field += ch
      continue
    }
    if (ch === '"' && !fieldStarted) { inQuotes = true; quoted = true; fieldStarted = true; continue }
    if (ch === sep) { pushField(); continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++
      pushRecord()
      continue
    }
    field += ch
    fieldStarted = true
  }
  // 末行无换行符也要收；文件以换行结尾时 record 为空且 field 未开始，不补空行
  if (fieldStarted || record.length) pushRecord()
  if (!records.length) return []
  if (records.length - 1 > IMPORT_LIMITS.rows) throw new Error(`导入行数超过上限 ${IMPORT_LIMITS.rows}`)
  const headers = dedupeColumnNames(records[0].map(c => c.value)) // M11 重名表头不覆盖
  if (headers.length > IMPORT_LIMITS.columns) throw new Error(`导入列数超过上限 ${IMPORT_LIMITS.columns}`)
  return records.slice(1).map(cells => {
    const row: Record<string, any> = {}
    headers.forEach((h, i) => {
      const cell = cells[i]
      if (!cell || (!cell.quoted && cell.value === '')) row[h] = null
      else if (coerceNumbers && !cell.quoted && NUMERIC_RE.test(cell.value)) row[h] = Number(cell.value)
      else row[h] = cell.value
    })
    return row
  })
}

/**
 * 读取 XML 行集。格式（本工具导出的即为该结构，也兼容 <row><列名>值</列名></row>）：
 * <rows><row><col name="id">1</col><col name="name">a</col></row></rows>
 * NULL 写成 <col name="x" nil="true"></col>，空串写成 <col name="x"></col>，两者可区分。
 */
export function readXml(text: string): Array<Record<string, any>> {
  if (Buffer.byteLength(text, 'utf8') > IMPORT_LIMITS.fileBytes) throw new Error('XML 文件超过导入上限')
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('XML 不允许 DOCTYPE/ENTITY 声明')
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

const escXml = (v: any): string => String(binaryText(v) ?? v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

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
  const s = bin ?? (typeof v === 'string' ? neutralizeSpreadsheetFormula(v) : String(v))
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
