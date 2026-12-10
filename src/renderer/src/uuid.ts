/**
 * UUID 生成（网格右键「生成 UUID」用）
 *
 * v4：随机 UUID，128 位全随机。
 * v1：RFC 4122 §4.1.2 基于时间的 UUID，前 8 字节编码「自 1582-10-15 起的 100ns 数」，
 *     因此值本身带有生成时刻，可按时间还原插入顺序；同一毫秒内连续生成、或系统时间
 *     往回跳时，靠进程内的 lastTimestamp 保证时间戳严格递增（RFC 4122 §4.2.1.2 允许）。
 *
 * 时间戳用 BigInt 计算：60 位时间戳约 1.2e17，超出 double 的 2^53 精度，
 * 用普通数字做 +1 会静默丢步，导致同一毫秒内的值重复。
 *
 * 注意：v1 的字符串排序**不等于**时间排序——RFC 把时间戳拆成 time_low / time_mid /
 * time_high 三段，time_low 在最前面且每 ~429 秒回绕一次。需要按字符串排序时请在建表
 * 侧做转换（MySQL `UUID_TO_BIN(uuid, 1)`、SQL Server `NEWSEQUENTIALID()`、应用层
 * 把前 8 字节重排成大端时间）。
 */

/** 1582-10-15 → 1970-01-01 的 100ns 数（RFC 4122 的时间基准是格里高利历） */
const GREGORIAN_OFFSET = 0x01b21dd213814000n
/** 60 位时间戳上限 */
const TS_MAX = 0x0fffffffffffffffn

const hex = (n: number, len: number): string => n.toString(16).padStart(len, '0')

/** v4：优先用浏览器内置实现 */
export function uuidV4(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + hex(x, 2)).join('')
}

/** 上一次生成用的时间戳（100ns）与时钟序列，模块级状态保证单调 */
let v1LastTs = 0n
let v1ClockSeq = 0
/** 节点标识：随机 48 位并把多播位置 1，表示不是真实 MAC（不上报硬件地址） */
let v1NodeId = ''

function nodeId(): string {
  if (v1NodeId) return v1NodeId
  const b = new Uint8Array(6)
  crypto.getRandomValues(b)
  b[0] |= 0x01
  v1NodeId = [...b].map((x) => hex(x, 2)).join('')
  return v1NodeId
}

function clockSeq(): number {
  if (v1ClockSeq) return v1ClockSeq
  v1ClockSeq = (crypto.getRandomValues(new Uint16Array(1))[0] & 0x3fff) || 1
  return v1ClockSeq
}

/** 当前时间对应的 RFC 4122 时间戳（100ns 数），保证严格大于上次返回值 */
function nextTimestamp(): bigint {
  const now = BigInt(Date.now()) * 10000n + GREGORIAN_OFFSET
  let ts = now
  if (ts <= v1LastTs) {
    ts = v1LastTs + 1n
    // 时间戳用尽（约公元 5236 年）时换一个时钟序列，避免版本位溢出
    if (ts > TS_MAX) {
      v1ClockSeq = ((v1ClockSeq || 1) + 1) & 0x3fff
      ts = now
    }
  }
  v1LastTs = ts
  return ts
}

/** v1：时间戳 + 时钟序列 + 节点标识 */
export function uuidV1(): string {
  const ts = nextTimestamp()
  const timeLow = Number(ts & 0xffffffffn)
  const timeMid = Number((ts >> 32n) & 0xffffn)
  const timeHi = Number((ts >> 48n) & 0x0fffn) | 0x1000 // version = 1
  const seq = clockSeq()
  const seqHi = (seq >> 8) | 0x80 // variant = 10xx
  return [
    hex(timeLow, 8),
    hex(timeMid, 4),
    hex(timeHi, 4),
    hex(seqHi, 2) + hex(seq & 0xff, 2),
    nodeId()
  ].join('-')
}

/** 从 v1 UUID 反解出 100ns 时间戳（供测试与按时间排序使用） */
export function v1Timestamp(uuid: string): bigint {
  const s = uuid.replace(/-/g, '')
  const timeLow = BigInt('0x' + s.slice(0, 8))
  const timeMid = BigInt('0x' + s.slice(8, 12))
  const timeHi = BigInt('0x' + s.slice(12, 16)) & 0x0fffn
  return (timeHi << 48n) | (timeMid << 32n) | timeLow
}

/** 100ns 时间戳 → 毫秒时间戳（去掉格里高利偏移） */
export function v1UnixMs(uuid: string): number {
  return Number((v1Timestamp(uuid) - GREGORIAN_OFFSET) / 10000n)
}
