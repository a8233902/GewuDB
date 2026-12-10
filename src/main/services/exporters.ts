import { writeFileSync } from 'node:fs'

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'sql' | 'markdown'

/** 把结果集写入磁盘（统一在主进程完成，避免渲染层无 fs 权限） */
export function writeRowsToFile(filePath: string, rows: Array<Record<string, any>>, format: ExportFormat, tableName = 'result'): void {
  const XLSX = require('xlsx')
  const ext = (filePath.toLowerCase().split('.').pop() || format) as string
  const data = rows.map(cleanRow)

  if (format === 'json' || ext === 'json') {
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
    return
  }
  if (format === 'markdown' || ext === 'md') {
    writeFileSync(filePath, toMarkdown(data, tableName), 'utf8')
    return
  }
  if (format === 'sql' || ext === 'sql') {
    writeFileSync(filePath, toInsertSql(data, tableName), 'utf8')
    return
  }
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.json_to_sheet(data)
  XLSX.utils.book_append_sheet(wb, ws, tableName.slice(0, 31) || 'Sheet1')
  XLSX.writeFile(wb, filePath, { bookType: ext === 'csv' || format === 'csv' ? 'csv' : 'xlsx' })
}

function cleanRow(row: Record<string, any>): Record<string, any> {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) {
    if (v && typeof v === 'object' && (v as any).__binary) out[k] = `[binary ${(v as any).size} bytes]`
    else if (v && typeof v === 'object') out[k] = JSON.stringify(v)
    else out[k] = v
  }
  return out
}

function sqlLiteral(v: any): string {
  if (v === null || v === undefined || v === '') return 'NULL'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return `'${String(v).replaceAll("'", "''")}'`
}

function toInsertSql(rows: Array<Record<string, any>>, tableName: string): string {
  if (!rows.length) return ''
  const cols = Object.keys(rows[0])
  const q = (s: string) => `"${s.replaceAll('"', '""')}"`
  return rows.map(r => `INSERT INTO ${q(tableName)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => sqlLiteral(r[c])).join(', ')});`).join('\n')
}

function toMarkdown(rows: Array<Record<string, any>>, title: string): string {
  if (!rows.length) return `# ${title}\n\n(no rows)`
  const cols = Object.keys(rows[0])
  const lines = [`# ${title}`, '', `| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`]
  for (const r of rows) lines.push(`| ${cols.map(c => String(r[c] ?? '').replaceAll('|', '\\|')).join(' | ')} |`)
  return lines.join('\n')
}
