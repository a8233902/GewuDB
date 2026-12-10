import { readFileSync } from 'node:fs'
import { XMLParser } from 'fast-xml-parser'

/**
 * 表格类文件的统一读写：xlsx / xls / csv / json / tsv / xml。
 * 导入、导出、字段映射预检都走这里，保证格式支持一致。
 */

const toArray = <T,>(v: any): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])

/** 读取表格文件为行对象数组（首行为列名） */
export function readTableFile(filePath: string): Array<Record<string, any>> {
  const XLSX = require('xlsx')
  const ext = (filePath.toLowerCase().split('.').pop() || '') as string
  if (ext === 'json') {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rows) ? parsed.rows : [])
  }
  if (ext === 'tsv' || ext === 'txt') {
    return readDelimited(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''), '\t')
  }
  if (ext === 'xml') {
    return readXml(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  }
  if (ext === 'csv') {
    // CSV 统一按 UTF-8 文本读取，避免中文列名被按 codepage 解析成乱码
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const wb = XLSX.read(text, { type: 'string', raw: false })
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null })
  }
  const wb = XLSX.readFile(filePath)
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null })
}

function readDelimited(text: string, sep: string): Array<Record<string, any>> {
  const lines = text.split(/\r?\n/).filter(l => l.length > 0)
  if (!lines.length) return []
  const headers = lines[0].split(sep)
  return lines.slice(1).map(line => {
    const cells = line.split(sep)
    const row: Record<string, any> = {}
    headers.forEach((h, i) => { row[h] = cells[i] === undefined || cells[i] === '' ? null : cells[i] })
    return row
  })
}

/**
 * 读取 XML 行集。格式（本工具导出的即为该结构，也兼容 <row><列名>值</列名></row>）：
 * <rows><row><col name="id">1</col><col name="name">a</col></row></rows>
 */
export function readXml(text: string): Array<Record<string, any>> {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, trimValues: true })
  const doc = parser.parse(text) as any
  const rowNodes = toArray<any>(doc?.rows?.row ?? doc?.row ?? doc?.data?.row)
  if (!rowNodes.length) return []
  return rowNodes.map(rn => {
    const row: Record<string, any> = {}
    const cols = toArray<any>(rn?.col)
    if (cols.length) {
      for (const c of cols) {
        const name = c && c['@_name'] !== undefined ? String(c['@_name']) : ''
        const val = c && typeof c === 'object' ? (c['#text'] === undefined ? null : c['#text']) : (c === undefined ? null : c)
        if (name) row[name] = val === '' ? null : val
      }
      return row
    }
    // 兼容 <row><id>1</id></row> 形式
    for (const [k, v] of Object.entries(rn || {})) {
      if (k.startsWith('@_')) continue
      row[k] = v && typeof v === 'object' ? ((v as any)['#text'] ?? null) : (v === undefined ? null : v)
    }
    return row
  })
}

const escXml = (v: any): string => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 生成 XML 行集文本 */
export function toXmlText(rows: Array<Record<string, any>>): string {
  const cols = rows.length ? Object.keys(rows[0]) : []
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<rows>']
  for (const r of rows) {
    out.push('  <row>')
    for (const c of cols) out.push(`    <col name="${escXml(c)}">${escXml(r[c])}</col>`)
    out.push('  </row>')
  }
  out.push('</rows>')
  return out.join('\n')
}

/** 生成 TSV 文本（制表符分隔，单元格内的制表/换行压成空格） */
export function toTsvText(rows: Array<Record<string, any>>): string {
  const cols = rows.length ? Object.keys(rows[0]) : []
  const cell = (v: any) => String(v ?? '').replace(/[\t\r\n]+/g, ' ')
  const lines = [cols.join('\t')]
  for (const r of rows) lines.push(cols.map(c => cell(r[c])).join('\t'))
  return lines.join('\n')
}