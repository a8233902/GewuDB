/**
 * Redis 命令回复 → 网格行整形（组D 15a）。
 * 每条命令独立整形，适配器据此为每条命令生成一个结果集，
 * 多命令时中间结果（GET / HGETALL …）不再被最后一条覆盖。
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
  if (Array.isArray(v)) return v.map(sanitizeRedisReply)
  if (typeof v === 'object') {
    const out: Record<string, any> = {}
    for (const [k, val] of Object.entries(v)) out[k] = sanitizeRedisReply(val)
    return out
  }
  return typeof v === 'bigint' ? v.toString() : v
}

/** 把一条命令的回复整形成网格行；cmd 为大写命令名 */
export function shapeRedisReply(cmd: string, reply: any): RedisReplyShape {
  const affected = WRITE_CMDS.has(cmd) && typeof reply === 'number' ? reply : undefined
  // SCAN 的原生回复是 [cursor, keys[]]：展开 keys，游标进 info，不当数据行
  if ((cmd === 'SCAN' || cmd === 'HSCAN' || cmd === 'SSCAN' || cmd === 'ZSCAN')
    && Array.isArray(reply) && reply.length === 2 && Array.isArray(reply[1])) {
    const items = reply[1] as any[]
    const rows = items.map((k, i) => ({ index: i, value: sanitizeRedisReply(k) }))
    return {
      rows,
      columns: ['index', 'value'],
      info: { zh: `游标 ${sanitizeRedisReply(reply[0])} · 共 ${items.length} 项`, en: `cursor ${sanitizeRedisReply(reply[0])} · ${items.length} item(s)` }
    }
  }
  // HGETALL 等对象回复：field/value 两列，比「一整行宽表」可读
  if (reply && typeof reply === 'object' && !Array.isArray(reply)) {
    const entries = Object.entries(reply)
    if (cmd === 'HGETALL' || entries.length > 4) {
      return {
        rows: entries.map(([field, value]) => ({ field, value: sanitizeRedisReply(value) })),
        columns: ['field', 'value'],
        info: { zh: `共 ${entries.length} 个字段`, en: `${entries.length} field(s)` }
      }
    }
    return { rows: [sanitizeRedisReply(reply)] }
  }
  if (Array.isArray(reply)) {
    // 扁平的 field,value,field,value…（RESP2 的 HGETALL / CONFIG GET）配对成两列
    if ((cmd === 'HGETALL' || cmd === 'CONFIG') && reply.length % 2 === 0
      && reply.every(v => v === null || typeof v !== 'object')) {
      const rows: Record<string, any>[] = []
      for (let i = 0; i < reply.length; i += 2) {
        rows.push({ field: sanitizeRedisReply(reply[i]), value: sanitizeRedisReply(reply[i + 1]) })
      }
      return { rows, columns: ['field', 'value'], info: { zh: `共 ${rows.length} 个字段`, en: `${rows.length} field(s)` } }
    }
    const rows = reply.map((v, i) => (v && typeof v === 'object' && !Array.isArray(v)
      ? sanitizeRedisReply(v)
      : { index: i, value: sanitizeRedisReply(v) }))
    return { rows, info: { zh: `共 ${reply.length} 项`, en: `${reply.length} item(s)` }, affected }
  }
  if (reply === null || reply === undefined) {
    // GET 不存在的键返回 nil：带 value 表头的空网格，语义清晰（不是没执行）
    if (cmd === 'GET' || cmd === 'HGET' || cmd === 'LINDEX' || cmd === 'GETDEL' || cmd === 'GETEX') {
      return { rows: [], columns: ['value'], info: { zh: '键不存在或已过期', en: 'Key does not exist or has expired' } }
    }
    return { rows: [], columns: ['result'], affected }
  }
  // 标量（OK / 整数 / 字符串）：单行 result 列，列头不再是通用提示文案
  return { rows: [{ result: typeof reply === 'bigint' ? reply.toString() : sanitizeRedisReply(reply) }], columns: ['result'], affected }
}
