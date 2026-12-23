import React, { useEffect, useRef, useState } from 'react'
import { Icon, DbTypeIcon, DbCylIcon, dbLabel } from './Icon'
import { useStore, metaKey } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { ConnectionDialog } from './ConnectionDialog'
const TableDesigner = React.lazy(() => import('./TableDesigner').then(m => ({ default: m.TableDesigner })))
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { InputDialog } from './InputDialog'
import { DatabaseEditDialog } from './DatabaseEditDialog'
import { NewDatabaseDialog } from './NewDatabaseDialog'
import { DumpProgressDialog } from './DumpProgressDialog'
import { EmptyState } from './EmptyState'
import type { JobProgress } from '@shared/types'
import { adoptResult } from '../resultWire'
import { getFocusArea, setFocusArea } from '../utils/uiFocus'
import { TextViewDialog } from './TextViewDialog'
import type { DbObject, ConnectionConfig, BackupFile, SavedQuery, QueryResult } from '@shared/types'
import type { WizardKind } from './JobWizard'
import { confirmOk } from './ConfirmDialog'
import { getBackupClipboard, setBackupClipboard } from '../backupClipboard'

import { copyToClipboard } from '../utils/clipboard'
import {
  buildDataDictionaryHtml, buildDataDictionaryMarkdown, dataDictionaryRows,
  type DataDictionaryFormat
} from '@shared/data-dictionary'
import type { TableMeta } from '@shared/types'
import { treeShownCount, TREE_CAT_STEP, TREE_SEARCH_DEBOUNCE_MS, lowerCached } from '@shared/perf'
import { typeAheadIndex } from '@shared/uxLayout'
import { treeFetchSeq, treeDbsToRefresh } from '../refreshConsistency'

type TreeNode = { key: string; kind: string; label: string; connId: string; db: string; obj?: DbObject; children?: TreeNode[]; color?: string }

type CtxTarget =
  | { type: 'connection'; connId: string }
  | { type: 'database'; connId: string; db: string }
  | { type: 'category'; connId: string; db: string; category: string }
  | { type: 'backup'; connId: string; db: string; name: string; path: string }
  | { type: 'query'; connId: string; db: string; q: SavedQuery }
  | { type: 'qgroup'; connId: string; db: string; group: string }
  | { type: 'object'; connId: string; db: string; obj: DbObject }

/**
 * 对象分类（实测 MySQL：表 / 视图 / 函数 / 查询 / 备份）。
 * 「函数」同时包含函数与存储过程。
 * 「查询」是已保存的查询对象（保存在应用数据目录， <连接>/<库>/<查询>.sql）。
 * 分类清单按连接类型固定，保证不同连接看到的菜单栏一致。
 */
const CAT_LIB: Record<string, { kind: string; label: string; icon: string; color: string }> = {
  table: { kind: 'table', label: '表', icon: 'table', color: 'var(--fg-2)' },
  collection: { kind: 'collection', label: '集合', icon: 'collection', color: 'var(--fg-2)' },
  key: { kind: 'key', label: '键', icon: 'key', color: 'var(--fg-2)' },
  view: { kind: 'view', label: '视图', icon: 'view', color: 'var(--accent-ink)' },
  function: { kind: 'function', label: '函数', icon: 'function', color: 'var(--red)' },
  event: { kind: 'event', label: '事件', icon: 'clock', color: 'var(--amber)' },
  query: { kind: 'query', label: '查询', icon: 'funnel', color: 'var(--cyan)' },
  backup: { kind: 'backup', label: '备份', icon: 'backup', color: 'var(--fg-3)' },
}
/**
 * 树里的分类名英文用复数（Tables / Views / Queries…），中文仍是「表 / 视图 …」。
 * 分类名词本身在词条里是单数（供「新建 Table」「Design Table」等按钮拼接），这里单独取复数词条。
 */
const CAT_PLURAL: Record<string, string> = {
  table: '表列表',
  collection: '集合列表',
  key: '键列表',
  view: '视图列表',
  function: '函数列表',
  event: '事件列表',
  query: '查询列表',
  backup: '备份列表'
}
/** 关系型数据库：表 / 视图 / 函数 / [事件] / 查询 / 备份 */
const REL_CATS = ['table', 'view', 'function', 'query', 'backup']
/** MySQL / MariaDB 独有「事件」（定时任务） */
const MYSQL_CATS = ['table', 'view', 'function', 'event', 'query', 'backup']
/** MongoDB：集合 / 视图 / 备份 */
const MONGO_CATS = ['collection', 'view', 'backup']
/** Redis：键 / 备份 */
const REDIS_CATS = ['key', 'backup']
const catsForType = (type?: string) =>
  (type === 'mongodb' ? MONGO_CATS
    : type === 'redis' ? REDIS_CATS
    : (type === 'mysql' || type === 'mariadb') ? MYSQL_CATS
    : REL_CATS).map(k => CAT_LIB[k])
/** 「函数」分类要同时取回函数与存储过程 */
const kindsOfCat = (kind: string): string[] => (kind === 'function' ? ['function', 'procedure'] : [kind])
/** 这些分类只在树里选中 / 展开，不在主区域打开列表窗格 */
const NO_PANE_CATS = new Set(['view', 'function', 'event', 'query', 'backup'])
/** 树层级缩进（整行高亮，所以缩进放在行内 padding，背景才能铺满整行） */
// 每下一级 = 18px（与 15px 品牌图标 / 16px 小三角的视觉节奏对齐）
const IND = { conn: 8, db: 24, cat: 43, leaf: 69 }
/** 备份文件名去掉扩展名 */
const bkBase = (n: string) => n.replace(/\.(nb3|sql|json)$/i, '')

export function Sidebar({ onWizard, onMonitor: _onMonitor, onOpenBackup, onNewBackup, onRestoreFile, onBeforeDisconnect }: { onWizard?: (kind: WizardKind, init?: { conn?: string; db?: string; table?: string }) => void; onMonitor?: (conn: string, tab?: 'status' | 'users') => void; onOpenBackup?: (connId: string, db: string, file?: string) => void; onNewBackup?: (connId: string, db: string) => void; onRestoreFile?: (connId: string, db: string, file: string) => void; /** 断开前处理该连接下的标签页（有未保存查询时先问），返回 false 表示用户取消 */ onBeforeDisconnect?: (connId: string) => Promise<boolean> }) {
  const { connections, connectedIds, expanded, tree, toggleExpanded, setTree, clearTree, addTab, setInfo, toast, connectionDialog, setConnectionDialog, treeRefreshToken, setConnectedIds, setConnections, openedDbs, toggleDbOpen: toggleDbOpenStore, clearOpenedDbs, setSidebar, collapseAllNodes, setTreeSel, setObjectSel } = useStore(useShallow(s => ({ connections: s.connections, connectedIds: s.connectedIds, expanded: s.expanded, tree: s.tree, toggleExpanded: s.toggleExpanded, setTree: s.setTree, clearTree: s.clearTree, addTab: s.addTab, setInfo: s.setInfo, toast: s.toast, connectionDialog: s.connectionDialog, setConnectionDialog: s.setConnectionDialog, treeRefreshToken: s.treeRefreshToken, setConnectedIds: s.setConnectedIds, setConnections: s.setConnections, openedDbs: s.openedDbs, toggleDbOpen: s.toggleDbOpen, clearOpenedDbs: s.clearOpenedDbs, setSidebar: s.setSidebar, collapseAllNodes: s.collapseAllNodes, setTreeSel: s.setTreeSel, setObjectSel: s.setObjectSel })))
  const { t, m, lang, friendly } = useI18n()
  /** 分类显示名：中文「表」，英文「Tables」 */
  const catName = (kind: string) =>
    lang === 'en' ? t(CAT_PLURAL[kind] || kind) : (CAT_LIB[kind]?.label || kind)
  /**
   * 搜索防抖（性能组 1）：输入框即时回显（searchInput），真正过滤整棵树
   * 用停手 150ms 后的 search。此前每个键击都全树过滤+重渲染，
   * 大库（万级对象）下打字明显跟不上手。清空立即生效，不等防抖。
   */
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  /** 搜索进行中镜像：refresh() 在 searching 派生之前定义，靠 ref 读当前值 */
  const searchingRef = useRef(false)
  useEffect(() => {
    if (!searchInput) { setSearch(''); return }
    const id = window.setTimeout(() => setSearch(searchInput), TREE_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [searchInput])
  /** 分类「显示更多」累计放开量（catKey → 行数）；换搜索词后重置，避免搜索结果被旧放开量撑爆 */
  const [catExtra, setCatExtra] = useState<Record<string, number>>({})
  useEffect(() => { setCatExtra({}) }, [search])
  /** 读取库列表失败的连接（key = connId）：「已连接但列不出来」要说明原因，不能只显示空 */
  const [dbErr, setDbErr] = useState<Record<string, string>>({})
  /** 首次进入时库列表还在路上，别急着说「没有可访问的数据库」 */
  const [treeLoading, setTreeLoading] = useState(true)
  const dbErrNotified = useRef<Set<string>>(new Set())
  // 整棵树同一时刻只有一个高亮行（选中的节点），展开与否不参与高亮。
  // 用单一 key 记录当前选中项：conn:: / db:: / cat:: / obj:: / bak::
  const [selKey, setSelKey] = useState('')
  const [selName, setSelName] = useState('')
  /** UX-34：新建连接保存后定位闪烁的行 key */
  const [flashKey, setFlashKey] = useState('')
  /** UX-30：F2 重命名动作按行 key 注册（行渲染时写入，键盘处理时取用） */
  const renameActionsRef = useRef<Record<string, () => void>>({})
  const typeAheadRef = useRef<{ buf: string; at: number }>({ buf: '', at: 0 })
  // 选中节点时同时回写全局 store：点「新建查询」要能带出这个连接 / 数据库
  const select = (key: string, name: string) => {
    setSelKey(key); setSelName(name)
    const [kind, connId, db] = key.split('::')
    if (!connId) return
    setTreeSel({ connId, db: kind === 'conn' ? '' : (db || '') })
  }
  const [ctx, setCtx] = useState<{ x: number; y: number; target: CtxTarget } | null>(null)
  /**
   * 对象剪贴板：表按 Ctrl+C，再到数据库节点按 Ctrl+V 就能粘出一张新表
   * （结构 + 数据，弹窗问新表名）。这里只记连通信息，动作在 pasteClipboard 里做。
   */
  const objClip = useRef<{ connId: string; db: string; kind: string; name: string } | null>(null)
  const pasteClipRef = useRef<() => void>(() => {})
  /** 备份剪贴板粘贴动作（目标数据库）：Ctrl+V 在「备份」分类 / 备份文件 / 数据库行上触发 */
  const pasteBkRef = useRef<(connId: string, db: string) => void>(() => {})
  /** 从树节点 key 里取对象信息：obj::connId::db::kind::name */
  const selObjOf = (key: string) => {
    const p = key.split('::')
    if (p[0] !== 'obj' || p.length < 5) return null
    return { connId: p[1], db: p[2], kind: p[3], name: p.slice(4).join('::') }
  }
  /** 从树节点 key 里取「所在连接 / 数据库」，用于判断粘贴目标 */
  const selDbOf = (key: string): { connId: string; db: string } | null => {
    const p = key.split('::')
    if (p[0] === 'conn') return { connId: p[1], db: '' }
    if (p.length < 3 || !p[1]) return null
    return { connId: p[1], db: p[2] || '' }
  }
  const [designer, setDesigner] = useState<{ connId: string; db: string; table?: string } | null>(null)
  // 「备份」分类按需加载：点开小三角时才读盘，空库自然就没有小三角
  const [bkList, setBkList] = useState<Record<string, BackupFile[] | 'loading'>>({})
  // 树里备份文件的内联重命名（与备份面板一致：回车提交、Esc 取消）
  const [bkRename, setBkRename] = useState<{ key: string; connId: string; db: string; name: string; value: string } | null>(null)
  // 备份窗格里创建副本/删除等操作后同步树上的备份节点（只重读列表，不再派发事件避免回环）
  useEffect(() => {
    const h = (ev: Event) => {
      const d = (ev as CustomEvent).detail || {}
      if (d.connId && d.db && Array.isArray(bkListRef.current[`${d.connId}::${d.db}`])) void loadBackups(d.connId, d.db)
    }
    window.addEventListener('gewudb:backup-changed', h)
    return () => window.removeEventListener('gewudb:backup-changed', h)
    // loadBackups 每次渲染重建，监听只注册一次即可（内部只用 setState 与 api）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 「查询」分类的已保存查询（按 连接::库 缓存，保存后由 refreshTree 触发重载）
  const [qryList, setQryList] = useState<Record<string, SavedQuery[] | 'loading'>>({})
  // 查询分组：与查询一起按 连接::库 缓存
  const [qryGroups, setQryGroups] = useState<Record<string, string[]>>({})
  // 树里组名的内联重命名（新建组后直接进入编辑，默认名 New Group）
  const [grpRename, setGrpRename] = useState<{ key: string; connId: string; db: string; from: string; value: string } | null>(null)
  // 树里查询名的内联重命名（「重命名」：就地编辑）
  const [qRename, setQRename] = useState<{ key: string; id: string; value: string } | null>(null)
  /** 最新查询缓存的镜像：refreshTree 时据此重载已展开的「查询」分类 */
  const qryListRef = useRef(qryList)
  qryListRef.current = qryList
  const bkListRef = useRef(bkList)
  bkListRef.current = bkList
  // 分类按需加载标记（分类行一直有小三角，点开才去读，读完确实没有对象才消失）
  const [catLoaded, setCatLoaded] = useState<Record<string, boolean>>({})
  // 异步加载中的行（连接 / 分类）：把小三角换成转圈，避免「点了没反应」的错觉
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  /** 与 busy 同步的镜像：同一帧内连点两次也能立刻判出「还在加载」，不依赖下一次渲染 */
  const busyRef = useRef<Set<string>>(new Set())
  const withBusy = async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    busyRef.current.add(key)
    setBusy(m => ({ ...m, [key]: true }))
    try { return await fn() } finally {
      busyRef.current.delete(key)
      setBusy(m => { if (!m[key]) return m; const n = { ...m }; delete n[key]; return n })
    }
  }
  // 已拉取过对象的库（空库也要记住，避免每次点小三角都重新查一遍）
  const fetchedRef = useRef<Set<string>>(new Set())
  /** 同一库对象拉取的合并：打开库时的后台预取与点分类小三角的加载共用一趟 IPC */
  const objInflightRef = useRef<Map<string, Promise<DbObject[] | undefined>>>(new Map())
  /**
   * 拉取并写回 tree 缓存的统一入口：同 key 只认最后发起的一趟。
   * DDL 前发起、被主进程结构缓存喂了旧数据的那趟若后到，不许把
   * DDL 后刷新写好的新列表覆盖回去（新建表后树显旧表、稍后才自愈）。
   */
  const loadTree = async (key: string, loader: () => Promise<DbObject[]>): Promise<DbObject[]> => {
    const seq = treeFetchSeq.begin(key)
    const list = await loader()
    if (treeFetchSeq.isLatest(key, seq)) setTree(key, list)
    return list
  }

  // 对象列表窗格（ObjectListPanel）里的「设计 / 新建」按钮把请求派发到这里，
  // 由侧栏统一承载表设计器，避免两处各写一份。
  useEffect(() => {
    const h = (ev: Event) => {
      const d = (ev as CustomEvent).detail || {}
      if (!d.connId || !d.db) return
      setDesigner({ connId: d.connId, db: d.db, table: d.table || undefined })
    }
    window.addEventListener('gewudb:open-designer', h)
    return () => window.removeEventListener('gewudb:open-designer', h)
  }, [])
  // UX-29：对象列表工具条「导出」派发到这里，统一走导出向导（预选该表）
  useEffect(() => {
    const h = (ev: Event) => {
      const d = (ev as CustomEvent).detail || {}
      if (d.connId && d.db) onWizard?.('export', { conn: d.connId, db: d.db, table: d.table || undefined })
    }
    window.addEventListener('gewudb:export-table', h)
    return () => window.removeEventListener('gewudb:export-table', h)
  }, [onWizard])
  // 替代 Electron 不支持的 window.prompt：受控输入弹窗 + Promise
  const [inputDlg, setInputDlg] = useState<{
    title: string; message?: string; value: string; placeholder?: string; resolve: (v: string | null) => void
  } | null>(null)
  const askInput = (title: string, value = '', message?: string, placeholder?: string): Promise<string | null> =>
    new Promise(resolve => setInputDlg({ title, message, value, placeholder, resolve }))
  // 编辑数据库/ 新建数据库（可指定字符集与排序规则）
  const [dbEdit, setDbEdit] = useState<{ connId: string; db: string } | null>(null)
  const [newDbDlg, setNewDbDlg] = useState<string | null>(null)
  // 转储进度（UX-19）：可停止、可后台运行，状态栏胶囊点击重开
  const [dumpInfo, setDumpInfo] = useState<{ name: string; db: string; target: string; connId: string; table: string; modeLabel: string; dbLevel: boolean } | null>(null)
  const [dumpProgress, setDumpProgress] = useState<JobProgress | null>(null)
  const [dumpJobId, setDumpJobId] = useState<string | null>(null)
  const [dumpOpen, setDumpOpen] = useState(false)
  const [dumpStopping, setDumpStopping] = useState(false)
  const dumpHandledRef = useRef<string | null>(null)
  // openedDbs 已提升到全局 store（会话级持久化，刷新不丢失）

  /**
   * Ctrl+C 复制文本：对象节点给出带库名的限定名（粘到查询窗口不用先 USE 库），
   * 连接/库节点复制自身名称。「复制」右键只给裸名，这里刻意分开。
   */
  /**
   * 树里 Ctrl+C 写进剪贴板的文本：一律是**裸对象名**（「复制名称」不带库前缀，
   * 粘到 SQL 里补库名更麻烦）。带库名的限定名只在「粘贴表」这条内部链路（objClip）里用。
   */
  const copyTextOf = (_key: string, name: string): string => name

  // 树里选中表 Ctrl+C → 选中数据库 Ctrl+V 粘出一张新表（结构 + 数据）
  // 备份文件 Ctrl+C → 另一数据库的「备份」分类 / 备份文件 / 数据库行 Ctrl+V 复制过去
  // 连接/库/分类节点 Ctrl+C 仍是「复制限定名」；编辑器/输入框内一律不拦截，不影响正常文本操作
  useEffect(() => {
    const editable = (el: EventTarget | null) => {
      const node = el as HTMLElement | null
      return !!node && typeof node.closest === 'function' &&
        !!node.closest('input,textarea,.cm-editor,[contenteditable="true"]')
    }
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = e.key.toLowerCase()
      if (k !== 'c' && k !== 'v') return
      if (editable(e.target)) return
      // 只有「最后一次点在对象树里」才归树：粘表本来就要先在树里选库；其余情况（尤其是
      // 在数据网格里 C/V）一律让给网格，否则「复制一格数据 → ctrl+v」会弹「复制表为」
      if (getFocusArea() !== 'tree') return

      if (k === 'c') {
        if (!selName || window.getSelection()?.toString()) return
        // 选中的是备份文件：放入备份剪贴板（与备份窗口共用），供跨库/跨连接粘贴
        if (selKey.startsWith('bak::')) {
          e.preventDefault()
          const p = selKey.split('::')
          const connId = p[1]
          const db = p[2]
          const name = p.slice(3).join('::')
          const connName = useStore.getState().connections.find(c => c.id === connId)?.name
          objClip.current = null
          setBackupClipboard({ connId, db, name, connName })
          toast(t('已复制备份，可在其他数据库的备份节点按 Ctrl+V 粘贴'), 'ok')
          return
        }
        e.preventDefault()
        const obj = selObjOf(selKey)
        const copyable = !!obj && (obj.kind === 'table' || obj.kind === 'collection')
        objClip.current = copyable ? { ...obj!, name: selName } : null
        void copyToClipboard(copyTextOf(selKey, selName), copyable
          ? t('已复制 {name}，可在数据库上按 Ctrl+V 粘贴', { name: selName })
          : t('已复制到剪贴板'))
        return
      }

      // —— Ctrl+V：备份文件优先粘到当前选中的「备份」分类 / 备份文件所在库 / 空剪贴板的数据库行 ——
      const bp = selKey.split('::')
      const bk = getBackupClipboard()
      const targetDb = bp[2]
      const backupNode = bp[0] === 'cat' && bp[3] === 'backup'
      const backupFile = bp[0] === 'bak'
      if (bk && targetDb && (backupNode || backupFile || (bp[0] === 'db' && !objClip.current))) {
        e.preventDefault()
        pasteBkRef.current(bp[1], targetDb)
        return
      }

      // —— Ctrl+V：有对象剪贴板时粘到当前选中的数据库 ——
      if (!objClip.current) return
      e.preventDefault()
      pasteClipRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selKey, selName])

  /** 断开/删除连接时把该连接的「已拉取」「分类已加载」标记一起清掉，重连后小三角能正常出现 */
  const forgetConn = (connId: string) => {
    treeFetchSeq.invalidatePrefix(`${connId}::`)
    for (const k of [...fetchedRef.current]) if (k.startsWith(`${connId}::`)) fetchedRef.current.delete(k)
    setCatLoaded(m => {
      const next = { ...m }
      for (const k of Object.keys(next)) if (k.startsWith(`${connId}::`)) delete next[k]
      return next
    })
    setQryList(m => {
      const next = { ...m }
      for (const k of Object.keys(next)) if (k.startsWith(`${connId}::`)) delete next[k]
      return next
    })
    setQryGroups(m => {
      const next = { ...m }
      for (const k of Object.keys(next)) if (k.startsWith(`${connId}::`)) delete next[k]
      return next
    })
  }

  const refresh = async () => {
    const ids = await window.api.connections.list().then(l => { setConnections(l); return l })
    let connected = await window.api.connections.connectedIds()
    setConnectedIds(connected)
    setTreeLoading(true)
    // 清理已失效连接的打开库状态与树缓存（外部断开/连接被删除时）
    const connSet = new Set(ids.map(c => c.id))
    for (const key of useStore.getState().openedDbs) {
      const cid = key.split('::')[0]
      if (!connected.includes(cid) || !connSet.has(cid)) clearOpenedDbs(cid)
    }
    for (const c of ids) {
      if (connected.includes(c.id)) {
        try {
          await loadTree(metaKey(c.id, ''), async () => (await window.api.meta.databases(c.id)).map((name: string) => ({ kind: 'database', name, container: '' })))
          setDbErr(prev => { if (!(c.id in prev)) return prev; const next = { ...prev }; delete next[c.id]; return next })
        } catch (e: any) {
          const msg = m(errMsg(e))
          // 连接已经死了（服务端断开 / 网络掉线）：标成未连接，否则会一直显示「已连接」却看不到库
          if (/connection|lost|closed|protocol|socket|econnreset|econnrefused|aborted/i.test(msg)) {
            await window.api.connections.disconnect(c.id).catch(() => {})
            clearTree(c.id)
            forgetConn(c.id)
            connected = connected.filter(x => x !== c.id)
            setConnectedIds(connected)
            setDbErr(prev => ({ ...prev, [c.id]: msg }))
            if (!dbErrNotified.current.has(c.id)) {
              dbErrNotified.current.add(c.id)
              toast(t('连接已断开：{msg}', { msg }), 'err')
            }
          } else {
            // 权限 / 超时之类的错误：连接还在，只是读不到库列表
            setDbErr(prev => ({ ...prev, [c.id]: msg }))
          }
        }
      } else {
        clearTree(c.id) // 未连接：清掉旧库列表，避免显示残留
        forgetConn(c.id)
      }
    }
    setTreeLoading(false)
    // 刷新覆盖全部已有 tree 缓存的库 + 已展开分类 / 搜索中的已打开库：
    // 此前只重读展开分类的库，分类收起时缓存停在旧值，侧栏搜索过滤的
    // 正是这份缓存——新建表搜不到、已删表还搜得到，与表列表不一致。
    // 从未拉取、未打开的库仍不预拉，保持点小三角才加载。
    const st = useStore.getState()
    for (const { connId: cid, db } of treeDbsToRefresh({
      cachedKeys: Object.keys(st.tree), openedDbs: st.openedDbs,
      expanded: st.expanded, connectedIds: connected, searching: searchingRef.current
    })) await refreshDb(cid, db, true)
    // 对象列表改为「点分类小三角才加载」，会话恢复时不再预拉，避免分类小三角提前消失
  }

  /**
   * 局部失效刷新（DDL 广播带 scope 时用）：只刷受影响的库对象列表；
   * 该库尚未加载过就跳过（用户展开时会自己拉最新），库级 DDL 走全量 refresh。
   */
  const refreshScope = async (scope: { connId: string; db?: string }) => {
    const { connId, db } = scope
    if (!db) { await refresh(); return }
    const key = metaKey(connId, db)
    if (!useStore.getState().tree[key] && !fetchedRef.current.has(key)) return
    await refreshDb(connId, db, true)
  }

  useEffect(() => {
    const scope = useStore.getState().treeRefreshScope
    if (scope?.connId) {
      // DDL 局部失效：只刷新受影响的库（db 为空=库级 DDL，退回全量刷新），
      // 不再每次 DDL 都全量重拉所有连接和库——那是重命名后「假死一段才更新」的根源
      void refreshScope(scope)
      return
    }
    void refresh()
    // 保存查询后会 refreshTree：把已经读过的「查询」分类重读一遍，树上立刻能看到新查询
    for (const key of Object.keys(qryListRef.current)) {
      const [cid, ...rest] = key.split('::')
      if (cid && rest.length) void loadQueries(cid, rest.join('::'))
    }
    // qryList 走 ref，避免把它放进依赖后每次加载都触发整棵树刷新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeRefreshToken])

  /**
   * 新建查询会在侧栏刷新之后才把连接连上（QueryEditor 里 ensureConnected）。
   * 监听 connectedIds 的新增项，补拉一次库列表，避免该连接显示「（没有可访问的数据库）」。
   */
  const prevConnectedRef = useRef<string[]>([])
  useEffect(() => {
    const added = connectedIds.filter(id => !prevConnectedRef.current.includes(id))
    prevConnectedRef.current = connectedIds
    if (!added.length) return
    void (async () => {
      for (const id of added) {
        if (useStore.getState().tree[`${id}::`]?.length) continue
        try {
          await loadTree(metaKey(id, ''), async () =>
            (await window.api.meta.databases(id)).map((name: string) => ({ kind: 'database', name, container: '' })))
          setDbErr(prev => { if (!(id in prev)) return prev; const next = { ...prev }; delete next[id]; return next })
        } catch (e) {
          // 读不到库列表要留下原因（否则树里空着会被当成「没有可访问的数据库」）
          setDbErr(prev => ({ ...prev, [id]: m(errMsg(e)) }))
        }
      }
    })()
  }, [connectedIds, setTree])

  /**
   * 已连接且展开的连接，如果库列表还没写进树（并发拉取被作废 / 前一次失败后重连），
   * 自动补拉一次：否则会一直显示「（没有可访问的数据库）」。
   * 拉取结果被并发作废（tree 仍为空）时隔 250ms 重试，最多 3 次。
   */
  const dbFetchingRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    for (const c of connections) {
      if (!connectedIds.includes(c.id) || !expanded.has(`conn::${c.id}`)) continue
      const key = metaKey(c.id, '')
      if (tree[key] !== undefined || dbErr[c.id] || dbFetchingRef.current.has(c.id)) continue
      dbFetchingRef.current.add(c.id)
      const fetchDbs = async (attempt: number): Promise<void> => {
        try {
          await loadTree(key, async () =>
            (await window.api.meta.databases(c.id)).map((name: string) => ({ kind: 'database', name, container: '' })))
          setDbErr(prev => { if (!(c.id in prev)) return prev; const next = { ...prev }; delete next[c.id]; return next })
          if (useStore.getState().tree[key] === undefined && attempt < 3) {
            window.setTimeout(() => { void fetchDbs(attempt + 1) }, 250)
            return
          }
        } catch (e) {
          setDbErr(prev => ({ ...prev, [c.id]: m(errMsg(e)) }))
        }
        dbFetchingRef.current.delete(c.id)
      }
      void fetchDbs(0)
    }
  }, [connections, connectedIds, expanded, tree, dbErr, setTree])

  const connect = async (id: string) => {
    const r = await withBusy(`conn::${id}`, () => window.api.connections.connect(id))
    if (!r.ok) { toast(t('连接失败：{msg}', { msg: m(r.message) }), 'err'); return }
    toast(t('已连接'), 'ok')
    // 连接成功后自动展开该连接，直接显示数据库列表
    useStore.setState(s => ({ expanded: new Set(s.expanded).add(`conn::${id}`) }))
    await refresh()
  }

  /** 读取库列表失败后点一下就重试 */
  const retryDbs = async (id: string) => {
    try {
      await loadTree(metaKey(id, ''), async () =>
        (await window.api.meta.databases(id)).map((name: string) => ({ kind: 'database', name, container: '' })))
      setDbErr(prev => { const next = { ...prev }; delete next[id]; return next })
      dbErrNotified.current.delete(id)
      useStore.setState(s => ({ expanded: new Set(s.expanded).add(`conn::${id}`) }))
    } catch (e: any) {
      const msg = m(errMsg(e))
      setDbErr(prev => ({ ...prev, [id]: msg }))
      toast(t('读取数据库失败：{msg}', { msg }), 'err')
    }
  }

  const disconnect = async (id: string) => {
    // 关闭连接时，属于它的查询/表窗口一起关掉；有未保存的查询先问「保存/不保存/取消」
    if (onBeforeDisconnect && !(await onBeforeDisconnect(id))) return
    await window.api.connections.disconnect(id)
    clearOpenedDbs(id)                        // 只清该连接打开的数据库
    clearTree(id)                             // 清该连接的树缓存
    forgetConn(id)
    useStore.setState(s => {
      const expanded = new Set(s.expanded)
      for (const k of [...expanded]) if (k.startsWith(`conn::${id}`) || k.startsWith(`${id}::`) || k.startsWith(`db::${id}::`) || k.startsWith(`cat::${id}::`)) expanded.delete(k)
      return { expanded }
    })
    toast(t('未连接'), 'info')
    await refresh()
  }

  const toggleConnect = async (id: string) => {
    // 右键菜单用：真正的连接/断开开关
    if (useStore.getState().connectedIds.includes(id)) await disconnect(id)
    else await connect(id)
  }

  /**  双击连接的行为：未连接→连接并展开；已连接→仅折叠/展开切换，不关闭连接（关闭走右键菜单） */
  const dblClickConn = async (id: string) => {
    if (useStore.getState().connectedIds.includes(id)) {
      toggleExpanded(`conn::${id}`)
    } else {
      await connect(id)
    }
  }

  /** 打开/关闭数据库（打开后图标变绿实心圆柱，并自动展开子分类） */
  const toggleDbOpen = async (connId: string, db: string) => {
    const key = `${connId}::${db}`
    const dbKey = `db::${connId}::${db}`
    const isOpen = useStore.getState().openedDbs.includes(key)
    toggleDbOpenStore(key)
    if (isOpen) {
      // 关闭数据库时收起该库下所有子项（表/视图/函数…），并清掉各分类的展开态
      // 否则 expanded 残留会让表/视图继续显示，小三角也隐藏不正确
      useStore.setState(s => {
        const expanded = new Set(s.expanded)
        expanded.delete(dbKey)
        for (const k of [...expanded]) if (k.startsWith(`cat::${connId}::${db}::`)) expanded.delete(k)
        return { expanded }
      })
      toast(t('已关闭数据库'), 'info')
    } else {
      toast(t('已打开数据库'), 'ok')
      // 打开库即展开显示 表/视图/函数 等子分类；对象本身要等点分类小三角才加载
      useStore.setState(s => ({ expanded: new Set(s.expanded).add(dbKey) }))
      // D-05：打开库后在后台预取一次对象列表（主进程缓存 30s），点分类小三角时基本即点即开；
      // 预取失败不打扰用户，点分类时会再拉一次并显示骨架行
      window.setTimeout(() => { void ensureDbObjects(connId, db) }, 0)
    }
  }

  /**
   * 补齐某个库的对象缓存（点分类小三角时按需拉取；空库也记标记，避免反复查询）。
   * 返回本次拿到的对象列表：同 key 的并发加载（打开库的预取 / 表列表窗格）可能拿到
   * 更新的 fetch 序号，使这趟 loadTree 不写回 tree 缓存；此时调用方仍要拿到真实列表
   * 判断「该分类有没有对象」，不能因为 tree 暂未回填就把分类当空的收起。
   */
  const ensureDbObjects = async (connId: string, db: string, force = false): Promise<DbObject[] | undefined> => {
    const k = metaKey(connId, db)
    if (!force && fetchedRef.current.has(k)) return useStore.getState().tree[k]
    const inflight = objInflightRef.current.get(k)
    if (!force && inflight) {
      const list = await inflight
      return useStore.getState().tree[k] ?? list
    }
    let list: DbObject[] | undefined
    const p = (async () => {
      try {
        list = await loadTree(k, () => window.api.meta.objects(connId, db))
        fetchedRef.current.add(k)
      } catch { /* 连接失效时忽略 */ }
      finally { objInflightRef.current.delete(k) }
      return list
    })()
    objInflightRef.current.set(k, p)
    const got = await p
    return useStore.getState().tree[k] ?? got
  }

  /**
   * 分类小三角一直显示，点开才去读；读出来确实没有对象，小三角才消失。
   * D-05：对象分类先「乐观展开」——点下去立刻翻成展开态并在子级渲染骨架行，
   * 不再让用户盯着静止的小三角等元数据返回；加载完若该分类为空再收回（保持原空分类收起的行为）。
   */
  const toggleCat = async (connId: string, db: string, category: string, catKey: string) => {
    const expandedNow = useStore.getState().expanded
    const loadKey = `${connId}::${db}::${category}`
    // 已展开：加载中再点不收起（否则骨架行刚出现就被自己关掉，像点了没反应）；否则收起
    if (expandedNow.has(catKey)) {
      if (busyRef.current.has(loadKey)) return
      toggleExpanded(catKey); return
    }
    if (category === 'backup') {
      const list = await withBusy(loadKey, () => loadBackups(connId, db))
      setCatLoaded(m => ({ ...m, [loadKey]: true }))
      if (!list.length) return      // 空分类：保持收起
    } else if (category === 'query') {
      // 查询来自应用自己的存储，不需要连库；空库也能有查询，所以每次都读一次
      const res = await withBusy(loadKey, () => loadQueries(connId, db))
      setCatLoaded(m => ({ ...m, [loadKey]: true }))
      // 只有查询、没有组时，空分类保持收起（有组也要展开，否则看不到空文件夹）
      if (!res.queries.length && !res.groups.length) return
    } else {
      if (!catLoaded[loadKey]) {
        // 先展开 + 骨架行，再等对象列表
        useStore.setState(s => ({ expanded: new Set(s.expanded).add(catKey) }))
        const loaded = await withBusy(loadKey, () => ensureDbObjects(connId, db))
        setCatLoaded(m => ({ ...m, [loadKey]: true }))
        const objs = useStore.getState().tree[metaKey(connId, db)] || loaded || []
        if (!objs.some(o => kindsOfCat(category).includes(o.kind))) {
          // 空分类：加载完仍收起（不显示空壳）
          useStore.setState(s => {
            if (!s.expanded.has(catKey)) return s
            const next = new Set(s.expanded); next.delete(catKey)
            return { expanded: next }
          })
        }
        return
      }
      const objs = useStore.getState().tree[metaKey(connId, db)] || []
      if (!objs.some(o => kindsOfCat(category).includes(o.kind))) return
    }
    useStore.setState(s => ({ expanded: new Set(s.expanded).add(catKey) }))
  }

  /**  双击数据库：未打开→打开（变绿+展开子项）；已打开→确保展开（不会因双击而收起） */
  const dblClickDb = async (connId: string, db: string, dbKey: string) => {
    const key = `${connId}::${db}`
    if (useStore.getState().openedDbs.includes(key)) {
      // 已打开的库：双击 = 展开 / 收起（对齐文件夹直觉）。
      // 双击已展开的库要收起，避免只能右键「关闭数据库」。
      toggleExpanded(dbKey)
      return
    }
    await toggleDbOpen(connId, db) // 未打开：打开数据库（内部会自动展开子项）
    // 双击数据库 = 打开它并把主区「对象」窗格切到该库的对象列表；
    // U-16：按连接类型选默认分类，Redis 打开键列表、Mongo 打开集合列表，
    // 不再一律打开通用「表列表」（0 个表/新建表）。
    const connType = connections.find(c => c.id === connId)?.type
    const defCat = connType === 'redis' ? 'key' : connType === 'mongodb' ? 'collection' : 'table'
    openCategory(connId, db, defCat, catName(defCat))
  }

  /** 单击选中：只加载元数据并刷新信息窗格，不打开标签页 */
  const selectObject = async (connId: string, db: string, obj: DbObject) => {
    if (obj.kind !== 'table' && obj.kind !== 'view' && obj.kind !== 'collection' && obj.kind !== 'key') return
    const id = `${connId}::${db}::${obj.name}`
    if (!useStore.getState().tableMeta[id]) {
      try { useStore.getState().setTableMeta(id, await window.api.meta.tableMeta(connId, db, obj.name)) }
      catch { return }   // 视图/集合可能没有完整元数据，静默失败
    }
    // 与对象列表共用选中态：树里选中后切到「表列表」，顶部「设计」按钮直接可用
    setObjectSel({ connId, db, category: obj.kind, name: obj.name })
    setInfo(true, { connId, database: db, table: obj.name })
  }

  const openTable = (node: TreeNode) => {
    const id = `${node.connId}::${node.db}::${node.label}`
    // 标签名折叠成「表名 · 库名」
    const title = `${node.label} · ${node.db}`
    const existing = useStore.getState().tabs.find(x => x.id === id)
    if (existing) useStore.getState().updateTab(id, { title })
    addTab({ id, kind: 'table', title, connId: node.connId, database: node.db, table: node.label })
    // 每次从树里打开表都重置该表的筛选状态（包括标签已存在、只是重新激活的情况）
    window.dispatchEvent(new CustomEvent('gewudb:table-opened', {
      detail: { connId: node.connId, database: node.db, table: node.label }
    }))
    // 双击打开表也同步选中态（此时可能还没打开过「表列表」标签）
    setObjectSel({ connId: node.connId, db: node.db, category: node.kind, name: node.label })
    setInfo(true, { connId: node.connId, database: node.db, table: node.label })
    // 表结构（列/主键/DDL）不再阻塞标签创建：标签和网格先出来，元数据异步补上后自动生效。
    // 之前先 await 再 addTab，远程库两轮 SQL 要 80~130ms，这段时间界面毫无反应，体感就是卡住。
    if (!useStore.getState().tableMeta[id]) {
      void window.api.meta.tableMeta(node.connId, node.db, node.label)
        .then(meta => useStore.getState().setTableMeta(id, meta))
        .catch((e: any) => toast(t('读取表结构失败：{msg}', { msg: m(e?.message) }), 'err'))
    }
  }

  /** 新建触发器 / 事件：直接给一段可编辑模板，避免让用户从空白开始写 */
  const newTrigger = (connId: string, db: string, kind: string) => {
    const n = kind === 'event' ? 'evt_new' : 'trg_new'
    const sql = kind === 'event'
      ? `-- 新建事件（MySQL 需 SET GLOBAL event_scheduler = ON）\nCREATE EVENT \`${n}\`\n  ON SCHEDULE EVERY 1 DAY\n  STARTS CURRENT_TIMESTAMP\nDO\nBEGIN\n  -- TODO: 事件体\nEND;`
      : `-- 新建触发器\nDELIMITER $$\nCREATE TRIGGER \`${n}\`\n  BEFORE INSERT ON \`your_table\`\n  FOR EACH ROW\nBEGIN\n  -- TODO: 触发器逻辑\nEND$$\nDELIMITER ;`
    addTab({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query', title: `${t(kind === 'event' ? '新建事件' : '新建触发器')}`, connId, database: db, sql })
  }

  /** 分类标签的中文标题（对齐需求：不再叫「对象」，按分类叫「表列表 / 视图列表…」） */
  const CAT_LIST_TITLE: Record<string, string> = {
    table: '表列表', view: '视图列表', collection: '集合列表', key: '键列表',
    function: '函数列表', procedure: '存储过程列表', trigger: '触发器列表', event: '事件列表'
  }

  /** 点分类在主区域打开「表列表」（列表 + 动作按钮 + 计数），双击才开查询/建表 */
  const openCategory = (connId: string, db: string, category: string, _label: string) => {
    // 全局只有一个列表标签，切换分类/连接只换内容，避免点 表/视图/函数 各开一个标签把标签栏塞满。
    const id = 'obj'
    const title = t(CAT_LIST_TITLE[category] || '表列表')
    if (useStore.getState().tabs.some(x => x.id === id)) {
      useStore.getState().updateTab(id, { category, title, connId, database: db })
      useStore.getState().setActiveTab(id)
      return
    }
    addTab({ id, kind: 'objects', title, connId, database: db, category })
  }

  const openQuery = (connId: string, db: string) => {
    // 未指定库时回落到该连接已打开的库 / 连接配置里的默认库
    let database = db
    if (!database) {
      const opened = useStore.getState().openedDbs.find(k => k.startsWith(connId + '::'))
      database = opened ? opened.slice(connId.length + 2) : (useStore.getState().connections.find(c => c.id === connId)?.database || '')
    }
    // 默认库大小写规范化（问题 15b）：连接配置里手填的 firsthealth 与服务器实际
    // FirstHealth1 大小写不一致时，按库列表的真实写法打开，避免下拉出现两个同名库。
    if (database) {
      const actual = (useStore.getState().tree[metaKey(connId, '')] || [])
        .find(o => o.kind === 'database' && o.name.toLowerCase() === database.toLowerCase())?.name
      if (actual) database = actual
    }
    const id = `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
    // 标签标题不带连接/库描述（按用户要求去掉），连接与库在下方工具栏里选
    addTab({ id, kind: 'query', title: t('查询'), connId, database, sql: '' })
  }


  const runDdl = async (
    p: Promise<{ ok: boolean; message: string }>, okText?: string, important?: boolean,
    scope?: { connId: string; db: string }
  ) => {
    const r = await p
    if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return false }
    toast(okText || t('操作成功'), 'ok', important ? { important: true } : undefined)
    // 单库 DDL 只刷新所属库的对象列表：全量 refresh 会串行重拉所有连接/库，
    // 连接与库一多时侧栏要等很久才更新（重命名后要过几秒才看到新表名）
    if (scope) await refreshDb(scope.connId, scope.db, true)
    else await refresh()
    return true
  }

  const copyName = async (name: string) => {
    // 复制失败不再吞掉：copyToClipboard 会在状态栏报「剪贴板被占用」，
    // 同时把名字原样留在提示里，实在不行还能手抄
    if (!(await copyToClipboard(name, t('已复制到剪贴板')))) toast(name, 'info')
  }

  /**  连接「颜色」：颜色持久化到连接配置，树节点文字按颜色高亮 */
  const setConnColor = async (c: ConnectionConfig, color: string) => {
    try {
      await window.api.connections.save({ ...c, color })
      await refresh()
      toast(t('已更改连接颜色'), 'ok')
    } catch (e: any) { toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  //  连接颜色子菜单
  const connColorItems = (c: ConnectionConfig): ContextMenuItem[] => {
    const palette = [
      { label: t('红'), value: '#fc6360' },
      { label: t('橙'), value: '#f7a550' },
      { label: t('黄'), value: '#f3cd56' },
      { label: t('绿'), value: '#70ca57' },
      { label: t('蓝'), value: '#51b9f1' },
      { label: t('紫'), value: '#cf8bdf' },
    ]
    const cur = (c.color || '').toLowerCase()
    const items: ContextMenuItem[] = palette.map(p => ({
      id: `color-${p.value}`, label: p.label, dot: p.value, checked: cur === p.value,
      onClick: () => void setConnColor(c, p.value),
    }))
    items.push({ kind: 'sep' })
    items.push({
      id: 'color-custom', label: t('其它颜色…'), dot: (cur && !palette.some(p => p.value === cur)) ? cur : undefined,
      checked: !!cur && !palette.some(p => p.value === cur),
      onClick: () => {
        // 用原生取色器
        const input = document.createElement('input')
        input.type = 'color'
        input.value = /^#[0-9a-fA-F]{6}$/.test(cur) ? cur : '#3a7d44'
        input.style.position = 'fixed'
        input.style.left = '50%'
        input.style.top = '50%'
        input.style.width = '1px'
        input.style.height = '1px'
        input.style.opacity = '0'
        input.style.border = 'none'
        input.style.padding = '0'
        document.body.appendChild(input)
        const cleanup = () => { if (input.parentNode) input.parentNode.removeChild(input) }
        input.addEventListener('change', () => { const v = input.value; cleanup(); void setConnColor(c, v) }, { once: true })
        input.addEventListener('blur', cleanup, { once: true })
        input.click()
      },
    })
    items.push({ kind: 'sep' })
    items.push({
      id: 'color-none', label: t('无'), checked: !c.color,
      onClick: () => void setConnColor(c, ''),
    })
    return items
  }

  /** 只读文本窗口（权限 / DDL / 打印预览） */
  const [textDlg, setTextDlg] = useState<{ title: string; text: string; openFile?: string; openConn?: string; openDb?: string } | null>(null)

  /** 按连接类型给标识符加引号 */
  const qname = (connId: string, name: string) => {
    const type = connections.find(c => c.id === connId)?.type
    if (type === 'mssql') return `[${name.replaceAll(']', ']]')}]`
    if (type === 'mongodb') return name
    return '`' + name.replaceAll('`', '``') + '`'
  }

  /**
   * 转储 SQL 文件（「转储 SQL 文件」三种模式）。
   * 产出一个能直接打开的 .sql；这里保持一致，
   * 并把落盘路径、对象数、语句数回显出来，避免用户以为没执行。
   */
  const dumpTable = async (connId: string, db: string, table: string, mode: 'all' | 'structure' | 'data', dbLevel = false) => {
    // 已有转储在跑（含后台）：先回访它，不叠第二个丢掉第一个的进度
    if (dumpJobId && dumpInfo && !dumpProgress?.done) {
      setDumpOpen(true)
      toast(t('已有转储任务正在运行'), 'info')
      return
    }
    const modeLabel = { all: t('结构和数据'), structure: t('仅结构'), data: t('仅数据') }[mode]
    const target = await window.api.file.savePath(`${table || db}.sql`, [
      { name: t('SQL 文件'), extensions: ['sql'] }
    ])
    if (!target) return
    const name = connections.find(c => c.id === connId)?.name || connId
    setDumpInfo({ name, db, target, connId, table, modeLabel, dbLevel })
    setDumpProgress(null); setDumpStopping(false); setDumpOpen(true)
    dumpHandledRef.current = null
    try {
      // UX-19：走 backup.start 立刻拿 jobId，停止按钮才能真正取消作业
      const r = await window.api.backup.start({
        connId, db, table, filePath: target,
        structureOnly: mode === 'structure', dataOnly: mode === 'data'
      })
      setDumpJobId(r.jobId)
      const p = await window.api.job.progress(r.jobId).catch(() => null)
      if (p) setDumpProgress(p)
    } catch (e: any) {
      setDumpOpen(false); setDumpInfo(null)
      toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err')
    }
  }

  /** 转储进度订阅：前台完成弹结果，后台完成只更新胶囊等回访 */
  useEffect(() => {
    if (!dumpJobId) return
    return window.api.onJobProgress(p => {
      if (p.jobId !== dumpJobId) return
      setDumpProgress(p)
      useStore.getState().updateBackgroundJobProgress(p)
      if (!p.done || dumpHandledRef.current === p.jobId) return
      // 后台运行时不抢弹窗：胶囊显示完成/失败，点击重开看结论
      if (!dumpOpen) return
      dumpHandledRef.current = p.jobId
      setDumpOpen(false); setDumpStopping(false)
      useStore.getState().dismissBackgroundJob(p.jobId)
      const info = dumpInfo
      setDumpInfo(null); setDumpJobId(null); setDumpProgress(null)
      if (!info) return
      if (p.cancelled || (!p.error && m(p.phase) === t('已停止'))) {
        toast(t('转储已停止'), 'info')
      } else if (!p.error) {
        setTextDlg({
          title: t('转储 SQL 文件'),
          openFile: info.target, openConn: info.connId, openDb: info.db,
          text: [
            t('已转储成功'), '',
            `${t('文件')}：${info.target}`,
            `${info.dbLevel ? t('数据库') : t('表')}：${info.dbLevel ? info.db : `${info.db}.${info.table}`}`,
            `${t('范围')}：${info.modeLabel}${info.dbLevel ? ` · ${t('整个库')}` : ''}`,
            p.rows ? `${t('数据行数')}：${p.rows}` : ''
          ].filter(Boolean).join('\n')
        })
      } else {
        const f = friendly(p.error)
        setTextDlg({ title: t('转储 SQL 文件'), text: t('转储失败：') + '\n\n' + f.summary + (f.known && f.detail !== f.summary ? '\n\n' + f.detail : '') })
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dumpJobId, dumpOpen, dumpInfo])

  /** 状态栏胶囊点击回访转储（UX-19） */
  const jobReopen = useStore(s => s.jobReopen)
  useEffect(() => {
    if (!jobReopen || !dumpJobId || jobReopen.jobId !== dumpJobId) return
    useStore.getState().clearJobReopen()
    setDumpOpen(true)
    void window.api.job.progress(dumpJobId).then(p => { if (p) setDumpProgress(p) }).catch(() => {})
  }, [jobReopen, dumpJobId])

  const stopDump = async () => {
    if (!dumpJobId || dumpStopping) return
    if (!(await confirmOk({ tone: 'warning', message: t('确定要停止转储吗？已写入的部分文件不会保留。') }))) return
    setDumpStopping(true)
    try { await window.api.backup.cancel(dumpJobId) } catch { setDumpStopping(false) }
  }

  const backgroundDump = () => {
    if (!dumpJobId || !dumpInfo) return
    useStore.getState().upsertBackgroundJob({
      jobId: dumpJobId, source: 'dump',
      title: `${t('转储 SQL 文件')} · ${dumpInfo.dbLevel ? dumpInfo.db : `${dumpInfo.db}.${dumpInfo.table}`}`,
      progress: dumpProgress
    })
    setDumpOpen(false)
    toast(t('转储已在后台运行，点击状态栏任务可查看进度'), 'info')
  }

  const closeDump = () => {
    if (dumpJobId) useStore.getState().dismissBackgroundJob(dumpJobId)
    setDumpOpen(false); setDumpInfo(null); setDumpJobId(null); setDumpProgress(null); setDumpStopping(false)
  }

  /**
   * 导出数据字典（README 宣称的数据库节点右键功能，此前无入口无实现）。
   * 复用现有 meta IPC 逐表取结构，Markdown/HTML 走 writeText、Excel 走 writeData，
   * 不新增 IPC。table 给定时只导该表，否则导整个库的表/视图/集合。
   */
  const exportDataDictionary = async (connId: string, db: string, format: DataDictionaryFormat, table?: string) => {
    try {
      toast(t('正在生成数据字典…'), 'info')
      let names: string[]
      if (table) names = [table]
      else {
        const objs = await window.api.meta.objects(connId, db)
        names = objs.filter(o => o.kind === 'table' || o.kind === 'view' || o.kind === 'collection').map(o => o.name)
      }
      if (!names.length) { toast(t('该数据库没有可导出字典的表/视图/集合'), 'err'); return }
      const tables: TableMeta[] = []
      const failed: string[] = []
      for (const name of names) {
        try { tables.push(await window.api.meta.tableMeta(connId, db, name)) }
        catch { failed.push(name) }
      }
      if (!tables.length) { toast(t('读取表结构失败，数据字典未生成'), 'err'); return }
      const ext = format === 'markdown' ? 'md' : format === 'html' ? 'html' : 'xlsx'
      const target = await window.api.file.savePath(`${table || db}_数据字典.${ext}`, [
        format === 'markdown' ? { name: 'Markdown', extensions: ['md'] }
          : format === 'html' ? { name: 'HTML', extensions: ['html'] }
            : { name: t('Excel 工作簿'), extensions: ['xlsx'] }
      ])
      if (!target) return
      const input = {
        database: db,
        connectionName: connections.find(c => c.id === connId)?.name,
        tables,
        generatedAt: new Date().toLocaleString()
      }
      const res = format === 'xlsx'
        ? await window.api.file.writeData(target, dataDictionaryRows(input), 'xlsx', t('数据字典'))
        : await window.api.file.writeText(target, format === 'html'
          ? buildDataDictionaryHtml(input)
          : buildDataDictionaryMarkdown(input))
      if (!res.ok) { toast(m(res.message), 'err'); return }
      toast(failed.length
        ? t('数据字典已导出（{n} 个对象，{f} 个读取失败已跳过）', { n: tables.length, f: failed.length })
        : t('数据字典已导出（{n} 个对象）', { n: tables.length }), failed.length ? 'info' : 'ok', failed.length ? { important: true } : undefined)
    } catch (e: any) {
      toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err')
    }
  }

  const dataDictionaryMenu = (connId: string, db: string, table?: string): ContextMenuItem => ({
    id: 'dataDictionary', label: t('导出数据字典'), icon: 'book', children: [
      { id: 'dd.md', label: 'Markdown (.md)', onClick: () => void exportDataDictionary(connId, db, 'markdown', table) },
      { id: 'dd.html', label: 'HTML (.html)', onClick: () => void exportDataDictionary(connId, db, 'html', table) },
      { id: 'dd.xlsx', label: t('Excel 工作簿 (.xlsx)'), onClick: () => void exportDataDictionary(connId, db, 'xlsx', table) }
    ]
  })

  /** 在查询编辑器里打开已转储的 .sql*/
  const openDumpInEditor = async (file: string, connId: string, db: string) => {
    try {
      const sql = await window.api.file.readText(file)
      if (sql == null) { toast(t('读取文件失败'), 'err'); return }
      const name = file.split(/[\\/]/).pop() || file
      addTab({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query', title: name, connId, database: db, sql })
      setTextDlg(null)
    } catch (e: any) { toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /** 执行 SQL 文件：选文件 → 整段执行 → 回显语句数与影响行数 */
  const runSqlFile = async (connId: string, db: string) => {
    const file = await window.api.file.openPath([
      { name: t('SQL 文件'), extensions: ['sql'] },
      { name: t('所有文件'), extensions: ['*'] }
    ])
    if (!file) return
    const name = file.split(/[\\/]/).pop() || file
    toast(t('正在运行 {name}…', { name }), 'info')
    try {
      const text = await window.api.file.readText(file)
      if (!text || !text.trim()) { toast(t('文件是空的，没有可执行的 SQL'), 'err'); return }
      const r = adoptResult<QueryResult>(await window.api.query.run(connId, text, db || undefined, `sqlfile-${Date.now()}`))
      const stmts = r.batches?.length || 1
      const affected = (r.batches || []).reduce((n, b: any) => n + (b.affectedRows || 0), 0)
      if (r.error) {
        setTextDlg({
          title: t('执行 SQL 文件'),
          text: [t('文件') + '：' + file, '', t('执行中断：'), '', m(r.error)].join('\n')
        })
        return
      }
      setTextDlg({
        title: t('执行 SQL 文件'),
        text: [
          t('执行成功'),
          '',
          `${t('文件')}：${file}`,
          `${t('目标数据库')}：${db || '-'}`,
          `${t('语句数')}：${stmts}`,
          `${t('影响行数')}：${affected}`
        ].join('\n')
      })
    } catch (e: any) { toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /** 复制表/集合（结构 + 数据）；targetDb 与源库不同即为跨库粘贴 */
  const copyTable = async (connId: string, db: string, table: string, targetDb = db) => {
    const isColl = connections.find(c => c.id === connId)?.type === 'mongodb'
    const name = await askInput(isColl ? t('复制集合为') : t('复制表为'), `${table}_copy`, t('将复制表结构与数据'))
    if (!name?.trim()) return
    const r = await window.api.object.copyTable(connId, db, table, name.trim(), true, targetDb)
    toast(r.ok ? m(r.message) : t('操作失败：{msg}', { msg: m(r.message) }), r.ok ? 'ok' : 'err')
    if (r.ok) await refreshDb(connId, targetDb)
  }

  /** Ctrl+V：把对象剪贴板粘到当前选中的数据库（跨连接交给「数据传输」，不在这里硬做） */
  const pasteClipboard = async () => {
    const c = objClip.current
    if (!c) return
    const tgt = selDbOf(selKey)
    if (!tgt || !tgt.db) { toast(t('请先选中要粘贴到的数据库'), 'info'); return }
    if (tgt.connId !== c.connId) { toast(t('跨连接复制请使用「数据传输」'), 'info'); return }
    await copyTable(c.connId, c.db, c.name, tgt.db)
  }
  pasteClipRef.current = () => { void pasteClipboard() }

  /** Ctrl+V：把备份剪贴板里的备份复制到目标库的备份目录（跨库/跨连接均可） */
  const pasteBackupTo = async (connId: string, db: string) => {
    const c = getBackupClipboard()
    if (!c) return
    try {
      const nn = await window.api.backup.paste(c.connId, c.db, c.name, connId, db)
      toast(t('已粘贴备份'), 'ok')
      // 确保目标库的「备份」分类处于展开并已加载状态，粘贴后的新备份立即可见
      const loadKey = `${connId}::${db}::backup`
      setCatLoaded(m => ({ ...m, [loadKey]: true }))
      useStore.setState(s => ({ expanded: new Set(s.expanded).add(`cat::${connId}::${db}::backup`) }))
      await refreshBkTree(connId, db, nn)
    } catch (e: any) { toast(t('粘贴失败：{msg}', { msg: m(e?.message) }), 'err') }
  }
  pasteBkRef.current = (connId, db) => { void pasteBackupTo(connId, db) }

  /** 清空表（DELETE 全部记录，与「截断表」区分） */
  const clearTable = async (connId: string, db: string, table: string) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定清空表「{name}」的全部记录吗？此操作不可撤销。', { name: table })) }))) return
    const type = connections.find(c => c.id === connId)?.type
    if (type === 'mongodb') {
      await runDdl(window.api.object.truncateObject(connId, db, 'collection', table), t('已清空数据'), true, { connId, db })
      return
    }
    const r = adoptResult<QueryResult>(await window.api.query.run(connId, `DELETE FROM ${qname(connId, db)}.${qname(connId, table)}`, db))
    if ((r as any).error) { toast(t('操作失败：{msg}', { msg: m((r as any).error) }), 'err'); return }
    toast(t('已清空数据'), 'ok', { important: true })
    await refreshDb(connId, db)
  }

  /** 截断表（TRUNCATE，重置自增） */
  const truncateTable = async (connId: string, db: string, table: string) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定截断表「{name}」吗？自增值将重置，此操作不可撤销。', { name: table })) }))) return
    await runDdl(window.api.object.truncateObject(connId, db, 'table', table), t('已截断表'), true, { connId, db })
  }

  /** 新建对象（表 → 设计器；其他 → 输入名称） */
  const newObj = (connId: string, db: string, kind: string) => { void newObject(connId, db, kind) }

  // 右键菜单项构造
  const buildMenu = (target: CtxTarget): ContextMenuItem[] => {
    if (target.type === 'connection') {
      const c = connections.find(x => x.id === target.connId)
      if (!c) return []
      const on = connectedIds.includes(c.id)
      // （按用户要求移除「复制连接名 / 服务器监控 / 用户与角色 / 在数据库或模式中查找」）
      return [
        { id: 'toggle', label: on ? t('关闭连接') : t('打开连接'), icon: 'server', onClick: () => void toggleConnect(c.id) },
        { kind: 'sep' },
        { id: 'edit', label: t('编辑连接…'), icon: 'edit', onClick: () => setConnectionDialog({ open: true, cfg: c }) },
        { id: 'delete', label: t('删除连接'), icon: 'trash', danger: true, onClick: () => void deleteConnection(c.id, c.name) },
        { kind: 'sep' },
        { id: 'newDb', label: t('新建数据库…'), icon: 'database', onClick: () => void newDatabase(c.id) },
        { id: 'newQuery', label: t('新建查询'), icon: 'plus', onClick: () => openQuery(c.id, '') },
        { kind: 'sep' },
        { id: 'color', label: t('颜色'), icon: 'palette', children: connColorItems(c), onClick: () => {} },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refresh() }
      ]
    }
    if (target.type === 'database') {
      const { connId, db } = target
      const isOpen = openedDbs.includes(`${connId}::${db}`)
      // 数据库节点右键：打开/关闭、编辑、新建、删除、转储 SQL 文件、导出数据字典、刷新
      return [
        { id: 'open', label: isOpen ? t('关闭数据库') : t('打开数据库'), icon: 'database', onClick: () => toggleDbOpen(connId, db) },
        { kind: 'sep' },
        { id: 'edit', label: t('编辑数据库…'), icon: 'edit', onClick: () => setDbEdit({ connId, db }) },
        { id: 'newDb', label: t('新建数据库…'), icon: 'database', onClick: () => void newDatabase(connId) },
        { id: 'drop', label: t('删除数据库'), icon: 'trash', danger: true, onClick: () => void dropDatabase(connId, db) },
        { kind: 'sep' },
        { id: 'dump', label: t('转储 SQL 文件'), icon: 'download', children: [
          { id: 'dump.struct', label: t('仅结构'), onClick: () => void dumpTable(connId, db, '', 'structure', true) },
          { id: 'dump.all', label: t('结构和数据'), onClick: () => void dumpTable(connId, db, '', 'all', true) }
        ] },
        dataDictionaryMenu(connId, db),
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
      ]
    }
    if (target.type === 'category') {
      const { connId, db, category } = target
      if (category === 'table') {
        // 新建表 / 导入向导 / 导出向导 / 数据生成 / 执行 SQL 文件 / 刷新（按用户要求移除「在数据库中查找」「粘贴」）
        return [
          { id: 'new', label: t('新建表…'), icon: 'table', onClick: () => newObj(connId, db, 'table') },
          { kind: 'sep' },
          { id: 'import', label: t('导入向导…'), icon: 'upload', onClick: () => onWizard?.('import', { conn: connId, db }) },
          { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db }) },
          { id: 'datagen', label: t('数据生成…'), icon: 'sparkles', onClick: () => onWizard?.('datagen', { conn: connId, db }) },
          dataDictionaryMenu(connId, db),
          { kind: 'sep' },
          { id: 'runSql', label: t('执行 SQL 文件…'), icon: 'play', onClick: () => void runSqlFile(connId, db) },
          { kind: 'sep' },
          { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
        ]
      }
      if (category === 'view') {
        return [
          { id: 'new', label: t('新建视图'), icon: 'view', onClick: () => newObj(connId, db, 'view') },
          { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db }) },
          { kind: 'sep' },
          { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
        ]
      }
      if (category === 'function' || category === 'procedure') {
        return [
          { id: 'new', label: t('新建函数'), icon: 'function', onClick: () => newObj(connId, db, 'function') },
          { kind: 'sep' },
          { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
        ]
      }
      if (category === 'trigger' || category === 'event') {
        const isTrig = category === 'trigger'
        return [
          { id: 'new', label: t(isTrig ? '新建触发器' : '新建事件'), icon: 'plus', onClick: () => newTrigger(connId, db, category) },
          { kind: 'sep' },
          { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
        ]
      }
      if (category === 'query') {
        // 查询分类右键：新建查询 ┃ 新建组 ┃ 打开所在的文件夹… / 打开外部查询… ┃ 刷新（按用户要求移除「粘贴」）
        return [
          { id: 'new', label: t('新建查询'), icon: 'query', onClick: () => openQuery(connId, db) },
          { kind: 'sep' },
          { id: 'newGroup', label: t('新建组'), icon: 'folder', onClick: () => void newGroup(connId, db) },
          { kind: 'sep' },
          { id: 'openExt', label: t('打开外部查询…'), icon: 'code', onClick: () => toast(t('请用「文件 → 打开外部文件」加载 .sql'), 'info') },
          // 「查询」分类整体就是一个真实目录：<数据根>/queries/<连接名>/<库名>
          { id: 'openFolder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: () => void window.api.queries.openFolder(connId, db) },
          { kind: 'sep' },
          { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => { void loadQueries(connId, db) } }
        ]
      }
      // 备份分类：新建备份 ┃ 从文件还原备份… / 从备份文件提取 SQL… ┃ 打开所在的文件夹… ┃ 刷新（按用户要求去掉小字描述与「粘贴」）
      return [
        { id: 'newBackup', label: t('新建备份…'), icon: 'backup', onClick: () => { if (onNewBackup) onNewBackup(connId, db); else onOpenBackup?.(connId, db) } },
        { kind: 'sep' },
        { id: 'restore', label: t('从文件还原备份…'), icon: 'history', onClick: () => onWizard?.('restore', { conn: connId, db }) },
        { id: 'extract', label: t('从备份文件提取 SQL…'), icon: 'code', onClick: () => void window.api.backup.extractAny() },
        { kind: 'sep' },
        { id: 'openFolder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: () => void window.api.backup.reveal(connId, db) },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshBkTree(connId, db) }
      ]
    }

    // ——— 已保存的查询（打开 / 设计查询 / 新建查询 / 删除查询 / 导出向导 / 创建图表 / 管理组 / 复制 / 重命名 / 打开所在的文件夹 / 刷新） ———
    if (target.type === 'query') {
      const { connId, db, q } = target
      const key = `qry::${connId}::${db}::${q.id}`
      return [
        { id: 'open', label: t('设计查询'), icon: 'query', onClick: () => void openSavedQuery(q) },
        { kind: 'sep' },
        { id: 'new', label: t('新建查询'), icon: 'plus', onClick: () => openQuery(connId, db) },
        { id: 'del', label: t('删除查询'), icon: 'trash', danger: true, onClick: () => void removeQuery(q) },
        { kind: 'sep' },
        { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db }) },
        { kind: 'sep' },
        { id: 'group', label: t('管理组'), icon: 'folder', children: qGroupMenu(q, connId, db) },
        { id: 'copy', label: t('复制'), icon: 'copy', onClick: () => void copyQuery(q) },
        { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => { select(key, q.name); setQRename({ key, id: q.id, value: q.name }) } },
        { kind: 'sep' },
        // 查询本身就是磁盘上的一个 .sql 文件，直接定位过去
        { id: 'folder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: () => void window.api.queries.reveal(q.id) },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void loadQueries(connId, db) }
      ]
    }

    // ——— 查询组（新建组(灰) / 删除组 / 重命名 ┃ 刷新） ———
    if (target.type === 'qgroup') {
      const { connId, db, group } = target
      const key = `qg::${connId}::${db}::${group}`
      return [
        { id: 'newGroup', label: t('新建组'), icon: 'plus', onClick: () => void newGroup(connId, db) },
        { kind: 'sep' },
        { id: 'delGroup', label: t('删除组'), icon: 'trash', danger: true, onClick: () => void removeGroup(connId, db, group) },
        { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => { select(key, group); setGrpRename({ key, connId, db, from: group, value: group }) } },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void loadQueries(connId, db) }
      ]
    }

    // ——— 备份文件（按用户要求移除「查看备份内容 / 管理组 / 复制」） ———
    if (target.type === 'backup') {
      const { connId, db, name, path } = target
      return [
        { id: 'restore', label: t('还原备份'), icon: 'history', onClick: () => onRestoreFile?.(connId, db, path) },
        { id: 'new', label: t('新建备份…'), icon: 'backup', onClick: () => { if (onNewBackup) onNewBackup(connId, db); else onOpenBackup?.(connId, db) } },
        { id: 'del', label: t('删除备份'), icon: 'trash', onClick: () => void deleteBk(connId, db, name) },
        { kind: 'sep' },
        { id: 'extract', label: t('提取 SQL'), icon: 'code', onClick: () => void extractBk(connId, db, name) },
        { id: 'duplicate', label: t('创建副本'), icon: 'copy', onClick: () => void duplicateBk(connId, db, name) },
        { kind: 'sep' },
        { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => { select(`bak::${connId}::${db}::${name}`, bkBase(name)); setBkRename({ key: `bak::${connId}::${db}::${name}`, connId, db, name, value: bkBase(name) }) } },
        { kind: 'sep' },
        { id: 'folder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: () => void window.api.backup.reveal(connId, db, name) },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshBkTree(connId, db, name) }
      ]
    }

    // ——— 对象节点 ———
    const { connId, db, obj } = target
    const isTable = obj.kind === 'table'
    const isView = obj.kind === 'view'
    const isRoutine = obj.kind === 'function' || obj.kind === 'procedure'
    const openIt = () => void openTable({ key: '', kind: obj.kind, label: obj.name, connId, db, obj })

    if (obj.kind === 'key') {
      // Redis 键：只保留查看 / 复制名 / 刷新 / 删除（键内容的增删改用命令窗口）
      return [
        { id: 'open', label: t('查看键'), icon: 'key', onClick: openIt },
        { id: 'copyName', label: t('复制名称'), icon: 'copy', onClick: () => void copyToClipboard(obj.name, t('已复制')) },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) },
        { kind: 'sep' },
        { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => void renameObject(connId, db, obj) },
        { id: 'drop', label: t('删除键'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) }
      ]
    }

    if (isTable) {
      // 表节点右键：去掉「打开表」，与设计表等入口对齐（打开表仍保留双击 / 对象面板按钮）
      return [
        { id: 'design', label: t('设计表…'), icon: 'columns', onClick: () => setDesigner({ connId, db, table: obj.name }) },
        { id: 'newTable', label: t('新建表…'), icon: 'plus', onClick: () => setDesigner({ connId, db }) },
        { kind: 'sep' },
        { id: 'drop', label: t('删除表'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) },
        { id: 'clear', label: t('清空表'), icon: 'warning', danger: true, onClick: () => void clearTable(connId, db, obj.name) },
        { id: 'truncate', label: t('截断表'), icon: 'warning', danger: true, onClick: () => void truncateTable(connId, db, obj.name) },
        { kind: 'sep' },
        { id: 'import', label: t('导入向导…'), icon: 'upload', onClick: () => onWizard?.('import', { conn: connId, db, table: obj.name }) },
        { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db, table: obj.name }) },
        { id: 'datagen', label: t('数据生成…'), icon: 'sparkles', onClick: () => onWizard?.('datagen', { conn: connId, db, table: obj.name }) },
        { kind: 'sep' },
        { id: 'sync', label: t('数据同步…'), icon: 'sync', onClick: () => onWizard?.('sync', { conn: connId, db, table: obj.name }) },
        { kind: 'sep' },
        {
          id: 'dump', label: t('转储 SQL 文件'), icon: 'download', children: [
            { id: 'dump.struct', label: t('仅结构'), onClick: () => void dumpTable(connId, db, obj.name, 'structure') },
            { id: 'dump.all', label: t('结构和数据'), onClick: () => void dumpTable(connId, db, obj.name, 'all') }
          ]
        },
        dataDictionaryMenu(connId, db, obj.name),
        { id: 'runSqlFile', label: t('执行 SQL 文件…'), icon: 'play', onClick: () => void runSqlFile(connId, db) },
        { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => void renameObject(connId, db, obj) },
        { kind: 'sep' },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
      ]
    }

    if (isView) {
      return [
        { id: 'open', label: t('打开视图'), icon: 'view', onClick: openIt },
        { id: 'design', label: t('设计视图'), icon: 'columns', onClick: () => void openDefinition(connId, db, obj) },
        { id: 'newView', label: t('新建视图'), icon: 'plus', onClick: () => newObj(connId, db, 'view') },
        { kind: 'sep' },
        { id: 'drop', label: t('删除视图'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) },
        { kind: 'sep' },
        { id: 'definition', label: t('查看定义'), icon: 'code', onClick: () => void openDefinition(connId, db, obj) },
        { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db, table: obj.name }) },
        { kind: 'sep' },
        { id: 'copyName', label: t('复制'), icon: 'copy', onClick: () => void copyName(obj.name) },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
      ]
    }

    if (obj.kind === 'trigger' || obj.kind === 'event') {
      const isTrig = obj.kind === 'trigger'
      return [
        { id: 'definition', label: t(isTrig ? '查看触发器定义' : '查看事件定义'), icon: 'code', onClick: () => void openDefinition(connId, db, obj) },
        { id: 'edit', label: t('编辑定义'), icon: 'edit', onClick: () => void openDefinition(connId, db, obj) },
        { kind: 'sep' },
        { id: 'newTrig', label: t(isTrig ? '新建触发器' : '新建事件'), icon: 'plus', onClick: () => newTrigger(connId, db, obj.kind) },
        { id: 'drop', label: t(isTrig ? '删除触发器' : '删除事件'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) },
        { kind: 'sep' },
        { id: 'copyName', label: t('复制名称'), icon: 'copy', onClick: () => void copyName(obj.name) },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
      ]
    }

    if (isRoutine) {
      return [
        { id: 'open', label: t('打开函数'), icon: 'function', onClick: () => void openDefinition(connId, db, obj) },
        { id: 'design', label: t('设计函数'), icon: 'columns', onClick: () => void openDefinition(connId, db, obj) },
        { id: 'run', label: t('执行函数'), icon: 'play', onClick: () => openQuery(connId, db) },
        { id: 'newFunc', label: t('新建函数'), icon: 'plus', onClick: () => newObj(connId, db, 'function') },
        { kind: 'sep' },
        { id: 'drop', label: t('删除函数'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) },
        { kind: 'sep' },
        { id: 'copyName', label: t('复制'), icon: 'copy', onClick: () => void copyName(obj.name) },
        { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
      ]
    }

    // 集合（MongoDB）
    return [
      { id: 'open', label: t('打开集合'), icon: 'collection', onClick: openIt },
      { id: 'newColl', label: t('新建集合'), icon: 'plus', onClick: () => newObj(connId, db, 'collection') },
      { kind: 'sep' },
      { id: 'drop', label: t('删除集合'), icon: 'trash', danger: true, onClick: () => void dropObject(connId, db, obj) },
      { id: 'clear', label: t('清空集合'), icon: 'warning', danger: true, onClick: () => void clearTable(connId, db, obj.name) },
      { id: 'copyColl', label: t('复制集合'), icon: 'copy', onClick: () => void copyTable(connId, db, obj.name) },
      { kind: 'sep' },
      { id: 'export', label: t('导出向导…'), icon: 'download', onClick: () => onWizard?.('export', { conn: connId, db, table: obj.name }) },
      { id: 'import', label: t('导入向导…'), icon: 'upload', onClick: () => onWizard?.('import', { conn: connId, db, table: obj.name }) },
      { kind: 'sep' },
      { id: 'copyName', label: t('复制名称'), icon: 'copy', onClick: () => void copyName(obj.name) },
      { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => void renameObject(connId, db, obj) },
      { kind: 'sep' },
      { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void refreshDb(connId, db) }
    ]
  }

  // —— DDL 动作 ——
  const newDatabase = (connId: string) => { setNewDbDlg(connId) }
  const newObject = async (connId: string, db: string, kind: string) => {
    // 关系型数据库走可视化表设计器；MongoDB 仍用简单输入
    if (kind === 'table') { setDesigner({ connId, db }); return }
    const name = await askInput(t('输入新集合名称'))
    if (!name?.trim()) return
    await runDdl(window.api.object.createObject(connId, db, kind, name.trim()), t('已新建对象'), undefined, { connId, db })
  }
  const dropDatabase = async (connId: string, db: string) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除数据库「{name}」吗？此操作不可撤销。', { name: db })) }))) return
    await runDdl(window.api.object.dropDatabase(connId, db), t('已删除数据库'), true)
  }
  const dropObject = async (connId: string, db: string, obj: DbObject) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除「{name}」吗？此操作不可撤销。', { name: obj.name })) }))) return
    await runDdl(window.api.object.dropObject(connId, db, obj.kind, obj.name), t('已删除对象'), true, { connId, db })
  }
  const renameObject = async (connId: string, db: string, obj: DbObject) => {
    const name = await askInput(t('输入新名称'), obj.name)
    const next = name?.trim()
    if (!next || next === obj.name) return
    // 乐观更新：先在本地树缓存里把旧名换掉，重命名一确认就显示新名，
    // 不用等后端重读整库对象列表往返
    const key = metaKey(connId, db)
    const cur = useStore.getState().tree[key]
    if (cur) setTree(key, cur.map(o => (o.kind === obj.kind && o.name === obj.name ? { ...o, name: next } : o)))
    const ok = await runDdl(window.api.object.renameObject(connId, db, obj.kind, obj.name, next), t('已重命名'), undefined, { connId, db })
    // 重命名失败：冲掉乐观更新的本地树，回读服务器真实列表
    if (!ok) await refreshDb(connId, db, true)
  }
  const deleteConnection = async (id: string, name: string) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除连接「{name}」吗？此操作不可撤销。', { name })) }))) return
    await window.api.connections.remove(id)
    toast(t('已删除连接'), 'ok', { important: true })
    await refresh()
  }
  const refreshDb = async (connId: string, db: string, silent = false) => {
    try {
      await loadTree(metaKey(connId, db), () => window.api.meta.objects(connId, db))
      fetchedRef.current.add(metaKey(connId, db))
      if (!silent) toast(t('已刷新'), 'ok')
    } catch (e: any) { toast(t('加载对象失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /** 打开视图 / 存储过程 / 函数的定义，直接落到 SQL 编辑器标签页 */
  const openDefinition = async (connId: string, db: string, obj: DbObject) => {
    const r = await window.api.object.definition(connId, db, obj.kind, obj.name)
    if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return }
    addTab({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'query',
      title: `${obj.name} · ${obj.kind}`,
      connId,
      database: db,
      sql: r.ddl || `-- ${t('（未读取到定义）')}`
    })
  }

  const openCtx = (e: React.MouseEvent, target: CtxTarget) => {
    e.preventDefault()
    e.stopPropagation()
    setCtx({ x: e.clientX, y: e.clientY, target })
  }

  /** 备份分类按需读盘（每次展开重读，备份完成后列表即刻更新） */
  const loadBackups = async (connId: string, db: string): Promise<BackupFile[]> => {
    const k = `${connId}::${db}`
    setBkList(s => ({ ...s, [k]: 'loading' }))
    try {
      const list = await window.api.backup.list(connId, db)
      setBkList(s => ({ ...s, [k]: list }))
      return list
    } catch {
      setBkList(s => ({ ...s, [k]: [] }))
      return []
    }
  }

  /** 「查询」分类按需读取（点开分类小三角时才去读该库的查询） */
  const loadQueries = async (connId: string, db: string): Promise<{ queries: SavedQuery[]; groups: string[] }> => {
    const k = `${connId}::${db}`
    setQryList(s => ({ ...s, [k]: 'loading' }))
    try {
      const [list, groups] = await Promise.all([
        window.api.queries.list(connId, db),
        window.api.queries.groups(connId, db)
      ])
      setQryList(s => ({ ...s, [k]: list }))
      setQryGroups(s => ({ ...s, [k]: groups.map(g => g.name) }))
      return { queries: list, groups: groups.map(g => g.name) }
    } catch {
      setQryList(s => ({ ...s, [k]: [] }))
      setQryGroups(s => ({ ...s, [k]: [] }))
      return { queries: [], groups: [] }
    }
  }

  /** 展开「查询」分类（新建组后要能看到刚建的文件夹） */
  const expandQueryCat = (connId: string, db: string) => {
    const catKey = `cat::${connId}::${db}::query`
    useStore.setState(s => ({ expanded: new Set(s.expanded).add(catKey) }))
    setCatLoaded(m => ({ ...m, [`${connId}::${db}::query`]: true }))
  }

  /** 「新建组」：立即在树里建一个「New Group」并进入就地改名 */
  const newGroup = async (connId: string, db: string) => {
    try {
      const g = await window.api.queries.newGroup(connId, db)
      await loadQueries(connId, db)
      expandQueryCat(connId, db)
      const key = `qg::${connId}::${db}::${g.name}`
      setGrpRename({ key, connId, db, from: g.name, value: g.name })
      select(key, g.name)
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /** 组改名：提交后重读该库（组内查询跟着换组名） */
  const commitGrpRename = async () => {
    const r = grpRename
    if (!r) return
    setGrpRename(null)
    const v = r.value.trim()
    if (!v || v === r.from) return
    try {
      await window.api.queries.renameGroup(r.connId, r.db, r.from, v)
      // 组改名后展开 key 也变了：原本展开的就跟着展开
      const oldKey = `qg::${r.connId}::${r.db}::${r.from}`
      if (useStore.getState().expanded.has(oldKey)) {
        useStore.setState(s => {
          const next = new Set(s.expanded)
          next.delete(oldKey)
          next.add(`qg::${r.connId}::${r.db}::${v}`)
          return { expanded: next }
        })
      }
      await loadQueries(r.connId, r.db)
      select(`qg::${r.connId}::${r.db}::${v}`, v)
      toast(t('已重命名'), 'ok')
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /**
   * 删除组：确认框说明「组内查询也会一起永久删除」，
   * 确认后连同组内查询删除，并关掉这些查询已打开的标签。
   */
  const removeGroup = async (connId: string, db: string, name: string) => {
    const cached = qryList[`${connId}::${db}`]
    const inside = Array.isArray(cached) ? cached.filter(q => q.group === name) : []
    const msg = inside.length
      ? t('确定要删除组「{g}」吗？组内的 {n} 个查询会被一起永久删除。', { g: name, n: inside.length })
      : t('确定要删除组「{g}」吗？', { g: name })
    if (!(await confirmOk({ tone: 'warning', message: (msg) }))) return
    try {
      const removed = await window.api.queries.removeGroup(connId, db, name, inside.length > 0)
      const st = useStore.getState()
      for (const id of removed) {
        const tab = st.tabs.find(x => x.queryId === id)
        if (tab) st.closeTab(tab.id)
      }
      await loadQueries(connId, db)
      select(`cat::${connId}::${db}::query`, t('查询'))
      toast(t('已删除组「{n}」', { n: name }), 'ok')
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /** 「管理组 → 移动到 / 从组中排除」：group 为空表示排除出组 */
  const moveToGroup = async (q: SavedQuery, group: string) => {
    try {
      const moved = await window.api.queries.moveToGroup(q.id, group || undefined)
      // 文件换目录后 id 变了，标签里的 queryId 跟着换，否则再次保存会写出一个重复文件
      repointQueryTab(q.id, moved)
      await loadQueries(q.connId, q.database)
      if (group) {
        useStore.setState(s => ({ expanded: new Set(s.expanded).add(`qg::${q.connId}::${q.database}::${group}`) }))
        toast(t('已移动到「{n}」', { n: group }), 'ok')
      } else {
        toast(t('已从组中排除'), 'ok')
      }
      select(`qry::${q.connId}::${q.database}::${moved.id}`, moved.name)
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /** 打开已保存的查询：标题即查询名 */
  const openSavedQuery = async (q: SavedQuery) => {
    // 标签用独立的随机 id，绑定关系靠 queryId —— 查询文件改名/换组后 queryId 变了，
    // 标签 id 不用跟着变（否则要连带改 store 里的 key）
    const st = useStore.getState()
    const opened = st.tabs.find(x => x.queryId === q.id)
    if (opened) { st.setActiveTab(opened.id); return }
    // 打开时按 id 重新读取（queries.get）：树缓存可能是旧的，文件在外部被改过要拿到最新 SQL
    let fresh = q
    try {
      const got = await window.api.queries.get(q.id)
      if (got) fresh = got
      else { toast(t('查询文件不存在，已刷新列表'), 'err'); void loadQueries(q.connId, q.database); return }
    } catch { /* 读取失败回落到树缓存，不阻断打开 */ }
    // await 期间连点两次：第二个回来时标签已开，直接激活不重复开
    const opened2 = useStore.getState().tabs.find(x => x.queryId === fresh.id)
    if (opened2) { useStore.getState().setActiveTab(opened2.id); return }
    addTab({ id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, kind: 'query', title: fresh.name, connId: fresh.connId, database: fresh.database, sql: fresh.sql, queryId: fresh.id, savedSql: fresh.sql })
  }

  /**
   * 查询的 .sql 文件被改名/移动后，把打开着的标签里的 queryId 换成新值。
   * 不换的话保存时会按旧路径找不到文件，从而落成一条重复查询。
   */
  const repointQueryTab = (oldId: string, next: SavedQuery) => {
    const st = useStore.getState()
    for (const tab of st.tabs) {
      if (tab.queryId !== oldId) continue
      st.updateTab(tab.id, { queryId: next.id, title: next.name, savedSql: next.sql, database: next.database })
    }
  }

  /** 查询树内重命名：提交后重读该库的查询列表 */
  const commitQRename = async () => {
    const r = qRename
    if (!r) return
    setQRename(null)
    const v = r.value.trim()
    if (!v) return
    try {
      const q = await window.api.queries.rename(r.id, v)
      // 文件改名后 id（相对路径）也变了：把打开着的标签指到新文件，标题同步
      repointQueryTab(r.id, q)
      await loadQueries(q.connId, q.database)
      select(`qry::${q.connId}::${q.database}::${q.id}`, q.name)
      toast(t('已重命名'), 'ok')
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /** 删除查询：确认后删除并按当前列表重新选中 */
  const removeQuery = async (q: SavedQuery) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定要删除查询「{n}」吗？此操作不可撤销。', { n: q.name })) }))) return
    try {
      await window.api.queries.remove(q.id)
      const st = useStore.getState()
      const tab = st.tabs.find(x => x.queryId === q.id)
      if (tab) st.closeTab(tab.id)
      const res = await loadQueries(q.connId, q.database)
      if (!res.queries.length && !res.groups.length) select(`cat::${q.connId}::${q.database}::query`, t('查询'))
      toast(t('已删除查询「{n}」', { n: q.name }), 'ok')
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /**「复制」：在同一个库下生成「名称 - 副本」 */
  const copyQuery = async (q: SavedQuery) => {
    try {
      const c = await window.api.queries.duplicate(q.id)
      await loadQueries(c.connId, c.database)
      select(`qry::${c.connId}::${c.database}::${c.id}`, c.name)
      toast(t('已复制为「{n}」', { n: c.name }), 'ok')
    } catch (e: any) { toast(m(e?.message), 'err') }
  }

  /** 通知备份窗格：树里改了备份（重命名 / 复制 / 删除 / 刷新）后同步刷新，并可指定选中项 */
  const notifyBackupChanged = (connId: string, db: string, selected?: string) =>
    window.dispatchEvent(new CustomEvent('gewudb:backup-changed', { detail: { connId, db, select: selected } }))

  /** 备份操作后重读列表，并决定树上选中哪一行（文件还在就选它，否则回到分类行） */
  const refreshBkTree = async (connId: string, db: string, keepName?: string) => {
    const list = await loadBackups(connId, db)
    const still = !!(keepName && list.some(f => f.name === keepName))
    if (still && keepName) select(`bak::${connId}::${db}::${keepName}`, bkBase(keepName))
    else select(`cat::${connId}::${db}::backup`, t('备份'))
    notifyBackupChanged(connId, db, still ? keepName : undefined)
  }

  // 内联重命名的两个标记：防止「回车提交」后被随后的 blur 再提交一次，或 Esc 取消后 blur 反而提交
  const bkRenameBusy = useRef(false)
  const bkRenameCancelled = useRef(false)

  const cancelBkRename = () => { bkRenameCancelled.current = true; setBkRename(null) }

  const commitBkRename = async () => {
    if (bkRenameCancelled.current) { bkRenameCancelled.current = false; return }
    if (bkRenameBusy.current) return
    const r = bkRename
    if (!r) return
    bkRenameBusy.current = true
    setBkRename(null)
    const next = r.value.trim()
    try {
      if (!next || next === bkBase(r.name)) return
      const name = await window.api.backup.rename(r.connId, r.db, r.name, next)
      toast(t('已重命名'), 'ok')
      await refreshBkTree(r.connId, r.db, name)
    } catch (e: any) {
      toast(t('重命名失败：{msg}', { msg: m(e?.message) }), 'err')
    } finally { bkRenameBusy.current = false }
  }

  /** 树里「删除备份」：确认后删文件，列表跟着少一项 */
  const deleteBk = async (connId: string, db: string, name: string) => {
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除备份「{name}」吗？此操作不可撤销。', { name: bkBase(name) })) }))) return
    try {
      await window.api.backup.delete(connId, db, name)
      toast(t('已删除备份'), 'ok', { important: true })
      await refreshBkTree(connId, db)
    } catch (e: any) { toast(t('删除失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /** 树里「提取 SQL」：把该备份导出成 .sql */
  const extractBk = async (connId: string, db: string, name: string) => {
    try {
      const r = await window.api.backup.saveExtracted(connId, db, name)
      if (r.ok) toast(t('已提取 SQL'), 'ok')
    } catch (e: any) { toast(t('提取失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /** 树里「创建副本」：同库复制一份备份文件并选中新文件 */
  const duplicateBk = async (connId: string, db: string, name: string) => {
    try {
      const nn = await window.api.backup.duplicate(connId, db, name)
      toast(t('已创建副本'), 'ok')
      await refreshBkTree(connId, db, nn)
    } catch (e: any) { toast(t('操作失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  /**
   * 「管理组 ▸」子菜单 —— ：新建组 / 移动到 ▸ 组列表 / 从组中排除（不在组里时灰显）。
   * 「移动到」里只列真实存在的组，（没有「不在组中」这一项，移出用「从组中排除」）。
   */
  const qGroupMenu = (q: SavedQuery, connId: string, db: string): ContextMenuItem[] => {
    const names = qryGroups[`${connId}::${db}`] || []
    return [
      { id: 'g.new', label: t('新建组'), icon: 'plus', onClick: () => void newGroup(connId, db) },
      {
        id: 'g.move', label: t('移动到'), icon: 'folder', disabled: !names.length,
        // 没有组时不出现箭头，所以不给 children
        children: names.length
          ? names.map(n => ({
            id: `g.move.${n}`, label: n, checked: q.group === n,
            onClick: () => void moveToGroup(q, n)
          }))
          : undefined
      },
      { id: 'g.exclude', label: t('从组中排除'), disabled: !q.group, onClick: () => void moveToGroup(q, '') }
    ]
  }

  // ——— 筛选 ———  // 底部搜索框对「连接 / 数据库 / 表 / 视图 / 函数 / 备份…」统一做包含匹配，
  // 命中路径自动展开，未命中的连接整条隐藏；空格分隔多个关键词时需全部命中。
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const searching = terms.length > 0
  searchingRef.current = searching
  const hit = (s?: string) => {
    if (!searching) return true
    const v = lowerCached(s || '')
    return terms.every(t => v.includes(t))
  }
  /** 命中片段高亮（用首个关键词） */
  const hl = (s: string) => {
    if (!searching) return <>{s}</>
    const t = terms[0]
    const i = lowerCached(s).indexOf(t)
    if (i < 0) return <>{s}</>
    return <>{s.slice(0, i)}<mark>{s.slice(i, i + t.length)}</mark>{s.slice(i + t.length)}</>
  }
  /** 某连接下是否有命中（自身 / 库名 / 已缓存对象名） */
  /** 某库下是否有命中的叶子：对象 / 备份文件 / 已保存查询（备份与查询不在对象缓存里，须单独判） */
  const dbLeafHit = (connId: string, db: string) => {
    if ((tree[metaKey(connId, db)] || []).some(o => hit(o.name))) return true
    const bks = bkList[`${connId}::${db}`]
    if (Array.isArray(bks) && bks.some(f => hit(bkBase(f.name)) || hit(f.name))) return true
    const qs = qryList[`${connId}::${db}`]
    if (Array.isArray(qs) && qs.some(q => hit(q.name) || (q.group ? hit(q.group) : false))) return true
    return false
  }
  const connHasHit = (c: ConnectionConfig) => {
    if (!searching) return true
    if (hit(c.name) || hit(c.host) || hit(c.user) || hit(c.database)) return true
    const dbs: DbObject[] = tree[metaKey(c.id, '')] || []
    return dbs.some(d => hit(d.name) || dbLeafHit(c.id, d.name))
  }

  // 筛选要匹配表/视图名，所以开始搜索时把已打开库的对象补拉一遍；平时保持「点小三角才加载」
  useEffect(() => {
    if (!searching) return
    let stop = false
    void (async () => {
      const st = useStore.getState()
      for (const key of st.openedDbs) {
        if (stop) return
        const cid = key.split('::')[0]
        const db = key.split('::').slice(1).join('::')
        if (!db || !st.connectedIds.includes(cid)) continue
        await ensureDbObjects(cid, db)
        // 备份/查询是按需加载的分类：搜索时不补拉就永远搜不到备份节点（问题 15d）。
        // 已缓存的不重读，避免每个键击都扫盘。
        const k = `${cid}::${db}`
        if (!Array.isArray(bkListRef.current[k])) await loadBackups(cid, db)
        if (!Array.isArray(qryListRef.current[k])) await loadQueries(cid, db)
      }
    })()
    return () => { stop = true }
  }, [search])

  // 打开的数据库 / 表（有标签页打开即视为 Open）。
  // 只订阅派生的 conn::db::table 键串：编辑器改 SQL 时 tabs 数组换新引用，
  // 若整订阅 tabs，对象树会随每次同步整树重渲染（Top12 #4）
  const openKeys = useStore(useShallow(s => s.tabs.map(t => `${t.connId}::${t.database || ''}::${t.table || ''}`)))
  const openTables = new Set(openKeys.filter(k => !k.endsWith('::')) )

  /**
   * U-01：对象树高亮跟随当前激活页签。此前 selKey 只由树内点击写入，
   * 切到查询页签后仍高亮另一张表，易误判当前对象。
   * 只订阅派生字符串（页签类型/连接/库/对象/分类等），编辑 SQL 不触发；
   * 树内单击选中不改变激活页签时不回抢高亮，下一次切页签再跟随。
   * 查询页签无对应表：已保存查询高亮其查询节点，未保存的高亮其库（无库则连接）。
   */
  const activeTabSyncKey = useStore(s => {
    const tab = s.tabs.find(x => x.id === s.activeTab)
    if (!tab) return ''
    const objKind = tab.kind === 'table' && tab.table
      ? (s.tree[metaKey(tab.connId, tab.database || '')] || []).find(o => o.name === tab.table)?.kind || 'table'
      : ''
    return [tab.kind, tab.connId, tab.database || '', tab.table || '', tab.category || '',
      tab.queryId || '', tab.file || '', objKind, tab.queryId ? tab.title : ''].join('\u001f')
  })
  useEffect(() => {
    const [kind, connId, db, table, category, queryId, file, objKind, title] = activeTabSyncKey.split('\u001f')
    if (!kind || !connId || kind === 'history') { setSelKey(''); setSelName(''); return }
    const connName = connections.find(c => c.id === connId)?.name || connId
    if (kind === 'table' && table && db) { select(`obj::${connId}::${db}::${objKind || 'table'}::${table}`, table); return }
    if (kind === 'objects' && db) { select(`cat::${connId}::${db}::${category || 'table'}`, catName(category || 'table')); return }
    if (kind === 'backup' && db) {
      if (file) select(`bak::${connId}::${db}::${file}`, bkBase(file))
      else select(`cat::${connId}::${db}::backup`, catName('backup'))
      return
    }
    if (kind === 'query' && queryId && db) { select(`qry::${connId}::${db}::${queryId}`, title || queryId); return }
    if (db) { select(`db::${connId}::${db}`, db); return }
    select(`conn::${connId}`, connName)
    // 只在激活页签的派生键变化时跟随；select/catName/connections 取当次渲染值即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabSyncKey])

  // 按分组归集连接
  const groups = new Map<string, typeof connections>()
  for (const c of connections) {
    const g = c.group || t('未分组')
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(c)
  }

  /**
   * UX-30 对象树键盘导航：roving tabindex（选中行 tabIndex=0，其余 -1，
   * 容器本身也可聚焦兜底）；↑↓/Home/End/PageUp/PageDown 移动，
   * → 展开或进子级，← 收起或回父级，Enter 打开，F2 重命名，
   * 直接敲字母 type-ahead 跳到同首字母行。焦点环见 .tree-row:focus-visible。
   */
  const rowProps = (key: string, name: string, depth: number, opts?: { expanded?: boolean; enter?: 'click' | 'dblclick'; rename?: () => void; first?: boolean }) => {
    if (opts?.rename) renameActionsRef.current[key] = opts.rename
    return {
      role: 'treeitem' as const,
      'aria-selected': selKey === key,
      'aria-expanded': opts?.expanded,
      'aria-level': depth + 1,
      'data-tree-key': key,
      'data-tree-name': name,
      'data-tree-depth': depth,
      'data-tree-enter': opts?.enter || 'dblclick',
      tabIndex: selKey === key || (!selKey && opts?.first) ? 0 : -1
    }
  }
  const onTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.closest('input,textarea,[contenteditable="true"]')) return
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-tree-key]'))
    if (!rows.length) return
    const curEl = (document.activeElement as HTMLElement | null)?.closest?.('[data-tree-key]') as HTMLElement | null
    let idx = curEl ? rows.indexOf(curEl) : rows.findIndex(r => r.dataset.treeKey === selKey)
    const focusRow = (i: number) => {
      const el = rows[Math.max(0, Math.min(rows.length - 1, i))]
      if (!el) return
      el.focus()
      el.scrollIntoView({ block: 'nearest' })
      select(el.dataset.treeKey || '', el.dataset.treeName || '')
      setFocusArea('tree')
    }
    const clickCaret = (el: HTMLElement) => {
      const caret = el.querySelector<HTMLElement>('.caret:not(.leaf)')
      if (caret) caret.click()
    }
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); focusRow(idx + 1); return
      case 'ArrowUp': e.preventDefault(); focusRow(idx < 0 ? 0 : idx - 1); return
      case 'Home': e.preventDefault(); focusRow(0); return
      case 'End': e.preventDefault(); focusRow(rows.length - 1); return
      case 'PageDown': e.preventDefault(); focusRow(idx + 10); return
      case 'PageUp': e.preventDefault(); focusRow(idx - 10); return
      case 'ArrowRight': {
        if (idx < 0) return
        e.preventDefault()
        const el = rows[idx]
        if (el.getAttribute('aria-expanded') === 'false') clickCaret(el)
        else if (el.getAttribute('aria-expanded') === 'true') focusRow(idx + 1)
        return
      }
      case 'ArrowLeft': {
        if (idx < 0) return
        e.preventDefault()
        const el = rows[idx]
        if (el.getAttribute('aria-expanded') === 'true') { clickCaret(el); return }
        const depth = Number(el.dataset.treeDepth || 0)
        for (let i = idx - 1; i >= 0; i--) {
          if (Number(rows[i].dataset.treeDepth || 0) < depth) { focusRow(i); return }
        }
        return
      }
      case 'Enter': {
        if (idx < 0) return
        e.preventDefault()
        const el = rows[idx]
        select(el.dataset.treeKey || '', el.dataset.treeName || '')
        if (el.dataset.treeEnter === 'click') el.click()
        else el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
        return
      }
      case 'F2': {
        if (idx < 0) return
        const fn = renameActionsRef.current[rows[idx].dataset.treeKey || '']
        if (fn) { e.preventDefault(); fn() }
        return
      }
      default: break
    }
    // type-ahead：敲字母跳到同首字母的下一行（连敲同字母逐个轮换）
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== ' ') {
      const now = Date.now()
      const ta = typeAheadRef.current
      ta.buf = now - ta.at > 800 ? e.key : ta.buf + e.key
      ta.at = now
      const q = ta.buf.length > 1 && [...ta.buf].every(ch => ch === ta.buf[0]) ? ta.buf[0] : ta.buf
      const next = typeAheadIndex(rows.map(r => r.dataset.treeName || ''), idx, q)
      if (next >= 0) { e.preventDefault(); focusRow(next) }
    }
  }

  return (
    <aside className="sidebar" onMouseDownCapture={() => setFocusArea('tree')}>
      {/* 折叠栏：搜索框与右侧 一键折叠 / 收起侧边栏 同行 */}
      <div className="sb-top">
        <div className="sidebar-search">
          <span className="ss-icon"><Icon name="search" size={13} /></span>
          <input id="tree-search-input" className="input" placeholder={t('搜索连接、库与对象…')} value={searchInput} onChange={e => setSearchInput(e.target.value)} />
          {searchInput && <button className="ss-btn clear" title={t('清除筛选')} aria-label={t('清除筛选')} onClick={() => setSearchInput('')}><Icon name="close" size={12} /></button>}
        </div>
        <button className="sb-ibtn" title={t('折叠全部')} aria-label={t('折叠全部')} onClick={() => collapseAllNodes()}><Icon name="collapseAll" size={13} /></button>
        <button className="sb-ibtn" title={t('收起侧边栏')} aria-label={t('收起侧边栏')} onClick={() => setSidebar(false)}><Icon name="chevronsLeft" size={14} /></button>
      </div>
      <div className="tree" role="tree" aria-label={t('对象树')} tabIndex={0} onKeyDown={onTreeKeyDown}>
        {searching && connections.length > 0 && !connections.some(connHasHit) &&
          <div className="tree-empty">{t('没有匹配的连接或对象')}</div>}
        {[...groups.entries()].map(([group, conns]) => {
          const visible = conns.filter(connHasHit)
          if (!visible.length) return null
          return (
            <div key={group}>
              {groups.size > 1 && !searching && <div className="tree-row" style={{ paddingLeft: 8, color: 'var(--fg-3)', fontSize: 12, cursor: 'default' }}><Icon name="folder" size={13} /> {group}</div>}
              {visible.map(c => {
                const isConnected = connectedIds.includes(c.id)
                const rootKey = `conn::${c.id}`
                const rootList = tree[metaKey(c.id, '')]
                const dbs: DbObject[] = rootList || []
                // 筛选时命中路径一律展开，未命中分支不渲染
                const connOpen = searching || expanded.has(rootKey)
                const dbRows = searching
                  ? dbs.filter(d => hit(d.name) || dbLeafHit(c.id, d.name))
                  : dbs
                const catDefs = catsForType(c.type)
                return (
                  <div className="tree-node" key={c.id}>
                    <div {...rowProps(rootKey, c.name, 0, { expanded: isConnected ? connOpen : undefined, rename: () => setConnectionDialog({ open: true, cfg: c }), first: c.id === connections[0]?.id })}
                      className={`tree-row conn-row ${isConnected ? 'connected' : 'disconnected'} ${c.color ? 'has-color' : ''} ${selKey === rootKey ? 'sel' : ''} ${flashKey === rootKey ? 'flash' : ''}`}
                      style={{ paddingLeft: IND.conn, '--conn-color': c.color || 'var(--fg)' } as React.CSSProperties}
                      title={`${c.name}\n${dbLabel[c.type] || c.type} · ${c.user}@${c.host}:${c.port} · ${isConnected ? t('已连接') : t('未连接')}\n${isConnected ? t('单击选中 · 双击展开/收起 · 右键更多操作') : t('单击选中 · 双击连接 · 右键更多操作')}`}
                      onContextMenu={e => openCtx(e, { type: 'connection', connId: c.id })}
                      onDoubleClick={() => { select(rootKey, c.name); void dblClickConn(c.id) }}
                      onClick={() => {
                        // 单击连接行只选中，展开/收起只由小三角控制
                        select(rootKey, c.name)
                      }}>
                      <span className={`caret ${busy[rootKey] ? 'busy' : !isConnected ? 'leaf' : (connOpen ? 'open' : '')}`}
                        onClick={e => {
                          e.stopPropagation()
                          if (!isConnected) return
                          select(rootKey, c.name)
                          toggleExpanded(rootKey)
                        }} />
                      <DbTypeIcon type={c.type} size={18} connected={isConnected} />
                      <span className="label">{hl(c.name)}</span>
                      {/* D-05：首连较慢时给出阶段提示，避免「点了连接没反应」 */}
                      {busy[rootKey] && <span className="conn-stage"><span className="spin-sm" /> {t('正在连接…')}</span>}
                    </div>
                    {connOpen && <div className="tree-children">
                      {isConnected && dbRows.length === 0 && !searching && (dbErr[c.id]
                        ? <div className="tree-row tree-err" style={{ paddingLeft: IND.db, fontSize: 12 }} title={dbErr[c.id]}
                            onClick={() => void retryDbs(c.id)}>
                            {t('（读取数据库失败：{msg}）点击重试', { msg: dbErr[c.id].slice(0, 60) })}
                          </div>
                        : <div className="tree-row" style={{ paddingLeft: IND.db, color: 'var(--fg-3)', fontSize: 12 }}>
                            {treeLoading || rootList === undefined ? t('（正在读取数据库…）') : t('（没有可访问的数据库）')}
                          </div>)}
                      {isConnected && dbRows.map(db => {
                        const dbKey = `db::${c.id}::${db.name}`
                        const dbOpened = openedDbs.includes(`${c.id}::${db.name}`)
                        const objs: DbObject[] = tree[metaKey(c.id, db.name)] || []
                        // 库名自身命中时显示其全部对象；否则只显示命中的叶子
                        const dbSelfHit = hit(db.name)
                        const dbOpen = searching || expanded.has(dbKey)
                        return <div className="tree-node" key={dbKey}>
                          <div {...rowProps(dbKey, db.name, 1, { expanded: dbOpen, rename: () => setDbEdit({ connId: c.id, db: db.name }) })}
                            className={`tree-row db-row ${selKey === dbKey ? 'sel' : ''}`}
                            style={{ paddingLeft: IND.db }}
                            title={`${db.name}\n${dbOpened ? t('单击选中 · 双击展开/收起 · 右键更多操作') : t('单击选中 · 双击打开数据库 · 右键更多操作')}`}
                            onContextMenu={e => openCtx(e, { type: 'database', connId: c.id, db: db.name })}
                            onDoubleClick={() => { select(dbKey, db.name); void dblClickDb(c.id, db.name, dbKey) }}
                            onClick={() => {
                              // 单击数据库行只选中（刷新右侧对象信息），不展开也不收缩；
                              // 展开/收起只能点最左侧的小三角
                              select(dbKey, db.name)
                            }}>
                            <span className={`caret ${busy[`${c.id}::${db.name}`] ? 'busy' : !dbOpened ? '' : (dbOpen ? 'open' : '')}`}
                              onClick={e => {
                                e.stopPropagation()
                                select(dbKey, db.name)
                                // 首次展开：小三角也要能「打开库」（以前是非要双击库名才加载对象，
                                // 用户点三角毫无反应，看着像卡住/坏了）
                                if (!dbOpened) { void dblClickDb(c.id, db.name, dbKey); return }
                                toggleExpanded(dbKey)
                              }} />
                            <span className="db-icon"><DbCylIcon size={17} opened={dbOpened} /></span>
                            <span className={`label ${dbOpened ? 'opened' : ''}`}>{hl(db.name)}</span>
                          </div>
                          {dbOpen && <div className="tree-children">
                            {catDefs.map(cat => {
                              const catKey = `cat::${c.id}::${db.name}::${cat.kind}`
                              const loadKey = `${c.id}::${db.name}::${cat.kind}`
                              const isBackup = cat.kind === 'backup'
                              const isQuery = cat.kind === 'query'
                              const bkey = `${c.id}::${db.name}`
                              const bks = bkList[bkey]
                              const bkFiles = Array.isArray(bks) ? bks : []
                              const qs = qryList[bkey]
                              const qFiles = Array.isArray(qs) ? qs : []
                              const qGroups = qryGroups[bkey] || []
                              const catAll = (isBackup || isQuery) ? [] : objs.filter(o => kindsOfCat(cat.kind).includes(o.kind))
                              // 子项：备份=磁盘文件，查询=已保存的查询对象（含分组），其余=库里的对象（筛选时只留命中项）
                              type Kid = { key: string; label: string; title: string; icon: string; color: string; path?: string; file?: string; obj?: DbObject; qry?: SavedQuery; grp?: string; children?: Kid[] }
                              const qLeaf = (q: SavedQuery): Kid => ({
                                key: `qry::${c.id}::${db.name}::${q.id}`, label: q.name,
                                title: `${t('查询')}: ${q.name}`, icon: 'queryFile', color: 'var(--fg-2)', qry: q
                              })
                              /** 查询分类：先列组，再列未分组的查询 */
                              const qKids: Kid[] = (() => {
                                const vis = searching ? qFiles.filter(q => hit(q.name) || (q.group ? hit(q.group) : false)) : qFiles
                                const names = searching ? qGroups.filter(g => vis.some(q => q.group === g)) : qGroups
                                const out: Kid[] = names.map(g => ({
                                  key: `qg::${c.id}::${db.name}::${g}`, label: g, title: `${t('分组')}: ${g}`,
                                  icon: 'folder', color: 'var(--amber)', grp: g,
                                  children: vis.filter(q => q.group === g).map(qLeaf)
                                }))
                                for (const q of vis.filter(q => !q.group)) out.push(qLeaf(q))
                                return out
                              })()
                              /**
                               * 分类上限（性能组 1）：先截断源数组再建行对象/渲染，
                               * 万级表的分类首帧只渲染上限行数，超出走「显示更多」逐段放开。
                               * 正在重命名或当前选中的行若在上限外，窗口撑到包含它，
                               * 避免编辑中的行被上限吞掉、选中高亮消失。
                               */
                              const extra = catExtra[catKey] || 0
                              const mustKeys = [selKey, bkRename?.key, qRename?.key, grpRename?.key]
                              const capSlice = <T,>(src: T[], keyOf: (x: T) => string): { shown: T[]; remaining: number } => {
                                const mustIdx = src.findIndex(x => mustKeys.includes(keyOf(x)))
                                const n = treeShownCount(src.length, searching, extra, mustIdx)
                                return { shown: src.slice(0, n), remaining: src.length - n }
                              }
                              let kids: Kid[]
                              let kidsRemaining = 0
                              if (isBackup) {
                                const src = searching ? bkFiles.filter(f => hit(bkBase(f.name))) : bkFiles
                                const capped = capSlice(src, f => `bak::${c.id}::${db.name}::${f.name}`)
                                kidsRemaining = capped.remaining
                                kids = capped.shown.map(f => ({ key: `bak::${c.id}::${db.name}::${f.name}`, label: bkBase(f.name), title: f.path, icon: 'backup', color: cat.color, path: f.path, file: f.name }))
                              } else if (isQuery) {
                                const capped = capSlice(qKids, x => x.key)
                                kidsRemaining = capped.remaining
                                kids = capped.shown
                              } else {
                                const src = (searching && !dbSelfHit) ? catAll.filter(o => hit(o.name)) : catAll
                                const capped = capSlice(src, o => `obj::${c.id}::${db.name}::${o.kind}::${o.name}`)
                                kidsRemaining = capped.remaining
                                kids = capped.shown.map(o => ({ key: `obj::${c.id}::${db.name}::${o.kind}::${o.name}`, label: o.name, title: `${o.kind}: ${o.name}`, icon: cat.icon, color: cat.color, obj: o }))
                              }
                              const moreRow = (pad: number, remaining: number) => remaining > 0 && (
                                <div className="tree-row tree-more" style={{ paddingLeft: pad, color: 'var(--accent-ink)', fontSize: 12, cursor: 'pointer' }}
                                  onClick={() => setCatExtra(prev => ({ ...prev, [catKey]: (prev[catKey] || 0) + TREE_CAT_STEP }))}>
                                  {t('显示更多（还有 {n} 项）', { n: remaining.toLocaleString() })}
                                </div>
                              )
                              // 分类小三角一直显示，点开才加载；确实没有内容时小三角才消失
                              const known = searching || (isBackup ? Array.isArray(bks) : isQuery ? Array.isArray(qs) : !!catLoaded[loadKey])
                              const catOpen = searching ? kids.length > 0 : expanded.has(catKey)
                              const showCaret = searching ? kids.length > 0 : (!known || kids.length > 0)
                              /** 分类行左键：只选中（高亮）；表 / 集合 / 键才切到对象窗格 */
                              const enterCat = () => {
                                if (!NO_PANE_CATS.has(cat.kind)) openCategory(c.id, db.name, cat.kind, catName(cat.kind))
                              }
                              /**
                               * 单个叶子行（对象 / 查询 / 备份文件）：右键、单击选中、双击打开、就地重命名。
                               * pad 是该行的左缩进 —— 组内的查询比组本身多缩进一级。
                               */
                              const renderLeaf = (x: Kid, pad: number) => (
                                <div {...rowProps(x.key, x.label, pad > IND.leaf ? 4 : 3, { rename: x.obj ? () => void renameObject(c.id, db.name, x.obj!) : x.qry ? () => { select(x.key, x.label); setQRename({ key: x.key, id: x.qry!.id, value: x.qry!.name }) } : x.path ? () => { select(x.key, x.label); setBkRename({ key: x.key, connId: c.id, db: db.name, name: x.file || x.label, value: bkBase(x.file || x.label) }) } : undefined })}
                                  className={`tree-row obj-row ${selKey === x.key ? 'sel' : ''}`} key={x.key} title={`${x.title}\n${(x.qry || x.path || (x.obj && ['table', 'view', 'collection', 'key'].includes(x.obj.kind))) ? t('单击选中 · 双击打开 · 右键更多操作') : t('单击选中 · 右键更多操作')}`}
                                  style={{ paddingLeft: pad }}
                                  onContextMenu={x.obj
                                    ? e => openCtx(e, { type: 'object', connId: c.id, db: db.name, obj: x.obj! })
                                    : x.qry
                                      ? e => { select(x.key, x.label); openCtx(e, { type: 'query', connId: c.id, db: db.name, q: x.qry! }) }
                                      : e => {
                                        if (!x.path) return
                                        select(x.key, x.label)
                                        openCtx(e, { type: 'backup', connId: c.id, db: db.name, name: x.file || x.label, path: x.path })
                                      }}
                                  onClick={() => {
                                    // 单击仅选中（高亮 + 信息窗格跟随），不打开标签页；
                                    // 备份文件与「查询」一样，单击不弹出备份窗格，双击分类行才打开
                                    select(x.key, x.label)
                                    if (x.obj) void selectObject(c.id, db.name, x.obj)
                                  }}
                                  onDoubleClick={() => {
                                    if (x.qry) { void openSavedQuery(x.qry); return }
                                    if (x.obj) {
                                      if (x.obj.kind === 'table' || x.obj.kind === 'view' || x.obj.kind === 'collection' || x.obj.kind === 'key') {
                                        void openTable({ key: x.key, kind: x.obj.kind, label: x.obj.name, connId: c.id, db: db.name, obj: x.obj })
                                      }
                                    } else if (x.path) onRestoreFile?.(c.id, db.name, x.path)
                                  }}>
                                  <span className="icon"><Icon name={x.icon} size={15} color={x.color} /></span>
                                  {bkRename?.key === x.key
                                    ? <input className="bk-rename tree" autoFocus value={bkRename.value}
                                      onChange={e => setBkRename({ ...bkRename, value: e.target.value })}
                                      onClick={e => e.stopPropagation()}
                                      onDoubleClick={e => e.stopPropagation()}
                                      onBlur={() => void commitBkRename()}
                                      onKeyDown={e => {
                                        if (e.key === 'Enter') { e.preventDefault(); void commitBkRename() }
                                        if (e.key === 'Escape') { e.preventDefault(); cancelBkRename() }
                                      }} />
                                    : qRename?.key === x.key
                                      ? <input className="bk-rename tree" autoFocus value={qRename.value}
                                        onChange={e => setQRename({ ...qRename, value: e.target.value })}
                                        onClick={e => e.stopPropagation()}
                                        onDoubleClick={e => e.stopPropagation()}
                                        onBlur={() => void commitQRename()}
                                        onKeyDown={e => {
                                          if (e.key === 'Enter') { e.preventDefault(); void commitQRename() }
                                          if (e.key === 'Escape') { e.preventDefault(); setQRename(null) }
                                        }} />
                                      : <span className={`label ${x.obj && openTables.has(`${c.id}::${db.name}::${x.obj.name}`) ? 'opened' : ''}`}>{hl(x.label)}</span>}
                                </div>
                              )

                              /**
                               * 查询组：点一下选中并展开，小三角 / 双击收起展开，
                               * 右键是「新建组 / 删除组 / 重命名 / 刷新」。
                               */
                              const renderGroup = (x: Kid) => {
                                const gOpen = searching ? true : expanded.has(x.key)
                                const gEdit = grpRename?.key === x.key
                                const toggle = () => { if (!searching) toggleExpanded(x.key) }
                                return <div className="tree-node" key={x.key}>
                                  <div {...rowProps(x.key, x.label, 3, { expanded: gOpen, rename: () => { select(x.key, x.label); setGrpRename({ key: x.key, connId: c.id, db: db.name, from: x.grp!, value: x.grp! }) } })}
                                    className={`tree-row obj-row grp-row ${selKey === x.key ? 'sel' : ''}`} title={`${x.title}\n${t('单击选中并展开 · 双击展开/收起 · 右键更多操作')}`}
                                    style={{ paddingLeft: IND.leaf - 20 }}
                                    onContextMenu={e => { select(x.key, x.label); openCtx(e, { type: 'qgroup', connId: c.id, db: db.name, group: x.grp! }) }}
                                    onClick={() => { select(x.key, x.label); if (!gOpen) toggle() }}
                                    onDoubleClick={toggle}>
                                    <span className={`caret ${gOpen ? 'open' : ''}`} onClick={e => { e.stopPropagation(); toggle() }} />
                                    <span className="icon"><Icon name="folder" size={15} color={x.color} /></span>
                                    {gEdit
                                      ? <input className="bk-rename tree" autoFocus value={grpRename.value}
                                        onFocus={e => e.currentTarget.select()}
                                        onChange={e => setGrpRename({ ...grpRename, value: e.target.value })}
                                        onClick={e => e.stopPropagation()}
                                        onDoubleClick={e => e.stopPropagation()}
                                        onBlur={() => void commitGrpRename()}
                                        onKeyDown={e => {
                                          if (e.key === 'Enter') { e.preventDefault(); void commitGrpRename() }
                                          if (e.key === 'Escape') { e.preventDefault(); setGrpRename(null) }
                                        }} />
                                      : <span className="label">{hl(x.label)}</span>}
                                  </div>
                                  {gOpen && !!x.children?.length && <div className="tree-children">
                                    {(() => {
                                      const capped = capSlice(x.children!, q => q.key)
                                      return <>{capped.shown.map(q => renderLeaf(q, IND.leaf + 18))}{moreRow(IND.leaf + 18, capped.remaining)}</>
                                    })()}
                                  </div>}
                                </div>
                              }

                              return <div className="tree-node" key={catKey}>
                                <div {...rowProps(catKey, catName(cat.kind), 2, { expanded: catOpen, enter: 'click' })}
                                  className={`tree-row cat-row ${selKey === catKey ? 'sel' : ''}`}
                                  style={{ paddingLeft: IND.cat }}
                                  title={`${catName(cat.kind)}\n${t('单击选中 · 双击展开/收起 · 右键更多操作')}`}
                                  onContextMenu={e => openCtx(e, { type: 'category', connId: c.id, db: db.name, category: cat.kind })}
                                  onDoubleClick={() => {
                                    // 视图 / 函数 / 事件 / 查询 / 备份：双击只展开收起，不开右侧窗格
                                    if (NO_PANE_CATS.has(cat.kind)) { void toggleCat(c.id, db.name, cat.kind, catKey); return }
                                    // 其余分类：双击 = 展开 / 收起（与文件夹、库节点一致）；没有子项时才退化为打开查询窗格
                                    if (searching || !showCaret) openQuery(c.id, db.name)
                                    else void toggleCat(c.id, db.name, cat.kind, catKey)
                                  }}
                                  onClick={() => {
                                    // 分类行单击 = 选中 + 主区域切到该分类的对象窗格；展开只由小三角控制
                                    select(catKey, catName(cat.kind))
                                    enterCat()
                                  }}>
                                  <span className={`caret ${busy[loadKey] ? 'busy' : showCaret ? (catOpen ? 'open' : '') : 'leaf'}`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      if (!showCaret) return
                                      // 点分类小三角同样会把该分类选中，主区「对象」窗格跟着切过去
                                      select(catKey, catName(cat.kind))
                                      enterCat()
                                      void toggleCat(c.id, db.name, cat.kind, catKey)
                                    }} />
                                  <span className="icon"><Icon name={cat.icon} size={15} color={cat.color} /></span>
                                  <span className="label">{catName(cat.kind)}</span>
                                </div>
                                {catOpen && busy[loadKey] && kids.length === 0 && <div className="tree-skel" style={{ paddingLeft: IND.leaf }} role="status" aria-label={t('加载中…')}>
                                  <i style={{ width: '62%' }} /><i style={{ width: '48%' }} /><i style={{ width: '55%' }} />
                                </div>}
                                {!catOpen && busy[loadKey] && <div className="tree-loading" style={{ paddingLeft: IND.leaf }}>
                                  <span className="spin-sm" /> {t('加载中…')}
                                </div>}
                                {catOpen && kids.length > 0 && <div className="tree-children">
                                  {kids.map(x => x.children ? renderGroup(x) : renderLeaf(x, IND.leaf))}
                                  {moreRow(IND.leaf, kidsRemaining)}
                                </div>}
                              </div>
                            })}
                          </div>}
                        </div>
                      })}
                    </div>}
                  </div>
                )
              })}
            </div>
          )
        })}
        {connections.length === 0 && <EmptyState compact icon="database" title={t('还没有连接')}
          hint={t('新建一个连接后，就能浏览数据库与表')}
          actionLabel={t('新建连接')} onAction={() => setConnectionDialog({ open: true })} />}
      </div>
      {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={buildMenu(ctx.target)} onClose={() => setCtx(null)} />}
      {connectionDialog?.open && <ConnectionDialog edit={connectionDialog.cfg} onClose={() => setConnectionDialog(null)} onSaved={(saved, isNew) => {
        setConnectionDialog(null)
        // UX-34：保存后定位到该连接（选中+滚动+闪烁）；新建的直接自动连接展开，
        // 不用回左侧自己找、自己双击。连接失败时 connect 内部已 toast 原因。
        void (async () => {
          await refresh()
          select(`conn::${saved.id}`, saved.name)
          setFlashKey(`conn::${saved.id}`)
          window.setTimeout(() => setFlashKey(''), 1300)
          window.requestAnimationFrame(() => {
            const el = document.querySelector<HTMLElement>(`[data-tree-key="conn::${saved.id}"]`)
            el?.scrollIntoView({ block: 'center' })
            el?.focus()
          })
          if (isNew && !useStore.getState().connectedIds.includes(saved.id)) await connect(saved.id)
        })()
      }} />}
      {designer && <React.Suspense fallback={null}><TableDesigner connId={designer.connId} database={designer.db} table={designer.table}
        onClose={() => setDesigner(null)}
        onSaved={() => { void refresh(); void refreshDb(designer.connId, designer.db) }} /></React.Suspense>}
      {textDlg && <TextViewDialog title={textDlg.title} text={textDlg.text}
        onClose={() => setTextDlg(null)}
        openLabel={textDlg.openFile ? t('在查询编辑器中打开') : undefined}
        onOpen={textDlg.openFile ? () => void openDumpInEditor(textDlg.openFile!, textDlg.openConn!, textDlg.openDb!) : undefined} />}
      {inputDlg && <InputDialog title={inputDlg.title} message={inputDlg.message} defaultValue={inputDlg.value} placeholder={inputDlg.placeholder}
        onClose={() => { inputDlg.resolve(null); setInputDlg(null) }}
        onConfirm={v => { inputDlg.resolve(v); setInputDlg(null) }} />}
      {dumpInfo && dumpOpen && <DumpProgressDialog info={dumpInfo} progress={dumpProgress} stopping={dumpStopping} onStop={stopDump} onBackground={backgroundDump} onClose={closeDump} />}
      {dbEdit && <DatabaseEditDialog connId={dbEdit.connId} db={dbEdit.db}
        onClose={() => setDbEdit(null)}
        onSaved={message => { toast(m(message), 'ok'); setDbEdit(null); void refreshDb(dbEdit.connId, dbEdit.db, true) }} />}
      {newDbDlg && <NewDatabaseDialog connId={newDbDlg}
        onClose={() => setNewDbDlg(null)}
        onCreated={message => { toast(m(message), 'ok'); setNewDbDlg(null); void refresh() }} />}
    </aside>
  )
}

/** IPC 错误里常带 "Error invoking remote method 'xxx': " 前缀，去掉后才是数据库原话 */
function errMsg(e: any): string {
  return String(e?.message || e || '')
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
}
