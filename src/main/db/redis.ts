import { log } from '../services/log'
import { createClient } from 'redis'
import type { RedisClientType } from 'redis'
import { BaseAdapter, makeResult } from './base'
import { bi } from '../../shared/i18n'
import { shapeRedisReply } from '../../shared/redisReply'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey, DbUser, ServerStatusItem
} from '../../shared/types'

/** 单次 SCAN 拉取的键数量上限（避免大库卡死） */
const KEY_SCAN_LIMIT = 500
/** 每个键取 TYPE 时的并发批大小 */
const TYPE_BATCH = 100

/** 把 "0" / "db3" 这类输入解析成库编号，非法值回落到 0 */
function dbIndexOf(name?: string): number {
  const m = /(\d+)/.exec(String(name || ''))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n >= 0 ? n : 0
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
  async distinctValues(): Promise<string[]> { return [] }

  private client: RedisClientType | null = null
  private curDb = 0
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
    this.client = createClient(opts) as RedisClientType
    // 未捕获的 error 事件会让 Node 直接退出，这里必须兜住
    this.client.on('error', () => { /* 由各命令的 Promise 反馈 */ })
    await this.client.connect()
    this.curDb = dbIndexOf(this.cfg.database)
    if (this.curDb > 0) await this.client.select(this.curDb)
    await this.client.ping()
  }

  async close(): Promise<void> {
    try { await this.client?.quit() } catch (e) { log.warn('redis', e); try { await this.client?.disconnect() } catch (e) { log.warn('redis', e); /* ignore */ } }
    this.client = null
  }

  async ping(): Promise<boolean> {
    if (!this.client) return false
    // 探测失败只说明连接已断，是正常状态，不写日志（否则断网时会刷屏）
    try { await this.client.ping(); return true } catch { return false }
  }

  private c(): RedisClientType {
    if (!this.client) throw new Error(bi('连接未建立', 'Not connected'))
    return this.client
  }

  /** 切到指定库（侧栏的 db0…dbN 或纯数字） */
  private async use(database?: string): Promise<void> {
    const idx = dbIndexOf(database)
    if (idx !== this.curDb) {
      await this.c().select(idx)
      this.curDb = idx
    }
  }

  private async typeOf(key: string): Promise<string> {
    const t = await this.c().sendCommand(['TYPE', key])
    return String(t ?? 'none')
  }

  async listDatabases(): Promise<string[]> {
    try {
      const r: any = await this.c().sendCommand(['CONFIG', 'GET', 'databases'])
      // 返回 ['databases', '16']
      const n = Array.isArray(r) ? Number(r[1]) : 0
      const count = Number.isFinite(n) && n > 0 ? Math.min(n, 256) : 16
      return Array.from({ length: count }, (_, i) => `db${i}`)
    } catch (e) { log.warn('redis', e);
      // 云托管实例通常禁用 CONFIG，退回默认 16 个库
      return Array.from({ length: 16 }, (_, i) => `db${i}`)
    }
  }

  async listObjects(database: string): Promise<DbObject[]> {
    await this.use(database)
    const keys: string[] = []
    let cursor = '0'
    do {
      const r: any = await this.c().scan(Number(cursor), { MATCH: '*', COUNT: 200 })
      cursor = String(r?.cursor ?? '0')
      for (const k of (r?.keys || []) as string[]) {
        if (keys.length >= KEY_SCAN_LIMIT) break
        keys.push(String(k))
      }
    } while (cursor !== '0' && keys.length < KEY_SCAN_LIMIT)

    const out: DbObject[] = []
    for (let i = 0; i < keys.length; i += TYPE_BATCH) {
      const slice = keys.slice(i, i + TYPE_BATCH)
      const types = await Promise.all(slice.map(k => this.typeOf(k).catch(() => 'unknown')))
      slice.forEach((k, j) => out.push({ kind: 'key', name: k, container: database, meta: { type: types[j] } }))
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  async tableMeta(database: string, key: string): Promise<TableMeta> {
    await this.use(database)
    const type = await this.typeOf(key)
    let rowCount: number | undefined
    try {
      const cmd = type === 'hash' ? 'HLEN' : type === 'list' ? 'LLEN' : type === 'set' ? 'SCARD'
        : type === 'zset' ? 'ZCARD' : type === 'stream' ? 'XLEN' : type === 'string' ? 'STRLEN' : null
      if (cmd) rowCount = Number(await this.c().sendCommand([cmd, key]))
    } catch (e) { log.warn('redis', e); /* 忽略统计失败 */ }
    return {
      name: key,
      kind: 'collection',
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
  private async pageOfKey(key: string, type: string, start: number, pageSize: number): Promise<{ rows: Record<string, any>[]; total: number; note?: string }> {
    const c = this.c()
    const lenCmd = type === 'hash' ? 'HLEN' : type === 'list' ? 'LLEN' : type === 'set' ? 'SCARD'
      : type === 'zset' ? 'ZCARD' : type === 'stream' ? 'XLEN' : null
    const total = lenCmd ? Number(await c.sendCommand([lenCmd, key])) || 0 : 0
    switch (type) {
      case 'hash':
      case 'set': {
        const cacheKey = `${this.curDb}:${key}:${type}`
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
        while (rows.length < pageSize && (cursor !== 0 || !resume && skipped === 0 && rows.length === 0)) {
          const r: any = type === 'hash'
            ? await c.hScan(key, cursor, { COUNT: Math.min(1000, Math.max(pageSize, 100)) })
            : await c.sScan(key, cursor, { COUNT: Math.min(1000, Math.max(pageSize, 100)) })
          cursor = Number(r?.cursor ?? 0)
          for (const item of (type === 'hash' ? r?.tuples : r?.members) || []) take(item)
          if (cursor === 0) break
        }
        this.scanCache.set(cacheKey, { page, pageSize, cursor, leftover: pending })
        return { rows, total }
      }
      case 'list': {
        const arr: any[] = await c.lRange(key, start, start + pageSize - 1)
        return { rows: (arr || []).map((value, i) => ({ index: start + i, value })), total }
      }
      case 'zset': {
        const arr: any[] = await c.zRangeWithScores(key, start, start + pageSize - 1)
        return { rows: (arr || []).map((it: any) => ({ member: it.value, score: it.score })), total }
      }
      case 'stream': {
        const cacheKey = `${this.curDb}:${key}:stream`
        const page = Math.floor(start / pageSize) + 1
        const cached = this.scanCache.get(cacheKey)
        const resume = cached && cached.page === page - 1 && cached.pageSize === pageSize && cached.lastId ? cached : null
        // 顺序翻页：从上一页末尾 id 之后（XRANGE '(' 排他）续取单页；
        // 跳页/首屏：COUNT 截到本页末尾再切片，传输量随页码而非键总量增长
        const arr: any[] = resume
          ? await c.xRange(key, '(' + resume.lastId, '+', { COUNT: pageSize })
          : await c.xRange(key, '-', '+', { COUNT: start + pageSize })
        const slice = resume ? (arr || []) : (arr || []).slice(start, start + pageSize)
        const rows = slice.map((it: any) => ({
          id: it.id,
          fields: Object.entries(it.message || {}).map(([k, v]) => `${k}=${v}`).join('  ')
        }))
        this.scanCache.set(cacheKey, { page, pageSize, cursor: 0, leftover: [], lastId: slice.length ? String(slice[slice.length - 1].id) : resume?.lastId })
        return { rows, total }
      }
      default: {
        // string（及其它标量）：只取前 1MB 预览，超长截断并在 info 里注明
        const CAP = 1024 * 1024
        const len = Number(await c.sendCommand(['STRLEN', key]).catch(() => 0)) || 0
        if (!len) {
          const v = await c.get(key).catch(() => null)
          return { rows: v === null ? [] : [{ value: v }], total: v === null ? 0 : 1 }
        }
        const v = await c.getRange(key, 0, CAP - 1).catch(() => null)
        if (v === null) return { rows: [], total: 0 }
        return {
          rows: [{ value: v }], total: 1,
          note: len > CAP ? bi(`值共 ${len} 字节，仅预览前 ${CAP} 字节`, `value is ${len} bytes, previewing first ${CAP}`) : undefined
        }
      }
    }
  }

  async query(text: string, database?: string): Promise<QueryResult> {
    const t0 = Date.now()
    await this.use(database)
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    if (!lines.length) return makeResult([], t0)
    // 多命令：每条命令一个结果集 + 一行信息清单，中间结果（GET/HGETALL…）
    // 不再被最后一条覆盖（组D 15a）。单命令保持原有单结果集形态。
    const resultSets: NonNullable<QueryResult['resultSets']> = []
    const batches: NonNullable<QueryResult['batches']> = []
    let affected = 0
    let error: string | undefined
    for (const line of lines) {
      const args = splitCommand(line)
      if (!args.length) continue
      const cmd = args[0].toUpperCase()
      const c0 = Date.now()
      this.lastSql.push(line)
      try {
        const reply: any = await this.c().sendCommand(args as any)
        const shape = shapeRedisReply(cmd, reply)
        if (shape.affected != null) affected += shape.affected
        const one = makeResult(shape.rows, c0, {
          maxRows: this.maxRowsLimit,
          columns: shape.columns,
          affectedRows: shape.affected,
          info: shape.info ? bi(shape.info.zh, shape.info.en) : undefined
        })
        resultSets.push({ sql: line, result: one })
        batches.push({ sql: line, ok: true, status: 'ok', rowCount: one.rowCount, affectedRows: shape.affected, durationMs: Date.now() - c0 })
      } catch (e: any) {
        // 中间命令失败：保留已完成命令的结果，剩余命令标未执行，不再整段抛错丢结果
        const msg = e?.message || String(e)
        batches.push({ sql: line, ok: false, status: 'error', rowCount: 0, durationMs: Date.now() - c0, error: msg })
        error = bi(`第 ${batches.length} 条命令执行失败：${msg}`, `Command #${batches.length} failed: ${msg}`)
        for (const rest of lines.slice(batches.length)) {
          if (splitCommand(rest).length) batches.push({ sql: rest, ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
        }
        break
      }
    }
    if (lines.length === 1 && !error && resultSets.length === 1) {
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
      info: error || bi(`已执行 ${done} 条命令`, `${done} command(s) executed`),
      statements: lines.length,
      executed: batches.filter(b => b.status !== 'skipped').length,
      batches,
      resultSets,
      ...(error ? { error } : {})
    }
  }

  async page(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    await this.use(opts.database)
    const type = await this.typeOf(opts.table)
    const pageSize = Math.max(1, opts.pageSize || 100)
    const page = Math.max(1, opts.page || 1)
    const start = (page - 1) * pageSize
    const { rows, total, note } = await this.pageOfKey(opts.table, type, start, pageSize)
    const result = makeResult(rows, t0, { maxRows: this.maxRowsLimit, info: `${type} · ${total}${note ? ' · ' + note : ''}` })
    return { ...result, total }
  }

  async insert(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令写入（SET / HSET / LPUSH…）', 'Use Redis commands in the query editor to write keys (SET / HSET / LPUSH…)') }
  }

  async update(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令修改', 'Use Redis commands in the query editor to modify keys') }
  }

  async remove(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: bi('Redis 键请在查询窗口用命令删除（DEL key）', 'Use the query editor to delete keys (DEL key)') }
  }

  async cancel(): Promise<void> { /* 单连接命令无法安全中断 */ }

  async dropObject(database: string, _kind: string, name: string): Promise<void> {
    await this.use(database)
    await this.c().del(name)
  }

  async renameObject(database: string, _kind: string, oldName: string, newName: string): Promise<void> {
    await this.use(database)
    await this.c().rename(oldName, newName)
  }

  async truncateObject(database: string, _kind: string, name: string): Promise<void> {
    await this.use(database)
    await this.c().del(name)
  }

  async createObject(database: string, _kind: string, name: string): Promise<void> {
    await this.use(database)
    await this.c().set(name, '')
  }

  async users(): Promise<DbUser[]> {
    try {
      const r: any = await this.c().sendCommand(['ACL', 'USERS'])
      return (Array.isArray(r) ? r : []).map((name: string) => ({ name, host: '', superuser: false, note: 'ACL' } as DbUser))
    } catch (e) { log.warn('redis', e); return [] }
  }

  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const info = String(await this.c().sendCommand(['INFO']))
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

/** 引用占位，避免 RowKey 未使用告警 */
export type RedisRowKey = RowKey
