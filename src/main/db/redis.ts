import { log } from '../services/log'
import { createClient } from 'redis'
import type { RedisClientType } from 'redis'
import { BaseAdapter, makeResult } from './base'
import { bi } from '../../shared/i18n'
import { shapeRedisReply, sanitizeRedisReply, redisTtlText } from '../../shared/redisReply'
import { safePageWindow } from '../../shared/security'
import { parseRedisDbIndex, redisScanTruncated } from '../../shared/batchL'
import type { QueryExecOptions } from './base'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, DbUser, ServerStatusItem
} from '../../shared/types'

/** 单次 SCAN 拉取的键数量上限（避免大库卡死） */
const KEY_SCAN_LIMIT = 500
/** 每个键取 TYPE 时的并发批大小 */
/** 连接池上限：按 (用途, db) 隔离，超限淘汰最久未用的空闲连接 */
const MAX_CLIENTS = 12
/** 只读命令白名单：多行全只读时可 pipeline（服务端按序执行，错误不影响后续只读结果） */
const READONLY_CMDS = new Set(['GET','MGET','HGET','HGETALL','HMGET','HLEN','HEXISTS','HKEYS','HVALS','LRANGE','LLEN','LINDEX','SMEMBERS','SCARD','SISMEMBER','ZRANGE','ZCARD','ZSCORE','TYPE','TTL','PTTL','EXISTS','STRLEN','GETRANGE','SCAN','HSCAN','SSCAN','ZSCAN','INFO','DBSIZE','PING','ECHO','TIME','XRANGE','XLEN','XREVRANGE'])

/** L9：严格解析 "0" / "db3"，`db3x` 等非法值回落 0，不抠数字误切库 */
function dbIndexOf(name?: string): number {
  return parseRedisDbIndex(name)
}

/** 命令行走廊：按空白切分参数，支持单/双引号与转义（与 redis-cli 的习惯一致） */
function splitCommand(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let has = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) { cur += line[++i]; continue }
      if (ch === quote) { quote = null; continue }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue }
    if (/\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ''; has = false }
      continue
    }
    cur += ch
  }
  if (has || cur) out.push(cur)
  return out
}

/** 键类型 → 网格列（Redis 键查看器一致：字段/值 两列或单列） */
function columnsForType(type: string): ColumnMeta[] {
  const col = (name: string, extra: Partial<ColumnMeta> = {}): ColumnMeta => ({
    name, type: 'text', nullable: false, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 1, ...extra
  })
  switch (type) {
    case 'hash': return [col('field', { ordinal: 1 }), col('value', { ordinal: 2 })]
    case 'list': return [col('index', { type: 'integer', ordinal: 1 }), col('value', { ordinal: 2 })]
    case 'set': return [col('member', { ordinal: 1 })]
    case 'zset': return [col('member', { ordinal: 1 }), col('score', { type: 'number', ordinal: 2 })]
    case 'stream': return [col('id', { ordinal: 1 }), col('fields', { ordinal: 2 })]
    default: return [col('value', { ordinal: 1 })]
  }
}

/**
 * Redis（含 KeyDB / Valkey 等兼容实现）适配器。
 * 侧栏把「库」显示为 db0…dbN（由 CONFIG GET databases 决定），「对象」即键；
 * 查询页可直接写 Redis 命令行（GET foo / HGETALL sess:1 / SCAN 0 MATCH a* COUNT 100）。
 */
export class RedisAdapter extends BaseAdapter {
  /** Redis 的「列」是哈希字段，没有可枚举的取值域，建议值不可用 */
  async distinctValuesFresh(): Promise<string[]> { return [] }

  /**
   * 连接隔离（原单连接 SELECT 切库：并发的侧栏/分页/查询互相串库，
   * 长命令还队头阻塞一切）：按 (用途, db) 各一条连接，建连时即选定 db，
   * 永不 SELECT 切换。meta=对象树/分页/属性，query=查询窗口（阻塞命令只堵自己）。
   */
  private clients = new Map<string, { client: RedisClientType; id: number | null; lastUsed: number; busy: boolean }>()
  private baseOpts: any = null
  private clientsPending = new Map<string, Promise<RedisClientType>>()
  /** 取消代次：cancel() 自增，扫描循环/多行命令据此协作停止 */
  private cancelGen = 0
  /** 查询窗口在途连接（cancel 时 CLIENT KILL 它） */
  private queryInFlight: { key: string; client: RedisClientType; id: number | null } | null = null

  protected override metaTtlMs(): number { return 3000 }
  protected override onMetaInvalidated(): void { this.scanCache.clear() }
  /**
   * 顺序翻页的扫描续点（Top12 #9）：hash/set/stream 无随机定位，记住上一页的
   * HSCAN/SSCAN 游标（含批次余量）/ stream 末尾 id，下一页直接续扫，
   * 传输量恒为单页量级；跳页/回页则从头扫（语义与 SCAN 一致，弱一致）。
   */
  private scanCache = new Map<string, { page: number; pageSize: number; cursor: number; leftover: any[]; lastId?: string }>()

  async connect(): Promise<void> {
    const opts: any = {
      socket: {
        host: this.cfg.host && !this.cfg.host.includes('://') ? this.cfg.host : '127.0.0.1',
        port: Number(this.cfg.port) || 6379,
        connectTimeout: 15000,
        // 断线后不再无限重连
        reconnectStrategy: false
      },
      // 测试连接时不要因为命令队列积压而挂住
      disableOfflineQueue: true
    }
    if (this.cfg.user) opts.username = this.cfg.user
    if (this.cfg.password) opts.password = this.cfg.password
    if (this.cfg.ssl?.enabled) {
      const fs = await import('node:fs')
      opts.socket.tls = true
      opts.socket.rejectUnauthorized = this.cfg.ssl.rejectUnauthorized !== false
      try {
        if (this.cfg.ssl.caPath) opts.socket.ca = [fs.readFileSync(this.cfg.ssl.caPath)]
        if (this.cfg.ssl.certPath) opts.socket.cert = fs.readFileSync(this.cfg.ssl.certPath)
        if (this.cfg.ssl.keyPath) opts.socket.key = fs.readFileSync(this.cfg.ssl.keyPath)
      } catch (e: any) {
        throw new Error(bi(`读取证书失败：${e?.message || e}`, `Failed to read certificate: ${e?.message || e}`))
      }
    }
    this.baseOpts = opts
    // D-09：clientFor 里 connect() 已等到 ready（含 AUTH）并跑过 CLIENT ID 一次往返，
    // 再补 ping 只是多一次 RTT；保留原语义（连不上就抛）但不重复探测
    await this.clientFor(dbIndexOf(this.cfg.database), 'meta')
  }

  /** 取 (用途, db) 对应连接，懒创建；建连即选库，之后永不切换 */
  private async clientFor(db: number, lane: 'meta' | 'query'): Promise<RedisClientType> {
    if (!this.baseOpts) throw new Error(bi('连接未建立', 'Not connected'))
    // P2-3：session 标签的 meta 通道借 shared 的连接（按 db 共享），
    // query 通道仍每标签独立（SELECT/MULTI/阻塞命令隔离，cancel 只杀自己的）
    if (lane === 'meta' && this.role === 'session' && this.metaPeer instanceof RedisAdapter) {
      return this.metaPeer.clientFor(db, 'meta')
    }
    const key = `${lane}:${db}`
    const hit = this.clients.get(key)
    if (hit) { hit.lastUsed = Date.now(); return hit.client }
    const pending = this.clientsPending.get(key)
    if (pending) return pending
    const creating = this.createClientFor(key, db)
    this.clientsPending.set(key, creating)
    try { return await creating } finally { this.clientsPending.delete(key) }
  }

  private async createClientFor(key: string, db: number): Promise<RedisClientType> {
    const client = createClient({ ...this.baseOpts, database: db }) as RedisClientType
    client.on('error', () => { /* 由各命令的 Promise 反馈 */ })
    await client.connect()
    // CLIENT ID 供 cancel 时精准 KILL（Redis 5+；旧版取不到则断开兜底）
    const id = await client.sendCommand(['CLIENT', 'ID']).then(v => Number(v) || null).catch(() => null)
    this.clients.set(key, { client, id, lastUsed: Date.now(), busy: false })
    // session 角色只持有 query 通道连接，上限收紧；shared 维持原上限
    const cap = this.role === 'session' ? 6 : MAX_CLIENTS
    if (this.clients.size > cap) {
      const idle = [...this.clients.entries()]
        .filter(([k, v]) => k !== key && !v.busy)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
      if (idle) {
        this.clients.delete(idle[0])
        try { await idle[1].client.quit() } catch { try { await idle[1].client.disconnect() } catch { /* ignore */ } }
      }
    }
    return client
  }

  private raw(c: RedisClientType, args: string[]): Promise<any> {
    return c.sendCommand(args as any, { returnBuffers: true } as any)
  }

  private entryOf(client: RedisClientType) {
    for (const [key, v] of this.clients) if (v.client === client) return { key, ...v }
    return null
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()]
    this.clients.clear()
    this.baseOpts = null
    await Promise.all(all.map(async ({ client }) => {
      try { await client.quit() } catch (e) { log.warn('redis', e); try { await client.disconnect() } catch { /* ignore */ } }
    }))
  }

  async ping(): Promise<boolean> {
    if (!this.baseOpts) return false
    // 走 meta 连接探测：查询窗口跑阻塞命令时不误判断线
    try { await (await this.clientFor(dbIndexOf(this.cfg.database), 'meta')).ping(); return true } catch { return false }
  }

  private async typeOf(c: RedisClientType, key: string): Promise<string> {
    const t = await c.sendCommand(['TYPE', key])
    return String(t ?? 'none')
  }

  async listDatabases(): Promise<string[]> {
    try {
      const r: any = await (await this.clientFor(0, 'meta')).sendCommand(['CONFIG', 'GET', 'databases'])
      // 返回 ['databases', '16']
      const n = Array.isArray(r) ? Number(r[1]) : 0
      const count = Number.isFinite(n) && n > 0 ? Math.min(n, 256) : 16
      return Array.from({ length: count }, (_, i) => `db${i}`)
    } catch (e) { log.warn('redis', e);
      // 云托管实例通常禁用 CONFIG，退回默认 16 个库
      return Array.from({ length: 16 }, (_, i) => `db${i}`)
    }
  }

  async listObjectsFresh(database: string): Promise<DbObject[]> {
    const c = await this.clientFor(dbIndexOf(database), 'meta')
    const gen = this.cancelGen
    const keys: string[] = []
    let cursor = '0'
    let dropped = false // 同批扫到但超上限被丢弃的键
    do {
      if (gen !== this.cancelGen) break // 用户已停止：返回已扫到的部分
      const r: any = await c.scan(Number(cursor), { MATCH: '*', COUNT: 200 })
      cursor = String(r?.cursor ?? '0')
      for (const k of (r?.keys || []) as string[]) {
        if (keys.length >= KEY_SCAN_LIMIT) { dropped = true; break }
        keys.push(String(k))
      }
    } while (cursor !== '0' && keys.length < KEY_SCAN_LIMIT)
    // L9：扫满上限但游标未走完 = 列表被截断，标记给 UI 在既有注释列注明，不再静默
    const truncated = dropped || redisScanTruncated(keys.length, KEY_SCAN_LIMIT, cursor === '0')
    if (truncated) log.warn('redis', `键列表超过 ${KEY_SCAN_LIMIT} 个，仅显示前 ${KEY_SCAN_LIMIT} 个`)

    // TYPE + TTL 全量 pipeline：同 tick 写入即流水线，一次 flush（回复流式返回）。
    // TTL 供键列表「TTL」列（U-16）；取不到时 meta 不带 ttl，UI 整列隐藏。
    const [types, ttls] = await Promise.all([
      Promise.all(keys.map(k => this.typeOf(c, k).catch(() => 'unknown'))),
      Promise.all(keys.map(k => c.sendCommand(['TTL', k])
        .then(v => (v === null || v === undefined ? undefined : Number(v)))
        .catch(() => undefined)))
    ])
    const objs = keys
      .map((k, j) => ({ kind: 'key' as const, name: k, container: database, meta: { type: types[j], ttl: ttls[j] } as Record<string, any> }))
      .sort((a, b) => a.name.localeCompare(b.name))
    // 截断标记只挂首行类型列，避免 500 行重复同一提示
    if (truncated && objs.length) { objs[0].meta.truncated = true; objs[0].meta.scanLimit = KEY_SCAN_LIMIT }
    return objs
  }

  async tableMetaFresh(database: string, key: string): Promise<TableMeta> {
    const c = await this.clientFor(dbIndexOf(database), 'meta')
    // R-01：TYPE 与各类型长度命令并发发出（node-redis 自动 pipeline），
    // 类型不符的长度命令各自 reject 被 allSettled 吞掉，不再用 MULTI 让整批 exec 失败
    const lenCmds = ['HLEN', 'LLEN', 'SCARD', 'ZCARD', 'XLEN', 'STRLEN']
    const typeOfCmd: Record<string, string> = { HLEN: 'hash', LLEN: 'list', SCARD: 'set', ZCARD: 'zset', XLEN: 'stream', STRLEN: 'string' }
    let type = 'none'
    let rowCount: number | undefined
    try {
      const settled = await Promise.allSettled([
        c.sendCommand(['TYPE', key]),
        ...lenCmds.map(cmd => c.sendCommand([cmd, key]))
      ])
      const t0 = settled[0]
      type = t0.status === 'fulfilled' ? String(t0.value ?? 'none') : 'none'
      const idx = lenCmds.findIndex(cmd => typeOfCmd[cmd] === type)
      const lr = idx >= 0 ? settled[idx + 1] : null
      if (lr && lr.status === 'fulfilled') {
        const n = Number(lr.value)
        if (Number.isFinite(n)) rowCount = n
      }
    } catch (e) {
      log.warn('redis', e)
      type = await this.typeOf(c, key).catch(() => 'none')
    }
    return {
      name: key,
      // D-08：Redis 键就是键，不再借用 Mongo 的 'collection'（语义偏差）
      kind: 'key',
      columns: columnsForType(type),
      primaryKeys: [],
      rowCount,
      indexes: [],
      foreignKeys: []
    }
  }

  /**
   * 键内容真分页（Top12 #9）：只取当前页，不再全量拉回内存 slice。
   * hash/set 用 HSCAN/SSCAN 游标跳过前页（扫描序即展示序，与旧 HGETALL/SMEMBERS
   * 的无序语义一致）；list/zset 用 LRANGE/ZRANGE 分段；stream 用 XRANGE COUNT
   * 截到本页末尾（深页传输量随页码增长，但不再随键总量增长）；
   * string 用 GETRANGE 截断预览，避免大值全量传输。
   */
  private async pageOfKey(c: RedisClientType, db: number, key: string, type: string, start: number, pageSize: number): Promise<{ rows: Record<string, any>[]; total: number; note?: string }> {
    const lenCmd = type === 'hash' ? 'HLEN' : type === 'list' ? 'LLEN' : type === 'set' ? 'SCARD'
      : type === 'zset' ? 'ZCARD' : type === 'stream' ? 'XLEN' : null
    // 长度与取页并行 pipeline（原先串行等长度再取页，2 轮往返）
    const totalPromise = lenCmd ? c.sendCommand([lenCmd, key]).then(v => Number(v) || 0).catch(() => 0) : Promise.resolve(0)
    switch (type) {
      case 'hash':
      case 'set': {
        const cacheKey = `${db}:${key}:${type}`
        const page = Math.floor(start / pageSize) + 1
        const cached = this.scanCache.get(cacheKey)
        const resume = cached && cached.page === page - 1 && cached.pageSize === pageSize ? cached : null
        const rows: Record<string, any>[] = []
        let cursor = resume ? resume.cursor : 0
        let skipped = resume ? start : 0
        const pending: any[] = resume ? [...resume.leftover] : []
        const take = (item: any) => {
          if (skipped < start) { skipped++; return }
          if (rows.length < pageSize) rows.push(type === 'hash' ? { field: item.field, value: item.value } : { member: item })
          else pending.push(item)
        }
        while (pending.length && rows.length < pageSize) take(pending.shift())
        const gen = this.cancelGen
        while (rows.length < pageSize && gen === this.cancelGen && (cursor !== 0 || !resume && skipped === 0 && rows.length === 0)) {
          const r: any = await this.raw(c, [type === 'hash' ? 'HSCAN' : 'SSCAN', key, String(cursor), 'COUNT', String(Math.min(1000, Math.max(pageSize, 100)))])
          cursor = Number(sanitizeRedisReply(r?.[0]) ?? 0) || 0
          const flat: any[] = Array.isArray(r?.[1]) ? r[1] : []
          const items = type === 'hash'
            ? Array.from({ length: Math.floor(flat.length / 2) }, (_, i) => ({ field: sanitizeRedisReply(flat[i * 2]), value: sanitizeRedisReply(flat[i * 2 + 1]) }))
            : flat.map((m: any) => sanitizeRedisReply(m))
          for (const item of items) take(item)
          if (cursor === 0) break
        }
        this.scanCache.set(cacheKey, { page, pageSize, cursor, leftover: pending })
        return { rows, total: await totalPromise }
      }
      case 'list': {
        const arr: any[] = await this.raw(c, ['LRANGE', key, String(start), String(start + pageSize - 1)])
        return { rows: (arr || []).map((value, i) => ({ index: start + i, value: sanitizeRedisReply(value) })), total: await totalPromise }
      }
      case 'zset': {
        const flat: any[] = await this.raw(c, ['ZRANGE', key, String(start), String(start + pageSize - 1), 'WITHSCORES'])
        const rows = []
        for (let i = 0; i + 1 < (flat || []).length; i += 2) rows.push({ member: sanitizeRedisReply(flat[i]), score: Number(sanitizeRedisReply(flat[i + 1])) })
        return { rows, total: await totalPromise }
      }
      case 'stream': {
        const cacheKey = `${db}:${key}:stream`
        const page = Math.floor(start / pageSize) + 1
        const cached = this.scanCache.get(cacheKey)
        const resume = cached && cached.page === page - 1 && cached.pageSize === pageSize && cached.lastId ? cached : null
        // 顺序翻页：从上一页末尾 id 之后（XRANGE '(' 排他）续取单页；
        // 跳页/首屏：COUNT 截到本页末尾再切片，传输量随页码而非键总量增长
        const arr: any[] = await this.raw(c, resume
          ? ['XRANGE', key, '(' + resume.lastId, '+', 'COUNT', String(pageSize)]
          : ['XRANGE', key, '-', '+', 'COUNT', String(start + pageSize)])
        const entries = (arr || []).map((it: any) => {
          const flat: any[] = Array.isArray(it?.[1]) ? it[1] : []
          const parts: string[] = []
          for (let i = 0; i + 1 < flat.length; i += 2) {
            const fv = sanitizeRedisReply(flat[i + 1])
            parts.push(`${sanitizeRedisReply(flat[i])}=${fv && typeof fv === 'object' ? `base64:${fv.data}` : fv}`)
          }
          return { id: String(sanitizeRedisReply(it?.[0]) ?? ''), fields: parts.join('  ') }
        })
        const slice = resume ? entries : entries.slice(start, start + pageSize)
        const rows = slice
        this.scanCache.set(cacheKey, { page, pageSize, cursor: 0, leftover: [], lastId: slice.length ? slice[slice.length - 1].id : resume?.lastId })
        return { rows, total: await totalPromise }
      }
      default: {
        // string（及其它标量）：只取前 1MB 预览，超长截断并在 info 里注明
        const CAP = 1024 * 1024
        const len = Number(await c.sendCommand(['STRLEN', key]).catch(() => 0)) || 0
        if (!len) {
          const v = await this.raw(c, ['GET', key]).catch(() => null)
          return { rows: v === null ? [] : [{ value: sanitizeRedisReply(v) }], total: v === null ? 0 : 1 }
        }
        const v = await this.raw(c, ['GETRANGE', key, '0', String(CAP - 1)]).catch(() => null)
        if (v === null) return { rows: [], total: 0 }
        return {
          rows: [{ value: sanitizeRedisReply(v) }], total: 1,
          note: len > CAP ? bi(`值共 ${len} 字节，仅预览前 ${CAP} 字节`, `value is ${len} bytes, previewing first ${CAP}`) : undefined
        }
      }
    }
  }

  async queryFresh(text: string, database?: string, _opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    const gen = this.cancelGen
    const continueOnError = !!_opts?.continueOnError
    let db = dbIndexOf(database)
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    if (!lines.length) return makeResult([], t0)
    // 多命令：每条命令一个结果集（组D 15a）。全只读时 pipeline 一次 flush
    // （n 条命令 n 轮往返 → 1 轮）；含写命令时保持逐条串行与「失败即停」语义，
    // 避免错误之后仍执行后续写入。SELECT 只切换本次执行的目标库连接，
    // 不再污染共享连接（原单连接切库串扰的根源）。
    const parsed = lines.map(line => ({ line, args: splitCommand(line) })).filter(x => x.args.length)
    const pipelined = parsed.length > 1 && parsed.every(x => READONLY_CMDS.has(x.args[0].toUpperCase()))
    const resultSets: NonNullable<QueryResult['resultSets']> = []
    const batches: NonNullable<QueryResult['batches']> = []
    let affected = 0
    let error: string | undefined
    let stopped = false
    let failedCount = 0

    const record = (line: string, cmd: string, reply: any, c0: number, args?: string[]) => {
      const shape = shapeRedisReply(cmd, reply, args)
      if (shape.affected != null) affected += shape.affected
      const one = makeResult(shape.rows, c0, {
        maxRows: this.maxRowsLimit,
        columns: shape.columns,
        affectedRows: shape.affected,
        info: shape.info ? bi(shape.info.zh, shape.info.en) : undefined
      })
      resultSets.push({ sql: line, result: one })
      batches.push({ sql: line, ok: true, status: 'ok', rowCount: one.rowCount, affectedRows: shape.affected, durationMs: Date.now() - c0 })
    }

    if (pipelined) {
      const client = await this.clientFor(db, 'query')
      const entry = this.entryOf(client)
      if (entry) this.clients.get(entry.key)!.busy = true
      this.queryInFlight = { key: entry?.key || `query:${db}`, client, id: entry?.id ?? null }
      const c0 = Date.now()
      try {
        const settled = await Promise.allSettled(parsed.map(x => {
          this.noteSql(x.line)
          return client.sendCommand(x.args as any, { returnBuffers: true } as any)
        }))
        settled.forEach((r, idx) => {
          const { line, args } = parsed[idx]
          const cmd = args[0].toUpperCase()
          if (r.status === 'fulfilled') record(line, cmd, r.value, c0, args)
          else {
            const msg = r.reason?.message || String(r.reason)
            batches.push({ sql: line, ok: false, status: gen !== this.cancelGen ? 'cancelled' : 'error', rowCount: 0, durationMs: Date.now() - c0, error: msg })
            if (gen !== this.cancelGen) failedCount++
            else { failedCount++; if (!error) error = bi(`第 ${idx + 1} 条命令执行失败：${msg}`, `Command #${idx + 1} failed: ${msg}`) }
          }
        })
        if (gen !== this.cancelGen) stopped = true
      } finally {
        this.queryInFlight = null
        if (entry && this.clients.get(entry.key)) this.clients.get(entry.key)!.busy = false
      }
    } else {
      for (let idx = 0; idx < parsed.length; idx++) {
        const { line, args } = parsed[idx]
        const cmd = args[0].toUpperCase()
        if (gen !== this.cancelGen) {
          stopped = true
          for (const rest of parsed.slice(idx)) batches.push({ sql: rest.line, ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
          break
        }
        const c0 = Date.now()
        this.noteSql(line)
        try {
          if (cmd === 'SELECT') {
            db = dbIndexOf(args[1])
            await this.clientFor(db, 'query')
            record(line, cmd, 'OK', c0)
            continue
          }
          const client = await this.clientFor(db, 'query')
          const entry = this.entryOf(client)
          if (entry) this.clients.get(entry.key)!.busy = true
          this.queryInFlight = { key: entry?.key || `query:${db}`, client, id: entry?.id ?? null }
          try {
            const reply: any = await client.sendCommand(args as any, { returnBuffers: true } as any)
            record(line, cmd, reply, c0, args)
          } finally {
            this.queryInFlight = null
            if (entry && this.clients.get(entry.key)) this.clients.get(entry.key)!.busy = false
          }
        } catch (e: any) {
          const msg = e?.message || String(e)
          if (gen !== this.cancelGen) {
            // cancel() 已 KILL/断开该连接：标 cancelled 并保留已完成结果
            stopped = true
            batches.push({ sql: line, ok: false, status: 'cancelled', rowCount: 0, durationMs: Date.now() - c0 })
            for (const rest of parsed.slice(idx + 1)) batches.push({ sql: rest.line, ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
            break
          }
          batches.push({ sql: line, ok: false, status: 'error', rowCount: 0, durationMs: Date.now() - c0, error: msg })
          failedCount++
          if (!error) error = bi(`第 ${idx + 1} 条命令执行失败：${msg}`, `Command #${idx + 1} failed: ${msg}`)
          // R-04：continueOnError=true 时继续执行后续命令，不再把剩余命令标成 skipped
          if (continueOnError) continue
          for (const rest of parsed.slice(idx + 1)) batches.push({ sql: rest.line, ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
          break
        }
      }
    }
    if (lines.length === 1 && !error && !stopped && resultSets.length === 1) {
      return { ...resultSets[0].result, durationMs: Date.now() - t0, affectedRows: affected || resultSets[0].result.affectedRows }
    }
    const first = resultSets[0]?.result
    const done = batches.filter(b => b.status === 'ok').length
    return {
      columns: first?.columns || [],
      rows: first?.rows || [],
      rowCount: first?.rowCount || 0,
      affectedRows: affected || undefined,
      durationMs: Date.now() - t0,
      truncated: resultSets.some(r => r.result.truncated),
      partial: stopped || undefined,
      info: stopped
        ? bi(`已停止：已完成 ${done} 条命令`, `Stopped: ${done} command(s) completed`)
        : error
          ? (failedCount > 1 ? `${error}${bi(`；共 ${failedCount} 条失败已跳过`, `; ${failedCount} command(s) failed and skipped`)}` : error)
          : bi(`已执行 ${done} 条命令`, `${done} command(s) executed`),
      statements: lines.length,
      executed: batches.filter(b => b.status !== 'skipped').length,
      batches,
      resultSets,
      ...(error && !stopped ? { error } : {})
    }
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const db = dbIndexOf(opts.database)
    const c = await this.clientFor(db, 'meta')
    const type = await this.typeOf(c, opts.table)
    const { pageSize, offset: start } = safePageWindow(opts.page, opts.pageSize)
    // TTL 与取页并行（所有类型一致，string 详情此前不显 TTL）；取不到不挡详情
    const [page, ttlRaw] = await Promise.all([
      this.pageOfKey(c, db, opts.table, type, start, pageSize),
      c.sendCommand(['TTL', opts.table]).catch(() => null)
    ])
    const { rows, total, note } = page
    const ttl = ttlRaw === null || ttlRaw === undefined ? undefined : Number(ttlRaw)
    const ttlText = redisTtlText(ttl)
    const info = `${type} · ${total}`
      + (ttlText ? ' · ' + bi(ttlText.zh, ttlText.en) : '')
      + (note ? ' · ' + note : '')
    const result = makeResult(rows, t0, { maxRows: Math.max(this.maxRowsLimit, pageSize), info })
    return { ...result, total, ...(ttl !== undefined && Number.isFinite(ttl) ? { ttl } : {}) }
  }

  async insertFresh(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令写入（SET / HSET / LPUSH…）', 'Use Redis commands in the query editor to write keys (SET / HSET / LPUSH…)') }
  }

  async updateFresh(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令修改', 'Use Redis commands in the query editor to modify keys') }
  }

  async removeFresh(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令删除（DEL key）', 'Use the query editor to delete keys (DEL key)') }
  }

  /**
   * 可取消（原空实现）：代次自增让扫描循环/多行命令协作停止；
   * 查询窗口有长命令在途（BLPOP/KEYS/大 HGETALL…）时，经 meta 连接
   * CLIENT KILL ID 精准杀掉那条 query 连接（服务端真正中断），
   * 本地连接随之淘汰，下次查询懒重建；meta/其它 db 连接不受影响。
   * CLIENT KILL 无权限或旧版无 CLIENT ID 时断开 socket 兜底
   * （服务端可能跑完当前命令，但阻塞等待被打断、连接释放）。
   */
  async cancel(): Promise<void> {
    this.cancelGen++
    const inflight = this.queryInFlight
    if (!inflight) return
    this.queryInFlight = null
    this.clients.delete(inflight.key)
    let killed = false
    if (inflight.id != null) {
      try {
        const meta = await this.clientFor(0, 'meta')
        await meta.sendCommand(['CLIENT', 'KILL', 'ID', String(inflight.id)])
        killed = true
      } catch (e) { log.warn('redis', e); /* 无权限时走断开兜底 */ }
    }
    try { await inflight.client.disconnect() } catch (e) { if (!killed) log.warn('redis', e) }
  }

  async dropObjectFresh(database: string, _kind: string, name: string): Promise<void> {
    await (await this.clientFor(dbIndexOf(database), 'meta')).del(name)
  }

  async renameObjectFresh(database: string, _kind: string, oldName: string, newName: string): Promise<void> {
    await (await this.clientFor(dbIndexOf(database), 'meta')).rename(oldName, newName)
  }

  async truncateObjectFresh(database: string, _kind: string, name: string): Promise<void> {
    await (await this.clientFor(dbIndexOf(database), 'meta')).del(name)
  }

  async createObjectFresh(database: string, _kind: string, name: string): Promise<void> {
    await (await this.clientFor(dbIndexOf(database), 'meta')).set(name, '')
  }

  async users(): Promise<DbUser[]> {
    try {
      const r: any = await (await this.clientFor(0, 'meta')).sendCommand(['ACL', 'USERS'])
      return (Array.isArray(r) ? r : []).map((name: string) => ({ name, host: '', superuser: false, note: 'ACL' } as DbUser))
    } catch (e) { log.warn('redis', e); return [] }
  }

  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const info = String(await (await this.clientFor(0, 'meta')).sendCommand(['INFO']))
      for (const line of info.split(/\r?\n/)) {
        if (!line || line.startsWith('#')) continue
        const i = line.indexOf(':')
        if (i < 0) continue
        const k = line.slice(0, i)
        const v = line.slice(i + 1)
        if (['redis_version', 'redis_mode', 'os', 'connected_clients', 'used_memory_human', 'db0', 'uptime_in_days', 'role'].includes(k)) {
          out.push({ key: k, value: v, group: 'INFO' })
        }
      }
    } catch (e) { log.warn('redis', e); /* 权限不足时返回空 */ }
    return out
  }
}
