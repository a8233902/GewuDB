/**
 * 第三部分批次5（布局可发现性）纯逻辑：
 * UX-31 info-pane 尺寸/窄窗收起、UX-35 连接表单校验、
 * UX-38 界面缩放档位、UX-30 对象树 type-ahead。
 * 抽成纯函数便于回归测试，渲染层只做接线。
 */

/** UX-38：界面缩放只给 100/125/150 三档（非整数倍 zoom 让字体发虚） */
export const UI_SCALES = [1, 1.25, 1.5] as const

/** 旧设置里的 90%/110% 就近归到合法档位，避免下拉框出现无选项的空值 */
export function normalizeUiScale(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 1
  let best: number = UI_SCALES[0]
  for (const s of UI_SCALES) if (Math.abs(s - n) < Math.abs(best - n)) best = s
  return best
}

/** UX-31：右侧「对象信息」窗格可拖宽范围与默认宽 */
export const INFO_PANE_MIN = 240
export const INFO_PANE_MAX = 520
export const INFO_PANE_DEFAULT = 322
/** 窗口窄于此宽度时 info-pane 自动收起（不改用户记忆的开关，变宽后恢复） */
export const INFO_PANE_AUTO_COLLAPSE_W = 1200

export function clampInfoWidth(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : INFO_PANE_DEFAULT
  return Math.max(INFO_PANE_MIN, Math.min(INFO_PANE_MAX, n))
}

export function shouldAutoCollapseInfo(windowWidth: number): boolean {
  return Number.isFinite(windowWidth) && windowWidth > 0 && windowWidth < INFO_PANE_AUTO_COLLAPSE_W
}

/** UX-35：连接表单可定位的字段（与 ConnectionDialog 的 data-field 一一对应） */
export type ConnField = 'name' | 'host' | 'port' | 'user' | 'database' | 'sshHost' | 'sshUser' | 'httpUrl'

export interface ConnLike {
  name?: string
  type?: string
  host?: string
  port?: number
  user?: string
  database?: string
  ssh?: { enabled?: boolean; host?: string; user?: string } | null
  http?: { enabled?: boolean; url?: string } | null
}

/**
 * 连接表单校验：返回 字段 → 错误文案键（中文原文，走 i18n t()）。
 * 星标一致性以此为准：凡这里判必填的字段，表单标签都带 *。
 * - 名称恒必填；SQLite 必填文件路径（database）
 * - 其余类型主机/端口必填；用户名仅 MongoDB/Redis 可选（与标签「用户名（可选）」一致）
 * - SSH/HTTP 隧道启用后，其主机/用户、代理地址必填，代理地址须为 http(s)://
 */
export function validateConnection(cfg: ConnLike): Partial<Record<ConnField, string>> {
  const errs: Partial<Record<ConnField, string>> = {}
  if (!String(cfg.name || '').trim()) errs.name = '请填写连接名称'
  if (cfg.type === 'sqlite') {
    if (!String(cfg.database || '').trim()) errs.database = '请选择 SQLite 数据库文件'
  } else {
    if (!String(cfg.host || '').trim()) errs.host = '请填写主机 / 地址'
    const port = Number(cfg.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) errs.port = '端口须为 1–65535 的整数'
    if (cfg.type !== 'mongodb' && cfg.type !== 'redis' && !String(cfg.user || '').trim()) {
      errs.user = '请填写用户名'
    }
  }
  if (cfg.ssh?.enabled) {
    if (!String(cfg.ssh.host || '').trim()) errs.sshHost = '请填写 SSH 主机'
    if (!String(cfg.ssh.user || '').trim()) errs.sshUser = '请填写 SSH 用户'
  }
  if (cfg.http?.enabled) {
    const url = String(cfg.http.url || '').trim()
    if (!url) errs.httpUrl = '请填写代理地址'
    else if (!/^https?:\/\/.+/i.test(url)) errs.httpUrl = '代理地址须以 http:// 或 https:// 开头'
  }
  return errs
}

/** 校验错误属于哪个页签（定位时先切页签再聚焦字段） */
export function connFieldTab(field: ConnField): 'general' | 'ssh' | 'http' {
  if (field === 'sshHost' || field === 'sshUser') return 'ssh'
  if (field === 'httpUrl') return 'http'
  return 'general'
}

/**
 * UX-30 type-ahead：在可见行标签里找下一个以 query 开头的行（大小写不敏感），
 * 从 current+1 起环绕一圈；无命中返回 -1。重复敲同一字母即逐个轮换同首字母行。
 */
export function typeAheadIndex(labels: string[], current: number, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q || !labels.length) return -1
  for (let step = 1; step <= labels.length; step++) {
    const i = (current + step) % labels.length
    if (labels[i].toLowerCase().startsWith(q)) return i
  }
  return -1
}
