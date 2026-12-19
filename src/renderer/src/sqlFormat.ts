/**
 * SQL 美化。
 *
 *排版规则（以 SELECT 为例）：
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
 * 括号里是子查询时递归展开成缩进块（`(SELECT …) AS aa` 这种派生表也能对齐）；
 * 注释永远单独落地：和内容同行的做成行尾注释，独占行的保持独立行 —— 绝不和 SQL 拼在一起。
 * 非 DML 语句（CREATE TABLE 等）保持原有换行，只把关键字改成大写，
 */

type Tok = {
  t: 'word' | 'str' | 'punct' | 'comment'
  v: string
  /** 这个 token 前面是否换过行（判断注释是「行尾注释」还是「独占一行」） */
  nl?: boolean
}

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

/** 头部与内容同行输出的子句（UPDATE t / INSERT INTO t (...)） */
const INLINE_HEAD = new Set(['INSERT INTO', 'INSERT', 'UPDATE', 'DELETE FROM', 'DELETE'])

function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const n = src.length
  let nl = false
  const push = (t: Tok['t'], v: string) => {
    out.push({ t, v, nl })
    nl = false
  }
  while (i < n) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      if (ch === '\n') nl = true
      i++
      continue
    }
    // MyBatis 占位 #{...} / ${...} 必须整段保留：拆成 # { name } 贴回 Mapper 就失效了。
    // 当作字符串 token，关键字大写/子句切分都不会碰它，渲染时只补外侧空格。
    if ((ch === '#' || ch === '$') && src[i + 1] === '{') {
      const end = src.indexOf('}', i + 2)
      const j = end < 0 ? n : end + 1
      push('str', src.slice(i, j))
      i = j
      continue
    }
    // MyBatis 动态标签 <where>/<if test="...">/</foreach> 同样整段保留（含属性里的引号与 >），
    // 否则 <where> 会被大写成 <WHERE>、还会被误认成 WHERE 子句头切段。
    // 要求 < 后紧跟标签名（或 /标签名），a < b 这类比较不受影响。
    if (ch === '<') {
      const rest = src.slice(i)
      const xmlComment = /^<!--[\s\S]*?-->/.exec(rest)
      const cdata = /^<!\[CDATA\[[\s\S]*?\]\]>/.exec(rest)
      // 只认 MyBatis 已知标签名，避免 a<b and b>0 这类比较被误吞成标签
      const tag = /^<\/?(?:where|if|foreach|trim|set|choose|when|otherwise|bind|include|sql|select|insert|update|delete|mapper|resultMap|result|id|association|collection|discriminator|case|constructor|idArg|arg|cache|cache-ref|parameterMap|parameter)(?=[\s/>])(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*?)?\/?>/i.exec(rest)
      const m = xmlComment || cdata || tag
      if (m) {
        push(xmlComment ? 'comment' : 'str', m[0])
        i += m[0].length
        continue
      }
    }
    if (ch === '-' && src[i + 1] === '-') {
      let j = i
      while (j < n && src[j] !== '\n') j++
      push('comment', src.slice(i, j))
      i = j
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      let j = src.indexOf('*/', i + 2)
      j = j < 0 ? n : j + 2
      push('comment', src.slice(i, j))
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
      push(ch === "'" ? 'str' : 'word', src.slice(i, j))
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < n && /[0-9a-fA-FxX.]/.test(src[j])) j++
      push('word', src.slice(i, j))
      i = j
      continue
    }
    if (/[A-Za-z_@$\u4e00-\u9fa5]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_@$\u4e00-\u9fa5]/.test(src[j])) j++
      push('word', src.slice(i, j))
      i = j
      continue
    }
    const two = src.slice(i, i + 2)
    if (['<=', '>=', '<>', '!=', '||', '&&', '::', ':=', '->', '=>'].includes(two)) {
      push('punct', two)
      i += 2
      continue
    }
    push('punct', ch)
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
        // 函数名后不留空格，IN / VALUES 这类关键字后留一个；逗号后也留（`(2, (` 比 `(2,(` 顺眼）
        const need = (p.t === 'word' && SPACE_BEFORE_PAREN.has(bare(p.v))) || (p.t === 'punct' && p.v === ',')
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
const ind = (d: number) => IND.repeat(Math.max(0, d))
/** 子查询展开的递归上限：再深就回到单行，避免嵌套地狱 */
const MAX_DEPTH = 8

/** toks[open] 是 '('，返回配对 ')' 的下标 */
function matchParenToks(toks: Tok[], open: number): number {
  let depth = 0
  for (let i = open; i < toks.length; i++) {
    const tk = toks[i]
    if (tk.t !== 'punct') continue
    if (tk.v === '(') depth++
    else if (tk.v === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** 括号内容是不是一条子查询（首个有效 token 是 SELECT） */
function isSubqueryBody(toks: Tok[]): boolean {
  for (const tk of toks) {
    if (tk.t === 'comment') continue
    return tk.t === 'word' && /^select$/i.test(tk.v.replace(/[`"]/g, ''))
  }
  return false
}

function splitComments(toks: Tok[]): { body: Tok[]; comments: Tok[] } {
  const body: Tok[] = []
  const comments: Tok[] = []
  for (const tk of toks) (tk.t === 'comment' ? comments : body).push(tk)
  return { body, comments }
}

/** 一行输出：s 已含缩进；note 是行尾注释（永远拼在逗号之后） */
type L = { s: string; note?: string }

const toText = (l: L) => (l.note ? `${l.s} ${l.note}` : l.s)

const isCommentLine = (s: string) => /^\s*(--|\/\*)/.test(s)

/**
 * 逗号要落在「行尾注释之前」：`t.id, -- 注释`。
 * 所以先把注释从行里剥出来放着，最后统一拼。
 */
function hoistLeadingComments(items: Tok[][]): Tok[][] {
  for (let i = 1; i < items.length; i++) {
    while (items[i].length && items[i][0].t === 'comment' && items[i][0].nl === false) {
      items[i - 1].push(items[i].shift() as Tok)
    }
  }
  return items
}

/** 渲染一个「项」（SELECT 的一列 / WHERE 的一个条件 / FROM 的一张表）：子查询会展开成缩进块 */
function fmtItem(toks: Tok[], depth: number, comma: boolean): L[] {
  const lines = fmtInline(toks, depth)
  if (!lines.length) return lines
  if (comma) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (isCommentLine(lines[i].s)) continue
      lines[i].s += ','
      break
    }
  }
  return lines
}

/** 单行 / 多行内联渲染：遇到 `(SELECT …)` 就地展开，注释按原位置落地 */
function fmtInline(toks: Tok[], depth: number): L[] {
  const out: L[] = []
  let cur: Tok[] = []
  const flush = () => {
    if (cur.length) {
      out.push({ s: ind(depth) + render(cur) })
      cur = []
    }
  }
  const handleComment = (tk: Tok) => {
    if (cur.length) {
      flush()
      if (tk.nl === false) {
        const last = out[out.length - 1]
        last.note = last.note ? `${last.note} ${tk.v}` : tk.v
        return
      }
      out.push({ s: ind(depth) + tk.v })
      return
    }
    const last = out[out.length - 1]
    if (tk.nl === false && last && !last.note && !isCommentLine(last.s)) {
      last.note = tk.v
      return
    }
    out.push({ s: ind(depth) + tk.v })
  }
  let i = 0
  while (i < toks.length) {
    const tk = toks[i]
    if (tk.t === 'comment') {
      handleComment(tk)
      i++
      continue
    }
    if (tk.t === 'punct' && tk.v === '(' && depth < MAX_DEPTH) {
      const close = matchParenToks(toks, i)
      if (close > i && isSubqueryBody(toks.slice(i + 1, close))) {
        // 前缀行连同这个 '(' 一起收尾，子查询内容再缩进一级
        cur.push(tk)
        flush()
        out.push(...fmtClauses(toks.slice(i + 1, close), depth + 1))
        // ')' 单独起一行，后面同项的 token（AS 别名、逗号、外层参数）继续接在上面
        cur = [{ t: 'punct', v: ')' }]
        i = close + 1
        continue
      }
    }
    cur.push(tk)
    i++
  }
  flush()
  return out
}

/** 顶层子句切段（括号里的子句不算） */
function splitClauseSegs(toks: Tok[]): { head: string | null; body: Tok[] }[] {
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
  return segs
}

/** 子句头 + 内联内容同行（LIMIT / INSERT / UPDATE 这些） */
function clauseInline(head: string, body: Tok[], depth: number): L[] {
  const { body: b, comments } = splitComments(body)
  const txt = render(b)
  if (!txt && !comments.length && !head) return []
  const parts = [head, txt].filter(Boolean)
  const first: L = { s: ind(depth) + parts.join(' ') }
  const res: L[] = [first]
  comments.forEach((c, i) => {
    if (i === 0 && c.nl === false && !first.note && !isCommentLine(first.s)) first.note = c.v
    else res.push({ s: ind(depth) + c.v })
  })
  return res
}

function fmtClauses(toks: Tok[], depth: number): L[] {
  const lines: L[] = []
  for (const seg of splitClauseSegs(toks)) {
    // 句末分号不留进内容
    const body = seg.body.filter(t => !(t.t === 'punct' && t.v === ';'))
    const head = seg.head

    if (head === null) {
      lines.push(...fmtItem(body, depth, false))
      continue
    }

    if (head === 'SELECT') {
      const items = hoistLeadingComments(splitTopLevel(body, 'comma'))
      let hdr = 'SELECT'
      // SELECT DISTINCT / ALL 留在子句行上，不单独占一行
      const first = items[0]
      if (first && first[0]?.t === 'word' && /^(distinct|all)$/i.test(first[0].v)) {
        hdr += ' ' + first[0].v.toUpperCase()
        items[0] = first.slice(1)
        if (!items[0].length) items.shift()
      }
      lines.push({ s: ind(depth) + hdr })
      items.forEach((it, idx) => lines.push(...fmtItem(it, depth + 1, idx < items.length - 1)))
    } else if (head === 'FROM') {
      lines.push({ s: ind(depth) + 'FROM' })
      const parts = splitJoins(body)
      parts.forEach((p, idx) => {
        const isJoin = JOIN_HEADS.has(bare(p[0]?.v || ''))
        const nextIsJoin = JOIN_HEADS.has(bare(parts[idx + 1]?.[0]?.v || ''))
        const needComma = !isJoin && idx < parts.length - 1 && !nextIsJoin
        lines.push(...fmtItem(p, depth + 1, needComma))
      })
    } else if (head === 'WHERE' || head === 'HAVING') {
      lines.push({ s: ind(depth) + head })
      for (const p of splitTopLevel(body, 'andor')) lines.push(...fmtItem(p, depth + 1, false))
    } else if (head === 'GROUP BY' || head === 'ORDER BY') {
      lines.push({ s: ind(depth) + head })
      const items = hoistLeadingComments(splitTopLevel(body, 'comma'))
      items.forEach((it, idx) => lines.push(...fmtItem(it, depth + 1, idx < items.length - 1)))
    } else if (head === 'VALUES' || head === 'SET') {
      lines.push({ s: ind(depth) + head })
      const items = hoistLeadingComments(splitTopLevel(body, 'comma'))
      items.forEach((it, idx) => lines.push(...fmtItem(it, depth + 1, idx < items.length - 1)))
    } else if (head === 'UNION' || head === 'UNION ALL') {
      lines.push({ s: ind(depth) + head })
      // UNION 后面直接跟下一条 SELECT，body 通常是空的；只有注释才补行
      if (body.length) lines.push(...clauseInline('', body, depth))
    } else if (head === 'LIMIT' || head === 'OFFSET') {
      lines.push(...clauseInline(head, body, depth))
    } else if (INLINE_HEAD.has(head)) {
      // INSERT INTO t (a, b)：表名和字段列表之间要留空格
      const { body: b, comments } = splitComments(body)
      const txt = render(b).replace(/^([^\s(]+)\(/, '$1 (')
      const first: L = { s: ind(depth) + (txt ? `${head} ${txt}` : head) }
      const res: L[] = [first]
      comments.forEach((c, i) => {
        if (i === 0 && c.nl === false && !first.note) first.note = c.v
        else res.push({ s: ind(depth) + c.v })
      })
      lines.push(...res)
    } else {
      lines.push({ s: ind(depth) + head })
      const { body: b, comments } = splitComments(body)
      const txt = render(b)
      const second: L | null = txt ? { s: ind(depth + 1) + txt } : null
      if (second) lines.push(second)
      comments.forEach((c, i) => {
        const target = second || lines[lines.length - 1]
        if (i === 0 && c.nl === false && !target.note) target.note = c.v
        else lines.push({ s: ind(depth + 1) + c.v })
      })
    }
  }
  return lines
}

/** 给最后一行有内容的行补分号（行尾注释在 toText 时才拼，所以分号不会跑到注释后面） */
function addSemi(lines: L[]): L[] {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isCommentLine(lines[i].s)) continue
    lines[i].s += ';'
    break
  }
  return lines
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

  // `; -- 注释` 这种跟在上一条语句尾巴上的注释，归前一条，别让它变成下一条语句的开头
  for (let i = 1; i < statements.length; i++) {
    const prevHead = statements[i - 1].toks.find(t => t.t === 'word')?.v || ''
    if (!DML_START.test(prevHead)) continue
    const cur = statements[i].toks
    while (cur.length && cur[0].t === 'comment' && cur[0].nl === false) {
      statements[i - 1].toks.push(cur.shift() as Tok)
    }
  }

  const out: string[] = []
  for (const st of statements) {
    const head = st.toks.find(t => t.t === 'word')?.v || ''
    if (!DML_START.test(head)) {
      out.push(upperKeepLayout(st.raw, st.toks))
      continue
    }
    const lines = fmtClauses(upperToks(st.toks), 0)
    if (/;\s*$/.test(st.raw)) addSemi(lines)
    out.push(lines.map(toText).join('\n').trim())
  }
  return out.filter(Boolean).join('\n\n')
}
