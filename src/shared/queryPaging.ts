import type { QueryResult } from './types'
import { bi } from './i18n'

/**
 * 查询结果服务端离散分页（DBX 式组织，GewuDB 自己的实现）。
 *
 * 语义（爸爸明确要求）：当前页独立状态，翻页按 offset=(page-1)*pageSize、
 * limit=pageSize 取该页并替换显示（每页按配置 pageSize），不累计 append、
 * 不本地切片。maxRows 只约束不可分页语句的单次取回，**不卡可翻页范围**：
 * 服务端 offset/limit 每页只取一页，任意页可翻（爸爸 maxRows=1000、每页 500
 * 时第 3 页 offset=1000 也必须能取）。
 *
 * 实现：对可安全改写的单条 SELECT 做 LIMIT/OFFSET（MySQL/PG/SQLite）或
 * OFFSET/FETCH（SQL Server）改写，每次多取 1 行探针判断 hasMore：
 *   - 探针行存在 → hasMore=true，探针行丢弃，翻页时按目标页 offset
 *     重新执行改写后的语句取目标页；
 *   - 没有探针行 → 已耗尽，loadedRows 即真实总数（totalRowsExact）。
 *
 * 真实总行数（状态栏需要总页数）：首次加载发现 hasMore / truncated 时，
 * 结果先回渲染层显示首屏，渲染层再经 query:count 用 planQueryCount 生成的
 * COUNT 语句在同一会话串行异步数一遍，把真实总数写进 totalRowsExact
 * （计数中状态栏显示「共 … 条」；count 不可生成/失败则保持 undefined 并
 * 明示可重试，绝不拿已加载行数冒充总数）。普通翻页不再 count，
 * adoptDiscretePage 保留已知总数，耗尽时以本页末尾校正；末页先重新 COUNT。
 *
 * 不能安全改写的语句返回 null，调用方回落原路径（一次执行、按总上限截断）：
 * 多语句、锁读（FOR UPDATE / LOCK IN SHARE MODE / UPDLOCK 等）、SELECT INTO、
 * 数据修改 CTE（WITH ... INSERT/UPDATE/DELETE ... RETURNING，续取重跑会重复写）、
 * 变量赋值（:= / @var =）、副作用函数（nextval / GET_LOCK / SLEEP 等）、
 * 非字面量 LIMIT（LIMIT ? / LIMIT 表达式）、TOP PERCENT / WITH TIES、FOR XML/JSON、
 * OPTION 子句等。宁可回落，也不能改变语义或重复执行写操作。
 *
 * 注意：没有 ORDER BY 时 OFFSET 分页的行序由数据库决定，跨批可能重复/漏行——
 * 这是 OFFSET 分页的固有性质（DBX 同样如此）；要稳定翻页请在 SQL 里写 ORDER BY。
 */

/** 内部回落每页行数（正常路径由配置 settings.pageSize 传入；可选值见 resultPaging） */
export const QUERY_PAGE_SIZE = 1000
/** maxRows 总上限默认值（与 DBX queryResultMaxRows 默认一致） */
export const DEFAULT_MAX_ROWS = 100000
/** maxRows 设置修订号：<2 的旧持久化 maxRows=1000 迁移到 100000 */
export const MAX_ROWS_REV = 2

export type PagingDialect = 'mysql' | 'postgres' | 'sqlite' | 'mssql'

export interface QueryPagePlan {
  /** 改写后真正发给服务器的 SQL（已含 LIMIT/OFFSET 或 OFFSET/FETCH） */
  sql: string
  /** 请求的每页行数（limit） */
  pageSize: number
  /** 本页保留行数（= pageSize，不受 maxRows 总上限钳制） */
  keep: number
  /** 本批向服务器请求的行数（keep 或 keep+1 探针，受原语句 LIMIT/TOP 剩余钳制） */
  fetch: number
  /** 兼容旧字段：分页取页不再受总上限钳制，恒 false */
  capLimited: boolean
  /** 原语句自带的行数上限（LIMIT/TOP/FETCH 字面量）；null = 无上限 */
  originalLimit: number | null
  /** 原语句自带的 OFFSET */
  originalOffset: number
}

/** 真实总行数 COUNT 计划（planQueryCount 生成） */
export interface QueryCountPlan {
  /** 真正发给服务器的 COUNT SQL：剥顶层 ORDER BY/LIMIT/OFFSET/FETCH/TOP 后 wrap */
  sql: string
  /** 原语句自带的行数上限（LIMIT/TOP/FETCH 字面量）；null = 无上限 */
  originalLimit: number | null
  /** 原语句自带的 OFFSET */
  originalOffset: number
}

/**
 * COUNT 原始值 → 原语句结果集的真实总行数。
 * 内层已剥掉原 LIMIT/TOP/OFFSET，数的是「偏移/上限之前」的全部行，
 * 原结果集大小 = clamp(count - originalOffset, 0, originalLimit)。
 * 注意不钳 maxRows 总上限：撞上限 truncated 时也要报真实总数（可能大于已加载）。
 */
export function clampQueryCount(rawCount: number, plan: QueryCountPlan): number {
  const n = Math.floor(rawCount)
  if (!Number.isFinite(n) || n < 0) return 0
  const afterOffset = Math.max(0, n - plan.originalOffset)
  return plan.originalLimit == null ? afterOffset : Math.min(afterOffset, plan.originalLimit)
}

/**
 * 旧设置迁移：旧版默认 maxRows=1000 的语义是「单次截断 1000 条」，
 * 新语义下 1000 会把总上限卡死在 1000，翻页也看不完全部。
 * 持久化 maxRows=1000 且 maxRowsRev<2 时迁移到 100000 并写 rev=2；
 * 爸爸手动改回 1000 时 rev 已是 2，不再迁移。其它值原样保留。
 */
export function migrateMaxRows(raw: { maxRows?: unknown; maxRowsRev?: unknown }): {
  maxRows: number; maxRowsRev: number; migrated: boolean
} {
  const rev = Math.floor(Number(raw?.maxRowsRev)) || 0
  const n = raw?.maxRows == null ? NaN : Math.floor(Number(raw.maxRows))
  if (n === 1000 && rev < MAX_ROWS_REV) {
    return { maxRows: DEFAULT_MAX_ROWS, maxRowsRev: MAX_ROWS_REV, migrated: true }
  }
  if (!Number.isFinite(n) || n < 0) {
    return { maxRows: DEFAULT_MAX_ROWS, maxRowsRev: Math.max(rev, MAX_ROWS_REV), migrated: false }
  }
  return { maxRows: Math.min(500000, n), maxRowsRev: Math.max(rev, MAX_ROWS_REV), migrated: false }
}

/** 设置保存时的 maxRows 钳制回落（0 = 不限制，上限与选项面板 500,000 对齐） */
export function clampMaxRowsSetting(value: unknown): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n >= 0 ? Math.min(500000, n) : DEFAULT_MAX_ROWS
}

interface Token { word: string; start: number; end: number; depth: number }

interface Masked {
  /** 与原文等长：字符串/注释/引用标识符内的字符被抹成空格（换行保留） */
  text: string
  /** 最后一个「代码或字符串」字符之后的位置（尾部注释/空白不算） */
  codeEnd: number
  /** 是否以未闭合的字符串/注释结尾（此时改写会把 LIMIT 塞进字符串，必须回落） */
  unterminated: boolean
}

/**
 * 把字符串、注释、引用标识符抹掉，得到可安全找关键字的文本。
 * 方言差异：MySQL # 注释与反斜杠转义、PG 美元引号与 E''、MSSQL [] 与嵌套块注释。
 */
function maskSql(sql: string, dialect: PagingDialect): Masked {
  const out = sql.split('')
  const blank = (i: number) => { if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ' }
  let codeEnd = 0
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
    // 行注释
    if ((ch === '-' && next === '-') || (dialect === 'mysql' && ch === '#' && next !== '{')) {
      while (i < n && sql[i] !== '\n') { blank(i); i++ }
      continue
    }
    // 块注释（PG / MSSQL 嵌套，MySQL / SQLite 不嵌套）
    if (ch === '/' && next === '*') {
      const nest = dialect === 'postgres' || dialect === 'mssql'
      let depth = 0
      while (i < n) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; blank(i); blank(i + 1); i += 2; if (!nest) depth = 1; continue }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--; blank(i); blank(i + 1); i += 2
          if (depth <= 0) break
          continue
        }
        blank(i); i++
      }
      if (depth > 0) return { text: out.join(''), codeEnd, unterminated: true }
      continue
    }
    // PG 美元引号 $tag$ ... $tag$
    if (dialect === 'postgres' && ch === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i))
      if (m) {
        const tag = m[0]
        const close = sql.indexOf(tag, i + tag.length)
        if (close < 0) return { text: out.join(''), codeEnd, unterminated: true }
        for (let k = i; k < close + tag.length; k++) blank(k)
        codeEnd = close + tag.length
        i = close + tag.length
        continue
      }
    }
    // 引号类：'...' 字符串 / "..." / `...` / [...] 标识符
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      // 反斜杠转义：MySQL 的 '...' 与 "..."、PG 的 E'...'
      const backslash = ch !== '`' && ch !== '[' &&
        (dialect === 'mysql' || (dialect === 'postgres' && ch === "'" &&
          (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !/[A-Za-z0-9_$]/.test(sql[i - 2] || '')))
      blank(i); i++
      let closed = false
      while (i < n) {
        const c = sql[i]
        blank(i)
        if (backslash && c === '\\' && i + 1 < n) { blank(i + 1); i += 2; continue }
        if (c === close) {
          if (sql[i + 1] === close) { blank(i + 1); i += 2; continue }
          i++; closed = true; break
        }
        i++
      }
      if (!closed) return { text: out.join(''), codeEnd, unterminated: true }
      codeEnd = i
      continue
    }
    if (!/\s/.test(ch)) codeEnd = i + 1
    i++
  }
  return { text: out.join(''), codeEnd, unterminated: false }
}

function tokensOf(masked: string): Token[] {
  const tokens: Token[] = []
  let depth = 0
  let i = 0
  while (i < masked.length) {
    const ch = masked[i]
    if (ch === '(') { depth++; i++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); i++; continue }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < masked.length && /[A-Za-z0-9_$]/.test(masked[j])) j++
      tokens.push({ word: masked.slice(i, j).toUpperCase(), start: i, end: j, depth })
      i = j
      continue
    }
    i++
  }
  return tokens
}

/** 续取重跑有副作用的函数：出现即回落原路径 */
const SIDE_EFFECT_FNS = new Set([
  'NEXTVAL', 'SETVAL', 'GET_LOCK', 'RELEASE_LOCK', 'SLEEP', 'BENCHMARK', 'DBLINK'
])

interface Rewrite { sql: string; originalLimit: number | null; originalOffset: number; fetch: number }

/** 分页改写与 COUNT 共用的语句分析结果（已通过全部保守校验） */
interface AnalyzedSelect {
  /** 语句本体（已去尾部分号/尾注释） */
  body: string
  /** 与 body 等长的掩码文本（字符串/注释/引用标识符已抹掉） */
  text: string
  tokens: Token[]
  /** 顶层（括号深度 0）token */
  top: Token[]
  /** 主 SELECT（WITH 时是 CTE 定义之后的主查询 SELECT） */
  mainSelect: Token
  /** 首个顶层 token（SELECT 或 WITH） */
  first: Token
}

/**
 * 共用校验：单条 SELECT（或 WITH ... SELECT）、无锁读/INTO/副作用/变量赋值/
 * 数据修改 CTE。分页续取会重跑语句、COUNT 会再执行一遍内层查询，两者都不能
 * 碰有副作用或会改变语义的语句，保守程度必须一致，故共用这一份判定。
 * 返回 null = 不可改写，调用方回落（分页回落一次取回，COUNT 回落无总数）。
 */
function analyzeSelect(sql: string, dialect: PagingDialect): AnalyzedSelect | null {
  const masked = maskSql(String(sql || ''), dialect)
  if (masked.unterminated || masked.codeEnd === 0) return null
  // 去掉尾部注释（codeEnd 之外）与尾部分号，改写只动语句本体
  let bodyEnd = masked.codeEnd
  const src = String(sql)
  while (bodyEnd > 0 && (src[bodyEnd - 1] === ';' || /\s/.test(src[bodyEnd - 1]))) bodyEnd--
  if (bodyEnd === 0) return null
  const body = src.slice(0, bodyEnd)
  const text = masked.text.slice(0, bodyEnd)
  const tokens = tokensOf(text)
  if (!tokens.length) return null
  // 顶层分号 = 多语句（主进程切分后逐条执行时这里只应拿到一条；续取更不能碰多语句）
  {
    let d = 0
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '(') d++
      else if (text[i] === ')') d = Math.max(0, d - 1)
      else if (text[i] === ';' && d === 0) return null
    }
  }
  if (text.includes(':=')) return null
  if (dialect === 'mssql' && /(?<!@)@(?!@)[A-Za-z0-9_#$]+\s*=(?!=)/.test(text)) return null

  const top = tokens.filter(tk => tk.depth === 0)
  const first = top[0]
  let mainSelect: Token | null = null
  if (first.word === 'SELECT') {
    mainSelect = first
  } else if (first.word === 'WITH') {
    // 主动词是 CTE 定义之后顶层第一个 SELECT/INSERT/UPDATE/DELETE/VALUES/TABLE
    const verb = top.find(tk => ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'VALUES', 'TABLE', 'MERGE'].includes(tk.word))
    if (!verb || verb.word !== 'SELECT') return null
    mainSelect = verb
    // 数据修改 CTE：续取重跑会重复写库，一律回落（INSERT(...) 函数调用除外）
    for (const tk of tokens) {
      if (['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(tk.word)) {
        const after = text.slice(tk.end).trimStart()
        if (!after.startsWith('(')) return null
      }
    }
  } else {
    return null
  }

  // 锁读 / INTO / 副作用：一律回落
  for (let idx = 0; idx < tokens.length; idx++) {
    const tk = tokens[idx]
    const nextWord = tokens[idx + 1]?.word
    if (SIDE_EFFECT_FNS.has(tk.word) || tk.word.startsWith('PG_ADVISORY')) return null
    if (tk.word === 'OUTFILE' || tk.word === 'DUMPFILE') return null
    if (['UPDLOCK', 'XLOCK', 'HOLDLOCK', 'TABLOCKX', 'NOWAIT'].includes(tk.word)) return null
    if (tk.word === 'SKIP' && nextWord === 'LOCKED') return null
    if (tk.word === 'FOR' && (nextWord === 'UPDATE' || nextWord === 'SHARE' || nextWord === 'NO' || nextWord === 'KEY')) return null
    if (tk.depth === 0) {
      if (tk.word === 'INTO' || tk.word === 'FOR' || tk.word === 'LOCK') return null
      if (dialect === 'mysql' && tk.word === 'PROCEDURE') return null
      if (dialect === 'mssql' && tk.word === 'OPTION') return null
    }
  }

  return { body, text, tokens, top, mainSelect, first }
}

/**
 * 为一次分页取数生成计划。offset = (page-1)*pageSize（首次为 0）。
 * 返回 null 表示该语句不能分页取页，调用方回落原路径。
 * maxRows 参数保留兼容旧调用，但**不参与分页计划**：总上限只约束不可分页
 * 语句的单次取回，分页每页只取一页、内存有界，offset 超过 maxRows 照常取页。
 */
export function planQueryPage(
  sql: string,
  dialect: PagingDialect,
  offset: number,
  pageSize: number = QUERY_PAGE_SIZE,
  maxRows: number = DEFAULT_MAX_ROWS
): QueryPagePlan | null {
  const off = Math.floor(offset)
  const size = Math.floor(pageSize)
  if (!Number.isFinite(off) || off < 0 || !Number.isFinite(size) || size < 1) return null
  void maxRows
  const keep = size
  const capLimited = false
  const want = keep + 1 // 多取 1 行探针判 hasMore

  const a = analyzeSelect(sql, dialect)
  if (!a) return null
  const rewrite = dialect === 'mssql'
    ? rewriteMssql(a.body, a.text, a.tokens, a.top, a.mainSelect, off, want)
    : rewriteLimit(a.body, a.text, a.top, dialect, off, want)
  if (!rewrite) return null
  return {
    sql: rewrite.sql,
    pageSize: size,
    keep,
    fetch: rewrite.fetch,
    capLimited,
    originalLimit: rewrite.originalLimit,
    originalOffset: rewrite.originalOffset
  }
}

/**
 * 为真实总行数生成 COUNT 计划：剥离顶层 ORDER BY / LIMIT / OFFSET / FETCH / TOP
 * 尾巴后 wrap 成 `SELECT COUNT(*) AS __gewu_total FROM (<内层>) __gewu_cnt`。
 * DISTINCT / UNION / GROUP BY 内层原样保留，wrap 计数即结果集行数，天然正确；
 * MSSQL 子查询不允许裸 ORDER BY，必须剥离（其余方言剥掉也省一次排序）。
 * CTE 前缀留在 wrap 外层（MSSQL 的 WITH 不能进派生表）：
 * `WITH a AS (...) SELECT COUNT(*) ... FROM (SELECT ... FROM a) __gewu_cnt`。
 * 原 LIMIT/TOP/OFFSET 只记录不进内层，真实总数由 clampQueryCount 还原。
 * 不可安全计数返回 null（与 planQueryPage 同等保守，见 analyzeSelect）。
 */
export function planQueryCount(sql: string, dialect: PagingDialect): QueryCountPlan | null {
  const a = analyzeSelect(sql, dialect)
  if (!a) return null
  const inner = dialect === 'mssql' ? countInnerMssql(a) : countInnerLimit(a, dialect)
  if (!inner) return null
  const prefix = a.first.word === 'WITH' ? a.body.slice(0, a.mainSelect.start) : ''
  // 内层尾部可能是行注释（ORDER BY 前的 `-- 说明`），补换行避免注释吞掉右括号
  const countSql = `${prefix}SELECT COUNT(*) AS __gewu_total FROM (${inner.sql.trim()}\n) __gewu_cnt`
  return { sql: countSql, originalLimit: inner.originalLimit, originalOffset: inner.originalOffset }
}

/** COUNT 内层：主 SELECT 本体（已剥尾巴）+ 原上限/偏移 */
interface CountInner { sql: string; originalLimit: number | null; originalOffset: number }

/** 顶层 ORDER BY 的位置（ORDER 后紧跟 BY）；多个顶层 ORDER BY = 非常规写法，返回 -2 */
function topOrderBy(top: Token[]): Token | null | 'multi' {
  const hits = top.filter((tk, i) => tk.word === 'ORDER' && top[i + 1]?.word === 'BY')
  if (hits.length > 1) return 'multi'
  return hits[0] || null
}

/**
 * 剥尾巴后检查：被剥掉的区间里不能藏着 UNION/EXCEPT/INTERSECT——
 * 那说明 ORDER BY/LIMIT 出现在集合运算之前（非常规/非法写法），
 * 剥掉会把后半段一起切掉、数错行数，宁可回落无总数。
 */
function tailCutsUnion(top: Token[], innerEnd: number): boolean {
  return top.some(tk => tk.start >= innerEnd && ['UNION', 'EXCEPT', 'INTERSECT'].includes(tk.word))
}

/** MySQL / PostgreSQL / SQLite：LIMIT/OFFSET 改写 */
function rewriteLimit(
  body: string, text: string, top: Token[],
  dialect: PagingDialect, off: number, want: number
): Rewrite | null {
  const limits = top.filter(tk => tk.word === 'LIMIT')
  const offsets = top.filter(tk => tk.word === 'OFFSET')
  const fetches = top.filter(tk => tk.word === 'FETCH')
  if (limits.length > 1 || offsets.length > 1 || fetches.length > 1) return null

  let originalLimit: number | null = null
  let originalOffset = 0
  let tailStart = -1

  if (limits.length) {
    if (fetches.length) return null
    const tail = text.slice(limits[0].start)
    const m = /^LIMIT\s+(ALL|-\d+|\d+)(?:\s*,\s*(\d+))?(?:\s+OFFSET\s+(\d+))?\s*$/i.exec(tail)
    if (!m) return null // LIMIT ? / LIMIT 表达式 / LIMIT 后还有子句：回落
    const comma = m[2] != null
    if (comma && dialect === 'postgres') return null // PG 不支持逗号式，原语句本就报错
    if (m[1].toUpperCase() === 'ALL') {
      if (dialect === 'mysql') return null // MySQL 无 LIMIT ALL
      originalLimit = null
      originalOffset = m[3] ? Number(m[3]) : 0
    } else if (m[1].startsWith('-')) {
      if (dialect !== 'sqlite') return null // 只有 SQLite 把 LIMIT -1 当不限
      originalLimit = null
      originalOffset = m[3] ? Number(m[3]) : 0
    } else if (comma) {
      originalOffset = Number(m[1])
      originalLimit = Number(m[2])
    } else {
      originalLimit = Number(m[1])
      originalOffset = m[3] ? Number(m[3]) : 0
    }
    if (offsets.length && offsets[0].start < limits[0].start) return null
    tailStart = limits[0].start
  } else if (offsets.length || fetches.length) {
    // 无 LIMIT 的 OFFSET / FETCH：只有 PG 合法（MySQL/SQLite 必须带 LIMIT）
    if (dialect !== 'postgres') return null
    const start = Math.min(offsets[0]?.start ?? Infinity, fetches[0]?.start ?? Infinity)
    const tail = text.slice(start)
    const m = /^(?:OFFSET\s+(\d+)(?:\s+(?:ROW|ROWS))?\s+)?FETCH\s+(?:FIRST|NEXT)(?:\s+(\d+|ALL))?\s+(?:ROW|ROWS)\s+ONLY\s*$/i.exec(tail)
      || /^OFFSET\s+(\d+)(?:\s+(?:ROW|ROWS))?\s*$/i.exec(tail)
    if (!m) return null
    originalOffset = m[1] ? Number(m[1]) : 0
    const cnt = (m as any)[2]
    originalLimit = cnt == null || String(cnt).toUpperCase() === 'ALL' ? (fetches.length ? null : null) : Number(cnt)
    if (fetches.length && cnt == null) originalLimit = 1 // FETCH FIRST ROW ONLY = 1 行
    tailStart = start
  }

  if (originalLimit != null && off >= originalLimit) return null // 原 LIMIT 已耗尽
  const remaining = originalLimit == null ? want : originalLimit - off
  const fetch = Math.min(want, remaining)
  const clause = `LIMIT ${fetch} OFFSET ${originalOffset + off}`
  const sql = tailStart >= 0 ? body.slice(0, tailStart) + clause : `${body} ${clause}`
  return { sql, originalLimit, originalOffset, fetch }
}

/** SQL Server：TOP / OFFSET-FETCH 改写（OFFSET/FETCH 必须有 ORDER BY） */
function rewriteMssql(
  body: string, text: string, _tokens: Token[], top: Token[],
  mainSelect: Token, off: number, want: number
): Rewrite | null {
  const hasUnion = top.some(tk => ['UNION', 'EXCEPT', 'INTERSECT'].includes(tk.word))
  const orderBy = top.find((tk, i) => tk.word === 'ORDER' && top[i + 1]?.word === 'BY')
  const offsets = top.filter(tk => tk.word === 'OFFSET')
  const fetches = top.filter(tk => tk.word === 'FETCH')
  if (offsets.length > 1 || fetches.length > 1) return null
  if (fetches.length && !offsets.length) return null

  // 主 SELECT 后的 ALL/DISTINCT/TOP
  const afterSelect = text.slice(mainSelect.end)
  const head = /^\s+(ALL\s+|DISTINCT\s+)?TOP\s+(?:\(\s*(\d+)\s*\)|(\d+))(\s+PERCENT)?(\s+WITH\s+TIES)?/i.exec(afterSelect)
  const distinct = /^\s+DISTINCT\b/i.test(afterSelect) || /DISTINCT/i.test(head?.[1] || '')
  let originalLimit: number | null = null
  let originalOffset = 0
  let stripped = body

  if (head) {
    if (head[4] || head[5]) return null // TOP PERCENT / WITH TIES 语义无法用 OFFSET 等价
    if (offsets.length) return null // TOP 与 OFFSET/FETCH 不能组合，原语句本就报错
    if (hasUnion) return null // UNION 首段 TOP 只限首段，改到末尾会改变语义
    originalLimit = Number(head[2] ?? head[3])
    // 摘掉 TOP 子句（保留 SELECT / DISTINCT），行数上限改由 OFFSET/FETCH 钳制
    const topMatch = /\bTOP\s+(?:\(\s*\d+\s*\)|\d+)/i.exec(text.slice(mainSelect.end))
    if (!topMatch) return null
    const s = mainSelect.end + topMatch.index
    const e = s + topMatch[0].length
    stripped = body.slice(0, s) + ' ' + body.slice(e)
  } else if (top.some(tk => tk.word === 'TOP' && tk.start > mainSelect.start)) {
    return null // TOP 不在主 SELECT 头部（非常规写法）：回落
  }

  if (offsets.length) {
    if (!orderBy || orderBy.start > offsets[0].start) return null
    const tail = text.slice(offsets[0].start)
    const m = /^OFFSET\s+(\d+)\s+(?:ROW|ROWS)(?:\s+FETCH\s+(?:NEXT|FIRST)\s+(\d+)\s+(?:ROW|ROWS)\s+ONLY)?\s*$/i.exec(tail)
    if (!m) return null
    originalOffset = Number(m[1])
    originalLimit = m[2] ? Number(m[2]) : null
    if (originalLimit != null && off >= originalLimit) return null
    const fetch = Math.min(want, originalLimit == null ? want : originalLimit - off)
    const sql = body.slice(0, offsets[0].start) +
      `OFFSET ${originalOffset + off} ROWS FETCH NEXT ${fetch} ROWS ONLY`
    return { sql, originalLimit, originalOffset, fetch }
  }

  if (originalLimit != null && off >= originalLimit) return null
  // 没有 ORDER BY 时补 ORDER BY (SELECT NULL) 满足 OFFSET/FETCH；
  // DISTINCT 下 ORDER BY 项必须出现在选择列表、UNION 下只能引用首段列，这两种回落
  if (!orderBy && (distinct || hasUnion)) return null
  const fetch = Math.min(want, originalLimit == null ? want : originalLimit - off)
  const sql = stripped + (orderBy ? '' : ' ORDER BY (SELECT NULL)') +
    ` OFFSET ${off} ROWS FETCH NEXT ${fetch} ROWS ONLY`
  return { sql, originalLimit, originalOffset, fetch }
}

/** MySQL / PostgreSQL / SQLite：剥顶层 ORDER BY 与 LIMIT/OFFSET/FETCH 尾巴 */
function countInnerLimit(a: AnalyzedSelect, dialect: PagingDialect): CountInner | null {
  const { body, text, top, mainSelect } = a
  const orderBy = topOrderBy(top)
  if (orderBy === 'multi') return null
  const limits = top.filter(tk => tk.word === 'LIMIT')
  const offsets = top.filter(tk => tk.word === 'OFFSET')
  const fetches = top.filter(tk => tk.word === 'FETCH')
  if (limits.length > 1 || offsets.length > 1 || fetches.length > 1) return null

  let originalLimit: number | null = null
  let originalOffset = 0
  let tailStart = -1 // LIMIT/OFFSET/FETCH 尾巴起点；-1 = 无尾巴

  if (limits.length) {
    if (fetches.length) return null
    // 尾巴格式与 rewriteLimit 同等严格：非字面量 LIMIT / LIMIT 后还有子句一律回落
    const tail = text.slice(limits[0].start)
    const m = /^LIMIT\s+(ALL|-\d+|\d+)(?:\s*,\s*(\d+))?(?:\s+OFFSET\s+(\d+))?\s*$/i.exec(tail)
    if (!m) return null
    const comma = m[2] != null
    if (comma && dialect === 'postgres') return null
    if (m[1].toUpperCase() === 'ALL') {
      if (dialect === 'mysql') return null
      originalOffset = m[3] ? Number(m[3]) : 0
    } else if (m[1].startsWith('-')) {
      if (dialect !== 'sqlite') return null
      originalOffset = m[3] ? Number(m[3]) : 0
    } else if (comma) {
      originalOffset = Number(m[1])
      originalLimit = Number(m[2])
    } else {
      originalLimit = Number(m[1])
      originalOffset = m[3] ? Number(m[3]) : 0
    }
    if (offsets.length && offsets[0].start < limits[0].start) return null
    tailStart = limits[0].start
  } else if (offsets.length || fetches.length) {
    // 无 LIMIT 的 OFFSET / FETCH：只有 PG 合法（与 rewriteLimit 一致）
    if (dialect !== 'postgres') return null
    const start = Math.min(offsets[0]?.start ?? Infinity, fetches[0]?.start ?? Infinity)
    const tail = text.slice(start)
    const m = /^(?:OFFSET\s+(\d+)(?:\s+(?:ROW|ROWS))?\s+)?FETCH\s+(?:FIRST|NEXT)(?:\s+(\d+|ALL))?\s+(?:ROW|ROWS)\s+ONLY\s*$/i.exec(tail)
      || /^OFFSET\s+(\d+)(?:\s+(?:ROW|ROWS))?\s*$/i.exec(tail)
    if (!m) return null
    originalOffset = m[1] ? Number(m[1]) : 0
    const cnt = (m as any)[2]
    originalLimit = cnt == null || String(cnt).toUpperCase() === 'ALL' ? null : Number(cnt)
    if (fetches.length && cnt == null) originalLimit = 1 // FETCH FIRST ROW ONLY = 1 行
    tailStart = start
  }

  // 内层终点：ORDER BY 在尾巴之前时从 ORDER BY 剥（排序不影响行数）；
  // ORDER BY 在 LIMIT 之后是非法写法，上面尾巴正则已锚定结尾、会先回落
  let innerEnd = body.length
  if (orderBy && (tailStart < 0 || orderBy.start < tailStart)) {
    // ORDER BY 后必须有排序项（`ORDER BY` 光杆是语法错误，不冒充可计数）
    const by = top[top.indexOf(orderBy) + 1]
    if (!text.slice(by.end, tailStart < 0 ? body.length : tailStart).trim()) return null
    innerEnd = orderBy.start
  } else if (tailStart >= 0) {
    innerEnd = tailStart
  }
  if (tailCutsUnion(top, innerEnd)) return null
  const inner = body.slice(mainSelect.start, innerEnd)
  if (!inner.trim()) return null
  return { sql: inner, originalLimit, originalOffset }
}

/** SQL Server：摘主 SELECT 头部 TOP、剥 ORDER BY 与 OFFSET/FETCH 尾巴 */
function countInnerMssql(a: AnalyzedSelect): CountInner | null {
  const { body, text, top, mainSelect } = a
  const hasUnion = top.some(tk => ['UNION', 'EXCEPT', 'INTERSECT'].includes(tk.word))
  const orderBy = topOrderBy(top)
  if (orderBy === 'multi') return null
  const offsets = top.filter(tk => tk.word === 'OFFSET')
  const fetches = top.filter(tk => tk.word === 'FETCH')
  if (offsets.length > 1 || fetches.length > 1) return null
  if (fetches.length && !offsets.length) return null

  // 主 SELECT 后的 ALL/DISTINCT/TOP（与 rewriteMssql 同等判定）
  const afterSelect = text.slice(mainSelect.end)
  const head = /^\s+(ALL\s+|DISTINCT\s+)?TOP\s+(?:\(\s*(\d+)\s*\)|(\d+))(\s+PERCENT)?(\s+WITH\s+TIES)?/i.exec(afterSelect)
  let originalLimit: number | null = null
  let originalOffset = 0
  let topSpan: { start: number; end: number } | null = null

  if (head) {
    if (head[4] || head[5]) return null // TOP PERCENT / WITH TIES：回落无总数
    if (offsets.length) return null // TOP 与 OFFSET/FETCH 不能组合
    if (hasUnion) return null // UNION 首段 TOP 只限首段，摘掉会数多
    originalLimit = Number(head[2] ?? head[3])
    const topMatch = /\bTOP\s+(?:\(\s*\d+\s*\)|\d+)/i.exec(text.slice(mainSelect.end))
    if (!topMatch) return null
    const s = mainSelect.end + topMatch.index
    topSpan = { start: s, end: s + topMatch[0].length }
  } else if (top.some(tk => tk.word === 'TOP' && tk.start > mainSelect.start)) {
    return null // TOP 不在主 SELECT 头部：回落
  }

  let innerEnd = body.length
  if (offsets.length) {
    if (!orderBy || orderBy.start > offsets[0].start) return null
    const tail = text.slice(offsets[0].start)
    const m = /^OFFSET\s+(\d+)\s+(?:ROW|ROWS)(?:\s+FETCH\s+(?:NEXT|FIRST)\s+(\d+)\s+(?:ROW|ROWS)\s+ONLY)?\s*$/i.exec(tail)
    if (!m) return null
    originalOffset = Number(m[1])
    originalLimit = m[2] ? Number(m[2]) : null
    const by = top[top.indexOf(orderBy) + 1]
    if (!text.slice(by.end, offsets[0].start).trim()) return null
    innerEnd = orderBy.start // ORDER BY + OFFSET/FETCH 一起剥（子查询裸 ORDER BY 非法）
  } else if (orderBy) {
    const by = top[top.indexOf(orderBy) + 1]
    if (!text.slice(by.end).trim()) return null
    innerEnd = orderBy.start
  }
  if (tailCutsUnion(top, innerEnd)) return null
  // DISTINCT / UNION 无 ORDER BY 时分页续取要回落，但 wrap COUNT 不需要排序，照常计数
  let inner = body.slice(mainSelect.start, innerEnd)
  if (topSpan) {
    const s = topSpan.start - mainSelect.start
    const e = topSpan.end - mainSelect.start
    inner = inner.slice(0, s) + ' ' + inner.slice(e)
  }
  if (!inner.trim()) return null
  return { sql: inner, originalLimit, originalOffset }
}

/**
 * 分页结果的 info 文案：有真实总数（COUNT 成功）时带上「共 N 条」，
 * 没有时回落「至少 N 条 · 还有更多」。loadedRows 在离散模型里是
 * 本页末尾位置（offset+本页行数），不是累计已加载。
 */
export function pagedResultInfo(
  loadedRows: number,
  opts: { hasMore?: boolean; truncated?: boolean; totalRowsExact?: number }
): string {
  const loaded = loadedRows.toLocaleString()
  const total = opts.totalRowsExact == null ? null : opts.totalRowsExact.toLocaleString()
  if (opts.hasMore) {
    return total != null
      ? bi(`共 ${total} 条 · 本页显示至第 ${loaded} 条，翻页查看其它页`,
          `${total} row(s) in total · this page ends at row ${loaded}; page to see other rows`)
      : bi(`至少 ${(loadedRows + 1).toLocaleString()} 条 · 还有更多，翻页查看下一页`,
          `At least ${(loadedRows + 1).toLocaleString()} row(s) · more available on the next page`)
  }
  if (opts.truncated) {
    return total != null
      ? bi(`共 ${total} 条 · 已达到总上限 ${loaded} 条，后续数据不可达`,
          `${total} row(s) in total · total limit of ${loaded} row(s) reached; remaining rows are unreachable`)
      : bi(`已达到总上限 ${loaded} 条，后续数据不可达`,
          `Total limit of ${loaded} row(s) reached; remaining rows are unreachable`)
  }
  const done = total ?? loaded
  return bi(`共 ${done} 条`, `${done} row(s) in total`)
}

/**
 * 把一页分页取数结果收尾：丢探针行、判 hasMore / truncated / 真实总数。
 * result.rows 可能是 fetch 行（keep+探针）；多结果集 / 已取消时不续取。
 * 未耗尽时 totalRowsExact 先留 undefined，渲染层随后异步 COUNT 成功再回填真实总数。
 */
export function finalizePagedResult(result: QueryResult, plan: QueryPagePlan, offset: number): QueryResult {
  const rows = result.rows || []
  const probe = rows.length > plan.keep
  const kept = probe ? rows.slice(0, plan.keep) : rows
  const loadedRows = offset + kept.length
  const multi = (result.resultSets?.length || 0) > 1
  const hasMore = probe && !plan.capLimited && !multi && !result.partial
  const truncated = probe && (plan.capLimited || multi)
  const out: QueryResult = {
    ...result,
    // 多结果集时各段同步丢探针行，避免页签里还留着第 1001 行与主结果不一致
    ...(multi ? {
      resultSets: result.resultSets!.map(x => ({
        sql: x.sql,
        result: { ...x.result, rows: x.result.rows.slice(0, plan.keep), rowCount: Math.min(x.result.rowCount, plan.keep), hasMore: false }
      }))
    } : {}),
    rows: kept,
    rowCount: kept.length,
    truncated,
    hasMore,
    loadedRows,
    totalRowsExact: hasMore || truncated ? undefined : loadedRows,
    pageOffset: offset,
    pageLimit: plan.pageSize,
    fetchSize: plan.pageSize,
    pageable: !multi
  }
  if (!result.partial) {
    out.info = pagedResultInfo(loadedRows, { hasMore, truncated })
  }
  return out
}

/**
 * 采纳一页离散取数结果（渲染层）：目标页行替换当前显示，不追加。
 *
 * 防旧主进程 / 批次不一致静默翻页无效：
 * - 返回行多于 limit（旧主进程忽略 limit、仍按 1000 一批）：只取前 limit 行
 *   显示，多出的行证明还有下一页，标 staleMain 让界面明示需重启 dev；
 * - 返回行少于 limit 却称 hasMore（旧主进程 limit=5000 时只回 1000）：
 *   接受了下一页 offset 就会跳过中间行，必须拒绝、留在当前页并明示重启；
 * - 目标页为空（offset 已越过末尾）：拒绝假跳，留在当前页；
 * - pageOffset 与请求不一致：拒绝。
 * 总数：本页不带 COUNT 时保留 prev 已知总数；耗尽时以本页末尾校正；
 * hasMore 时已知总数小于本页末尾+探针则抬到下限。
 */
export interface DiscretePageOutcome {
  ok: boolean
  /** 拒绝原因：empty=目标页无数据；short=批次行数不足（疑似旧主进程）；offset=偏移不一致 */
  reason?: 'empty' | 'short' | 'offset' | 'partial'
  /** 主进程批次大小与请求 limit 不一致（未重启 dev 的旧主进程），界面必须明示 */
  staleMain: boolean
  result: QueryResult
}

export function adoptDiscretePage(
  prev: QueryResult | null,
  page: QueryResult,
  offset: number,
  limit: number
): DiscretePageOutcome {
  const rows = page.rows || []
  const staleMain = page.fetchSize != null && page.fetchSize !== limit
    || (page.pageLimit != null && page.pageLimit !== limit)
  if (page.pageOffset != null && page.pageOffset !== offset) {
    return { ok: false, reason: 'offset', staleMain, result: prev ?? page }
  }
  // 被取消/未取完的半截页绝不能当成功跳页采纳（行数不足/空页会假跳）；
  // 首屏 prev=null 时 result 仍回 page 本身，用户停止后已取回行可看
  if (page.partial) {
    return { ok: false, reason: 'partial', staleMain, result: prev ?? page }
  }
  if (rows.length === 0 && offset > 0 && !page.partial) {
    return { ok: false, reason: 'empty', staleMain, result: prev ?? page }
  }
  const excess = rows.length > limit
  const kept = excess ? rows.slice(0, limit) : rows
  const hasMore = excess ? true : !!page.hasMore
  const truncated = excess ? false : !!page.truncated
  if (!excess && kept.length < limit && hasMore && !truncated && !page.partial) {
    return { ok: false, reason: 'short', staleMain: true, result: prev ?? page }
  }
  const end = offset + kept.length
  let totalRowsExact: number | undefined
  if (!hasMore && !truncated && !page.partial) {
    totalRowsExact = end
  } else {
    const known = page.totalRowsExact ?? prev?.totalRowsExact
    totalRowsExact = known == null ? undefined : Math.max(known, end + (hasMore || truncated ? 1 : 0))
  }
  const result: QueryResult = {
    ...(prev ?? page),
    ...page,
    columns: page.columns?.length ? page.columns : (prev?.columns || []),
    columnTypes: page.columnTypes || prev?.columnTypes,
    rows: kept,
    rowCount: kept.length,
    truncated,
    hasMore,
    loadedRows: end,
    totalRowsExact,
    pageOffset: offset,
    pageLimit: limit,
    fetchSize: limit,
    pageable: true,
    resultSets: undefined,
    batches: prev?.batches,
    info: !page.partial
      ? pagedResultInfo(end, { hasMore, truncated, totalRowsExact })
      : page.info
  }
  return { ok: true, staleMain, result }
}

/**
 * COUNT 是否依赖查询标签的会话上下文（爸爸决定自动 COUNT 保留，但走独立
 * 连接并行、不占翻页队列）。依赖会话的情形回落同会话串行，保证正确性：
 * - 没选数据库：未限定表名靠会话当前库（USE / search_path）解析，换连接会数错库；
 * - 用户变量 @var / MSSQL #temp / pg_temp / SQLite temp. 临时对象；
 * - 会话状态函数 LAST_INSERT_ID / FOUND_ROWS / CONNECTION_ID / ROW_COUNT。
 * 事务内未提交数据 / 已建临时表这类「语句本身看不出来」的状态由主进程
 * 按标签会话跟踪（见 main/index.ts sessionState），命中时同样回落串行。
 */
export function countNeedsSession(sql: string, dialect: PagingDialect, hasDatabase: boolean): boolean {
  if (!hasDatabase) return true
  const a = analyzeSelect(sql, dialect)
  if (!a) return true // 不可计数语句反正回落无总数，不必占独立连接
  const text = a.text
  if (/@/.test(text)) return true
  if (dialect === 'mssql' && /#[A-Za-z_]/.test(text)) return true
  if (/\b(LAST_INSERT_ID|FOUND_ROWS|CONNECTION_ID|ROW_COUNT|PG_TEMP)\b/i.test(text)) return true
  if (dialect === 'sqlite' && /\btemp\s*\./i.test(text)) return true
  return false
}

/** 深分页延迟关联阈值（与表数据页 DEEP_OFFSET 一致） */
export const DEEP_PAGE_OFFSET = 5000

export interface SimpleTableSelect {
  /** 限定库名（语句里写了 db.table 时）；undefined = 靠当前库解析 */
  database?: string
  table: string
  /** 表别名（无别名时为表名本身，改写时用作外层别名） */
  alias: string
  hasAlias: boolean
  /** 原表引用文本（原样复用到内层子查询） */
  tableRef: string
  /** 选择列表原文（* / alias.* / 简单列清单） */
  selectList: string
  /** WHERE 片段原文（含 WHERE 关键字；无则空串） */
  whereSql: string
  /** ORDER BY 简单列（无则空数组，改写时按主键定序） */
  orderCols: Array<{ col: string; dir: 'ASC' | 'DESC' }>
}

const IDENT_SRC = String.raw`(?:\`(?:[^\`]|\`\`)+\`|"(?:[^"]|"")+"|\[(?:[^\]]|\]\])+\]|[A-Za-z_][A-Za-z0-9_$]*)`
function unquoteIdent(raw: string): string {
  const s = raw.trim()
  if (s.startsWith('`')) return s.slice(1, -1).replaceAll('``', '`')
  if (s.startsWith('"')) return s.slice(1, -1).replaceAll('""', '"')
  if (s.startsWith('[')) return s.slice(1, -1).replaceAll(']]', ']')
  return s
}
function quoteFor(dialect: PagingDialect, name: string): string {
  if (dialect === 'mysql') return '`' + name.replaceAll('`', '``') + '`'
  if (dialect === 'mssql') return '[' + name.replaceAll(']', ']]') + ']'
  return '"' + name.replaceAll('"', '""') + '"'
}

/**
 * 解析可延迟关联改写的「单表简单 SELECT」；不满足任一条件返回 null 回落直查：
 * 无 WITH/JOIN/GROUP BY/HAVING/DISTINCT/集合运算；选择列表只能是 * / alias.* /
 * 简单列清单（无函数/表达式/别名 AS）；FROM 单表（可带库限定与别名）；
 * WHERE 无子查询/变量；ORDER BY 只能是简单列 ASC/DESC。
 * 宁可回落深分页直查，也不能改错语义。
 */
export function parseSimpleTableSelect(sql: string, dialect: PagingDialect): SimpleTableSelect | null {
  const a = analyzeSelect(sql, dialect)
  if (!a || a.first.word !== 'SELECT') return null
  const { body, text, top } = a
  const bad = ['JOIN', 'GROUP', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'DISTINCT', 'WINDOW', 'PIVOT']
  if (top.some(tk => bad.includes(tk.word))) return null
  const froms = top.filter(tk => tk.word === 'FROM')
  if (froms.length !== 1) return null
  const from = froms[0]
  // 选择列表：SELECT 与 FROM 之间
  const selectList = body.slice(a.mainSelect.end, from.start).trim()
  const colSrc = String.raw`${IDENT_SRC}(?:\s*\.\s*(?:${IDENT_SRC}|\*))?`
  if (!new RegExp(String.raw`^(?:\*|${colSrc}(?:\s*,\s*${colSrc})*)$`).test(selectList)) return null
  // FROM 之后到 WHERE/ORDER/LIMIT/OFFSET/FETCH 为止是表引用
  const tailWords = ['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH']
  const tail = top.find(tk => tk.start > from.start && tailWords.includes(tk.word))
  const fromEnd = tail ? tail.start : body.length
  const tableRef = body.slice(from.end, fromEnd).trim()
  const refRe = new RegExp(
    String.raw`^(${IDENT_SRC})(?:\s*\.\s*(${IDENT_SRC}))?(?:\s*\.\s*(${IDENT_SRC}))?(?:\s+(?:AS\s+)?(${IDENT_SRC}))?$`, 'i')
  const rm = refRe.exec(tableRef)
  if (!rm) return null
  const parts = [rm[1], rm[2], rm[3]].filter(Boolean).map(unquoteIdent)
  const table = parts[parts.length - 1]
  const database = parts.length > 1 ? parts[parts.length - 2] : undefined
  const alias = rm[4] ? unquoteIdent(rm[4]) : table
  // WHERE / ORDER BY / LIMIT 尾巴切分（顶层 token 定位，原文截取）
  const whereTk = top.find(tk => tk.word === 'WHERE' && tk.start > from.start)
  const orderTk = top.find((tk, i) => tk.word === 'ORDER' && top[i + 1]?.word === 'BY' && tk.start > from.start)
  const limitTk = top.find(tk => ['LIMIT', 'OFFSET', 'FETCH'].includes(tk.word) && tk.start > from.start)
  const whereEnd = orderTk?.start ?? limitTk?.start ?? body.length
  const whereSql = whereTk ? body.slice(whereTk.start, whereEnd).trim() : ''
  if (whereSql) {
    const whereText = text.slice(whereTk!.start, whereEnd)
    if (/\bSELECT\b/i.test(whereText) || /@/.test(whereText)) return null // 子查询/变量：回落
  }
  const orderCols: SimpleTableSelect['orderCols'] = []
  if (orderTk) {
    const by = top[top.indexOf(orderTk) + 1]
    const orderText = body.slice(by.end, limitTk?.start ?? body.length).trim()
    for (const piece of orderText.split(',')) {
      const m = new RegExp(String.raw`^(?:(${IDENT_SRC})\s*\.\s*)?(${IDENT_SRC})(?:\s+(ASC|DESC))?$`, 'i').exec(piece.trim())
      if (!m) return null // 表达式/函数/位置序号排序：回落
      orderCols.push({ col: unquoteIdent(m[2]), dir: (m[3]?.toUpperCase() as 'ASC' | 'DESC') || 'ASC' })
    }
    if (!orderCols.length) return null
  }
  return { database, table, alias, hasAlias: !!rm[4], tableRef, selectList, whereSql, orderCols }
}

/**
 * 深分页延迟关联计划：offset 够大且已知主键时，内层子查询只扫主键
 * （+排序列走索引）定位本页主键，外层按主键回表取本页宽行，避免
 * OFFSET 直查为被跳过的几百万行逐行回表。无主键/浅页/非单表简单
 * SELECT 返回 null，调用方回落普通 planQueryPage 直查。
 * 排序语义与原 ORDER BY 一致，另加主键平局裁决（原平局顺序本就不确定）；
 * 无 ORDER BY 时按主键定序（防跨页重复/漏行，比无序直查更稳）。
 */
export function planDeepQueryPage(
  sql: string, dialect: PagingDialect, offset: number, pageSize: number, pkCols: string[]
): QueryPagePlan | null {
  const off = Math.floor(offset)
  if (!pkCols.length || off < DEEP_PAGE_OFFSET) return null
  const base = planQueryPage(sql, dialect, off, pageSize)
  if (!base) return null
  const s = parseSimpleTableSelect(sql, dialect)
  if (!s) return null
  const q = (n: string) => quoteFor(dialect, n)
  // 外层/内层共用原表引用与别名：WHERE 原文里的限定列名才不会失效
  const alias = s.alias
  const outerRef = s.tableRef
  const innerRef = s.tableRef
  // 选择列表限定到外层别名，避免与子查询主键列同名歧义；* 展开为 alias.*
  const selectList = s.selectList === '*'
    ? `${q(alias)}.*`
    : s.selectList.split(',').map(piece => {
        const p = piece.trim()
        if (p.endsWith('.*')) return `${q(alias)}.*`
        const col = unquoteIdent(p.split('.').pop()!.trim())
        return `${q(alias)}.${q(col)}`
      }).join(', ')
  const sorts = s.orderCols.length ? s.orderCols : pkCols.map(col => ({ col, dir: 'ASC' as const }))
  const sortFields = new Set(sorts.map(x => x.col.toLowerCase()))
  const tie = pkCols.filter(c => !sortFields.has(c.toLowerCase()))
  const orderInner = [...sorts.map(x => `${q(alias)}.${q(x.col)} ${x.dir}`),
    ...tie.map(c => `${q(alias)}.${q(c)} ASC`)].join(', ')
  const pkList = pkCols.map(c => `${q(alias)}.${q(c)} AS ${q(c)}`).join(', ')
  const joinCond = pkCols.map(c => `${q(alias)}.${q(c)} = ${q('__gewu_k')}.${q(c)}`).join(' AND ')
  const absOff = base.originalOffset + off
  const pageClause = dialect === 'mssql'
    ? `OFFSET ${absOff} ROWS FETCH NEXT ${base.fetch} ROWS ONLY`
    : `LIMIT ${base.fetch} OFFSET ${absOff}`
  const deepSql =
    `SELECT ${selectList} FROM ${outerRef} JOIN ` +
    `(SELECT ${pkList} FROM ${innerRef}${s.whereSql ? ' ' + s.whereSql : ''} ORDER BY ${orderInner} ${pageClause}) ${q('__gewu_k')} ` +
    `ON ${joinCond} ORDER BY ${orderInner}`
  return { ...base, sql: deepSql }
}
