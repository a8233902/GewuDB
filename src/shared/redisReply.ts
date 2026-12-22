/**
 * Redis 命令回复 → 网格行整形（组D 15a）。
 * 每条命令独立整形，适配器据此为每条命令生成一个结果集，
 * 多命令时中间结果（GET / HGETALL …）不再被最后一条覆盖。
 *
 * U-04：查询窗口走 sendCommand(returnBuffers:true)，bulk string 回复是
 * Buffer（Uint8Array 子类，typeof 为 object）。整形前必须先 sanitize
 * 把字节解成文本，否则 GET 的 Buffer 被当对象按字节下标展开成
 * field/value 逐行、HGETALL/LRANGE 等数组里的 Buffer 元素被当对象行
 * 变成无列字符串行（网格显示 0 条）。
 */

export interface RedisReplyShape {
  rows: Record<string, any>[]
  /** 空结果时也要保留的表头（如 GET 不存在的键） */
  columns?: string[]
  /** 双语 info 原文（bi 编码由调用方处理时传入已编码串；这里只给 zh/en 对） */
  info?: { zh: string; en: string }
  /** 写命令的受影响数（DEL/HSET/… 的整数回复） */
  affected?: number
}

const WRITE_CMDS = new Set([
  'SET', 'DEL', 'HSET', 'HDEL', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'SADD', 'SREM',
  'ZADD', 'ZREM', 'EXPIRE', 'PEXPIRE', 'INCR', 'DECR', 'INCRBY', 'DECRBY',
  'SETEX', 'PSETEX', 'SETNX', 'RENAME', 'FLUSHDB', 'FLUSHALL', 'APPEND', 'SETRANGE'
])

/** 命令返回的对象里可能是嵌套数组，统一转成可读值 */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** Buffer/Uint8Array：合法 UTF-8 文本原样返回；非 UTF-8 或含 NUL 时以 __binary 保真。 */
export function redisBytesValue(v: Uint8Array): any {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(v)
    if (!text.includes('\0')) return text
  } catch { /* 非 UTF-8 走二进制 */ }
  return { __binary: true, encoding: 'base64', size: v.length, data: bytesToBase64(v) }
}

export function sanitizeRedisReply(v: any): any {
  if (v === null || v === undefined) return null
  if (v instanceof Uint8Array) return redisBytesValue(v)
  if (v instanceof ArrayBuffer) return redisBytesValue(new Uint8Array(v))
  if (Array.isArray(v)) return v.map(sanitizeRedisReply)
  // RESP3 下 HGETALL 是 Map、SMEMBERS 是 Set：先归一成对象/数组再整形
  if (v instanceof Map) {
    const out: Record<string, any> = {}
    for (const [k, val] of v) {
      const key = sanitizeRedisReply(k)
      out[typeof key === 'string' ? key : String(key)] = sanitizeRedisReply(val)
    }
    return out
  }
  if (v instanceof Set) return [...v].map(sanitizeRedisReply)
  if (typeof v === 'object') {
    const out: Record<string, any> = {}
    for (const [k, val] of Object.entries(v)) out[k] = sanitizeRedisReply(val)
    return out
  }
  return typeof v === 'bigint' ? v.toString() : v
}

/**
 * Redis TTL 原值 → 详情文案（与既有 info 风格一致：`共 N 项`/`键不存在或已过期`）。
 * >=0 剩余秒数；-1 无过期；-2 键不存在；其它/非数返回 null（不显示）。
 */
export function redisTtlText(ttl: unknown): { zh: string; en: string } | null {
  const n = typeof ttl === 'number' ? ttl : Number(ttl)
  if (!Number.isFinite(n)) return null
  if (n >= 0) return { zh: `TTL ${Math.floor(n)} 秒`, en: `TTL ${Math.floor(n)}s` }
  if (n === -1) return { zh: 'TTL 永不过期', en: 'TTL no expiry' }
  if (n === -2) return { zh: '键不存在或已过期', en: 'Key does not exist or has expired' }
  return null
}

const isBinaryValue = (v: any): boolean => !!v && typeof v === 'object' && !Array.isArray(v) && v.__binary === true
const isPlainRow = (v: any): boolean => !!v && typeof v === 'object' && !Array.isArray(v) && !isBinaryValue(v)
/** 扁平配对数组的元素：标量或二进制值（field/value、member/score 都是这类） */
const isPairItem = (v: any): boolean => v === null || typeof v !== 'object' || isBinaryValue(v)

/** 把一条命令的回复整形成网格行；cmd 为大写命令名，args 为命令参数（判 WITHSCORES 用） */
export function shapeRedisReply(cmd: string, reply: any, args?: string[]): RedisReplyShape {
  const affected = WRITE_CMDS.has(cmd) && typeof reply === 'number' ? reply : undefined
  // 先整份 sanitize：Buffer/Uint8Array→文本（或 __binary）、Map→对象、Set→数组，
  // 之后所有分支面对的都是普通 JS 值，不再把字节当对象展开（U-04 根因）。
  const r = sanitizeRedisReply(reply)
  // SCAN 的原生回复是 [cursor, keys[]]：展开 keys，游标进 info，不当数据行
  if ((cmd === 'SCAN' || cmd === 'HSCAN' || cmd === 'SSCAN' || cmd === 'ZSCAN')
    && Array.isArray(r) && r.length === 2 && Array.isArray(r[1])) {
    const items = r[1] as any[]
    const rows = items.map((k, i) => ({ index: i, value: k }))
    return {
      rows,
      columns: ['index', 'value'],
      info: { zh: `游标 ${r[0]} · 共 ${items.length} 项`, en: `cursor ${r[0]} · ${items.length} item(s)` }
    }
  }
  // HGETALL 等对象回复：field/value 两列，比「一整行宽表」可读
  if (isPlainRow(r)) {
    const entries = Object.entries(r)
    if (cmd === 'HGETALL' || entries.length > 4) {
      return {
        rows: entries.map(([field, value]) => ({ field, value })),
        columns: ['field', 'value'],
        info: { zh: `共 ${entries.length} 个字段`, en: `${entries.length} field(s)` }
      }
    }
    return { rows: [r], columns: entries.map(([k]) => k) }
  }
  if (Array.isArray(r)) {
    // ZRANGE/ZREVRANGE WITHSCORES：RESP2 扁平 member,score,… 配对；RESP3 是 [member,score] 对数组
    const withScores = (cmd === 'ZRANGE' || cmd === 'ZREVRANGE')
      && (args || []).some(a => String(a).toUpperCase() === 'WITHSCORES')
    if (withScores && r.length % 2 === 0 && r.every(isPairItem)) {
      const rows: Record<string, any>[] = []
      for (let i = 0; i < r.length; i += 2) {
        const score = Number(r[i + 1])
        rows.push({ member: r[i], score: Number.isFinite(score) ? score : r[i + 1] })
      }
      return { rows, columns: ['member', 'score'], info: { zh: `共 ${rows.length} 项`, en: `${rows.length} item(s)` }, affected }
    }
    if (withScores && r.every(v => Array.isArray(v) && v.length === 2)) {
      const rows = r.map(([member, rawScore]: any[]) => {
        const score = Number(rawScore)
        return { member, score: Number.isFinite(score) ? score : rawScore }
      })
      return { rows, columns: ['member', 'score'], info: { zh: `共 ${rows.length} 项`, en: `${rows.length} item(s)` }, affected }
    }
    // 扁平的 field,value,field,value…（RESP2 的 HGETALL / CONFIG GET）配对成两列
    if ((cmd === 'HGETALL' || cmd === 'CONFIG') && r.length % 2 === 0 && r.every(isPairItem)) {
      const rows: Record<string, any>[] = []
      for (let i = 0; i < r.length; i += 2) rows.push({ field: r[i], value: r[i + 1] })
      return { rows, columns: ['field', 'value'], info: { zh: `共 ${rows.length} 个字段`, en: `${rows.length} field(s)` } }
    }
    const rows = r.map((v, i) => (isPlainRow(v) ? v : { index: i, value: v }))
    return {
      rows,
      columns: !rows.length || rows.every(row => 'index' in row && 'value' in row) ? ['index', 'value'] : undefined,
      info: { zh: `共 ${r.length} 项`, en: `${r.length} item(s)` },
      affected
    }
  }
  if (r === null || r === undefined) {
    // GET 不存在的键返回 nil：带 value 表头的空网格，语义清晰（不是没执行）
    if (cmd === 'GET' || cmd === 'HGET' || cmd === 'LINDEX' || cmd === 'GETDEL' || cmd === 'GETEX') {
      return { rows: [], columns: ['value'], info: { zh: '键不存在或已过期', en: 'Key does not exist or has expired' } }
    }
    return { rows: [], columns: ['result'], affected }
  }
  // 标量（OK / 整数 / 字符串 / 二进制值）：单行 result 列，列头不再是通用提示文案
  return { rows: [{ result: r }], columns: ['result'], affected }
}
