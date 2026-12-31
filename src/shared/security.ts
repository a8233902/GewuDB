import type { ConnectionConfig, DataQueryOptions, FilterCondition, SortKey } from './types'

/** H6：data:page 白名单。内部作业 pageSize=5000 必须放行，渲染层也不能靠字符串注入 LIMIT。 */
export const DATA_PAGE_MAX_SIZE = 5000
export const DATA_PAGE_MAX_PAGE = 1000000
const MAX_TEXT = 512
const MAX_WHERE = 20000
const MAX_FILTERS = 100
const MAX_CONDITIONS = 100
const MAX_SORTS = 16
const OPS = new Set(['contains','notContains','startsWith','endsWith','=','<>','>','<','>=','<=','isNull','isNotNull','in','notIn'])

function text(v: unknown, max = MAX_TEXT): string {
  if (typeof v !== 'string') throw new Error('分页参数不合法')
  const s = v.trim()
  if (!s || s.length > max || s.includes('\0')) throw new Error('分页参数不合法')
  return s
}
function optText(v: unknown, max = MAX_TEXT): string | undefined {
  if (v == null || v === '') return undefined
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new Error('分页参数不合法')
  return v
}
function intIn(v: unknown, min: number, max: number): number {
  const n = typeof v === 'number' ? v : NaN
  if (!Number.isInteger(n) || n < min || n > max) throw new Error('分页参数不合法')
  return n
}

export function validateDataPageOptions(input: unknown): DataQueryOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('分页参数不合法')
  const o = input as Record<string, unknown>
  const allowed = new Set(['database','table','page','pageSize','filters','conditions','sort','sorts','mongoFilter','whereSql'])
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new Error('分页参数不合法')
  const filters: Record<string, string> = {}
  if (o.filters != null) {
    if (typeof o.filters !== 'object' || Array.isArray(o.filters)) throw new Error('分页参数不合法')
    const entries = Object.entries(o.filters as Record<string, unknown>)
    if (entries.length > MAX_FILTERS) throw new Error('分页参数不合法')
    for (const [k, v] of entries) {
      if (!k || k.length > MAX_TEXT || typeof v !== 'string' || v.length > MAX_WHERE) throw new Error('分页参数不合法')
      filters[k] = v
    }
  }
  let conditions: FilterCondition[] | undefined
  if (o.conditions != null) {
    if (!Array.isArray(o.conditions) || o.conditions.length > MAX_CONDITIONS) throw new Error('分页参数不合法')
    conditions = o.conditions.map(raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('分页参数不合法')
      const c = raw as Record<string, unknown>
      const kind = c.kind == null ? undefined : text(c.kind, 8)
      if (kind && !['cond','open','close'].includes(kind)) throw new Error('分页参数不合法')
      // 括号行 field/op 可为空；普通准则必须完整
      const field = kind && kind !== 'cond' ? (optText(c.field) ?? '') : text(c.field)
      const op = kind && kind !== 'cond' ? (optText(c.op, 32) ?? '=') : text(c.op, 32)
      if (!OPS.has(op)) throw new Error('分页参数不合法')
      const join = c.join == null ? undefined : text(c.join, 8)
      if (join && join !== 'and' && join !== 'or') throw new Error('分页参数不合法')
      if (c.enabled != null && typeof c.enabled !== 'boolean') throw new Error('分页参数不合法')
      return { kind: kind as FilterCondition['kind'], field, op: op as FilterCondition['op'], value: optText(c.value, MAX_WHERE) ?? '', join: join as FilterCondition['join'], enabled: c.enabled as boolean | undefined }
    })
  }
  const sortOf = (raw: unknown): SortKey => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('分页参数不合法')
    const s = raw as Record<string, unknown>
    const order = text(s.order, 8)
    if (order !== 'asc' && order !== 'desc') throw new Error('分页参数不合法')
    return { field: text(s.field), order }
  }
  let sorts: SortKey[] | undefined
  if (o.sorts != null) {
    if (!Array.isArray(o.sorts) || o.sorts.length > MAX_SORTS) throw new Error('分页参数不合法')
    sorts = o.sorts.map(sortOf)
  }
  return {
    database: text(o.database),
    table: text(o.table),
    page: intIn(o.page, 1, DATA_PAGE_MAX_PAGE),
    pageSize: intIn(o.pageSize, 1, DATA_PAGE_MAX_SIZE),
    filters,
    conditions,
    sort: o.sort == null ? undefined : sortOf(o.sort),
    sorts,
    mongoFilter: optText(o.mongoFilter, MAX_WHERE),
    whereSql: optText(o.whereSql, MAX_WHERE)
  }
}

/** 适配器防御：即便内部调用传错，也只把整数拼进 LIMIT/OFFSET。 */
export function safePageWindow(page: unknown, pageSize: unknown): { page: number; pageSize: number; offset: number } {
  const p = Math.min(DATA_PAGE_MAX_PAGE, Math.max(1, Math.floor(Number(page)) || 1))
  const s = Math.min(DATA_PAGE_MAX_SIZE, Math.max(1, Math.floor(Number(pageSize)) || 100))
  return { page: p, pageSize: s, offset: (p - 1) * s }
}

/** H9：电子表格公式注入。负数/正数本身不是公式，不能误伤数值文本。 */
export function neutralizeSpreadsheetFormula(value: string): string {
  const s = String(value)
  if (/^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s.trim())) return s
  // E-03：JSON 文本（对象/数组）不是公式，内部含 "+1" / "=" 等字符也不应被加前缀破坏
  const t = s.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { JSON.parse(t); return s } catch { /* 不是合法 JSON，继续按公式规则中和 */ }
  }
  // L1：前导空白后接公式符同样会被电子表格当公式（" =cmd" / "\t+cmd"），一并中和
  return /^[\u0000-\u0020]*[=+\-@]/.test(s) || /^[\t\r]/.test(s) ? `'${s}` : s
}

/**
 * H8/W-08：唯一的脱敏实现（历史 SQL、命令回显、错误文本、日志都走这里）。
 * 只替换口令/令牌值，保留主机/库名/SQL 结构供排障；覆盖：
 * - PEM 私钥块整段遮掉
 * - 连接串 scheme://user:pass@host 与 scheme://:pass@host（Redis 默认用户）
 * - Authorization: Bearer/Basic、IDENTIFIED BY、CREATE/ALTER USER ... PASSWORD、SET PASSWORD
 * - password/passwd/pwd/passphrase/secret/token/api-key 等键值（= 或 :，含 JSON 引号形式）
 * - sshpass -p <pw>、AUTH <pw>（Redis）、sqlcmd -P <pw>、--password、--uri
 */
export function redactSecrets(input: unknown): string {
  let s = String(input ?? '')
  s = s.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '***PRIVATE KEY***')
  // URL 口令：用户名可为空（redis://:pw@host）
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/[^/@\s:]*:)([^/@\s]+)(@)/gi, '$1******$3')
  s = s.replace(/(\b(authorization\s*[:=]\s*)(?:bearer|basic)\s+)\S+/gi, '$1******')
  s = s.replace(/(\bIDENTIFIED\s+BY\s+(?:PASSWORD\s+)?)('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s;,)]+)/gi, '$1******')
  s = s.replace(/(\b(?:CREATE|ALTER)\s+USER\b[^;]*?\bPASSWORD\s*(?:=|TO)?\s*)('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s;,)]+)/gi, '$1******')
  // SET PASSWORD = '...' / SET PASSWORD FOR 'u'@'h' = '...'
  s = s.replace(/(\bSET\s+PASSWORD\b(?:\s+FOR\s+[^\s=;]+)?\s*=?\s*)('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s;]+)/gi, '$1******')
  // 键值形式（含 JSON 引号）：password=xxx / "password": "xxx" / token: xxx
  s = s.replace(/((?:"|')?(?:password|passwd|pwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '$1******')
  // sshpass -p <pw>（含 -p'pw' / 前置其他参数）
  s = s.replace(/(\bsshpass\s+(?:-[A-Za-z]+\s+)*-p\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1******')
  // Redis AUTH：行首命令（AUTH pw / AUTH user pw）整行参数遮掉；行内大写 AUTH 也遮
  s = s.replace(/(^|[\r\n;])([ \t]*AUTH[ \t]+)[^\r\n;]+/g, '$1$2******')
  s = s.replace(/\bAUTH[ \t]+\S+(?:[ \t]+\S+)?/g, 'AUTH ******')
  s = s.replace(/(\s-P\s*)("[^"]*"|'[^']*'|\S+)/g, '$1******')
  s = s.replace(/(--password(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, '$1******')
  s = s.replace(/(--uri\s+)(mongodb(?:\+srv)?:\/\/[^\s]+)/gi, (_m, p, uri) => p + redactSecrets(uri))
  return s
}

/** H8：连接导出默认脱敏；保留结构与非密配置，口令类字段一律清空。 */
export function redactConnectionForExport(c: ConnectionConfig): ConnectionConfig {
  return {
    ...c,
    password: '',
    ssh: c.ssh ? { ...c.ssh, password: '', passphrase: '' } : undefined,
    http: c.http ? { ...c.http, password: '' } : undefined,
    credentialLost: undefined
  }
}

/** H10：0=不限制（兼容爸爸长查询）；正数钳到 1..86400 秒。 */
export function normalizeQueryTimeoutSec(v: unknown): number {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(86400, n)
}
export function queryTimeoutMs(v: unknown): number {
  return normalizeQueryTimeoutSec(v) * 1000
}

/** H5/H9：导入上限。文件、行、列任一超限都在解析/写入前明确失败。 */
export const IMPORT_LIMITS = {
  fileBytes: 100 * 1024 * 1024,
  rows: 1000000,
  columns: 1024,
  cellChars: 1024 * 1024
} as const
export function assertImportShape(rows: Array<Record<string, any>>): void {
  if (rows.length > IMPORT_LIMITS.rows) throw new Error(`导入行数超过上限 ${IMPORT_LIMITS.rows}`)
  const cols = rows.length ? Object.keys(rows[0]).length : 0
  if (cols > IMPORT_LIMITS.columns) throw new Error(`导入列数超过上限 ${IMPORT_LIMITS.columns}`)
}

/** H7：SSH TOFU 决策。首次记录、相同放行、变化硬拒绝。 */
export function sshHostKeyDecision(stored: string | undefined, presented: string): 'record' | 'accept' | 'reject' {
  if (!stored) return 'record'
  return stored === presented ? 'accept' : 'reject'
}

/** H7：存量 MSSQL 配置原样兼容；只有新建连接走 TLS 默认。 */
export function mssqlTlsOptions(cfg: Pick<ConnectionConfig, 'ssl'>): { encrypt: boolean; trustServerCertificate: boolean } {
  return {
    encrypt: cfg.ssl?.enabled ?? false,
    trustServerCertificate: cfg.ssl ? !cfg.ssl.rejectUnauthorized : true
  }
}
export function defaultSslForNewConnection(type: string): { enabled: boolean; rejectUnauthorized: boolean } {
  return type === 'mssql'
    ? { enabled: true, rejectUnauthorized: true }
    : { enabled: false, rejectUnauthorized: true }
}

/** H11：二进制展示/导出文本。CSV 等文本格式用可逆 base64，不再只写大小。 */
export function binaryText(v: unknown): string | null {
  if (!v || typeof v !== 'object' || !(v as { __binary?: unknown }).__binary) return null
  const b = v as { data?: unknown; size?: unknown }
  return typeof b.data === 'string' && b.data ? `base64:${b.data}` : `[binary ${Number(b.size) || 0} bytes]`
}
export function isBinaryValue(v: unknown): boolean {
  return !!(v && typeof v === 'object' && (v as { __binary?: unknown }).__binary)
}

/** H8：带口令的连接导出加密（PBKDF2-SHA256 + AES-GCM）。 */
export interface EncryptedExportPayload {
  encrypted: true
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string }
  cipher: { name: 'AES-GCM'; iv: string }
  data: string
}
const b64encode = (bytes: Uint8Array): string => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
const b64decode = (s: string): Uint8Array => Uint8Array.from(atob(s), c => c.charCodeAt(0))
async function exportKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('当前环境不支持加密导出')
  const material = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}
export async function encryptExportText(plain: string, password: string): Promise<EncryptedExportPayload> {
  const iterations = 210000
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const key = await exportKey(password, salt, iterations)
  const data = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, new TextEncoder().encode(plain))
  return {
    encrypted: true,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64encode(salt) },
    cipher: { name: 'AES-GCM', iv: b64encode(iv) },
    data: b64encode(new Uint8Array(data))
  }
}
export async function decryptExportText(payload: EncryptedExportPayload, password: string): Promise<string> {
  const iterations = Math.min(2000000, Math.max(10000, Math.floor(Number(payload?.kdf?.iterations)) || 0))
  const key = await exportKey(password, b64decode(payload.kdf.salt), iterations)
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(payload.cipher.iv) as BufferSource },
    key,
    b64decode(payload.data) as BufferSource
  )
  return new TextDecoder().decode(plain)
}

/**
 * L3/L8：路径段安全化（原 queryFiles.safeName 与 backup.safe 两套）。
 * 去掉文件系统不允许字符与控制字符；纯点名（`.`/`..`）与空串回落 fallback，
 * 不再能拼出上跳目录。stripEdgeDots 时再去首尾点/空格（查询目录名原语义）。
 */
export function safePathSegment(
  name: string,
  opts: { max?: number; fallback?: string; stripEdgeDots?: boolean } = {}
): string {
  let s = String(name || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
  if (opts.stripEdgeDots) s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '').trim()
  s = s.slice(0, opts.max ?? 80)
  if (!s || /^\.+$/.test(s)) return opts.fallback ?? '_'
  return s
}
