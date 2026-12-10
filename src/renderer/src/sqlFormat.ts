/**
 * SQL 美化：照 Navicat 的「美化 SQL」默认配置排版（实测 Navicat 窗口）。
 *
 * Navicat 的排版规则（以 SELECT 为例）：
 *   SELECT
 *     t.id,
 *     t.track_no
 *   FROM
 *     stock_opt_log t
 *     LEFT JOIN bas_material t1 ON t.bas_material_id = t1.id
 *   WHERE
 *     t.opt_type IS NULL
 *     AND t.amount > 0
 *
 * 也就是：子句关键字单独占一行、子句内容缩进 2 空格、逗号留在行尾、
 * JOIN 与 ON 同一行、WHERE 里 AND/OR 放到行首。
 * 非 DML 语句（CREATE TABLE 等）保持原有换行，只把关键字改成大写，
 * 因为 Navicat 也不会把建表语句拆成一行一个字段。
 */

type Tok = { t: 'word' | 'str' | 'punct' | 'comment'; v: string }

const KEYWORDS = new Set(
  (
    'select from where group by order having limit offset union all distinct insert into values update set delete ' +
    'on join left right inner outer full cross natural using as and or not null is in between like exists case when then else end ' +
    'asc desc for share lock with rollup window over partition returning ignore replace duplicate key ' +
    'create table drop alter add column primary foreign references default comment engine charset collate auto_increment unique index view ' +
    'if exists int integer varchar char text datetime timestamp decimal numeric date time tinyint smallint bigint float double blob json'
  ).split(' ')
)

/** 括号前要空格的词（函数名 / 标识符前不空，IN、VALUES 这类要空） */
const SPACE_BEFORE_PAREN = new Set(
  'in values and or not on where when then else select from as by having join using between is like exists'.split(' ')
)

const JOIN_HEADS = new Set(['join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'straight_join'])

/** 子句头（按顺序匹配多词关键字，长词在前） */
const CLAUSES: string[][] = [
  ['SELECT'],
  ['FROM'],
  ['WHERE'],
  ['GROUP', 'BY'],
  ['HAVING'],
  ['ORDER', 'BY'],
  ['LIMIT'],
  ['OFFSET'],
  ['UNION', 'ALL'],
  ['UNION'],
  ['INSERT', 'INTO'],
  ['INSERT'],
  ['VALUES'],
  ['UPDATE'],
  ['SET'],
  ['DELETE', 'FROM'],
  ['DELETE']
]

/** 头部与内容同行输出的子句（Navicat：UPDATE t / INSERT INTO t (...)） */
const INLINE_HEAD = new Set(['INSERT INTO', 'INSERT', 'UPDATE', 'DELETE FROM', 'DELETE'])

function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && src[i + 1] === '-') {
      let j = i
      while (j < n && src[j] !== '\n') j++
      out.push({ t: 'comment', v: src.slice(i, j) })
      i = j
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      let j = src.indexOf('*/', i + 2)
      j = j < 0 ? n : j + 2
      out.push({ t: 'comment', v: src.slice(i, j) })
      i = j
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\' && ch !== '`') { j += 2; continue }
        if (src[j] === ch) {
          if (src[j + 1] === ch) { j += 2; continue }
          j++
          break
        }
        j++
      }
      out.push({ t: ch === "'" ? 'str' : 'word', v: src.slice(i, j) })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < n && /[0-9a-fA-FxX.]/.test(src[j])) j++
      out.push({ t: 'word', v: src.slice(i, j) })
      i = j
      continue
    }
    if (/[A-Za-z_@$\u4e00-\u9fa5]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_@$\u4e00-\u9fa5]/.test(src[j])) j++
      out.push({ t: 'word', v: src.slice(i, j) })
      i = j
      continue
    }
    const two = src.slice(i, i + 2)
    if (['<=', '>=', '<>', '!=', '||', '&&', '::', ':=', '->', '=>'].includes(two)) {
      out.push({ t: 'punct', v: two })
      i += 2
      continue
    }
    out.push({ t: 'punct', v: ch })
    i++
  }
  return out
}

function bare(v: string): string {
  return v.replace(/^[`"]/, '').replace(/[`"]$/, '').toLowerCase()
}

/** 把一段 token 拼成一行（处理空格 / 括号 / 点号 / 运算符） */
function render(toks: Tok[]): string {
  let s = ''
  let prev: Tok | null = null
  for (const tk of toks) {
    const v = tk.v
    if (!s) { s = v; prev = tk; continue }
    const p = prev as Tok
    if (tk.t === 'punct') {
      if (v === '(') {
        const need = p.t === 'word' && SPACE_BEFORE_PAREN.has(bare(p.v))
        s += (need ? ' ' : '') + '('
      } else if (v === ')' || v === ',' || v === ';' || v === '.') {
        s += v
      } else {
        const unary = (v === '-' || v === '+') && p.t === 'punct' && ['(', ',', '='].includes(p.v)
        s += unary ? v : ` ${v} `
      }
    } else if (p.t === 'punct' && (p.v === '(' || p.v === '.')) {
      s += v
    } else if (p.t === 'punct' && p.v === ',') {
      s += ` ${v}`
    } else if (p.t === 'punct' && p.v !== ')') {
      s += s.endsWith(' ') ? v : ` ${v}`
    } else {
      s += ` ${v}`
    }
    prev = tk
  }
  return s
    .replace(/\s+/g, ' ')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+,/g, ',')
    .trim()
}

/** 子句列表按顶层逗号 / AND·OR 切开 */
function splitTopLevel(toks: Tok[], sep: 'comma' | 'andor'): Tok[][] {
  const parts: Tok[][] = []
  let cur: Tok[] = []
  let depth = 0
  for (const tk of toks) {
    if (tk.t === 'punct' && tk.v === '(') depth++
    if (tk.t === 'punct' && tk.v === ')') depth = Math.max(0, depth - 1)
    const isComma = sep === 'comma' && depth === 0 && tk.t === 'punct' && tk.v === ','
    const isAndOr = sep === 'andor' && depth === 0 && tk.t === 'word' && /^(and|or)$/i.test(tk.v)
    if (isComma || isAndOr) {
      if (cur.length) parts.push(cur)
      cur = isAndOr ? [tk] : []
      continue
    }
    cur.push(tk)
  }
  if (cur.length) parts.push(cur)
  return parts
}

/** FROM 里按 JOIN 拆段（JOIN…ON… 保持同一段） */
function splitJoins(toks: Tok[]): Tok[][] {
  const parts: Tok[][] = []
  let cur: Tok[] = []
  let depth = 0
  for (const tk of toks) {
    if (tk.t === 'punct' && tk.v === '(') depth++
    if (tk.t === 'punct' && tk.v === ')') depth = Math.max(0, depth - 1)
    const up = tk.t === 'word' ? tk.v.toLowerCase() : ''
    // "LEFT OUTER JOIN" 是一整个连接关键字，不能在 LEFT 和 JOIN 之间断行
    const onlyJoinHead = cur.length > 0 && cur.every(t => t.t === 'word' && JOIN_HEADS.has(t.v.toLowerCase()))
    if (depth === 0 && JOIN_HEADS.has(up) && cur.length && !onlyJoinHead) {
      parts.push(cur)
      cur = [tk]
      continue
    }
    cur.push(tk)
  }
  if (cur.length) parts.push(cur)
  return parts
}

function clauseAt(toks: Tok[], i: number): { words: string[]; len: number } | null {
  for (const cl of CLAUSES) {
    let ok = true
    for (let k = 0; k < cl.length; k++) {
      const tk = toks[i + k]
      if (!tk || tk.t !== 'word' || tk.v.replace(/[`"]/g, '').toUpperCase() !== cl[k]) { ok = false; break }
    }
    if (ok) return { words: cl, len: cl.length }
  }
  return null
}

const IND = '  '

function formatDml(toks: Tok[]): string {
  const segs: { head: string | null; body: Tok[] }[] = []
  let cur: Tok[] = []
  let head: string | null = null
  let depth = 0
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i]
    const cl = depth === 0 ? clauseAt(toks, i) : null
    if (cl) {
      if (head !== null || cur.length) segs.push({ head, body: cur })
      cur = []
      head = cl.words.join(' ')
      i += cl.len - 1
      continue
    }
    if (tk.t === 'punct' && tk.v === '(') depth++
    if (tk.t === 'punct' && tk.v === ')') depth = Math.max(0, depth - 1)
    cur.push(tk)
  }
  segs.push({ head, body: cur })

  const lines: string[] = []
  for (const seg of segs) {
    const body = seg.body.filter(t => !(t.t === 'punct' && t.v === ';'))
    const h = seg.head
    if (!h) {
      const txt = render(body)
      if (txt) lines.push(txt)
      continue
    }
    if (h === 'SELECT') {
      lines.push('SELECT')
      const items = splitTopLevel(body, 'comma')
      items.forEach((it, idx) => {
        const txt = render(it)
        if (txt) lines.push(IND + txt + (idx < items.length - 1 ? ',' : ''))
      })
    } else if (h === 'FROM') {
      lines.push('FROM')
      const parts = splitJoins(body)
      parts.forEach((p, idx) => {
        const txt = render(p).replace(/,\s*$/, '')
        if (!txt) return
        const isJoin = JOIN_HEADS.has(bare(p[0]?.v || ''))
        const nextIsJoin = JOIN_HEADS.has(bare(parts[idx + 1]?.[0]?.v || ''))
        const needComma = !isJoin && idx < parts.length - 1 && !nextIsJoin
        lines.push(IND + txt + (needComma ? ',' : ''))
      })
    } else if (h === 'WHERE' || h === 'HAVING') {
      lines.push(h)
      for (const p of splitTopLevel(body, 'andor')) {
        const txt = render(p)
        if (txt) lines.push(IND + txt)
      }
    } else if (h === 'GROUP BY' || h === 'ORDER BY') {
      lines.push(h)
      const items = splitTopLevel(body, 'comma')
      items.forEach((it, idx) => {
        const txt = render(it)
        if (txt) lines.push(IND + txt + (idx < items.length - 1 ? ',' : ''))
      })
    } else if (h === 'LIMIT' || h === 'OFFSET') {
      const txt = render(body)
      lines.push(txt ? `${h} ${txt}` : h)
    } else if (h === 'UNION' || h === 'UNION ALL') {
      lines.push(h)
    } else if (h === 'VALUES') {
      lines.push('VALUES')
      const rows = splitTopLevel(body, 'comma')
      rows.forEach((r, idx) => {
        const txt = render(r)
        if (txt) lines.push(IND + txt + (idx < rows.length - 1 ? ',' : ''))
      })
    } else if (h === 'SET') {
      lines.push('SET')
      const items = splitTopLevel(body, 'comma')
      items.forEach((it, idx) => {
        const txt = render(it)
        if (txt) lines.push(IND + txt + (idx < items.length - 1 ? ',' : ''))
      })
    } else if (INLINE_HEAD.has(h)) {
      // INSERT INTO t (a, b)：表名和字段列表之间要留空格
      const txt = render(body).replace(/^([^\s(]+)\(/, '$1 (')
      lines.push(txt ? `${h} ${txt}` : h)
    } else {
      lines.push(h)
      const txt = render(body)
      if (txt) lines.push(IND + txt)
    }
  }
  const out: string[] = []
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue
    out.push(l)
  }
  return out.join('\n').trim()
}

/** 非 DML：保留原有换行，只把关键字大写 */
function upperKeepLayout(src: string, toks: Tok[]): string {
  let out = ''
  let pos = 0
  const offsets: number[] = []
  // 重新扫描拿位置：tokenize 不保存位置，这里按顺序在原文里找（token 文本唯一递增）
  for (const tk of toks) {
    const at = src.indexOf(tk.v, pos)
    offsets.push(at < 0 ? pos : at)
    pos = (at < 0 ? pos : at) + tk.v.length
  }
  pos = 0
  toks.forEach((tk, i) => {
    const at = offsets[i]
    if (at < pos) return
    out += src.slice(pos, at)
    out += tk.t === 'word' && KEYWORDS.has(bare(tk.v)) && !/^[`"]/.test(tk.v) ? tk.v.toUpperCase() : tk.v
    pos = at + tk.v.length
  })
  out += src.slice(pos)
  return out.trim()
}

function upperToks(toks: Tok[]): Tok[] {
  return toks.map(t => (t.t === 'word' && KEYWORDS.has(bare(t.v)) && !/^[`"]/.test(t.v) ? { ...t, v: t.v.toUpperCase() } : t))
}

const DML_START = /^(select|insert|update|delete)\b/i

/** 入口：整段脚本逐条美化（引号里的分号不切） */
export function beautifySql(text: string): string {
  const src = text.replace(/\r\n/g, '\n').trim()
  if (!src) return src

  const toks = tokenize(src)
  const statements: { toks: Tok[]; raw: string }[] = []
  let cur: Tok[] = []
  let depth = 0
  let start = 0
  let pos = 0
  for (const tk of toks) {
    const at = src.indexOf(tk.v, pos)
    pos = (at < 0 ? pos : at) + tk.v.length
    if (tk.t === 'punct' && tk.v === '(') depth++
    if (tk.t === 'punct' && tk.v === ')') depth = Math.max(0, depth - 1)
    cur.push(tk)
    if (tk.t === 'punct' && tk.v === ';' && depth === 0) {
      statements.push({ toks: cur, raw: src.slice(start, pos) })
      cur = []
      start = pos
    }
  }
  if (cur.length) statements.push({ toks: cur, raw: src.slice(start) })

  const out: string[] = []
  for (const st of statements) {
    const head = st.toks.find(t => t.t === 'word')?.v || ''
    if (!DML_START.test(head)) {
      out.push(upperKeepLayout(st.raw, st.toks))
      continue
    }
    out.push(formatDml(upperToks(st.toks)) + (/;\s*$/.test(st.raw) ? ';' : ''))
  }
  return out.filter(Boolean).join('\n\n')
}
