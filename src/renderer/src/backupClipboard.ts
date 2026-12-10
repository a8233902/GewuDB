/**
 * 备份剪贴板 —— 对齐 Navicat 备份窗口的「复制 → 粘贴」。
 *
 * 备份文件本身按 <连接>/<库> 分目录存放，所以「跨库复制备份」在实现上就是把
 * 源库目录下的 .nb3 复制到目标库目录，目标库的备份列表随即可见、可还原。
 * 剪贴板只保存来源坐标（连接 / 库 / 文件名），真正的文件复制在主进程完成。
 *
 * 用模块级单例 + 自定义事件，保证同一次会话里多个备份标签页、左侧对象树
 * 之间共享同一份剪贴板内容。
 */
export interface BackupClipboardItem {
  connId: string
  db: string
  name: string
  /** 展示用连接名，便于提示“已复制自 xxx” */
  connName?: string
}

const EVT = 'gewudb:backup-clipboard-changed'
let current: BackupClipboardItem | null = null

export function getBackupClipboard(): BackupClipboardItem | null {
  return current
}

export function setBackupClipboard(item: BackupClipboardItem | null): void {
  current = item
  window.dispatchEvent(new CustomEvent(EVT, { detail: item }))
}

/** 订阅剪贴板变化，返回取消订阅函数 */
export function onBackupClipboardChange(fn: (item: BackupClipboardItem | null) => void): () => void {
  const h = () => fn(current)
  window.addEventListener(EVT, h)
  return () => window.removeEventListener(EVT, h)
}
