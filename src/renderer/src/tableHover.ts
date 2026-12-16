/**
 * 表名悬停浮层（对齐 DBX / Navicat）：
 * 鼠标停在 FROM/JOIN 后的表名或它的别名上，弹出表结构 DDL，可搜索、可复制。
 *
 * 这里全部用原生 DOM，不引 React —— CodeMirror 的 hoverTooltip 只接受 DOM 节点，
 * 走 React 还得再挂一次 root，反而更重。
 */

import { tPlain } from './i18n'

export interface HoverColumn {
  name: string
  type: string
  nullable?: boolean
  defaultValue?: string | null
  autoIncrement?: boolean
  comment?: string
}

export interface HoverTableMeta {
  name?: string
  kind?: string
  comment?: string
  ddl?: string
  columns?: HoverColumn[]
  primaryKeys?: string[]
}

/** 按数据库方言包标识符：MySQL 反引号 / SQL Server 方括号 / PostgreSQL 双引号 */
export function quoteHoverIdent(type: string | undefined, name: string): string {
  if (type === 'mssql') return `[${name.replace(/]/g, ']]')}]`
  if (type === 'postgres' || type === 'postgresql') return `"${name.replace(/"/g, '""')}"`
  return `\`${name.replace(/`/g, '``')}\``
}

/**
 * 元数据里没有现成 DDL 时（非 MySQL / 视图等），按列信息拼一份 CREATE TABLE。
 * MySQL 的 tableMeta 自带 SHOW CREATE TABLE 原文，优先用原文，保证和客户端里看到的一致。
 */
export function buildTableDdl(connType: string | undefined, table: string, tm: HoverTableMeta): string {
  const q = (s: string) => quoteHoverIdent(connType, s)
  const cols = (tm.columns || []).map(c => {
    let line = `  ${q(c.name)} ${c.type}`
    if (c.nullable === false) line += ' NOT NULL'
    if (c.autoIncrement && connType !== 'mssql') line += ' AUTO_INCREMENT'
    if (c.defaultValue != null && String(c.defaultValue) !== '') line += ` DEFAULT ${c.defaultValue}`
    if (c.comment) line += ` COMMENT '${String(c.comment).replace(/'/g, "''")}'`
    return line
  })
  if (tm.primaryKeys?.length) cols.push(`  PRIMARY KEY (${tm.primaryKeys.map(q).join(', ')})`)
  const tail = tm.comment ? ` COMMENT='${String(tm.comment).replace(/'/g, "''")}'` : ''
  return `CREATE TABLE ${q(table)} (\n${cols.join(',\n')}\n)${tail};`
}

/** 光标处的限定标识符（db.table / alias / `db-name`.table），只认标识符字符与点 */
export function identifierAt(text: string, pos: number): { from: number; to: number; parts: string[] } | null {
  const isIdent = (ch: string) => !!ch && /[\w$`"[\]\.-]/.test(ch)
  let p = pos
  if (!isIdent(text[p] || '') && p > 0 && isIdent(text[p - 1])) p--
  if (!isIdent(text[p] || '')) return null
  let from = p
  let to = p + 1
  while (from > 0 && isIdent(text[from - 1])) from--
  while (to < text.length && isIdent(text[to])) to++
  let raw = text.slice(from, to)
  const lead = raw.match(/^\.+/)?.[0].length || 0
  raw = raw.slice(lead).replace(/\.+$/, '')
  if (!raw) return null
  from += lead
  to = from + raw.length
  // 引号感知拆分，别把 "[db.name]" / `db-name`.t 拆坏
  const parts: string[] = []
  let cur = ''
  let quote = ''
  for (const ch of raw) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') { quote = ch === '[' ? ']' : ch; cur += ch; continue }
    if (ch === '.') { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) parts.push(cur.trim())
  const unquote = (s: string) => s.replace(/^([`"[])|([`"\]])$/g, '').replace(/""/g, '"')
  return { from, to, parts: parts.map(unquote) }
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * DDL 着色（对齐 DBX 的 Shiki 配色）：关键字与类型名红、带引号的标识符和字符串蓝，其余原样。
 * DEFAULT / COMMENT 故意不归进关键字 —— DBX 里这两个词是正文色，染红反而对不上。
 */
const DDL_KEYWORDS = new Set((
  'CREATE TABLE NOT NULL PRIMARY KEY UNIQUE INDEX AUTO_INCREMENT ENGINE CHARSET COLLATE CONSTRAINT FOREIGN ' +
  'REFERENCES ON AS AND OR IF EXISTS SET VALUES INSERT UPDATE DELETE WHERE SELECT FROM JOIN LEFT RIGHT INNER ' +
  'OUTER FULL CROSS GROUP BY ORDER HAVING LIMIT OFFSET UNION ALL DISTINCT CASE WHEN THEN ELSE END IN IS LIKE ' +
  'BETWEEN USING CASCADE RESTRICT NO ACTION TEMPORARY VIEW REPLACE IGNORE DUPLICATE ' +
  'varchar char int integer bigint smallint tinyint mediumint decimal numeric float double real date datetime ' +
  'timestamp time year text tinytext mediumtext longtext blob tinyblob mediumblob longblob json enum bit binary ' +
  'varbinary uuid boolean bool serial money nvarchar nchar ntext image uniqueidentifier'
).toUpperCase().split(' '))
const DDL_TOKEN = /(`[^`]*`|"[^"]*"|\[[^\]]*\]|'(?:[^']|'')*')|([A-Za-z_][\w$]*)/g

const highlightDdl = (ddl: string): string => {
  let out = ''
  let last = 0
  DDL_TOKEN.lastIndex = 0
  for (let m = DDL_TOKEN.exec(ddl); m; m = DDL_TOKEN.exec(ddl)) {
    out += escapeHtml(ddl.slice(last, m.index))
    const text = m[0]
    if (m[1]) out += `<span class="tk-id">${escapeHtml(text)}</span>`
    else if (DDL_KEYWORDS.has(text.toUpperCase())) out += `<span class="tk-kw">${escapeHtml(text)}</span>`
    else out += escapeHtml(text)
    last = m.index + text.length
  }
  return out + escapeHtml(ddl.slice(last))
}

/**
 * 在已着色的 DOM 上按文本节点包 <mark>，不破坏外层的着色 span。
 * 匹配域是 textContent（着色后换行仍是真实换行符），跨节点的命中按节点分段各自包一层。
 */
const markMatches = (root: HTMLElement, needle: string): number => {
  const nodes: { node: Text; start: number }[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let offset = 0
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    nodes.push({ node: n, start: offset })
    offset += n.data.length
  }
  const hay = nodes.map(n => n.node.data).join('').toLowerCase()
  const ranges: [number, number][] = []
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) ranges.push([i, i + needle.length])
  if (!ranges.length) return 0
  for (const { node, start } of nodes) {
    const end = start + node.data.length
    if (!ranges.some(([a, b]) => a < end && b > start)) continue
    const frag = document.createDocumentFragment()
    let cursor = start
    for (const [a, b] of ranges) {
      if (b <= start) continue
      if (a >= end) break
      const from = Math.max(a, start)
      const to = Math.min(b, end)
      if (from > cursor) frag.appendChild(document.createTextNode(node.data.slice(cursor - start, from - start)))
      const mark = document.createElement('mark')
      mark.textContent = node.data.slice(from - start, to - start)
      frag.appendChild(mark)
      cursor = to
    }
    if (cursor < end) frag.appendChild(document.createTextNode(node.data.slice(cursor - start)))
    node.replaceWith(frag)
  }
  return ranges.length
}

/**
 * DDL 浮层：标题 + 类型/注释 + 搜索框 + 可滚动 DDL。
 * 搜索是纯前端高亮，不重新取元数据；回车 / Esc 都留在输入框里，不能传给编辑器。
 */
export function createTableHoverDom(opts: {
  table: string
  kind?: string
  comment?: string
  ddl: string
  onCopy: (text: string) => void
}): HTMLElement {
  const dom = document.createElement('div')
  dom.className = 'tbl-hover'

  const head = document.createElement('div')
  head.className = 'tbl-hover-head'
  const title = document.createElement('span')
  title.className = 'tbl-hover-title'
  title.textContent = opts.table
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'tbl-hover-copy'
  copy.textContent = tPlain('复制 DDL')
  copy.title = tPlain('复制 DDL')
  copy.addEventListener('click', e => {
    e.preventDefault()
    e.stopPropagation()
    opts.onCopy(opts.ddl)
  })
  head.append(title, copy)
  dom.appendChild(head)

  const sub = document.createElement('div')
  sub.className = 'tbl-hover-sub'
  sub.textContent = [opts.kind === 'view' ? tPlain('视图') : tPlain('表'), opts.comment?.trim()].filter(Boolean).join(' · ')
  dom.appendChild(sub)

  const search = document.createElement('input')
  search.className = 'tbl-hover-q'
  search.type = 'text'
  search.placeholder = tPlain('搜索列…')
  search.spellcheck = false
  search.autocomplete = 'off'
  dom.appendChild(search)

  const pre = document.createElement('div')
  pre.className = 'tbl-hover-ddl'
  dom.appendChild(pre)

  const status = document.createElement('div')
  status.className = 'tbl-hover-status'
  dom.appendChild(status)

  const baseHtml = highlightDdl(opts.ddl)
  const render = (query: string) => {
    const q = query.trim().toLowerCase()
    pre.innerHTML = baseHtml
    if (!q) {
      status.textContent = ''
      return
    }
    const count = markMatches(pre, q)
    status.textContent = count ? tPlain('{n} 处匹配', { n: count }) : tPlain('没有匹配的列')
    pre.querySelector('mark')?.scrollIntoView({ block: 'nearest' })
  }

  search.addEventListener('input', () => render(search.value))
  search.addEventListener('keydown', e => {
    e.stopPropagation()
    if (e.key === 'Escape') {
      if (search.value) { search.value = ''; render('') } else search.blur()
    }
  })
  // 浮层里的点击/按键不能冒泡到编辑器，否则一按就失焦、tooltip 跟着消失
  dom.addEventListener('mousedown', e => e.stopPropagation())
  dom.addEventListener('keydown', e => e.stopPropagation())

  render('')
  return dom
}
