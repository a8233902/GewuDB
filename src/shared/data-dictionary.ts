import type { TableMeta } from './types'

/**
 * 数据字典生成（纯函数，渲染层取 meta 后调用；不新增 IPC）。
 * 内容：每张表/视图/集合的列（名/类型/可空/默认值/主键/自增/注释）、索引、外键。
 * 格式：Markdown / HTML 文本，以及可喂给现有 xlsx 导出的扁平行。
 */

export type DataDictionaryFormat = 'markdown' | 'html' | 'xlsx'

export interface DataDictionaryInput {
  database: string
  /** 连接名（可选，写进标题） */
  connectionName?: string
  tables: TableMeta[]
  /** 生成时间文本（调用方传入，便于测试确定性） */
  generatedAt?: string
}

const kindLabel = (kind: string): string =>
  kind === 'view' ? '视图' : kind === 'collection' ? '集合' : kind === 'key' ? '键' : '表'

const mdCell = (v: unknown): string =>
  String(v ?? '').replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>')

const htmlCell = (v: unknown): string =>
  String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/\r\n|\r|\n/g, '<br>')

function fkText(t: TableMeta): Array<{ name: string; text: string }> {
  return (t.foreignKeys || []).map(fk => ({
    name: fk.name || '',
    text: `${(fk.columns || []).join(', ')} → ${fk.refTable}(${(fk.refColumns || []).join(', ')})`
      + (fk.onDelete ? ` ON DELETE ${fk.onDelete}` : '')
      + (fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : '')
  }))
}

export function buildDataDictionaryMarkdown(input: DataDictionaryInput): string {
  const lines: string[] = []
  lines.push(`# 数据字典：${input.database}`)
  lines.push('')
  if (input.connectionName) lines.push(`- 连接：${input.connectionName}`)
  lines.push(`- 对象数：${input.tables.length}`)
  if (input.generatedAt) lines.push(`- 生成时间：${input.generatedAt}`)
  lines.push('')
  if (!input.tables.length) lines.push('（该数据库没有表/视图/集合）')
  for (const t of input.tables) {
    lines.push(`## ${t.name}（${kindLabel(t.kind)}）`)
    lines.push('')
    if (t.comment) lines.push(`> ${mdCell(t.comment)}`, '')
    if (t.rowCount != null) lines.push(`- 估算行数：${t.rowCount}`, '')
    lines.push('| 列名 | 类型 | 可空 | 默认值 | 主键 | 自增 | 注释 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const c of t.columns || []) {
      lines.push(`| ${mdCell(c.name)} | ${mdCell(c.type)} | ${c.nullable ? '是' : '否'} | ${mdCell(c.defaultValue ?? '')} | ${c.primaryKey ? '✓' : ''} | ${c.autoIncrement ? '✓' : ''} | ${mdCell(c.comment)} |`)
    }
    if (!(t.columns || []).length) lines.push('| （无列信息） |  |  |  |  |  |  |')
    lines.push('')
    const idx = t.indexes || []
    if (idx.length) {
      lines.push('**索引**', '', '| 名称 | 列 | 唯一 | 主键 |', '| --- | --- | --- | --- |')
      for (const i of idx) lines.push(`| ${mdCell(i.name)} | ${mdCell((i.columns || []).join(', '))} | ${i.unique ? '✓' : ''} | ${i.primary ? '✓' : ''} |`)
      lines.push('')
    }
    const fks = fkText(t)
    if (fks.length) {
      lines.push('**外键**', '', '| 名称 | 引用 |', '| --- | --- |')
      for (const f of fks) lines.push(`| ${mdCell(f.name)} | ${mdCell(f.text)} |`)
      lines.push('')
    }
  }
  return lines.join('\n')
}

export function buildDataDictionaryHtml(input: DataDictionaryInput): string {
  const out: string[] = []
  out.push('<!DOCTYPE html>', '<html lang="zh-CN">', '<head>', '<meta charset="utf-8">')
  out.push(`<title>数据字典：${htmlCell(input.database)}</title>`)
  out.push('<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;margin:24px;color:#1f2328}'
    + 'table{border-collapse:collapse;margin:8px 0 20px}th,td{border:1px solid #d0d7de;padding:5px 10px;text-align:left;font-size:13px}'
    + 'th{background:#f6f8fa}h2{margin:28px 0 6px}.meta{color:#57606a;font-size:13px}</style>')
  out.push('</head>', '<body>')
  out.push(`<h1>数据字典：${htmlCell(input.database)}</h1>`)
  const meta: string[] = []
  if (input.connectionName) meta.push(`连接：${htmlCell(input.connectionName)}`)
  meta.push(`对象数：${input.tables.length}`)
  if (input.generatedAt) meta.push(`生成时间：${htmlCell(input.generatedAt)}`)
  out.push(`<p class="meta">${meta.join(' · ')}</p>`)
  if (!input.tables.length) out.push('<p>（该数据库没有表/视图/集合）</p>')
  for (const t of input.tables) {
    out.push(`<h2>${htmlCell(t.name)}（${kindLabel(t.kind)}）</h2>`)
    if (t.comment) out.push(`<p class="meta">${htmlCell(t.comment)}</p>`)
    if (t.rowCount != null) out.push(`<p class="meta">估算行数：${t.rowCount}</p>`)
    out.push('<table>', '<thead><tr><th>列名</th><th>类型</th><th>可空</th><th>默认值</th><th>主键</th><th>自增</th><th>注释</th></tr></thead>', '<tbody>')
    for (const c of t.columns || []) {
      out.push(`<tr><td>${htmlCell(c.name)}</td><td>${htmlCell(c.type)}</td><td>${c.nullable ? '是' : '否'}</td>`
        + `<td>${htmlCell(c.defaultValue ?? '')}</td><td>${c.primaryKey ? '✓' : ''}</td>`
        + `<td>${c.autoIncrement ? '✓' : ''}</td><td>${htmlCell(c.comment)}</td></tr>`)
    }
    if (!(t.columns || []).length) out.push('<tr><td colspan="7">（无列信息）</td></tr>')
    out.push('</tbody>', '</table>')
    const idx = t.indexes || []
    if (idx.length) {
      out.push('<h3>索引</h3>', '<table>', '<thead><tr><th>名称</th><th>列</th><th>唯一</th><th>主键</th></tr></thead>', '<tbody>')
      for (const i of idx) {
        out.push(`<tr><td>${htmlCell(i.name)}</td><td>${htmlCell((i.columns || []).join(', '))}</td><td>${i.unique ? '✓' : ''}</td><td>${i.primary ? '✓' : ''}</td></tr>`)
      }
      out.push('</tbody>', '</table>')
    }
    const fks = fkText(t)
    if (fks.length) {
      out.push('<h3>外键</h3>', '<table>', '<thead><tr><th>名称</th><th>引用</th></tr></thead>', '<tbody>')
      for (const f of fks) out.push(`<tr><td>${htmlCell(f.name)}</td><td>${htmlCell(f.text)}</td></tr>`)
      out.push('</tbody>', '</table>')
    }
  }
  out.push('</body>', '</html>')
  return out.join('\n')
}

const indexText = (i: NonNullable<TableMeta['indexes']>[number]): string =>
  `${i.name}(${(i.columns || []).join(', ')})${i.unique ? ' 唯一' : ''}${i.primary ? ' 主键' : ''}`

/**
 * Excel 版扁平行：一行一列，喂给现有 writeData(xlsx)。
 * 「索引」只写该列实际参与的索引（复合索引在每个参与列行各出现一次），
 * 不再把整表索引汇总重复到每一列行（非主键列也挂 PRIMARY 易误读）；
 * 无列信息的表保留一行整表索引汇总。外键仍为表级汇总。
 * Markdown/HTML 版索引是独立小节表，无此重复问题。
 */
export function dataDictionaryRows(input: DataDictionaryInput): Array<Record<string, any>> {
  const rows: Array<Record<string, any>> = []
  for (const t of input.tables) {
    const indexes = t.indexes || []
    const fkStr = fkText(t).map(f => `${f.name}: ${f.text}`).join('; ')
    const cols = t.columns || []
    if (!cols.length) {
      rows.push({
        '数据库': input.database, '表名': t.name, '对象类型': kindLabel(t.kind), '表注释': t.comment || '',
        '列名': '', '类型': '', '可空': '', '默认值': '', '主键': '', '自增': '', '列注释': '',
        '索引': indexes.map(indexText).join('; '), '外键': fkStr
      })
      continue
    }
    for (const c of cols) {
      const idxText = indexes
        .filter(i => (i.columns || []).includes(c.name))
        .map(indexText)
        .join('; ')
      rows.push({
        '数据库': input.database, '表名': t.name, '对象类型': kindLabel(t.kind), '表注释': t.comment || '',
        '列名': c.name, '类型': c.type, '可空': c.nullable ? '是' : '否',
        '默认值': c.defaultValue ?? '', '主键': c.primaryKey ? '✓' : '', '自增': c.autoIncrement ? '✓' : '',
        '列注释': c.comment || '', '索引': idxText, '外键': fkStr
      })
    }
  }
  return rows
}
