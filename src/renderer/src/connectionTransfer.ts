/**
 * 连接导入 / 导出
 *
 * 只支持两种来源（对齐需求）：
 * 1. Navicat 连接导出文件（.ncx，XML）—— 密码是 AES-128-CBC(hex) 加密，按 Navicat 固定 key/iv 解密。
 * 2. GewuDB 自己的导出文件（.json，format = gewudb-connections）。
 *
 * 解析在渲染进程完成：DOMParser 与 WebCrypto 都可用，主进程只负责读写文件。
 */
import type { ConnectionConfig, DbType } from '@shared/types'

/** GewuDB 导出文件标识 */
export const EXPORT_FORMAT = 'gewudb-connections'
export const EXPORT_VERSION = 1

const DEFAULT_PORT: Record<DbType, number> = { mysql: 3306, mariadb: 3306, mssql: 1433, mongodb: 27017, postgres: 5432, sqlite: 0, redis: 6379 }

/** Navicat 类型标识 → 本工具类型（Navicat 旧版用数字 ConnType） */
const TYPE_MAP: Record<string, DbType> = {
  mysql: 'mysql',
  '1': 'mysql',
  mariadb: 'mariadb',
  '5': 'mariadb',
  sqlserver: 'mssql',
  mssql: 'mssql',
  '7': 'mssql',
  mongodb: 'mongodb',
  mongo: 'mongodb',
  '8': 'mongodb',
  postgresql: 'postgres',
  postgres: 'postgres',
  '2': 'postgres',
  sqlite: 'sqlite',
  '3': 'sqlite',
  redis: 'redis',
  '10': 'redis'
}

export type ImportResult = { connections: ConnectionConfig[]; skipped: number; format: 'navicat' | 'gewudb' }

const newId = () => `conn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

// ——— Navicat 密码解密 ———
const NAV_KEY = 'libcckeylibcckey'
const NAV_IV = 'libcciv libcciv '

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim()
  if (!clean || clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) return null
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < clean.length; i += 2) out[i / 2] = Number.parseInt(clean.slice(i, i + 2), 16)
  return out
}

function stripPkcs7(bytes: Uint8Array): Uint8Array {
  const pad = bytes[bytes.length - 1]
  if (!pad || pad > 16 || pad > bytes.length) return bytes
  for (let i = bytes.length - pad; i < bytes.length; i++) if (bytes[i] !== pad) return bytes
  return bytes.slice(0, bytes.length - pad)
}

/** Navicat 导出里的密码：hex 密文，解密失败（或本来就是明文）时原样返回 */
async function decryptNavicatPassword(value: string): Promise<string> {
  const raw = (value || '').trim()
  if (!raw) return ''
  const encrypted = hexToBytes(raw)
  if (!encrypted?.length) return raw
  try {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return ''
    const key = await subtle.importKey('raw', new TextEncoder().encode(NAV_KEY), { name: 'AES-CBC' }, false, ['decrypt'])
    const plain = await subtle.decrypt({ name: 'AES-CBC', iv: new TextEncoder().encode(NAV_IV) }, key, encrypted.buffer as ArrayBuffer)
    return new TextDecoder().decode(stripPkcs7(new Uint8Array(plain)))
  } catch {
    return ''
  }
}

// ——— NCX 解析 ———
const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function collectValues(el: Element): Record<string, string> {
  const v: Record<string, string> = {}
  for (const a of Array.from(el.attributes)) v[normKey(a.name)] = a.value
  for (const child of Array.from(el.children)) {
    const tag = normKey(child.tagName)
    for (const a of Array.from(child.attributes)) v[`${tag}${normKey(a.name)}`] = a.value
    const text = child.children.length === 0 ? (child.textContent || '').trim() : ''
    if (text) v[tag] = text
    // Navicat 部分版本用 <Name>/<Value> 键值对承载属性
    const k = (child.getAttribute('Name') || child.getAttribute('Key') || '').trim()
    const val = child.getAttribute('Value') || text
    if (k && val) v[normKey(k)] = val
  }
  return v
}

const pick = (v: Record<string, string>, keys: string[]) => {
  for (const k of keys) {
    const hit = v[normKey(k)]
    if (hit && hit.trim()) return hit.trim()
  }
  return ''
}

const mapType = (raw: string): DbType | null => {
  const key = normKey(raw)
  if (!key) return null
  if (TYPE_MAP[key]) return TYPE_MAP[key]
  // "MYSQL8"、"SQLSERVER2019" 之类的变体
  for (const [needle, type] of Object.entries(TYPE_MAP)) {
    if (/^\d+$/.test(needle)) continue
    if (key.includes(needle)) return type
  }
  return null
}

function toConfig(base: Partial<ConnectionConfig> & { name: string; type: DbType }): ConnectionConfig {
  return {
    id: newId(),
    name: base.name,
    type: base.type,
    host: base.host || '127.0.0.1',
    port: base.port || DEFAULT_PORT[base.type],
    user: base.user || '',
    password: base.password || '',
    database: base.database || '',
    color: base.color || '',
    group: base.group || '',
    ssh: base.ssh,
    ssl: base.ssl,
    createdAt: Date.now()
  }
}

/** 解析 Navicat .ncx（XML） */
export async function parseNavicatNcx(content: string): Promise<ImportResult> {
  const doc = new DOMParser().parseFromString(content, 'application/xml')
  if (doc.querySelector('parsererror')) throw new Error('NCX 文件格式不正确')
  const out: ConnectionConfig[] = []
  const seen = new Set<string>()
  let skipped = 0
  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    if (el.tagName.toLowerCase() !== 'connection') continue
    const v = collectValues(el)
    const type = mapType(pick(v, ['ConnType', 'DatabaseType', 'Driver', 'DbType', 'Type']))
    const host = pick(v, ['Host', 'HostName', 'Server', 'Address'])
    if (!type) {
      if (host) skipped++
      continue
    }
    const name = pick(v, ['Name', 'ConnectionName', 'ConnName', 'Caption']) || host || type
    const port = Number(pick(v, ['Port', 'ServerPort'])) || DEFAULT_PORT[type]
    const user = pick(v, ['UserName', 'User', 'Username'])
    const password = await decryptNavicatPassword(pick(v, ['Password']))
    const database = pick(v, ['Database', 'DatabaseName', 'InitialDatabase', 'Schema'])
    const key = [name, type, host, port, database].join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(toConfig({ name, type, host, port, user, password, database }))
  }
  return { connections: out, skipped, format: 'navicat' }
}

/** 解析 GewuDB 导出文件 */
export function parseGewudbExport(content: string): ImportResult {
  const data = JSON.parse(content)
  const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.connections) ? data.connections : []
  if (!list.length) throw new Error('文件里没有连接')
  const out: ConnectionConfig[] = []
  let skipped = 0
  for (const c of list) {
    const type = mapType(String(c?.type || ''))
    if (!type || !c?.name) { skipped++; continue }
    out.push(toConfig({
      name: String(c.name),
      type,
      host: c.host ? String(c.host) : '127.0.0.1',
      port: Number(c.port) || DEFAULT_PORT[type],
      user: c.user ? String(c.user) : '',
      password: c.password ? String(c.password) : '',
      database: c.database ? String(c.database) : '',
      color: c.color ? String(c.color) : '',
      group: c.group ? String(c.group) : '',
      ssh: c.ssh,
      ssl: c.ssl
    }))
  }
  return { connections: out, skipped, format: 'gewudb' }
}

/** 按文件内容自动识别格式：以 < 开头按 NCX 处理，否则按 GewuDB JSON 处理 */
export async function parseConnectionFile(content: string): Promise<ImportResult> {
  const text = content.replace(/^\uFEFF/, '')
  if (text.trimStart().startsWith('<')) return parseNavicatNcx(text)
  return parseGewudbExport(text)
}

/** 生成 GewuDB 导出内容（含明文密码，导出前已有提示） */
export function serializeConnections(list: ConnectionConfig[]): string {
  return JSON.stringify({
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    app: 'GewuDB',
    connections: list.map(c => ({
      name: c.name, type: c.type, host: c.host, port: c.port, user: c.user, password: c.password,
      database: c.database, color: c.color, group: c.group, ssh: c.ssh, ssl: c.ssl
    }))
  }, null, 2)
}
