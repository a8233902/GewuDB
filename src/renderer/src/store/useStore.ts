import { create } from 'zustand'
import { tr, normLang } from '@shared/i18n'
import type { ConnectionConfig, DbObject, TableMeta, AppSettings, QueryResult, JobProgress } from '@shared/types'
import { friendlyToastText } from '@shared/friendlyError'
import { clampInfoWidth, INFO_PANE_DEFAULT } from '@shared/uxLayout'

export type Tab = {
  id: string
  kind: 'query' | 'table' | 'backup' | 'objects' | 'history'
  title: string
  connId: string
  database?: string
  table?: string
  sql?: string
  /** kind='objects' 时表示对象分类（table / view / function …） */
  category?: string
  /** kind='backup' 时表示要预选的备份文件名（从左侧树点具体备份进入） */
  file?: string
  /** 预选文件的变更令牌：同一个文件被再次点击时也要重新选中 */
  fileToken?: number
  /** 查询标签对应的已保存查询 id；空 = 尚未保存的新查询 */
  queryId?: string
  /** 上次保存进库的 SQL 正文：与当前 sql 不同即「有未保存修改」，标签名前加 * */
  savedSql?: string
  /** LRU keep-alive 卸载前的查询结果快照（仅小结果集缓存，避免大结果集内存翻倍） */
  cachedResult?: QueryResult
}

/** 后台任务（UX-19）：向导/转储关窗后在状态栏留胶囊，点击重开进度窗 */
export type BackgroundJob = {
  jobId: string
  title: string
  source: 'dump' | 'wizard'
  wizardKind?: string
  progress: JobProgress | null
}

type StatusInfo = {
  sql?: string
  durationMs?: number
  rowCount?: number
  recordPos?: string
  message?: string
  /** 查询窗口专用：底部状态栏换成那一条（SQL / 只读 / 运行时间 / 第 N 条记录 / 分页 / 导航） */
  mode?: 'query'
  readOnly?: boolean
  /** 只读的具体原因（鼠标悬停在状态栏「只读」上时显示，说明为什么不能改） */
  roWhy?: string
  running?: boolean
  /** 查询结果分页（底部状态栏右侧）：当前页 / 每页条数（=配置 pageSize）/ 总页数（真实总数未知时 undefined，不冒充） */
  page?: number
  pageSize?: number
  pageCount?: number
  /** 取页 / COUNT 中：状态栏分页控件禁用，防重复点击 */
  pageBusy?: boolean
  canPrev?: boolean
  canNext?: boolean
  canLast?: boolean
  pending?: number
}

type State = {
  connections: ConnectionConfig[]
  connectedIds: string[]
  expanded: Set<string>
  /** 一键折叠：清空所有已展开节点 */
  collapseAllNodes: () => void
  tree: Record<string, DbObject[]>        // key: connId::database ('' = root databases)
  tableMeta: Record<string, TableMeta>    // key: connId::db::table
  openedDbs: string[]                     // 打开的数据库 key = connId::db（会话级）
  tabs: Tab[]
  activeTab: string | null
  /** 左侧树当前选中的节点（点「新建查询」时用它预选连接 / 数据库） */
  treeSel: { connId: string; db: string } | null
  /**
   * 对象列表当前选中的对象（connId/db/category/name 四元组）。
   * 树里单击/双击对象时同步写入，避免从树打开表标签、再切回「表列表」时顶部「设计」按钮灰掉。
   */
  objectSel: { connId: string; db: string; category: string; name: string } | null
  setObjectSel: (v: State['objectSel']) => void
  settings: AppSettings
  /** 设置已从主进程载入（区分启动载入与之后在选项里改设置） */
  settingsLoaded: boolean
  markSettingsLoaded: () => void
  /** UX-31：右侧「对象信息」可折叠（默认收起保通栏，点「属性」才开）+ 拖宽记忆 */
  infoOpen: boolean
  infoWidth: number
  setInfoOpen: (open: boolean) => void
  setInfoWidth: (w: number) => void
  infoTarget: { connId: string; database: string; table: string } | null
  /** 会话级界面状态（不写入设置文件） */
  sidebarOpen: boolean
  toolbarOpen: boolean
  statusBarOpen: boolean
  findBarOpen: boolean
  alwaysOnTop: boolean
  treeRefreshToken: number
  /** 最近一次 refreshTree 的范围：有值表示只失效某个库（db 为空则只刷该连接的库列表） */
  treeRefreshScope: { connId: string; db?: string } | null
  connectionDialog: { open: boolean; cfg?: ConnectionConfig } | null
  /** 状态栏信息（非标签页的全局落点；查询/表数据标签走 statusByTab 隔离） */
  statusInfo: StatusInfo
  /**
   * 按标签隔离的状态栏（组D 10）：每个查询/表标签只写自己那份，
   * 底部状态栏只读当前激活标签的那份。慢标签在后台跑完不会再覆盖
   * 当前标签的运行时间/SQL/行数，切回慢标签时看到的也是它自己的结果。
   */
  statusByTab: Record<string, StatusInfo>
  setStatusInfo: (p: Partial<StatusInfo> & { tabId?: string }) => void
  /** 格式命令通道（大写/小写/注释…） */
  formatCmd: { cmd: string; token: number; tabId: string } | null
  requestFormat: (cmd: string, tabId?: string) => void
  clearFormatCmd: () => void
  /** 收藏夹（本地保存的 SQL） */
  favorites: Array<{ name: string; sql: string; at: number }>
  addFavorite: (name: string, sql: string) => void
  removeFavorite: (at: number) => void
  clearFavorites: () => void
  /** 请求向当前查询编辑器插入文本（片段面板用） */
  pendingInsert: { tabId: string; text: string; token: number } | null
  requestInsert: (text: string, tabId?: string) => void
  clearPendingInsert: () => void
  /** toast 的唯一文本落点：状态栏一行（所有类别，不弹右下角浮层） */
  notice: { text: string; kind: 'ok' | 'err' | 'info'; id: number; at: number; detail?: string } | null
  /** 后台任务胶囊（UX-19） */
  backgroundJobs: BackgroundJob[]
  upsertBackgroundJob: (j: BackgroundJob) => void
  updateBackgroundJobProgress: (p: JobProgress) => void
  dismissBackgroundJob: (jobId: string) => void
  jobReopen: { jobId: string; token: number } | null
  requestJobReopen: (jobId: string) => void
  clearJobReopen: () => void
  // actions
  setConnections: (c: ConnectionConfig[]) => void
  setConnectedIds: (ids: string[]) => void
  toggleExpanded: (k: string) => void
  setTree: (k: string, v: DbObject[]) => void
  clearTree: (connId: string) => void
  setTableMeta: (k: string, v: TableMeta) => void
  /** DDL 后清掉全部表元数据缓存（M3：不再用旧结构编辑） */
  clearTableMeta: () => void
  toggleDbOpen: (key: string) => void
  clearOpenedDbs: (connId?: string) => void
  addTab: (t: Tab) => void
  closeTab: (id: string) => void
  /** 关闭某个连接下的全部标签页 */
  closeTabsOf: (connId: string) => void
  setActiveTab: (id: string) => void
  setTreeSel: (v: State['treeSel']) => void
  updateTab: (id: string, patch: Partial<Tab>) => void
  setTabs: (tabs: Tab[], activeTab?: string | null) => void
  setSettings: (s: AppSettings) => void
  setInfo: (open: boolean, target?: State['infoTarget']) => void
  setSidebar: (open: boolean) => void
  setToolbar: (open: boolean) => void
  setStatusBar: (open: boolean) => void
  setFindBar: (open: boolean) => void
  /**
   * 窗口内查找：只高亮 SQL 编辑框与结果网格两处。
   * 不能再用 Chromium 的 findInPage —— 它是整页查找，侧栏/状态栏里同样的字也会被涂黄，
   * 而且清空关键字后高亮还在（stopFindInPage 没被调用时就会残留）。
   */
  find: { query: string; seq: number; grid: number; editor: number }
  setFindQuery: (q: string) => void
  findNext: () => void
  setFindHits: (where: 'grid' | 'editor', n: number) => void
  closeFind: () => void
  setAlwaysOnTop: (flag: boolean) => void
  refreshTree: (scope?: { connId: string; db?: string } | null) => void
  setConnectionDialog: (v: State['connectionDialog']) => void
  closeAllTabs: () => void
  toast: (text: string, kind?: 'ok' | 'err' | 'info', opts?: { detail?: string; important?: boolean }) => void
}

export const useStore = create<State>((set) => ({
  connections: [],
  connectedIds: [],
  expanded: new Set<string>(),
  tree: {},
  tableMeta: {},
  openedDbs: [],
  tabs: [],
  activeTab: null,
  treeSel: null,
  objectSel: null,
  settings: {
    theme: 'dark', language: 'zh', maxRows: 100000, maxRowsRev: 2, pageSize: 100, autoComplete: true, showRowNumbers: true,
    minimizeToTray: true, notifyOnFailure: true, autoCheckUpdate: true,
    accent: 'auto', palette: 'pearl', uiFont: '', radius: 'default', density: 'default', uiScale: 1,
    fontSmoothing: true, selectStyle: 'soft', colorTabs: false, motion: true,
    // 「选项 → 编辑器」默认值
    editorLineNumbers: true, editorBracketMatch: true,
    editorSyntaxHighlight: true, editorSyntaxMaxMB: 10, editorWordWrap: true, editorTabSize: 2,
    editorFontFamily: '"Consolas"', editorFontSize: 13.5
  },
  statusInfo: {},
  statusByTab: {},
  pendingInsert: null,
  formatCmd: null,
  favorites: [],
  infoOpen: (() => { try { return localStorage.getItem('gewudb.infoOpen') === '1' } catch { return false } })(),
  infoWidth: (() => { try { return clampInfoWidth(Number(localStorage.getItem('gewudb.infoWidth')) || INFO_PANE_DEFAULT) } catch { return INFO_PANE_DEFAULT } })(),
  infoTarget: null,
  sidebarOpen: true,
  toolbarOpen: true,
  statusBarOpen: true,
  findBarOpen: false,
  alwaysOnTop: false,
  treeRefreshToken: 0,
  treeRefreshScope: null,
  connectionDialog: null,
  notice: null,
  backgroundJobs: [],
  upsertBackgroundJob: j => set(s => ({
    backgroundJobs: s.backgroundJobs.some(x => x.jobId === j.jobId)
      ? s.backgroundJobs.map(x => x.jobId === j.jobId ? { ...x, ...j, progress: j.progress ?? x.progress } : x)
      : [...s.backgroundJobs, j]
  })),
  updateBackgroundJobProgress: p => set(s => (
    s.backgroundJobs.some(x => x.jobId === p.jobId)
      ? { backgroundJobs: s.backgroundJobs.map(x => x.jobId === p.jobId ? { ...x, progress: p } : x) }
      : {}
  )),
  dismissBackgroundJob: jobId => set(s => ({ backgroundJobs: s.backgroundJobs.filter(x => x.jobId !== jobId) })),
  jobReopen: null,
  requestJobReopen: jobId => set({ jobReopen: { jobId, token: Date.now() + Math.random() } }),
  clearJobReopen: () => set({ jobReopen: null }),
  setConnections: connections => set({ connections }),
  setConnectedIds: connectedIds => set({ connectedIds }),
  toggleExpanded: k => set(s => {
    const next = new Set(s.expanded)
    if (next.has(k)) next.delete(k); else next.add(k)
    return { expanded: next }
  }),
  collapseAllNodes: () => set({ expanded: new Set<string>() }),
  setTree: (k, v) => set(s => {
    const tree = { ...s.tree, [k]: v }
    const keys = Object.keys(tree)
    if (keys.length > 500) for (const old of keys.slice(0, keys.length - 500)) delete tree[old]
    return { tree }
  }),
  clearTree: connId => set(s => {
    const prefix = `${connId}::`
    const tree: Record<string, DbObject[]> = {}
    for (const [k, v] of Object.entries(s.tree)) if (!k.startsWith(prefix)) tree[k] = v
    return { tree }
  }),
  setTableMeta: (k, v) => set(s => {
    const tableMeta = { ...s.tableMeta, [k]: v }
    // M6：缓存上限 200 张表，淘汰最旧
    const keys = Object.keys(tableMeta)
    if (keys.length > 200) for (const old of keys.slice(0, keys.length - 200)) delete tableMeta[old]
    return { tableMeta }
  }),
  clearTableMeta: () => set({ tableMeta: {} }),
  toggleDbOpen: key => set(s => ({
    openedDbs: s.openedDbs.includes(key) ? s.openedDbs.filter(x => x !== key) : [...s.openedDbs, key]
  })),
  clearOpenedDbs: connId => set(s => ({
    openedDbs: connId ? s.openedDbs.filter(x => !x.startsWith(`${connId}::`)) : []
  })),
  addTab: t => set(s => {
    // 切换活动标签时关掉查找条，避免它滞留在其它类型的窗口里
    const closeFind = s.findBarOpen ? { findBarOpen: false, find: { query: '', seq: 0, grid: 0, editor: 0 } } : {}
    // 同一对象只保留一个标签页（否则同 id 的两个 pane 会同时视为 active，视图叠加错乱）
    const exist = s.tabs.find(x => x.id === t.id)
    if (exist) return { activeTab: exist.id, ...closeFind }
    return { tabs: [...s.tabs, t], activeTab: t.id, ...closeFind }
  }),
  closeTab: id => set(s => {
    // 所有页签都可关闭（包括第一个「表列表 / 视图列表」）；关闭后回到右侧相邻页签
    const idx = s.tabs.findIndex(t => t.id === id)
    if (idx < 0) return {}
    const cur = s.tabs[idx]
    const tabs = s.tabs.filter(t => t.id !== id)
    // 两级标签（连接组）：优先回到同一连接组内的相邻窗口（先右后左），
    // 组内没有其它窗口了再退回全局相邻标签
    const sameConn = (t: Tab) => (t.connId || '') === (cur.connId || '')
    const afterSame = s.tabs.slice(idx + 1).find(t => t.id !== id && sameConn(t))
    const beforeSame = [...s.tabs.slice(0, idx)].reverse().find(sameConn)
    const fallback = (afterSame || beforeSame || tabs[Math.min(idx, tabs.length - 1)])?.id || null
    // 清理该标签关联的临时通道状态
    const pendingInsert = s.pendingInsert?.tabId === id ? null : s.pendingInsert
    const formatCmd = s.formatCmd?.tabId === id ? null : s.formatCmd
    const statusByTab = { ...s.statusByTab }
    delete statusByTab[id]
    return { tabs, activeTab: s.activeTab === id ? fallback : s.activeTab, pendingInsert, formatCmd, statusByTab }
  }),
  // 断开连接时一并关掉该连接下的所有标签页（查询 / 表 / 备份 / 对象列表）。
  // 只保留其它连接的标签；当前激活的标签被关掉时，优先切到原位置右侧的标签，没有再往左找。
  closeTabsOf: connId => set(s => {
    const removed = new Set(s.tabs.filter(t => t.connId === connId).map(t => t.id))
    if (!removed.size) return {}
    const tabs = s.tabs.filter(t => !removed.has(t.id))
    let activeTab = s.activeTab
    if (activeTab && removed.has(activeTab)) {
      const idx = s.tabs.findIndex(t => t.id === activeTab)
      const after = s.tabs.slice(idx + 1).find(t => !removed.has(t.id))
      const before = [...s.tabs.slice(0, idx)].reverse().find(t => !removed.has(t.id))
      activeTab = after?.id || before?.id || null
    }
    const pendingInsert = s.pendingInsert && removed.has(s.pendingInsert.tabId) ? null : s.pendingInsert
    const formatCmd = s.formatCmd && removed.has(s.formatCmd.tabId) ? null : s.formatCmd
    const objectSel = s.objectSel?.connId === connId ? null : s.objectSel
    const statusByTab = Object.fromEntries(Object.entries(s.statusByTab).filter(([k]) => !removed.has(k)))
    return { tabs, activeTab, pendingInsert, formatCmd, objectSel, statusByTab }
  }),
  // 切换/新建标签时关闭查找条：它是查询/表数据窗口的全局横幅，
  // 留在备份、表列表等窗口会像混进了一条查询工具栏
  setActiveTab: activeTab => set(s => ({
    activeTab,
    ...(s.findBarOpen ? { findBarOpen: false, find: { query: '', seq: 0, grid: 0, editor: 0 } } : {})
  })),
  setTreeSel: treeSel => set({ treeSel }),
  setObjectSel: objectSel => set({ objectSel }),
  // 同值 patch 直接返回原 state：编辑器防抖同步/重复上报时不触发整树重渲染（Top12 #4）
  updateTab: (id, patch) => set(s => {
    const cur = s.tabs.find(t => t.id === id)
    if (!cur) return s
    if (Object.entries(patch).every(([k, v]) => (cur as any)[k] === v)) return s
    return { tabs: s.tabs.map(t => t.id === id ? { ...t, ...patch } : t) }
  }),
  setTabs: (tabs, activeTab) => set(s => {
    // 会话恢复时可能带入重复 id 的标签（历史会话），按 id 去重后再挂载，避免多个同 id pane 同时 active
    const seen = new Set<string>()
    const uniq = tabs.filter(t => (seen.has(t.id) ? false : (seen.add(t.id), true)))
    const active = activeTab && uniq.some(t => t.id === activeTab) ? activeTab : (uniq[uniq.length - 1]?.id || null)
    // 只清掉已不存在标签的状态（「关闭其它」只关当前连接组内窗口，其它组保留的标签状态不能丢）
    const alive = new Set(uniq.map(t => t.id))
    const statusByTab = Object.fromEntries(Object.entries(s.statusByTab).filter(([k]) => alive.has(k)))
    return { tabs: uniq, activeTab: active, statusByTab }
  }),
  settingsLoaded: false,
  markSettingsLoaded: () => set(s => (s.settingsLoaded ? s : { settingsLoaded: true })),
  setSettings: settings => set({ settings }),
  // UX-31：选中/打开对象只更新信息窗格的目标，不再强行展开（默认通栏）；
  // 显式点「属性」走 setInfoOpen(true)，开关与宽度都记忆。
  setInfo: (_open, infoTarget) => set(s => ({ infoTarget: infoTarget || s.infoTarget })),
  setInfoOpen: infoOpen => { try { localStorage.setItem('gewudb.infoOpen', infoOpen ? '1' : '0') } catch { /* ignore */ } set({ infoOpen }) },
  setInfoWidth: w => { const infoWidth = clampInfoWidth(w); try { localStorage.setItem('gewudb.infoWidth', String(infoWidth)) } catch { /* ignore */ } set({ infoWidth }) },
  setSidebar: sidebarOpen => set({ sidebarOpen }),
  setToolbar: toolbarOpen => set({ toolbarOpen }),
  setStatusBar: statusBarOpen => set({ statusBarOpen }),
  setFindBar: findBarOpen => set({ findBarOpen }),
  find: { query: '', seq: 0, grid: 0, editor: 0 },
  setFindQuery: q => set(s => ({ find: { ...s.find, query: q, grid: 0, editor: 0 } })),
  findNext: () => set(s => ({ find: { ...s.find, seq: s.find.seq + 1 } })),
  // 命中数是组件派生出来的，值没变就别 set —— 否则「上报 → 重渲染 → 再上报」会死循环
  setFindHits: (where, n) => set(s => (s.find[where] === n ? s : { find: { ...s.find, [where]: n } })),
  closeFind: () => set({ find: { query: '', seq: 0, grid: 0, editor: 0 } }),
  setAlwaysOnTop: alwaysOnTop => set({ alwaysOnTop }),
  refreshTree: scope => set(s => ({ treeRefreshToken: s.treeRefreshToken + 1, treeRefreshScope: scope ?? null })),
  setConnectionDialog: connectionDialog => set({ connectionDialog }),
  // 关闭全部：清空所有页签（含「表列表」），回到启动首页
  closeAllTabs: () => set(() => ({ tabs: [], activeTab: null, statusByTab: {}, statusInfo: {} })),
  setStatusInfo: p => set(s => {
    const { tabId, ...rest } = p
    return tabId
      ? { statusByTab: { ...s.statusByTab, [tabId]: { ...s.statusByTab[tabId], ...rest } } }
      : { statusInfo: { ...s.statusInfo, ...rest } }
  }),
  requestInsert: (text, tabId) => set(s => {
    const id = tabId || (s.activeTab && s.tabs.find(t => t.id === s.activeTab && t.kind === 'query') ? s.activeTab : s.tabs.filter(t => t.kind === 'query').slice(-1)[0]?.id)
    return id ? { pendingInsert: { tabId: id, text, token: Date.now() + Math.random() } } : {}
  }),
  clearPendingInsert: () => set({ pendingInsert: null }),
  requestFormat: (cmd, tabId) => set(s => {
    const id = tabId || s.activeTab || ''
    return id ? { formatCmd: { cmd, token: Date.now() + Math.random(), tabId: id } } : {}
  }),
  clearFormatCmd: () => set({ formatCmd: null }),
  addFavorite: (name, sql) => set(s => {
    const list = [{ name, sql, at: Date.now() }, ...s.favorites].slice(0, 50)
    try { localStorage.setItem('gewudb.favorites', JSON.stringify(list)) } catch { /* ignore */ }
    return { favorites: list }
  }),
  removeFavorite: at => set(s => {
    const list = s.favorites.filter(f => f.at !== at)
    try { localStorage.setItem('gewudb.favorites', JSON.stringify(list)) } catch { /* ignore */ }
    return { favorites: list }
  }),
  clearFavorites: () => set(() => { try { localStorage.setItem('gewudb.favorites', '[]') } catch { /* ignore */ } return { favorites: [] } }),
  // toast 落点：所有类别只进状态栏一行，不弹右下角浮层打扰操作。
  // 停留：错误 12s、重要警告/危险结果（opts.important）8s、成功 3s、普通信息 4s；
  // 错误原文进 detail，状态栏 title 悬停可见全文。
  toast: (text, kind = 'info', opts) => {
    const id = Date.now() + Math.random()
    // 统一解码主进程 DBI18N 双语标记 + 错误人话化（UX-18）：51 处
    // toast(...e.message...) 透传在这里收敛——已知驱动英文换成一句结论，
    // 原文进 detail 供状态栏 title 悬停查看；中文业务提示原样保留。
    let entry: { text: string; kind: 'ok' | 'err' | 'info'; id: number; at: number; detail?: string } =
      { text, kind, id, at: Date.now(), detail: opts?.detail }
    set(s => {
      const lang = normLang(s.settings.language)
      const decoded = tr(lang, text)
      if (kind === 'err') {
        const f = friendlyToastText(decoded, lang)
        entry = { ...entry, text: f.text, detail: opts?.detail ? tr(lang, opts.detail) : f.detail }
      } else {
        entry = { ...entry, text: decoded, detail: opts?.detail ? tr(lang, opts.detail) : undefined }
      }
      return { notice: entry }
    })
    const life = kind === 'err' ? 12000 : opts?.important ? 8000 : kind === 'ok' ? 3000 : 4000
    setTimeout(() => set(s => ({
      notice: s.notice?.id === id ? null : s.notice
    })), life)
  },
}))

export const metaKey = (connId: string, db: string) => `${connId}::${db}`
export const tableKey = (connId: string, db: string, table: string) => `${connId}::${db}::${table}`
