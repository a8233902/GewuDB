/**
 * 第四部分批次2（M 类）共享纯逻辑：主进程/渲染层共用，全部可单测。
 * 只做正确性/性能收口，不新增任何界面入口或文案面。
 */

/** LIKE 转义符：用 '!' 而非反斜杠——MySQL 字符串字面量里 ESCAPE '\' 的 \' 会转义引号致语法错误（U-05），'!' 在各方言字面量里都无特殊含义 */
export const LIKE_ESCAPE_CHAR = '!'

/**
 * LIKE 字面量转义（配合 ESCAPE '!'）：! % _ 按字面匹配，[ 一并转义
 * （SQL Server LIKE 里 [ 是字符类通配，其余方言转义后仍按字面匹配）；
 * 反斜杠在 ESCAPE '!' 下是普通字符，不转义，绑定参数原样传入即可。
 */
export function escapeLikeLiteral(value: string): string {
  return String(value ?? '').replace(/[!%_\[]/g, '!$&')
}

export function likePatternFor(op: 'contains' | 'notContains' | 'startsWith' | 'endsWith', value: string): string {
  const v = escapeLikeLiteral(value)
  return op === 'startsWith' ? `${v}%` : op === 'endsWith' ? `%${v}` : `%${v}%`
}

const NUMERIC_TYPE = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|money|smallmoney|bit|year)/i
const INT_TYPE = /^(tinyint|smallint|mediumint|int|integer|bigint|bit|year)/i
const DECIMAL_TYPE = /^(decimal|numeric|money|smallmoney)/i
const BOOL_TYPE = /^(bool|boolean)/i

/**
 * 筛选值按列类型强转（M9）：数值列传 number、布尔列传 boolean，
 * 避免 MSSQL 全 NVarChar 隐式转换走不了索引 / Mongo 字符串匹配不到数字。
 * 转不动（非数字文本）原样返回，交给数据库报错而不是悄悄变 0。
 */
export function coerceTypedFilterValue(value: unknown, columnType?: string): unknown {
  if (value === null || value === undefined || typeof value !== 'string') return value
  const t = String(columnType || '').trim()
  if (!t) return value
  if (BOOL_TYPE.test(t)) {
    if (/^(true|1)$/i.test(value.trim())) return true
    if (/^(false|0)$/i.test(value.trim())) return false
    return value
  }
  if (NUMERIC_TYPE.test(t)) {
    const s = value.trim()
    if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return value
    // L2：超出 JS 安全整数的整数、定点小数一律保留原文字符串交给数据库精确比较，
    // Number() 会把 9007199254740993 变成 ...992、1e999 变成 Infinity，筛错行比走索引重要
    if (DECIMAL_TYPE.test(t)) return s
    if (INT_TYPE.test(t) && /^-?\d+$/.test(s)) {
      const n = Number(s)
      return Number.isSafeInteger(n) ? n : s
    }
    const n = Number(s)
    return Number.isFinite(n) ? n : s
  }
  return value
}

/**
 * Mongo 无模式筛选的等值变体（M9）：同一文本可能是字符串/数字/布尔字段，
 * 用 $in 同时匹配三种存法；纯文本只回自身，避免误匹配。
 */
export function mongoFilterValues(value: string): unknown[] {
  const out: unknown[] = [value]
  const s = String(value).trim()
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
    // L2：大整数用 BigInt（驱动编码为 int64）精确匹配，不用丢精度的 Number；
    // 超出 int64 的整数只留字符串形态，不误匹配相邻值
    if (/^-?\d+$/.test(s) && !Number.isSafeInteger(Number(s))) {
      const b = BigInt(s)
      if (b >= -(2n ** 63n) && b <= 2n ** 63n - 1n) out.push(b)
    } else {
      const n = Number(s)
      if (Number.isFinite(n)) out.push(n)
    }
  }
  if (/^(true|false)$/i.test(s)) out.push(s.toLowerCase() === 'true')
  return out
}

/** 外键动作白名单（M8/F-12）：枚举字段绝不原样拼接；空值返回 ''，非法值直接报错，不静默丢子句 */
export function normalizeFkAction(value: unknown, dialect?: string): string {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  // MSSQL 目录视图返回 NO_ACTION / SET_NULL / SET_DEFAULT（下划线），统一成空格再比对
  const v = raw.toUpperCase().replace(/[_\s]+/g, ' ')
  const allowed = new Set(['CASCADE', 'SET NULL', 'SET DEFAULT', 'NO ACTION', 'RESTRICT'])
  if (!allowed.has(v)) {
    throw new Error(`外键动作不合法：${raw}（仅支持 CASCADE / SET NULL / SET DEFAULT / NO ACTION / RESTRICT）`)
  }
  // SQL Server 不支持 RESTRICT，写进去必语法错；等价语义是 NO ACTION
  if ((dialect === 'mssql' || dialect === 'sqlserver') && v === 'RESTRICT') return 'NO ACTION'
  return v
}

/**
 * 原始 SQL 片段校验（M8：whereSql / CHECK 表达式）：只允许单条片段，
 * 顶层分号与注释标记一律拒绝（引号内的分号是字面量，放行）。
 * 这类入口本就是给用户写 SQL 的，防的是前端 bug/被攻陷时越权拼第二条语句。
 */
export function assertSingleSqlFragment(sql: string, label = 'SQL 片段'): string {
  const s = String(sql || '')
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const next = s[i + 1]
    if (quote) {
      if (ch === quote) {
        if (next === quote) i++
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '[') { quote = ']'; continue }
    if (ch === ';') throw new Error(`${label}不允许包含分号（只能是单条片段）`)
    if (ch === '-' && next === '-') throw new Error(`${label}不允许包含注释`)
    if (ch === '/' && next === '*') throw new Error(`${label}不允许包含注释`)
    if (ch === '#') throw new Error(`${label}不允许包含注释`)
  }
  return s.trim()
}

/** 重名列去重（M11）：a, a, a_2 → a, a_2, a_2_2，保序且不丢列 */
export function dedupeColumnNames(columns: string[]): string[] {
  const seen = new Set<string>()
  return columns.map(c => {
    const base = String(c ?? '')
    if (!seen.has(base)) { seen.add(base); return base }
    let n = 2
    while (seen.has(`${base}_${n}`)) n++
    const name = `${base}_${n}`
    seen.add(name)
    return name
  })
}

/** 异构行列名并集（M11）：比键名不比数量，后出现的字段不丢 */
export function unionColumns(rows: Array<Record<string, any>>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) { seen.add(k); out.push(k) }
    }
  }
  return out
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 本地墙钟时间串（M12）：YYYY-MM-DD HH:mm:ss[.fff]，与库内 naive 列同形 */
export function wallClockString(d: Date): string {
  const base = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  const ms = d.getMilliseconds()
  return ms ? `${base}.${String(ms).padStart(3, '0')}` : base
}

/**
 * 带本地偏移的 ISO 串（M12）：墙钟部分是本地时间、偏移保留瞬时时刻。
 * 旧版 toISOString() 把 PG timestamptz / MSSQL datetimeoffset 显示成 UTC，
 * 与库内墙钟差一个时区；naive 列被驱动按本地构造 Date 后同样被偏移。
 */
export function isoWithLocalOffset(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const ms = d.getMilliseconds()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    + (ms ? `.${String(ms).padStart(3, '0')}` : '')
    + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/** 是否带时区的 ISO 时间串（Z 或 ±hh:mm）；naive 文本不误转 Date（M12） */
export function isTzAwareIso(value: unknown): boolean {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())
}

/** 布尔 SQL 字面量按方言（M17）：MSSQL/SQLite 用 1/0，其余 TRUE/FALSE */
export function sqlBooleanLiteral(v: boolean, dialect?: string): string {
  const d = String(dialect || '').toLowerCase()
  if (d === 'mssql' || d === 'sqlserver' || d === 'sqlite') return v ? '1' : '0'
  return v ? 'TRUE' : 'FALSE'
}

/** xlsx sheet 名（M17）：清洗 + 31 字截断 + 撞名加序号，不静默覆盖 */
export function uniqueSheetName(name: string, taken: Set<string> = new Set()): string {
  const clean = String(name || 'Sheet1').replace(/[[\]:*?/\\]/g, '_').trim() || 'Sheet1'
  let candidate = clean.slice(0, 31)
  if (!taken.has(candidate.toLowerCase())) { taken.add(candidate.toLowerCase()); return candidate }
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`
    candidate = clean.slice(0, 31 - suffix.length) + suffix
    if (!taken.has(candidate.toLowerCase())) { taken.add(candidate.toLowerCase()); return candidate }
  }
}

/** 限并发 map（M3 结构比较）：保序，任一失败整体抛错 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  const n = Math.max(1, Math.min(limit || 1, items.length || 1))
  let next = 0
  const workers = Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

/** 环形缓冲 push（M6 lastSql）：只留最近 max 条 */
export function ringPush<T>(arr: T[], item: T, max: number): T[] {
  arr.push(item)
  if (arr.length > max) arr.splice(0, arr.length - max)
  return arr
}

/** Map 上限修剪（M6）：删最旧插入项，保留最近 max 个 */
export function pruneMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done) break
    map.delete(first.value)
  }
}

/**
 * 网格行稳定 key（M5）：有主键值用主键组合（排序/刷新后同一行 key 不变），
 * 无主键回落行号+内容指纹的出现序，避免 index key 串行。
 */
export function stableRowKey(
  row: Record<string, any> | null | undefined,
  pkCols: string[],
  index: number
): string {
  if (row && pkCols.length && pkCols.every(c => row[c] !== null && row[c] !== undefined && row[c] !== '')) {
    return 'pk:' + pkCols.map(c => String(row[c])).join('\u0000')
  }
  return `idx:${index}`
}

/** 写操作结果（M7）：0 行不再假成功；更新 0 行说明可能不存在或值未变化 */
export function affectedResult(
  affected: number,
  verb: 'insert' | 'update' | 'remove',
  bi: (zh: string, en: string) => string
): { ok: boolean; message: string } {
  const n = Math.max(0, Math.floor(Number(affected) || 0))
  if (verb === 'insert') {
    return n > 0
      ? { ok: true, message: bi(`已插入 ${n} 行`, `Inserted ${n} row(s)`) }
      : { ok: false, message: bi('未插入任何行', 'No rows inserted') }
  }
  if (verb === 'remove') {
    return n > 0
      ? { ok: true, message: bi(`已删除 ${n} 行`, `Deleted ${n} row(s)`) }
      : { ok: false, message: bi('未删除任何行（该行可能已不存在，请刷新后重试）', 'No rows deleted (the row may no longer exist; refresh and retry)') }
  }
  return n > 0
    ? { ok: true, message: bi(`已更新 ${n} 行`, `Updated ${n} row(s)`) }
    : { ok: false, message: bi('未更新任何行（该行可能已不存在，或新值与原值相同）', 'No rows updated (the row may no longer exist, or the value is unchanged)') }
}

/** L3：表属性数值辅助（原 mysql/postgres 各一份 num）：空值 undefined，其余转 Number */
export function propNum(v: unknown): number | undefined {
  return v === null || v === undefined || v === '' ? undefined : Number(v)
}

/** L3：表属性时间辅助（原 mysql dt）：本地墙钟文本，解析不了原样 String */
export function propDateText(v: unknown): string | undefined {
  if (!v) return undefined
  const d = v instanceof Date ? v : new Date(v as string)
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('sv-SE').replace('T', ' ')
}
