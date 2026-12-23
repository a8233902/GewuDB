import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Icon, DbTypeIcon } from './components/Icon'
import { MenuBar, type MenuDef } from './components/MenuBar'
import { Sidebar } from './components/Sidebar'
import { ConnectionConfigMenu } from './components/ConnectionConfigMenu'
import type { PanelKind } from './components/UtilityPanel'
import { shouldAutoCollapseInfo } from '@shared/uxLayout'
import type { WizardKind } from './components/JobWizard'
import { ErrorBoundary } from './components/ErrorBoundary'
/* 对话框/向导类组件按需加载：它们只在用户主动打开时才需要，
   静态 import 会把生成器、同步、备份还原等重组件打进首屏包（实测渲染层 JS 2.08MB）。 */
const QueryEditor = React.lazy(() => import('./components/QueryEditor').then(m => ({ default: m.QueryEditor })))
const JobWizard = React.lazy(() => import('./components/JobWizard').then(m => ({ default: m.JobWizard })))
const StructureSyncDialog = React.lazy(() => import('./components/StructureSyncDialog').then(m => ({ default: m.StructureSyncDialog })))
const DataGeneratorDialog = React.lazy(() => import('./components/DataGeneratorDialog').then(m => ({ default: m.DataGeneratorDialog })))
const RestoreDialog = React.lazy(() => import('./components/RestoreDialog').then(m => ({ default: m.RestoreDialog })))
const MonitorDialog = React.lazy(() => import('./components/MonitorDialog').then(m => ({ default: m.MonitorDialog })))
const TableDesigner = React.lazy(() => import('./components/TableDesigner').then(m => ({ default: m.TableDesigner })))
const BackupDialog = React.lazy(() => import('./components/BackupDialog').then(m => ({ default: m.BackupDialog })))
// M18：大面板按标签类型拆包，首屏不加载表数据/备份/对象列表/历史/工具面板
const TableDataView = React.lazy(() => import('./components/TableDataView').then(m => ({ default: m.TableDataView })))
const BackupPanel = React.lazy(() => import('./components/BackupPanel').then(m => ({ default: m.BackupPanel })))
const ObjectListPanel = React.lazy(() => import('./components/ObjectListPanel').then(m => ({ default: m.ObjectListPanel })))
const HistoryPanel = React.lazy(() => import('./components/HistoryPanel').then(m => ({ default: m.HistoryPanel })))
const UtilityPanel = React.lazy(() => import('./components/UtilityPanel').then(m => ({ default: m.UtilityPanel })))
const InfoPane = React.lazy(() => import('./components/UtilityPanel').then(m => ({ default: m.InfoPane })))
/** 对话框加载中的轻量占位（只在首次打开该对话框的一瞬出现） */
const ModalLazy = ({ children }: { children: React.ReactNode }) => <React.Suspense fallback={<div className="modal-lazy-loading" />}>{children}</React.Suspense>
import { ContextMenu } from './components/ContextMenu'
import { InputDialog } from './components/InputDialog'
import { SaveQueryDialog } from './components/SaveQueryDialog'
import { ConfirmHost, confirmAction, confirmOk } from './components/ConfirmDialog'
import { WelcomeScreen } from './components/WelcomeScreen'
import { UpdateDialog } from './components/UpdateDialog'
import { isDirty } from './utils/dirty'
import { getFocusArea } from './utils/uiFocus'
import type { ConnectionConfig, HistoryEntry, UpdateCheckResult } from '@shared/types'
import { useStore } from './store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from './i18n'
import { applyAppearance, watchSystemTheme } from './appearance'
import { resolveShortcuts, matchCombo, EDITOR_ONLY_SHORTCUTS } from './shortcuts'
import { copyToClipboard } from './utils/clipboard'
import { useEscClose } from './utils/useEscClose'
import { keepAliveLimit, lruTouch } from '@shared/perf'
import { RESULT_PAGE_SIZES } from '@shared/resultPaging'
import './styles.css'

/**
 * 编辑器 / 数据表查看器是大组件（上千行），且 props 全是稳定字符串。
 * App 的状态（statusInfo、toast、计时、进度推送）变化频繁，每次都会连带
 * 重渲染所有标签内容。memo 化后，props 不变即跳过；组件内部仍通过细粒度
 * useStore 订阅自己的状态（activeTab / settings / find 等），该更新时照常更新。
 */
const MemoQueryEditor = React.memo(QueryEditor)
const MemoTableDataView = React.memo(TableDataView)

/** LRU keep-alive 卸载后的轻量占位：点一下即激活并重建（查询结果小数据集已从 tab 缓存恢复） */
function TabDormant({ title, onActivate }: { title: string; onActivate: () => void }) {
  const { t } = useI18n()
  return <div className="tab-dormant" onClick={onActivate}>
    <Icon name="queryFile" size={22} color="var(--fg-3)" />
    <div className="td-title">{title}</div>
    <div className="td-note">{t('已暂停以节省内存，点击重新打开')}</div>
  </div>
}

/**
 * 后台任务胶囊（UX-19）：向导/转储后台运行后常驻状态栏，
 * 显示标题+百分比/完成/失败，点击重开进度窗；状态栏隐藏时浮在左下角。
 */
function JobCapsules({ floating }: { floating?: boolean }) {
  const { t, m } = useI18n()
  const jobs = useStore(s => s.backgroundJobs)
  const requestJobReopen = useStore(s => s.requestJobReopen)
  const dismiss = useStore(s => s.dismissBackgroundJob)
  if (!jobs.length) return null
  return (
    <span className={`job-capsules ${floating ? 'floating' : ''}`}>
      {jobs.map(j => {
        const p = j.progress
        const pct = p?.total ? Math.min(100, Math.round((p.current / p.total) * 100)) : 0
        const state = p?.error ? t('失败') : p?.done ? t('完成') : `${pct}%`
        return (
          <span key={j.jobId} className={`job-capsule ${p?.error ? 'err' : p?.done ? 'done' : ''}`}>
            <button type="button" className="job-capsule-main"
              title={`${j.title} · ${p ? m(p.phase) : ''} · ${t('点击查看进度')}`}
              onClick={() => requestJobReopen(j.jobId)}>
              {!p?.done && <span className="spinner" aria-hidden />}
              {p?.done && <Icon name={p.error ? 'warning' : 'check'} size={12} />}
              <span className="job-capsule-title" title={j.title}>{j.title}</span>
              <span className="job-capsule-state">{state}</span>
            </button>
            {p?.done && (
              <button type="button" className="job-capsule-x" title={t('关闭')} aria-label={t('关闭')}
                onClick={() => dismiss(j.jobId)}><Icon name="close" size={11} /></button>
            )}
          </span>
        )
      })}
    </span>
  )
}

/** 状态栏空切片共享常量：selector 返回新 {} 会让 useShallow 每次都判定变化 */
const EMPTY_STATUS: Record<string, never> = {}

/**
 * 标签栏横向溢出渐隐：左右还有可滚动内容时给容器加 overflow-left / overflow-right，
 * 由 CSS mask 把边缘渐隐，提示「还有更多标签可滚轮横滚」（到达两端时自动去掉对应类）。
 */
function attachOverflowFade(el: HTMLDivElement): () => void {
  const sync = () => {
    const max = el.scrollWidth - el.clientWidth
    el.classList.toggle('overflow-left', el.scrollLeft > 2)
    el.classList.toggle('overflow-right', max > 2 && el.scrollLeft < max - 2)
  }
  sync()
  el.addEventListener('scroll', sync, { passive: true })
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
  ro?.observe(el)
  return () => { el.removeEventListener('scroll', sync); ro?.disconnect() }
}

/** 标签栏鼠标滚轮 → 横向滚动（标签过多时不用去够隐藏的横向滚动条） */
function wheelScrollX(e: React.WheelEvent<HTMLDivElement>): void {
  const el = e.currentTarget
  if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    el.scrollLeft += e.deltaY
    e.preventDefault()
  }
}

export default function App() {
  const { tabs, activeTab, setActiveTab, closeTab, closeAllTabs, addTab, updateTab, connections, connectedIds, statusInfo, favorites, settings, setSettings, sidebarOpen, setSidebar, statusBarOpen, setStatusBar, findBarOpen, setFindBar, alwaysOnTop, setAlwaysOnTop, refreshTree, setConnectionDialog, toast, notice, setTabs, find, setFindQuery, findNext, closeFind: clearFind } = useStore(useShallow(s => ({ tabs: s.tabs, activeTab: s.activeTab, setActiveTab: s.setActiveTab, closeTab: s.closeTab, closeAllTabs: s.closeAllTabs, addTab: s.addTab, updateTab: s.updateTab, connections: s.connections, connectedIds: s.connectedIds,
    // 状态栏隔离（组D 10）：只订阅当前标签那份状态，后台标签计时/跑完
    // 更新自己的切片不会连带整界面重渲染，也不会覆盖当前标签的显示
    statusInfo: (() => { const at = s.tabs.find(x => x.id === s.activeTab); return at && (at.kind === 'query' || at.kind === 'table') ? (s.statusByTab[at.id] || EMPTY_STATUS) : s.statusInfo })(), favorites: s.favorites, settings: s.settings, setSettings: s.setSettings, sidebarOpen: s.sidebarOpen, setSidebar: s.setSidebar, statusBarOpen: s.statusBarOpen, setStatusBar: s.setStatusBar, findBarOpen: s.findBarOpen, setFindBar: s.setFindBar, alwaysOnTop: s.alwaysOnTop, setAlwaysOnTop: s.setAlwaysOnTop, refreshTree: s.refreshTree, setConnectionDialog: s.setConnectionDialog, toast: s.toast, notice: s.notice, setTabs: s.setTabs, find: s.find, setFindQuery: s.setFindQuery, findNext: s.findNext, closeFind: s.closeFind })))
  /** 检查更新：标题栏按钮在发现新版本时变蓝色「更新」 */
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false)
  const [updateInitial, setUpdateInitial] = useState<UpdateCheckResult | null>(null)
  /** 本次运行已自动提醒过的版本：避免同一版本反复弹窗 */
  const updateNotifiedRef = useRef<Set<string>>(new Set())
  /** DDL 成功后主进程广播失效：自动刷新对象树/列表，免去手动点刷新（带受影响库，只刷那一个库） */
  useEffect(() => window.api.onTreeInvalidated(scope => {
    // M3：DDL 成功后同时失效表元数据缓存，网格/设计器不再拿旧结构
    useStore.getState().clearTableMeta()
    useStore.getState().refreshTree(scope?.connId ? { connId: scope.connId, db: scope.db } : null)
  }), [])
  // 后台任务进度统一进 store，状态栏胶囊实时更新（UX-19）
  useEffect(() => window.api.onJobProgress(p => useStore.getState().updateBackgroundJobProgress(p)), [])
  const jobReopen = useStore(s => s.jobReopen)
  // UX-31：info-pane 可折叠；窗口 <1200 自动收起（不改记忆开关，变宽自动恢复）
  const infoOpen = useStore(s => s.infoOpen)
  const [winW, setWinW] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const infoShown = infoOpen && !shouldAutoCollapseInfo(winW)
  useEffect(() => {
    if (!jobReopen) return
    const job = useStore.getState().backgroundJobs.find(j => j.jobId === jobReopen.jobId)
    if (job?.source === 'wizard' && job.wizardKind) {
      useStore.getState().clearJobReopen()
      setWizard({ kind: job.wizardKind as WizardKind, jobId: job.jobId })
    }
    // dump 由 Sidebar 监听 jobReopen 自行重开
  }, [jobReopen])
  /**
   * LRU keep-alive（性能组 10）：只挂载最近访问的 N 个重型标签，其余用轻量占位。
   * 默认 20 → 9：每个挂载标签都是一整套编辑器+网格 DOM，全局状态/主题/语言
   * 变化都要连带重渲染；9 个足够覆盖来回切换的工作集。localStorage
   * `gewudb.tabKeepAlive` 可配置（0=不限制，正数夹 1–30），启动时读一次，
   * 不再每次渲染都读 localStorage。被卸载的查询标签靠 tab.cachedResult
   * 恢复小结果集、SQL 靠防抖同步落 store，切回不丢状态。
   */
  const [KEEP_ALIVE_LIMIT] = useState(() => keepAliveLimit(localStorage.getItem('gewudb.tabKeepAlive')))
  const [lruTabs, setLruTabs] = useState<string[]>(() => tabs.map(t => t.id))
  useEffect(() => {
    // tabs 变化也要修剪：关掉的标签 id 此前一直占着 LRU 名额，
    // 实际挂载数比上限少、切回时无谓重建（lruTouch 统一处理）
    setLruTabs(prev => {
      const next = lruTouch(prev, tabs.map(t => t.id), activeTab, KEEP_ALIVE_LIMIT)
      return next.length === prev.length && next.every((id, i) => id === prev[i]) ? prev : next
    })
  }, [activeTab, tabs, KEEP_ALIVE_LIMIT])
  const tabMounted = (id: string) => KEEP_ALIVE_LIMIT <= 0 || lruTabs.includes(id) || id === activeTab
  /** 查询窗口底部状态栏的翻页 / 每页行数：交给当前查询标签处理（状态栏只负责显示） */
  const queryNav = (detail: Record<string, unknown>) =>
    window.dispatchEvent(new CustomEvent('gewudb:query-nav', { detail: { ...detail, tabId: activeTab } }))
  const { t, m } = useI18n()
  const [panel, setPanel] = useState<PanelKind>(null)
  // 侧栏宽度：拖右侧分隔条调整，记忆在本机（180–560px）
  const [sbWidth, setSbWidth] = useState(() => {
    const v = Number(localStorage.getItem('gewudb.sidebarWidth') || 0)
    return v >= 180 && v <= 560 ? v : 268
  })
  const sbWidthRef = useRef(sbWidth)
  sbWidthRef.current = sbWidth
  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sbWidthRef.current
    let last = startW
    document.body.classList.add('col-resizing')
    const move = (ev: MouseEvent) => {
      last = Math.max(180, Math.min(560, startW + ev.clientX - startX))
      setSbWidth(last)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.classList.remove('col-resizing')
      localStorage.setItem('gewudb.sidebarWidth', String(last))
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }
  const [wizard, setWizard] = useState<{ kind: WizardKind; init?: { conn?: string; db?: string; table?: string }; jobId?: string } | null>(null)
  const [structSync, setStructSync] = useState<{ conn?: string; db?: string } | null>(null)
  const [dataGen, setDataGen] = useState<{ conn?: string; db?: string; table?: string } | null>(null)
  const [restore, setRestore] = useState<{ conn?: string; db?: string; file?: string } | null>(null)
  const [backupNew, setBackupNew] = useState<{ conn: string; db: string } | null>(null)
  const [backupDoneToken, setBackupDoneToken] = useState(0)
  /** 标题栏右键弹出的完整菜单（工具栏已移除，菜单栏改为按需弹出） */
  const [menuPop, setMenuPop] = useState<{ x: number; y: number; open?: string } | null>(null)
  const [maximized, setMaximized] = useState(false)
  const [designerNew, setDesignerNew] = useState<{ connId: string; db: string } | null>(null)
  const [monitor, setMonitor] = useState<{ conn?: string; tab?: 'status' | 'users' } | null>(null)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string } | null>(null)
  const [ask, setAsk] = useState<{ title: string; value: string; resolve: (v: string | null) => void } | null>(null)
  const askText = (title: string, value = ''): Promise<string | null> => new Promise(resolve => setAsk({ title, value, resolve }))
  /** 「保存为」对话框：tabId + 默认查询名*/
  const [saveDialog, setSaveDialog] = useState<{ tabId: string; defaultName: string; asNew: boolean; resolve?: (ok: boolean) => void } | null>(null)

  /**
   * 关闭时是否要弹「保存更改」提示：
   * - 已保存过的查询被改动 → 一定提示；
   * - 新建（从未保存过）的查询 → 只在选项里勾了「关闭前提示保存新建的查询」时才提示，
   *   默认不提示。
   * 实现在 utils/dirty.ts，重启应用前也用同一套判断。
   */
  const needsSavePrompt = (tab: { kind: string; sql?: string; queryId?: string; savedSql?: string }) =>
    isDirty(tab, useStore.getState().settings.promptSaveNewQuery === true)

  /**
   * 关闭标签前的保护：
   * 弹「确认」框，三选项 保存 / 不保存 / 取消；选「保存」先落盘，保存被取消则不关闭。
   */
  const closeTabSafe = async (id?: string | null) => {
    if (!id) return
    window.dispatchEvent(new Event('gewudb:flush-sql'))
    const tab = useStore.getState().tabs.find(x => x.id === id)
    if (tab && needsSavePrompt(tab)) {
      const r = await confirmAction({
        title: t('确认'),
        message: t('你要保存你的更改到这个查询吗？'),
        detail: `${t('查询')}: ${tab.title}`,
        buttons: [
          { id: 'save', label: t('保存'), variant: 'primary', enter: true },
          { id: 'discard', label: t('不保存') },
          { id: 'cancel', label: t('取消') }
        ]
      })
      if (r === 'cancel') return
      if (r === 'save' && !(await saveQueryTab(id))) return
    }
    closeTab(id)
  }
  /** 关闭全部标签；返回 false 表示用户在某一步点了「取消」，调用方（如退出应用）要中止 */
  const closeAllTabsSafe = async (): Promise<boolean> => {
    window.dispatchEvent(new Event('gewudb:flush-sql'))
    // 逐个询问：逐个「保存 / 不保存」才继续关下一个
    const targets = useStore.getState().tabs.filter(needsSavePrompt)
    for (const tb of targets) {
      const r = await confirmAction({
        title: t('确认'),
        message: t('你要保存你的更改到这个查询吗？'),
        detail: `${t('查询')}: ${tb.title}`,
        buttons: [
          { id: 'save', label: t('保存'), variant: 'primary', enter: true },
          { id: 'discard', label: t('不保存') },
          { id: 'cancel', label: t('取消') }
        ]
      })
      if (r === 'cancel') return false
      if (r === 'save' && !(await saveQueryTab(tb.id))) return false
    }
    closeAllTabs()
    return true
  }

  /**
   * 退出应用前的未保存保护：主进程拦下 before-quit 后广播
   * `app:about-to-quit`，这里复用「关闭所有标签」的逐个询问。用户点「取消」
   * 就回 cancelQuit，应用继续运行而不是白丢一份 SQL。
   */
  useEffect(() => {
    const off = window.api.app.onAboutToQuit(() => {
      void (async () => {
        const canQuit = await closeAllTabsSafe()
        if (canQuit) await window.api.app.quitNow()
        else await window.api.app.cancelQuit()
      })()
    })
    return off
  }, [])

  /**
   * 断开连接前关掉该连接的所有标签页（关闭连接 = 关联窗口一起关）。
   * 有未保存的查询逐个询问，选「取消」则整个断开动作中止（返回 false）。
   */
  const closeConnTabsSafe = async (connId: string): Promise<boolean> => {
    window.dispatchEvent(new Event('gewudb:flush-sql'))
    const mine = useStore.getState().tabs.filter(x => x.connId === connId)
    for (const tb of mine.filter(needsSavePrompt)) {
      const r = await confirmAction({
        title: t('确认'),
        message: t('你要保存你的更改到这个查询吗？'),
        detail: `${t('查询')}: ${tb.title}`,
        buttons: [
          { id: 'save', label: t('保存'), variant: 'primary', enter: true },
          { id: 'discard', label: t('不保存') },
          { id: 'cancel', label: t('取消') }
        ]
      })
      if (r === 'cancel') return false
      if (r === 'save' && !(await saveQueryTab(tb.id))) return false
    }
    useStore.getState().closeTabsOf(connId)
    return true
  }

  /** 把菜单命令广播给当前数据网格 */
  const gridOp = (op: string, payload: Record<string, any> = {}) =>
    window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op, ...payload } }))

  /** 当前活跃连接（优先已连接的） */
  const activeConn = () => (connections.find(c => c.id === tabs.find(x => x.id === activeTab)?.connId) || connections.find(c => connectedIds.includes(c.id)) || connections[0])?.id

  /** 用模板打开查询编辑器（菜单「新建视图 / 新建函数 / 命令行界面」共用） */
  const toolbarTemplate = (kind: 'view' | 'function' | 'other') => {
    const cid = activeConn()
    const db = tabs.find(x => x.id === activeTab)?.database || ''
    const tpl = kind === 'view'
      ? '-- 视图：请补全查询后执行\nCREATE OR REPLACE VIEW v_name AS\nSELECT *\nFROM table_name\nWHERE 1 = 1;'
      : kind === 'function'
        ? "-- 函数/存储过程模板（按数据库方言调整）\nCREATE FUNCTION func_name(p_id BIGINT)\nRETURNS VARCHAR(50)\nBEGIN\n  DECLARE v_name VARCHAR(50);\n  SELECT name INTO v_name FROM table_name WHERE id = p_id;\n  RETURN v_name;\nEND;"
        : '-- 其它对象：序列 / 事件 / 触发器 / 表空间 等，请在此编写 DDL\n-- 例如：\n-- CREATE SEQUENCE seq_name START WITH 1 INCREMENT BY 1;'
    addTab({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), kind: 'query', title: kind === 'view' ? t('新建视图') : kind === 'function' ? t('新建函数') : t('命令行界面'), connId: cid || '', database: db, sql: tpl })
  }

  /** 统一入口：把向导类型路由到对应的对话框 */
  const openWizard = (kind: WizardKind, init?: { conn?: string; db?: string; table?: string }) => {
    if (kind === 'structsync') setStructSync({ conn: init?.conn, db: init?.db })
    else if (kind === 'datagen') setDataGen({ conn: init?.conn, db: init?.db, table: init?.table })
    else if (kind === 'restore') setRestore({ conn: init?.conn, db: init?.db })
    else setWizard({ kind, init })
  }
  const findInput = useRef<HTMLInputElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    void (async () => {
      const s = await window.api.app.settings()
      setSettings(s)
      // M15/M16：配置恢复/凭据降级一次性状态栏提示（不弹窗）
      try {
        const notices = await window.api.app.storeNotice()
        for (const n of notices || []) useStore.getState().toast(n, 'err', { important: true })
      } catch { /* 提示通道失败不挡启动 */ }
      useStore.getState().markSettingsLoaded()
      applyAppearance(s)
    })()
  }, [setSettings])

  // 外观：主题 / 强调色 / 圆角 / 密度 / 缩放 / 选中样式 —— 只改样式属性，不动业务
  useEffect(() => { applyAppearance(settings) }, [settings])
  // 置顶状态以主进程 / 系统为准（窗口重建、或经菜单切换后可能出现 UI 与实际不一致）
  useEffect(() => {
    let alive = true
    void window.api.app.isAlwaysOnTop().then(v => { if (alive && typeof v === 'boolean') setAlwaysOnTop(v) })
    return () => { alive = false }
  }, [])
  useEffect(() => watchSystemTheme(() => {
    if (settings.theme === 'system') applyAppearance(settings)
  }), [settings])

  // 记录最后聚焦的可编辑元素，供“编辑”菜单命令使用
  useEffect(() => {
    const h = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) lastFocus.current = el
    }
    document.addEventListener('focusin', h)
    return () => document.removeEventListener('focusin', h)
  }, [])

  /**
   * 切换窗口置顶：先向主进程要「系统当前真实状态」，再取反设置，最后按返回值回写 UI。
   * 不直接用 store 里的值取反——UI 可能与实际不同步（例如窗口被系统取消置顶后再点按钮），
   * 那样会出现「点了没反应」。
   */
  const toggleAlwaysOnTop = async () => {
    const cur = await window.api.app.isAlwaysOnTop()
    const next = !cur
    const actual = await window.api.app.setAlwaysOnTop(next)
    setAlwaysOnTop(typeof actual === 'boolean' ? actual : next)
  }

  const newConnection = () => {
    setSidebar(true)
    setConnectionDialog({ open: true })
  }

  const newQuery = () => {
    const st = useStore.getState()
    const cur = st.tabs.find(x => x.id === st.activeTab)
    // 左侧树里选中的连接 / 数据库
    const sel = st.treeSel
    const selConn = sel && connections.find(c => c.id === sel.connId)
    // 连接归属优先级：当前窗口所属连接（新查询归到当前连接标签组）> 左侧树选中 > 已连接/首个连接
    const connId = (cur?.connId) || (selConn ? selConn.id : (connectedIds[0] || connections[0]?.id))
    if (!connId) { toast(t('请先创建并连接一个数据库'), 'err'); return }
    // 库上下文优先级 —— 当前窗口的库 > 树选中的库 > 连接配置里的默认库
    const baseConn = connections.find(c => c.id === connId)
    const database = ((cur?.connId ? cur.database : (selConn && sel ? sel.db : '')) || baseConn?.database || '')
    // 标签标题不带连接/库描述（按用户要求去掉）；下面的 toast 仍会提示继承到哪个连接
    const srcLabel = `${baseConn?.name || connId}${database ? ' / ' + database : ''}`
    addTab({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query', title: t('新建查询'), connId, database, sql: '' })
    toast(t('新查询已连接到 {target}，可在查询工具栏切换', { target: srcLabel }), 'info')
  }

  /** 首页「快速开始」：未连接则先连接，然后开一个查询标签 */
  const openFromHome = async (c: ConnectionConfig) => {
    if (!useStore.getState().connectedIds.includes(c.id)) {
      const r = await window.api.connections.connect(c.id)
      if (!r.ok) { toast(t('连接失败：{msg}', { msg: r.message }), 'err'); return }
      const st = useStore.getState()
      st.setConnectedIds([...st.connectedIds, c.id])
    }
    setSidebar(true)
    const db = c.database || ''
    addTab({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query',
      title: t('查询'), connId: c.id, database: db, sql: ''
    })
  }

  /** 首页「历史查询」：把这条 SQL 重新打开到查询编辑器 */
  const openFromHistory = (h: HistoryEntry) => {
    addTab({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query',
      title: t('查询'), connId: h.connId, database: h.database || '', sql: h.sql
    })
  }

  /** 历史日志标签：已打开就切过去，不重复开 */
  const openHistoryTab = () => {
    const id = 'history'
    if (tabs.some(x => x.id === id)) { setActiveTab(id); return }
    addTab({ id, kind: 'history', title: t('历史日志'), connId: '' })
  }

  /** 打开（或聚焦已存在的）备份工作区 */
  const openBackupTab = (connId: string, db: string, file?: string) => {
    const id = `backup-${connId}-${db}`
    if (tabs.some(x => x.id === id)) {
      // 从左侧树点具体备份：切到备份页签并把该文件选中
      if (file) updateTab(id, { file, fileToken: Date.now() })
      setActiveTab(id)
      return
    }
    addTab({ id, kind: 'backup', title: `${t('备份')} · ${db}`, connId, database: db, file, fileToken: file ? Date.now() : undefined })
  }

  /**
   * 查找：只作用于 SQL 编辑框与结果网格（各自的组件订阅 store.find 自己上高亮）。
   * 不使用 `webContents.findInPage`：那是整页查找，侧栏、状态栏同样会被涂黄，
   * 且清空关键字后高亮会残留。
   */
  const openFind = () => {
    const cur = tabs.find(t => t.id === activeTab)
    // 查找条只服务 SQL 编辑器与结果网格；备份/表列表等窗口有自己的筛选框，
    // 不在这里打开全局查找条（否则像混进了一条查询窗口的工具栏）。
    if (cur && cur.kind !== 'query' && cur.kind !== 'table') {
      const local = document.querySelector<HTMLInputElement>(
        cur.kind === 'backup' ? '.tab-pane.active .bk-filter-input' : '.tab-pane.active .objlist-search input'
      )
      if (local) local.focus()
      return
    }
    // 数据结果集（网格）上按 Ctrl+F：打开网格自带的查找条（含替换），
    // 而不是上面那条「编辑器 / 结果」共用的查找横幅；网格顶部按钮已常驻隐藏。
    // 焦点标记只是「最后一次点击落在哪」，编辑器可能随后又拿到键盘焦点（例如先点结果
    // 再看 SQL），此时以真实焦点为准，避免编辑器里的 Ctrl+F 被错误送进网格查找条。
    const inEditor = !!(document.activeElement as HTMLElement | null)?.closest?.('.cm-editor')
    if (!inEditor && getFocusArea() === 'grid') {
      // 结果集查找条：只作用于结果集，不影响上面编辑器那条
      gridOp('find')
      return
    }
    // 编辑器查找条：只作用于 SQL 编辑区，不影响结果集那条
    setFindBar(true)
    setTimeout(() => { findInput.current?.focus(); findInput.current?.select() }, 40)
  }
  const closeFind = () => { setFindBar(false); clearFind() }
  const doFind = (notify = false) => {
    const q = find.query.trim()
    if (!q) return
    if (notify && find.editor === 0) toast(t('未找到“{q}”', { q }), 'info')
    findNext()
  }


  /** 标签栏容器（用于溢出渐隐提示） */
  const tabsRef = useRef<HTMLDivElement>(null)
  /** 连接标签栏容器（同上） */
  const connTabsRef = useRef<HTMLDivElement>(null)
  /** 当前标签页上下文（决定菜单项可用性） */
  const activeTabObj = tabs.find(x => x.id === activeTab)
  /** 当前激活窗口所属连接（连接标签栏高亮项；空串 = 未关联组，如历史日志） */
  const activeConnKey = activeTabObj ? (activeTabObj.connId || '') : ''
  /**
   * 两级标签栏（上：连接 → 下：该连接下的窗口）：
   * - 连接组由 tabs 派生（只显示有打开窗口的连接），按首次出现顺序排列；
   * - 查询窗口切换连接（updateTab 改 connId）后自动移动到新连接组；
   * - 某连接组的最后一个窗口关掉后，该连接标签随之消失。
   */
  const connGroups: Array<{ key: string; name: string; type: string; color: string; count: number }> = []
  {
    const at = new Map<string, number>()
    for (const tb of tabs) {
      const k = tb.connId || ''
      const i = at.get(k)
      if (i == null) {
        const c = k ? connections.find(x => x.id === k) : undefined
        at.set(k, connGroups.length)
        connGroups.push({ key: k, name: k ? (c?.name || k) : t('未关联'), type: c?.type || '', color: c?.color || '', count: 1 })
      } else {
        connGroups[i].count++
      }
    }
  }
  /** 当前连接组下的窗口标签（保持 tabs 全局顺序；其它连接的窗口不渲染在这一行，pane 仍 keep-alive） */
  const groupTabs = tabs.filter(x => (x.connId || '') === activeConnKey)
  /** 每个连接组上次激活的窗口：点连接标签时切回该组上次停留的窗口 */
  const lastTabByConnRef = useRef<Record<string, string>>({})
  useEffect(() => {
    if (activeTabObj) lastTabByConnRef.current[activeTabObj.connId || ''] = activeTabObj.id
  }, [activeTabObj?.id, activeTabObj?.connId])
  /** 点连接标签：切到该连接组（上次停留的窗口优先，没有则取组内第一个） */
  const switchConnGroup = (key: string) => {
    if (key === activeConnKey) return
    const group = tabs.filter(x => (x.connId || '') === key)
    if (!group.length) return
    const last = lastTabByConnRef.current[key]
    setActiveTab((last && group.find(x => x.id === last)?.id) || group[0].id)
  }
  /** 标签栏两侧溢出的渐隐提示：告诉用户左右还有标签可滚动 */
  useEffect(() => {
    const el = tabsRef.current
    return el ? attachOverflowFade(el) : undefined
  }, [tabs.length, activeConnKey, groupTabs.length])
  useEffect(() => {
    const el = connTabsRef.current
    return el ? attachOverflowFade(el) : undefined
  }, [tabs.length, connections.length])
  // 切换连接组时窗口标签栏滚回最左，避免停在上一组的滚动位置
  useEffect(() => { if (tabsRef.current) tabsRef.current.scrollLeft = 0 }, [activeConnKey])
  /**
   * 关闭查询 / 切到非数据页时清空状态栏：
   * 否则关掉查询后底部还挂着「1 个连接在线  SELECT * FROM …」。
   */
  useEffect(() => {
    const kind = activeTabObj?.kind
    if (kind === 'query' || kind === 'table') return
    useStore.getState().setStatusInfo({
      sql: '', message: '', durationMs: undefined, rowCount: undefined, recordPos: undefined,
      mode: undefined, readOnly: undefined, roWhy: undefined, running: undefined,
      page: undefined, pageSize: undefined, pageCount: undefined,
      pageBusy: undefined, canPrev: undefined, canNext: undefined, canLast: undefined,
      pending: undefined
    })
  }, [activeTabObj?.id, activeTabObj?.kind])
  const gridReady = !!activeTabObj && (activeTabObj.kind === 'table' || activeTabObj.kind === 'query')
  const recentSql = useMemo(() => {
    try { return JSON.parse(localStorage.getItem('recent.sql') || '[]') as Array<{ name: string; sql: string; at: number }> } catch { return [] }
  }, [tabs])
  const wordWrap = !!(settings.editorWordWrap ?? (settings as any).wordWrap)
  // 当前结果视图（供「查看 → 结果」显示勾选状态）
  const [resultView, setResultView] = useState<'grid' | 'form' | 'text'>('grid')
  /** 单元格显示格式（「查看 → 文本/十六进制/图像/网页」） */
  const [cellFmt, setCellFmt] = useState<'text' | 'hex' | 'image' | 'web'>('text')
  useEffect(() => {
    const h = (e: any) => {
      const d = e?.detail || {}
      if (d.view === 'grid' || d.view === 'form' || d.view === 'text' || d.view === 'tree') setResultView(d.view === 'tree' ? 'grid' : d.view)
      if (d.cellFmt) setCellFmt(d.cellFmt)
    }
    window.addEventListener('gewudb:result-view', h as EventListener)
    return () => window.removeEventListener('gewudb:result-view', h as EventListener)
  }, [])

  const menus: MenuDef[] = [
    {
      id: 'file', label: t('文件'), mnemonic: 'F', items: [
        { id: 'file.newConnection', label: t('新建连接'), shortcut: 'Ctrl+Shift+N' },
        {
          id: 'file.new', label: t('新建'), children: [
            { id: 'file.newQuery', label: t('查询'), shortcut: 'Ctrl+N' },
            { id: 'file.newDb', label: t('数据库') },
            { id: 'file.newTable', label: t('表') },
            { id: 'file.newView', label: t('视图') },
            { id: 'file.newFunction', label: t('函数') },
            { id: 'file.newUser', label: t('用户') }
          ]
        },
        { id: 'file.openExternal', label: t('打开外部文件…') },
        {
          id: 'file.recent', label: t('打开最近使用过的'), children: recentSql.length
            ? recentSql.slice(0, 8).map((r, i) => ({ id: `file.recent.${i}`, label: r.name, shortcut: '' }))
            : [{ id: 'file.recent.empty', label: t('（空）'), disabled: true }]
        },
        { kind: 'sep' },
        { id: 'file.save', label: t('保存'), shortcut: 'Ctrl+S', disabled: activeTabObj?.kind !== 'query' },
        { id: 'file.saveAs', label: t('另存为…'), shortcut: 'Ctrl+Shift+S', disabled: activeTabObj?.kind !== 'query' },
        { id: 'file.saveAsExternal', label: t('另存为外部文件…'), disabled: !activeTabObj },
        { kind: 'sep' },
        {
          id: 'file.exportResult', label: t('导出结果'), hint: t('当前结果集导出到文件'), disabled: !gridReady, children: [
            { id: 'file.exportResult.xlsx', label: t('Excel 工作簿…') },
            { id: 'file.exportResult.csv', label: t('CSV 文件…') },
            { id: 'file.exportResult.json', label: t('JSON 文件…') },
            { id: 'file.exportResult.sql', label: t('SQL 插入语句…') }
          ]
        },
        { kind: 'sep' },
        { id: 'file.closeWindow', label: t('关闭窗口') },
        { id: 'file.closeTab', label: t('关闭标签'), shortcut: 'Ctrl+W', disabled: !activeTab },
        { id: 'file.closeAll', label: t('关闭所有标签'), disabled: tabs.length === 0 },
        { kind: 'sep' },
        { id: 'file.exit', label: t('退出'), shortcut: 'Alt+F4' }
      ]
    },
    {
      id: 'edit', label: t('编辑'), mnemonic: 'E', items: [
        { id: 'edit.setEmpty', label: t('设置为空字符串'), disabled: !gridReady },
        { id: 'edit.setNull', label: t('设置为 NULL'), disabled: !gridReady },
        { kind: 'sep' },
        { id: 'edit.copy', label: t('复制'), shortcut: 'Ctrl+C' },
        {
          id: 'edit.copyAs', label: t('复制为'), children: [
            { id: 'edit.copyAs.tab', label: t('制表符分隔文本') },
            { id: 'edit.copyAs.csv', label: t('CSV') },
            { id: 'edit.copyAs.json', label: t('JSON') },
            { id: 'edit.copyAs.insert', label: t('INSERT 语句') },
            { id: 'edit.copyAs.sql', label: t('SQL 语句') }
          ]
        },
        { id: 'edit.paste', label: t('粘贴'), shortcut: 'Ctrl+V' },
        { id: 'edit.saveData', label: t('保存数据为…'), disabled: !gridReady },
        { id: 'edit.deleteRecord', label: t('删除记录'), disabled: !gridReady },
        { kind: 'sep' },
        { id: 'edit.find', label: t('查找'), shortcut: 'Ctrl+F' },
        { id: 'edit.findNext', label: t('查找下一个'), shortcut: 'F3' },
        { id: 'edit.replace', label: t('替换'), shortcut: 'Ctrl+H' },
        { id: 'edit.gotoRecord', label: t('前往记录…'), shortcut: 'Ctrl+G', disabled: !gridReady }
      ]
    },
    {
      id: 'view', label: t('查看'), mnemonic: 'V', items: [
        {
          id: 'view.nav', label: t('导航窗格'), children: [
            { id: 'view.sidebar', label: t('显示导航窗格'), checked: sidebarOpen },
            { id: 'view.search', label: t('搜索框'), checked: true }
          ]
        },
        {
          id: 'view.editorPane', label: t('查询编辑器'), children: [
            { id: 'view.wordWrap', label: t('自动换行'), checked: wordWrap }
          ]
        },
        {
          id: 'view.result', label: t('结果'), children: [
            { id: 'view.result.grid', label: t('网格视图'), checked: resultView === 'grid' },
            { id: 'view.result.form', label: t('表单视图'), checked: resultView === 'form' },
            { kind: 'sep' },
            { id: 'view.result.text', label: t('文本'), checked: cellFmt === 'text' },
            { id: 'view.result.hex', label: t('十六进制'), checked: cellFmt === 'hex' },
            { id: 'view.result.image', label: t('图像'), checked: cellFmt === 'image' },
            { id: 'view.result.web', label: t('网页'), checked: cellFmt === 'web' }
          ]
        },
        { kind: 'sep' },
        { id: 'view.profile', label: t('显示状态栏'), checked: statusBarOpen },
        { id: 'view.wrap', label: t('自动换行'), checked: wordWrap },
        { kind: 'sep' },
        {
          id: 'view.show', label: t('显示'), children: [
            { id: 'view.status', label: t('状态栏'), checked: statusBarOpen },
            { id: 'view.alwaysOnTop', label: t('窗口置顶'), checked: alwaysOnTop }
          ]
        },
        { id: 'view.refresh', label: t('刷新'), shortcut: 'F5' },
        { id: 'view.reload', label: t('重新载入') }
      ]
    },
    {
      id: 'query', label: t('查询'), mnemonic: 'Q', items: [
        { id: 'query.run', label: t('执行'), shortcut: 'Ctrl+R', disabled: activeTabObj?.kind !== 'query' },
        { id: 'query.runAll', label: t('执行全部'), shortcut: 'Ctrl+Shift+Enter', disabled: activeTabObj?.kind !== 'query' },
        { id: 'query.stop', label: t('停止'), shortcut: 'Ctrl+T', disabled: activeTabObj?.kind !== 'query' },
        { id: 'query.explain', label: t('解释'), disabled: activeTabObj?.kind !== 'query' },
        { kind: 'sep' },
        { id: 'query.new', label: t('新建查询'), shortcut: 'Ctrl+N' },
        { id: 'query.save', label: t('保存查询'), shortcut: 'Ctrl+S', disabled: activeTabObj?.kind !== 'query' },
        { id: 'query.saveAs', label: t('另存为…'), shortcut: 'Ctrl+Shift+S', disabled: activeTabObj?.kind !== 'query' }
      ]
    },
    {
      id: 'format', label: t('格式'), mnemonic: 'O', items: [
        {
          id: 'fmt.indentMenu', label: t('缩进'), children: [
            { id: 'fmt.indent', label: t('增加缩进') },
            { id: 'fmt.outdent', label: t('减少缩进') }
          ]
        },
        {
          id: 'fmt.commentMenu', label: t('注释'), children: [
            { id: 'fmt.comment', label: t('注释') },
            { id: 'fmt.uncomment', label: t('取消注释') }
          ]
        },
        {
          id: 'fmt.caseMenu', label: t('转换大小写'), children: [
            { id: 'fmt.upper', label: t('大写') },
            { id: 'fmt.lower', label: t('小写') },
            { id: 'fmt.initcap', label: t('首字母大写') }
          ]
        },
        { kind: 'sep' },
        { id: 'fmt.beautify', label: t('美化 SQL') },
        { id: 'fmt.beautifyOptions', label: t('美化 SQL 选项…') },
        { id: 'fmt.simplify', label: t('简化 SQL') }
      ]
    },
    {
      id: 'fav', label: t('收藏夹'), mnemonic: 'A', items: [
        { id: 'fav.add', label: t('添加到收藏夹…') },
        { kind: 'sep' },
        // 收藏夹按序号排列，默认 Ctrl+1..9 打开对应收藏（可在选项→快捷键改绑，菜单显示跟随绑定）
        ...(favorites.length
          ? favorites.slice(0, 9).map((f, i) => ({ id: 'fav.open.' + f.at, label: `${i + 1}. ${f.name}`, shortcut: resolveShortcuts(settings.shortcuts)[`favorite${i + 1}`] || undefined }))
          : [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ id: `fav.empty.${n}`, label: `${n}. ` + t('（空）'), disabled: true }))),
        { kind: 'sep' },
        { id: 'fav.clear', label: t('清除收藏夹…'), disabled: !favorites.length }
      ]
    },
    {
      id: 'tools', label: t('工具'), mnemonic: 'T', items: [
        { id: 'tools.transfer', label: t('数据传输…') },
        { id: 'tools.datagen', label: t('数据生成…') },
        { id: 'tools.sync', label: t('数据同步…') },
        { id: 'tools.structsync', label: t('结构同步…') },
        { kind: 'sep' },
        { id: 'tools.console', label: t('命令行界面…'), shortcut: 'F6' },
        {
          id: 'tools.monitorMenu', label: t('服务器监控'), children: [
            { id: 'tools.monitor', label: t('服务器状态…') },
            { id: 'tools.users', label: t('用户与角色…') }
          ]
        },
        { id: 'tools.findInDb', label: t('在数据库或模式中查找…'), disabled: !gridReady },
        { id: 'tools.history', label: t('历史日志…'), shortcut: 'Ctrl+L' },
        { kind: 'sep' },
        { id: 'tools.backup', label: t('备份数据库…'), hint: t('生成可还原的备份文件') },
        { id: 'tools.restore', label: t('还原备份…'), hint: t('从备份文件还原到数据库') },
        { id: 'tools.import', label: t('导入向导…'), hint: t('文件导入到表') },
        { id: 'tools.export', label: t('导出向导…'), hint: t('整表或多表导出到文件') },
        { kind: 'sep' },
        { id: 'tools.options', label: t('选项…'), shortcut: 'Ctrl+,' }
      ]
    },
    {
      id: 'window', label: t('窗口'), mnemonic: 'W', items: [
        { id: 'win.next', label: t('下一个窗口'), shortcut: 'Ctrl+Tab' },
        { id: 'win.prev', label: t('上一个窗口'), shortcut: 'Ctrl+Shift+Tab' },
        { kind: 'sep' },
        { id: 'win.alwaysOnTop', label: t('窗口置顶'), checked: alwaysOnTop }
      ]
    },
    {
      id: 'help', label: t('帮助'), mnemonic: 'H', items: [
        { id: 'help.docs', label: t('使用文档…') },
        { id: 'help.shortcuts', label: t('键盘快捷键…') },
        { id: 'help.update', label: t('检查更新…') },
        { kind: 'sep' },
        { id: 'help.about', label: t('关于 GewuDB…') }
      ]
    }
  ]

  /** 新建对象：无连接/库时给出明确提示 */
  const newObjectOf = (kind: 'table' | 'view' | 'function' | 'query' | 'user' | 'model' | 'db') => {
    const cid = activeConn()
    if (!cid) { toast(t('请先新建或选择一个连接'), 'err'); return }
    const db = activeTabObj?.database || ''
    if (kind === 'db') { toast(t('请在左侧连接上右键「新建数据库」'), 'info'); return }
    if (kind === 'table') {
      if (!db) { toast(t('请先在左侧打开一个数据库'), 'err'); return }
      setDesignerNew({ connId: cid, db }); return
    }
    if (kind === 'view') { toolbarTemplate('view'); return }
    if (kind === 'function') { toolbarTemplate('function'); return }
    if (kind === 'query') { newQuery(); return }
    if (kind === 'user') { setMonitor({ conn: cid, tab: 'users' }); return }
  }

  /** 文件 → 打开外部文件：读取 .sql 文本到新查询标签 */
  const openExternalSql = async () => {
    const path = await window.api.file.openPath([{ name: t('SQL 文件'), extensions: ['sql', 'txt'] }, { name: t('所有文件'), extensions: ['*'] }])
    if (!path) return
    const text = await window.api.file.readText(path)
    if (text == null) { toast(t('读取文件失败'), 'err'); return }
    const name = path.split(/[\\/]/).pop() || t('查询')
    addTab({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query', title: name, connId: activeConn() || '', database: '', sql: text })
  }

  /** 文件 → 另存为外部文件：把当前查询 SQL 写到用户选择的文件 */
  const saveExternalSql = async () => {
    window.dispatchEvent(new Event('gewudb:flush-sql'))
    const tab = useStore.getState().tabs.find(x => x.id === activeTab && x.kind === 'query')
    if (!tab) { toast(t('当前没有可保存的查询'), 'info'); return }
    const path = await window.api.file.savePath(`${tab.title || 'query'}.sql`, [{ name: 'SQL', extensions: ['sql'] }])
    if (!path) return
    const r = await window.api.file.writeText(path, tab.sql || '')
    if (r.ok) toast(t('已保存'), 'ok'); else toast(r.message, 'err')
  }

  /**
   * 保存查询：
   * - 已保存过的查询 → 直接覆盖，按 Ctrl+S 不会有任何弹窗；
   * - 新查询 / 另存为 → 弹「保存为」（查询名 / 保存位置 / 连接 / 模式）。
   */
  const saveActiveQuery = (forceAs = false) => {
    const tab = tabs.find(x => x.id === activeTab)
    if (!tab || tab.kind !== 'query') { toast(t('当前没有可保存的查询'), 'info'); return }
    void saveQueryTab(tab.id, forceAs)
  }

  /** 打开「保存为」并把结果 Promise 化（关闭标签时选「保存」需要等它落盘） */
  const openSaveDialog = (tabId: string, defaultName: string, asNew: boolean) =>
    new Promise<boolean>(resolve => setSaveDialog({ tabId, defaultName, asNew, resolve }))

  /** 保存指定标签；返回是否已保存（用户取消「保存为」→ false） */
  const saveQueryTab = async (tabId: string, forceAs = false): Promise<boolean> => {
    window.dispatchEvent(new Event('gewudb:flush-sql'))
    const tab = useStore.getState().tabs.find(x => x.id === tabId)
    if (!tab || tab.kind !== 'query') return false
    if (!forceAs && tab.queryId) return await overwriteQuery(tabId)
    // asNew：另存为必须新建一个查询对象，不能把原来的覆盖掉
    return await openSaveDialog(tabId, tab.queryId ? `${tab.title} - 副本` : t('查询'), forceAs)
  }

  /** 直接覆盖已保存的查询 */
  const overwriteQuery = async (tabId: string): Promise<boolean> => {
    const st = useStore.getState()
    const tab = st.tabs.find(x => x.id === tabId)
    if (!tab?.queryId) return false
    try {
      const q = await window.api.queries.save({
        id: tab.queryId, name: tab.title, connId: tab.connId, database: tab.database || '', sql: tab.sql || ''
      })
      st.updateTab(tabId, { title: q.name, savedSql: q.sql })
      st.refreshTree()
      toast(t('已保存「{n}」', { n: q.name }), 'ok')
      return true
    } catch (e: any) { toast(t('保存失败：{msg}', { msg: m(e?.message) }), 'err'); return false }
  }

  /** 「保存为」确认：新建（另存为时不带 id，等价于新增一个查询对象） */
  const commitSaveQuery = async (v: { name: string; connId: string; database: string }) => {
    const dlg = saveDialog
    if (!dlg) return
    const st = useStore.getState()
    const tab = st.tabs.find(x => x.id === dlg.tabId)
    if (!tab) { setSaveDialog(null); return }
    try {
      const q = await window.api.queries.save({
        // 「另存为」不传 id → 新建；普通保存沿用当前查询 id 覆盖
        id: dlg.asNew ? undefined : tab.queryId, name: v.name, connId: v.connId, database: v.database, sql: tab.sql || ''
      })
      st.updateTab(dlg.tabId, { queryId: q.id, title: q.name, savedSql: q.sql, connId: q.connId, database: q.database })
      setSaveDialog(null)
      dlg.resolve?.(true)
      st.refreshTree()
      toast(t('已保存「{n}」', { n: q.name }), 'ok')
    } catch (e: any) { toast(t('保存失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  const onCommand = (id: string) => {
    // 收藏夹编号清空
    if (id.startsWith('fav.open.')) {
      const at = Number(id.slice(9))
      const fav = favorites.find(f => f.at === at)
      if (fav) { const cid = activeConn() || ''; addTab({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), kind: 'query', title: fav.name, connId: cid, database: '', sql: fav.sql }) }
      return
    }
    if (id.startsWith('fav.empty.')) return
    if (id.startsWith('file.recent.')) {
      if (id === 'file.recent.empty') return
      const idx = Number(id.split('.').pop())
      const r = recentSql[idx]
      if (r) { const cid = activeConn() || ''; addTab({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), kind: 'query', title: r.name || t('查询'), connId: cid, database: '', sql: r.sql }) }
      return
    }
    if (id.startsWith('edit.copyAs.')) {
      const fmt = id.split('.').pop() as string
      gridOp('copyAs', { format: fmt })
      return
    }
    if (id.startsWith('file.exportResult.')) {
      const fmt = id.split('.').pop() as string
      gridOp('exportResult', { format: fmt })
      return
    }
    switch (id) {
      // ——— 文件 ———
      case 'file.newConnection': newConnection(); break
      case 'file.newQuery': case 'query.new': newQuery(); break
      case 'file.newDb': newObjectOf('db'); break
      case 'file.newTable': newObjectOf('table'); break
      case 'file.newView': newObjectOf('view'); break
      case 'file.newFunction': newObjectOf('function'); break
      case 'file.newUser': newObjectOf('user'); break
      case 'file.openExternal': void openExternalSql(); break
      case 'file.saveAsExternal': void saveExternalSql(); break
      case 'file.save': case 'query.save': saveActiveQuery(); break
      case 'file.saveAs': case 'query.saveAs': saveActiveQuery(true); break
      case 'file.closeWindow': void window.api.win.close(); break
      case 'file.closeTab': closeTabSafe(activeTab); break
      case 'file.closeAll': closeAllTabsSafe(); break
      case 'file.exit': void window.api.app.quit(); break
      // ——— 编辑 ———
      case 'edit.setEmpty': gridOp('setValue', { kind: 'empty' }); break
      case 'edit.setNull': gridOp('setValue', { kind: 'null' }); break
      case 'edit.copy': gridOp('copy'); break
      case 'edit.paste': gridOp('paste'); break
      case 'edit.saveData': gridOp('saveData'); break
      case 'edit.deleteRecord': gridOp('delete'); break
      // openFind 会按真实焦点决定开编辑器那条还是结果集那条，这里不再额外广播网格命令
      case 'edit.find': case 'edit.replace': openFind(); break
      case 'edit.findNext': doFind(true); break
      case 'edit.gotoRecord': {
        void askText(t('前往记录（输入行号）'), '1').then(v => {
          if (v) gridOp('gotoRecord', { index: Math.max(1, Number(v) || 1) })
        })
        break
      }
      // ——— 查看 ———
      case 'view.sidebar': setSidebar(!sidebarOpen); break
      case 'view.search': setSidebar(true); break
      case 'view.result.form': case 'view.result.text': case 'view.result.grid':
      case 'view.result.hex': case 'view.result.image': case 'view.result.web': {
        const key = id.split('.').pop() as string
        if (key === 'grid' || key === 'form') {
          setResultView(key)
          gridOp('viewMode', { mode: key })
        } else {
          const fmt = key === 'text' ? 'text' : key
          setCellFmt(fmt as 'text' | 'hex' | 'image' | 'web')
          gridOp('cellFormat', { fmt })
        }
        break
      }
      case 'view.status': setStatusBar(!statusBarOpen); break
      case 'view.profile': setStatusBar(!statusBarOpen); break
      case 'view.wrap': case 'view.wordWrap': {
        const next = !wordWrap
        setSettings({ ...settings, wordWrap: next } as any)
        void window.api.app.saveSettings({ ...settings, wordWrap: next } as any)
        break
      }
      case 'view.alwaysOnTop': case 'win.alwaysOnTop':
        void toggleAlwaysOnTop()
        break
      case 'view.refresh': refreshTree(); break
      case 'view.reload': void window.api.app.reload(); break
      // ——— 查询 ———
      case 'query.run': window.dispatchEvent(new CustomEvent('gewudb:query-run')); break
      case 'query.runAll': window.dispatchEvent(new CustomEvent('gewudb:query-run-all')); break
      case 'query.stop': window.dispatchEvent(new CustomEvent('gewudb:query-stop')); break
      case 'query.explain': window.dispatchEvent(new CustomEvent('gewudb:query-explain')); break
      // ——— 格式 ———
      case 'fmt.upper': case 'fmt.lower': case 'fmt.initcap': case 'fmt.indent': case 'fmt.comment': case 'fmt.uncomment':
        useStore.getState().requestFormat(id.split('.')[1]); break
      case 'fmt.outdent': toast(t('减少缩进：请选中多行后按 Shift+Tab'), 'info'); break
      case 'fmt.beautify': useStore.getState().requestFormat('indent'); break
      case 'fmt.beautifyOptions': setPanel('settings'); break
      case 'fmt.simplify': useStore.getState().requestFormat('simplify'); break
      // ——— 收藏夹 ———
      case 'fav.add': {
        const tab = tabs.find(x => x.id === activeTab && x.kind === 'query')
        if (!tab?.sql) { toast(t('当前没有可收藏的 SQL'), 'err'); break }
        void askText(t('收藏名称'), tab.sql.trim().split('\n')[0].slice(0, 30) || 'SQL').then(name => {
          if (name) { useStore.getState().addFavorite(name, tab.sql || ''); toast(t('已添加到收藏夹'), 'ok') }
        })
        break
      }
      case 'fav.clear': void confirmOk({ tone: 'warning', message: t('确定清除收藏夹吗？收藏的查询将被永久删除。') }).then(ok => { if (ok) { useStore.getState().clearFavorites(); toast(t('已清除收藏夹'), 'ok', { important: true }) } }); break
      // ——— 工具 ———
      case 'file.import': case 'tools.import': setWizard({ kind: 'import' }); break
      case 'file.export': case 'tools.export': setWizard({ kind: 'export' }); break
      case 'tools.backup': setWizard({ kind: 'backup' }); break
      case 'tools.transfer': setWizard({ kind: 'transfer' }); break
      case 'tools.sync': setWizard({ kind: 'sync' }); break
      case 'tools.structsync': setStructSync({}); break
      case 'tools.datagen': setDataGen({}); break
      case 'tools.restore': setRestore({}); break
      case 'tools.console': toolbarTemplate('other'); break
      case 'tools.monitor': setMonitor({ tab: 'status' }); break
      case 'tools.users': setMonitor({ tab: 'users' }); break
      case 'tools.findInDb': {
        const el = document.getElementById('tree-search-input') as HTMLInputElement | null
        if (el) { el.focus(); el.select() }
        break
      }
      case 'tools.options': setPanel('settings'); break
      case 'tools.history': openHistoryTab(); break
      // ——— 窗口 ———
      case 'win.next': case 'win.prev': {
        if (tabs.length < 2) break
        const i = Math.max(0, tabs.findIndex(x => x.id === activeTab))
        const d = id === 'win.next' ? 1 : -1
        setActiveTab(tabs[(i + d + tabs.length) % tabs.length].id)
        break
      }
      // ——— 帮助 ———
      case 'help.docs': case 'help.shortcuts': setPanel('help'); break
      case 'help.update': void checkForUpdate(false); break
      case 'help.about':
        setPanel('settings')
        // 切到「关于我们」页：OptionsDialog 内部 section 状态由自定义事件驱动
        setTimeout(() => window.dispatchEvent(new CustomEvent('gewudb:open-about')), 0)
        break
      default: break
    }
  }

  /** 检查更新：手动打开对话框；启动静默检查发现新版本时自动弹出提醒（版本 + 更新说明） */
  const checkForUpdate = React.useCallback(async (silent: boolean) => {
    if (!silent) { setUpdateInitial(null); setUpdateDialogOpen(true); return }
    if (useStore.getState().settings.autoCheckUpdate === false) return
    try {
      const r = await window.api.app.checkUpdate()
      setUpdateAvailable(r.available)
      // 发现新版本：自动提醒一次（同一版本本次运行只弹一次；「忽略此版本」后接口返回 available=false）
      if (r.available && r.latest && !updateNotifiedRef.current.has(r.latest)) {
        updateNotifiedRef.current.add(r.latest)
        setUpdateInitial(r)
        setUpdateDialogOpen(true)
      }
    } catch { /* 静默检查失败不影响使用 */ }
  }, [])

  useEffect(() => {
    // 启动后延迟 3 秒做一次静默检查，避免占用启动路径；整个运行期只跑这一次
    // 是否启用在触发时读设置（checkForUpdate 内部判断），这里不依赖 settings，
    // 免得用户在设置里切换「启动时自动检查更新」时又触发一次检查
    const timer = setTimeout(() => void checkForUpdate(true), 3000)
    return () => clearTimeout(timer)
  }, [checkForUpdate])

  useEffect(() => {
    // 更新对话框重新检查后同步标题栏按钮状态（不弹窗）
    const onState = (e: Event) => {
      const r = (e as CustomEvent).detail as { available?: boolean }
      setUpdateAvailable(!!r?.available)
    }
    window.addEventListener('gewudb:update-state', onState)
    return () => window.removeEventListener('gewudb:update-state', onState)
  }, [])

  // 全局快捷键（菜单栏中的 Alt 助记符由 MenuBar 处理）
  // 组合键来自「选项 → 快捷键」，可自定义；这里只负责把命令分发到对应动作
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const st = useStore.getState()
      const map = resolveShortcuts(st.settings.shortcuts)
      // closeDialog 由打开的浮层自己监听（useEscClose 等），全局不分发也不 preventDefault，
      // 否则 Esc 会被这里吞掉，下拉菜单/单元格编辑等依赖 Esc 的默认行为全部失灵。
      // 编辑器专属命令（注释/大小写）由 CodeMirror keymap 处理，全局同样不吞键。
      const cmd = Object.keys(map).find(id => id !== 'closeDialog' && !EDITOR_ONLY_SHORTCUTS.has(id) && map[id] && matchCombo(e, map[id]))
      if (!cmd) return
      // 收藏夹 favorite1…9（默认 Ctrl+1…9）：空位也要提示，不能静默无反应
      const favMatch = /^favorite([1-9])$/.exec(cmd)
      if (favMatch) {
        e.preventDefault()
        const fav = st.favorites[Number(favMatch[1]) - 1]
        if (!fav) { toast(t('收藏夹第 {n} 项为空', { n: favMatch[1] }), 'info'); return }
        const cid = (connections.find(c => connectedIds.includes(c.id)) || connections[0])?.id || ''
        addTab({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), kind: 'query', title: fav.name, connId: cid, database: '', sql: fav.sql })
        return
      }
      // 查找下一个只在查找条打开时生效（否则 F3 会抢掉别的用途）
      if (cmd === 'findNext' && !st.findBarOpen) return
      /**
       * 编辑器内部已经由 CodeMirror keymap 处理过 Ctrl+R。
       * CodeMirror 只 preventDefault、不阻止冒泡，事件仍会来到 window，
       * 这里若再分发一次「运行」，同一个脚本会被执行两遍
       * —— 表现是 INSERT 报重复主键、sleep 耗时翻倍、DELETE 跑两次。
       */
      if ((cmd === 'runQuery' || cmd === 'runCurrent' || cmd === 'runAll') && (e.target as HTMLElement)?.closest?.('.cm-editor')) return
      e.preventDefault()
      switch (cmd) {
        case 'newConnection': st.setSidebar(true); st.setConnectionDialog({ open: true }); break
        case 'newQuery': newQuery(); break
        case 'save': saveActiveQuery(); break
        case 'saveAs': saveActiveQuery(true); break
        case 'closeTab': closeTabSafe(st.activeTab); break
        case 'importWizard': setWizard({ kind: 'import' }); break
        case 'exportWizard': setWizard({ kind: 'export' }); break
        case 'find': openFind(); break
        case 'findNext': doFind(true); break
        case 'replace': openFind(); break
        case 'gotoRecord': gridOp('focus'); break
        case 'runQuery': case 'runCurrent': window.dispatchEvent(new CustomEvent('gewudb:query-run')); break
        case 'runAll': window.dispatchEvent(new CustomEvent('gewudb:query-run-all')); break
        case 'stopQuery': window.dispatchEvent(new CustomEvent('gewudb:query-stop')); break
        case 'refreshTree': st.refreshTree(); break
        case 'toggleSidebar': st.setSidebar(!st.sidebarOpen); break
        case 'alwaysOnTop': void toggleAlwaysOnTop(); break
        case 'console': toolbarTemplate('other'); break
        case 'history': openHistoryTab(); break
        case 'options': setPanel('settings'); break
        case 'nextTab': onCommand('win.next'); break
        case 'prevTab': onCommand('win.prev'); break
        default: break
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })

  /**
   * 查询窗口工具栏的「保存」按钮：
   * 复用同一套保存流程 —— 已保存的直接覆盖，新查询弹「保存为」。
   */
  useEffect(() => {
    const onSave = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      if (d.tabId && d.tabId !== useStore.getState().activeTab) return
      saveActiveQuery(!!d.as)
    }
    window.addEventListener('gewudb:save-query', onSave as EventListener)
    return () => {
      window.removeEventListener('gewudb:save-query', onSave as EventListener)
    }
  })

  // 最大化状态：标题栏按钮在「最大化／向下还原」间切换（窗口 resize 后回读）
  useEffect(() => {    let raf = 0
    const sync = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => { void window.api.win.isMaximized().then(v => setMaximized(!!v)).catch(() => {}) })
    }
    sync()
    window.addEventListener('resize', sync)
    return () => { window.removeEventListener('resize', sync); cancelAnimationFrame(raf) }
  }, [])

  // 标题栏菜单：点击外部关闭；Esc 走统一浮层栈（只关最上层）
  useEscClose(() => setMenuPop(null), !!menuPop)
  useEffect(() => {
    if (!menuPop) return
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('.tb-menu-pop, .menu-dropdown, .titlebar')) setMenuPop(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [menuPop])

  // Alt + F/E/V/T/H… 直接展开对应菜单（菜单栏不再常驻，助记符保留）
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const hit = menus.find(m => m.mnemonic.toLowerCase() === e.key.toLowerCase())
      if (!hit) return
      e.preventDefault()
      setMenuPop({ x: 10, y: 34, open: hit.id })
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })

  return (
    <div className="app">
      {/* 亮色标题抬头：窗口标题 + 窗口按钮 */}
      <div className="app-head"
        onDoubleClick={e => {
          if ((e.target as HTMLElement).closest('.win-controls')) return
          void window.api.win.toggleMaximize().then(v => setMaximized(!!v))
        }}>
        <span className="ah-icon"><Icon name="database" size={14} /></span>
        <span className="ah-title" title={activeTabObj?.title || 'GewuDB'}>
          {activeTabObj ? `${activeTabObj.title} - GewuDB` : 'GewuDB'}
        </span>
        <div className="spacer" />
        <div className="win-controls">
          <button className="win-btn" title={t('最小化')} aria-label={t('最小化')} onClick={() => void window.api.win.minimize()}>
            <Icon name="minus" size={16} />
          </button>
          <button className="win-btn" title={maximized ? t('向下还原') : t('最大化')} aria-label={maximized ? t('向下还原') : t('最大化')}
            onClick={() => void window.api.win.toggleMaximize().then(v => setMaximized(!!v))}>
            <Icon name={maximized ? 'restore' : 'square'} size={14} />
          </button>
          <button className="win-btn close" title={t('关闭')} aria-label={t('关闭')} onClick={() => void window.api.win.close()}>
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>

      {/* 顶部栏：左侧 连接配置（新建连接合并在菜单内）/ 新建查询 / 窗口置顶，右侧 设置（含外观） */}
      <div className="titlebar"
        onContextMenu={e => { e.preventDefault(); setMenuPop({ x: e.clientX, y: e.clientY }) }}
        onDoubleClick={e => {
          if ((e.target as HTMLElement).closest('.tb-btn, .win-controls, .menubar')) return
          void window.api.win.toggleMaximize().then(v => setMaximized(!!v))
        }}>
        {!sidebarOpen && <button type="button" className="tb-btn icon" title={t('展开侧边栏')} aria-label={t('展开侧边栏')}
          onClick={() => setSidebar(true)}><Icon name="chevronsRight" size={15} /></button>}
        <ConnectionConfigMenu onNewConnection={newConnection} />
        <button type="button" className="tb-btn" title={t('新建查询（Ctrl+N）')} onClick={newQuery}>
          <Icon name="filePlus" size={14} /><span>{t('新建查询')}</span>
        </button>
        <span className="tb-sep" />
        <button type="button" className={`tb-btn icon ${alwaysOnTop ? 'active' : ''}`} aria-pressed={alwaysOnTop}
          title={alwaysOnTop ? t('取消窗口置顶') : t('窗口置顶')} aria-label={t('窗口置顶')}
          onClick={() => void toggleAlwaysOnTop()}>
          {/* 置顶与否：同一枚图钉，靠按钮底色（强调色淡填充）+ 图标配色区分 */}
          <Icon name="pin" size={15} />
        </button>
        <div className="spacer" />
        {/* 检查更新：未配置/无更新时是普通图标，发现新版本时变成蓝色「更新」按钮 */}
        <button type="button" className={`tb-btn update-btn ${updateAvailable ? 'available' : ''}`}
          title={updateAvailable ? t('发现新版本，点击更新') : t('检查更新')} aria-label={t('检查更新')}
          onClick={() => void checkForUpdate(false)}>
          <Icon name="cloudDownload" size={15} />
          {updateAvailable && <span>{t('更新')}</span>}
        </button>
        {/* 历史：顶部「历史」按钮，打开历史日志工作区 */}
        <button type="button" className="tb-btn" title={t('历史（Ctrl+L）')} aria-label={t('历史')}
          onClick={openHistoryTab}><Icon name="history" size={15} /><span>{t('历史')}</span></button>
        {/* 选项：齿轮 + 文字（外观等全部配置在「选项 → 常规」里） */}
        <button type="button" className="tb-btn" title={t('选项（Ctrl+,）')} aria-label={t('选项')}
          onClick={() => setPanel('settings')}><Icon name="settings" size={15} /><span>{t('选项')}</span></button>
      </div>

      {/* 标题栏右键 / Alt+助记符 弹出的完整菜单（已去掉常驻工具栏） */}
      {menuPop && <div className="tb-menu-pop" style={{ left: menuPop.x, top: menuPop.y }}>
        <MenuBar menus={menus} initialOpen={menuPop.open} onCommand={id => { setMenuPop(null); onCommand(id) }} />
      </div>}

      <div className="main" style={{ '--sb-w': `${sbWidth}px` } as React.CSSProperties}>
        {sidebarOpen && <>
          <Sidebar onWizard={openWizard} onMonitor={(conn, tab) => setMonitor({ conn, tab })}  onOpenBackup={openBackupTab} onNewBackup={(conn, db) => setBackupNew({ conn, db })} onRestoreFile={(conn, db, file) => setRestore({ conn, db, file })} onBeforeDisconnect={closeConnTabsSafe} />
          <div className="sb-resizer" title={t('拖动以调整宽度（方向键调整，双击复位）')} onMouseDown={startSidebarResize}
            role="separator" aria-orientation="vertical" aria-label={t('调整侧栏宽度')}
            aria-valuemin={180} aria-valuemax={560} aria-valuenow={Math.round(sbWidth)} tabIndex={0}
            onKeyDown={e => {
              const step = e.shiftKey ? 32 : 8
              let w: number | null = null
              if (e.key === 'ArrowLeft') w = sbWidth - step
              else if (e.key === 'ArrowRight') w = sbWidth + step
              else if (e.key === 'Home') w = 180
              else if (e.key === 'End') w = 560
              if (w === null) return
              e.preventDefault()
              w = Math.max(180, Math.min(560, Math.round(w)))
              setSbWidth(w); localStorage.setItem('gewudb.sidebarWidth', String(w))
            }}
            onDoubleClick={() => { setSbWidth(268); localStorage.setItem('gewudb.sidebarWidth', '268') }} />
        </>}
        <div className="workarea">
          {/* 启动首页不显示标签栏，有标签后再出现 */}
          {/* 连接标签栏：上面是连接名称（按连接配置颜色展示，只显示有打开窗口的连接） */}
          <div ref={connTabsRef} className="conn-tabs" style={tabs.length === 0 ? { display: 'none' } : undefined}
            onWheel={wheelScrollX}>
            {connGroups.map(g => {
              const isActive = g.key === activeConnKey
              return <div key={g.key || '\u0000unassigned'}
                className={`conn-tab ${isActive ? 'active' : ''} ${g.color ? 'has-color' : ''}`}
                title={t('{name} · {n} 个窗口', { name: g.name, n: g.count })}
                style={g.color ? { '--conn-color': g.color } as React.CSSProperties : undefined}
                onClick={() => switchConnGroup(g.key)}>
                {g.key
                  ? <DbTypeIcon type={g.type} size={15} connected />
                  : <span className="ct-icon"><Icon name="folder" size={13} /></span>}
                <span className="ct-name">{g.name}</span>
                <span className="ct-count">{g.count}</span>
              </div>
            })}
          </div>
          {/* 窗口标签栏：当前连接下的表 / 查询等窗口 */}
          <div ref={tabsRef} className="tabs" style={tabs.length === 0 ? { display: 'none' } : undefined}
            onWheel={wheelScrollX}>
            {groupTabs.map(t => {
              // 外观：按连接颜色给标签页加一条细色条（默认关闭）
              const tabColor = settings.colorTabs && t.connId ? connections.find(c => c.id === t.connId)?.color : undefined
              // 查询有未保存修改时标签名前加「*」（已保存的比对 SQL 正文，新查询只要有内容）
              const dirty = t.kind === 'query' && (t.queryId ? (t.sql || '') !== (t.savedSql ?? '') : !!(t.sql || '').trim())
              // 表标签的标题已折叠为「表名 · 库名」，悬停再给完整信息（表名 @库 (连接) - 表）
              const tabTip = t.kind === 'table' && t.table
                ? `${t.table} @${t.database} (${connections.find(c => c.id === t.connId)?.name || t.connId})`
                : t.title
              return <div key={t.id} className={`tab ${t.id === activeTab ? 'active' : ''} ${tabColor ? 'colored' : ''}`}
                title={tabTip}
                style={tabColor ? { '--tab-color': tabColor } as React.CSSProperties : undefined}
                onClick={() => setActiveTab(t.id)}
                onContextMenu={e => { e.preventDefault(); setActiveTab(t.id); setTabMenu({ x: e.clientX, y: e.clientY, tabId: t.id }) }}
                onAuxClick={e => { if (e.button === 1) closeTabSafe(t.id) }}>
                <Icon name={t.kind === 'query' ? 'queryFile' : t.kind === 'backup' ? 'backup' : t.kind === 'objects' ? 'folder' : 'table'} size={13} color={t.kind === 'query' ? 'var(--fg-2)' : t.kind === 'backup' ? 'var(--green)' : t.kind === 'objects' ? 'var(--fg-2)' : 'var(--cyan)'} />
                <span className="t-label" title={tabTip}>{dirty ? '* ' : ''}{t.title}</span>
                {/* 表列表（原「对象」）等所有标签都可关闭 */}
                <span className="t-close" onClick={e => { e.stopPropagation(); closeTabSafe(t.id) }}>×</span>
              </div>
            })}
            <div className="tabbar-add" onClick={newQuery} title={t('新建查询')}><Icon name="plus" size={14} /></div>
          </div>
          {findBarOpen && ['query', 'table'].includes(tabs.find(t => t.id === activeTab)?.kind || '') && <div className="findbar">
            <Icon name="search" size={14} color="var(--fg-3)" />
            <input ref={findInput} className="input" value={find.query} placeholder={t('查找:')}
              onChange={e => setFindQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); doFind(true) }
                if (e.key === 'Escape') { e.preventDefault(); closeFind() }
              }} />
            <span className="find-count">{find.query.trim()
              ? t('找到 {n} 处', { n: find.editor })
              : ''}</span>
            <button className="btn ghost" onClick={() => doFind(true)}>{t('查找下一个')}</button>
            <button className="btn ghost icon" title={t('关闭查找')} onClick={closeFind}><Icon name="close" /></button>
          </div>}
          <div className="tab-content">
            {tabs.length === 0 && <WelcomeScreen
              onNewConnection={newConnection}
              onNewQuery={newQuery}
              onOpenConnection={c => void openFromHome(c)}
              onOpenHistory={openHistoryTab}
              onOpenSettings={() => setPanel('settings')}
              onOpenSql={openFromHistory}
            />}
            {tabs.map(t => <div key={t.id} className={`tab-pane ${t.id === activeTab ? 'active' : ''}`}>
              <ErrorBoundary label={t.title} onReset={() => closeTab(t.id)}>
                {t.kind === 'query' && (tabMounted(t.id)
                  ? <React.Suspense fallback={<div className="modal-lazy-loading" />}><MemoQueryEditor tabId={t.id} connId={t.connId} database={t.database || ''} /></React.Suspense>
                  : <TabDormant title={t.title} onActivate={() => setActiveTab(t.id)} />)}
                {t.kind === 'table' && (tabMounted(t.id)
                  ? <React.Suspense fallback={<div className="modal-lazy-loading" />}><MemoTableDataView tabId={t.id} connId={t.connId} database={t.database || ''} table={t.table || ''} /></React.Suspense>
                  : <TabDormant title={t.title} onActivate={() => setActiveTab(t.id)} />)}
                {t.kind === 'objects' && <React.Suspense fallback={<div className="modal-lazy-loading" />}><ObjectListPanel connId={t.connId} database={t.database || ''} category={t.category || 'table'} /></React.Suspense>}
                {t.kind === 'history' && <React.Suspense fallback={<div className="modal-lazy-loading" />}><HistoryPanel active={t.id === activeTab} onClose={() => closeTabSafe(t.id)} onRestore={openFromHistory} /></React.Suspense>}
                {t.kind === 'backup' && <React.Suspense fallback={<div className="modal-lazy-loading" />}><BackupPanel connId={t.connId} db={t.database || ''} refreshToken={backupDoneToken} initialFile={t.file} fileToken={t.fileToken}
                  onNewBackup={() => setBackupNew({ conn: t.connId, db: t.database || '' })}
                  onRestore={filePath => setRestore({ conn: t.connId, db: t.database, file: filePath })}
                  onRestoreDialog={() => setRestore({ conn: t.connId, db: t.database })} /></React.Suspense>}
              </ErrorBoundary>
            </div>)}
          </div>
          {statusBarOpen && <div className={`statusbar ${statusInfo.mode === 'query' && activeTabObj?.kind === 'query' ? 'sb-query' : ''}`}>
            {statusInfo.mode === 'query' && activeTabObj?.kind === 'query' ? <>
              {/* 查询标签：整条状态栏 —— 左「执行的 SQL」，右「只读 / 运行时间 / 第 N 条记录 / 分页 / 导航」 */}
              <span className="sb-sql" title={statusInfo.sql || ''}>{statusInfo.sql || t('就绪')}</span>
              {notice && <span className={`sb-msg ${notice.kind}`} title={notice.detail ? `${notice.text}\n${notice.detail}` : notice.text}>{notice.text}</span>}
              <JobCapsules />
              {statusInfo.running && <span className="sb-live"><span className="spinner" /> {t('执行中')}</span>}
              <div className="spacer" />
              {statusInfo.running && statusInfo.rowCount != null && <span>{t('已取回 {n} 行', { n: statusInfo.rowCount.toLocaleString() })}</span>}
              {/* 不可编辑时打「只读」；能改的时候状态栏不挂任何标记 */}
              {!statusInfo.running && statusInfo.rowCount != null && statusInfo.readOnly &&
                <span className="sb-ro" title={statusInfo.roWhy || t('结果集为只读')}>{t('只读')}</span>}
              {/* 没有耗时就不占位 */}
              {statusInfo.durationMs != null && <span className="sb-time">{t('运行时间:')} {sbSec(statusInfo.durationMs)}</span>}
              {statusInfo.recordPos && <span className="sb-pos">{statusInfo.recordPos}</span>}
              {statusInfo.pageSize != null && <>
                <label className="sb-size" title={t('每页行数')}>
                  {t('分页')}
                  <select value={statusInfo.pageSize} disabled={!!statusInfo.pageBusy}
                    onChange={e => queryNav({ op: 'size', size: Number(e.target.value) })}>
                    {RESULT_PAGE_SIZES.map(n => <option key={n} value={n}>{t('{n} 行', { n })}</option>)}
                  </select>
                </label>
                <div className="rf-nav">
                  <button className="rf-btn" disabled={!statusInfo.canPrev} title={t('首页')} onClick={() => queryNav({ op: 'first' })}><Icon name="skipStart" size={15} /></button>
                  <button className="rf-btn" disabled={!statusInfo.canPrev} title={t('上一页')} onClick={() => queryNav({ op: 'prev' })}><Icon name="chevronLeft" size={15} /></button>
                  {(statusInfo.pageCount == null || statusInfo.pageCount > 1) &&
                    <span className="rf-page">{statusInfo.page || 1} / {statusInfo.pageCount ?? '…'}</span>}
                  <button className="rf-btn" disabled={!statusInfo.canNext} title={t('下一页')} onClick={() => queryNav({ op: 'next' })}><Icon name="chevron" size={15} /></button>
                  <button className="rf-btn" disabled={!statusInfo.canLast} title={t('末页')} onClick={() => queryNav({ op: 'last' })}><Icon name="skipEnd" size={15} /></button>
                </div>
              </>}
            </> : <>
              <span className={connectedIds.length ? 'ok' : ''}>● {t('{n} 个连接在线', { n: connectedIds.length })}</span>
              <span className="sb-sql" title={statusInfo.sql || ''}>{statusInfo.sql || t('就绪')}</span>
              <div className="spacer" />
              {(notice?.text || statusInfo.message) && <span className={`sb-msg ${notice?.kind || ''}`} title={notice?.detail ? `${notice.text}\n${notice.detail}` : (notice?.text || statusInfo.message)}>{notice?.text || statusInfo.message}</span>}
              <JobCapsules />
              {statusInfo.durationMs != null && <span>{t('运行时间:')} {statusInfo.durationMs} ms</span>}
              {statusInfo.rowCount != null && <span>{t('{n} 行', { n: statusInfo.rowCount.toLocaleString() })}</span>}
              {statusInfo.recordPos && <span>{statusInfo.recordPos}</span>}
            </>}
          </div>}
        </div>
        {/* UX-31：右侧「对象信息」默认收起保通栏，点「属性」展开；窄窗自动收起 */}
        {infoShown && <React.Suspense fallback={null}><InfoPane /></React.Suspense>}
      </div>

      {designerNew && <ErrorBoundary label={t('表设计器')} onReset={() => setDesignerNew(null)}>
        <ModalLazy><TableDesigner connId={designerNew.connId} database={designerNew.db}
          onClose={() => setDesignerNew(null)}
          onSaved={() => { void refreshTree(); toast(t('已创建数据表'), 'ok') }} /></ModalLazy>
      </ErrorBoundary>}
      {/* 主工具栏已移除（顶部栏只保留最小集合），大图标/标题开关不再需要 */}
      {tabMenu && <ContextMenu x={tabMenu.x} y={tabMenu.y} onClose={() => setTabMenu(null)} items={[
        // 表列表（原「对象」窗格）也能关闭
        { id: 'close', label: t('关闭'), onClick: () => closeTabSafe(tabMenu.tabId) },
        { id: 'closeOthers', label: t('关闭其它'), disabled: groupTabs.length < 2, onClick: () => {
          const tb = tabs.find(x => x.id === tabMenu.tabId)
          if (!tb) return
          // 只关闭当前连接组内的其它窗口，其它连接的窗口保持不动
          setTabs(tabs.filter(x => x.id === tb.id || (x.connId || '') !== (tb.connId || '')), tb.id)
        } },
        { id: 'closeAll', label: t('关闭全部'), onClick: () => closeAllTabsSafe() },
        { kind: 'sep' },
        { id: 'copyName', label: t('复制标签名称'), onClick: () => { const tb = tabs.find(x => x.id === tabMenu.tabId); if (tb) void copyToClipboard(tb.title, t('已复制到剪贴板')) } },
        { id: 'rename', label: t('重命名标签…'), onClick: () => {
          const tb = tabs.find(x => x.id === tabMenu.tabId)
          if (!tb) return
          void askText(t('重命名标签'), tb.title).then(v => {
            if (v?.trim()) setTabs(tabs.map(x => x.id === tb.id ? { ...x, title: v.trim() } : x), activeTab)
          })
        } }
      ]} />}
      {ask && <InputDialog title={ask.title} defaultValue={ask.value}
        onClose={() => { ask.resolve(null); setAsk(null) }}
        onConfirm={v => { ask.resolve(v); setAsk(null) }} />}
      {saveDialog && (() => {
        const tab = tabs.find(x => x.id === saveDialog.tabId)
        return <SaveQueryDialog defaultName={saveDialog.defaultName}
          connId={tab?.connId || ''} database={tab?.database || ''}
          onClose={() => { saveDialog.resolve?.(false); setSaveDialog(null) }}
          onConfirm={v => void commitSaveQuery(v)} />
      })()}
      {restore && <ErrorBoundary label={t('还原')} onReset={() => setRestore(null)}>
        <ModalLazy><RestoreDialog initialConn={restore.conn} initialDb={restore.db} initialFile={restore.file} onClose={() => setRestore(null)} /></ModalLazy>
      </ErrorBoundary>}
      {backupNew && <ErrorBoundary label={t('备份')} onReset={() => setBackupNew(null)}>
        <ModalLazy><BackupDialog connId={backupNew.conn} db={backupNew.db}
          onClose={() => setBackupNew(null)} onDone={() => {
            setBackupDoneToken(n => n + 1)
            // 同步刷新左侧对象树的「备份」列表（此前只刷新了备份标签页）
            window.dispatchEvent(new CustomEvent('gewudb:backup-changed', { detail: { connId: backupNew.conn, db: backupNew.db } }))
          }} /></ModalLazy>
      </ErrorBoundary>}
      {monitor && <ErrorBoundary label={t('监视器')} onReset={() => setMonitor(null)}>
        <ModalLazy><MonitorDialog initialConn={monitor.conn} initialTab={monitor.tab} onClose={() => setMonitor(null)} /></ModalLazy>
      </ErrorBoundary>}
      {structSync && <ErrorBoundary label={t('结构同步')} onReset={() => setStructSync(null)}>
        <ModalLazy><StructureSyncDialog initialConn={structSync.conn} initialDb={structSync.db} onClose={() => setStructSync(null)} /></ModalLazy>
      </ErrorBoundary>}
      {dataGen && <ErrorBoundary label={t('数据生成')} onReset={() => setDataGen(null)}>
        <ModalLazy><DataGeneratorDialog initialConn={dataGen.conn} initialDb={dataGen.db} initialTable={dataGen.table} onClose={() => setDataGen(null)} /></ModalLazy>
      </ErrorBoundary>}
      {wizard && <ErrorBoundary label={t('数据传输')} onReset={() => setWizard(null)}>
        <ModalLazy><JobWizard kind={wizard.kind} initialConn={wizard.init?.conn} initialDb={wizard.init?.db} initialTable={wizard.init?.table} initialJobId={wizard.jobId} onClose={() => setWizard(null)} /></ModalLazy>
      </ErrorBoundary>}
      {panel && <React.Suspense fallback={null}><UtilityPanel kind={panel} onClose={() => setPanel(null)} /></React.Suspense>}
      {updateDialogOpen && <UpdateDialog initial={updateInitial} onClose={() => { setUpdateDialogOpen(false); setUpdateInitial(null) }} />}
      {/* 全局确认框宿主（替代 window.confirm，样式跟随主题） */}
      <ConfirmHost />
      {!statusBarOpen && <JobCapsules floating />}
    </div>
  )
}

/** 状态栏的三位小数秒 */
function sbSec(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(3) + 's'
}

// 挂载 React 应用到 #root（顶层错误边界：任何意外异常都不至于整屏黑掉）
const container = document.getElementById('root')
if (container) createRoot(container).render(<ErrorBoundary label="GewuDB"><App /></ErrorBoundary>)

/**
 * 启动后空闲时预热「表数据 / 对象信息」两个懒加载 chunk。
 * dev 模式下 Vite 对懒加载模块是首次 import 才按需编译的：TableDataView.tsx(333KB)、
 * DataGrid.tsx(412KB) 等十几个模块首开现编译要约 500ms，全堆在双击打开表那一刻。
 * 提前在空闲时段加载好，双击时就不用等模块编译（生产构建同样受益于提前加载）。
 */
function prewarmTableChunks(): void {
  const run = () => {
    void import('./components/TableDataView').catch(() => { /* 预热失败不影响正常使用 */ })
    void import('./components/UtilityPanel').catch(() => { /* 预热失败不影响正常使用 */ })
  }
  try {
    const idle = (window as any).requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => number) | undefined
    if (typeof idle === 'function') idle(run, { timeout: 2500 })
    else window.setTimeout(run, 1500)
  } catch { /* ignore */ }
}
if (container) prewarmTableChunks()
