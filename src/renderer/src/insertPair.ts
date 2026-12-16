/**
 * INSERT 语句里「字段 ↔ 值」联动高亮（对齐 DBX）。
 *
 * 效果：
 * - 光标/选区落在列清单的某个字段名上 → 把 VALUES 里同位置的值全部点亮（多行 VALUES 全点亮）；
 * - 光标/选区落在某个值上 → 把列清单里对应的字段名点亮。
 *
 * 只认 `INSERT INTO t (a, b) VALUES (...)`（含多行 `, (...)`）。列清单省略的
 * `INSERT INTO t VALUES (...)` 没有字段可对，直接跳过。
 *
 * 实现要点：文档只在**内容变化**时解析一次（按 Text 引用缓存），纯选区变化只是
 * 查一遍区间，不会每次移动光标都重扫全文。
 */

import { RangeSetBuilder, StateField, type EditorState, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import { splitStatements } from './sqlStatements'

/** 半开区间 [from, to)，绝对文档偏移 */
type Span = { from: number; to: number }

/** 一条 INSERT：列清单 + 若干行值，行列都按同一套下标对齐 */
interface InsertGroup {
  cols: Span[]
  rows: Span[][]
}

const QUOTES = new Set(["'", '"', '`'])
const WORD = /[\w$@#.]/

/** 跳过字符串/标识符字面量，返回闭合引号之后的位置 */
function skipQuoted(s: string, i: number): number {
  const q = s[i]
  i++
  while (i < s.length) {
    const ch = s[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === q) {
      // '' / "" / `` 双写转义，继续待在字面量里
      if (s[i + 1] === q) { i += 2; continue }
      return i + 1
    }
    i++
  }
  return i
}

/** SQL Server 的 [方括号] 标识符，]] 转义 */
function skipBracket(s: string, i: number): number {
  i++
  while (i < s.length) {
    if (s[i] === ']') {
      if (s[i + 1] === ']') { i += 2; continue }
      return i + 1
    }
    i++
  }
  return i
}

/** 跳过空白与注释（-- 行注释、/* 块注释 *\/），返回第一个有效字符位置 */
function skipTrivia(s: string, i: number): number {
  while (i < s.length) {
    const ch = s[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue }
    if (ch === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i)
      i = nl < 0 ? s.length : nl + 1
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      i = end < 0 ? s.length : end + 2
      continue
    }
    break
  }
  return i
}

/** 从 '(' 找配对的 ')'，跳过字面量/注释；括号嵌套计数 */
function matchClose(s: string, open: number): number {
  let depth = 0
  let i = open
  while (i < s.length) {
    const ch = s[i]
    if (QUOTES.has(ch)) { i = skipQuoted(s, i); continue }
    if (ch === '[') { i = skipBracket(s, i); continue }
    if (ch === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i)
      i = nl < 0 ? s.length : nl + 1
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      i = end < 0 ? s.length : end + 2
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/** 表名部分：`db`.`t` / [dbo].[t] / `t`，返回标识符结束位置 */
function skipQualified(s: string, i: number): number {
  const start = i
  while (i < s.length) {
    const ch = s[i]
    if (WORD.test(ch)) { i++; continue }
    if (ch === '`' || ch === '"') { i = skipQuoted(s, i); continue }
    if (ch === '[') { i = skipBracket(s, i); continue }
    break
  }
  return i > start ? i : -1
}

/** 按顶层逗号切分，返回每段的去空白区间 */
function splitItems(s: string, from: number, to: number): Span[] {
  const out: Span[] = []
  let start = from
  let depth = 0
  let i = from
  const push = (a: number, b: number) => {
    while (a < b && /\s/.test(s[a])) a++
    while (b > a && /\s/.test(s[b - 1])) b--
    if (b > a) out.push({ from: a, to: b })
  }
  while (i < to) {
    const ch = s[i]
    if (QUOTES.has(ch)) { i = skipQuoted(s, i); continue }
    if (ch === '[') { i = skipBracket(s, i); continue }
    if (ch === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i)
      i = nl < 0 || nl > to ? to : nl + 1
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      i = end < 0 || end > to ? to : end + 2
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      push(start, i)
      start = i + 1
    }
    i++
  }
  push(start, to)
  return out
}

/**
 * 解析一条语句文本，`base` 是该语句在文档里的起始偏移。
 * 不是 `INSERT INTO ... (cols) VALUES (...)` 就返回 null。
 */
function parseInsert(s: string, base: number): InsertGroup | null {
  let i = skipTrivia(s, 0)
  const head = /^insert\s+(?:ignore\s+)?into\b/i.exec(s.slice(i, i + 32))
  if (!head) return null
  i = skipTrivia(s, i + head[0].length)
  i = skipQualified(s, i)
  if (i < 0) return null
  i = skipTrivia(s, i)

  const cols: Span[] = []
  if (s[i] === '(') {
    const close = matchClose(s, i)
    if (close < 0) return null
    cols.push(...splitItems(s, i + 1, close))
    i = skipTrivia(s, close + 1)
  }
  if (!cols.length) return null

  const kw = /^values?\b/i.exec(s.slice(i, i + 8))
  if (!kw) return null
  i = skipTrivia(s, i + kw[0].length)

  const rows: Span[][] = []
  while (i < s.length && s[i] === '(') {
    const close = matchClose(s, i)
    if (close < 0) break
    const items = splitItems(s, i + 1, close)
    // 值与列不等长的行（写了 DEFAULT 之类）也照收，能对几个对几个
    if (items.length) rows.push(items)
    i = skipTrivia(s, close + 1)
    if (s[i] !== ',') break
    i = skipTrivia(s, i + 1)
  }
  if (!rows.length) return null

  const shift = (sp: Span): Span => ({ from: sp.from + base, to: sp.to + base })
  return { cols: cols.map(shift), rows: rows.map(r => r.map(shift)) }
}

// 按 Text 引用缓存：CodeMirror 的文档不可变，内容没变时就是同一个实例，
// 所以移动光标/拖选区不会触发重新解析。
let cacheDoc: Text | null = null
let cacheGroups: InsertGroup[] = []

function groupsFor(doc: Text): InsertGroup[] {
  if (cacheDoc === doc) return cacheGroups
  const text = doc.toString()
  cacheDoc = doc
  cacheGroups = []
  // 大文件（粘贴的整库 dump）不做这件事，避免每次输入都扫全文
  if (text.length > 2_000_000 || !/insert/i.test(text)) return cacheGroups
  const out: InsertGroup[] = []
  for (const st of splitStatements(text)) {
    // 语句可能以 -- 注释开头，先跳过去再判是不是 INSERT
    const k = skipTrivia(st.text, 0)
    if (!/^insert/i.test(st.text.slice(k, k + 8))) continue
    const g = parseInsert(st.text, st.from)
    if (g) out.push(g)
  }
  cacheGroups = out
  return out
}

/** 光标落在哪一格：列清单第 col 个，或第 row 行第 col 个值 */
function hitIn(g: InsertGroup, pos: number): { kind: 'col' | 'val'; col: number; row: number } | null {
  for (let c = 0; c < g.cols.length; c++) {
    const sp = g.cols[c]
    if (pos >= sp.from && pos <= sp.to) return { kind: 'col', col: c, row: -1 }
  }
  for (let r = 0; r < g.rows.length; r++) {
    const row = g.rows[r]
    for (let c = 0; c < row.length; c++) {
      const sp = row[c]
      if (pos >= sp.from && pos <= sp.to) return { kind: 'val', col: c, row: r }
    }
  }
  return null
}

const pairMark = Decoration.mark({ class: 'cm-insert-pair' })
/** 光标所在的那一格：用更实的一层盖上去，让「它 ↔ 对面」这层关系一眼看出来 */
const activeMark = Decoration.mark({ class: 'cm-insert-pair cm-insert-pair-active' })

/** 单个 INSERT 最多点亮多少格（整段 dump 粘贴时兜底） */
const MAX_MARKS = 300

function buildDeco(state: EditorState): DecorationSet {
  const groups = groupsFor(state.doc)
  if (!groups.length) return Decoration.none
  const ranges: { from: number; to: number; mark: Decoration }[] = []
  for (const g of groups) {
    let hit: { kind: 'col' | 'val'; col: number; row: number } | null = null
    for (const r of state.selection.ranges) {
      // head 优先：拖选一个值时光标停在值的尾巴上，先认它
      hit = hitIn(g, r.head) || hitIn(g, r.from) || hitIn(g, r.to)
      if (hit) break
    }
    if (!hit) continue
    if (hit.kind === 'col') {
      if (g.cols[hit.col]) ranges.push({ ...g.cols[hit.col], mark: activeMark })
      // 字段 → 所有行的同列值
      for (const row of g.rows) {
        const sp = row[hit.col]
        if (sp) ranges.push({ ...sp, mark: pairMark })
      }
    } else {
      const sp = g.rows[hit.row]?.[hit.col]
      if (sp) ranges.push({ ...sp, mark: activeMark })
      // 值 → 同一个字段名
      if (g.cols[hit.col]) ranges.push({ ...g.cols[hit.col], mark: pairMark })
    }
    if (ranges.length >= MAX_MARKS) break
  }
  if (!ranges.length) return Decoration.none

  ranges.sort((a, b) => a.from - b.from || a.to - b.to || (a.mark === b.mark ? 0 : a.mark === pairMark ? 1 : -1))
  const builder = new RangeSetBuilder<Decoration>()
  let lastTo = -1
  for (const sp of ranges) {
    const from = Math.max(0, sp.from)
    const to = Math.min(state.doc.length, sp.to)
    if (to <= from || from < lastTo) continue
    builder.add(from, to, sp.mark)
    lastTo = to
  }
  return builder.finish()
}

/** 编辑器扩展：INSERT 字段 ↔ 值 联动高亮 */
export function insertPairHighlight(): Extension {
  return StateField.define<DecorationSet>({
    create: buildDeco,
    update(deco, tr) {
      if (!tr.docChanged && !tr.selection) return deco
      return buildDeco(tr.state)
    },
    provide: f => EditorView.decorations.from(f)
  })
}
