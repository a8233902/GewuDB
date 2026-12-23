import { useStore } from '../store/useStore'
import { tPlain } from '../i18n'

type ClipboardBridge = {
  clipboard?: {
    readText?: () => Promise<string>
    writeText?: (text: string) => Promise<void>
  }
}
const bridge = () => (window.api as unknown as ClipboardBridge | undefined)?.clipboard

/**
 * 应用内剪贴板兜底：最近一次由本应用发起的复制文本。
 *
 * 系统剪贴板被远程桌面 / 输入法 / 剪贴板管理工具占用时，navigator.clipboard 的
 * 写入会 reject、读取会得到空串（或主进程读到的也是空），表现就是「Ctrl+C 复制不上、
 * 选中多格后 Ctrl+V 没反应」。网格内「复制一个值 → 选中多个单元格 → Ctrl+V」是高频操作，
 * 所以这里保留最后一次复制文本，系统剪贴板读不到时用它兜底，保证软件内复制粘贴可用。
 */
let lastInternalText = ''
let lastInternalAt = 0
/** 应用内兜底的有效期：太早的复制不要拿来误粘，超过时限按「剪贴板为空」处理 */
const INTERNAL_TTL_MS = 10 * 60 * 1000

/** 最近一次由本应用复制的文本（只读，供诊断/测试） */
export const internalClipboardText = (): string => lastInternalText

/**
 * 写系统剪贴板：主进程 Electron clipboard 优先（同步写系统剪贴板，不依赖页面焦点），
 * 主进程接口不可用或失败时退回 Web Clipboard API。无论走哪条都先记入应用内兜底。
 */
export async function writeClipboardText(text: string): Promise<boolean> {
  lastInternalText = text
  lastInternalAt = Date.now()
  const b = bridge()
  if (typeof b?.writeText === 'function') {
    try {
      await b.writeText(text)
      return true
    } catch { /* 主进程写失败 → 退回 Web Clipboard */ }
  }
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * 读系统剪贴板纯文本：主进程 Electron clipboard 优先 → Web Clipboard → 应用内上次复制兜底。
 * 前两者都拿不到（空串/异常）才回退，避免外部复制的新值被旧值覆盖；
 * internal=true 表示读到的是应用内兜底内容（系统剪贴板此刻不可用）。
 */
export async function readClipboardText(): Promise<{ text: string | null; internal: boolean }> {
  const b = bridge()
  if (typeof b?.readText === 'function') {
    try {
      const s = await b.readText()
      if (s) return { text: s, internal: false }
    } catch { /* 主进程读失败 → 退回 Web Clipboard */ }
  }
  try {
    const s = await navigator.clipboard.readText()
    if (s) return { text: s, internal: false }
  } catch { /* 页面未聚焦/权限拒绝 → 应用内兜底 */ }
  if (lastInternalText && Date.now() - lastInternalAt < INTERNAL_TTL_MS) return { text: lastInternalText, internal: true }
  return { text: null, internal: false }
}

/**
 * 统一的剪贴板写入（所有复制入口都走这里）。
 *
 * 系统剪贴板被别的程序占住时（远程桌面、输入法、截图工具、部分安全软件），
 * 写入会失败。成功/失败都在同一条状态栏提示上收口。
 */
export async function copyToClipboard(
  text: string,
  okLabel?: string,
  kind: 'ok' | 'info' = 'ok'
): Promise<boolean> {
  const ok = await writeClipboardText(text)
  if (ok) {
    useStore.getState().toast(okLabel || tPlain('已复制'), kind)
    return true
  }
  useStore.getState().toast(tPlain('复制失败：剪贴板被其它程序占用，请重试'), 'err')
  return false
}
