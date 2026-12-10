/**
 * 快捷键定义与解析（对齐 DBX 的「快捷键」设置页）
 *
 * - 组合键统一写成 `Ctrl+Shift+N` / `F5` / `Ctrl+,` 这样的字符串；
 * - 设置里只存「与默认值不同」的覆盖项，缺失的键回落到默认值；
 * - 空串表示该命令不绑定（DBX 里也是「未绑定」语义）。
 */

export type ShortcutGroup = 'file' | 'edit' | 'query' | 'view' | 'tools' | 'window'

export interface ShortcutDef {
  id: string
  /** 中文原文即 i18n key */
  label: string
  group: ShortcutGroup
  def: string
}

export const SHORTCUT_GROUPS: Array<{ id: ShortcutGroup; label: string }> = [
  { id: 'file', label: '文件' },
  { id: 'edit', label: '编辑' },
  { id: 'query', label: '查询' },
  { id: 'view', label: '视图' },
  { id: 'tools', label: '工具' },
  { id: 'window', label: '窗口' }
]

/** 命令表：id 稳定，供 keydown 分发与设置页共用 */
export const SHORTCUT_DEFS: ShortcutDef[] = [
  { id: 'newConnection', label: '新建连接', group: 'file', def: 'Ctrl+Shift+N' },
  { id: 'newQuery', label: '新建查询', group: 'file', def: 'Ctrl+N' },
  { id: 'save', label: '保存查询', group: 'file', def: 'Ctrl+S' },
  { id: 'saveAs', label: '查询另存为', group: 'file', def: 'Ctrl+Shift+S' },
  { id: 'closeTab', label: '关闭标签', group: 'file', def: 'Ctrl+W' },
  { id: 'closeDialog', label: '关闭对话框', group: 'file', def: 'Esc' },
  { id: 'importWizard', label: '导入向导', group: 'file', def: 'Ctrl+I' },
  { id: 'exportWizard', label: '导出向导', group: 'file', def: 'Ctrl+E' },

  { id: 'find', label: '查找', group: 'edit', def: 'Ctrl+F' },
  { id: 'findNext', label: '查找下一个', group: 'edit', def: 'F3' },
  { id: 'replace', label: '替换', group: 'edit', def: 'Ctrl+H' },
  { id: 'gotoRecord', label: '前往记录', group: 'edit', def: 'Ctrl+G' },

  { id: 'runQuery', label: '运行查询', group: 'query', def: 'Ctrl+R' },
  { id: 'runAll', label: '执行全部', group: 'query', def: 'Ctrl+Shift+Enter' },
  { id: 'stopQuery', label: '停止查询', group: 'query', def: 'Ctrl+T' },

  { id: 'refreshTree', label: '刷新对象树', group: 'view', def: 'F5' },
  { id: 'toggleSidebar', label: '显示/隐藏侧边栏', group: 'view', def: 'Ctrl+B' },
  { id: 'alwaysOnTop', label: '窗口置顶', group: 'view', def: '' },

  { id: 'console', label: '命令列界面', group: 'tools', def: 'F6' },
  { id: 'history', label: '历史日志', group: 'tools', def: 'Ctrl+L' },
  { id: 'options', label: '选项', group: 'tools', def: 'Ctrl+,' },

  { id: 'nextTab', label: '下一个标签', group: 'window', def: 'Ctrl+Tab' },
  { id: 'prevTab', label: '上一个标签', group: 'window', def: 'Ctrl+Shift+Tab' }
]

/** 默认绑定表（只含默认值非空的命令） */
export const DEFAULT_SHORTCUTS: Record<string, string> = SHORTCUT_DEFS.reduce((acc, d) => {
  if (d.def) acc[d.id] = d.def
  return acc
}, {} as Record<string, string>)

/** 合并用户覆盖项：空串是「取消绑定」，不能被默认值覆盖 */
export function resolveShortcuts(overrides?: Record<string, string> | null): Record<string, string> {
  const out: Record<string, string> = { ...DEFAULT_SHORTCUTS }
  for (const [id, combo] of Object.entries(overrides || {})) {
    if (typeof combo === 'string') out[id] = combo
  }
  return out
}

/** 组合键的规范化顺序：Ctrl+Alt+Shift+Key */
type Parsed = { ctrl: boolean; alt: boolean; shift: boolean; key: string }

const KEY_ALIAS: Record<string, string> = {
  ' ': 'Space',
  Spacebar: 'Space',
  Esc: 'Escape',
  Del: 'Delete',
  Return: 'Enter',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight'
}

const normKey = (k: string): string => {
  const alias = KEY_ALIAS[k] || k
  if (alias.length === 1) return alias.toUpperCase()
  return alias
}

export function parseCombo(combo: string): Parsed | null {
  const text = (combo || '').trim()
  if (!text) return null
  const parts = text.split('+').map(s => s.trim()).filter(Boolean)
  if (!parts.length) return null
  const out: Parsed = { ctrl: false, alt: false, shift: false, key: '' }
  for (const p of parts) {
    const low = p.toLowerCase()
    if (low === 'ctrl' || low === 'control' || low === 'cmdorctrl' || low === 'mod') out.ctrl = true
    else if (low === 'alt' || low === 'option') out.alt = true
    else if (low === 'shift') out.shift = true
    else out.key = normKey(p)
  }
  if (!out.key) return null
  return out
}

/** 事件 → 组合键字符串（录入与匹配共用同一套规则） */
export function comboFromEvent(e: KeyboardEvent): string {
  const mods: string[] = []
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl')
  if (e.altKey) mods.push('Alt')
  if (e.shiftKey) mods.push('Shift')
  const key = normKey(e.key)
  // 纯修饰键不构成组合
  if (['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Dead'].includes(key)) return ''
  mods.push(key)
  return mods.join('+')
}

/** 事件是否命中所绑定的组合键（大小写、Ctrl/Meta 均做归一） */
export function matchCombo(e: KeyboardEvent, combo: string): boolean {
  const p = parseCombo(combo)
  if (!p) return false
  const ctrl = e.ctrlKey || e.metaKey
  if (!!p.ctrl !== ctrl || !!p.alt !== e.altKey || !!p.shift !== e.shiftKey) return false
  return p.key === normKey(e.key)
}

/** 展示用别名：与 Navicat 一致的短文案（内部仍用标准键名匹配） */
const LABEL_ALIAS: Record<string, string> = {
  Escape: 'Esc', Delete: 'Del', Space: 'Space', Enter: 'Enter',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right'
}

/** 展示用：mac 风格可自行替换，这里统一用 Ctrl 文案 */
export function comboLabel(combo: string): string {
  const p = parseCombo(combo)
  if (!p) return ''
  const parts: string[] = []
  if (p.ctrl) parts.push('Ctrl')
  if (p.alt) parts.push('Alt')
  if (p.shift) parts.push('Shift')
  parts.push(LABEL_ALIAS[p.key] || p.key)
  return parts.join(' + ')
}

/** 冲突检测：返回 commandId → 与之冲突的 commandId 列表 */
export function findConflicts(map: Record<string, string>): Record<string, string[]> {
  const byCombo = new Map<string, string[]>()
  for (const [id, combo] of Object.entries(map)) {
    const p = parseCombo(combo)
    if (!p) continue
    const key = [p.ctrl, p.alt, p.shift, p.key].join('|')
    const list = byCombo.get(key) || []
    list.push(id)
    byCombo.set(key, list)
  }
  const out: Record<string, string[]> = {}
  for (const list of byCombo.values()) {
    if (list.length < 2) continue
    for (const id of list) out[id] = list.filter(x => x !== id)
  }
  return out
}
