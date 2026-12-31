import type { ColumnMeta } from '../../shared/types'
import { bi } from '../../shared/i18n'

/**
 * MySQL 写入前客户端校验（F-01）。
 *
 * MySQL 5.7 默认 sql_mode 非严格（IGNORE_SPACE,NO_ENGINE_SUBSTITUTION）时：
 *   - 超长 VARCHAR/TEXT 被静默截断
 *   - TINYINT 越界被钳到 127
 *   - '2026-02-30' 变成 '0000-00-00'
 *   - DECIMAL 写入 'abc' 变成 0.0000000000
 *   - ENUM 越界变成空串
 * 驱动全部返回 affectedRows=1，界面报「已插入 1 行」。这里按 COLUMN_TYPE 在写入前拦截，
 * 宁可返回明确错误，也不让数据库静默改数据。
 */

interface ParsedType {
  base: string
  args: string
  unsigned: boolean
  length?: number
  precision?: number
  scale?: number
  values?: string[]
}

function parseEnumValues(args: string): string[] {
  const vals: string[] = []
  let i = 0
  while (i < args.length) {
    if (args[i] !== "'") { i++; continue }
    i++
    let s = ''
    while (i < args.length) {
      const ch = args[i]
      if (ch === "'") {
        if (args[i + 1] === "'") { s += "'"; i += 2; continue }
        i++
        break
      }
      if (ch === '\\' && i + 1 < args.length) { s += args[i + 1]; i += 2; continue }
      s += ch; i++
    }
    vals.push(s)
  }
  return vals
}

function parseColumnType(type: string): ParsedType {
  const raw = String(type || '').trim()
  const open = raw.indexOf('(')
  const close = raw.lastIndexOf(')')
  const head = open >= 0 ? raw.slice(0, open) : raw
  const base = (head.trim().split(/\s+/)[0] || '').toLowerCase()
  const args = open >= 0 && close > open ? raw.slice(open + 1, close) : ''
  const unsigned = /\bunsigned\b/i.test(raw)
  const out: ParsedType = { base, args, unsigned }
  if (base === 'enum' || base === 'set') {
    out.values = parseEnumValues(args)
  } else if (args) {
    const nums = args.split(',').map(s => Number(s.trim()))
    if (base === 'decimal' || base === 'numeric' || base === 'dec' || base === 'fixed') {
      out.precision = nums[0]
      out.scale = Number.isFinite(nums[1]) ? nums[1] : 0
    } else if (Number.isFinite(nums[0])) {
      out.length = nums[0]
    }
  }
  return out
}

const INT_RANGES: Record<string, [bigint, bigint]> = {
  tinyint: [-128n, 127n],
  smallint: [-32768n, 32767n],
  mediumint: [-8388608n, 8388607n],
  int: [-2147483648n, 2147483647n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-9223372036854775808n, 9223372036854775807n]
}
const UINT_RANGES: Record<string, [bigint, bigint]> = {
  tinyint: [0n, 255n],
  smallint: [0n, 65535n],
  mediumint: [0n, 16777215n],
  int: [0n, 4294967295n],
  integer: [0n, 4294967295n],
  bigint: [0n, 18446744073709551615n]
}
const TEXT_MAX_BYTES: Record<string, number> = {
  tinytext: 255,
  text: 65535,
  mediumtext: 16777215,
  longtext: 4294967295
}

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
}
function daysInMonth(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] || 0
}
function validDateParts(y: number, mo: number, d: number): boolean {
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo)
}
function zeroDate(s: string): boolean {
  return /^0000-00-00(?:[ T]00:00:00(?:\.0+)?)?$/.test(s)
}

function validateDateValue(s: string): boolean {
  const t = s.trim()
  if (zeroDate(t)) return true
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t)
  if (!m) return false
  return validDateParts(Number(m[1]), Number(m[2]), Number(m[3]))
}
function validateDateTimeValue(s: string): boolean {
  const t = s.trim()
  if (zeroDate(t)) return true
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(t)
  if (!m) return false
  if (!validDateParts(Number(m[1]), Number(m[2]), Number(m[3]))) return false
  const hh = Number(m[4]), mi = Number(m[5]), ss = Number(m[6] || 0)
  return hh <= 23 && mi <= 59 && ss <= 59
}
function validateTimeValue(s: string): boolean {
  const m = /^(-?\d{1,3}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(s.trim())
  if (!m) return false
  const hh = Math.abs(Number(m[1]))
  return hh <= 838 && Number(m[2]) <= 59 && Number(m[3] || 0) <= 59
}

function validateValue(name: string, value: any, type: string): string | null {
  const p = parseColumnType(type)
  const base = p.base
  const fail = (zh: string, en: string) => bi(`列 ${name}：${zh}`, `Column ${name}: ${en}`)
  const asText = (): string => (typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value))

  // 二进制结构 / Buffer 交给驱动原样写入
  if (Buffer.isBuffer(value) || (value && typeof value === 'object' && value.__binary)) return null

  // 字符 / 文本：按字符数或字节上限
  if (base === 'char' || base === 'varchar') {
    const max = p.length
    if (max != null) {
      const len = [...asText()].length
      if (len > max) return fail(`${type} 长度上限 ${max} 字符，当前 ${len} 字符`, `${type} allows at most ${max} characters, got ${len}`)
    }
    return null
  }
  if (base === 'binary' || base === 'varbinary') {
    if (p.length != null) {
      const bytes = Buffer.isBuffer(value) ? value.length : Buffer.byteLength(asText())
      if (bytes > p.length) return fail(`${type} 长度上限 ${p.length} 字节，当前 ${bytes} 字节`, `${type} allows at most ${p.length} bytes, got ${bytes}`)
    }
    return null
  }
  if (TEXT_MAX_BYTES[base] != null) {
    const bytes = Buffer.byteLength(asText())
    if (bytes > TEXT_MAX_BYTES[base]) return fail(`${type} 最多 ${TEXT_MAX_BYTES[base]} 字节，当前 ${bytes} 字节`, `${type} allows at most ${TEXT_MAX_BYTES[base]} bytes, got ${bytes}`)
    return null
  }

  // 整数：范围校验（TINYINT 999 在非严格模式会被钳成 127）
  if (INT_RANGES[base]) {
    if (base === 'tinyint' && (p.length === 1 || /^bool/i.test(type))) {
      if (typeof value === 'boolean' || /^(true|false)$/i.test(String(value))) return null
    }
    let n: bigint
    if (typeof value === 'bigint') n = value
    else if (typeof value === 'number') {
      if (!Number.isInteger(value)) return fail(`${type} 只能写整数（当前 ${value}）`, `${type} expects an integer, got ${value}`)
      n = BigInt(value)
    } else {
      const s = String(value).trim()
      if (!/^[+-]?\d+$/.test(s)) return fail(`${type} 只能写整数（当前 ${s}）`, `${type} expects an integer, got ${s}`)
      n = BigInt(s)
    }
    const [min, max] = (p.unsigned ? UINT_RANGES : INT_RANGES)[base]
    if (n < min || n > max) return fail(`${type} 取值范围 ${min}..${max}，当前 ${n}`, `${type} range is ${min}..${max}, got ${n}`)
    return null
  }

  // DECIMAL：非数字、整数位/小数位超限都拒绝，避免 'abc' 变 0 或悄悄四舍五入
  if (base === 'decimal' || base === 'numeric' || base === 'dec' || base === 'fixed') {
    const s = String(value).trim()
    const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s)
    if (!m) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        const pDigits = p.precision ?? 10, sc = p.scale ?? 0
        if (Math.abs(value) >= 10 ** (pDigits - sc)) return fail(`${type} 整数位超出上限`, `${type} integer digits exceed limit`)
        return null
      }
      return fail(`${type} 只能写数字（当前 ${s}）`, `${type} expects a number, got ${s}`)
    }
    const precision = p.precision ?? 10
    const scale = p.scale ?? 0
    const intDigits = /^0*$/.test(m[2]) ? 0 : m[2].replace(/^0+/, '').length
    const fracDigits = (m[3] || '').replace(/0+$/, '').length
    if (intDigits > precision - scale) return fail(`${type} 整数位超出上限（最多 ${precision - scale} 位，当前 ${intDigits} 位）`, `${type} allows at most ${precision - scale} integer digits, got ${intDigits}`)
    if (fracDigits > scale) return fail(`${type} 小数位超出上限（最多 ${scale} 位，当前 ${fracDigits} 位）`, `${type} allows at most ${scale} decimal places, got ${fracDigits}`)
    return null
  }

  // 日期时间：2026-02-30 / 非法格式在非严格模式下会变成 0000-00-00
  if (base === 'date') {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? fail('日期无效', 'Invalid date') : null
    if (!validateDateValue(String(value))) return fail(`日期无效（${String(value)}，示例 2026-12-31）`, `Invalid date (${String(value)}, e.g. 2026-12-31)`)
    return null
  }
  if (base === 'datetime' || base === 'timestamp') {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? fail('日期时间无效', 'Invalid datetime') : null
    if (!validateDateTimeValue(String(value))) return fail(`日期时间无效（${String(value)}，示例 2026-12-31 10:30:00）`, `Invalid datetime (${String(value)}, e.g. 2026-12-31 10:30:00)`)
    return null
  }
  if (base === 'time') {
    if (!validateTimeValue(String(value))) return fail(`时间无效（${String(value)}，示例 10:30:00）`, `Invalid time (${String(value)}, e.g. 10:30:00)`)
    return null
  }
  if (base === 'year') {
    const y = Number(value)
    if (!Number.isInteger(y) || (y !== 0 && (y < 1901 || y > 2155))) return fail(`YEAR 超出范围（1901–2155，当前 ${String(value)}）`, `YEAR out of range (1901-2155, got ${String(value)})`)
    return null
  }

  // ENUM / SET：越界值在非严格模式会变成空串
  if (base === 'enum' && p.values) {
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 1 || value > p.values.length) return fail(`ENUM 序号超出范围（1..${p.values.length}，当前 ${value}）`, `ENUM index out of range (1..${p.values.length}, got ${value})`)
      return null
    }
    const s = String(value)
    if (!p.values.some(v => v === s || v.toLowerCase() === s.toLowerCase())) {
      return fail(`ENUM 不接受值「${s}」（可选：${p.values.join(' / ')}）`, `ENUM does not accept "${s}" (allowed: ${p.values.join(' / ')})`)
    }
    return null
  }
  if (base === 'set' && p.values) {
    const parts = String(value).split(',').map(s => s.trim()).filter(Boolean)
    const bad = parts.find(s => !p.values!.some(v => v === s || v.toLowerCase() === s.toLowerCase()))
    if (bad != null) return fail(`SET 不接受值「${bad}」（可选：${p.values.join(' / ')}）`, `SET does not accept "${bad}" (allowed: ${p.values.join(' / ')})`)
    return null
  }

  // JSON：字符串形态必须是合法 JSON（对象/数组在 norm() 中会 stringify）
  if (base === 'json' && typeof value === 'string') {
    try { JSON.parse(value) } catch {
      return fail('不是合法的 JSON 文本', 'Not valid JSON text')
    }
  }
  return null
}

/**
 * 校验一行待写入数据。只校验 row 中出现的列；返回 null 表示通过，否则返回双语错误消息。
 */
export function validateMysqlRow(row: Record<string, any>, columns: ColumnMeta[]): string | null {
  if (!row || typeof row !== 'object') return null
  const byName = new Map<string, ColumnMeta>()
  for (const c of columns || []) {
    byName.set(c.name, c)
    byName.set(c.name.toLowerCase(), c)
  }
  for (const [k, v] of Object.entries(row)) {
    const col = byName.get(k) || byName.get(k.toLowerCase())
    if (!col || !col.type) continue
    const err = validateValue(col.name, v, col.type)
    if (err) return err
  }
  return null
}
