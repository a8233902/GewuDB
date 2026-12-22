/**
 * 筛选面板的准则模型
 *
 * 面板是「扁平的准则行列表」，其中夹着 `(` / `)` 两种括号行：
 *
 *   a 包含 x  and
 *   (                       ← 括号行（自成一行，子行缩进）
 *       b = 1  or
 *       c = 2
 *   )                       ← 右括号行
 *
 * 这里提供三件事，主进程与渲染进程共用：
 *   1. filterDepths()  每行的缩进层级（UI 用）
 *   2. buildFilterTree() 扁平行 → 括号树（SQL / Mongo 生成用）
 *   3. treeToSql() / treeToMongo() 括号树 → WHERE 片段 / Mongo 过滤器
 */

import type { FilterCondition } from './types'
import { likePatternFor, coerceTypedFilterValue, LIKE_ESCAPE_CHAR } from './batchM'

/** 一行的种类：普通准则 / 左括号 / 右括号 */
export type FilterRowKind = 'cond' | 'open' | 'close'

export const rowKind = (r: FilterCondition): FilterRowKind =>
  r?.kind === 'open' || r?.kind === 'close' ? r.kind : 'cond'

/**
 * 每行的显示层级：`(` 用自己所在层，`)` 用它闭合的那一层，
 * 保证括号和它的子行缩进一致
 */
export function filterDepths(rows: FilterCondition[]): number[] {
  const out: number[] = []
  let d = 0
  for (const r of rows || []) {
    if (rowKind(r) === 'close') {
      d = Math.max(0, d - 1)
      out.push(d)
      continue
    }
    out.push(d)
    if (rowKind(r) === 'open') d++
  }
  return out
}

/** 该行之后、同一层级上的第一个「非右括号」行的下标；没有则 -1（用于决定是否显示 and/or） */
export function nextSibling(rows: FilterCondition[], i: number, depths?: number[]): number {
  const ds = depths || filterDepths(rows)
  const d = ds[i]
  for (let j = i + 1; j < rows.length; j++) {
    if (ds[j] !== d) continue
    if (rowKind(rows[j]) === 'close') return -1
    return j
  }
  return -1
}

/** 该行是否为本层的最后一行 */
export function isLastOfLevel(rows: FilterCondition[], i: number, depths?: number[]): boolean {
  const ds = depths || filterDepths(rows)
  const d = ds[i]
  for (let j = i + 1; j < rows.length; j++) if (ds[j] === d) return false
  return true
}

/** 左括号行 → 对应右括号行的下标；找不到返回 -1 */
export function matchClose(rows: FilterCondition[], openIdx: number): number {
  let d = 0
  for (let j = openIdx; j < rows.length; j++) {
    const k = rowKind(rows[j])
    if (k === 'open') d++
    else if (k === 'close') { d--; if (d === 0) return j }
  }
  return -1
}

/** 右括号行 → 对应左括号行的下标；找不到返回 -1 */
export function matchOpen(rows: FilterCondition[], closeIdx: number): number {
  let d = 0
  for (let j = closeIdx; j >= 0; j--) {
    const k = rowKind(rows[j])
    if (k === 'close') d++
    else if (k === 'open') { d--; if (d === 0) return j }
  }
  return -1
}

/** 括号树节点 */
export interface FilterNodeCond { kind: 'cond'; row: FilterCondition }
export interface FilterNodeGroup { kind: 'group'; children: FilterNode[]; join: 'and' | 'or' }
export type FilterNode = FilterNodeCond | FilterNodeGroup

/**
 * 扁平行 → 括号树。未勾选的行被跳过；被取消勾选的左括号会把整组一起跳过；
 * 括号不配对时容错处理（多余的右括号忽略，未闭合的左括号自动闭合）。
 */
export function buildFilterTree(rows: FilterCondition[]): FilterNode[] {
  const root: FilterNode[] = []
  const stack: Array<{ list: FilterNode[]; group?: FilterNodeGroup }> = [{ list: root }]
  let skip = 0
  for (const r of rows || []) {
    if (!r) continue
    const k = rowKind(r)
    if (k === 'open') {
      if (skip > 0 || r.enabled === false) { skip++; continue }
      const g: FilterNodeGroup = { kind: 'group', children: [], join: 'and' }
      stack[stack.length - 1].list.push(g)
      stack.push({ list: g.children, group: g })
      continue
    }
    if (k === 'close') {
      if (skip > 0) { skip--; continue }
      if (stack.length > 1) {
        const top = stack.pop()!
        if (top.group) top.group.join = r.join === 'or' ? 'or' : 'and'
      }
      continue
    }
    if (skip > 0 || r.enabled === false || !r.field) continue
    stack[stack.length - 1].list.push({ kind: 'cond', row: r })
  }
  return root
}

/** 单条准则 → SQL 片段（值为空时返回空串，整行忽略；） */
export interface WhereSqlOptions {
  quote: (field: string) => string
  /** 文本类运算符参与比较前先转文本（数值列也能「包含」） */
  text?: (col: string) => string
  like?: 'LIKE' | 'ILIKE'
  /** 把绑定值转成占位符文本（同时收集参数）；状态栏回显时直接返回字面量 */
  value: (v: any) => string
  /** 列类型查询（M9 按类型强转筛选值）；不给则原样字符串 */
  columnType?: (field: string) => string | undefined
}

/** 允许的筛选运算符白名单（op 来自 IPC，必须校验，防止 SQL 注入） */
const OPS = new Set(['=', '<>', '>', '>=', '<', '<=', 'contains', 'notContains', 'startsWith', 'endsWith', 'in', 'notIn', 'isNull', 'isNotNull'])

/**
 * 多值筛选（IN / NOT IN，界面上的「列表内 / 列表外」）的值解析。
 * 列表内格式：逗号 / 换行分隔，值可用单引号或双引号包裹，
 * 引号内支持 `''` 转义，引号内的逗号不拆（如 'north,east'）。
 * 未加引号的普通文本按原样返回（O'Brien 不会被当成引号）。
 */
export function splitFilterList(raw: string): string[] {
  const source = String(raw ?? '')
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      current += ch
      if (ch === quote) {
        if (next === quote) { current += next; i++ }
        else quote = null
      }
      continue
    }
    if ((ch === "'" || ch === '"') && current.trim().length === 0) {
      quote = ch
      current += ch
      continue
    }
    if (ch === ',' || ch === '\n' || ch === '\r') {
      tokens.push(current)
      current = ''
      continue
    }
    current += ch
  }
  tokens.push(current)
  const out: string[] = []
  for (const token of tokens) {
    const text = token.trim()
    if (!text) continue
    const first = text[0]
    const last = text[text.length - 1]
    if (text.length >= 2 && ((first === "'" && last === "'") || (first === '"' && last === '"'))) {
      out.push(text.slice(1, -1).replaceAll(first + first, first))
    } else {
      out.push(text)
    }
  }
  return out
}

/** 多值筛选值的展示格式：每个值前后加单引号，内部单引号双写（'a', 'b'） */
export function formatFilterList(values: string[]): string {
  return values
    .filter(v => v !== '')
    .map(v => `'${String(v).replaceAll("'", "''")}'`)
    .join(', ')
}

/** 筛选预览（状态栏/面板回显）的字面量渲染：MySQL/MariaDB 字符串里反斜杠是转义符，须双写才与绑定参数的实际值一致；其余方言原样 */
export function filterValuePreviewLiteral(v: any, backslashEscapes = false): string {
  const s = String(v ?? '')
  return `'${(backslashEscapes ? s.replaceAll('\\', '\\\\') : s).replaceAll("'", "''")}'`
}

export function condToSql(c: FilterCondition, o: WhereSqlOptions): string {
  const rawOp = String(c.op || '=')
  if (!OPS.has(rawOp)) return '' // 非法运算符整行丢弃
  const col = o.quote(c.field)
  const text = o.text ? o.text(col) : col
  const op = rawOp as FilterCondition['op']
  const v = c.value ?? ''
  if (op === 'isNull') return `${col} IS NULL`
  if (op === 'isNotNull') return `${col} IS NOT NULL`
  if (v === '') return ''
  // 列表内 / 列表外（多值运算符）：逗号或换行分隔，兼容 'a', 'b' 的带引号格式，生成 col IN (a, b, c)
  if (op === 'in' || op === 'notIn') {
    const items = splitFilterList(String(v))
    if (!items.length) return ''
    return `${col} ${op === 'notIn' ? 'NOT IN' : 'IN'} (${items.map(v => o.value(coerceTypedFilterValue(v, o.columnType?.(c.field)))).join(', ')})`
  }
  if (op === 'contains' || op === 'notContains' || op === 'startsWith' || op === 'endsWith') {
    const like = o.like || 'LIKE'
    // M9/U-05：! % _ [ 按字面转义 + ESCAPE '!'（反斜杠作转义符时 MySQL 字面量 ESCAPE '\' 语法错误）
    const pat = likePatternFor(op, String(v))
    return `${text} ${op === 'notContains' ? `NOT ${like}` : like} ${o.value(pat)} ESCAPE '${LIKE_ESCAPE_CHAR}'`
  }
  return `${col} ${op} ${o.value(coerceTypedFilterValue(v, o.columnType?.(c.field)))}`
}

/** 括号树 → WHERE 片段（不含 WHERE 关键字）：先按 OR 拆分，再在每段内用 AND 连接 */
export function treeToSql(nodes: FilterNode[], o: WhereSqlOptions): string {
  let sql = ''
  let prevJoin: 'and' | 'or' = 'and'
  for (const n of nodes) {
    let piece = ''
    let join: 'and' | 'or' = 'and'
    if (n.kind === 'cond') {
      piece = condToSql(n.row, o)
      join = n.row.join === 'or' ? 'or' : 'and'
    } else {
      const inner = treeToSql(n.children, o)
      piece = inner ? `(${inner})` : ''
      join = n.join === 'or' ? 'or' : 'and'
    }
    if (!piece) { prevJoin = join; continue }
    sql += sql ? ` ${prevJoin === 'or' ? 'OR' : 'AND'} ${piece}` : piece
    prevJoin = join
  }
  return sql
}

/** 括号树 → Mongo 过滤器（and/or 用 $and / $or 表达；空表达式自动丢弃） */
export function treeToMongo(nodes: FilterNode[], toExpr: (row: FilterCondition) => any): any | null {
  const ors: any[] = []
  let ands: any[] = []
  let prevJoin: 'and' | 'or' = 'and'
  const flush = () => {
    if (!ands.length) return
    ors.push(ands.length === 1 ? ands[0] : { $and: ands })
    ands = []
  }
  for (const n of nodes) {
    let expr: any = null
    let join: 'and' | 'or' = 'and'
    if (n.kind === 'cond') {
      expr = toExpr(n.row)
      join = n.row.join === 'or' ? 'or' : 'and'
    } else {
      expr = treeToMongo(n.children, toExpr)
      join = n.join === 'or' ? 'or' : 'and'
    }
    if (!expr || (typeof expr === 'object' && !Array.isArray(expr) && Object.keys(expr).length === 0)) { prevJoin = join; continue }
    if (prevJoin === 'or') flush()
    ands.push(expr)
    prevJoin = join
  }
  flush()
  if (!ors.length) return null
  return ors.length === 1 ? ors[0] : { $or: ors }
}

/** 勾选/取消勾选一行时，需要一起改动的行（括号行连带整组） */
export function groupRange(rows: FilterCondition[], i: number): [number, number] {
  const k = rowKind(rows[i])
  if (k === 'open') {
    const end = matchClose(rows, i)
    return [i, end < 0 ? rows.length - 1 : end]
  }
  if (k === 'close') {
    const start = matchOpen(rows, i)
    return [start < 0 ? i : start, i]
  }
  return [i, i]
}
