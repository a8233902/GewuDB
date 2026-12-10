import { log } from '../services/log'
import { createClient } from 'redis'
import type { RedisClientType } from 'redis'
import { BaseAdapter, makeResult } from './base'
import { bi } from '../../shared/i18n'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey, DbUser, ServerStatusItem
} from '../../shared/types'

/** 单次 SCAN 拉取的键数量上限（避免大库卡死；与 Navicat 的首屏策略一致） */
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

/** 键类型 → 网格列（与 Navicat 的 Redis 键查看器一致：字段/值 两列或单列） */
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

  async connect(): Promise<void> {
    const opts: any = {
      socket: {
        host: this.cfg.host && !this.cfg.host.includes('://') ? this.cfg.host : '127.0.0.1',
        port: Number(this.cfg.port) || 6379,
        connectTimeout: 15000,
        // 断线后不再无限重连：Navicat 的「测试连接」语义是失败即返回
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

  /** 键内容 → 网格行（分类型展开，与 Navicat 的键查看器一致） */
  private async rowsOfKey(key: string, type: string): Promise<Record<string, any>[]> {
    const c = this.c()
    switch (type) {
      case 'hash': {
        const obj: any = await c.hGetAll(key)
        return Object.entries(obj || {}).map(([field, value]) => ({ field, value }))
      }
      case 'list': {
        const arr: any[] = await c.lRange(key, 0, -1)
        return (arr || []).map((value, index) => ({ index, value }))
      }
      case 'set': {
        const arr: any[] = await c.sMembers(key)
        return (arr || []).map(member => ({ member }))
      }
      case 'zset': {
        const arr: any[] = await c.zRangeWithScores(key, 0, -1)
        return (arr || []).map((it: any) => ({ member: it.value, score: it.score }))
      }
      case 'stream': {
        const arr: any[] = await c.xRange(key, '-', '+')
        return (arr || []).map((it: any) => ({
          id: it.id,
          fields: Object.entries(it.message || {}).map(([k, v]) => `${k}=${v}`).join('  ')
        }))
      }
      default: {
        const v = await c.get(key).catch(() => null)
        return v === null ? [] : [{ value: v }]
      }
    }
  }

  async query(text: string, database?: string): Promise<QueryResult> {
    const t0 = Date.now()
    await this.use(database)
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    if (!lines.length) return makeResult([], t0)
    let last: any = null
    let lastCmd = ''
    let affected = 0
    for (const line of lines) {
      const args = splitCommand(line)
      if (!args.length) continue
      const cmd = args[0].toUpperCase()
      this.lastSql.push(line)
      const reply: any = await this.c().sendCommand(args as any)
      last = reply
      lastCmd = cmd
      if (['SET', 'DEL', 'HSET', 'LPUSH', 'RPUSH', 'SADD', 'ZADD', 'EXPIRE', 'INCR', 'DECR'].includes(cmd)) {
        affected += Number(reply) || 0
      }
    }
    // SCAN 的原生回复是 [cursor, keys[]] 的嵌套数组，必须取出内层 keys 再 map：
    // 第 1 行变成 {index:0, value:'0'}（游标被当成数据），第 2 行是 keys 数组经
    // sanitizeReply 变成 {0:'k1',1:'k2'} —— 两行列结构不同，DataGrid 补出 NULL 占位列。
    // 这里按命令语义展开 keys，统一输出 {index, value} 行。
    if (lastCmd === 'SCAN' && Array.isArray(last) && last.length === 2 && Array.isArray(last[1])) {
      const keys = last[1] as any[]
      const rows = keys.map((k, i) => ({ index: i, value: sanitizeReply(k) }))
      return makeResult(rows, t0, { maxRows: this.maxRowsLimit, info: bi(`游标 ${last[0]} · 共 ${keys.length} 个键`, `cursor ${last[0]} · ${keys.length} key(s)`) })
    }
    // 结果整形：数组 → 行；对象 → 单行；标量 → 单行单列
    if (Array.isArray(last)) {
      const rows = last.map((v, i) => (v && typeof v === 'object' ? sanitizeReply(v) : { index: i, value: sanitizeReply(v) }))
      return makeResult(rows, t0, { maxRows: this.maxRowsLimit, info: bi(`共 ${last.length} 项`, `${last.length} item(s)`) })
    }
    if (last && typeof last === 'object') return makeResult([sanitizeReply(last)], t0, { maxRows: this.maxRowsLimit })
    // GET 不存在的键返回 nil：保留空列头，让前端渲染成带列的空网格。
    // 用户会误以为查询没执行。改为带 value 表头的空网格（0 行），语义清晰。
    if (last === null || last === undefined) {
      if (lastCmd === 'GET' || lastCmd === 'HGET' || lastCmd === 'LINDEX') {
        return makeResult([], t0, { columns: ['value'], info: bi('键不存在或已过期', 'Key does not exist or has expired') })
      }
      return makeResult([], t0, { affectedRows: affected || undefined })
    }
    return makeResult([{ result: String(last) }], t0, { maxRows: this.maxRowsLimit, affectedRows: affected || undefined })
  }

  async page(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    await this.use(opts.database)
    const type = await this.typeOf(opts.table)
    const all = await this.rowsOfKey(opts.table, type)
    const pageSize = opts.pageSize || 100
    const page = Math.max(1, opts.page || 1)
    const start = (page - 1) * pageSize
    const slice = all.slice(start, start + pageSize)
    const result = makeResult(slice, t0, { maxRows: this.maxRowsLimit, info: `${type} · ${all.length}` })
    return { ...result, total: all.length }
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

/** 命令返回的对象里可能是嵌套数组，统一转成可读字符串 */
function sanitizeReply(v: any): any {
  if (v === null || v === undefined) return null
  if (Array.isArray(v)) return v.map(sanitizeReply)
  if (typeof v === 'object') {
    const out: Record<string, any> = {}
    for (const [k, val] of Object.entries(v)) out[k] = sanitizeReply(val)
    return out
  }
  return typeof v === 'bigint' ? v.toString() : v
}

/** 引用占位，避免 RowKey 未使用告警 */
export type RedisRowKey = RowKey
