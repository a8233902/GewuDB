import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useStore, tableKey } from '../store/useStore'
import { useI18n, tPlain } from '../i18n'
import { DataGrid } from './DataGrid'
import { BusyOverlay } from './BusyOverlay'
import { DocTreeView } from './DocTreeView'
import { TablePropertiesPanel } from './TablePropertiesPanel'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import type { DataPageResult, TablePref, FilterCondition, FilterGroup, FilterOp, SortKey } from '@shared/types'
import { adoptResult } from '../resultWire'
import {
  buildFilterTree, treeToSql, filterDepths, nextSibling, isLastOfLevel, rowKind,
  matchClose, matchOpen, groupRange, splitFilterList, formatFilterList, filterValuePreviewLiteral
} from '@shared/filters'
import { confirmOk } from './ConfirmDialog'
import { copyToClipboard } from '../utils/clipboard'
import { ExportFormatButton, exportExt, lastExportFormat, rememberExportFormat, type AnyExportFormat } from './ExportFormatMenu'
import { EmptyState } from './EmptyState'
import { tablePagingView, provenExactTotal } from '@shared/tablePaging'
import { setFocusArea } from '../utils/uiFocus'

/** 单元格内容显示格式 */
type CellFmt = 'text' | 'hex' | 'image' | 'web'

/** 筛选运算符顺序 */
/** 筛选面板默认高度 / 最小高度：打开筛选即给足空间（约 200px），不再随内容缩成窄条；
    拖拽也不能低于最小高度，旧偏好里存过更小高度的在恢复时兜底 */
const FILTER_H_DEFAULT = 200
const FILTER_H_MIN = 160
/** 运算符下拉：含「列表内 / 列表外」（即 IN / NOT IN），值是逗号分隔的一串，每个值可带单引号 */
const FILTER_OPS: FilterOp[] = ['=', '<>', '>', '>=', '<', '<=', 'in', 'notIn', 'contains', 'notContains', 'startsWith', 'endsWith', 'isNull', 'isNotNull']

/** 该运算符是否需要输入值 */
const opNeedsValue = (op: FilterOp) => op !== 'isNull' && op !== 'isNotNull'

/** 列表内 / 列表外：多值运算符（值按逗号 / 换行分隔，每个值可带单引号） */
const isListOp = (op: FilterOp) => op === 'in' || op === 'notIn'

/**
 * 从粘贴文本解析多值：
 *  - 网格里 Ctrl 多选复制出来的是 TSV（单元格用制表符、行用换行），逐格拆成值，单元格里的逗号不拆；
 *  - 多行纯文本按行拆（同样保留单元格里的逗号，如 north,east），每行可带引号；
 *  - 单行文本按列表格式解析（逗号 / 换行分隔，支持 'a', 'b' 与引号内的逗号、'' 转义）。
 */
function parsePastedList(text: string): string[] {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n')
  const strip = (s: string) => {
    const t = s.trim()
    if (!t) return ''
    const first = t[0]
    const last = t[t.length - 1]
    if (t.length >= 2 && ((first === "'" && last === "'") || (first === '"' && last === '"'))) {
      return t.slice(1, -1).replaceAll(first + first, first)
    }
    return t
  }
  if (raw.includes('\t')) return raw.split(/[\t\n]+/).map(strip).filter(Boolean)
  if (raw.includes('\n')) {
    const out: string[] = []
    for (const line of raw.split('\n')) {
      const t = line.trim()
      if (!t) continue
      // 一行里可能是多个带引号的值（'a', 'b'），也可能是单个含逗号的单元格值（north,east）
      if (t.startsWith("'") || t.startsWith('"')) out.push(...splitFilterList(t))
      else out.push(strip(t))
    }
    return out
  }
  return splitFilterList(raw)
}

/**
 * 建议值面板的文本展示：
 *  - 列表内 / 列表外：每个值前后加单引号（'a', 'b'，取值面板回填格式一致）；
 *  - =：单个值保持原文（含逗号 / 首尾空白时加引号保护），多个值按列表格式（确定后切到列表内）；
 *  - 其它运算符：沿用逗号拼接。
 */
function formatSugText(op: FilterOp | undefined, vals: string[]): string {
  if (!vals.length) return ''
  if (isListOp(op as FilterOp)) return formatFilterList(vals)
  if (op === '=') {
    if (vals.length > 1) return formatFilterList(vals)
    const v = vals[0]
    const wrapped = v.length >= 2 && ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"')))
    return /[,\r\n]/.test(v) || v.trim() !== v || wrapped ? `'${v.replaceAll("'", "''")}'` : v
  }
  return vals.join(', ')
}

/* 字段 / 运算符列用固定宽度，各行纵向对齐，长字段名靠省略号截断 */

/** 生成筛选组 id（本地唯一即可，用于标签 key 与偏好里的当前组） */
const newFilterGroupId = () => `fg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

/** 新建一个筛选组（默认空准则） */
const makeFilterGroup = (name: string, conditions: FilterCondition[] = []): FilterGroup => ({
  id: newFilterGroupId(), name, conditions
})

/** 判断当前组的准则是否与已生效筛选一致（决定「已编辑准则」提示） */
const sameFilterRows = (a: FilterCondition[], b: FilterCondition[]) =>
  JSON.stringify(a) === JSON.stringify(b)

/**
 * 表数据查看器：网格视图 / 表单视图（MongoDB 额外支持树视图）。
 * 布局与交互对齐实测：
 *  工具栏 [文本 ▾][筛选][排序][导入][导出][数据生成]
 *  筛选面板（点击「筛选」展开）：准则行（勾选框 / 字段 / 运算符 / 值 / and-or）
 *    + 括号行（`(` / `)` 自成一行，中间的行缩进一级 → 支持 a AND (b OR c)）
 *    + 行尾 ＋ 与 ( )+（每层最后一行常显，其余行悬停显示）+ 上移下移 + 应用
 *    + 底边可上下拖拽调整面板高度
 *  底部  [＋ − ✓ ✕ ⟳] [|◀ ◀ ▶ ▶|] [▦ ▤]
 */
export function TableDataView({ tabId, connId, database, table }: { tabId: string; connId: string; database: string; table: string }) {
  const [data, setData] = useState<DataPageResult | null>(null)
  const [page, setPage] = useState(1)
  /** 多字段排序：数组顺序即优先级（排序面板同样按添加顺序生效） */
  const [sorts, setSorts] = useState<SortKey[]>([])
  /** 多组筛选条件：每组保存名称与自己的准则行（草稿），顶部标签切换 */
  const [groups, setGroups] = useState<FilterGroup[]>(() => [makeFilterGroup(tPlain('筛选组 {n}', { n: 1 }))])
  /** 当前选中的筛选组 id（空串或找不到时回退到第一组） */
  const [activeGroupId, setActiveGroupId] = useState('')
  const activeGroup = groups.find(g => g.id === activeGroupId) || groups[0]
  /** 面板里正在编辑的准则（当前筛选组的草稿，随组切换） */
  const conds = activeGroup ? activeGroup.conditions : []
  /** 当前组 id 的同步引用：稳定回调（全局事件监听里调 setConds）也能改到正确的组 */
  const activeGroupIdRef = useRef('')
  if (activeGroup) activeGroupIdRef.current = activeGroup.id
  /** 写当前筛选组的准则：保留原 setConds(数组 | updater) 的调用方式 */
  const condUidRef = useRef(1)
  const setConds = useCallback((updater: FilterCondition[] | ((prev: FilterCondition[]) => FilterCondition[])) => {
    const id = activeGroupIdRef.current
    setGroups(gs => gs.map(g => {
      if (g.id !== id) return g
      const next = typeof updater === 'function' ? (updater as (prev: FilterCondition[]) => FilterCondition[])(g.conditions) : updater
      // M5：每行补稳定 _uid（已有保留），删除中间行不串输入状态
      return { ...g, conditions: next.map(c => c._uid ? c : { ...c, _uid: condUidRef.current++ }) }
    }))
  }, [])
  /** 已点「应用」生效的准则（决定实际查询与列头漏斗） */
  const [applied, setApplied] = useState<FilterCondition[]>([])
  const [filterDirty, setFilterDirty] = useState(false)
  const [activeCond, setActiveCond] = useState(0)
  /** 新增准则后要聚焦的行（自动选中「下一个字段」后把光标交给值输入框） */
  const [focusIdx, setFocusIdx] = useState<number | null>(null)
  /** 筛选面板高度（拖拽调整；null = 使用默认高度，保证各表打开时高度一致、不会缩成一条） */
  const [filterH, setFilterH] = useState<number | null>(null)
  const [mongoMode, setMongoMode] = useState(false)
  const [mongoFilter, setMongoFilter] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [view, setView] = useState<'grid' | 'form' | 'tree'>('grid')
  const [formRow, setFormRow] = useState(0)
  /** 单元格查看器：显示当前单元格（文本/十六进制/图像/网页） */
  const [cellPanel, setCellPanel] = useState(false)
  const [cellFmt, setCellFmt] = useState<CellFmt>('text')
  const [active, setActive] = useState<{ row: number; col: string } | null>(null)
  const [fmtMenu, setFmtMenu] = useState<{ x: number; y: number } | null>(null)
  /** 排序面板（多字段）：位置锚在工具栏「排序」按钮下方 */
  const [sortOpen, setSortOpen] = useState(false)
  const [sortPos, setSortPos] = useState({ x: 0, y: 0 })
  const sortBtnRef = useRef<HTMLButtonElement>(null)
  const sortPopRef = useRef<HTMLDivElement>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  /** 表属性右侧面板：点工具条「表属性」开关，点面板关闭收起（宽度单独记忆） */
  const [propsOpen, setPropsOpen] = useState(false)
  /** 关闭动画期间面板仍挂载（宽度收拢），动画结束再卸载，避免网格瞬间跳变 */
  const [propsClosing, setPropsClosing] = useState(false)
  const propsCloseTimer = useRef<number | null>(null)
  const setPropsPanel = (open: boolean) => {
    if (propsCloseTimer.current) { window.clearTimeout(propsCloseTimer.current); propsCloseTimer.current = null }
    if (open) { setPropsClosing(false); setPropsOpen(true) }
    else if (propsOpen) {
      setPropsClosing(true)
      propsCloseTimer.current = window.setTimeout(() => { setPropsOpen(false); setPropsClosing(false) }, 190)
    }
  }
  const [formDraft, setFormDraft] = useState<Record<string, string>>({})
  /** 网格暂存数（DataGrid 上报）：筛选/排序等绕过网格的操作前据此确认丢弃 */
  const [gridPending, setGridPending] = useState(0)
  /** 丢弃确认被取消时强制重渲染：排序下拉等受控控件的 DOM 值要回落到 state */
  const [, setGuardTick] = useState(0)
  // selector 化（性能组 11）：此前裸 useStore() 订阅整个 store，任意标签的
  // 状态栏/toast/树刷新都会重渲染每个挂载的表标签。只订阅真正用到的三份：
  // pageSize、当前表的 tableMeta（按 key 取，别表元数据写入不触发）、toast 动作。
  const pageSize = useStore(s => s.settings.pageSize)
  const tm = useStore(s => s.tableMeta[tableKey(connId, database, table)])
  const toast = useStore(s => s.toast)
  const { t, m, friendly } = useI18n()
  const conn = useStore(s => s.connections.find(c => c.id === connId))
  const prefKey = `${connId}::${database}::${table}`
  const rootRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ y: number; h: number } | null>(null)
  /** 已从偏好加载完的 prefKey：避免切表瞬间把上一张表的筛选组写到新表偏好里 */
  const loadedPrefKeyRef = useRef<string | null>(null)
  /** 请求序号：丢弃快速翻页/连改筛选时后到的旧响应 */
  const loadSeq = useRef(0)
  /** U-18：估算探页已证实的空页边界（该页不存在）；切表/改筛选排序/刷新/增删后作废 */
  const [provenEmptyPage, setProvenEmptyPage] = useState<number | null>(null)
  useEffect(() => { setProvenEmptyPage(null) }, [connId, database, table, pageSize, sorts, applied, mongoFilter, mongoMode])

  /**
   * 取当前页数据。seamless=true 是提交新增后的无缝刷新：旧数据与网格保持
   * 挂载、不亮 spinner/浮层，新数据就绪整份替换，整个数据框不闪一下；
   * 失败也保留旧数据，只走状态栏提示，不顶出错误条把网格挤下去。
   */
  const load = async (override?: FilterCondition[], seamless = false) => {
    const seq = ++loadSeq.current
    const useConds = override ?? applied
    // 无缝刷新发生在增删提交后：旧的空页边界可能已失效，先作废再取数
    if (seamless) setProvenEmptyPage(null)
    if (!seamless) { setLoading(true); setError(null) }
    try {
      const r = adoptResult<DataPageResult>(await window.api.data.page(connId, {
        database, table, page, pageSize, filters: {},
        conditions: useConds.filter(c => c.enabled !== false),
        sorts: sorts.length ? sorts : undefined, mongoFilter: mongoMode && mongoFilter.trim() ? mongoFilter : undefined
      }))
      if (seq !== loadSeq.current) return
      // U-18：估算总数探出的空页不存在（估算偏大），不把空页当结果展示
      // （更不误导成空表），记住空页边界并退回上一页重新取数
      // D-07：后端已显式标注 empty（页号>1 且没取到行），优先用它；其余路径仍走 tablePagingView 兜底
      const totalNum = Number(r.total || 0)
      const correction = r.empty && page > 1
        ? (r.totalEstimated ? page - 1 : Math.max(1, Math.min(page - 1, Math.ceil(totalNum / Math.max(1, pageSize)))))
        : tablePagingView({
            total: totalNum, totalEstimated: r.totalEstimated,
            page, pageSize, rowCount: r.rows.length
          }).correctionPage
      if (correction != null) {
        setProvenEmptyPage(prev => prev == null ? page : Math.min(prev, page))
        setPage(correction)
        setFormRow(0)
        return
      }
      // 本页不满页已证实真实总数，不再拿估算值标「约」
      const provenTotal = provenExactTotal({
        total: Number(r.total || 0), totalEstimated: r.totalEstimated,
        page, pageSize, rowCount: r.rows.length
      })
      if (provenTotal != null) { r.total = provenTotal; r.totalEstimated = false }
      setData(r)
      // 状态栏按标签隔离（组D 10）：后台表标签取数只写自己那份，不污染当前标签
      // 状态栏回显执行的 SQL（底部同样显示带库名、WHERE 与 LIMIT 的语句）
      const qi = conn?.type === 'mysql' || conn?.type === 'mariadb' ? '`' : '"'
      const q = (s: string) => qi + s.replaceAll(qi, qi + qi) + qi
      const offset = (page - 1) * pageSize
      const whereSql = condsToSql(useConds, q, conn?.type === 'mysql' || conn?.type === 'mariadb')
      // 排序也要出现在状态栏语句里，否则排完看不出 SQL 发生了什么
      const orderSql = sorts.length
        ? ' ORDER BY ' + sorts.map(s => `${q(s.field)} ${s.order === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
        : ''
      useStore.getState().setStatusInfo({ tabId,
        // Redis 没有 SQL：状态栏显示「查看键 名称（dbN）· TTL …」，避免出现假 SQL；
        // TTL 所有类型一致显示（-1 永不过期、-2 键已不存在不重复标注）
        sql: conn?.type === 'redis'
          ? tPlain('查看键 {name}（{db}）', { name: table, db: database || 'db0' })
            + (typeof r.ttl === 'number' && r.ttl >= 0 ? ' · ' + tPlain('TTL {n} 秒', { n: Math.floor(r.ttl) })
              : r.ttl === -1 ? ' · ' + tPlain('TTL 永不过期') : '')
          : 'SELECT * FROM ' + (database ? q(database) + '.' : '') + q(table) + whereSql + orderSql + ` LIMIT ${offset},${pageSize}`,
        durationMs: r.durationMs,
        rowCount: r.rowCount,
        recordPos: tPlain('第 {i} 条记录（共 {n} 条）', { i: (((page - 1) * pageSize) + 1).toLocaleString(), n: r.totalEstimated ? tPlain('约 {n}', { n: Number(r.total || 0).toLocaleString() }) : Number(r.total || 0).toLocaleString() })
      })
    } catch (e: any) {
      if (seq !== loadSeq.current) return
      const summary = friendly(e?.message || String(e)).summary
      if (seamless && data) toast(summary, 'err')
      else setError(summary)
    }
    finally { if (seq === loadSeq.current) setLoading(false) }
  }

  /**
   * 中央浮层「停止执行」：作废本次取数（迟到结果丢弃、不覆盖当前页），
   * 并尽力取消连接在途语句；界面立即恢复可操作，不等慢查询返回。
   */
  const cancelLoad = async () => {
    if (!loading) return
    loadSeq.current++
    setLoading(false)
    try { await window.api.query.cancel(connId, undefined, tabId) } catch { /* 已作废本次取数，迟到结果丢弃 */ }
  }

  /** 每次打开表都从空白开始：只有一个默认筛选组，没有已应用筛选、排序或 Mongo 条件 */
  const resetFresh = () => {
    setGroups([makeFilterGroup(tPlain('筛选组 {n}', { n: 1 }))])
    setActiveGroupId('')
    setApplied([])
    setFilterDirty(false)
    setActiveCond(0)
    setFocusIdx(null)
    setSorts([])
    setPage(1)
    setMongoMode(false)
    setMongoFilter('')
    setFld(null); setFldQ(''); setFldSearch(false)
    setSug(null)
  }

  // 打开表时只恢复面板高度；筛选条件、筛选组、排序一律从空白开始
  useEffect(() => {
    let cancelled = false
    loadedPrefKeyRef.current = null
    resetFresh()
    void (async () => {
      let pref: TablePref | null = null
      try { pref = await window.api.prefs.get(prefKey) } catch { /* 忽略 */ }
      if (cancelled) return
      // 旧偏好里可能存着很小的拖拽高度（最小曾允许 64px），恢复时兜底到最小高度；
      // 同时写回一次，清掉旧版本留在偏好里的筛选准则 / 筛选组字段
      const restoredH = pref && typeof pref.filterHeight === 'number'
        ? Math.max(FILTER_H_MIN, Math.round(pref.filterHeight))
        : null
      if (restoredH !== null) setFilterH(restoredH)
      void window.api.prefs.set(prefKey, { filterHeight: restoredH ?? undefined })
      loadedPrefKeyRef.current = prefKey
    })()
    return () => { cancelled = true }
  }, [connId, database, table])

  // 从侧栏或对象列表再次打开同一张表（标签已存在、只是重新激活）时，同样重置为全新筛选
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      if (d.connId !== connId || d.database !== database || d.table !== table) return
      resetFresh()
    }
    window.addEventListener('gewudb:table-opened', h as EventListener)
    return () => window.removeEventListener('gewudb:table-opened', h as EventListener)
  }, [connId, database, table])

  useEffect(() => { void load() }, [page, sorts, applied, mongoFilter, mongoMode])

  useEffect(() => {
    // 偏好还没加载完（或正在切表）时不写回
    if (loadedPrefKeyRef.current !== prefKey) return
    const id = setTimeout(() => {
      // 只记住面板高度；筛选条件 / 筛选组 / 排序都不写回，每次打开表都是全新空白
      const pref: TablePref = { filterHeight: filterH ?? undefined }
      void window.api.prefs.set(prefKey, pref)
    }, 400)
    return () => clearTimeout(id)
  }, [prefKey, filterH])

  // 网格右键「筛选：等于此值」
  useEffect(() => {
    const h = (e: any) => {
      // 只响应当前激活的表标签（A 表右键筛选不再连带所有表）
      const pane = rootRef.current?.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const { column, value } = e.detail || {}
      if (!column) return
      const next: FilterCondition[] = [{ field: column, op: '=', value: String(value ?? '') }]
      setConds(next); setApplied(next); setActiveCond(0); setFilterDirty(false); setFilterOpen(true)
      setPage(1)
      toast(t('已按 {c} = {v} 筛选', { c: column, v: value }), 'ok')
    }
    window.addEventListener('gewudb:filter-cell', h as any)
    return () => window.removeEventListener('gewudb:filter-cell', h as any)
  }, [])

  // 网格右键「移除全部排序及筛选」/「保存数据为…」（仅当前激活标签生效）
  useEffect(() => {
    const active = () => {
      const pane = rootRef.current?.closest('.tab-pane')
      return !pane || pane.classList.contains('active')
    }
    const clear = () => { if (!active()) return; setConds([]); setApplied([]); setFilterDirty(false); setSorts([]); setPage(1) }
    const saveAs = (ev: any) => { if (active()) void exportTable(ev?.detail?.format) }
    window.addEventListener('gewudb:filter-clear', clear)
    window.addEventListener('gewudb:export-table', saveAs)
    return () => {
      window.removeEventListener('gewudb:filter-clear', clear)
      window.removeEventListener('gewudb:export-table', saveAs)
    }
  }, [])

  // 同步「查看」菜单的勾选状态（视图 + 单元格格式）
  useEffect(() => { window.dispatchEvent(new CustomEvent('gewudb:result-view', { detail: { view, cellFmt } })) }, [view, cellFmt])

  // 查看菜单 / 网格菜单派发的命令
  useEffect(() => {
    const h = (ev: any) => {
      if (ev?.detail?.op !== 'viewMode' && ev?.detail?.op !== 'cellFormat') return
      const pane = rootRef.current?.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const d = ev.detail
      if (d.op === 'viewMode') void switchViewRef.current(d.mode === 'form' ? 'form' : d.mode === 'tree' ? 'tree' : 'grid')
      else setCellFmt(d.fmt as CellFmt)
    }
    window.addEventListener('gewudb:grid-op', h as EventListener)
    return () => window.removeEventListener('gewudb:grid-op', h as EventListener)
  }, [])

  const isMongo = conn?.type === 'mongodb'
  const rows = data?.rows || []
  const safeIndex = Math.min(formRow, Math.max(0, rows.length - 1))
  const current = rows[safeIndex]
  // U-18：估算总数不生成空末页（满页可探下一页）；真实总数原逻辑
  const total = Number(data?.total || 0)
  const paging = tablePagingView({
    total, totalEstimated: data?.totalEstimated, page, pageSize,
    rowCount: rows.length, provenEmptyPage
  })
  const totalPages = paging.totalPages

  const formNav = async (dir: -1 | 1) => {
    if (!(await confirmDiscardStaged(t('切换记录')))) return
    const next = safeIndex + dir
    if (next < 0) return
    if (next >= rows.length) {
      if (data && paging.canNext) { setPage(p => p + 1); setFormRow(0) }
      return
    }
    setFormRow(next)
  }

  const columns = useMemo(() => data?.columns || [], [data])
  /* —— 表单暂存语义（组D 14b）：与网格统一「改动先暂存、点应用才写库」，
        失焦不再直接提交。formDirtyCols = 已改未应用的字段 —— */
  const oldTextOf = (c: string) => {
    const v = current?.[c]
    return v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v))
  }
  const formDirtyCols = current
    ? columns.filter(c => !(isMongo && c === '_id') && formDraft[c] !== undefined && formDraft[c] !== oldTextOf(c))
    : []
  const stagedCount = gridPending + formDirtyCols.length // gridPending 已含网格编辑中改动，不再 +gridEditingDirty 双计
  const stagedRef = useRef(0)
  stagedRef.current = stagedCount
  /** 有暂存修改时，翻页/筛选/排序/切视图/刷新前先确认（默认取消，防白改一场） */
  const confirmDiscardStaged = async (action: string) => {
    const n = stagedRef.current
    if (!n) return true
    const ok = await confirmOk({
      tone: 'warning',
      message: t('有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？', { n, action })
    })
    if (!ok) setGuardTick(x => x + 1)
    return ok
  }
  const switchViewGuarded = async (v: 'grid' | 'form' | 'tree') => {
    if (v === view) return
    // 菜单/表单底栏切视图走这里确认全部暂存；网格底栏切视图由 DataGrid
    // 自己的 switchView 先确认后直达 setView，不经过这里，不会问两次
    if (!(await confirmDiscardStaged(t('切换视图')))) return
    setView(v)
  }
  // 离开网格视图后 DataGrid 卸载、不再上报暂存数：清零避免残留计数误拦后续操作
  useEffect(() => {
    if (view !== 'grid') setGridPending(0)
  }, [view])
  const switchViewRef = useRef(switchViewGuarded)
  switchViewRef.current = switchViewGuarded

  /* —— 筛选面板（准则行 + 括号行 + 行尾 ＋/( )+ + 上移/下移/应用） —— */
  const fieldNames = useMemo(() => (columns.length ? columns : (tm?.columns.map(c => c.name) || [])), [columns, tm])
  const filteredFields = useMemo(
    () => applied
      .filter(c => rowKind(c) === 'cond' && c.enabled !== false && c.field && (!opNeedsValue(c.op) || !!c.value))
      .map(c => c.field),
    [applied]
  )
  /** 每行缩进层级（括号行与它的子行差一级） */
  const depths = useMemo(() => filterDepths(conds), [conds])
  /** 筛选面板底部的 SQL 条件预览：按当前草稿准则实时生成（与状态栏回显同一套括号树与方言引用） */
  const previewSql = useMemo(() => {
    if (isMongo) return ''
    const qi = conn?.type === 'mysql' || conn?.type === 'mariadb' ? '`' : '"'
    const q = (s: string) => qi + s.replaceAll(qi, qi + qi) + qi
    return condsToSql(conds, q, conn?.type === 'mysql' || conn?.type === 'mariadb').trim()
  }, [conds, conn?.type, isMongo])
  /**
   * 控件宽度：字段 / 运算符是「贴着文字排」的（id 后面紧跟 =，telephone 后面紧跟开头是），
   * 不做列对齐，值框起点因此各不相同。select 的固有宽度取最长 option，必须按当前值算宽。
   */
  const fitW = (s: string, min: number, max: number) => {
    const w = [...(s || '')].reduce((acc, ch) => acc + (/[\u4e00-\u9fa5]/.test(ch) ? 14 : 7.8), 0)
    return Math.min(max, Math.max(min, Math.round(w) + 20))
  }
  const patchCond = (i: number, patch: Partial<FilterCondition>) => {
    setConds(list => list.map((c, j) => (j === i ? { ...c, ...patch } : c)))
    // 「建议值」面板开着时跟着主值框走：顶部当前值框与勾选列表同步到最新值。
    // 否则在主值框键入/粘贴后（单行原生粘贴走 onChange）面板还停着旧值，点面板「确定」会把新值冲掉。
    if (sug?.i === i && patch.value !== undefined) {
      const v = String(patch.value ?? '')
      setSugText(v)
      setSugSel(v ? splitFilterList(v) : [])
    }
    setFilterDirty(true)
  }
  /** 勾选/取消勾选一行：括号行连带整组，「整组停用」一致 */
  const toggleCond = (i: number, on: boolean) => {
    const [s, e] = groupRange(conds, i)
    setConds(list => list.map((c, j) => (j >= s && j <= e ? { ...c, enabled: on } : c)))
    setFilterDirty(true)
  }
  /** 该行前面最近一条普通准则的字段（用来推算「下一个字段」） */
  const prevField = (i: number) => {
    for (let j = Math.min(i, conds.length - 1); j >= 0; j--) if (rowKind(conds[j]) === 'cond' && conds[j].field) return conds[j].field
    return undefined
  }
  /** 字段列表里的下一个字段（到末尾回到第一个），点 ＋ 时自动选中它 */
  const nextField = (after?: string) => {
    if (!fieldNames.length) return ''
    const i = after ? fieldNames.indexOf(after) : -1
    return i >= 0 && i + 1 < fieldNames.length ? fieldNames[i + 1] : fieldNames[0]
  }
  /**
   * 「建议值」下拉（点开值框弹出该列已有值，可搜索、勾选，确定后回填）。
   * pos 是相对筛选面板的定位；一次只开一个，关闭即清空。
   */
  const [sug, setSug] = useState<{ i: number; field: string; x: number; y: number; w: number } | null>(null)
  const [sugVals, setSugVals] = useState<string[]>([])
  const [sugSel, setSugSel] = useState<string[]>([])
  const [sugText, setSugText] = useState('')
  const [sugQ, setSugQ] = useState('')
  const [sugLoading, setSugLoading] = useState(false)

  /* —— 字段下拉浮层（一屏十几项 + 敲字即出搜索栏，原生 select 既撑不高也搜不了） —— */
  const [fld, setFld] = useState<{ i: number; x: number; y: number; w: number; up: boolean; maxH: number } | null>(null)
  const [fldQ, setFldQ] = useState('')
  /** 搜索栏默认收起，敲下第一个字符才出现 */
  const [fldSearch, setFldSearch] = useState(false)
  const [fldHi, setFldHi] = useState(0)
  const fldRef = useRef<HTMLDivElement>(null)
  const fldSearchRef = useRef<HTMLInputElement>(null)

  /** 打开建议值：定位到值框下方，并拉取该列去重值（同一字段只拉一次） */
  const openSug = async (i: number, field: string, el: HTMLInputElement) => {
    const bar = filterRef.current
    if (!bar || !field) return
    const r = el.getBoundingClientRect()
    const br = bar.getBoundingClientRect()
    setSug({ i, field, x: Math.max(0, r.left - br.left), y: r.bottom - br.top + 2, w: Math.max(280, Math.round(r.width)) })
    setSugQ('')
    const cur = String(conds[i]?.value || '')
    setSugSel(cur ? splitFilterList(cur) : [])
    setSugText(cur)
    if (sug?.field === field && sugVals.length) return
    setSugVals([])
    setSugLoading(true)
    try {
      const vals = await window.api.data.distinct(connId, database, table, field)
      setSugVals(vals)
    } catch {
      setSugVals([])
    } finally {
      setSugLoading(false)
    }
  }

  /**
   * 确定：回填值。文本框是权威来源，
   * 勾选只是往文本框里追加/移除；「=」按值的个数切到「列表内」，
   * 列表内 / 列表外下回填：每个值前后加单引号（'a', 'b'）。
   */
  const applySug = () => {
    if (!sug) return
    const text = sugText.trim()
    const vals = text ? splitFilterList(text) : []
    const cur = conds[sug.i]
    if (cur && (cur.op === '=' || isListOp(cur.op))) {
      if (cur.op === '=' && vals.length <= 1) {
        patchCond(sug.i, { op: '=', value: vals[0] ?? '' })
      } else {
        patchCond(sug.i, { op: cur.op === '=' ? 'in' : cur.op, value: formatFilterList(vals) })
      }
    } else {
      patchCond(sug.i, { value: text })
    }
    setSug(null)
  }

  /** 勾选某个建议值：与顶部文本框保持同步（列表内 / 列表外下每个值带单引号） */
  const toggleSugVal = (v: string, on: boolean) => {
    const next = on ? [...sugSel, v] : sugSel.filter(x => x !== v)
    setSugSel(next)
    setSugText(formatSugText(sug ? conds[sug.i]?.op : undefined, next))
  }

  /** 切换运算符：切到列表内 / 列表外时把已有值整理成带引号格式（'a', 'b'），切走时去掉引号恢复普通文本 */
  const changeOp = (i: number, op: FilterOp) => {
    const cur = conds[i]
    if (!cur) return
    const patch: Partial<FilterCondition> = { op }
    const v = String(cur.value ?? '')
    if (v) {
      if (!isListOp(cur.op) && isListOp(op)) {
        const vals = splitFilterList(v)
        if (vals.length) patch.value = formatFilterList(vals)
      } else if (isListOp(cur.op) && !isListOp(op)) {
        const vals = splitFilterList(v)
        if (vals.length) patch.value = vals.join(', ')
      }
    }
    patchCond(i, patch)
    if (sug?.i === i) setSugText(String(patch.value ?? v))
  }

  /**
   * 值框粘贴（所有需要值的运算符都接管，避免单行 input 把换行折成空格、丢掉多值边界）：
   *  - 列表内 / 列表外：网格复制的多格 TSV / 多行 / 逗号分隔统一整理成 'v1', 'v2'；
   *  - = / <>：粘贴多行（复制多个单元格）自动切到 列表内 / 列表外 并按同样格式回填；
   *  - 其它运算符：多行粘贴折叠成「, 」分隔的单行文本，单行保持原生粘贴。
   */
  const onValPaste = (i: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const cur = conds[i]
    if (!cur || !opNeedsValue(cur.op)) return
    const text = e.clipboardData.getData('text/plain') || e.clipboardData.getData('text')
    if (!text || !text.trim()) return
    const multiLine = /[\t\r\n]/.test(text)
    const vals = parsePastedList(text)
    if (!vals.length) return
    if (isListOp(cur.op)) {
      e.preventDefault()
      patchCond(i, { value: formatFilterList(vals) })
      return
    }
    if (cur.op === '=' || cur.op === '<>') {
      if (!multiLine) {
        // 单行粘贴：只有明显是带引号的多值列表（'a', 'b'）才按列表处理；普通文本（哪怕含逗号）保持原生粘贴
        const t = text.trim()
        if (!/^['"]/.test(t) || splitFilterList(t).length <= 1) return
      }
      const op: FilterOp = cur.op === '<>' ? 'notIn' : 'in'
      const value = formatFilterList(vals)
      e.preventDefault()
      patchCond(i, { op, value })
      return
    }
    if (multiLine) {
      e.preventDefault()
      patchCond(i, { value: vals.join(', ') })
    }
  }

  /**
   * 建议值面板顶部值框粘贴：与主值框同一套规则（多值自动加引号），
   * 并同步勾选下面列表里对应的建议值。
   */
  const onSugPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (!sug) return
    const cur = conds[sug.i]
    if (!cur) return
    const text = e.clipboardData.getData('text/plain') || e.clipboardData.getData('text')
    if (!text || !text.trim()) return
    const multiLine = /[\t\r\n]/.test(text)
    const vals = parsePastedList(text)
    if (!vals.length) return
    if (isListOp(cur.op)) {
      e.preventDefault()
      setSugText(formatFilterList(vals))
      setSugSel(vals)
      return
    }
    if (cur.op === '=' || cur.op === '<>') {
      if (!multiLine) {
        const t = text.trim()
        if (!/^['"]/.test(t) || splitFilterList(t).length <= 1) return
      }
      e.preventDefault()
      setSugText(formatFilterList(vals))
      setSugSel(vals)
      return
    }
    if (multiLine) {
      e.preventDefault()
      setSugText(vals.join(', '))
      setSugSel(vals)
    }
  }

  /** 点面板其它位置 / Esc 关闭建议值 */
  useEffect(() => {
    if (!sug) return
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null
      if (el?.closest('.flt-sug') || el?.closest('.flt-val')) return
      setSug(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [sug])

  /** 字段列表（按搜索词过滤，大小写不敏感，包含即命中） */
  const fldList = useMemo(() => {
    const kw = fldQ.trim().toLowerCase()
    return kw ? fieldNames.filter(f => f.toLowerCase().includes(kw)) : fieldNames
  }, [fldQ, fieldNames])

  /**
   * 打开字段下拉：贴字段按钮下方，下方空间不足就上翻。
   * 高度按视口剩余算（上限 420px）—— 比原生 select 的十来项高一截，字段多的表不用来回滚。
   */
  const openFld = (i: number, el: HTMLElement) => {
    const bar = filterRef.current
    if (!bar) return
    const r = el.getBoundingClientRect()
    const br = bar.getBoundingClientRect()
    const below = window.innerHeight - r.bottom - 10
    const above = r.top - 10
    const up = below < 300 && above > below
    setFld({
      i,
      x: Math.max(2, Math.round(r.left - br.left)),
      y: Math.round((up ? r.top - br.top - 2 : r.bottom - br.top + 2)),
      w: Math.max(260, Math.round(Math.min(360, r.width + 56))),
      up,
      maxH: Math.max(220, Math.min(420, Math.round(up ? above : below)))
    })
    setFldQ('')
    setFldSearch(false)
    const cur = fieldNames.indexOf(conds[i]?.field || '')
    setFldHi(cur > 0 ? cur : 0)
    // 浮层自己接管键盘：打开即可 ↑↓ 选择、直接敲字搜索；并滚到当前字段那一行
    requestAnimationFrame(() => {
      fldRef.current?.focus()
      fldRef.current?.querySelector('.flt-fpop-item.cur')?.scrollIntoView({ block: 'nearest' })
    })
  }

  /** 选定字段并关闭浮层 */
  const pickField = (f?: string) => {
    if (!fld) return
    if (f) patchCond(fld.i, { field: f })
    setFld(null)
    setFldQ('')
    setFldSearch(false)
  }

  /** 浮层键盘：Printable = 搜索，↑↓/PgUp/PgDn 移动，Enter 确定，Esc/Tab 取消 */
  const onFldKey = (e: React.KeyboardEvent) => {
    if (!fld) return
    const inSearch = (e.target as HTMLElement)?.tagName === 'INPUT'
    const n = fldList.length
    if (e.key === 'ArrowDown') { e.preventDefault(); setFldHi(v => (n ? (v + 1) % n : 0)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setFldHi(v => (n ? (v - 1 + n) % n : 0)) }
    else if (e.key === 'PageDown') { e.preventDefault(); setFldHi(v => Math.min(n - 1, v + 10)) }
    else if (e.key === 'PageUp') { e.preventDefault(); setFldHi(v => Math.max(0, v - 10)) }
    else if (e.key === 'Enter') { e.preventDefault(); pickField(fldList[fldHi] || conds[fld.i]?.field) }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setFld(null); setFldQ(''); setFldSearch(false) }
    else if (e.key === 'Tab') { setFld(null); setFldQ(''); setFldSearch(false) }
    else if (!inSearch && e.key === 'Backspace') {
      e.preventDefault()
      if (fldSearch) { setFldQ(q => q.slice(0, -1)); setFldHi(0) }
    } else if (!inSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // 敲字即出搜索栏：首字符进状态，之后由搜索框自己接管输入
      e.preventDefault()
      setFldSearch(true)
      setFldQ(q => q + e.key)
      setFldHi(0)
    }
  }

  /** 搜索栏出现后把焦点交给它，后续输入/退格交给输入框原生处理 */
  useEffect(() => {
    if (fld && fldSearch) fldSearchRef.current?.focus()
  }, [fld, fldSearch])

  /** 高亮项始终可见（↑↓ 到列表边缘时自动滚动） */
  useEffect(() => {
    if (!fld) return
    fldRef.current?.querySelector('.flt-fpop-item.on')?.scrollIntoView({ block: 'nearest' })
  }, [fldHi, fld])

  /** 点面板其它位置关闭字段浮层 */
  useEffect(() => {
    if (!fld) return
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null
      if (el?.closest('.flt-fpop') || el?.closest('.flt-field')) return
      setFld(null); setFldQ(''); setFldSearch(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [fld])

  /** 筛选面板收起时一并收起字段浮层 */
  useEffect(() => {
    if (!filterOpen) { setFld(null); setFldQ(''); setFldSearch(false) }
  }, [filterOpen])

  /** 在第 i 行之后插入一条准则（字段自动取下一个；默认运算符「=」，主键行就是 id = ?） */
  const addCond = (after: number) => {
    const row: FilterCondition = { kind: 'cond', field: nextField(prevField(after)), op: '=', value: '', join: 'and' }
    const at = after + 1
    setConds(list => { const next = [...list]; next.splice(at, 0, row); return next })
    setActiveCond(at)
    setFocusIdx(at)
    setFilterDirty(true)
  }
  /** 在第 i 行之后插入一个括号组（`(` + 一条准则 + `)`） */
  const addGroup = (after: number) => {
    const rows: FilterCondition[] = [
      { kind: 'open', field: '', op: '=', join: 'and' },
      { kind: 'cond', field: nextField(prevField(after)), op: '=', value: '', join: 'and' },
      { kind: 'close', field: '', op: '=', join: 'and' }
    ]
    const at = after + 1
    setConds(list => { const next = [...list]; next.splice(at, 0, ...rows); return next })
    setActiveCond(at + 1)
    setFocusIdx(at + 1)
    setFilterDirty(true)
  }
  /**
   * 删除一行。括号行按「取消括号」处理：去掉 `(` 和 `)`，中间的行保留并上升到上一层，
   * 这样任何时候都不会出现落单的括号。
   */
  const delCond = (i: number) => {
    const k = rowKind(conds[i])
    let next: FilterCondition[]
    if (k === 'open') {
      const end = matchClose(conds, i)
      next = end < 0
        ? conds.filter((_, j) => j !== i)
        : conds.filter((_, j) => j !== i && j !== end)
    } else if (k === 'close') {
      const start = matchOpen(conds, i)
      next = start < 0
        ? conds.filter((_, j) => j !== i)
        : conds.filter((_, j) => j !== i && j !== start)
    } else {
      next = conds.filter((_, j) => j !== i)
    }
    setConds(next)
    setActiveCond(v => Math.min(Math.max(0, next.length - 1), i <= v ? v - 1 : v))
    setFilterDirty(true)
  }
  const moveCond = (dir: -1 | 1) => {
    const j = activeCond + dir
    if (j < 0 || j >= conds.length) return
    setConds(list => { const next = [...list]; [next[activeCond], next[j]] = [next[j], next[activeCond]]; return next })
    setActiveCond(j)
    setFilterDirty(true)
  }
  /** 应用准则：查询照旧，括号结构由主进程按方言还原 */
  const applyConds = async () => {
    if (!(await confirmDiscardStaged(t('应用筛选')))) return
    setApplied(conds.map(c => ({ ...c })))
    setFilterDirty(false)
    setPage(1)
  }
  const clearConds = async () => {
    if (!(await confirmDiscardStaged(t('清除筛选')))) return
    setConds([]); setApplied([]); setFilterDirty(false); setPage(1)
  }

  /* —— 多组筛选条件：顶部标签切换 / 新建 / 双击重命名 / 删除 —— */
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const renamingIdRef = useRef<string | null>(null)
  /** 激活筛选组：把该组准则设为生效筛选并立即查询，网格显示该组对应的结果 */
  const activateGroup = (g: FilterGroup) => {
    setApplied(g.conditions.map(c => ({ ...c })))
    setFilterDirty(false)
    setActiveCond(0)
    setFld(null); setFldQ(''); setFldSearch(false)
    setSug(null)
    setPage(1)
  }
  const switchGroup = async (id: string) => {
    if (id === activeGroup?.id) return
    if (!(await confirmDiscardStaged(t('切换筛选组')))) return
    const g = groups.find(x => x.id === id)
    if (!g) return
    setActiveGroupId(id)
    if (sameFilterRows(g.conditions, applied)) {
      // 目标组的准则与当前生效筛选一致，不重复查询
      setFilterDirty(false); setActiveCond(0); setFld(null); setSug(null)
      return
    }
    activateGroup(g)
  }
  const addFilterGroup = () => {
    const names = new Set(groups.map(g => g.name))
    let n = groups.length + 1
    let name = t('筛选组 {n}', { n })
    while (names.has(name)) { n++; name = t('筛选组 {n}', { n }) }
    const g = makeFilterGroup(name)
    setGroups(gs => [...gs, g])
    setActiveGroupId(g.id)
    activateGroup(g)
  }
  const beginRenameGroup = (g: FilterGroup) => {
    setRenamingId(g.id); renamingIdRef.current = g.id; setRenameText(g.name)
  }
  const commitRenameGroup = () => {
    const id = renamingIdRef.current
    if (!id) return
    renamingIdRef.current = null
    const name = renameText.trim().slice(0, 40)
    if (name) setGroups(gs => gs.map(g => g.id === id ? { ...g, name } : g))
    setRenamingId(null); setRenameText('')
  }
  const cancelRenameGroup = () => {
    renamingIdRef.current = null
    setRenamingId(null); setRenameText('')
  }
  const removeFilterGroup = async (id: string) => {
    if (groups.length <= 1) return
    const target = groups.find(g => g.id === id)
    if (!target) return
    if (target.conditions.length) {
      const ok = await confirmOk({ tone: 'warning', message: t('确定删除筛选组「{name}」吗？此操作不可撤销。', { name: target.name }) })
      if (!ok) return
    }
    const idx = groups.findIndex(g => g.id === id)
    const next = groups.filter(g => g.id !== id)
    setGroups(next)
    if (renamingIdRef.current === id) cancelRenameGroup()
    if (activeGroup?.id === id) {
      // 删掉当前组：切到相邻组并显示该组的筛选结果
      const to = next[Math.min(Math.max(idx, 0), next.length - 1)]
      setActiveGroupId(to.id)
      activateGroup(to)
    }
  }

  /** 新增行后把焦点交给它的值输入框（字段已自动选好，可以直接输值） */
  useEffect(() => {
    if (focusIdx == null) return
    const row = filterRef.current?.querySelector<HTMLElement>(`.flt-row[data-i="${focusIdx}"]`)
    const target = row?.querySelector<HTMLInputElement>('.flt-val:not(:disabled)') || row?.querySelector<HTMLElement>('.flt-field')
    target?.focus()
    setFocusIdx(null)
  }, [focusIdx, conds])

  /* —— 面板高度拖拽（筛选面板与结果网格之间的分隔线可上下拖） —— */
  const onRezDown = (e: React.PointerEvent) => {
    const el = filterRef.current
    if (!el) return
    dragRef.current = { y: e.clientY, h: el.getBoundingClientRect().height }
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId) } catch { /* 忽略 */ }
    e.preventDefault()
  }
  const onRezMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d) return
    const host = filterRef.current?.parentElement?.getBoundingClientRect().height || 640
    const max = Math.max(FILTER_H_MIN, host - 120)
    setFilterH(Math.round(Math.min(max, Math.max(FILTER_H_MIN, d.h + (e.clientY - d.y)))))
  }
  const onRezUp = (e: React.PointerEvent) => {
    dragRef.current = null
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* 忽略 */ }
  }

  /** 该行与下一行之间是否显示 and/or（括号行、本层最后一行不显示） */
  const showJoin = (i: number) => nextSibling(conds, i, depths) >= 0
  /** 行尾 ＋ / ( )+ 是否常显（ 每层最后一行常显，其余行悬停显示） */
  const showPlus = (i: number) => isLastOfLevel(conds, i, depths)

  /** 运算符在界面上的显示文字（符号直接用，其余走 i18n） */
  /** 运算符显示名：（列表内 / 列表外 就是 IN / NOT IN） */
  const opLabel = (op: FilterOp) =>
    op === 'contains' ? t('包含') : op === 'notContains' ? t('不包含')
      : op === 'startsWith' ? t('开头是') : op === 'endsWith' ? t('结尾是')
        : op === 'in' ? t('列表内') : op === 'notIn' ? t('列表外')
          : op === 'isNull' ? t('为空') : op === 'isNotNull' ? t('不为空') : op

  /* —— 表单视图：值编辑（ 表单可直接改值后提交） —— */
  // MongoDB 集合同样可改：定位键是 _id（tableMeta 里已声明 primaryKeys=['_id']），
  // 主进程按 _id 还原成 ObjectId 后 $set，之前这里一刀切禁用，集合在表单视图里只能看不能改。
  const editable = !!current
  /** _id 是文档身份，不参与编辑（改了等于换一条记录），表单里只读 */
  const lockedField = (c: string) => isMongo && c === '_id'
  useEffect(() => {
    if (!current) { setFormDraft({}); return }
    const d: Record<string, string> = {}
    for (const c of columns) {
      const v = current[c]
      d[c] = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v))
    }
    setFormDraft(d)
  }, [current, columns])

  /** 应用表单暂存：全部改动字段拼成一条 UPDATE 一次写库（与网格点 ✓ 等价） */
  const applyForm = async () => {
    if (!current || !editable || !formDirtyCols.length) return
    if (!tm?.primaryKeys?.length) { toast(t('该表没有主键，无法安全定位行；请在表设计器中设置主键后再编辑'), 'err'); return }
    const key: any = {}
    for (const k of tm.primaryKeys) key[k] = current[k]
    const patch: Record<string, any> = {}
    for (const c of formDirtyCols) {
      const raw = formDraft[c]
      patch[c] = current[c] === null && raw === '' ? null : raw
    }
    const res = await window.api.data.update(connId, database, table, key, patch)
    toast(m(res.message), res.ok ? 'ok' : 'err')
    // 成功原地更新当前行（草稿与新值一致，暂存标记自动消失），不整页重拉闪一下；
    // 失败保留草稿与原数据，只走状态栏提示
    if (res.ok && data) {
      data.rows[safeIndex] = { ...current, ...patch }
      setData({ ...data })
    }
  }
  /** 取消表单暂存，恢复原值 */
  const cancelForm = () => {
    if (!current) return
    const d: Record<string, string> = {}
    for (const c of columns) d[c] = oldTextOf(c)
    setFormDraft(d)
    if (formDirtyCols.length) toast(t('已取消 {n} 处暂存修改', { n: formDirtyCols.length }), 'info')
  }
  const addRecord = async () => {
    if (!(await confirmDiscardStaged(t('添加记录')))) return
    if (isMongo) { toast(t('集合请使用网格视图新增文档'), 'info'); return }
    const row: Record<string, any> = {}
    for (const c of columns) row[c] = null
    const r = await window.api.data.insert(connId, database, table, row)
    toast(m(r.message), r.ok ? 'ok' : 'err')
    // 新增要补数据库生成值：无缝刷新，旧数据顶着、新数据就绪再替换，不闪
    if (r.ok) { setProvenEmptyPage(null); await load(undefined, true) }
  }

  const deleteRecord = async () => {
    if (!current) return
    if (formDirtyCols.length && !(await confirmDiscardStaged(t('删除记录')))) return
    if (!tm?.primaryKeys?.length) { toast(t('该表没有主键，无法安全定位行；请在表设计器中设置主键后再删除'), 'err'); return }
    const key: any = {}
    const pks = tm.primaryKeys
    for (const k of pks) key[k] = current[k]
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除这一行吗？')) }))) return
    const r = await window.api.data.remove(connId, database, table, key)
    toast(m(r.message), r.ok ? 'ok' : 'err')
    // 成功原地移除当前行并停在相邻记录，不整页重拉、不跳回第一条
    if (r.ok && data) {
      data.rows.splice(safeIndex, 1)
      setProvenEmptyPage(null)
      setData({ ...data, rowCount: data.rows.length, total: Math.max(0, data.total - 1) })
      setFormRow(Math.max(0, Math.min(safeIndex, data.rows.length - 1)))
    }
  }

  /* —— 单元格查看器内容 —— */
  const cellValue = active ? rows[active.row]?.[active.col] : undefined
  const cellText = (() => {
    if (cellValue === null || cellValue === undefined) return ''
    if (typeof cellValue === 'object') return JSON.stringify(cellValue, null, 2)
    return String(cellValue)
  })()

  const hexDump = (s: string) => {
    // 按 UTF-8 字节做 16 字节一行的十六进制转储
    const bytes = Array.from(new TextEncoder().encode(s))
    const lines: string[] = []
    for (let i = 0; i < bytes.length; i += 16) {
      const chunk = bytes.slice(i, i + 16)
      const hex = chunk.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ')
      const ascii = chunk.map(b => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')
      lines.push(`${i.toString(16).padStart(8, '0')}  ${hex.padEnd(47, ' ')}  ${ascii}`)
    }
    return lines.join('\n')
  }

  const isImageValue = /^data:image\//.test(cellText) || /^https?:\/\/\S+\.(png|jpe?g|gif|webp|bmp|svg)(\?\S*)?$/i.test(cellText.trim())
  const isWebValue = /^https?:\/\//i.test(cellText.trim())

  const renderCellViewer = () => {
    if (!active) return <div className="cv-empty">{t('在上方选择一个单元格以查看内容')}</div>
    if (cellValue === null || cellValue === undefined) return <div className="cv-empty">{t('NULL')}</div>
    if (cellFmt === 'hex') return <pre className="cv-pre">{hexDump(cellText)}</pre>
    if (cellFmt === 'image') {
      return isImageValue
        ? <div className="cv-img"><img src={cellText.trim()} alt={active.col} /></div>
        : <div className="cv-empty">{t('该值不是图像（支持 data URI 或图片 URL）')}</div>
    }
    if (cellFmt === 'web') {
      return isWebValue
        ? <iframe className="cv-frame" src={cellText.trim()} title={active.col} sandbox="" referrerPolicy="no-referrer" />
        : <div className="cv-empty">{t('该值不是网址')}</div>
    }
    return <pre className="cv-pre">{cellText}</pre>
  }

  const fmtItems = (): ContextMenuItem[] => ([
    { id: 'fmt.text', label: t('文本'), checked: cellFmt === 'text', onClick: () => { setCellFmt('text'); setCellPanel(true) } },
    { id: 'fmt.hex', label: t('十六进制'), checked: cellFmt === 'hex', onClick: () => { setCellFmt('hex'); setCellPanel(true) } },
    { id: 'fmt.image', label: t('图像'), checked: cellFmt === 'image', onClick: () => { setCellFmt('image'); setCellPanel(true) } },
    { id: 'fmt.web', label: t('网页'), checked: cellFmt === 'web', onClick: () => { setCellFmt('web'); setCellPanel(true) } }
  ])

  /* —— 排序面板（多字段）：数组顺序即 ORDER BY 的先后 —— */
  const sortFieldOptions = () => (columns.length ? columns : (tm?.columns.map(c => c.name) || []))

  const toggleSortPop = (e: React.MouseEvent) => {
    if (sortOpen) { setSortOpen(false); return }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    // 面板较宽，右边缘超出窗口时左移，别被裁掉
    const w = 420
    // 面板左边缘往左让出「内边距 + 序号列 + 列间距」，让字段下拉框正好落在「排序」按钮正下方
    const fieldIndent = 1 + 8 + 18 + 6
    setSortPos({ x: Math.max(6, Math.min(r.left - fieldIndent, window.innerWidth - w - 8)), y: r.bottom + 2 })
    setSortOpen(true)
  }
  const addSort = async () => {
    if (!(await confirmDiscardStaged(t('重新排序')))) return
    const used = new Set(sorts.map(s => s.field))
    const free = sortFieldOptions().find(c => !used.has(c))
    if (!free) return
    setSorts([...sorts, { field: free, order: 'asc' }])
    setPage(1)
  }
  const patchSort = async (i: number, patch: Partial<SortKey>) => {
    if (!(await confirmDiscardStaged(t('重新排序')))) return
    setSorts(sorts.map((s, k) => (k === i ? { ...s, ...patch } : s)))
    setPage(1)
  }
  const removeSort = async (i: number) => {
    if (!(await confirmDiscardStaged(t('重新排序')))) return
    setSorts(sorts.filter((_, k) => k !== i)); setPage(1)
  }
  const moveSort = async (i: number, d: -1 | 1) => {
    if (!(await confirmDiscardStaged(t('重新排序')))) return
    const to = i + d
    if (to < 0 || to >= sorts.length) return
    const next = sorts.slice()
    const [x] = next.splice(i, 1)
    next.splice(to, 0, x)
    setSorts(next); setPage(1)
  }

  // 面板开着时：点外面 / Esc 关闭（按钮自己负责开合）
  useEffect(() => {
    if (!sortOpen) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (sortPopRef.current?.contains(t) || sortBtnRef.current?.contains(t)) return
      setSortOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSortOpen(false) }
    const id = window.setTimeout(() => document.addEventListener('mousedown', onDown, true), 0)
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(id)
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [sortOpen])

  const openMenuAt = (e: React.MouseEvent, setter: (v: { x: number; y: number } | null) => void) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setter({ x: r.left, y: r.bottom + 2 })
  }

  /* —— 底部记录栏（网格 / 表单共用）；total/totalPages 见上方 paging —— */
  const firstOfPage = total ? (page - 1) * pageSize + 1 : 0

  const viewToggle = (
    <div className="view-toggle">
      <button className={`vt-btn ${view === 'grid' ? 'on' : ''}`} title={t('网格视图')} onClick={() => void switchViewGuarded('grid')}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 15h18M9 9v11M15 9v11" /></svg>
      </button>
      <button className={`vt-btn ${view === 'form' ? 'on' : ''}`} title={t('表单视图')} onClick={() => void switchViewGuarded('form')}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>
      </button>
    </div>
  )

  /* —— 单元格查看器（网格与底部栏之间） —— */
  const cellViewer = cellPanel ? <div className="cell-viewer">
    <div className="cv-head">
      <span className="cv-col">{active ? active.col : t('（未选择单元格）')}</span>
      <span className="cv-fmt" role="button" title={t('单元格显示格式')} onClick={e => openMenuAt(e, setFmtMenu)}>{
        cellFmt === 'text' ? t('文本') : cellFmt === 'hex' ? t('十六进制') : cellFmt === 'image' ? t('图像') : t('网页')
      }<span className="cv-fmt-dd"><Icon name="chevronDown" size={13} strokeWidth={2.4} /></span></span>
      <div style={{ flex: 1 }} />
      <button className="btn ghost" style={{ fontSize: 12, padding: '2px 7px' }} onClick={() => void copyToClipboard(cellText, t('已复制到剪贴板'))}>{t('复制')}</button>
      <button className="btn ghost icon" title={t('关闭')} onClick={() => setCellPanel(false)}><Icon name="close" size={12} /></button>
    </div>
    <div className="cv-body">{renderCellViewer()}</div>
  </div> : null

  return (
    // 点筛选栏/工具条时把「最后落点」从 grid 切走：否则在筛选框里 Ctrl+C / Ctrl+V 会被网格的全局
    // 复制粘贴监听抢走（值被粘进结果集、输入框反而没反应）。网格内部仍由 .grid-wrap 的捕获改回 grid。
    <div className="query-body tdata" ref={rootRef} onMouseDownCapture={() => setFocusArea('other')}>
     <div className="tdata-main">
      {/* 工具栏：表数据窗口（文本▾ / 筛选 / 排序 / 导入 / 导出 / 数据生成） */}
      <div className="tdata-bar">
        <button className={`tb-btn ${filterOpen || applied.length ? 'on' : ''} ${filterOpen ? 'open' : ''}`} onClick={() => setFilterOpen(v => !v)} title={t('筛选')}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"><path d="M3 5h18l-7 8v6l-4 2v-8L3 5z" /></svg>
          {t('筛选')}<span className="tb-dd"><Icon name="chevronDown" size={14} strokeWidth={2.4} /></span>
        </button>
        <button ref={sortBtnRef} className={`tb-btn ${sorts.length ? 'on' : ''} ${sortOpen ? 'open' : ''}`}
          onClick={toggleSortPop}
          title={sorts.length ? t('排序：{f}', { f: sorts.map(s => `${s.field} ${s.order === 'asc' ? '↑' : '↓'}`).join(', ') }) : t('排序')}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"><path d="M7 4v16M4 7l3-3 3 3M17 20V4M14 17l3 3 3-3" /></svg>
          {t('排序')}<span className="tb-dd"><Icon name="chevronDown" size={14} strokeWidth={2.4} /></span>
        </button>
        <div className="tb-sep" />
        <ExportFormatButton className="tb-btn" formats={['xlsx', 'csv', 'json', 'xml', 'tsv', 'sql', 'markdown']}
          onPick={fmt => void exportTable(fmt)} />
        <div style={{ flex: 1 }} />
        {loading && <span className="spinner" />}
        <span className="tb-hint">{loading && !columns.length ? t('读取中…') : t('{n} 列', { n: columns.length })}</span>
        <button className={`tb-btn ${propsOpen && !propsClosing ? 'active' : ''}`} aria-pressed={propsOpen && !propsClosing}
          onClick={() => setPropsPanel(!(propsOpen && !propsClosing))} title={t('表属性')}>
          <Icon name="columns" size={13} /> {t('表属性')}
        </button>
      </div>

      {/* 筛选面板（点击「筛选」展开，结构对齐：每行 勾选 / 字段 / 运算符 / 值 / and-or，
          每层最后一行的行尾是 ＋ 与 ( )+，下方 ↑ ↓ ✓ 应用 与「已编辑准则」提示；
          面板底边可上下拖拽调整高度） */}
      {filterOpen && <div className="tdata-filterbar fixed" ref={filterRef}
        style={{ height: Math.max(FILTER_H_MIN, filterH ?? FILTER_H_DEFAULT) }}>
        {/* 多组筛选：顶部标签切换（单击切换并立即显示该组筛选结果；双击重命名；× 删除；+ 新建） */}
        <div className="flt-groups" role="tablist" aria-label={t('筛选组')}>
          <span className="flt-groups-label">{t('筛选组')}</span>
          {groups.map(g => {
            const on = g.id === activeGroup?.id
            const renaming = renamingId === g.id
            const count = g.conditions.filter(c => rowKind(c) === 'cond').length
            return <div key={g.id} role="tab" aria-selected={on}
              className={`flt-group ${on ? 'on' : ''} ${renaming ? 'editing' : ''}`}
              title={renaming ? undefined : t('双击重命名')}
              onClick={() => { if (!renaming) switchGroup(g.id) }}
              onDoubleClick={() => { if (!renaming) beginRenameGroup(g) }}>
              {renaming
                ? <input className="flt-group-input" value={renameText} autoFocus maxLength={40}
                  placeholder={t('筛选组名称')}
                  onChange={e => setRenameText(e.target.value)}
                  onClick={e => e.stopPropagation()}
                  onDoubleClick={e => e.stopPropagation()}
                  onFocus={e => e.currentTarget.select()}
                  onBlur={commitRenameGroup}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { e.preventDefault(); commitRenameGroup() }
                    else if (e.key === 'Escape') { e.preventDefault(); cancelRenameGroup() }
                  }} />
                : <span className="flt-group-name" title={g.name}>{g.name}</span>}
              {!renaming && !!count && <span className="flt-group-count">{count}</span>}
              {!renaming && groups.length > 1 && <button type="button" className="flt-group-x" title={t('删除筛选组')}
                onClick={e => { e.stopPropagation(); void removeFilterGroup(g.id) }}>×</button>}
            </div>
          })}
          <button type="button" className="flt-group-add" title={t('新建筛选组')} onClick={addFilterGroup}>+</button>
        </div>
        <div className="flt-rows">
        {conds.map((c, i) => {
          const k = rowKind(c)
          const depth = depths[i] || 0
          return <div key={c._uid ?? i} data-i={i} className={`flt-row ${activeCond === i ? 'on' : ''} ${showPlus(i) ? 'last' : ''}`}
            style={{ paddingLeft: 8 + depth * 18 }}
            onMouseDown={() => setActiveCond(i)}>
            <input type="checkbox" className="flt-chk" checked={c.enabled !== false}
              onChange={e => toggleCond(i, e.target.checked)} title={t('启用/停用该准则')} />
            {k === 'cond' ? <>
              <button type="button" className={`flt-field ${fld?.i === i ? 'on' : ''}`} title={c.field || t('选择字段')}
                style={{ width: fitW(c.field, 38, 210) }}
                onClick={e => { const el = e.currentTarget; if (fld?.i === i) { setFld(null); setFldQ(''); setFldSearch(false) } else openFld(i, el) }}>
                {c.field}
              </button>
              <select className="flt-op" value={c.op} title={opLabel(c.op)}
                style={{ width: fitW(opLabel(c.op), 30, 98) }}
                onChange={e => changeOp(i, e.target.value as FilterOp)}>
                {FILTER_OPS.map(o => <option key={o} value={o}>{opLabel(o)}</option>)}
              </select>
              {opNeedsValue(c.op)
                ? <input className={`flt-val ${sug?.i === i ? 'open' : ''}`} placeholder="<?>" value={c.value || ''}
                  style={{ width: fitW(c.value || '<?>', 38, 3600) }}
                  onChange={e => patchCond(i, { value: e.target.value })}
                  onPaste={e => onValPaste(i, e)}
                  onClick={e => { const el = e.currentTarget; if (sug?.i === i) setSug(null); else void openSug(i, c.field, el) }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { setSug(null); applyConds() }
                    else if (e.key === 'Escape') setSug(null)
                    else if (e.key === 'ArrowDown') { e.preventDefault(); void openSug(i, c.field, e.currentTarget) }
                  }} />
                : <input className="flt-val" placeholder="" value="" disabled style={{ width: 38 }} />}
            </> : <span className={`flt-paren ${k}`}>{k === 'open' ? '(' : ')'}</span>}
            {showJoin(i) && <select className="flt-join" value={c.join || 'and'} onChange={e => patchCond(i, { join: e.target.value as 'and' | 'or' })}>
              <option value="and">and</option>
              <option value="or">or</option>
            </select>}
            <span className="flt-btns">
              <button className="flt-mini" title={t('添加准则')} onClick={() => addCond(i)}>+</button>
              <button className="flt-mini wide" title={t('添加括号组')} onClick={() => addGroup(i)}>( )+</button>
              <button className="flt-mini" title={k === 'cond' ? t('删除准则') : t('移除括号')} onClick={() => delCond(i)}>−</button>
            </span>
          </div>
        })}

        {!conds.length && <div className="flt-row flt-empty">
          <button className="flt-mini" title={t('添加准则')} onClick={() => addCond(-1)}>+</button>
          <button className="flt-mini wide" title={t('添加括号组')} onClick={() => addGroup(-1)}>( )+</button>
          <span className="flt-hint">{t('点击')}<b className="flt-plus">"+"</b>{t('以添加筛选准则')}</span>
        </div>}
        </div>

        {/* 字段下拉浮层：一屏十几项 + 敲字即出搜索栏 + 确定/取消（字段选择器） */}
        {fld && conds[fld.i] && <div className={`flt-fpop ${fld.up ? 'up' : ''}`} ref={fldRef} tabIndex={-1}
          style={{ left: fld.x, top: fld.y, width: fld.w, maxHeight: fld.maxH }}
          onKeyDown={onFldKey}>
          <div className="flt-fpop-list">
            {!fldList.length && <div className="flt-sug-empty">{t('没有匹配的字段')}</div>}
            {fldList.map((f, j) => <div key={f} className={`flt-fpop-item ${j === fldHi ? 'on' : ''} ${f === conds[fld.i]?.field ? 'cur' : ''}`}
              title={f}
              onMouseDown={e => e.preventDefault()}
              onMouseEnter={() => setFldHi(j)}
              onClick={() => pickField(f)}>
              <span className="flt-fpop-name">{f}</span>
              {f === conds[fld.i]?.field && <Icon name="check" size={13} />}
            </div>)}
          </div>
          {fldSearch && <div className="flt-fpop-search">
            <Icon name="search" size={14} />
            {/* 键盘统一由浮层容器处理（输入框的按键会冒泡上来），这里不再重复挂 onKeyDown，
                否则 ↓ 一次会走两格 */}
            <input ref={fldSearchRef} value={fldQ} spellCheck={false} autoComplete="off" autoCorrect="off"
              placeholder={t('搜索字段')}
              onChange={e => { setFldQ(e.target.value); setFldHi(0) }} />
            <span className="flt-fpop-count">{fldList.length}/{fieldNames.length}</span>
            {!!fldQ && <button className="flt-sug-x" title={t('清除')}
              onClick={() => { setFldQ(''); setFldHi(0); fldSearchRef.current?.focus() }}>×</button>}
          </div>}
          <div className="flt-fpop-actions">
            <button className="btn primary" onClick={() => pickField(fldList[fldHi] || conds[fld.i]?.field)}>{t('确定')}</button>
            <button className="btn" onClick={() => { setFld(null); setFldQ(''); setFldSearch(false) }}>{t('取消')}</button>
          </div>
        </div>}

        {/* 「建议值」下拉：点值框弹出该列已有值，可搜索、勾选后回填 */}
        {sug && (() => {
          const kw = sugQ.trim().toLowerCase()
          const list = kw ? sugVals.filter(v => v.toLowerCase().includes(kw)) : sugVals
          return <div className="flt-sug" style={{ left: sug.x, top: sug.y, width: sug.w }}>
            {/* 面板顶部是一个「当前值」输入框：可以直接改，也可以由下面勾选回填 */}
            <div className="flt-sug-val">
              <input value={sugText} onChange={e => {
                const v = e.target.value
                setSugText(v)
                // 单行原生粘贴 / 键入不经过 onSugPaste，这里同步下面列表的勾选
                setSugSel(v ? splitFilterList(v) : [])
              }}
                placeholder="<?>" spellCheck={false} autoComplete="off"
                onPaste={onSugPaste}
                onKeyDown={e => { if (e.key === 'Enter') applySug(); else if (e.key === 'Escape') setSug(null) }} />
            </div>
            <div className="flt-sug-title">{t('建议值:')}</div>
            <div className="flt-sug-list">
              {sugLoading && <div className="flt-sug-empty"><span className="spinner" /> {t('正在读取…')}</div>}
              {!sugLoading && !list.length && <div className="flt-sug-empty">{sugVals.length ? t('没有匹配的值') : t('该列没有可选值')}</div>}
              {!sugLoading && list.map(v => <label key={v} className="flt-sug-item" title={v}>
                <input type="checkbox" checked={sugSel.includes(v)}
                  onChange={e => toggleSugVal(v, e.target.checked)} />
                <span>{v}</span>
              </label>)}
            </div>
            <div className="flt-sug-search">
              <Icon name="search" size={14} />
              <input value={sugQ} onChange={e => setSugQ(e.target.value)} placeholder={t('搜索')} autoComplete="off" spellCheck={false}
                onKeyDown={e => { if (e.key === 'Enter') applySug(); else if (e.key === 'Escape') setSug(null) }} />
              {!!sugQ && <button className="flt-sug-x" title={t('清除')} onClick={() => setSugQ('')}>×</button>}
            </div>
            <div className="flt-sug-actions">
              <button className="btn primary" onClick={applySug}>{t('确定')}</button>
              <button className="btn" onClick={() => setSug(null)}>{t('取消')}</button>
            </div>
          </div>
        })()}

        {/* SQL 条件预览条（筛选面板底部：标签 + WHERE 片段 + 复制按钮，随草稿准则实时更新） */}
        {!isMongo && <div className="flt-sqlbar">
          <span className="flt-sql-label">{t('SQL 条件预览')}</span>
          <code className={`flt-sql-code ${previewSql ? '' : 'empty'}`} title={previewSql || t('尚未生成有效筛选条件')}>
            {previewSql || t('尚未生成有效筛选条件')}
          </code>
          <button className="flt-sql-copy" disabled={!previewSql} title={t('复制 SQL 条件')}
            onClick={() => { if (previewSql) void copyToClipboard(previewSql, t('已复制到剪贴板')) }}>
            <Icon name="copy" size={14} />
          </button>
        </div>}

        <div className="flt-actions">
          <button className="flt-mini" disabled={activeCond <= 0} title={t('上移准则')} onClick={() => moveCond(-1)}>↑</button>
          <button className="flt-mini" disabled={activeCond >= conds.length - 1} title={t('下移准则')} onClick={() => moveCond(1)}>↓</button>
          <button className="flt-apply" onClick={applyConds}><Icon name="check" size={14} color="var(--green)" />{t('应用')}</button>
          <span className="flt-status">{filterDirty ? t('已编辑准则') : applied.length ? t('共 {n} 条准则', { n: applied.length }) : ''}</span>
          <div style={{ flex: 1 }} />
          {isMongo && <button className={`flt-link ${mongoMode ? 'on' : ''}`} onClick={() => setMongoMode(v => !v)}>{t('JSON 筛选')}</button>}
          {!!applied.length && <button className="flt-link" onClick={clearConds}>{t('清除筛选')}</button>}
        </div>
        <div className="flt-resizer" title={t('拖拽调整筛选面板高度（方向键调整）')}
          role="separator" aria-orientation="horizontal" aria-label={t('调整筛选面板高度')}
          aria-valuemin={FILTER_H_MIN}
          aria-valuemax={Math.max(FILTER_H_MIN, (filterRef.current?.parentElement?.getBoundingClientRect().height || 640) - 120)}
          aria-valuenow={Math.round(Math.max(FILTER_H_MIN, filterH ?? FILTER_H_DEFAULT))} tabIndex={0}
          onKeyDown={e => {
            const step = e.shiftKey ? 32 : 8
            const host = filterRef.current?.parentElement?.getBoundingClientRect().height || 640
            const max = Math.max(FILTER_H_MIN, host - 120)
            const cur = Math.max(FILTER_H_MIN, filterH ?? FILTER_H_DEFAULT)
            let h: number | null = null
            if (e.key === 'ArrowUp') h = cur - step
            else if (e.key === 'ArrowDown') h = cur + step
            else if (e.key === 'Home') h = FILTER_H_MIN
            else if (e.key === 'End') h = max
            if (h === null) return
            e.preventDefault()
            setFilterH(Math.round(Math.max(FILTER_H_MIN, Math.min(max, h))))
          }}
          onPointerDown={onRezDown} onPointerMove={onRezMove} onPointerUp={onRezUp} onPointerCancel={onRezUp} />
      </div>}

      {mongoMode && <div className="tdata-filter">
        <input className="input" style={{ flex: 1, fontFamily: 'var(--mono)' }} placeholder={'{"status": "active"}'} value={mongoFilter} onChange={e => setMongoFilter(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void (async () => { if (await confirmDiscardStaged(t('应用筛选'))) { setPage(1); void load() } })() }} />
        <button className="btn primary" onClick={() => void (async () => { if (await confirmDiscardStaged(t('应用筛选'))) { setPage(1); void load() } })()}>{t('应用')}</button>
      </div>}

      {error && <div className="msg err" style={{ margin: '8px 10px' }}><b>{t('加载失败：')}</b>{error}</div>}

      <div className="tdata-grid-wrap" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {data && view === 'grid' && <DataGrid columns={data.columns} rows={data.rows} ctx={{ connId, database, table }}
          stageEdits virtual
          total={data.total} totalEstimated={data.totalEstimated} provenEmptyPage={provenEmptyPage} page={page} pageSize={pageSize} sorts={sorts}
          filterFields={filteredFields}
          view="grid" onView={v => setView(v)} bottomSlot={cellViewer}
          onActiveCell={c => setActive(c)}
          onExport={fmt => void exportTable(fmt)}
          onPendingCount={setGridPending}
          onPage={p => { setPage(p); setFormRow(0) }} onSortsChange={next => { setSorts(next); setPage(1) }} onChanged={() => { setProvenEmptyPage(null); void load() }}
          onRowsCommitted={(rows, totalDelta) => { setProvenEmptyPage(null); setData(prev => prev
            ? { ...prev, rows, rowCount: rows.length, total: Math.max(0, prev.total + totalDelta) }
            : prev) }}
          onSeamlessRefresh={() => void load(undefined, true)}
          onCellPatched={(ri, col, v) => {
            // 同一 rows 数组原地换行对象：引用不变，网格不重置选中/滚动
            if (!data?.rows[ri]) return
            data.rows[ri] = { ...data.rows[ri], [col]: v }
            setData({ ...data })
          }} />}

        {data && view === 'tree' && <DocTreeView rows={data.rows} />}

        {data && view === 'form' && <div className="form-view">
          <div className="form-view-body">
            {!current && <EmptyState icon="table" title={t('暂无数据')}
              hint={t('这张表还没有记录，或当前筛选没有结果；可切回网格新建行或清除筛选')}
              actionLabel={t('切回网格视图')} onAction={() => setView('grid')} />}
            {current && columns.map(c => {
              const v = current[c]
              const isNull = v === null || v === undefined
              const val = formDraft[c] ?? ''
              const multi = val.length > 80 || val.includes('\n')
              return <div className="form-field" key={c}>
                <div className="ff-label" title={c}>
                  {c}{tm?.primaryKeys?.includes(c) ? <Icon name="key" size={10} color="var(--amber)" /> : null}
                </div>
                <div className={`ff-box ${formDirtyCols.includes(c) ? 'dirty' : ''}`}>
                  {multi
                    ? <textarea className="ff-input mono" rows={Math.min(6, Math.max(2, val.split('\n').length))} value={val} readOnly={!editable || lockedField(c)}
                      title={t('修改先暂存，点底部「应用」才写库；Esc 还原此字段')}
                      onChange={e => setFormDraft(d => ({ ...d, [c]: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Escape') setFormDraft(d => ({ ...d, [c]: oldTextOf(c) })) }} />
                    : <input className={`ff-input ${isNull ? 'null' : ''}`} value={isNull && val === '' ? '' : val} placeholder={isNull ? 'NULL' : ''} readOnly={!editable || lockedField(c)}
                      title={t('修改先暂存，点底部「应用」才写库；Esc 还原此字段')}
                      onChange={e => setFormDraft(d => ({ ...d, [c]: e.target.value }))}
                      onKeyDown={e => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                        else if (e.key === 'Escape') setFormDraft(d => ({ ...d, [c]: oldTextOf(c) }))
                      }} />}
                </div>
              </div>
            })}
          </div>
          {/* 表单视图底部栏：记录操作 + 导航 + 视图切换 */}
          <div className="rec-nav">
            <button className="btn ghost icon" title={t('添加记录 ＋')} onClick={() => void addRecord()}><Icon name="plus" size={17} /></button>
            <button className="btn ghost icon" title={t('删除记录 −')} disabled={!current} onClick={() => void deleteRecord()}><Icon name="minusCircle" size={17} /></button>
            <button className="btn ghost icon" title={t('刷新 ⟳')} onClick={async () => { if (await confirmDiscardStaged(t('刷新'))) { setProvenEmptyPage(null); void load() } }}><Icon name="refresh" size={17} /></button>
            <span className="mtb-sep" />
            {formDirtyCols.length > 0 && <span className="rec-pending">{t('已暂存 {n} 处', { n: formDirtyCols.length })}</span>}
            <button className={`btn ghost icon${formDirtyCols.length ? ' armed' : ''}`} disabled={!formDirtyCols.length} title={t('应用 ✓')} onClick={() => void applyForm()}><Icon name="check" size={17} strokeWidth={3.2} /></button>
            <button className={`btn ghost icon${formDirtyCols.length ? ' armed' : ''}`} disabled={!formDirtyCols.length} title={t('取消 ✕')} onClick={cancelForm}><Icon name="close" size={16} strokeWidth={3} /></button>
            <span className="form-stage-hint">{formDirtyCols.length ? t('失焦只暂存，点 ✓ 应用才写库') : t('修改字段后先暂存，点 ✓ 应用才写库')}</span>
            <span className="mtb-sep" />
            <button className="btn ghost icon" disabled={page <= 1 && safeIndex === 0} onClick={async () => { if (safeIndex === 0 && page > 1) { if (await confirmDiscardStaged(t('切换记录'))) { setPage(p => p - 1); setFormRow(pageSize - 1) } } else void formNav(-1) }} title={t('上一条记录')}>◀</button>
            <span className="rec-pos" title={data?.totalEstimated ? t('总行数为估算值，与实际行数可能有偏差') : undefined}>{t('第 {i} 条记录（共 {n} 条）', { i: (firstOfPage + safeIndex).toLocaleString(), n: data?.totalEstimated ? t('约 {n}', { n: total.toLocaleString() }) : total.toLocaleString() })}</span>
            <button className="btn ghost icon" disabled={!paging.canNext && safeIndex >= rows.length - 1} onClick={() => void formNav(1)} title={t('下一条记录')}>▶</button>
            <span className="rec-pages">{t('第 {p} / {pages} 页', { p: page, pages: totalPages })}</span>
            <div style={{ flex: 1 }} />
            <button className="btn ghost icon" disabled={page <= 1} onClick={async () => { if (await confirmDiscardStaged(t('切换记录'))) { setPage(1); setFormRow(0) } }} title={t('首记录')}>⏮</button>
            <button className="btn ghost icon" disabled={!paging.canLast} onClick={async () => { if (await confirmDiscardStaged(t('切换记录'))) { setPage(paging.lastPage); setFormRow(0) } }} title={t('末记录')}>⏭</button>
            {viewToggle}
          </div>
        </div>}
        {/* 慢加载中央浮层（DBX 式）：取数过 300ms 显示 spinner+耗时+停止执行 */}
        <BusyOverlay active={loading} onCancel={cancelLoad} />
      </div>

      {/* 单元格查看器已作为 bottomSlot 渲染在网格与底栏之间 */}

      {fmtMenu && <ContextMenu x={fmtMenu.x} y={fmtMenu.y} items={fmtItems()} onClose={() => setFmtMenu(null)} />}
      {/* 排序面板：多字段，行顺序即优先级 */}
      {sortOpen && <div className="sort-pop" ref={sortPopRef} style={{ left: sortPos.x, top: sortPos.y }}>
        <div className="sort-rows">
          {!sorts.length && <div className="sort-empty">{t('尚未设置排序字段')}</div>}
          {sorts.map((s, i) => {
            const usedByOthers = new Set(sorts.filter((_, k) => k !== i).map(x => x.field))
            return <div className="sort-row" key={`${s.field}-${i}`}>
              <span className="sort-idx">{i + 1}</span>
              <select className="sort-sel sort-field" value={s.field} onChange={e => patchSort(i, { field: e.target.value })}>
                {sortFieldOptions().filter(c => c === s.field || !usedByOthers.has(c)).map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <select className="sort-sel order" value={s.order} onChange={e => patchSort(i, { order: e.target.value as 'asc' | 'desc' })}>
                <option value="asc">{t('升序')}</option>
                <option value="desc">{t('降序')}</option>
              </select>
              <button className="sort-mini" disabled={i === 0} title={t('上移')} onClick={() => moveSort(i, -1)}>↑</button>
              <button className="sort-mini" disabled={i === sorts.length - 1} title={t('下移')} onClick={() => moveSort(i, 1)}>↓</button>
              <button className="sort-mini danger" title={t('移除')} onClick={() => removeSort(i)}><Icon name="close" size={11} /></button>
            </div>
          })}
        </div>
        <div className="sort-foot">
          <button className="btn ghost" disabled={sorts.length >= sortFieldOptions().length || !sortFieldOptions().length} onClick={addSort}>{t('＋ 添加字段')}</button>
          <div style={{ flex: 1 }} />
          <button className="btn ghost" disabled={!sorts.length} onClick={() => { setSorts([]); setPage(1) }}>{t('移除全部')}</button>
        </div>
      </div>}
     </div>
     {propsOpen && <TablePropertiesPanel connId={connId} database={database} table={table}
       closing={propsClosing} onClose={() => setPropsPanel(false)} />}
    </div>
  )

  async function exportTable(picked?: AnyExportFormat) {
    // 先选格式再进保存框（默认上次选择），不再直达保存框默认 xlsx
    const chosen = picked || lastExportFormat(['xlsx', 'csv', 'json', 'xml', 'tsv', 'sql', 'markdown'])
    const allFilters = [
      { name: tPlain('Excel 工作簿'), extensions: ['xlsx'] }, { name: 'CSV', extensions: ['csv'] },
      { name: 'JSON', extensions: ['json'] }, { name: 'XML', extensions: ['xml'] }, { name: 'TSV', extensions: ['tsv'] },
      { name: 'INSERT SQL', extensions: ['sql'] }, { name: 'Markdown', extensions: ['md'] }
    ]
    // 所选格式的过滤器放第一位，保存框默认按它过滤/补扩展名
    const filters = [...allFilters].sort((a, b) =>
      (b.extensions[0] === exportExt(chosen) ? 1 : 0) - (a.extensions[0] === exportExt(chosen) ? 1 : 0))
    const path = await window.api.file.savePath(`${table}.${exportExt(chosen)}`, filters)
    if (!path) return
    const lower = path.toLowerCase()
    const format = lower.endsWith('.csv') ? 'csv' : lower.endsWith('.json') ? 'json' : lower.endsWith('.xml') ? 'xml'
      : lower.endsWith('.tsv') ? 'tsv' : lower.endsWith('.sql') ? 'sql' : lower.endsWith('.md') ? 'markdown' : 'xlsx'
    rememberExportFormat(format as AnyExportFormat)
    const r = await window.api.job.start({
      kind: 'export', name: tPlain('导出 {table}', { table }), sourceConnId: connId, sourceDatabase: database, sourceTable: table, filePath: path, format
    })
    toast(tPlain('导出任务已启动（{id}）', { id: r }), 'info')
  }
}

/**
 * 把筛选准则渲染成可读的 WHERE 片段（仅用于状态栏回显 SQL，底部语句栏一致）。
 * 真正的参数化 SQL 由主进程按数据库方言生成；这里复用同一套括号树，保证括号位置一致。
 */
function condsToSql(conds: FilterCondition[], q: (s: string) => string, backslashEscapes = false): string {
  const sql = treeToSql(buildFilterTree(conds), {
    quote: q,
    like: 'LIKE',
    // U-05：预览字面量与执行绑定值一致（MySQL 反斜杠双写，ESCAPE '!' 各方言同形）
    value: (v: any) => filterValuePreviewLiteral(v, backslashEscapes)
  })
  return sql ? ' WHERE ' + sql : ''
}
