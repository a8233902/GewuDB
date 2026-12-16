import { app, webContents } from 'electron'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, rename, unlink, access } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { bi } from '../../shared/i18n'
import type { UpdateDownloadState } from '../../shared/types'

/**
 * 更新包后台下载（参考 dbx 的「后台下载 / 取消下载 / 进度条」交互）。
 *
 * 设计要点：
 * - 单任务：同时只允许一个下载，取消时 abort 当前请求；
 * - 进度通过 `update:download-progress` 推送给所有窗口，关掉弹窗也继续下载；
 * - 先写 `<目标>.part`，完成后 rename，半成品不会伪装成安装包；
 * - 文件名只取 basename 并清洗，目标固定在系统下载目录，避免路径穿越；
 * - 下载错误文案走 bi() 双语编码，渲染层用 m() 解码。
 */

const PROGRESS_CHANNEL = 'update:download-progress'
const TIMEOUT_MS = 10 * 60 * 1000

let state: UpdateDownloadState = { status: 'idle' }
let controller: AbortController | null = null
let timeout: NodeJS.Timeout | null = null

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

/** 当前下载状态（渲染层重新打开弹窗时恢复进度 / 完成态） */
export function downloadState(): UpdateDownloadState {
  return { ...state }
}

/** 取消正在进行的下载；非下载中调用无副作用 */
export function cancelUpdateDownload(): void {
  if (state.status !== 'downloading') return
  controller?.abort()
}

/** 校验路径必须是本服务下载完成的文件，防止渲染层传任意路径给 shell */
export function isDownloadedFile(p: string): boolean {
  if (!p || state.status !== 'done' || !state.path) return false
  return resolve(p) === resolve(state.path)
}

/**
 * 下载安装包，完成后返回本地路径；进度经事件推送。
 * 取消时抛出 name='CanceledError' 的错误，渲染层据此静默回到初始态。
 */
export async function startUpdateDownload(url: string, version: string, fileName?: string): Promise<string> {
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
    let loaded = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!writer.write(value)) await once(writer, 'drain')
      loaded += value.byteLength
      state.loaded = loaded
      state.percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null
      emit()
    }
    writer.end()
    await once(writer, 'finish')
    writer = null
    await rename(part, target)

    state = { status: 'done', version, path: target, loaded, total, percent: 100 }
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
