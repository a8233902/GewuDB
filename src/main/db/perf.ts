/**
 * 主进程性能共享层：元数据/计数/建议值缓存、深分页延迟关联、写语句判定。
 *
 * 设计约束：
 * - 缓存只做「短 TTL + 在途去重 + 写后失效」，不改变任何结果语义；
 *   本进程内的 DDL/DML（适配器方法与查询窗口的写语句）都会失效对应缓存，
 *   外部进程的变更最多滞后一个 TTL（元数据 30s / 属性 10s / 计数 15s）。
 * - 深分页延迟关联只在 offset 足够大且有主键时启用：子查询只扫主键+排序列
 *   （索引友好、不回表取宽行），外层按主键回表取本页；排序语义与原
 *   ORDER BY 一致，另加主键做平局裁决（原顺序在平局时本就不确定）。
 */

/** 深分页阈值：offset 达到该值才走延迟关联（浅页直查更省一次连接） */
export const DEEP_OFFSET = 5000

/** 建议值查询超时（毫秒）：超时返回空建议，不让筛选面板挂住 */
export const DISTINCT_TIMEOUT_MS = 3500

interface CacheEntry<V> {
  at: number
  ttlMs: number
  value?: V
  promise?: Promise<V>
}

/**
 * 带 TTL 与在途去重的缓存。
 * 同一 key 的并发请求只发一次底层查询（对象树/属性面板常同时触发多次）。
 * loader 失败不缓存，下次重试。
 */
export class TtlCache<V> {
  private map = new Map<string, CacheEntry<V>>()

  async get(key: string, ttlMs: number, loader: () => Promise<V>): Promise<V> {
    if (ttlMs <= 0) return loader()
    const now = Date.now()
    const hit = this.map.get(key)
    if (hit) {
      if (hit.promise) return hit.promise
      if (now - hit.at < hit.ttlMs) return hit.value as V
    }
    const promise = (async () => loader())()
    this.map.set(key, { at: now, ttlMs, promise })
    // M6：缓存上限 1000 条，淘汰最旧
    while (this.map.size > 1000) {
      const first = this.map.keys().next()
      if (first.done) break
      this.map.delete(first.value)
    }
    try {
      const value = await promise
      // 期间若已被失效（写操作清掉），不要把旧结果写回缓存
      if (this.map.get(key)?.promise === promise) this.map.set(key, { at: Date.now(), ttlMs, value })
      return value
    } catch (e) {
      if (this.map.get(key)?.promise === promise) this.map.delete(key)
      throw e
    }
  }

  delete(key: string): void { this.map.delete(key) }

  /** 按前缀失效（key 以 \0 分段，前缀需带到段边界） */
  deletePrefix(prefix: string): void {
    for (const k of this.map.keys()) if (k.startsWith(prefix)) this.map.delete(k)
  }

  clear(): void { this.map.clear() }
  get size(): number { return this.map.size }
}

/** 稳定序列化筛选条件做缓存 key（参数顺序即占位符顺序，不可重排） */
export function stableKey(parts: unknown[]): string {
  return parts.map(p => {
    if (p === null || p === undefined) return ''
    if (typeof p === 'string') return p
    try { return JSON.stringify(p) } catch { return String(p) }
  }).join('\u0001')
}

const MUTATING_HEADS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CREATE', 'DROP', 'ALTER',
  'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'CALL', 'VACUUM', 'REINDEX', 'ANALYZE',
  // Redis 写命令（查询窗口里逐行执行）
  'SET', 'MSET', 'SETEX', 'PSETEX', 'SETNX', 'DEL', 'UNLINK', 'HSET', 'HMSET', 'HDEL',
  'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LSET', 'LREM', 'SADD', 'SREM', 'ZADD', 'ZREM',
  'XADD', 'XDEL', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'APPEND', 'EXPIRE', 'PEXPIRE',
  'PERSIST', 'FLUSHDB', 'FLUSHALL', 'RENAME', 'COPY', 'MOVE', 'RESTORE'
])

/**
 * 这段文本（SQL / Redis 命令 / Mongo db.x.method）会不会改数据或结构。
 * 只用于缓存失效：误判为写只是多清一次缓存，漏判才会读到旧元数据，
 * 所以宁可宽松（字符串字面量里出现关键字也算）。
 * 事务控制（BEGIN/COMMIT/ROLLBACK）不算：数据尚未落定，提交后由后续写语句失效；
 * 但用户在查询窗口手动 BEGIN…INSERT…COMMIT 时 INSERT 本身已触发失效。
 */
export function isMutatingText(text: string): boolean {
  const src = String(text || '')
  // Mongo: db.coll.insertOne / updateMany / deleteOne / drop / replaceOne / createIndex
  if (/\bdb\.[\w$]+\.(insert|update|delete|replace|drop|createIndex|renameCollection)/.test(src)) return true
  for (const seg of src.split(/[;\n]/)) {
    const m = /^\s*(?:--.*$|\/\*[\s\S]*?\*\/\s*)?\(?\s*([A-Za-z]+)/.exec(seg)
    if (!m) continue
    const head = m[1].toUpperCase()
    if (MUTATING_HEADS.has(head)) return true
    // WITH ... INSERT/UPDATE/DELETE：写动词在 CTE 之后
    if (head === 'WITH' && /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(seg)) return true
  }
  return false
}

/** 超时竞速：超时返回 fallback（底层查询在连接池里继续跑完，不占调用方） */
export async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms) })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface DeferredJoinOpts {
  /** 带库前缀的表引用，如 `db`.`t` / "sch"."t" */
  tableRef: string
  /** 主键列（非空才启用；SQLite 可传 ['rowid']） */
  pkCols: string[]
  /** WHERE 片段（含 WHERE 关键字或空串），参数占位符与原查询一致 */
  whereSql: string
  /** 排序键；为空时按主键升序（原无序翻页本就不确定，定序反而防重复/漏行） */
  sorts: { field: string; order: 'asc' | 'desc' }[]
  quote: (s: string) => string
  offset: number
  limit: number
  dialect: 'limit' | 'mssql'
}

/**
 * 深分页延迟关联 SQL；不满足条件（浅页/无主键）返回 null，调用方走直查。
 *
 * 直查 `SELECT * ... ORDER BY x LIMIT n OFFSET 100000` 要为被跳过的
 * 10 万行逐行回表取宽行；延迟关联子查询只取主键（+排序列走索引），
 * 外层只回表本页 n 行。传输量不变（仍是本页），服务端扫描/回表量
 * 从 offset 行宽行降为 offset 个索引项 + n 行宽行。
 */
export function deferredJoinSql(o: DeferredJoinOpts): string | null {
  const offset = Math.floor(o.offset)
  const limit = Math.floor(o.limit)
  if (!o.pkCols.length || offset < DEEP_OFFSET || limit < 1) return null
  const q = o.quote
  const sorts = o.sorts.length ? o.sorts : o.pkCols.map(field => ({ field, order: 'asc' as const }))
  const pkList = o.pkCols.map(q).join(', ')
  // 平局裁决（L11）：排序键未含全部主键时补主键升序，内层选页与外层展示同序，
  // 否则排序值大量相同时内层跨页边界不稳定，会重复/漏行
  const sortFields = new Set(sorts.map(s => s.field))
  const tieCols = o.pkCols.filter(c => !sortFields.has(c))
  const orderInner = [...sorts.map(s => `${q(s.field)} ${s.order === 'desc' ? 'DESC' : 'ASC'}`),
    ...tieCols.map(c => `${q(c)} ASC`)].join(', ')
  const outerOrder = [...sorts.map(s => `t.${q(s.field)} ${s.order === 'desc' ? 'DESC' : 'ASC'}`),
    ...tieCols.map(c => `t.${q(c)} ASC`)].join(', ')
  const pageClause = o.dialect === 'mssql'
    ? `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`
    : `LIMIT ${limit} OFFSET ${offset}`
  const joinCond = o.pkCols.map(c => `t.${q(c)} = k.${q(c)}`).join(' AND ')
  return `SELECT t.* FROM ${o.tableRef} t JOIN (SELECT ${pkList} FROM ${o.tableRef}${o.whereSql} ORDER BY ${orderInner} ${pageClause}) k ON ${joinCond} ORDER BY ${outerOrder}`
}
