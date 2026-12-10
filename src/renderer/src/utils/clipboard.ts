import { useStore } from '../store/useStore'
import { tPlain } from '../i18n'

/**
 * 统一的剪贴板写入。
 *
 * 系统剪贴板被别的程序占住时（远程桌面、输入法、截图工具、部分安全软件），
 * `navigator.clipboard.writeText` 会 reject。所有复制入口都走这里：
 * 成功/失败都在同一条状态栏提示上收口。
 * 不做 execCommand 降级：Electron 里写失败通常是系统级占用，降级也一样失败，
 * 反而会把「写得进去」的假象再放大一次。
 */
export async function copyToClipboard(
  text: string,
  okLabel?: string,
  kind: 'ok' | 'info' = 'ok'
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    useStore.getState().toast(okLabel || tPlain('已复制'), kind)
    return true
  } catch {
    useStore.getState().toast(tPlain('复制失败：剪贴板被其它程序占用，请重试'), 'err')
    return false
  }
}
