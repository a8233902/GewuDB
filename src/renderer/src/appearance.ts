import type { AppSettings } from '@shared/types'

/**
 * 外观应用层：把「选项 → 外观」里的偏好写到 <html> 的属性与 CSS 变量上。
 * 纯展示，不触碰任何业务逻辑——切主题/换色/调密度只改样式。
 */

const SYSTEM_QUERY = '(prefers-color-scheme: dark)'

/** 解析实际生效的明暗（system → 跟随系统） */
export function resolveTheme(theme: AppSettings['theme']): 'dark' | 'light' {
  if (theme === 'light' || theme === 'dark') return theme
  return window.matchMedia?.(SYSTEM_QUERY).matches ? 'dark' : 'light'
}

/** 当前生效的主题（供 CodeMirror 等需要的组件使用） */
export function effectiveTheme(s: AppSettings): 'dark' | 'light' {
  return resolveTheme(s.theme || 'dark')
}

/**
 * 应用全部外观设置。settings 中缺省项按默认值处理，
 * 因此可以在设置还没加载完时先调用一次。
 */
/** 界面字体：空串表示系统默认（样式表里定义的 --sans） */
const DEFAULT_SANS = `'Inter', 'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif`

/**
 * SQL 编辑器默认字体与六色（深色）。
 * 字号从 Navicat 的 10px 上调到 13px：10px 在 1080p/2K 屏下过小，
 * 是本工具「文字看不清」的首要来源；用户仍可在选项里调回 10。
 */
export const NAVICAT_EDITOR_FONT = '"Consolas"'
export const NAVICAT_EDITOR_FONT_SIZE = 13
export const NAVICAT_EDITOR_COLORS: NonNullable<AppSettings['editorColors']> = {
  normal: '#f0f0f0', keyword: '#79c4f0', string: '#ff6a88',
  number: '#aaff6a', comment: '#707070', background: '#282828'
}

export function applyAppearance(s: Partial<AppSettings>): void {
  const root = document.documentElement
  root.setAttribute('data-theme', resolveTheme((s.theme as any) || 'dark'))
  root.setAttribute('data-accent', s.accent || 'blue')
  root.setAttribute('data-palette', s.palette || 'pearl')
  root.setAttribute('data-radius', s.radius || 'default')
  root.setAttribute('data-density', s.density || 'default')
  root.setAttribute('data-select', s.selectStyle || 'soft')
  root.setAttribute('data-font-smoothing', s.fontSmoothing === false ? 'off' : 'on')
  root.setAttribute('data-motion', s.motion === false ? 'off' : 'on')
  root.setAttribute('lang', s.language || 'zh')

  // 界面字体：写回 --sans，等宽（--mono）保持不变
  root.style.setProperty('--sans', s.uiFont ? `${s.uiFont}, ${DEFAULT_SANS}` : DEFAULT_SANS)

  // SQL 编辑器字体 / 字号（Navicat 默认 Consolas 10）
  const ef = s.editorFontFamily || NAVICAT_EDITOR_FONT
  root.style.setProperty('--sql-font', `${ef}, 'Cascadia Mono', 'JetBrains Mono', Consolas, monospace`)
  root.style.setProperty('--sql-font-size', `${s.editorFontSize || NAVICAT_EDITOR_FONT_SIZE}px`)

  // SQL 六色：只覆盖用户显式设置的项，其余沿用明/暗主题的 CSS 默认值
  const ec = s.editorColors || {}
  const colorVars: Array<[keyof typeof ec, string]> = [
    ['normal', '--sql-fg'], ['keyword', '--sql-keyword'], ['string', '--sql-string'],
    ['number', '--sql-number'], ['comment', '--sql-comment'], ['background', '--sql-bg']
  ]
  for (const [key, cssVar] of colorVars) {
    if (ec[key]) root.style.setProperty(cssVar, ec[key] as string)
    else root.style.removeProperty(cssVar)
  }

  // 界面缩放：用 zoom，整数倍不会让字体发虚
  const scale = typeof s.uiScale === 'number' && s.uiScale > 0 ? s.uiScale : 1
  ;(root.style as any).zoom = scale === 1 ? '' : String(scale)
}

/** 监听系统明暗切换：仅当设置为「跟随系统」时回调 */
export function watchSystemTheme(onChange: () => void): () => void {
  const mq = window.matchMedia?.(SYSTEM_QUERY)
  if (!mq) return () => {}
  const handler = () => onChange()
  mq.addEventListener('change', handler)
  return () => mq.removeEventListener('change', handler)
}
