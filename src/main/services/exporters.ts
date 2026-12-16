import { writeFileSync } from 'node:fs'

export type ExportFormat = 'csv' | 'json' | 'xlsx' | 'sql' | 'markdown'

/** 把结果集写入磁盘（统一在主进程完成，避免渲染层无 fs 权限）。dialect 只影响 INSERT 脚本的标识符引号 */
export function writeRowsToFile(filePath: string, rows: Array<Record<string, any>>, format: ExportFormat, tableName = 'result', dialect?: string): void {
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
    writeFileSync(filePath, toInsertSql(data, tableName, dialect), 'utf8')
    return
  }
  // CSV 自己写：xlsx 的 csv 导出不带 BOM，Excel 双击打开中文会变乱码
  if (format === 'csv' || ext === 'csv') {
    writeFileSync(filePath, '\ufeff' + toCsv(data), 'utf8')
    return
  }

  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.json_to_sheet(data, { cellDates: true })
  applyLayout(XLSX, ws, data)
  XLSX.utils.book_append_sheet(wb, ws, sheetName(tableName))
  XLSX.writeFile(wb, filePath, { bookType: 'xlsx', cellDates: true })
}

/** 列宽按内容自适应（中文按 2 个字符宽算），并给表头挂上筛选箭头 */
function applyLayout(XLSX: any, ws: any, data: Array<Record<string, any>>): void {
  const cols = Object.keys(data[0] || {})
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

function cellText(v: any): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ')
  const s = String(v)
  return s.length > 200 ? s.slice(0, 200) : s
}

/** 工作表名要去掉 Excel 不接受的字符，且不超过 31 字 */
function sheetName(name: string): string {
  const clean = String(name || 'result').replace(/[[\]:*?/\\]/g, '_').trim()
  return (clean || 'Sheet1').slice(0, 31)
}

function cleanRow(row: Record<string, any>): Record<string, any> {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) {
    if (v && typeof v === 'object' && (v as any).__binary) out[k] = `[binary ${(v as any).size} bytes]`
    else if (v instanceof Date) out[k] = v
    else if (v && typeof v === 'object') out[k] = JSON.stringify(v)
    else out[k] = v
  }
  return out
}

/** CSV 文本（RFC 4180：含逗号/引号/换行的字段整体加引号） */
function toCsv(data: Array<Record<string, any>>): string {
  if (!data.length) return ''
  const cols = Object.keys(data[0])
  const esc = (v: any) => {
    const s = v === null || v === undefined ? '' : String(v)
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  }
  const lines = [cols.map(esc).join(',')]
  for (const r of data) lines.push(cols.map(c => esc(r[c])).join(','))
  return lines.join('\r\n')
}

function sqlLiteral(v: any): string {
  if (v === null || v === undefined || v === '') return 'NULL'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return `'${String(v).replaceAll("'", "''")}'`
}

function toInsertSql(rows: Array<Record<string, any>>, tableName: string, dialect?: string): string {
  if (!rows.length) return ''
  const cols = Object.keys(rows[0])
  const q = identQuoter(dialect)
  return rows.map(r => `INSERT INTO ${q(tableName)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => sqlLiteral(r[c])).join(', ')});`).join('\n')
}

/** 标识符引号按方言：MySQL/MariaDB 反引号、SQL Server 方括号、PG/SQLite 双引号，未知按 MySQL（本项目主用） */
function identQuoter(dialect?: string): (n: string) => string {
  const d = (dialect || 'mysql').toLowerCase()
  if (d === 'mssql' || d === 'sqlserver') return n => `[${n.replaceAll(']', ']]')}]`
  if (d === 'postgres' || d === 'postgresql' || d === 'sqlite' || d === 'oracle') return n => `"${n.replaceAll('"', '""')}"`
  return n => '`' + n.replaceAll('`', '``') + '`'
}

function toMarkdown(rows: Array<Record<string, any>>, title: string): string {
  if (!rows.length) return `# ${title}\n\n(no rows)`
  const cols = Object.keys(rows[0])
  const lines = [`# ${title}`, '', `| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`]
  for (const r of rows) lines.push(`| ${cols.map(c => String(r[c] ?? '').replaceAll('|', '\\|')).join(' | ')} |`)
  return lines.join('\n')
}
