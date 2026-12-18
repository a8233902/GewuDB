import { app, webContents } from 'electron'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, type WriteStream } from 'node:fs'
import { mkdir, rename, unlink, access } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { bi } from '../../shared/i18n'
import type { UpdateDownloadState } from '../../shared/types'
import { configDir } from './paths'
import { log } from './log'
import { compareVersion } from './updater'

/**
 * 更新包后台下载（参考 dbx 的「后台下载 / 取消下载 / 进度条」交互）。
 *
 * 设计要点：
 * - 单任务：同时只允许一个下载，取消时 abort 当前请求；
 * - 进度通过 `update:download-progress` 推送给所有窗口，关掉弹窗也继续下载；
 * - 先写 `<目标>.part`，完成后 rename，半成品不会伪装成安装包；
 * - 文件名只取 basename 并清洗，目标固定在系统下载目录，避免路径穿越；
 * - 下载错误文案走 bi() 双语编码，渲染层用 m() 解码；
 * - 下载完成后把 { version, path, size } 落盘到 config/update-download.json：
 *   重启后恢复为 done，弹窗直接给「重启并更新」，不再重复提示后台下载；
 *   恢复时校验文件仍在且大小一致，版本已安装/过期则作废记录并清理旧安装包。
 */

const PROGRESS_CHANNEL = 'update:download-progress'
const TIMEOUT_MS = 10 * 60 * 1000
const RECORD_FILE = 'update-download.json'

interface PersistedDownload {
  version: string
  path: string
  size: number
  /** 清单声明的安装包 SHA-256；重启恢复后安装前仍按它校验 */
  sha256?: string
  savedAt: number
}

let state: UpdateDownloadState = { status: 'idle' }
let controller: AbortController | null = null
let timeout: NodeJS.Timeout | null = null
let restored = false

function emit(): void {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) wc.send(PROGRESS_CHANNEL, state)
  }
}

function errorText(e: any): string {
  if (e?.name === 'AbortError') return bi('下载已取消', 'Download canceled')
  if (typeof e?.message === 'string' && e.message) return e.message
  return bi('下载失败，请检查网络或稍后重试', 'Download failed. Check your connection and try again')
}

/** 已完成下载的落盘记录：与 config 同目录，跟随数据根目录 */
function recordFile(): string {
  return join(configDir(), RECORD_FILE)
}

function readRecord(): PersistedDownload | null {
  try {
    const f = recordFile()
    if (!existsSync(f)) return null
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Partial<PersistedDownload>
    const version = typeof raw?.version === 'string' ? raw.version.trim() : ''
    const path = typeof raw?.path === 'string' ? raw.path.trim() : ''
    const size = Number(raw?.size)
    if (!version || !path || !Number.isFinite(size) || size <= 0) return null
    const sha256 = typeof raw?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(raw.sha256) ? raw.sha256.toLowerCase() : undefined
    return { version, path, size, sha256, savedAt: Number(raw?.savedAt) || 0 }
  } catch { return null }
}

function writeRecord(rec: PersistedDownload): void {
  try {
    mkdirSync(configDir(), { recursive: true })
    const f = recordFile()
    const tmp = `${f}.tmp`
    writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8')
    renameSync(tmp, f)
  } catch (e) {
    log.warn('update:download', `persist download record failed: ${e instanceof Error ? e.message : e}`)
  }
}

function clearRecord(): void {
  try { if (existsSync(recordFile())) unlinkSync(recordFile()) } catch { /* 清理失败不影响主流程 */ }
}

/** 只允许清理下载目录里的文件，且绝不删除当前正在运行的程序本体 */
function removeInstallerQuietly(p: string): void {
  try {
    if (!p) return
    const target = resolve(p)
    const root = resolve(app.getPath('downloads'))
    const rel = relative(root, target)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return
    if (target === resolve(process.execPath)) return
    if (existsSync(target)) unlinkSync(target)
  } catch { /* 文件被占用/无权限时忽略，留给用户自行清理 */ }
}

/**
 * 启动后恢复上次「已下载完成」的更新包，让弹窗直接显示「重启并更新」而不是重新下载。
 * 校验：记录合法、文件仍在且大小一致；若版本已装上/过期，作废记录并清理旧安装包。
 * 惰性执行一次（首次查询状态或安装校验时触发）。
 */
function restoreDownloadState(): void {
  if (restored) return
  restored = true
  if (state.status !== 'idle') return
  const rec = readRecord()
  if (!rec) return
  if (compareVersion(rec.version, app.getVersion()) <= 0) {
    clearRecord()
    removeInstallerQuietly(rec.path)
    log.info('update:download', `discard stale installer v${rec.version} (current v${app.getVersion()})`)
    return
  }
  let size = -1
  try {
    const st = statSync(rec.path)
    if (st.isFile()) size = st.size
  } catch { /* 文件被删/被移走 */ }
  if (size !== rec.size) {
    clearRecord()
    log.info('update:download', `discard missing or changed installer v${rec.version}: ${rec.path}`)
    return
  }
  state = { status: 'done', version: rec.version, path: rec.path, loaded: size, total: size, percent: 100, sha256: rec.sha256 }
  log.info('update:download', `restored downloaded installer v${rec.version}: ${rec.path}`)
}

/** 当前下载状态（渲染层重新打开弹窗时恢复进度 / 完成态；重启后从落盘记录恢复） */
export function downloadState(): UpdateDownloadState {
  restoreDownloadState()
  return { ...state }
}

/** 取消正在进行的下载；非下载中调用无副作用 */
export function cancelUpdateDownload(): void {
  if (state.status !== 'downloading') return
  controller?.abort()
}

/** 校验路径必须是本服务下载完成的文件，防止渲染层传任意路径给 shell */
export function isDownloadedFile(p: string): boolean {
  restoreDownloadState()
  if (!p || state.status !== 'done' || !state.path) return false
  return resolve(p) === resolve(state.path)
}

/**
 * 下载安装包，完成后返回本地路径；进度经事件推送。
 * 取消时抛出 name='CanceledError' 的错误，渲染层据此静默回到初始态。
 */
async function downloadOnce(url: string, version: string, fileName?: string, expectedSha256?: string): Promise<string> {
  if (state.status === 'downloading') {
    throw new Error(bi('已有下载任务在进行中', 'A download is already in progress'))
  }

  let targetUrl: URL
  try { targetUrl = new URL(url) } catch { throw new Error(bi('下载地址无效', 'Invalid download URL')) }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error(bi('仅支持 http/https 下载', 'Only http/https downloads are supported'))
  }

  // 只用 basename，去掉路径分隔符和奇怪字符；空名字兜底
  const raw = fileName || basename(targetUrl.pathname) || 'GewuDB-update.exe'
  const safeName = basename(raw).replace(/[^\w.\-()（） ]/g, '_') || 'GewuDB-update.exe'
  const dir = join(app.getPath('downloads'))
  await mkdir(dir, { recursive: true })

  let target = join(dir, safeName)
  const ext = extname(safeName)
  const stem = basename(safeName, ext)
  for (let i = 1; ; i++) {
    let exists = false
    try { await access(target); exists = true } catch { /* 不存在即可用 */ }
    if (!exists) break
    target = join(dir, `${stem}-${i}${ext}`)
  }
  const part = `${target}.part`

  controller = new AbortController()
  let timedOut = false
  timeout = setTimeout(() => { timedOut = true; controller?.abort() }, TIMEOUT_MS)
  state = { status: 'downloading', version, path: target, loaded: 0, total: 0, percent: null }
  emit()

  let writer: WriteStream | null = null
  try {
    const res = await fetch(targetUrl.href, {
      signal: controller.signal,
      headers: { Accept: 'application/octet-stream', 'User-Agent': `GewuDB/${version}` }
    })
    if (!res.ok) throw new Error(bi(`下载失败：HTTP ${res.status}`, `Download failed: HTTP ${res.status}`))
    if (!res.body) throw new Error(bi('下载失败：服务器没有返回内容', 'Download failed: empty response'))

    const total = Number(res.headers.get('content-length')) || 0
    state.total = total
    writer = createWriteStream(part)
    const reader = res.body.getReader()
    // 边下载边算 SHA-256，完成后与清单声明比对；不一致说明包被篡改/传输出错，删掉半成品拒绝安装
    const hash = createHash('sha256')
    let loaded = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      if (!writer.write(value)) await once(writer, 'drain')
      loaded += value.byteLength
      state.loaded = loaded
      state.percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null
      emit()
    }
    writer.end()
    await once(writer, 'finish')
    writer = null
    const expected = (expectedSha256 || '').trim().toLowerCase()
    if (expected) {
      const actual = hash.digest('hex')
      if (actual !== expected) {
        log.error('update:download', `sha256 mismatch: actual=${actual} expected=${expected} url=${targetUrl.href}`)
        throw new Error(bi('安装包完整性校验失败（SHA-256 不一致），已停止更新。请稍后重试或到官网手动下载。', 'Installer integrity check failed (SHA-256 mismatch); update aborted. Retry later or download manually.'))
      }
      log.info('update:download', `sha256 verified: ${actual}`)
    }
    await rename(part, target)

    const prev = readRecord()
    state = { status: 'done', version, path: target, loaded, total, percent: 100, sha256: expected || undefined }
    // 落盘完成记录：重启后据此恢复「已下载待安装」，不再重复提示下载同一版本
    writeRecord({ version, path: target, size: loaded, sha256: expected || undefined, savedAt: Date.now() })
    // 之前下过旧版本安装包（本次换了新版本）：顺手清理，避免下载目录堆积
    if (prev && resolve(prev.path) !== resolve(target)) removeInstallerQuietly(prev.path)
    emit()
    return target
  } catch (e: any) {
    try { await unlink(part) } catch { /* 半成品可能还没创建 */ }
    const canceled = !timedOut && (controller?.signal.aborted || e?.name === 'AbortError')
    const message = timedOut
      ? bi('下载超时（10 分钟），请重试或手动下载', 'Download timed out (10 min). Retry or download manually')
      : errorText(e)
    state = {
      status: canceled ? 'canceled' : 'error',
      version,
      loaded: state.loaded,
      total: state.total,
      percent: null,
      error: canceled ? undefined : message
    }
    emit()
    if (canceled) {
      const err = new Error(bi('下载已取消', 'Download canceled'))
      err.name = 'CanceledError'
      throw err
    }
    throw e
  } finally {
    writer?.destroy()
    if (timeout) clearTimeout(timeout)
    timeout = null
    controller = null
  }
}

/**
 * 下载安装包（带备源容错）：主源失败自动换备源重试一次，备源按它自己的 SHA-256 校验；
 * 用户主动取消不换源。两个源都失败时抛备源的错误（主源错误记日志）。
 */
export async function startUpdateDownload(
  url: string, version: string, fileName?: string, expectedSha256?: string,
  altUrl?: string, altSha256?: string
): Promise<string> {
  try {
    return await downloadOnce(url, version, fileName, expectedSha256)
  } catch (e: any) {
    if (!altUrl || altUrl === url || e?.name === 'CanceledError') throw e
    log.warn('update:download', `primary source failed (${e?.message || e}), retrying with fallback source`)
    return downloadOnce(altUrl, version, fileName, altSha256)
  }
}

// 启动即恢复上次下载完成的更新包状态，并顺手清理已安装/过期版本的旧安装包记录
restoreDownloadState()
