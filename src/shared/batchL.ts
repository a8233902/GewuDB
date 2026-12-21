/**
 * 第四部分批次 3（L 类）纯逻辑：不依赖 electron / 驱动，可直接单测。
 * 主进程各服务引用这里，避免同一规则在多处各写一份（L3）。
 */

/** L8：备份时间戳文件名 yyyyMMddHHmmssSSS（毫秒级，原秒级同秒两次备份同名覆盖） */
export function backupStampName(ext: string, d: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}.${ext}`
}

/** L8：重名避让：name 已存在时依次试 base_2.ext、base_3.ext…（与 duplicate/paste 同规则） */
export function dedupeFileName(name: string, exists: (candidate: string) => boolean): string {
  if (!exists(name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}${ext}`
    if (!exists(candidate)) return candidate
  }
}

/**
 * L9：Redis 库编号严格解析。只接受纯数字或 db<数字>（大小写不敏感、容忍首尾空白）；
 * `db3x`、`x3`、`-1`、空串等一律回落 0，不再从任意字符串里抠数字误切库。
 */
export function parseRedisDbIndex(name?: string | null): number {
  const m = /^(?:db)?(\d+)$/i.exec(String(name ?? '').trim())
  if (!m) return 0
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

/** L9：Redis 键列表截断判定：扫满上限且游标未走完（或恰好扫满）即视为可能截断 */
export function redisScanTruncated(scanned: number, limit: number, cursorDone: boolean): boolean {
  return scanned >= limit && !cursorDone
}

/**
 * L7：日志脱敏。只遮口令/令牌类秘密，保留主机/库名/SQL 结构供排障：
 * - 连接串 scheme://user:pass@host → scheme://user:***@host
 * - password/passwd/pwd/token/secret/api-key 等键值（= 或 :，含 JSON 引号形式）
 * - Authorization: Bearer/Basic xxx
 * - PEM 私钥块整段遮掉
 */
export function redactSensitive(text: string): string {
  return String(text)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '***PRIVATE KEY***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):([^\s/@]+)@/gi, '$1:***@')
    .replace(/\b(authorization\s*[:=]\s*)(bearer|basic)\s+\S+/gi, '$1$2 ***')
    .replace(
      /((?:"|')?(?:password|passwd|pwd|passphrase|token|secret|api[-_]?key|access[-_]?key|private[-_]?key)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1***'
    )
}

/** L6：地理探测缓存有效期（24h）；探测结果只决定清单源顺序，不必每次检查都外发 IP */
export const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000
export function isGeoCacheFresh(cachedAt: number, now: number = Date.now()): boolean {
  return Number.isFinite(cachedAt) && cachedAt > 0 && now - cachedAt < GEO_CACHE_TTL_MS && cachedAt <= now
}

/** L6：从安装包文件名提取 x.y.z 版本（如 GewuDB-Setup-1.0.3.exe → 1.0.3），提不到返回 '' */
export function versionFromFileName(fileName: string): string {
  const m = /(\d+\.\d+\.\d+)/.exec(String(fileName || ''))
  return m ? m[1] : ''
}

/**
 * L6：清单 version 与安装包文件名版本不一致时的有效版本。
 * 取两者较大者：清单 version 写低了（如 1.0.0 配 1.0.3 包）老用户仍能查到更新；
 * 文件名无版本时以清单为准。compare 注入避免与 updater 的版本比对重复实现。
 */
export function effectiveManifestVersion(
  manifestVersion: string,
  fileName: string,
  compare: (a: string, b: string) => number
): string {
  const fromFile = versionFromFileName(fileName)
  if (!fromFile) return manifestVersion
  return compare(fromFile, manifestVersion) > 0 ? fromFile : manifestVersion
}

/**
 * L11：分页稳定排序键：显式排序后补主键作 tiebreaker（已在排序里的主键不重复）；
 * 无显式排序时纯主键序。主键为空（视图/无主键表）返回显式排序原样。
 */
export function stableSortKeys(
  explicit: Array<{ field: string; order: 'asc' | 'desc' }>,
  primaryKeys: string[]
): Array<{ field: string; order: 'asc' | 'desc' }> {
  const seen = new Set(explicit.map(k => k.field))
  const extra = primaryKeys.filter(c => c && !seen.has(c)).map(field => ({ field, order: 'asc' as const }))
  return [...explicit, ...extra]
}

/** L11：stableSortKeys → ` ORDER BY ...`（无键返回空串，与 orderBySql 同约定） */
export function stableOrderBySql(
  explicit: Array<{ field: string; order: 'asc' | 'desc' }>,
  primaryKeys: string[],
  quote: (s: string) => string
): string {
  const keys = stableSortKeys(explicit, primaryKeys)
  if (!keys.length) return ''
  return ' ORDER BY ' + keys.map(k => `${quote(k.field)} ${k.order === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
}

/**
 * L10：Mongo 采样列推断的采样量：小集合全采（≤上限）、大集合固定上限，
 * 且采样走 $sample 随机取样而非自然序前 N（稀疏字段更不易漏）。
 * 返回 0 表示集合为空/未知时仍按上限采样（调用方照常发查询）。
 */
export const MONGO_SAMPLE_MAX = 200
export function mongoSampleSize(estimatedCount: number | undefined): number {
  if (estimatedCount == null || !Number.isFinite(estimatedCount) || estimatedCount <= 0) return MONGO_SAMPLE_MAX
  return Math.min(MONGO_SAMPLE_MAX, Math.max(1, Math.floor(estimatedCount)))
}
