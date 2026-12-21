import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bi } from '../../shared/i18n'
import type { UpdateCheckResult } from '../../shared/types'
import { configDir } from './paths'
import { log } from './log'
import { isGeoCacheFresh, effectiveManifestVersion } from '../../shared/batchL'

/**
 * 检查更新：请求内置的更新清单地址（写死，客户端不提供配置项），把结果与本机版本比对。
 *
 * 清单文件是仓库里的 update/latest.json，字段契约（字段名做了别名兼容，下面任一组都能用）：
 *   {
 *     "version": "1.2.0",          // 必填；别名 latest / latestVersion / tag_name（自动去 v 前缀）
 *     "notes": "修复若干问题…",     // 可选；别名 releaseNotes / changelog / body / description
 *     "url": "https://…/releases", // 可选；通用下载地址，别名 releaseUrl / downloadUrl / html_url
 *     "urlCn": "https://gitee.com/…/releases/tag/xxx",    // 可选；国内源专用下载页（建议填具体 tag 页）
 *     "urlGlobal": "https://github.com/…/releases/tag/xxx", // 可选；境外源专用下载页
 *     "fileCn": "https://gitee.com/…/releases/download/xxx/app.exe",    // 可选；国内源安装包直链（后台下载用）
 *     "fileGlobal": "https://github.com/…/releases/download/xxx/app.exe", // 可选；境外源安装包直链
 *     "fileName": "app.exe",       // 可选；保存到下载目录时的文件名
 *     "publishedAt": "2026-12-15"  // 可选；别名 published_at / date
 *   }
 * 下载地址按本次命中的清单源优先取 urlCn / urlGlobal，取不到再回退 url 及其别名。
 * 发布新版本时只需更新两个仓库里的 update/latest.json，无需改动客户端。
 */

/**
 * 内置更新清单地址（写死）：同一份 update/latest.json 两处镜像，按 IP 归属地选源。
 * 国内 IP 走 Gitee（GitHub 在国内不稳），其余走 GitHub —— 发版时两边都要更新，否则两边用户看到的版本会不一致。
 * 两个源前面都有 CDN 缓存（raw 5 分钟 / Gitee 更短），发版后短时间内仍可能拿到上一版；
 * 主源请求失败时自动切备源，两个都失败才如实报「检查失败」，不拿过期版本号冒充最新。
 */
export const MANIFEST_URLS = {
  cn: 'https://gitee.com/yanjie001/gewu-db/raw/master/update/latest.json',
  global: 'https://raw.githubusercontent.com/a8233902/GewuDB/master/update/latest.json'
} as const

/**
 * IP 归属地探测：true=国内、false=境外、null=判定不了。
 * ipip 国内最快，失败再用 ipinfo 兜底；单个探测 3 秒超时，失败就换下一个。
 */
const GEO_PROBES: Array<{ url: string; parse: (body: string) => boolean }> = [
  { url: 'https://myip.ipip.net', parse: body => body.includes('中国') },
  { url: 'https://ipinfo.io/json', parse: body => JSON.parse(body)?.country === 'CN' }
]

/**
 * L6：地理探测结果缓存 24h（落盘 config/update-geo.json，只存 cn 布尔+时间，
 * 不存 IP）。探测会向第三方暴露 IP 与使用时点，缓存后同一天内重复检查更新不再外发；
 * 缓存读写失败静默回落到实时探测，绝不阻塞更新检查。
 */
interface GeoCache { cn: boolean; at: number }
let geoMem: GeoCache | null = null
function readGeoCache(): GeoCache | null {
  if (geoMem && isGeoCacheFresh(geoMem.at)) return geoMem
  try {
    const f = join(configDir(), 'update-geo.json')
    if (!existsSync(f)) return null
    const d = JSON.parse(readFileSync(f, 'utf8')) as Partial<GeoCache>
    if (typeof d.cn === 'boolean' && typeof d.at === 'number' && isGeoCacheFresh(d.at)) {
      geoMem = { cn: d.cn, at: d.at }
      return geoMem
    }
  } catch (e) { log.warn('updater', e) }
  return null
}
function writeGeoCache(cn: boolean): void {
  geoMem = { cn, at: Date.now() }
  try {
    const dir = configDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'update-geo.json'), JSON.stringify(geoMem), 'utf8')
  } catch (e) { log.warn('updater', e) }
}

async function isChinaIp(): Promise<boolean | null> {
  const cached = readGeoCache()
  if (cached) return cached.cn
  for (const probe of GEO_PROBES) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3_000)
    try {
      const res = await fetch(probe.url, { signal: ctrl.signal, headers: { 'User-Agent': 'GewuDB' } })
      if (!res.ok) continue
      const cn = probe.parse(await res.text())
      writeGeoCache(cn)
      return cn
    } catch {
      // 探测失败（超时 / 解析不了 / 该服务在本网络不可达）→ 换下一个
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

type AnyObj = Record<string, unknown>

/** 取第一个存在的字符串字段；值不是字符串时转字符串（数字版本号也接受） */
const pick = (o: AnyObj, keys: string[]): string => {
  for (const k of keys) {
    const v = o?.[k]
    if (v != null && v !== '') return typeof v === 'string' ? v : String(v)
  }
  return ''
}

/** 版本号归一：去前后空白 / v 前缀 / 构建元数据，只留 x.y.z[-prerelease] */
function normVersion(v: string): string {
  return String(v ?? '').trim().replace(/^[vV]/, '').split('+')[0]
}

/**
 * 语义化版本比对：a > b 返回 1，a < b 返回 -1，相等返回 0。
 * 非语义化（接口返回奇怪字符串）时退回字符串比较，保证不会把「有更新」判死。
 */
export function compareVersion(a: string, b: string): number {
  const na = normVersion(a)
  const nb = normVersion(b)
  const pa = na.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)
  const pb = nb.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)
  if (!pa || !pb) return na === nb ? 0 : na > nb ? 1 : -1
  for (let i = 1; i <= 3; i++) {
    const x = Number(pa[i])
    const y = Number(pb[i])
    if (x !== y) return x > y ? 1 : -1
  }
  // 主版本相同：稳定版 > 预发布版；两边都是预发布版时按字符串比
  if (!pa[4] && !pb[4]) return 0
  if (!pa[4]) return 1
  if (!pb[4]) return -1
  return pa[4] === pb[4] ? 0 : pa[4] > pb[4] ? 1 : -1
}

/** 从接口返回值里解析出最新版本号；兼容直接返回字符串 / 数组的常见写法 */
function parseLatest(data: unknown): string {
  if (typeof data === 'string') return normVersion(data)
  if (Array.isArray(data)) return parseLatest(data[0])
  if (!data || typeof data !== 'object') return ''
  return normVersion(pick(data as AnyObj, ['version', 'latest', 'latestVersion', 'tag_name', 'tag', 'name']))
}

/** 清单内容不合规（HTTP 非 2xx / 非 JSON / 无版本号）时抛出，文案已本地化 */
class ManifestError extends Error {}

/** 请求单个清单地址并解析；失败抛 ManifestError（或 fetch 的网络/中止错误） */
async function fetchManifest(url: string, current: string, ignored?: string): Promise<UpdateCheckResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json', 'User-Agent': `GewuDB/${current}` }
    })
    if (!res.ok) throw new ManifestError(bi(`更新接口返回 HTTP ${res.status}`, `Update endpoint returned HTTP ${res.status}`))
    const text = await res.text()
    let data: unknown
    try { data = JSON.parse(text) } catch { throw new ManifestError(bi('更新接口返回的不是合法 JSON', 'Update endpoint did not return valid JSON')) }

    const manifestLatest = parseLatest(data)
    if (!manifestLatest) throw new ManifestError(bi('更新接口未返回版本号（需要 version 字段）', 'Update endpoint returned no version (needs a version field)'))

    const d: AnyObj = data && typeof data === 'object' && !Array.isArray(data) ? data as AnyObj : {}
    // 按本次命中的清单源选下载页：国内清单用 urlCn，境外清单用 urlGlobal，都没有再回退通用 url
    const cnSource = url === MANIFEST_URLS.cn
    const downloadUrl = pick(d,
      cnSource
        ? ['urlCn', 'url', 'releaseUrl', 'downloadUrl', 'html_url', 'download_url']
        : ['urlGlobal', 'url', 'releaseUrl', 'downloadUrl', 'html_url', 'download_url']
    )
    // 安装包直链（后台下载用）：fileCn / fileGlobal 按源选，file 为通用兜底
    const fileUrl = pick(d, cnSource ? ['fileCn', 'file', 'download_url'] : ['fileGlobal', 'file', 'download_url'])
    // 备源直链：主源下载失败（断连 / HTTP 错误等）时自动换另一源重试；
    // 与主源相同（清单只配了通用 file）时不算备源，避免原地重试同一地址
    const fileUrlAltRaw = pick(d, cnSource ? ['fileGlobal'] : ['fileCn'])
    const fileUrlAlt = fileUrlAltRaw && fileUrlAltRaw !== fileUrl ? fileUrlAltRaw : ''
    const fileName = pick(d, ['fileName', 'filename', 'assetName'])
    // 清单里的 sha256 等旧字段直接忽略（不再做哈希校验，兼容远端残留字段）
    const notes = pick(d, ['notes', 'releaseNotes', 'changelog', 'body', 'description'])
    const publishedAt = pick(d, ['publishedAt', 'published_at', 'date'])

    // L6：清单 version 与安装包文件名版本不一致时取较大者（如 version=1.0.0
    // 配 GewuDB-Setup-1.0.3.exe），避免老用户查不到更新；一致时无影响
    const latest = effectiveManifestVersion(manifestLatest, fileName || fileUrl, compareVersion)
    if (latest !== manifestLatest) log.warn('updater', `清单版本 ${manifestLatest} 与安装包文件版本不一致，按 ${latest} 判断更新`)
    const newer = compareVersion(latest, current) > 0
    const isIgnored = newer && !!ignored && compareVersion(latest, ignored) <= 0
    return {
      current, latest,
      available: newer && !isIgnored,
      ignored: isIgnored,
      source: url,
      notes: notes || undefined,
      downloadUrl: downloadUrl || undefined,
      fileUrl: fileUrl || undefined,
      fileName: fileName || undefined,
      fileUrlAlt: fileUrlAlt || undefined,
      publishedAt: publishedAt || undefined,
      configured: true
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 按 IP 归属地定主源请求更新清单并比对本机版本；主源失败（超时 / HTTP 错误 / 清单不合规）
 * 自动切到另一个源重试，两个都失败才报「检查失败」。归属地判定不了时 Gitee 优先。
 * 下载直链按实际命中的源选取（见 fetchManifest），切源后下载也随之切源。
 * 注意：任何失败都返回「带 error 的结果」而不是抛错 —— 更新检查是附带功能，
 * 不该让标题栏按钮因为网络抖动就崩掉；调用方据此显示错误提示。
 */
export async function checkUpdate(current: string, ignored?: string): Promise<UpdateCheckResult> {
  const cn = await isChinaIp()
  const urls = cn === false
    ? [MANIFEST_URLS.global, MANIFEST_URLS.cn]
    : [MANIFEST_URLS.cn, MANIFEST_URLS.global]
  let lastErr = ''
  for (const url of urls) {
    try {
      return await fetchManifest(url, current, ignored)
    } catch (e: any) {
      lastErr = e instanceof ManifestError
        ? e.message
        : e?.name === 'AbortError'
          ? bi('请求更新接口超时（10 秒）', 'Update endpoint timed out (10s)')
          : bi(`请求更新接口失败：${e?.message || e}`, `Failed to reach update endpoint: ${e?.message || e}`)
    }
  }
  return {
    current, latest: '', available: false, configured: true,
    error: lastErr || bi('请求更新接口失败', 'Failed to reach update endpoint')
  }
}
