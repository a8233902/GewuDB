import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { useStore, tableKey } from '../store/useStore'
import { useI18n } from '../i18n'
import { confirmOk } from './ConfirmDialog'
import { getFocusArea, setFocusArea } from '../utils/uiFocus'
import { copyToClipboard } from '../utils/clipboard'
import type { SortKey } from '@shared/types'

type Props = {
  columns: string[]
  rows: Record<string, any>[]
  readOnly?: boolean
  /** 表数据模式下的上下文 */
  ctx?: { connId: string; database: string; table: string }
  total?: number
  page?: number
  pageSize?: number
  /** 多字段排序（数组顺序即优先级），表头按优先级显示 ↑/↓ 与序号 */
  sorts?: SortKey[]
  /** 已参与筛选的列（表头列名后显示漏斗，对齐 Navicat 的筛选标记） */
  filterFields?: string[]
  onPage?: (p: number) => void
  onSortsChange?: (s: SortKey[]) => void
  onChanged?: () => void
  /** 开启行虚拟滚动（大数据结果集用） */
  virtual?: boolean
  /** 复制为 SQL 时使用的表名 */
  tableName?: string
  /** 当前视图（网格/表单）——提供时底部栏显示视图切换图标 */
  view?: 'grid' | 'form'
  onView?: (v: 'grid' | 'form') => void
  /** 活动单元格变化（表格下方单元格查看器用） */
  onActiveCell?: (cell: { row: number; col: string } | null) => void
  /** 插在网格与底部记录栏之间的内容（Navicat 的单元格查看器就在这个位置） */
  bottomSlot?: React.ReactNode
  /** 列类型（列名 → 类型串）：查询结果没有表元数据时由外部直接提供，用于表头第二行 */
  columnTypeMap?: Record<string, string>
  /** 单元格写库成功后的回调（查询结果集就地更新，避免整段 SQL 重跑丢失滚动位置） */
  onCellPatched?: (row: number, col: string, value: any) => void
  /** 查询耗时（毫秒）：查询结果集底栏显示，对齐 DBX 的「行 · 列 · 耗时」 */
  durationMs?: number
  /** 查询结果：编辑先暂存，点「应用」才写库（对齐 Navicat / DBX 的提交模式） */
  stageEdits?: boolean
  /** 刷新回调（查询结果重跑产生该结果的 SQL） */
  onRefresh?: () => void
  /** 行号起始偏移：查询结果分页时让行号跨页连续（1、1001、2001…，与 Navicat 一致） */
  rowOffset?: number
  /** 隐藏内部「行 · 列 · 耗时」底栏（查询结果由外层画 Navicat 式底栏） */
  hideStatus?: boolean
  /** 暂存修改条数变化（外层底栏据此显示「应用 / 取消」） */
  onPendingCount?: (n: number) => void
  /** 表头只显示列名（Navicat 查询结果只有一行表头；表数据视图仍是「列名 + 类型」两行） */
  singleHeader?: boolean
  /** 暂存修改对应的 UPDATE 语句（Navicat 把已生成但未执行的 DML 显示在状态栏左侧） */
  onPendingSql?: (sql: string) => void
  /** 叠在网格左下角的浮层（Navicat 结果网格的 ＋ − ✓ ✕ 小工具条） */
  cornerSlot?: React.ReactNode
  /** 正处于编辑中且改过原文（外层小勾据此保持可点，避免焦点锁死） */
  onEditingDirty?: (dirty: boolean) => void
  /** 打开单元格查看器（工具栏「文本」按钮已去掉，改从这里进入） */
  onViewCell?: () => void
}

/** 默认行高，与 .dtable td 的 --grid-row-h（DBX 的 26px）保持一致，避免虚拟滚动首帧跳动 */
const ROW_H = 26
const VIRTUAL_THRESHOLD = 120
/** 虚拟滚动上下缓冲行数（越大越不容易滚出白屏，代价是每帧多渲染 OVERSCAN*2 行） */
const OVERSCAN = 8
/** 列宽拖拽的可调范围（对齐 Navicat：能压得很窄，也能拉到很宽） */
const COL_MIN_W = 48
const COL_MAX_W = 1200

function display(v: any, t: (k: string, p?: Record<string, string | number>) => string): { text: string; isNull: boolean } {
  if (v === null || v === undefined) return { text: 'NULL', isNull: true }
  if (v && typeof v === 'object' && (v as any).__binary) return { text: t('[二进制 {n} B]', { n: (v as any).size }), isNull: false }
  if (typeof v === 'object') return { text: JSON.stringify(v), isNull: false }
  return { text: String(v), isNull: false }
}

export function DataGrid({ columns, rows: sourceRows, readOnly, ctx, total, page = 1, pageSize = 100, sorts, filterFields, onPage, onSortsChange, onChanged, virtual, tableName, view, onView, onActiveCell, bottomSlot, columnTypeMap, onCellPatched, durationMs, stageEdits, onRefresh, rowOffset, hideStatus, onPendingCount, singleHeader, onPendingSql, cornerSlot, onEditingDirty, onViewCell }: Props) {
  const { settings, toast } = useStore()
  /** 本地显示行：暂存编辑先改这里，点「应用」才真正写库 */
  const [localRows, setLocalRows] = useState(sourceRows)
  useEffect(() => { setLocalRows(sourceRows) }, [sourceRows])
  const rows = localRows
  /** 单元格文本（null 显示空串，对象转 JSON）—— 查找与导出都要用，定义在最前面避免 TDZ */
  const cellText = (v: any) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
  const [pending, setPending] = useState<Record<string, { row: number; col: string; value: any }>>({})
  /** 暂存的新增行 / 删除行（查询结果集：＋ 加一行、− 删选中行，点 ✓ 一起写库，对齐 Navicat） */
  const [newRows, setNewRows] = useState<number[]>([])
  const [delRows, setDelRows] = useState<number[]>([])
  /**
   * 粘贴进来的「自增列原值」：key = `行:列`。
   * 粘贴时保留源行的 id 显示（与 Navicat 一样能看到完整一行），但提交时若用户没改过它，
   * 就跳过这一列交给数据库生成 —— 否则必然撞主键。改过则按用户的值插。
   */
  const [pastedAuto, setPastedAuto] = useState<Record<string, any>>({})
  const isNewRow = (i: number) => newRows.includes(i)
  // 行状态用 Set 查（滚动时每帧对每行做 includes 是 O(n²)，结果集大时纯属拖慢帧率）
  const newSet = useMemo(() => new Set(newRows), [newRows])
  const delSet = useMemo(() => new Set(delRows), [delRows])
  const pendingCount = Object.keys(pending).length + newRows.length + delRows.length
  useEffect(() => { onPendingCount?.(pendingCount) }, [pendingCount, onPendingCount])
  // 结果集重新加载（刷新/翻页）后，暂存的新增/删除行就没意义了
  useEffect(() => {
    setPending({}); setNewRows([]); setDelRows([]); setPastedAuto({})
    setSelectedRows([]); setSelectedCols([]); anchorRow.current = null; anchorCol.current = null
    setSelMode('cell')
  }, [sourceRows])
  const { t, m } = useI18n()
  /** initial 记录进入编辑前的原文，用于判断是否真的改过（NULL 单元格双击后直接回车不会被写成空串） */
  const [editing, setEditing] = useState<{ row: number; col: string; initial: string } | null>(null)
  const [draft, setDraft] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  /**
   * Navicat 式选择：Ctrl 点击可多选整行；点击表头选中整列（Ctrl 点击多列）。
   * `selected` 仍保留为「最后点击的那一行」，供原有行操作（− / 删除）直接复用。
   */
  const [selectedRows, setSelectedRows] = useState<number[]>([])
  const [selectedCols, setSelectedCols] = useState<string[]>([])
  /**
   * 选区模式（对齐 Navicat）：
   * cell = 点了某个单元格（复制走单元格）；row = 点行首选中整行（复制走整行）；
   * col = 点表头选中整列。没有这个标志时，点过单元格就永远抢不到整行复制。
   */
  const [selMode, setSelMode] = useState<'cell' | 'row' | 'col'>('cell')
  const anchorRow = useRef<number | null>(null)
  const anchorCol = useRef<string | null>(null)
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; col: string } | null>(null)
  const editingDirty = !!editing && draft !== editing.initial
  useEffect(() => { onEditingDirty?.(editingDirty) }, [editingDirty, onEditingDirty])
  const [range, setRange] = useState({ start: 0, end: 80 })
  const [rowH, setRowH] = useState(ROW_H)
  const [menu, setMenu] = useState<{ x: number; y: number; row: number; col: string } | null>(null)
  /** 最近一次点选的单元格：菜单命令（编辑 / 查询菜单）作用于它 */
  const [activeCell, setActiveCell] = useState<{ row: number; col: string } | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const [useRegex, setUseRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [hiddenCols, setHiddenCols] = useState<string[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  // 注意：hook 必须无条件调用（查询结果集的 ctx 会在运行后由无到有）
  const tmInCtx = useStore(s => (ctx ? s.tableMeta[tableKey(ctx.connId, ctx.database, ctx.table)] : undefined))
  const tm = ctx ? tmInCtx : undefined
  const columnTypes = useMemo(() => {
    const map: Record<string, string> = { ...(columnTypeMap || {}) }
    tm?.columns.forEach(c => { map[c.name] = c.type })
    return map
  }, [tm, columnTypeMap])

  /**
   * 结果集列：空表（0 行）时后端不给列元数据，`columns` 会是空数组
   * → 表头空白、粘贴也无处落。用表结构的列名补一份。
   */
  const baseColumns = useMemo(
    () => (columns.length ? columns : (tm?.columns?.map(c => c.name) || [])),
    [columns, tm]
  )
  const visibleColumns = hiddenCols.length ? baseColumns.filter(c => !hiddenCols.includes(c)) : baseColumns
  /** 自增列：粘贴/新增时可以不写，交给数据库生成（否则「复制一行再插一条」必撞主键） */
  const autoIncr = useMemo(
    () => new Set((tm?.columns || []).filter(c => c.autoIncrement).map(c => c.name)),
    [tm]
  )
  const colKey = visibleColumns.join('\u0000')
  /**
   * 列宽：按「表头 + 前 60 行内容」估算，夹在 80–320px 之间。
   * 之前不设宽度，60 列的表会被浏览器均分到 20 多像素，GUID / 时间列全成省略号；
   * 现在给出最小宽度后表格自然横向滚动，与 Navicat 一致。
   */
  const colWidths = useMemo(() => {
    const w: Record<string, number> = {}
    const sample = Math.min(rows.length, 60)
    for (const c of visibleColumns) {
      // 等宽 13px 字符约 7.3px，加左右各 12px 内边距 + 排序/筛选图标余量
      let chars = c.length + 2
      for (let i = 0; i < sample; i++) {
        const v = rows[i]?.[c]
        if (v === null || v === undefined) continue
        const len = typeof v === 'object' ? 24 : String(v).length
        if (len > chars) chars = len
        if (chars >= 40) break
      }
      w[c] = Math.max(80, Math.min(320, Math.round(chars * 7.3) + 30))
    }
    return w
  }, [colKey, rows])
  /**
   * 手动列宽（列名 → px）：拖动表头右边界或双击自适应后记在这里，覆盖上面的自动估算。
   * 换一个结果集（列集变化）就清空 —— 否则上一份结果的宽度会串到同名列上。
   */
  const [userWidths, setUserWidths] = useState<Record<string, number>>({})
  const baseColKey = baseColumns.join('\u0000')
  useEffect(() => { setUserWidths({}) }, [baseColKey])
  useEffect(() => () => document.body.classList.remove('col-resizing'), [])
  const finalWidths = useMemo(() => ({ ...colWidths, ...userWidths }), [colWidths, userWidths])
  /**
   * 拖拽列右边界调宽（Navicat 式）。
   * 只改这一列：其它列的宽度保持不动，表格总宽随之变化，超出容器就横向滚动。
   */
  const startResize = (col: string, e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation()
    const startX = e.clientX
    const startW = finalWidths[col] ?? 120
    const onMove = (ev: MouseEvent) => {
      const w = Math.max(COL_MIN_W, Math.min(COL_MAX_W, Math.round(startW + ev.clientX - startX)))
      setUserWidths(prev => (prev[col] === w ? prev : { ...prev, [col]: w }))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('col-resizing')
    }
    document.body.classList.add('col-resizing')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  /** 双击列右边界：按该列内容最长值自适应宽度（Navicat 同款） */
  const autoFitCol = (col: string, e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation()
    let chars = col.length + 2
    const probe = Math.min(rows.length, 300)
    for (let i = 0; i < probe; i++) {
      const v = rows[i]?.[col]
      if (v === null || v === undefined) continue
      const len = typeof v === 'object' ? 24 : String(v).length
      if (len > chars) chars = len
      if (chars >= 80) break
    }
    const w = Math.max(COL_MIN_W, Math.min(COL_MAX_W, Math.round(chars * 7.3) + 34))
    setUserWidths(prev => ({ ...prev, [col]: w }))
  }
  /**
   * 暂存修改 → 生成一条 UPDATE（只用于显示，不会执行）。
   * Navicat 在状态栏左侧直接显示这条「还没跑」的 DML，让用户看清要写什么。
   */
  useEffect(() => {
    if (!onPendingSql) return
    // 正在编辑且已改过原文时也要显示待执行的 UPDATE：小勾此时必须可点，状态栏同步跟上
    const cells = Object.values(pending)
    const liveCells = editingDirty && editing && !isNewRow(editing.row) && !delRows.includes(editing.row)
      ? [...cells, { row: editing.row, col: editing.col, value: draft === 'NULL' ? null : draft }]
      : cells
    if (!ctx) { onPendingSql(''); return }
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : columns.slice(0, 1)
    const q = (n: string) => `\`${n.replace(/`/g, '``')}\``
    const lit = (v: any) => v === null || v === undefined ? 'NULL'
      : typeof v === 'number' ? String(v)
        : typeof v === 'boolean' ? (v ? '1' : '0')
          : typeof v === 'object' ? `'${JSON.stringify(v).replace(/'/g, "''")}'`
            : `'${String(v).replace(/'/g, "''")}'`
    // 删除优先显示（最有破坏性的一条），其次新增，最后才是改值
    if (delRows.length) {
      const idx = delRows[delRows.length - 1]
      const row = (sourceRows[idx] || {}) as Record<string, any>
      const where = pks.map(k => `${q(k)} = ${lit(row[k])}`).join(' AND ')
      onPendingSql(`DELETE FROM ${q(ctx.database)}.${q(ctx.table)} WHERE ${where}`)
      return
    }
    if (newRows.length) {
      const idx = newRows[newRows.length - 1]
      const row = (localRows[idx] || {}) as Record<string, any>
      const cols = columns.filter(c => row[c] !== null && row[c] !== undefined)
      onPendingSql(cols.length
        ? `INSERT INTO ${q(ctx.database)}.${q(ctx.table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(c => lit(row[c])).join(', ')})`
        : `INSERT INTO ${q(ctx.database)}.${q(ctx.table)} (…) VALUES (…)`)
      return
    }
    if (!liveCells.length) { onPendingSql(''); return }
    const last = liveCells[liveCells.length - 1]
    const row = rows[last.row] || {}
    const where = pks.map(k => `${q(k)} = ${lit(row[k])}`).join(' AND ')
    onPendingSql(`UPDATE ${q(ctx.database)}.${q(ctx.table)} SET ${q(last.col)} = ${lit(last.value)} WHERE ${where}`)
    // rows / columns 变化时也重算（换页后行号含义变了）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, rows, columns, ctx?.table, ctx?.database, newRows, delRows, editingDirty, editing, draft])

  /** 行号基准：查询结果分页时由外层给出（跨页连续），表数据视图按页码推算 */
  const baseOffset = rowOffset ?? (total != null ? (page - 1) * pageSize : 0)
  /**
   * 数值列右对齐（DBX 按列类型判断）。
   * 查询结果没有列类型元数据，退化成「按数据推断」：整列非空值都是数字才算数值列，
   * 否则字符串型 ID、日期这些会被误当数字右对齐。
   */
  const inferredNum = useMemo(() => {
    const out = new Set<string>()
    const probe = Math.min(rows.length, 60)
    for (const c of visibleColumns) {
      if (columnTypes[c]) continue
      let seen = 0
      let numeric = true
      for (let i = 0; i < probe; i++) {
        const v = rows[i]?.[c]
        if (v === null || v === undefined) continue
        seen++
        if (typeof v !== 'number') { numeric = false; break }
      }
      if (seen > 0 && numeric) out.add(c)
    }
    return out
  }, [visibleColumns, rows, columnTypes])
  /** 数值列集合：按列算一次，别在单元格里跑正则（30 列 × 50 行 = 每帧 1500 次正则） */
  const numCols = useMemo(() => {
    const out = new Set<string>(inferredNum)
    for (const c of visibleColumns) {
      const ty = columnTypes[c]
      if (ty && /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|year|money|smallmoney)/i.test(ty)) out.add(c)
    }
    return out
  }, [visibleColumns, columnTypes, inferredNum])
  const isNumericCol = (c: string) => numCols.has(c)
  const useVirtual = !!virtual && rows.length > VIRTUAL_THRESHOLD
  const visible = useVirtual ? rows.slice(range.start, range.end) : rows
  const colSpan = visibleColumns.length + (settings.showRowNumbers ? 1 : 0)

  /* —— Navicat 式选择模型：整行多选 / 整列选择 / Ctrl+C 复制所选 —— */
  const isRowSelected = (i: number) => selectedRows.includes(i)
  const selectedRowList = () => (selectedRows.length
    ? selectedRows.slice().sort((a, b) => a - b)
    : selected != null ? [selected] : activeCell ? [activeCell.row] : [])
  /** 点行首（行号列）→ 选中整行；Ctrl 加选、Shift 连选（与 Navicat 一致） */
  const clickRowNum = (i: number, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) {
      setSelectedRows(prev => prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i])
      setSelected(i); anchorRow.current = i
    } else if (e.shiftKey && anchorRow.current != null) {
      const a = anchorRow.current
      const [lo, hi] = [Math.min(a, i), Math.max(a, i)]
      setSelectedRows(Array.from({ length: hi - lo + 1 }, (_, k) => lo + k))
      setSelected(i)
    } else {
      setSelectedRows([i]); setSelected(i); anchorRow.current = i
    }
    // 整行模式下没有「当前单元格」，否则 Ctrl+C 会退化成复制某一格
    setSelectedCols([]); anchorCol.current = null
    setActiveCell(null); onActiveCell?.(null)
    setSelMode('row')
  }
  /** 点行内单元格：只高亮这一行，单元格选择由 td 的 onClick 负责 */
  const clickRow = (i: number, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) {
      setSelectedRows(prev => prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i])
      setSelected(i); anchorRow.current = i; setSelMode('row')
    } else if (e.shiftKey && anchorRow.current != null) {
      const a = anchorRow.current
      const [lo, hi] = [Math.min(a, i), Math.max(a, i)]
      setSelectedRows(Array.from({ length: hi - lo + 1 }, (_, k) => lo + k))
      setSelected(i); setSelMode('row')
    } else {
      setSelectedRows([]); setSelected(i); anchorRow.current = i
    }
    setSelectedCols([]); anchorCol.current = null
  }
  const clickHeader = (c: string, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) {
      setSelectedCols(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c])
      anchorCol.current = c
    } else if (e.shiftKey && anchorCol.current != null && visibleColumns.includes(anchorCol.current)) {
      const a = visibleColumns.indexOf(anchorCol.current), b = visibleColumns.indexOf(c)
      const [lo, hi] = [Math.min(a, b), Math.max(a, b)]
      setSelectedCols(visibleColumns.slice(lo, hi + 1))
    } else {
      setSelectedCols([c]); anchorCol.current = c
    }
    setSelectedRows([]); setSelected(null); setActiveCell(null); onActiveCell?.(null)
    setSelMode('col')
  }
  const copySelection = () => {
    const cols = selectedCols.filter(c => visibleColumns.includes(c))
    if (cols.length) {
      void copy(rows.map(r => cols.map(c => cellText(r[c])).join('\t')).join('\n'), t('已复制 {n} 列', { n: cols.length }))
      return
    }
    const idxs = selectedRowList()
    if (idxs.length > 1) {
      void copy(idxs.map(i => columns.map(c => cellText(rows[i]?.[c])).join('\t')).join('\n'), t('已复制 {n} 行', { n: idxs.length }))
      return
    }
    // 行首选中的整行优先于 activeCell（否则点过单元格后永远只复制一格）
    if (selMode === 'row' && idxs.length === 1 && rows[idxs[0]]) {
      void copy(columns.map(c => cellText(rows[idxs[0]][c])).join('\t'), t('已复制整行'))
      return
    }
    if (activeCell && rows[activeCell.row]) {
      void copy(cellText(rows[activeCell.row][activeCell.col]), t('已复制单元格'))
      return
    }
    if (selected != null && rows[selected]) {
      void copy(columns.map(c => cellText(rows[selected][c])).join('\t'), t('已复制整行'))
      return
    }
    toast(t('请先选择单元格或列'), 'info')
  }
  /** 右键单元格：菜单里的动作作用于该格；落在整行选区之外时退回单元格模式 */
  const openCellMenu = (row: number, col: string, e: React.MouseEvent) => {
    e.preventDefault()
    setActiveCell({ row, col }); onActiveCell?.({ row, col })
    if (selMode === 'row' && !selectedRows.includes(row)) {
      setSelectedRows([]); setSelected(row); setSelMode('cell')
    }
    setMenu({ x: e.clientX, y: e.clientY, row, col })
  }
  /** Ctrl+C：焦点在网格里时复制当前列 / 多选行 / 单元格（编辑器内由 CodeMirror 自己处理） */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'c') return
      const el = scrollRef.current
      if (!el || el.offsetParent === null) return
      const pane = el.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')) return
      // 最后一次点击在对象树里 → 这是「复制表 / 复制限定名」，别抢成复制单元格
      if (getFocusArea() === 'tree') return
      // 用户在单元格里拖选了文字：交给浏览器原生复制，只复制选中的片段。
      // 否则下面 preventDefault 会把整格（几千字符的 JSON）塞进剪贴板，看起来就像「选中的没复制上」。
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.toString().trim() && el.contains(sel.anchorNode)) return
      if (!selectedCols.length && !selectedRows.length && selected == null && !activeCell) return
      e.preventDefault(); e.stopPropagation()
      copySelection()
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  })
  /**
   * Ctrl+V：粘贴整行 / 多行（Navicat 式）。
   * 有活动单元格 → 从该格向右下展开；行号模式 → 从该行第 1 列开始；
   * 什么都没选 → 追加到结果集末尾。焦点在侧栏 / 输入框里不拦截，树里粘表不受影响。
   */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'v') return
      if (readOnly || !ctx) return
      const el = scrollRef.current
      if (!el || el.offsetParent === null) return
      const pane = el.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')) return
      // 最后一次点击在对象树里 → 这组 C/V 属于树（粘表），让 Sidebar 处理
      if (getFocusArea() === 'tree' || e.defaultPrevented) return
      const rowAt = activeCell ? activeCell.row : (selMode === 'row' ? (selectedRowList()[0] ?? null) : selected)
      const colAt = activeCell && selMode === 'cell' ? activeCell.col : (visibleColumns[0] || baseColumns[0])
      const rowIdx = rowAt == null ? rows.length : rowAt
      e.preventDefault()
      // 抢占后别再让 Sidebar 的冒泡监听看到：否则「网格里粘数据」还会顺带弹「复制表为」
      e.stopPropagation()
      void pasteInto(rowIdx, colAt)
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  })
  /**
   * 滚动时只重算可视窗口。
   * 两个要点：
   * 1. 窗口没变就把 prev 原样返回，React 走 bail-out，不触发重渲染；
   * 2. 上下缓冲行统一到 OVERSCAN*2，少渲染一半单元格。
   */
  const recompute = useCallback(() => {
    if (!useVirtual) return
    const el = scrollRef.current
    if (!el) return
    const start = Math.max(0, Math.floor(el.scrollTop / rowH) - OVERSCAN)
    const count = Math.ceil(el.clientHeight / rowH) + OVERSCAN * 2
    const end = Math.min(rows.length, start + count)
    setRange(prev => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [useVirtual, rowH, rows.length])

  // 实测行高，保证虚拟滚动的占位高度与真实渲染一致
  useEffect(() => {
    if (!useVirtual) return
    const tr = scrollRef.current?.querySelector('tbody tr:not([aria-hidden])') as HTMLElement | null
    const h = tr?.getBoundingClientRect().height
    if (h && Math.abs(h - rowH) > 0.5) setRowH(h)
  }, [rows, useVirtual, columns.length, rowH])

  useEffect(() => { recompute() }, [recompute])
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !useVirtual) return
    // 同步监听（不套 rAF：窗口被遮挡时 rAF 会被节流/停跑，虚拟滚动就停在旧窗口），
    // 靠 recompute 里的区间比较 bail-out 抑制多余渲染
    el.addEventListener('scroll', recompute, { passive: true })
    return () => el.removeEventListener('scroll', recompute)
  }, [useVirtual, recompute])

  /** 菜单命令（编辑 / 查询 / 文件菜单）作用于当前活动标签页里的网格 */
  useEffect(() => {
    const handler = (ev: Event) => {
      const pane = scrollRef.current?.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const d = (ev as CustomEvent).detail || {}
      const cell = activeCell || (selected != null ? { row: selected, col: visibleColumns[0] } : null)
      const row = cell ? rows[cell.row] : null
      switch (d.op) {
        case 'copy':
          copySelection()
          break
        case 'copyAs': {
          const fmt = d.format as string
          const idxs = selectedRowList()
          const picked = idxs.length ? idxs.map(i => rows[i]).filter(Boolean)
            : cell && row ? [row] : []
          if (!picked.length && !selectedCols.length) { toast(t('请先在网格中选中单元格'), 'err'); break }
          if (fmt === 'tab') {
            if (selectedCols.length) {
              const cols = selectedCols.filter(c => visibleColumns.includes(c))
              void copy(rows.map(r => cols.map(c => cellText(r[c])).join('\t')).join('\n'), t('已复制 {n} 列', { n: cols.length }))
            } else void copy(picked.map(r => columns.map(c => cellText(r[c])).join('\t')).join('\n'), t('已复制'))
          }
          else if (fmt === 'csv') {
            const body = [columns.join(','), ...picked.map(r => columns.map(c => {
              const s = cellText(r[c]); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
            }).join(','))].join('\n')
            void copy(body, t('已复制 CSV'))
          }
          else if (fmt === 'json') void copy(picked.length === 1 ? JSON.stringify(picked[0], null, 2) : JSON.stringify(picked, null, 2), t('已复制 JSON'))
          else void copy(picked.map(r => rowAsInsert(r)).join('\n'), t('已复制 INSERT 语句'))
          break
        }
        case 'setValue':
          if (cell) void setCell(cell.row, cell.col, d.kind === 'null' ? null : '')
          break
        case 'delete':
          if (cell) { if (stageEdits) deleteStagedRow(cell.row); else void deleteRow(cell.row) }
          break
        case 'addRow':
          addStagedRow()
          break
        case 'deleteRow':
          if (stageEdits) deleteStagedRow(); else void deleteSelected()
          break
        case 'paste':
          if (cell) void pasteInto(cell.row, cell.col)
          break
        case 'saveData':
          onChanged?.()
          toast(t('已保存数据'), 'ok')
          break
        case 'applyPending':
          void applyPending()
          break
        case 'cancelPending':
          cancelPending()
          break
        case 'gotoRecord': {
          const idx = Math.max(0, Math.min(rows.length - 1, Number(d.index) - 1))
          setSelected(idx)
          if (useVirtual && scrollRef.current) scrollRef.current.scrollTop = Math.max(0, idx * rowH - 60)
          break
        }
        case 'exportResult':
          exportAll((d.format || 'csv') as 'csv' | 'json' | 'sql')
          break
        case 'find': case 'findReplace':
          // 工具栏按钮已去掉：Ctrl+F 在结果集上按才打开这条查找条
          setFindOpen(true)
          break
        default:
          break
      }
    }
    window.addEventListener('gewudb:grid-op', handler as EventListener)
    return () => window.removeEventListener('gewudb:grid-op', handler as EventListener)
  })

  const commit = async () => {
    const cell = editing
    setEditing(null)
    if (!cell || !ctx || readOnly) return
    const { row, col, initial } = cell
    if (draft === initial) return
    const value = draft === 'NULL' ? null : draft
    // ObjectId 是文档身份，`$set` 时会被主进程剔掉，暂存了也提交不了；直接说清楚，别让它进待应用队列
    if (/ObjectId/.test(columnTypes[col] || '')) {
      toast(t('_id 由数据库生成，不支持修改'), 'info')
      return
    }
    // 新增行无论哪种编辑模式都只在本地暂存：整行在点 ✓ 时拼成一条 INSERT
    if (isNewRow(row)) {
      setLocalRows(prev => prev.map((r, i) => i === row ? { ...r, [col]: value } : r))
      return
    }
    // 表数据 / 查询结果统一走「暂存 → 应用」模式（Navicat）：回车只标洋红，点 ✓ 才写库。
    // 不做 toast —— Navicat 的反馈就是洋红单元格 + 底栏「已暂存 N 处」。
    if (stageEdits) {
      setPending(prev => ({ ...prev, [`${row}:${col}`]: { row, col, value } }))
      setLocalRows(prev => prev.map((r, i) => i === row ? { ...r, [col]: value } : r))
      return
    }
    const key: any = {}
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : columns.slice(0, 1)
    for (const k of pks) key[k] = rows[row][k]
    const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, { [col]: value })
    if (res.ok) { toast(m(res.message), 'ok'); onCellPatched?.(row, col, value); onChanged?.() }
    else toast(m(res.message), 'err')
  }

  /**
   * 把正在编辑的单元格一并纳入本次提交。
   * Navicat 的 ✓ 在单元格仍处于编辑态时就可点；此前按钮按 pendingCount 禁用，
   * 而输入框失焦才会暂存，点禁用按钮既不会失焦也不会提交 —— 焦点被锁死。
   */
  const flushEditing = () => {
    if (!editingDirty || !editing) return Object.values(pending)
    const { row, col } = editing
    const value = draft === 'NULL' ? null : draft
    const next = { ...pending, [`${row}:${col}`]: { row, col, value } }
    if (!isNewRow(row) && !delRows.includes(row)) {
      setLocalRows(prev => prev.map((r, i) => i === row ? { ...r, [col]: value } : r))
    }
    setEditing(null)
    return Object.values(next)
  }

  /** 应用所有暂存修改：先插新行，再改值，最后删行（对齐 Navicat 的 ＋ − ✓ ✕ 流程） */
  const applyPending = async () => {
    if (!ctx || readOnly) return
    const cells = flushEditing()
    if (!cells.length && !newRows.length && !delRows.length) { toast(t('没有待应用的修改'), 'info'); return }
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : baseColumns.slice(0, 1)
    // 无模式集合（MongoDB）不能按采样出的字段做 NOT NULL 校验：没填的字段本来就可以不存在
    const schemaless = tm?.kind === 'collection'
    // 提交前整体校验新增行：NOT NULL、无默认值、非自增的列必须填。
    // 只要有一条没填就先停下并聚焦到那一行 —— 避免「一半插进去一半失败」把用户填的数据冲掉。
    for (const idx of newRows) {
      if (schemaless) break
      const filled: Record<string, any> = {}
      // 空表时结果集没有列（columns 为空），必须按表结构（baseColumns）收集，否则新行永远被判成「没有任何字段」
      for (const c of baseColumns) {
        const v = localRows[idx]?.[c]
        if (v !== null && v !== undefined) filled[c] = v
      }
      const missing = (tm?.columns || []).find(c =>
        !c.nullable && !c.autoIncrement && c.defaultValue == null && !(c.name in filled))
      if (missing) {
        setSelected(idx)
        toast(t('{c} 不能为空，请先填写', { c: missing.name }), 'err')
        return
      }
    }
    let ok = 0, fail = 0, firstErr = '', autoSkipped = 0
    for (const idx of newRows) {
      // 留空的列不写进 INSERT —— 交给数据库默认值/NULL 规则，和 Navicat 新增记录的行为一致
      const values: Record<string, any> = {}
      for (const c of baseColumns) {
        const v = localRows[idx]?.[c]
        if (v !== null && v !== undefined) values[c] = v
      }
      // 粘贴带进来的自增列值：用户没改动过就跳过，交给数据库生成（否则复制一行必撞主键）
      for (const c of autoIncr) {
        if (!(c in values)) continue
        if (`${idx}:${c}` in pastedAuto && String(values[c]) === String(pastedAuto[`${idx}:${c}`])) {
          delete values[c]; autoSkipped++
        }
      }
      if (!Object.keys(values).length) { fail++; firstErr = firstErr || t('新增行没有任何字段'); continue }
      const res = await window.api.data.insert(ctx.connId, ctx.database, ctx.table, values)
      if (res.ok) ok++; else { fail++; firstErr = firstErr || res.message }
    }
    for (const c of cells) {
      if (newRows.includes(c.row) || delRows.includes(c.row)) continue
      const key: any = {}
      for (const k of pks) key[k] = rows[c.row]?.[k]
      const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, { [c.col]: c.value })
      if (res.ok) { ok++; onCellPatched?.(c.row, c.col, c.value) }
      else { fail++; firstErr = firstErr || res.message }
    }
    for (const idx of delRows) {
      const key: any = {}
      for (const k of pks) key[k] = sourceRows[idx]?.[k]
      const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
      if (res.ok) ok++; else { fail++; firstErr = firstErr || res.message }
    }
    setPending({}); setNewRows([]); setDelRows([]); setPastedAuto({})
    const tail = autoSkipped ? t('（{n} 个自增列由数据库生成）', { n: autoSkipped }) : ''
    toast(fail
      ? `${t('应用完成：成功 {ok} 处，失败 {fail} 处', { ok, fail })}${firstErr ? ` — ${firstErr.slice(0, 120)}` : ''}`
      : t('已应用 {n} 处修改', { n: ok }) + tail, fail ? 'err' : 'ok')
    if (onRefresh) onRefresh(); else onChanged?.()
  }

  /** 丢弃暂存修改，恢复原始值 */
  const cancelPending = () => {
    if (!pendingCount && !editingDirty) return
    setPending({}); setNewRows([]); setDelRows([]); setEditing(null); setPastedAuto({})
    setLocalRows(sourceRows)
    toast(t('已取消 {n} 处暂存修改', { n: pendingCount }), 'info')
  }

  /**
   * 有暂存修改时先确认：翻页 / 排序 / 刷新都会重新拉数据，未应用的改动会丢。
   * 暂存模式下这是唯一会让用户「白改一场」的入口，必须挡一下。
   */
  const confirmDiscard = async (action: string) => {
    if (!pendingCount && !editingDirty) return true
    return await confirmOk({
      tone: 'warning',
      message: t('有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？', { n: pendingCount + (editingDirty ? 1 : 0), action })
    })
  }
  /** 翻页 / 排序：先确认再走，避免暂存改动被新数据冲掉 */
  const goPage = async (p: number) => {
    if (typeof p !== 'number' || Number.isNaN(p)) return
    if (!(await confirmDiscard(t('翻页')))) return
    onPage?.(p)
  }
  /** 表头 ↕ 循环：未排序 → 升序 → 降序 → 取消该列（其余列顺序不变） */
  const goSort = async (field: string) => {
    if (!onSortsChange) return
    if (!(await confirmDiscard(t('重新排序')))) return
    const cur = sorts || []
    const hit = cur.find(s => s.field === field)
    const next = !hit
      ? [...cur, { field, order: 'asc' as const }]
      : hit.order === 'asc'
        ? cur.map(s => (s.field === field ? { ...s, order: 'desc' as const } : s))
        : cur.filter(s => s.field !== field)
    onSortsChange(next)
  }
  /** 表头右键：把某列设为升序/降序（已存在则更新方向，不动其它列） */
  const setSortOf = async (field: string, order: 'asc' | 'desc') => {
    if (!onSortsChange) return
    if (!(await confirmDiscard(t('重新排序')))) return
    const cur = sorts || []
    onSortsChange(cur.some(s => s.field === field)
      ? cur.map(s => (s.field === field ? { ...s, order } : s))
      : [...cur, { field, order }])
  }
  /** 切到表单视图会卸载网格，暂存一并消失，同样先确认 */
  const switchView = async (v: 'grid' | 'form') => {
    if (!(await confirmDiscard(t('切换视图')))) return
    onView?.(v)
  }

  /** ＋：在末尾追加一条空行（暂存，点 ✓ 才 INSERT） */
  const addStagedRow = () => {
    if (!ctx || readOnly) return
    const cols = columns.length ? columns : baseColumns
    if (!cols.length) { toast(t('表结构尚未加载，请稍后再试'), 'info'); return }
    const idx = localRows.length
    const blank: Record<string, any> = Object.fromEntries(cols.map(c => [c, null]))
    setLocalRows(prev => [...prev, blank])
    setNewRows(list => [...list, idx])
    setSelected(idx)
    // 新增行必须是唯一焦点：残留的整行/整列选区会让 Ctrl+V 的落点判断跑到别的行上去
    setSelectedRows([]); setSelectedCols([]); setSelMode('cell')
    setActiveCell({ row: idx, col: visibleColumns[0] ?? cols[0] })
    setTimeout(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight }, 40)
  }

  /** −：标记选中行待删除；如果这行本身就是刚新增的，直接撤掉 */
  const deleteStagedRow = (idx?: number) => {
    const i = idx ?? selected
    if (i == null) { toast(t('请先在网格中选中一行'), 'info'); return }
    if (isNewRow(i)) {
      setLocalRows(prev => prev.filter((_, k) => k !== i))
      const shift = (n: number) => n > i ? n - 1 : n
      setNewRows(list => list.filter(k => k !== i).map(shift))
      setDelRows(list => list.filter(k => k !== i).map(shift))
      setPending(prev => {
        const next: typeof prev = {}
        for (const [key, v] of Object.entries(prev)) {
          const [r, c] = key.split(':')
          const ri = Number(r)
          if (ri === i) continue
          next[`${shift(ri)}:${c}`] = { ...v, row: shift(ri) }
        }
        return next
      })
      // 粘贴带入的自增列记录同样要跟着行号位移，否则删掉中间的新增行后会错行
      setPastedAuto(prev => {
        const next: Record<string, any> = {}
        for (const [key, v] of Object.entries(prev)) {
          const [r, c] = key.split(':')
          const ri = Number(r)
          if (ri === i) continue
          next[`${shift(ri)}:${c}`] = v
        }
        return next
      })
      setSelected(null)
      return
    }
    setDelRows(list => list.includes(i) ? list.filter(k => k !== i) : [...list, i])
  }

  const deleteSelected = async () => {
    if (selected == null || !ctx) return
    const key: any = {}
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : columns.slice(0, 1)
    for (const k of pks) key[k] = rows[selected][k]
    if (!(await confirmOk({ tone: 'warning', message: (`${t('确定删除这一行吗？')}\n${t('定位条件：')}${JSON.stringify(key)}`) }))) return
    const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
    if (res.ok) { toast(m(res.message), 'ok'); setSelected(null); onChanged?.() }
    else toast(m(res.message), 'err')
  }

  /**
   * ＋添加记录：照 Navicat，先在网格里插一条**客户端空行**，用户填完点 ✓ 才 INSERT。
   */
  const addRow = () => { addStagedRow() }

  /** 查找命中项（行号 + 列名）：只用结果集自己查找条里的词，不再借用编辑器查找条。 */
  const findQuery = findText.trim()
  const hits = useMemo(() => {
    const q = findQuery.toLowerCase()
    if (!q) return [] as Array<{ row: number; col: string }>
    const out: Array<{ row: number; col: string }> = []
    rows.forEach((r, ri) => columns.forEach(c => {
      const raw = cellText(r[c])
      if (useRegex) {
        try {
          const re = new RegExp(q, 'i')
          if (re.test(raw)) out.push({ row: ri, col: c })
        } catch { /* 正则未写完时忽略 */ }
      } else if (wholeWord) {
        const re = new RegExp(`(^|\\W)${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\W|$)`, 'i')
        if (re.test(raw)) out.push({ row: ri, col: c })
      } else if (raw.toLowerCase().includes(q)) {
        out.push({ row: ri, col: c })
      }
    }))
    return out
  }, [rows, columns, findQuery, useRegex, wholeWord])
  /** 命中单元格查表：渲染时逐格判断，比每次 includes 一遍 hits 快 */
  const hitSet = useMemo(() => new Set(hits.map(h => `${h.row}\u0000${h.col}`)), [hits])
  /** 当前跳到的那一处命中：在满屏黄底里用橙底单独标出，否则点「下一个」看不出落在哪格 */
  const currentHit = hits.length ? hits[hitIndex % hits.length] : null
  const gotoHit = (idx: number) => {
    const list = hits
    if (!list.length) return
    const n = ((idx % list.length) + list.length) % list.length
    setHitIndex(n)
    setSelected(list[n].row)
    if (useVirtual) {
      const el = scrollRef.current
      if (el) el.scrollTop = Math.max(0, list[n].row * rowH - el.clientHeight / 2)
    }
  }

  const copy = async (text: string, label?: string) => {
    await copyToClipboard(text, label)
  }

  const rowAsCsv = (row: Record<string, any>) =>
    [columns.join(','), columns.map(c => {
      const s = cellText(row[c])
      return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
    }).join(',')].join('\n')

  /**
   * Navicat「复制为 INSERT 语句」：复制出来的 SQL 必须能直接粘贴执行。
   * 标识符引号按连接方言生成——MySQL 用反引号、SQL Server 用方括号；**双引号在 MySQL 下
   * 会被当成字符串字面量直接报 1064**（曾照截图误用双引号，实测粘贴即错）。
   * 值：字符串单引号、NULL 裸写、数字不加引号、**空字符串保留 ''**（当 NULL 会毁数据）。
   */
  const rowAsInsert = (row: Record<string, any>) => {
    const tbl = tableName || ctx?.table || 'table'
    const dbType = useStore.getState().connections.find(c => c.id === ctx?.connId)?.type
      || useStore.getState().connections.find(c => c.type !== 'redis')?.type
    const q = (n: string) => dbType === 'mssql' ? `[${n.replaceAll(']', ']]')}]`
      : dbType === 'mysql' || dbType === 'mariadb' ? '`' + n.replaceAll('`', '``') + '`'
        : dbType === 'postgres' || dbType === 'sqlite' ? `"${n.replaceAll('"', '""')}"` : n
    const lit = (v: any) => v === null || v === undefined ? 'NULL'
      : typeof v === 'number' || typeof v === 'boolean' ? String(v)
        : typeof v === 'object' ? `'${JSON.stringify(v).replaceAll("'", "''")}'`
          : `'${String(v).replaceAll("'", "''")}'`
    return `INSERT INTO ${q(tbl)} (${columns.map(q).join(', ')}) VALUES (${columns.map(c => lit(row[c])).join(', ')});`
  }
  /** 右键「复制为」与只读工具栏共用：整列优先，其次多选行，最后当前行 */
  const copyAsInsert = () => {
    const idxs = selectedRowList()
    const picked = idxs.length ? idxs.map(i => rows[i]).filter(Boolean)
      : activeCell && rows[activeCell.row] ? [rows[activeCell.row]] : []
    if (!picked.length && !selectedCols.length) { toast(t('请先选择单元格或列'), 'info'); return }
    if (selectedCols.length) {
      const cols = selectedCols.filter(c => visibleColumns.includes(c))
      void copy(rows.map(r => cols.map(c => cellText(r[c])).join('\t')).join('\n'), t('已复制 {n} 列', { n: cols.length }))
      return
    }
    void copy(picked.map(r => rowAsInsert(r)).join('\n'), t('已复制 INSERT 语句'))
  }

  /**
   * 单元格右键：只保留「复制 / 复制为 / 粘贴」。
   * 设置值（空字符串 / NULL / UUID）、删除记录、复制整列、排序、筛选、移除排序筛选、显示、刷新、
   * 保存数据为… 都不再从菜单走 —— 排序与隐藏列在表头右键、删除记录与刷新在工具栏、
   * 筛选在筛选栏、导出走「编辑 → 保存数据为…」。
   */
  const menuItems = (): ContextMenuItem[] => {
    if (!menu) return []
    const writable = !readOnly && !!ctx
    return [
      { id: 'copy', label: t('复制'), icon: 'copy', shortcut: 'Ctrl+C', onClick: copySelection },
      {
        id: 'copyAs', label: t('复制为'), icon: 'copy', children: [
          { id: 'ca.json', label: t('JSON'), onClick: () => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'copyAs', format: 'json' } })) },
          { id: 'ca.insert', label: t('INSERT 语句'), onClick: copyAsInsert },
          { id: 'ca.sql', label: t('SQL 语句'), onClick: copyAsInsert }
        ]
      },
      { id: 'paste', label: t('粘贴'), icon: 'edit', shortcut: 'Ctrl+V', disabled: !writable, onClick: () => void pasteInto(menu.row, menu.col) },
      ...(onViewCell ? [{ kind: 'sep' as const }, { id: 'view', label: t('查看单元格内容'), icon: 'search' as const, onClick: onViewCell }] : [])
    ]
  }

  /** 表头右键菜单：Navicat 里点表头是选中整列，排序/隐藏走右键（与列选择不冲突） */
  const headerMenuItems = (): ContextMenuItem[] => {
    if (!headerMenu) return []
    const c = headerMenu.col
    return [
      { id: 'hm.copy', label: t('复制整列'), icon: 'copy', onClick: () => {
        setSelectedCols([c]); setSelectedRows([]); setSelected(null)
        void copy(rows.map(r => cellText(r[c])).join('\n'), t('已复制 {n} 列', { n: 1 }))
      } },
      { kind: 'sep' },
      { id: 'hm.asc', label: t('按此列升序排序'), disabled: !onSortsChange, onClick: () => void setSortOf(c, 'asc') },
      { id: 'hm.desc', label: t('按此列降序排序'), disabled: !onSortsChange, onClick: () => void setSortOf(c, 'desc') },
      { id: 'hm.clear', label: t('移除排序'), disabled: !onSortsChange || !(sorts || []).length, onClick: () => onSortsChange?.([]) },
      { kind: 'sep' },
      { id: 'hm.hide', label: t('隐藏此列'), onClick: () => setHiddenCols(list => [...list, c]) },
      { id: 'hm.showAll', label: t('显示全部列'), onClick: () => setHiddenCols([]) }
    ]
  }

  /** 单元格赋值（NULL / 空字符串） */
  const setCell = async (rowIdx: number, col: string, value: any) => {
    if (!ctx || readOnly) { toast(t('仅在表数据视图中可编辑'), 'err'); return }
    const key: any = {}
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : columns.slice(0, 1)
    for (const k of pks) key[k] = rows[rowIdx][k]
    const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, { [col]: value })
    toast(m(res.message), res.ok ? 'ok' : 'err')
    if (res.ok) { onCellPatched?.(rowIdx, col, value); onChanged?.() }
  }

  /** 删除指定行 */
  const deleteRow = async (rowIdx: number) => {
    if (!ctx || readOnly) { toast(t('仅在表数据视图中可编辑'), 'err'); return }
    const key: any = {}
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : columns.slice(0, 1)
    for (const k of pks) key[k] = rows[rowIdx][k]
    if (!(await confirmOk({ tone: 'warning', message: (`${t('确定删除这一行吗？')}\n${t('定位条件：')}${JSON.stringify(key)}`) }))) return
    const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
    toast(m(res.message), res.ok ? 'ok' : 'err')
    if (res.ok) { setSelected(null); onChanged?.() }
  }

  /** 从剪贴板粘贴到单元格（多行则以制表符切分到相邻列） */
  /**
   * 粘贴：支持「整行 / 多行」的剪贴板内容（Navicat 式）。
   * 三种落点，语义必须区分开：
   * - 落点是 ＋ 新增出来的空行（newRows）→ 只把值填进这条**本地空行**，什么都不写库，
   *   点 ✓ 才拼成 INSERT。
   * - 落点是已有记录 → 覆盖（按主键 update，不动主键）。
   * - 落点超出当前结果集 → 追加成本地新增行（同样待提交）。
   * 自增列的值会照原样填进来（显示上是一条完整的行，和 Navicat 一致），
   * 但提交时若用户没改过它，就不写进 INSERT，交给数据库生成 —— 复制一行插一条不会撞主键。
   */
  const pasteInto = async (rowIdx: number, col: string) => {
    if (!ctx || readOnly) { toast(t('仅在表数据视图中可编辑'), 'err'); return }
    let text = ''
    try { text = await navigator.clipboard.readText() } catch { toast(t('剪贴板不可用'), 'err'); return }
    if (!text) { toast(t('剪贴板里没有可粘贴的数据'), 'info'); return }
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const start = baseColumns.indexOf(col)
    if (start < 0) { toast(t('找不到要粘贴的列'), 'err'); return }
    const pks = tm?.primaryKeys?.length ? tm.primaryKeys : baseColumns.slice(0, 1)
    /** 先把剪贴板解析成「每行一个 patch」，再按落点决定往哪儿写 */
    const patches: Record<string, any>[] = []
    for (const line of lines) {
      const patch: Record<string, any> = {}
      line.split('\t').forEach((v, i) => { const c = baseColumns[start + i]; if (c) patch[c] = v })
      if (Object.keys(patch).length) patches.push(patch)
    }
    if (!patches.length) { toast(t('剪贴板里没有可粘贴的数据'), 'info'); return }

    const fill = new Map<number, Record<string, any>>()   // 本地新增行 → 要填的值
    const appended: Record<string, any>[] = []            // 超出结果集 → 新的本地新增行
    /** 自增列「粘贴原值」记录：提交时据此判断用户有没有改过它 */
    const autoSeen: Record<string, any> = {}
    const noteAuto = (row: number, patch: Record<string, any>) => {
      for (const k of autoIncr) if (k in patch) autoSeen[`${row}:${k}`] = patch[k]
    }
    let updated = 0, failed = 0
    for (let li = 0; li < patches.length; li++) {
      const target = rowIdx + li
      if (target >= rows.length) {
        // 保留整行（含自增列的源值）：显示上要和 Navicat 一样完整，提交时再决定跳不跳过
        appended.push({ ...patches[li] })
        noteAuto(rows.length + appended.length - 1, patches[li])
        continue
      }
      if (isNewRow(target)) {
        fill.set(target, { ...patches[li] })
        noteAuto(target, patches[li])
        continue
      }
      // 覆盖已有行时不动主键：整行粘贴会带上源行的 id，改了等于换主键
      const rowPatch = { ...patches[li] }
      for (const k of pks) delete rowPatch[k]
      if (!Object.keys(rowPatch).length) continue
      const key: any = {}
      for (const k of pks) key[k] = rows[target][k]
      const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, rowPatch)
      if (res.ok) updated++; else failed++
    }
    const pendingFilled = fill.size + appended.length
    if (pendingFilled) {
      const blank = Object.fromEntries((columns.length ? columns : baseColumns).map(c => [c, null]))
      setLocalRows(prev => {
        const next = prev.map((r, i) => (fill.has(i) ? { ...r, ...fill.get(i)! } : r))
        return appended.length ? [...next, ...appended.map(p => ({ ...blank, ...p }))] : next
      })
      if (appended.length) {
        const base = rows.length
        setNewRows(list => [...list, ...appended.map((_, k) => base + k)])
      }
      if (Object.keys(autoSeen).length) setPastedAuto(prev => ({ ...prev, ...autoSeen }))
    }
    const msg = [updated ? t('已覆盖 {n} 行', { n: updated }) : '',
      pendingFilled ? t('已填入 {n} 条待提交记录，点 ✓ 提交', { n: pendingFilled }) : '',
      failed ? t('失败 {n} 条', { n: failed }) : ''].filter(Boolean).join('，')
    toast(msg || t('剪贴板里没有可粘贴的数据'), failed ? 'err' : 'ok')
    // 只有真写库了才刷新；纯粹填本地新行时刷新会重拉数据、把暂存行冲掉
    if (updated) onChanged?.()
  }

  /** 导出当前结果集（CSV / JSON / SQL），触发浏览器下载 */
  const exportAll = (fmt: 'csv' | 'json' | 'sql') => {
    const tbl = tableName || ctx?.table || 'result'
    let body = ''
    if (fmt === 'csv') body = [columns.join(','), ...rows.map(r => columns.map(c => {
      const s = cellText(r[c]); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
    }).join(','))].join('\n')
    else if (fmt === 'json') body = JSON.stringify(rows, null, 2)
    else body = rows.map(r => rowAsInsert(r)).join('\n')
    const mime = fmt === 'json' ? 'application/json' : fmt === 'csv' ? 'text/csv' : 'text/plain'
    const blob = new Blob([fmt === 'csv' ? '\ufeff' + body : body], { type: `${mime};charset=utf-8` })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${tbl}_${new Date().toISOString().slice(0, 10)}.${fmt === 'sql' ? 'sql' : fmt}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    toast(t('已导出 {name}', { name: a.download }), 'ok')
  }

  const pages = total != null ? Math.max(1, Math.ceil(total / pageSize)) : 1

  const renderRow = (r: Record<string, any>, ri: number, absoluteIndex: number) => {
    // 每行只算一次，单元格里直接复用
    const isNew = newSet.has(absoluteIndex)
    return (
    <tr key={absoluteIndex} className={[selected === absoluteIndex ? 'selected' : '', selectedRows.length > 1 && isRowSelected(absoluteIndex) ? 'multisel' : '', isNew ? 'row-new' : '', delSet.has(absoluteIndex) ? 'row-del' : ''].filter(Boolean).join(' ')} onClick={e => clickRow(absoluteIndex, e)}>
      {settings.showRowNumbers && <td className="rownum" title={t('点击选中整行，Ctrl 加选、Shift 连选')}
        onClick={e => { e.stopPropagation(); clickRowNum(absoluteIndex, e) }}>
        {(selected === absoluteIndex || isRowSelected(absoluteIndex)) && <span className="row-marker">▶</span>}
        {isNew ? '*' : baseOffset + absoluteIndex + 1}
      </td>}
      {visibleColumns.map(c => {
        // 新增行：空值直接留白（Navicat 新增的就是一条待填的空行），其余与普通行一致
        const d = isNew && (r[c] === null || r[c] === undefined) ? { text: '', isNull: true } : display(r[c], t)
        const isEditing = editing?.row === absoluteIndex && editing.col === c
        const isActive = !!activeCell && activeCell.row === absoluteIndex && activeCell.col === c
        const isDirty = !!pending[`${absoluteIndex}:${c}`]
        return <td key={c} className={[isEditing ? 'editing' : '', d.isNull ? 'null' : '', isNumericCol(c) ? 'num' : '', isActive ? 'cell-active' : '', isDirty ? 'dirty' : '', selectedCols.includes(c) ? 'col-selected' : '', hitSet.has(`${absoluteIndex}\u0000${c}`) ? 'hl' : '', currentHit && currentHit.row === absoluteIndex && currentHit.col === c ? 'hl-active' : ''].filter(Boolean).join(' ')}
          title={d.text}
          style={finalWidths[c] ? { maxWidth: finalWidths[c] } : undefined}
          onClick={e => { clickRow(absoluteIndex, e); setActiveCell({ row: absoluteIndex, col: c }); onActiveCell?.({ row: absoluteIndex, col: c }); setSelMode('cell') }}
          onContextMenu={e => openCellMenu(absoluteIndex, c, e)}
          onDoubleClick={() => {
            // 双击进入编辑（查询结果集在可定位主键时同样可改，对齐 Navicat）
            if (readOnly || !ctx) return
            const init = d.isNull ? '' : d.text
            setEditing({ row: absoluteIndex, col: c, initial: init })
            setDraft(init)
          }}
          onKeyDown={e => { if (isEditing) { if (e.key === 'Enter') void commit(); if (e.key === 'Escape') setEditing(null) } }}>
          {isEditing
            ? <input autoFocus value={draft} onChange={e => setDraft(e.target.value)} onBlur={() => void commit()} />
            : d.text}
        </td>
      })}
    </tr>
    )
  }

  return (
    <div className="grid-wrap" onMouseDownCapture={() => setFocusArea('grid')}>
      {/* Navicat 的结果集没有常驻工具栏：复制全量 / 复制为 INSERT 走右键「复制为」，
          查找条只由聚焦数据网格后按 Ctrl+F 打开（见 main.tsx openFind → grid-op find） */}
      {findOpen && <div className="findbar-inline">
        <Icon name="search" size={13} color="var(--fg-3)" />
        <input className="input" placeholder={t('查找内容')} value={findText} onChange={e => { setFindText(e.target.value); setHitIndex(0) }} autoFocus />
        <button className={`btn ghost ${useRegex ? 'primary' : ''}`} style={{ fontSize: 11, padding: '2px 7px' }} title={t('按正则表达式查找')} onClick={() => setUseRegex(v => !v)}>.*</button>
        <button className={`btn ghost ${wholeWord ? 'primary' : ''}`} style={{ fontSize: 11, padding: '2px 7px' }} title={t('全字匹配')} onClick={() => setWholeWord(v => !v)}>ab</button>
        <span className="hint">{hits.length ? t('{i} / {n}', { i: (hitIndex % hits.length) + 1, n: hits.length }) : t('无匹配')}</span>
        <button className="btn ghost" onClick={() => gotoHit(hitIndex - 1)}>◀</button>
        <button className="btn ghost" onClick={() => gotoHit(hitIndex + 1)}>▶</button>
        <button className="btn ghost icon" onClick={() => { setFindOpen(false); setFindText('') }}><Icon name="close" size={13} /></button>
      </div>}
      <div className="grid-scroll" ref={scrollRef}>
        <table className={`dtable ${settings.gridZebra !== false ? 'zebra' : ''}`}>
          <thead>
            <tr>
              {settings.showRowNumbers && <th className="rownum" style={{ minWidth: 44 }}>#</th>}
              {visibleColumns.map(c => (
                <th key={c} className={selectedCols.includes(c) ? 'col-selected' : ''}
                  title={columnTypes[c] ? `${c} · ${columnTypes[c]}` : t('点击选择整列，右键排序')}
                  style={finalWidths[c] ? { width: finalWidths[c], minWidth: finalWidths[c], maxWidth: finalWidths[c] } : undefined}
                  onClick={e => clickHeader(c, e)}
                  onContextMenu={e => { e.preventDefault(); setHeaderMenu({ x: e.clientX, y: e.clientY, col: c }) }}>
                  {/* 两行表头：列名 + 类型（对齐 DBX 的 name / type 双行） */}
                  <span className="th-name">{c}{(() => {
                    const i = (sorts || []).findIndex(s => s.field === c)
                    if (i < 0) return null
                    const s = (sorts || [])[i]
                    return <span style={{ color: 'var(--accent)' }}> {s.order === 'asc' ? '↑' : '↓'}{(sorts || []).length > 1 ? <sup style={{ fontSize: 8.5 }}>{i + 1}</sup> : null}</span>
                  })()}
                    {filterFields?.includes(c) && <svg className="th-flt" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M3 5h18l-7 8v6l-4 2v-8L3 5z" /></svg>}</span>
                  {!singleHeader && <span className="th-type">{columnTypes[c] || ''}</span>}
                  {onSortsChange && <span className="th-sortbtn" title={t('按此列排序')}
                    onClick={e => { e.stopPropagation(); void goSort(c) }}>↕</span>}
                  {/* 列宽拖拽手柄：拖右边界调宽，双击按内容自适应 */}
                  <span className="col-resizer" title={t('拖动调整列宽，双击自动适应')}
                    onMouseDown={e => startResize(c, e)}
                    onClick={e => e.stopPropagation()}
                    onDoubleClick={e => autoFitCol(c, e)} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {useVirtual && range.start > 0 && <tr style={{ height: range.start * rowH }} aria-hidden><td colSpan={colSpan} style={{ padding: 0, border: 'none' }} /></tr>}
            {visible.map((r, ri) => renderRow(r, ri, useVirtual ? range.start + ri : ri))}
            {useVirtual && range.end < rows.length && <tr style={{ height: (rows.length - range.end) * rowH }} aria-hidden><td colSpan={colSpan} style={{ padding: 0, border: 'none' }} /></tr>}
            {/* 不再渲染底部星号空行：结果集有几条就显示几行（与 Navicat 一致）。
                新增记录走工具栏 ＋／快捷键，粘贴时落点自动落到末尾之后的暂存行 */}
            {rows.length === 0 && !useVirtual && <tr><td colSpan={colSpan} style={{ textAlign: 'center', color: 'var(--fg-3)', padding: '22px 10px' }}>
              <div>{t('没有数据')}</div>
            </td></tr>}
          </tbody>
        </table>
      </div>
      {bottomSlot}
      {/* 查询结果集：底栏对齐 DBX 的「行 · 列 · 耗时」+ 右侧提示，不再重复记录导航 */}
      {total == null && rows.length > 0 && !hideStatus && <div className="grid-status">
        <span className="gs-strong">{t('{n} 行', { n: rows.length.toLocaleString() })}</span>
        <i>·</i>
        <span>{t('{n} 列', { n: visibleColumns.length })}</span>
        {durationMs != null && <><i>·</i><span>{durationMs} ms</span></>}
        <div className="spacer" />
        {!readOnly && ctx && <span className="gs-hint">{pendingCount || editingDirty ? t('已暂存 {n} 处，点 ✓ 应用', { n: pendingCount + (editingDirty ? 1 : 0) }) : t('双击单元格可编辑，回车暂存')}</span>}
        {readOnly && <span className="gs-hint">{t('右键单元格可复制为 JSON / INSERT')}</span>}
        {!readOnly && ctx && <>
          <button className="btn ghost icon" disabled={!pendingCount && !editingDirty} title={t('应用 ✓')} onMouseDown={e => e.preventDefault()} onClick={() => void applyPending()}><Icon name="check" size={13} color="var(--green)" /></button>
          <button className="btn ghost icon" disabled={!pendingCount && !editingDirty} title={t('取消 ✕')} onMouseDown={e => e.preventDefault()} onClick={cancelPending}><Icon name="close" size={12} /></button>
        </>}
        {onRefresh && <button className="btn ghost icon" title={t('刷新 ⟳')} onClick={onRefresh}><Icon name="refresh" size={13} /></button>}
        <button className="btn ghost icon" title={t('复制全部 (CSV)')} onClick={() => void copy([columns.join(','), ...rows.map(r => visibleColumns.map(c => cellText(r[c])).join(','))].join('\n'), t('已复制全部结果'))}><Icon name="copy" size={13} /></button>
      </div>}
      {/* 表数据视图：Navicat 底栏顺序 ＋ − ✓ ✕ ⟳ | 记录导航 | 统计 | 视图切换 */}
      {total != null && <div className="rec-nav">
        {!readOnly && ctx && <>
          <button className="btn ghost icon" onClick={() => void addRow()} title={t('添加记录 ＋')}><Icon name="plus" size={13} /></button>
          <button className="btn ghost icon" onClick={() => { if (stageEdits) deleteStagedRow(); else void deleteSelected() }} disabled={selected == null} title={t('删除记录 −')}><Icon name="minusCircle" size={13} /></button>
          {pendingCount + (editingDirty ? 1 : 0) > 0 && <span className="rec-pending">{t('已暂存 {n} 处', { n: pendingCount + (editingDirty ? 1 : 0) })}</span>}
          <button className="btn ghost icon" disabled={!pendingCount && !editingDirty} onMouseDown={e => e.preventDefault()} onClick={() => void applyPending()} title={t('应用 ✓')}><Icon name="check" size={13} color="var(--green)" /></button>
          <button className="btn ghost icon" disabled={!pendingCount && !editingDirty} onMouseDown={e => e.preventDefault()} onClick={cancelPending} title={t('取消 ✕')}><Icon name="close" size={12} /></button>
          <button className="btn ghost icon" onClick={async () => { if (await confirmDiscard(t('刷新'))) onChanged?.() }} title={t('刷新 ⟳')}><Icon name="refresh" size={13} /></button>
          <span className="mtb-sep" />
        </>}
        {/* 记录导航（对应 Navicat 网格底部工具栏） */}
        <button className="btn ghost icon" disabled={page <= 1} onClick={() => void goPage(1)} title={t('首页')}><Icon name="skipStart" size={13} /></button>
        <button className="btn ghost icon" disabled={page <= 1} onClick={() => void goPage(page - 1)} title={t('上一页')}><Icon name="chevronLeft" size={13} /></button>
        <span className="rec-pos">{t('第 {i} 条记录（共 {n} 条）', { i: ((page - 1) * pageSize + 1).toLocaleString(), n: total.toLocaleString() })}</span>
        <button className="btn ghost icon" disabled={page >= pages} onClick={() => void goPage(page + 1)} title={t('下一页')}><Icon name="chevron" size={13} /></button>
        <button className="btn ghost icon" disabled={page >= pages} onClick={() => void goPage(pages)} title={t('末页')}><Icon name="skipEnd" size={13} /></button>
        <span className="rec-pages">{t('第 {p} / {pages} 页', { p: page, pages })}</span>
        {!readOnly && ctx && <span className="mtb-sep" />}
        <div className="spacer" style={{ flex: 1 }} />
        <span className="rec-count">{t('共 {total} 行', { total: total.toLocaleString() })}</span>
        {onView && <div className="view-toggle">
          <button className={`vt-btn ${view !== 'form' ? 'on' : ''}`} title={t('网格视图')} onClick={() => void switchView('grid')}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 15h18M9 9v11M15 9v11" /></svg>
          </button>
          <button className={`vt-btn ${view === 'form' ? 'on' : ''}`} title={t('表单视图')} onClick={() => void switchView('form')}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>
          </button>
        </div>}
      </div>}
      {cornerSlot}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
      {headerMenu && <ContextMenu x={headerMenu.x} y={headerMenu.y} items={headerMenuItems()} onClose={() => setHeaderMenu(null)} />}
    </div>
  )
}
