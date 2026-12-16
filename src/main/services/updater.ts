import { bi } from '../../shared/i18n'
import type { UpdateCheckResult } from '../../shared/types'

/**
 * 检查更新：请求用户自己提供的外部接口，把结果与本机版本比对。
 *
 * 接口契约（返回 JSON，字段名做了别名兼容，下面任一组都能用）：
 *   {
 *     "version": "1.2.0",          // 必填；别名 latest / latestVersion / tag_name（自动去 v 前缀）
 *     "notes": "修复若干问题…",     // 可选；别名 releaseNotes / changelog / body / description
 *     "url": "https://…/releases", // 可选；别名 releaseUrl / downloadUrl / html_url
 *     "publishedAt": "2026-12-15"  // 可选；别名 published_at / date
 *   }
 * 只要能返回上述 JSON，静态托管、Gitee/GitHub Releases 转发、自建服务都可以用。
 */

type AnyObj = Record<string, any>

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

/** 校验并归一接口地址：仅 http/https，禁止用户名密码（防 SSRF 到 file/cmd 协议） */
function safeUrl(raw: string): string {
  const u = new URL(String(raw ?? '').trim())
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('更新接口仅支持 http/https')
  if (u.username || u.password) throw new Error('更新接口地址不应包含用户名或密码')
  return u.href
}

/** 从接口返回值里解析出最新版本号；兼容直接返回字符串 / 数组的常见写法 */
function parseLatest(data: any): string {
  if (typeof data === 'string') return normVersion(data)
  if (Array.isArray(data)) return parseLatest(data[0])
  if (!data || typeof data !== 'object') return ''
  return normVersion(pick(data, ['version', 'latest', 'latestVersion', 'tag_name', 'tag', 'name']))
}

/**
 * 请求更新接口并比对本机版本。
 * 注意：任何失败都返回「带 error 的结果」而不是抛错 —— 更新检查是附带功能，
 * 不该让标题栏按钮因为网络抖动就崩掉；调用方据此显示错误提示。
 */
export async function checkUpdate(url: string | undefined, current: string, ignored?: string): Promise<UpdateCheckResult> {
  const empty: UpdateCheckResult = {
    current, latest: '', available: false, configured: false
  }
  const raw = String(url ?? '').trim()
  if (!raw) return { ...empty, error: bi('未配置更新接口地址，请在「设置 → 关于我们」中填写', 'No update URL configured. Set it in Settings → About') }

  let target: string
  try {
    target = safeUrl(raw)
  } catch (e: any) {
    return { ...empty, configured: true, error: bi(`更新接口地址无效：${e?.message || e}`, `Invalid update URL: ${e?.message || e}`) }
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const res = await fetch(target, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json', 'User-Agent': `GewuDB/${current}` }
    })
    if (!res.ok) return { ...empty, configured: true, error: bi(`更新接口返回 HTTP ${res.status}`, `Update endpoint returned HTTP ${res.status}`) }
    const text = await res.text()
    let data: any
    try { data = JSON.parse(text) } catch { return { ...empty, configured: true, error: bi('更新接口返回的不是合法 JSON', 'Update endpoint did not return valid JSON') } }

    const latest = parseLatest(data)
    if (!latest) return { ...empty, configured: true, error: bi('更新接口未返回版本号（需要 version 字段）', 'Update endpoint returned no version (needs a version field)') }

    // 下载页：接口给了就用，没给就退回到接口所在站点（用户可在接口里精确指定）
    const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    const downloadUrl = pick(d, ['url', 'releaseUrl', 'downloadUrl', 'html_url', 'download_url'])
    const notes = pick(d, ['notes', 'releaseNotes', 'changelog', 'body', 'description'])
    const publishedAt = pick(d, ['publishedAt', 'published_at', 'date'])

    const newer = compareVersion(latest, current) > 0
    const isIgnored = !!ignored && compareVersion(latest, ignored) <= 0
    return {
      current, latest,
      available: newer && !isIgnored,
      notes: notes || undefined,
      downloadUrl: downloadUrl || undefined,
      publishedAt: publishedAt || undefined,
      configured: true
    }
  } catch (e: any) {
    const msg = e?.name === 'AbortError'
      ? bi('请求更新接口超时（10 秒）', 'Update endpoint timed out (10s)')
      : bi(`请求更新接口失败：${e?.message || e}`, `Failed to reach update endpoint: ${e?.message || e}`)
    return { ...empty, configured: true, error: msg }
  } finally {
    clearTimeout(timer)
  }
}
