import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { BusyOverlay } from './BusyOverlay'
import { useStore, tableKey } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n, tPlain } from '../i18n'
import { columnWindow } from '@shared/perf'
import { stableRowKey } from '@shared/batchM'
import { planRowUpdates, gridWidthCacheKey, applyCommitOutcome, nearestCommittedIndex, charMaxLength, batchFillCells, uuidColumnFit, type PendingCell } from '@shared/gridEdit'
import { confirmOk } from './ConfirmDialog'
import { getFocusArea, setFocusArea } from '../utils/uiFocus'
import { copyToClipboard, readClipboardText } from '../utils/clipboard'
import type { SortKey } from '@shared/types'
import { rememberExportFormat } from './ExportFormatMenu'
import { tablePagingView } from '@shared/tablePaging'
import { stretchColumnWidths, stagedDisplayCount, nextNewRowEditTarget } from '@shared/lowExpC'
import { buildGridFindMatrix, gridFindHits, type GridHit } from '@shared/gridFind'
import { uuidV1, uuidV4 } from '../uuid'

type Props = {
  columns: string[]
  rows: Record<string, any>[]
  readOnly?: boolean
  /** 只读原因（双击/F2 想编辑时提示，而不是毫无反应，组D 14a） */
  readOnlyWhy?: string
  /** total 为估算值：底栏标「约」（组D 15c） */
  totalEstimated?: boolean
  /** 估算探页已证实的空页边界（U-18）：该页不存在，下一页不再放行探页 */
  provenEmptyPage?: number | null
  /** 表数据模式下的上下文 */
  ctx?: { connId: string; database: string; table: string }
  total?: number
  page?: number
  pageSize?: number
  /** 多字段排序（数组顺序即优先级），表头按优先级显示 ↑/↓ 与序号 */
  sorts?: SortKey[]
  /** 已参与筛选的列（表头列名后显示漏斗，筛选标记） */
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
  /** 插在网格与底部记录栏之间的内容 */
  bottomSlot?: React.ReactNode
  /** 列类型（列名 → 类型串）：查询结果没有表元数据时由外部直接提供，用于表头第二行 */
  columnTypeMap?: Record<string, string>
  /** 列备注（列名 → 备注/注释）：表视图从 tableMeta 自动取，外部也可直接传入 */
  columnCommentMap?: Record<string, string>
  /** 单元格写库成功后的回调（查询结果集就地更新，避免整段 SQL 重跑丢失滚动位置） */
  onCellPatched?: (row: number, col: string, value: any) => void
  /** 查询耗时（毫秒）：查询结果集底栏显示「行 · 列 · 耗时」 */
  durationMs?: number
  /** 查询结果：编辑先暂存，点「应用」才写库 */
  stageEdits?: boolean
  /** 刷新回调（查询结果重跑产生该结果的 SQL） */
  onRefresh?: () => void
  /**
   * 提交后原地行集回写：修改/删除成功不再整表重取，外层把这份行集
   * 作为新基线（原样引用传入）并按 totalDelta 修正总数，网格不卸载、
   * 选中/滚动/列宽不动，整个数据框不再闪一下（DBX 同款原地更新）。
   */
  onRowsCommitted?: (rows: Record<string, any>[], totalDelta: number) => void
  /**
   * 无缝刷新：仅新增成功时补齐数据库生成值用。外层保留旧数据与网格挂载，
   * 新数据就绪后整份替换，网格保留选中/滚动，不先清空再重挂。
   */
  onSeamlessRefresh?: () => void
  /** 行号起始偏移：查询结果分页时让行号跨页连续（1、1001、2001…） */
  rowOffset?: number
  /** 隐藏内部「行 · 列 · 耗时」底栏 */
  hideStatus?: boolean
  /** 暂存修改条数变化（外层底栏据此显示「应用 / 取消」） */
  onPendingCount?: (n: number) => void
  /** 表头只显示列名（ 查询结果只有一行表头；表数据视图仍是「列名 + 类型」两行） */
  singleHeader?: boolean
  /** 暂存修改对应的 UPDATE 语句（ 把已生成但未执行的 DML 显示在状态栏左侧） */
  onPendingSql?: (sql: string) => void
  /** 叠在网格左下角的浮层（ 结果网格的 ＋ − ✓ ✕ 小工具条） */
  cornerSlot?: React.ReactNode
  /** 正处于编辑中且改过原文（外层小勾据此保持可点，避免焦点锁死） */
  onEditingDirty?: (dirty: boolean) => void
  /** 批量应用暂存修改进行中（外层据此拦住「执行」等操作，避免与逐条写库并发） */
  onApplyingChange?: (applying: boolean) => void
  /**
   * 导出当前结果集。查询结果集必须由外层接管：
   * DataGrid 拿到的是**分页后**的行，直接在这里导出只会导出当前页。
   * 外层（QueryEditor）用完整 result.rows 走原生保存对话框写盘。
   */
  onExport?: (fmt: ExportFmt) => void
}

/** 结果集可导出的格式（CSV / JSON / SQL 都走同一个原生保存对话框） */
export type ExportFmt = 'xlsx' | 'csv' | 'json' | 'sql' | 'markdown'

const EXPORT_FILTERS = [
  { name: 'Excel 工作簿', extensions: ['xlsx'] },
  { name: 'CSV', extensions: ['csv'] },
  { name: 'JSON', extensions: ['json'] },
  { name: 'INSERT SQL', extensions: ['sql'] },
  { name: 'Markdown', extensions: ['md'] }
]

/**
 * 读取系统剪贴板纯文本（网格粘贴用）。
 * 实现见 utils/clipboard.readClipboardText：主进程 Electron clipboard → Web Clipboard → 应用内上次复制兜底。
 * 「页面未聚焦/剪贴板被占用」时 navigator.clipboard.readText() 会 reject 或读回空串，
 * 粘贴就会静默无效（看起来像 Ctrl+V 没反应）。
 */
async function readGridClipboard(): Promise<string | null> {
  try {
    const r = await readClipboardText()
    return r.text
  } catch {
    return null
  }
}

/** 从保存对话框返回的路径反推真实格式：用户在对话框里改了扩展名就按文件名来 */
function formatOfPath(path: string, fallback: ExportFmt): ExportFmt {
  const p = path.toLowerCase()
  if (p.endsWith('.xlsx') || p.endsWith('.xls')) return 'xlsx'
  if (p.endsWith('.csv')) return 'csv'
  if (p.endsWith('.json')) return 'json'
  if (p.endsWith('.sql')) return 'sql'
  if (p.endsWith('.md')) return 'markdown'
  return fallback
}




/** 默认行高，与 .dtable td 的 --grid-row-h保持一致，避免虚拟滚动首帧跳动 */
const ROW_H = 26
const VIRTUAL_THRESHOLD = 120
/** 虚拟滚动上下缓冲行数（越大越不容易滚出白屏，代价是每帧多渲染 OVERSCAN*2 行） */
const OVERSCAN = 8
/** 列宽拖拽的可调范围*/
/** 手动列宽模块级记忆：应用后整表重跑会卸载网格，只存 state 拉长的列宽会还原 */
const userWidthsCache = new Map<string, Record<string, number>>()
const COL_MIN_W = 48
const COL_MAX_W = 1200
/** 列虚拟化阈值（性能组 4）：可见列超过这个数才按横向滚动窗口渲染，
 *  窄表保持全渲染（表头拖拽/查找定位等 DOM 依赖行为零变化） */
const COL_VIRTUAL_THRESHOLD = 40
/** 列窗口左右预渲染像素：拖选/快速横滚时不露白，代价是多渲染几列 */
const COL_OVERSCAN_PX = 600
/** 行号列宽，与 styles.css --grid-rownum-w 一致（列偏移计算用） */
const ROWNUM_W = 44

/**
 * 按列类型校验用户输入的单元格值。
 * 数据库（尤其 MySQL 非严格模式）会把 'abc' 塞进 DECIMAL 悄悄变成 0.00，
 * 界面却报「已应用」，用户完全不知道数据被改坏了。这里在暂存/提交前拦下来。
 * 返回 null 表示合法；返回中文原因表示非法。
 */
function validateCellValue(value: any, type: string | undefined, t: (k: string, p?: Record<string, string | number>) => string): string | null {
  if (value === null || value === undefined || value === '') return null // 空值交给数据库默认值 / NULL 规则
  const s = String(value).trim()
  const u = String(type || '').toUpperCase()
  // VARCHAR/CHAR 超长：非严格模式 MySQL 静默截断（把 id 多打一位 → 截回原值），界面还报「已应用」
  const maxChars = charMaxLength(type)
  if (maxChars != null) {
    if ([...String(value)].length > maxChars) return t('超过列长度上限')
  }
  if (/^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|YEAR)\b/.test(u)) {
    if (!/^[+-]?\d+$/.test(s)) return t('整数列只能填数字（当前：{v}）', { v: s })
    return null
  }
  if (/^(?:DECIMAL|NUMERIC|DEC|FIXED|DOUBLE|FLOAT|REAL|MONEY)\b/.test(u)) {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return t('数值列只能填数字（当前：{v}）', { v: s })
    return null
  }
  if (/^(?:BIT|BOOLEAN|BOOL)\b/.test(u)) {
    if (!/^(?:0|1|true|false|是|否)$/i.test(s)) return t('布尔列只能填 0 / 1（当前：{v}）', { v: s })
    return null
  }
  if (/^(?:DATE|DATETIME|TIMESTAMP|TIME)\b/.test(u)) {
    // 允许常见写法：YYYY-MM-DD、YYYY-MM-DD HH:mm:ss、ISO8601
    if (!/^\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?$|^\d{1,2}:\d{2}(?::\d{2})?$/.test(s) || Number.isNaN(Date.parse(s))) {
      return t('日期时间格式不正确（当前：{v}，示例 2026-12-14 或 2026-12-14 10:30:00）', { v: s })
    }
    return null
  }
  return null
}

/**
 * 单元格编辑框：输入文本由自己持有，敲键只重渲染这个输入框。
 * 文本放父组件 state 时，宽表每敲一个字符都要重绘整张网格（数千个单元格），打字会明显卡顿。
 * 回车 / 失焦提交、Esc 取消；只触发一次 —— 提交会卸载输入框，卸载又会带出一次 blur。
 */
function CellEditor({ initial, onInput, onCommit, onCancel, onTab }: {
  initial: string
  onInput: (v: string) => void
  onCommit: () => void
  onCancel: () => void
  /** 新行编辑专用：Tab/Shift+Tab 提交本格并连续移到下一列/上一列（不传则 Tab 走浏览器默认焦点移动） */
  onTab?: (dir: 1 | -1) => void
}) {
  const [value, setValue] = useState(initial)
  const fired = useRef(false)
  const once = (fn: () => void) => { if (fired.current) return; fired.current = true; fn() }
  return (
    <input autoFocus value={value}
      onChange={e => { setValue(e.target.value); onInput(e.target.value) }}
      onBlur={() => once(onCommit)}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); once(onCommit) }
        else if (e.key === 'Escape') { e.preventDefault(); once(onCancel) }
        else if (e.key === 'Tab' && onTab) { e.preventDefault(); once(() => onTab(e.shiftKey ? -1 : 1)) }
      }} />
  )
}


/** 行事件处理集合：父组件用 ref 转发保持引用恒定，行 memo 不被闭包新引用击穿 */
type RowHandlers = {
  clickRowNum: (i: number, e: React.MouseEvent) => void
  /** 行号列按下（单选/加选/连选 + 拖动连选多行的起点） */
  rowNumMouseDown: (i: number, e: React.MouseEvent) => void
  rowNumContextMenu: (i: number, e: React.MouseEvent) => void
  cellMouseDown: (row: number, col: string, e: React.MouseEvent) => void
  cellMouseEnter: (row: number, col: string) => void
  cellContextMenu: (row: number, col: string, e: React.MouseEvent) => void
  cellDoubleClick: (row: number, col: string) => void
  draftInput: (v: string) => void
  commit: () => void
  cancel: () => void
  tabMove: (dir: 1 | -1) => void
}

type GridRowProps = {
  row: Record<string, any>
  index: number
  /** 本次实际渲染的列（列虚拟化窗口内的子集；窄表即全部可见列） */
  cols: string[]
  /** cols[0] 在可见列中的下标（算选区边沿用） */
  colStart: number
  widths: Record<string, number>
  numCols: Set<string>
  showRowNumbers: boolean
  baseOffset: number
  rowHl: boolean
  multisel: boolean
  inBand: boolean
  isNew: boolean
  isDel: boolean
  /** Ctrl 离散选区模式；sparseCols 只含本行被选中的列（无则 null） */
  sparse: boolean
  sparseCols: Set<string> | null
  /** 矩形选区（仅当本行在选区行范围内才传入，否则 null，免得无关行跟着重绘） */
  cellRange: { r1: number; r2: number; c1: number; c2: number } | null
  activeCol: string | null
  editingCol: string | null
  editingInitial: string
  /** 批量填值预览：本行被选入批量填值的列（无则 null） */
  fillCols: Set<string> | null
  /** 批量填值期间正在输入的草稿文本（仅 fillCols 非空时有意义） */
  fillText: string | null
  dirtyCols: Set<string> | null
  selectedColSet: Set<string>
  hitCols: Set<string> | null
  currentHitCol: string | null
  /** 语言变化时强制重绘（NULL/二进制等文案走 tPlain 读当前语言） */
  lang: string
  /** 列虚拟化左右占位宽（px），撑住总宽使横向滚动条不变 */
  leftPad: number
  rightPad: number
  handlers: RowHandlers
}

/** 每份列宽对象只生成一次单元格 style（宽表一屏上千格，每格新建对象纯属浪费） */
const cellStyleCache = new WeakMap<Record<string, number>, Record<string, React.CSSProperties>>()
function cellStylesOf(widths: Record<string, number>): Record<string, React.CSSProperties> {
  let m = cellStyleCache.get(widths)
  if (!m) {
    m = {}
    for (const k in widths) if (widths[k]) m[k] = { maxWidth: widths[k] }
    cellStyleCache.set(widths, m)
  }
  return m
}

/**
 * 网格行 memo（性能组 4）：此前 renderRow 是父组件内联函数，父组件任何
 * 状态变化（滚动窗口、选区、编辑、查找、暂存）都重绘全部可见行 × 全部列。
 * 现在 props 只传本行真正相关的切片：点选一格只重绘新旧活动行，
 * 滚动只重绘新进入窗口的行，编辑敲键只重绘编辑框本身（CellEditor 自持文本）。
 */
const GridRow = React.memo(function GridRow(props: GridRowProps) {
  const { row: r, index: absoluteIndex, cols, colStart, widths, numCols, showRowNumbers,
    baseOffset, rowHl, multisel, inBand, isNew, isDel, sparse, sparseCols, cellRange,
    activeCol, editingCol, editingInitial, fillCols, fillText, dirtyCols, selectedColSet, hitCols,
    currentHitCol, leftPad, rightPad, handlers } = props
  const cellStyles = cellStylesOf(widths)
  const padCell = (w: number) => w > 0
    ? <td aria-hidden style={{ width: w, minWidth: w, maxWidth: w, padding: 0, border: 'none' }} />
    : null
  // className 用字符串拼接代替数组 + filter + join：宽表一屏上千个单元格，这一步会建上万临时数组
  let rowCls = ''
  if (rowHl) rowCls += ' selected'
  if (multisel) rowCls += ' multisel'
  if (inBand) rowCls += ' cell-band'
  if (isNew) rowCls += ' row-new'
  if (isDel) rowCls += ' row-del'
  return (
    <tr data-row={absoluteIndex} className={rowCls.trim()}>
      {showRowNumbers && <td className="rownum" title={tPlain('点击选中整行，按住上下拖动可连续多选；Ctrl 加选、Shift 连选')}
        onMouseDown={e => { e.stopPropagation(); handlers.rowNumMouseDown(absoluteIndex, e) }}
        onContextMenu={e => { e.stopPropagation(); handlers.rowNumContextMenu(absoluteIndex, e) }}>
        {rowHl && <span className="row-marker">▶</span>}
        {isNew ? '*' : baseOffset + absoluteIndex + 1}
      </td>}
      {padCell(leftPad)}
      {cols.map((c, k) => {
        // 单元格文本：新增行的空值留白，其余与普通行一致（原 display() 每次调用都要建一个对象，这里直接出文本）
        const rv = r[c]
        let text: string
        let isNull: boolean
        if (rv === null || rv === undefined) {
          isNull = true
          text = isNew ? '' : 'NULL'
        } else if (typeof rv === 'object') {
          isNull = false
          text = (rv as any).__binary ? tPlain('[二进制 {n} B]', { n: (rv as any).size }) : JSON.stringify(rv)
        } else {
          isNull = false
          text = String(rv)
        }
        const isEditing = editingCol === c
        const inFill = !!fillCols?.has(c)
        if (inFill && !isEditing && fillText != null) {
          isNull = fillText === 'NULL'
          text = fillText
        }
        const ci = colStart + k
        const inSel = sparse
          ? !!sparseCols?.has(c)
          : !!cellRange && ci >= cellRange.c1 && ci <= cellRange.c2
        let cls = ''
        if (isEditing) cls += ' editing'
        if (isEditing && inFill) cls += ' fill-edit'
        if (isNull) cls += ' null'
        if (numCols.has(c)) cls += ' num'
        if (inSel) {
          cls += ' cell-selected'
          // 块外沿只在选区边界上描边，块内部保持格线
          if (sparse) cls += ' sel-sparse'
          else if (cellRange) {
            if (absoluteIndex === cellRange.r1) cls += ' sel-t'
            if (absoluteIndex === cellRange.r2) cls += ' sel-b'
            if (ci === cellRange.c1) cls += ' sel-l'
            if (ci === cellRange.c2) cls += ' sel-r'
          }
        }
        if (activeCol === c) cls += ' cell-active'
        if (dirtyCols?.has(c)) cls += ' dirty'
        if (selectedColSet.has(c)) cls += ' col-selected'
        if (hitCols?.has(c)) cls += ' hl'
        if (currentHitCol === c) cls += ' hl-active'
        return <td key={c} className={cls.trim()}
          title={text}
          style={cellStyles[c]}
          onMouseDown={e => handlers.cellMouseDown(absoluteIndex, c, e)}
          onMouseEnter={() => handlers.cellMouseEnter(absoluteIndex, c)}
          onContextMenu={e => handlers.cellContextMenu(absoluteIndex, c, e)}
          onDoubleClick={() => handlers.cellDoubleClick(absoluteIndex, c)}>
          {isEditing
            ? <CellEditor initial={editingInitial} onInput={handlers.draftInput} onCommit={handlers.commit} onCancel={handlers.cancel} onTab={isNew ? handlers.tabMove : undefined} />
            : text}
        </td>
      })}
      {padCell(rightPad)}
    </tr>
  )
})

export function DataGrid({ columns, rows: sourceRows, readOnly, readOnlyWhy, totalEstimated, provenEmptyPage, ctx, total, page = 1, pageSize = 100, sorts, filterFields, onPage, onSortsChange, onChanged, virtual, tableName, view, onView, onActiveCell, bottomSlot, columnTypeMap, columnCommentMap, onCellPatched, durationMs, stageEdits, onRefresh, onRowsCommitted, onSeamlessRefresh, rowOffset, hideStatus, onPendingCount, singleHeader, onPendingSql, cornerSlot, onEditingDirty, onApplyingChange, onExport }: Props) {
  // 只订阅用到的两个设置字段（性能组 10）：此前订阅整个 settings，
  // 改主题/语言/字号等任意设置都会重渲染每个挂载网格的全部单元格
  const { showRowNumbers, gridZebra, toast } = useStore(useShallow(s => ({
    showRowNumbers: s.settings.showRowNumbers, gridZebra: s.settings.gridZebra, toast: s.toast
  })))
  /** 本地显示行：暂存编辑先改这里，点「应用」才真正写库 */
  const [localRows, setLocalRows] = useState(sourceRows)
  /**
   * 自己提交后回写外层的那份行集：外层原样引用传回时这不是「新结果集」，
   * 不能清选中/暂存/活动格，否则提交完整个数据框闪一下（DBX 原地更新不闪）。
   */
  const committedRowsRef = useRef<Record<string, any>[] | null>(null)
  /**
   * 无缝刷新（新增成功补生成值）替换行集时要保留的滚动位置：
   * 旧数据先顶着，新数据就绪整份替换，选中/滚动/列宽都不动。
   */
  const seamlessSwapRef = useRef<{ top: number; left: number; swapped: boolean; at: number } | null>(null)
  const rows = localRows
  /** 单元格文本（null 显示空串，对象转 JSON）—— 查找与导出都要用，定义在最前面避免 TDZ */
  const cellText = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
  const [pending, setPending] = useState<Record<string, { row: number; col: string; value: any }>>({})
  /** 批量应用暂存修改的进度（非 null 表示逐条写库进行中，中央浮层与外部拦截据此联动） */
  const [applyProgress, setApplyProgress] = useState<{ done: number; total: number } | null>(null)
  /** 暂存的新增行 / 删除行（查询结果集：＋ 加一行、− 删选中行，点 ✓ 一起写库） */
  const [newRows, setNewRows] = useState<number[]>([])
  const [delRows, setDelRows] = useState<number[]>([])
  /**
   * 粘贴进来的「自增列原值」：key = `行:列`。
   * 粘贴时保留源行的 id 显示（能看到完整一行），但提交时若用户没改过它，
   * 就跳过这一列交给数据库生成 —— 否则必然撞主键。改过则按用户的值插。
   */
  const [pastedAuto, setPastedAuto] = useState<Record<string, any>>({})
  const isNewRow = (i: number) => newRows.includes(i)
  // 行状态用 Set 查（滚动时每帧对每行做 includes 是 O(n²)，结果集大时纯属拖慢帧率）
  const newSet = useMemo(() => new Set(newRows), [newRows])
  const delSet = useMemo(() => new Set(delRows), [delRows])
  const pendingCount = Object.keys(pending).length + newRows.length + delRows.length
  /**
   * 外层行集变化分三类，只有真·新结果集才重置：
   * 1. 自己提交回写的那份（committedRowsRef 命中）：本地行已是提交后行集，
   *    什么都不动——选中、滚动、列宽、活动格全保留，提交不闪；
   * 2. 无缝刷新替换（新增补生成值）：换行集但保留选中/滚动（越界才夹回）；
   * 3. 刷新/翻页/排序的新结果集：暂存与选区重置（原有行为）。
   */
  const prevSourceRef = useRef(sourceRows)
  useEffect(() => {
    if (prevSourceRef.current === sourceRows) return
    prevSourceRef.current = sourceRows
    if (committedRowsRef.current === sourceRows) { committedRowsRef.current = null; return }
    setLocalRows(sourceRows)
    // 无缝刷新失败/迟迟不回时标记过期作废，避免下一次翻页被误当无缝替换保留滚动
    if (seamlessSwapRef.current && Date.now() - seamlessSwapRef.current.at > 15000) seamlessSwapRef.current = null
    if (seamlessSwapRef.current) {
      seamlessSwapRef.current.swapped = true
      const n = sourceRows.length
      const clampRow = (r: number) => (n > 0 ? Math.min(r, n - 1) : null)
      setSelected(s => (s == null ? s : clampRow(s)))
      setSelectedRows(list => list.filter(r => r < n))
      if (activeCell) {
        const r = clampRow(activeCell.row)
        const next = r == null ? null : { ...activeCell, row: r }
        setActiveCell(next); onActiveCell?.(next)
      }
      setCellAnchor(c => {
        if (!c) return c
        const r = clampRow(c.row)
        return r == null ? null : { ...c, row: r }
      })
      setSparseCells(set => new Set([...set].filter(k => Number(k.slice(0, k.indexOf('\u0000'))) < n)))
      // 行数/偏移没变时滚动重置 effect 不会跑，这里兜底恢复并清标记；
      // 变了则由那个 effect 消费标记恢复（它在本地行更新后的渲染里跑）
      const pos = seamlessSwapRef.current
      requestAnimationFrame(() => {
        if (seamlessSwapRef.current !== pos) return
        seamlessSwapRef.current = null
        const el = scrollRef.current
        if (el) { el.scrollTop = pos.top; el.scrollLeft = pos.left }
      })
      return
    }
    setPending({}); setNewRows([]); setDelRows([]); setPastedAuto({})
    setSelectedRows([]); setSelectedCols([]); anchorRow.current = null; anchorCol.current = null
    setCellAnchor(null); setActiveCell(null); onActiveCell?.(null); setSparseCells(new Set())
    setSelMode('cell')
  }, [sourceRows])
  const { t, m, lang, friendly } = useI18n()
  /** initial 记录进入编辑前的原文，用于判断是否真的改过（NULL 单元格双击后直接回车不会被写成空串） */
  const [editing, setEditing] = useState<{ row: number; col: string; initial: string; seed?: string; fill?: Array<{ row: number; col: string }> } | null>(null)
  /** 多格选区键盘填值：编辑期间把草稿同步显示到选区内所有格（回车才真正暂存） */
  const [fillText, setFillText] = useState<string | null>(null)
  useEffect(() => { if (!editing) setFillText(null) }, [editing])
  /** 追加新行的下一个行号：同一批里连点 ＋ 时 localRows.length 来不及更新，靠它在批内递增保唯一；行集一落地就清掉 */
  const addRowIdxRef = useRef<number | null>(null)
  useEffect(() => { addRowIdxRef.current = null }, [localRows])
  /** 编辑框里的文本放 ref：敲键不再重绘整张网格，网格只在「没改过 ↔ 改过」翻转时重绘一次 */
  const draftRef = useRef('')
  const [selected, setSelected] = useState<number | null>(null)
  /**
   * 选择：Ctrl 点击可多选整行；点击表头选中整列（Ctrl 点击多列）。
   * `selected` 仍保留为「最后点击的那一行」，供原有行操作（− / 删除）直接复用。
   */
  const [selectedRows, setSelectedRows] = useState<number[]>([])
  const [selectedCols, setSelectedCols] = useState<string[]>([])
  /**
   * 选区模式：
   * cell = 点了某个单元格（复制走单元格）；row = 点行首选中整行（复制走整行）；
   * col = 点表头选中整列。没有这个标志时，点过单元格就永远抢不到整行复制。
   */
  const [selMode, setSelMode] = useState<'cell' | 'row' | 'col'>('cell')
  const anchorRow = useRef<number | null>(null)
  const anchorCol = useRef<string | null>(null)
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; col: string } | null>(null)
  const [editingDirty, setEditingDirty] = useState(false)
  useEffect(() => { onEditingDirty?.(editingDirty) }, [editingDirty, onEditingDirty])
  /**
   * 暂存显示计数（口径统一）：编辑中未确认的改动只在还没被算进去时 +1 ——
   * 新增行已按行计、已暂存格已按格计，编辑中不再重复加（此前新行编辑中 2 处、回车后 1 处）。
   * 上报外层的就是这个数，外层底栏不要再自己 +editingDirty。
   */
  const displayPendingCount = stagedDisplayCount({
    pendingKeys: Object.keys(pending), newRows, delRows, editing, editingDirty
  })
  useEffect(() => { onPendingCount?.(displayPendingCount) }, [displayPendingCount, onPendingCount])
  const [range, setRange] = useState({ start: 0, end: 80 })
  const [rowH, setRowH] = useState(ROW_H)
  const [menu, setMenu] = useState<{ x: number; y: number; row: number; col: string } | null>(null)
  /** 最近一次点选的单元格：菜单命令（编辑 / 查询菜单）作用于它 */
  const [activeCell, setActiveCell] = useState<{ row: number; col: string } | null>(null)
  /** 矩形选区的起点；与 activeCell（终点）合起来就是单元格块选区 */
  const [cellAnchor, setCellAnchor] = useState<{ row: number; col: string } | null>(null)
  /**
   * Ctrl/Cmd 点选的离散单元格（`行\u0000列`）：
   * 可跨行跨列累加，再点一次取消；与矩形块选区互斥，复制时按行分组、列升序输出 TSV。
   */
  const [sparseCells, setSparseCells] = useState<Set<string>>(new Set())
  /** 拖选进行中：mousedown 置位，window mouseup 复位（见下方 effect） */
  const dragSelect = useRef(false)
  /**
   * 行号列 / 表头拖动连选（Excel 风格）：锚行、锚列（null 表示未在拖）。
   * 只按 mousedown 起手、window mousemove 扩展，不依赖每个单元格的 mouseenter，
   * 这样指针拖出可见区（自动滚动）或拖进数据区也能继续扩选。
   */
  const dragRow = useRef<number | null>(null)
  const dragCol = useRef<string | null>(null)
  const dragRaf = useRef(0)
  const dragPt = useRef({ x: 0, y: 0 })
  /** 拖动期间用最新的行数/可见列（effect 只挂一次，不随渲染重挂监听） */
  const dragLive = useRef({ rowCount: 0, cols: [] as string[] })
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [hitIndex, setHitIndex] = useState(0)
  const [useRegex, setUseRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [hiddenCols, setHiddenCols] = useState<string[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  /**
   * 提交落位前记下滚动位置：删行/新增行使行数变化时虚拟滚动的回顶逻辑
   * 会把视图打回顶部（闪一下）。awaitSwap=true 表示还要等无缝刷新替换行集，
   * 标记保留到替换完成；否则只护住本次落位，下一帧自动清掉不误伤翻页。
   */
  const preserveScrollOnCommit = (awaitSwap: boolean) => {
    const el = scrollRef.current
    const pos = { top: el?.scrollTop || 0, left: el?.scrollLeft || 0, swapped: !awaitSwap, at: Date.now() }
    seamlessSwapRef.current = pos
    if (!awaitSwap) {
      requestAnimationFrame(() => { if (seamlessSwapRef.current === pos) seamlessSwapRef.current = null })
    }
  }
  /** 提交后行集原地落位并回写外层基线（不整表重取、网格不卸载） */
  const commitRowsLocally = (nextRows: Record<string, any>[], totalDelta: number) => {
    setLocalRows(nextRows)
    if (onRowsCommitted) {
      committedRowsRef.current = nextRows
      onRowsCommitted(nextRows, totalDelta)
    }
  }
  /** 单格直写成功后原地补丁（本地行 + 外层基线），不再整表刷新闪一下 */
  const patchCellLocally = (row: number, col: string, value: any) => {
    const nextRows = localRows.map((r, i) => (i === row ? { ...r, [col]: value } : r))
    // 逐格补基线：本地行可能含未提交暂存，整份回写会把暂存误当已保存基线
    if (onCellPatched) { setLocalRows(nextRows); onCellPatched(row, col, value) }
    else if (onRowsCommitted && !pendingCount) commitRowsLocally(nextRows, 0)
    else setLocalRows(nextRows)
  }
  /** 单行直删成功后原地移除并平移选中，不再整表刷新闪一下 */
  const removeRowLocally = (idx: number) => {
    // 还有暂存时行号平移会错位、整份回写会吸收暂存：退回整表刷新清暂存
    if (pendingCount) { if (onRefresh) onRefresh(); else onChanged?.(); return }
    preserveScrollOnCommit(false)
    const nextRows = localRows.filter((_, i) => i !== idx)
    commitRowsLocally(nextRows, -1)
    setSelected(s => (s == null ? s : s > idx ? s - 1 : s === idx ? (nextRows.length ? Math.min(idx, nextRows.length - 1) : null) : s))
    if (!onRowsCommitted) onChanged?.()
  }
  // 注意：hook 必须无条件调用（查询结果集的 ctx 会在运行后由无到有）
  const tmInCtx = useStore(s => (ctx ? s.tableMeta[tableKey(ctx.connId, ctx.database, ctx.table)] : undefined))
  const tm = ctx ? tmInCtx : undefined
  /**
   * M-01：定位行必须用真实主键。无主键表以前退回「第一列」拼 WHERE，
   * 第一列有重复值时一次改写/删除多行，界面还报「已应用 1 处修改」。
   */
  const requirePk = (): string[] | null => {
    if (!tm) { toast(t('表结构尚未加载，请稍后再试'), 'info'); return null }
    const pks = tm.primaryKeys || []
    if (!pks.length) { toast(t('该表没有主键，无法安全定位行；请在表设计器中设置主键后再编辑'), 'err'); return null }
    return pks
  }
  const columnTypes = useMemo(() => {
    const map: Record<string, string> = { ...(columnTypeMap || {}) }
    tm?.columns.forEach(c => { map[c.name] = c.type })
    return map
  }, [tm, columnTypeMap])
  /** 列备注（列名 → 注释/备注）：表视图取 tableMeta 的列注释，悬浮表头时显示 */
  const columnComments = useMemo(() => {
    const map: Record<string, string> = { ...(columnCommentMap || {}) }
    tm?.columns.forEach(c => { if (c.comment) map[c.name] = c.comment })
    return map
  }, [tm, columnCommentMap])
  /** 表头悬浮提示：字段名 / 类型 / 备注（延迟一点出现，避免扫过表头时乱闪） */
  const [colTip, setColTip] = useState<{ col: string; left: number; top: number } | null>(null)
  const colTipTimer = useRef<number | null>(null)
  const hideColTip = useCallback(() => {
    if (colTipTimer.current != null) { window.clearTimeout(colTipTimer.current); colTipTimer.current = null }
    setColTip(null)
  }, [])
  const showColTip = (col: string, el: HTMLElement) => {
    if (colTipTimer.current != null) window.clearTimeout(colTipTimer.current)
    // 正在横向拖选多列时不要弹列信息浮层，避免挡视线
    if (dragCol.current != null) return
    colTipTimer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect()
      // 提示框最大宽 340：靠右的列往左收一点，避免被窗口右边界裁掉
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 348))
      setColTip({ col, left, top: r.bottom + 6 })
    }, 160)
  }
  useEffect(() => () => { if (colTipTimer.current != null) window.clearTimeout(colTipTimer.current) }, [])

  /**
   * 结果集列：空表（0 行）时后端不给列元数据，`columns` 会是空数组
   * → 表头空白、粘贴也无处落。用表结构的列名补一份。
   */
  const baseColumns = useMemo(
    () => (columns.length ? columns : (tm?.columns?.map(c => c.name) || [])),
    [columns, tm]
  )
  // 记忆化：此前有隐藏列时每帧 filter 出新数组，连带 colIndex/列宽/行 memo 全部失效
  const visibleColumns = useMemo(
    () => (hiddenCols.length ? baseColumns.filter(c => !hiddenCols.includes(c)) : baseColumns),
    [baseColumns, hiddenCols]
  )
  /** 列名 → 可见列下标：矩形选区与复制都按可见列顺序算，隐藏列不参与 */
  const colIndex = useMemo(() => new Map(visibleColumns.map((c, i) => [c, i])), [visibleColumns])
  /**
   * 单元格矩形选区：cellAnchor 是起点，activeCell 是终点。
   * 行用结果集绝对下标，列用可见列下标；任一端列被隐藏时视为没有选区。
   */
  const cellRange = useMemo(() => {
    if (selMode !== 'cell' || sparseCells.size > 0 || !cellAnchor || !activeCell) return null
    const a = colIndex.get(cellAnchor.col), b = colIndex.get(activeCell.col)
    if (a == null || b == null) return null
    return {
      r1: Math.min(cellAnchor.row, activeCell.row), r2: Math.max(cellAnchor.row, activeCell.row),
      c1: Math.min(a, b), c2: Math.max(a, b)
    }
  }, [selMode, sparseCells, cellAnchor, activeCell, colIndex])
  /** 自增列：粘贴/新增时可以不写，交给数据库生成（否则「复制一行再插一条」必撞主键） */
  const autoIncr = useMemo(
    () => new Set((tm?.columns || []).filter(c => c.autoIncrement).map(c => c.name)),
    [tm]
  )
  const colKey = visibleColumns.join('\u0000')
  /**
   * 手动列宽（列名 → px）：拖动表头右边界或双击自适应后记在这里，覆盖下面的自动估算。
   * 换一个结果集（列集变化）就清空 —— 否则上一份结果的宽度会串到同名列上。
   */
  const widthCacheKey = gridWidthCacheKey(ctx, tableName, baseColumns)
  /**
   * 自动列宽缓存：按「表 + 可见列集」只算一次，行内容变化（单元格编辑 / 批量粘贴 /
   * 提交后回写）不再重算 —— 否则粘贴一个更长的值就会把列撑宽、挤动后面的列。
   * 想按内容重新定宽仍可双击表头右边界自适应。
   */
  const autoWidthsRef = useRef<{ key: string; widths: Record<string, number> }>({ key: '', widths: {} })
  /**
   * 列宽：按「表头 + 前 60 行内容」估算，夹在 80–320px 之间。
   * 之前不设宽度，60 列的表会被浏览器均分到 20 多像素，GUID / 时间列全成省略号；
   * 现在给出最小宽度后表格自然横向滚动。
   */
  const colWidths = useMemo(() => {
    const autoKey = `${widthCacheKey}\u0002${colKey}`
    if (autoWidthsRef.current.key === autoKey) return autoWidthsRef.current.widths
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
    autoWidthsRef.current = { key: autoKey, widths: w }
    return w
  }, [widthCacheKey, colKey, visibleColumns, rows])
  // state 与键配对：换键时绝不把上一张表的宽度写进新键（串宽）
  const [widthState, setWidthState] = useState<{ key: string; widths: Record<string, number> }>(
    () => ({ key: widthCacheKey, widths: userWidthsCache.get(widthCacheKey) || {} })
  )
  const userWidths = widthState.key === widthCacheKey
    ? widthState.widths
    // ctx 异步解析前后键翻转（表名兜底 → 连接/库/表）：同表同列集时沿用已拖宽度
    : (ctx?.table && tableName === ctx.table && widthState.key.startsWith(`${tableName}\u0001`)
      ? widthState.widths
      : userWidthsCache.get(widthCacheKey) || {})
  const setUserWidths = (fn: (prev: Record<string, number>) => Record<string, number>) => {
    const next = fn(userWidths)
    if (next === userWidths) return
    userWidthsCache.set(widthCacheKey, next)
    setWidthState({ key: widthCacheKey, widths: next })
  }
  useEffect(() => () => document.body.classList.remove('col-resizing'), [])
  const finalWidthsRaw = useMemo(() => ({ ...colWidths, ...userWidths }), [colWidths, userWidths])
  // 宽度没真变就保持同一引用：colWidths 随 rows 引用变化重算（改一格就换新对象），
  // 不稳定化会让行 memo 在每次单元格提交后全表失效
  const finalWidthsRef = useRef<Record<string, number>>({})
  const finalWidths = useMemo(() => {
    const prev = finalWidthsRef.current
    const keys = Object.keys(finalWidthsRaw)
    if (keys.length === Object.keys(prev).length && keys.every(k => prev[k] === finalWidthsRaw[k])) return prev
    finalWidthsRef.current = finalWidthsRaw
    return finalWidthsRaw
  }, [finalWidthsRaw])
  /** 网格容器宽（recomputeCols 量）：窄列铺满用，窗口/侧栏变化经 ResizeObserver 跟上 */
  const [containerW, setContainerW] = useState(0)
  /**
   * 展示列宽：列宽总和小于容器时按比例铺满（手动列保持原宽、其余分摊，
   * 全手动时末列弹性），右侧不再大片空白；宽表总和 ≥ 容器时与 finalWidths
   * 同一引用，横向滚动不变。只算展示、不写 userWidthsCache，列宽记忆不被破坏。
   */
  const displayWidths = useMemo(
    () => stretchColumnWidths(visibleColumns, finalWidths, new Set(Object.keys(userWidths)),
      containerW - (showRowNumbers ? ROWNUM_W : 0)),
    [visibleColumns, finalWidths, userWidths, containerW, showRowNumbers]
  )
  /**
   * 拖拽列右边界调宽。
   * 只改这一列：其它列的宽度保持不动，表格总宽随之变化，超出容器就横向滚动。
   */
  const startResize = (col: string, e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation()
    const startX = e.clientX
    // 起点用展示宽（窄列铺满后的实际宽）：拖到哪手动宽就记到哪，其余列重新分摊铺满
    const startW = displayWidths[col] ?? 120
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
  /** 双击列右边界：按该列内容最长值自适应宽度 */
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
   * 在状态栏左侧直接显示这条「还没跑」的 DML，让用户看清要写什么。
   */
  const pushPendingSql = useCallback(() => {
    if (!onPendingSql) return
    // 正在编辑且已改过原文时也要显示待执行的 UPDATE：小勾此时必须可点，状态栏同步跟上
    const cells = Object.values(pending)
    const draft = draftRef.current
    const liveValue = draft === 'NULL' ? null : draft
    const liveCells = editingDirty && editing
      ? (editing.fill && editing.fill.length > 1
          ? [...cells, ...editing.fill
              .filter(t => !newRows.includes(t.row) && !delRows.includes(t.row))
              .map(t => ({ row: t.row, col: t.col, value: liveValue }))]
          : (!newRows.includes(editing.row) && !delRows.includes(editing.row)
              ? [...cells, { row: editing.row, col: editing.col, value: liveValue }]
              : cells))
      : cells
    if (!ctx) { onPendingSql(''); return }
    const pks = tm?.primaryKeys || []
    if (!pks.length) { onPendingSql(''); return }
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
    const plans = planRowUpdates(liveCells, sourceRows, pks, new Set([...newRows, ...delRows]))
    const plan = plans[plans.length - 1]
    if (!plan) { onPendingSql(''); return }
    const where = pks.map(k => `${q(k)} = ${lit(plan.key[k])}`).join(' AND ')
    const sets = Object.entries(plan.values).map(([c, v]) => `${q(c)} = ${lit(v)}`).join(', ')
    onPendingSql(`UPDATE ${q(ctx.database)}.${q(ctx.table)} SET ${sets} WHERE ${where}`)
    // rows / columns 变化时也重算（换页后行号含义变了）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onPendingSql, pending, rows, sourceRows, localRows, columns, ctx?.table, ctx?.database, tm, newRows, delRows, editingDirty, editing])
  useEffect(() => { pushPendingSql() }, [pushPendingSql])
  /**
   * 敲键时状态栏那条 DML 也要跟着变，但推给外层会连带整张表重绘：
   * 停手 600ms 才推一次，连续打字期间完全不推。
   */
  const pushPendingSqlRef = useRef(pushPendingSql)
  useEffect(() => { pushPendingSqlRef.current = pushPendingSql }, [pushPendingSql])
  const previewTimer = useRef<number | null>(null)
  useEffect(() => () => { if (previewTimer.current) window.clearTimeout(previewTimer.current) }, [])
  const onDraftInput = (v: string) => {
    draftRef.current = v
    if (editing?.fill) setFillText(v)
    setEditingDirty(editing?.fill ? true : v !== editing?.initial)
    if (previewTimer.current) window.clearTimeout(previewTimer.current)
    previewTimer.current = window.setTimeout(() => pushPendingSqlRef.current(), 600)
  }
  const cancelEditing = () => { setEditing(null); setEditingDirty(false) }
  /**
   * 进入单元格编辑的统一入口（双击 / F2 / 右键「编辑单元格」/ 选中后打字共用，组D 14a）。
   * 只读时明确提示原因——此前双击只读网格毫无反应，用户以为编辑功能坏了。
   * fill 用于「多格选区键盘填值」：编辑期间选区保持不动，草稿实时显示到选区内所有格，
   * 回车一次性暂存全部格；Esc 取消则全部还原。
   */
  const beginEdit = (row: number, col: string, seed?: string, fill?: Array<{ row: number; col: string }>) => {
    if (readOnly || !ctx) {
      toast(readOnlyWhy || t('当前结果为只读，不能编辑'), 'info')
      return
    }
    if (delRows.includes(row)) { toast(t('该行已标记删除，取消删除标记后再编辑'), 'info'); return }
    const v = rows[row]?.[col]
    const init = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v))
    // 选中单元格后直接打字：编辑框以敲下的字符作为初始内容（替换原值），initial 仍记原值供提交比对
    const seeded = seed !== undefined
    const batch = !!fill && fill.length > 1
    draftRef.current = seeded ? seed : init
    setFillText(batch ? draftRef.current : null)
    // 批量填值可能改到选区内别的格（哪怕起手字符和活动格原值相同），必须标脏才能被 ✓ / flushEditing 带走
    setEditingDirty(batch ? true : (seeded && seed !== init))
    if (!batch) {
      // 编辑走单元格选区：清掉整行/整列选区，否则被编辑的整行会铺满蓝底
      setSelectedRows([]); setSelectedCols([]); setSelected(null)
      anchorRow.current = null; anchorCol.current = null
      if (sparseCells.size) setSparseCells(new Set())
      setActiveCell({ row, col }); setCellAnchor({ row, col }); setSelMode('cell')
    }
    onActiveCell?.({ row, col })
    setEditing({ row, col, initial: init, seed, fill: batch ? fill : undefined })
  }
  /**
   * 键盘进入编辑（打字 / F2）时落在哪个格：
   * 整列选区 → 首行（跳过已删行）的第一个选中列；整行选区 → 选中行的第一个可见列；
   * 矩形框选 → 选区锚点（起点，与 Excel 一致，不是拖动终点）；Ctrl 离散点选 → 活动格，
   * 活动格已被取消时落到最左上的所选格；单格 → 活动格。
   */
  const cellEditTarget = (): { row: number; col: string } | null => {
    if (selMode === 'col') {
      const col = visibleColumns.find(c => selectedCols.includes(c))
      if (!col) return null
      const row = rows.findIndex((_, i) => !delRows.includes(i))
      return row >= 0 ? { row, col } : null
    }
    if (selMode === 'row') {
      const row = selected ?? (selectedRows.length ? Math.min(...selectedRows) : -1)
      const col = visibleColumns[0]
      return row >= 0 && col ? { row, col } : null
    }
    if (sparseCells.size) {
      if (activeCell) return activeCell
      let best: { row: number; col: string } | null = null
      let bestKey = Infinity
      for (const k of sparseCells) {
        const sep = k.indexOf('\u0000')
        const row = Number(k.slice(0, sep)), col = k.slice(sep + 1)
        const ci = colIndex.get(col)
        if (ci == null || row < 0 || row >= rows.length) continue
        const key = row * 100000 + ci
        if (key < bestKey) { bestKey = key; best = { row, col } }
      }
      return best
    }
    if (cellAnchor && activeCell) return cellAnchor
    return activeCell
  }
  /**
   * 多格选区（整列 / 矩形框选 / Ctrl 离散点选）里可批量填值的格：键盘输入对选区内所有格生效
   * （「批量修改」）。整行选区（点行号）不参与批量填值，避免顺手把整行所有列都覆盖掉。
   * 跳过已删行与数据库生成列（ObjectId）。
   */
  const selectionFillCells = (): Array<{ row: number; col: string }> | undefined => {
    if (selMode === 'row') return undefined
    const cells: Array<{ row: number; col: string }> = []
    const push = (row: number, col: string) => {
      if (row < 0 || row >= rows.length || delRows.includes(row) || !rows[row]) return
      if (/ObjectId/.test(columnTypes[col] || '')) return
      cells.push({ row, col })
    }
    if (selMode === 'col') {
      const cols = selectedCols.filter(c => colIndex.has(c))
      for (let row = 0; row < rows.length; row++) for (const col of cols) push(row, col)
      return cells.length > 1 ? cells : undefined
    }
    if (sparseCells.size) {
      sparseCells.forEach(k => {
        const sep = k.indexOf('\u0000')
        push(Number(k.slice(0, sep)), k.slice(sep + 1))
      })
    } else if (cellRange) {
      for (let row = cellRange.r1; row <= cellRange.r2; row++) {
        for (let ci = cellRange.c1; ci <= cellRange.c2; ci++) {
          const col = visibleColumns[ci]
          if (col != null) push(row, col)
        }
      }
    }
    return cells.length > 1 ? cells : undefined
  }
  /** F2 编辑当前活动单元格（与双击等价；焦点在输入框/编辑器/其它标签时不拦截） */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'F2' || e.ctrlKey || e.metaKey || e.altKey) return
      const el = scrollRef.current
      if (!el || el.offsetParent === null) return
      const pane = el.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')) return
      if (getFocusArea() !== 'grid') return
      const cell = cellEditTarget()
      if (!cell) return
      e.preventDefault(); e.stopPropagation()
      beginEdit(cell.row, cell.col)
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  })
  /** 选中单元格/行列/框选后直接打字：进入编辑，用键入的字符替换原值（与 Excel / Navicat 一致） */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      if (e.key.length !== 1) return // 只接可打印字符；方向键/功能键/F2 等另管
      const el = scrollRef.current
      if (!el || el.offsetParent === null) return
      const pane = el.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')) return
      if (getFocusArea() !== 'grid') return
      if (menu || findOpen) return
      if (readOnly || !ctx) return
      const cell = cellEditTarget()
      if (!cell || delRows.includes(cell.row)) return
      e.preventDefault(); e.stopPropagation()
      beginEdit(cell.row, cell.col, e.key, stageEdits ? selectionFillCells() : undefined)
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  })

  /** 行号基准：查询结果分页时由外层给出（跨页连续），表数据视图按页码推算 */
  const baseOffset = rowOffset ?? (total != null ? (page - 1) * pageSize : 0)
  /**
   * 数值列右对齐。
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
  const useVirtual = !!virtual && rows.length > VIRTUAL_THRESHOLD
  const visible = useVirtual ? rows.slice(range.start, range.end) : rows

  /**
   * 列虚拟化（性能组 4）：宽表（>40 列）只渲染横向视口附近的列，
   * 左右用等宽占位格撑住总宽。此前 200 列 × 47 可见行 = 9400 个单元格
   * 每帧全绘；现在窗口内约 15 列 ≈ 700 格。复制/导出/查找/选区都走数据
   * 而非 DOM，不受影响；编辑中的列强制留在窗口内，横滚时编辑框不被卸载丢草稿。
   */
  const useColVirtual = visibleColumns.length > COL_VIRTUAL_THRESHOLD
  const [colRange, setColRange] = useState({ start: 0, end: COL_VIRTUAL_THRESHOLD })
  const colOffsets = useMemo(() => {
    const o = [showRowNumbers ? ROWNUM_W : 0]
    for (const c of visibleColumns) o.push(o[o.length - 1] + (displayWidths[c] ?? 120))
    return o
  }, [visibleColumns, displayWidths, showRowNumbers])
  const recomputeCols = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    setContainerW(prev => (prev === el.clientWidth ? prev : el.clientWidth))
    if (visibleColumns.length <= COL_VIRTUAL_THRESHOLD) {
      setColRange(prev => (prev.start === 0 && prev.end === visibleColumns.length ? prev : { start: 0, end: visibleColumns.length }))
      return
    }
    const w = columnWindow(colOffsets, el.scrollLeft, el.clientWidth, COL_OVERSCAN_PX)
    setColRange(prev => (prev.start === w.start && prev.end === w.end ? prev : { start: w.start, end: w.end }))
  }, [visibleColumns.length, colOffsets])
  // 布局阶段量容器宽：首帧就铺满，不先窄后宽闪一下
  useLayoutEffect(() => { recomputeCols() }, [recomputeCols])
  // 容器尺寸变化（侧栏拖拽/窗口缩放/标签切回）后窗口要跟上，否则右侧露白或多渲染
  const recomputeColsRef = useRef(recomputeCols)
  recomputeColsRef.current = recomputeCols
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => recomputeColsRef.current())
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const colWin = (() => {
    const n = visibleColumns.length
    if (!useColVirtual || !n) return { start: 0, end: n, leftPad: 0, rightPad: 0 }
    let start = Math.max(0, Math.min(colRange.start, n - 1))
    let end = Math.max(start + 1, Math.min(colRange.end, n))
    // 编辑中的列必须留在窗口内：横滚把编辑框滚出窗口会卸载它，草稿与焦点一起丢
    const editCi = editing ? colIndex.get(editing.col) : undefined
    if (editCi != null) { start = Math.min(start, editCi); end = Math.max(end, editCi + 1) }
    return { start, end, leftPad: colOffsets[start] - colOffsets[0], rightPad: colOffsets[n] - colOffsets[end] }
  })()
  const windowCols = useMemo(
    () => (colWin.start === 0 && colWin.end === visibleColumns.length ? visibleColumns : visibleColumns.slice(colWin.start, colWin.end)),
    [visibleColumns, colWin.start, colWin.end]
  )
  const colSpan = windowCols.length + (showRowNumbers ? 1 : 0) + (colWin.leftPad > 0 ? 1 : 0) + (colWin.rightPad > 0 ? 1 : 0)

  /* —— 选择模型：整行多选 / 整列选择 / 单元格矩形选区 / Ctrl+C 复制所选 —— */
  const selectedRowList = () => (selectedRows.length
    ? selectedRows.slice().sort((a, b) => a - b)
    : selected != null ? [selected] : activeCell ? [activeCell.row] : [])
  /**
   * 单元格选区：
   * - 普通点击 → 只选中这一格（不再顺带整行蓝底）；
   * - Shift+点击 / 按住左键拖拽 → 从锚点扩展成矩形选区；
   * - Ctrl/Cmd+点击 → 离散点选（可跨行列累加，再点取消，见 toggleSparseCell）；
   * - 点行号、点表头会清掉单元格选区，回到整行 / 整列模式。
   */
  const selectCell = (row: number, col: string, extend: boolean) => {
    setSelectedRows([]); setSelectedCols([]); setSelected(null)
    anchorRow.current = null; anchorCol.current = null
    if (sparseCells.size) setSparseCells(new Set())
    if (extend && cellAnchor) {
      setActiveCell({ row, col }); onActiveCell?.({ row, col })
    } else {
      setCellAnchor({ row, col })
      setActiveCell({ row, col }); onActiveCell?.({ row, col })
    }
    setSelMode('cell')
  }
  /**
   * Ctrl/Cmd+点击单元格：离散多选。
   * - 已有矩形块时先把块内格子并入离散集，再切换当前格 → 「框选一块后再 Ctrl 加/减一格」也能接上；
   * - 点已选中的格 → 取消；点未选中的格 → 加入；
   * - 集合非空时把锚点落在最后点选的格上（之后 Shift+点击从它扩展），不保留活动格高亮；
   * - 集合清空时选区归零。
   */
  const toggleSparseCell = (row: number, col: string) => {
    setSelectedRows([]); setSelectedCols([]); setSelected(null)
    anchorRow.current = null; anchorCol.current = null
    const next = new Set(sparseCells)
    if (!next.size && cellRange) {
      for (let r = cellRange.r1; r <= cellRange.r2; r++) {
        for (let ci = cellRange.c1; ci <= cellRange.c2; ci++) {
          const c = visibleColumns[ci]
          if (c != null) next.add(`${r}\u0000${c}`)
        }
      }
    }
    const key = `${row}\u0000${col}`
    if (next.has(key)) next.delete(key); else next.add(key)
    setSparseCells(next)
    if (next.size) {
      setCellAnchor({ row, col })
      if (next.has(key)) { setActiveCell({ row, col }); onActiveCell?.({ row, col }) }
      else { setActiveCell(null); onActiveCell?.(null) }
    } else {
      setCellAnchor(null); setActiveCell(null); onActiveCell?.(null)
    }
    setSelMode('cell')
  }
  /** 离散选区 → 按行分组、同列升序的 TSV 文本 */
  const sparseSelectionText = () => {
    const picked: Array<{ row: number; ci: number; col: string }> = []
    sparseCells.forEach(k => {
      const sep = k.indexOf('\u0000')
      const row = Number(k.slice(0, sep))
      const col = k.slice(sep + 1)
      const ci = colIndex.get(col)
      if (ci == null || row < 0 || row >= rows.length) return
      picked.push({ row, ci, col })
    })
    picked.sort((a, b) => a.row - b.row || a.ci - b.ci)
    const lines: string[] = []
    let curRow = -1
    let cur: string[] = []
    for (const p of picked) {
      if (p.row !== curRow) {
        if (curRow >= 0) lines.push(cur.join('\t'))
        cur = []; curRow = p.row
      }
      cur.push(cellText(rows[p.row]?.[p.col]))
    }
    if (curRow >= 0) lines.push(cur.join('\t'))
    return { text: lines.join('\n'), count: picked.length }
  }
  // 拖选结束：复位标记并解除「禁止选中文字」，否则后续无法在单元格里拖选文本
  useEffect(() => {
    const up = () => {
      if (!dragSelect.current) return
      dragSelect.current = false
      document.body.classList.remove('grid-selecting')
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])
  /** 点行首（行号列）→ 选中整行；Ctrl 加选、Shift 连选 */
  const clickRowNum = (i: number, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) {
      const has = selectedRows.includes(i)
      const next = has ? selectedRows.filter(x => x !== i) : [...selectedRows, i]
      setSelectedRows(next)
      // 取消选中后光标要落在仍被选中的那一行，否则高亮行和「复制/删除」的目标行会错位
      setSelected(has ? (next.length ? next[next.length - 1] : null) : i)
      anchorRow.current = i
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
    setCellAnchor(null); setActiveCell(null); onActiveCell?.(null)
    if (sparseCells.size) setSparseCells(new Set())
    setSelMode('row')
  }
  /**
   * 行号列按下：先按 clickRowNum 定锚（单选 / Ctrl 加选 / Shift 连选），
   * 非 Ctrl 加选时进入「拖动连选多行」：按住往下（或往上、拖进数据区）拖即可整段选中，松手结束。
   */
  const rowNumMouseDown = (i: number, e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    clickRowNum(i, e)
    if (e.ctrlKey || e.metaKey) return
    // Shift 连选后继续拖：从原锚行继续扩，而不是从本次点击行重开
    dragRow.current = e.shiftKey && anchorRow.current != null ? anchorRow.current : i
    dragPt.current = { x: e.clientX, y: e.clientY }
    document.body.classList.add('grid-selecting')
  }
  /** 点 `#` 表头：全选 / 取消全选所有行 */
  const toggleAllRows = () => {
    if (rows.length === 0) return
    if (selectedRows.length >= rows.length) { setSelectedRows([]); setSelected(null) }
    else { setSelectedRows(rows.map((_, i) => i)); setSelected(0) }
    anchorRow.current = 0
    setSelectedCols([]); anchorCol.current = null
    setCellAnchor(null); setActiveCell(null); onActiveCell?.(null)
    if (sparseCells.size) setSparseCells(new Set())
    setSelMode('row')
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
    setSelectedRows([]); setSelected(null); setCellAnchor(null); setActiveCell(null); onActiveCell?.(null)
    if (sparseCells.size) setSparseCells(new Set())
    setSelMode('col')
  }
  /**
   * 表头按下：先按 clickHeader 定锚（单选 / Ctrl 加选 / Shift 连选），
   * 非 Ctrl 加选时进入「横向拖动连选多列」；列宽手柄与排序按钮各自处理，不抢事件。
   */
  const headerMouseDown = (c: string, e: React.MouseEvent) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest?.('.col-resizer, .th-sortbtn')) return
    e.preventDefault()
    clickHeader(c, e)
    if (e.ctrlKey || e.metaKey) return
    dragCol.current = e.shiftKey && anchorCol.current && visibleColumns.includes(anchorCol.current) ? anchorCol.current : c
    dragPt.current = { x: e.clientX, y: e.clientY }
    document.body.classList.add('grid-selecting')
  }
  /** 复制当前选区：整列 > 多选行 > 单元格矩形块 / Ctrl 离散点选 > 整行 > 单格 */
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
    // Ctrl 离散点选：按行分组输出被点选的格
    if (sparseCells.size) {
      const { text, count } = sparseSelectionText()
      if (count) {
        void copy(text, count > 1 ? t('已复制 {n} 个单元格', { n: count }) : t('已复制单元格'))
        return
      }
    }
    if (activeCell && rows[activeCell.row]) {
      // 矩形选区：按可见列顺序展开成 TSV 块（与 Excel 一致，可直接粘回网格）
      if (cellRange) {
        const rc = visibleColumns.slice(cellRange.c1, cellRange.c2 + 1)
        const lines: string[] = []
        for (let i = cellRange.r1; i <= cellRange.r2; i++) {
          lines.push(rc.map(c => cellText(rows[i]?.[c])).join('\t'))
        }
        const nr = cellRange.r2 - cellRange.r1 + 1
        void copy(lines.join('\n'), nr > 1 || rc.length > 1
          ? t('已复制 {r}×{c} 个单元格', { r: nr, c: rc.length })
          : t('已复制单元格'))
        return
      }
      void copy(cellText(rows[activeCell.row][activeCell.col]), t('已复制单元格'))
      return
    }
    if (selected != null && rows[selected]) {
      void copy(columns.map(c => cellText(rows[selected][c])).join('\t'), t('已复制整行'))
      return
    }
    toast(t('请先选择单元格或列'), 'info')
  }
  /**
   * 右键单元格：菜单动作作用于该格；点在选区（含 Ctrl 离散点选）外时把选区收拢到这一格。
   * 已选中单行/多行时点在选中行内的具体单元格上，同样算选区内：保留整行
   * 选中样式与选区不收拢为单格，复制/设为 NULL 按选中行走，与行号右键一致。
   */
  const openCellMenu = (row: number, col: string, e: React.MouseEvent) => {
    e.preventDefault()
    const ci = colIndex.get(col)
    // 整列多选（表头点/拖/Ctrl 多列）时右键落在已选列内：保留整列选区，
    // 右键的「设为 NULL / 设置 UUID 值 / 复制」才对整列（或多列）生效
    const inside = selectedCols.includes(col)
      || sparseCells.has(`${row}\u0000${col}`)
      || selectedRows.includes(row)
      || (!!cellRange && ci != null && row >= cellRange.r1 && row <= cellRange.r2 && ci >= cellRange.c1 && ci <= cellRange.c2)
    // 单元格查看器跟右键的这一格走，但不打断已经选好的矩形块（复制仍按整块来）
    onActiveCell?.({ row, col })
    if (!inside) {
      setSelectedRows([]); setSelectedCols([]); setSelected(null)
      if (sparseCells.size) setSparseCells(new Set())
      setCellAnchor({ row, col }); setActiveCell({ row, col })
      setSelMode('cell')
    }
    setMenu({ x: e.clientX, y: e.clientY, row, col })
  }
  /**
   * 右键行号区：与单元格右键同款菜单，动作作用于该行。
   * 先按整行选中（与左键点行号一致）；已在多选行内则保留多选，
   * 复制/设为 NULL 等按多选行走，与单元格右键落在选区内不收拢一致。
   * 菜单里的编辑/粘贴需要一个列，取首个可见列。
   */
  const openRowNumMenu = (row: number, e: React.MouseEvent) => {
    e.preventDefault()
    const col = visibleColumns[0] ?? columns[0]
    if (col == null) return
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      clickRowNum(row, e)
    } else if (selectedRows.length > 1 && selectedRows.includes(row)) {
      setSelected(row); anchorRow.current = row
      setSelectedCols([]); anchorCol.current = null
      setCellAnchor(null); setActiveCell(null)
      if (sparseCells.size) setSparseCells(new Set())
      setSelMode('row')
    } else {
      clickRowNum(row, e)
    }
    onActiveCell?.({ row, col })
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
      // 输入框/编辑器内由它们自己处理：网格自己的单元格编辑框（.grid-wrap 内）以及筛选框、搜索框、
      // 对话框输入等真实输入框一律放行原生复制；只有「点完网格后 DOM 焦点仍残留在上方 SQL 编辑器
      // .cm-editor」这一种残留情形才按网格处理，否则单格 Ctrl+C 会被当成「编辑器内」而复制不到单元格。
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')
        && (target.closest('.grid-wrap') || !target.closest('.cm-editor') || getFocusArea() !== 'grid')) return
      // 最后一次点击在对象树里 → 这是「复制表 / 复制限定名」，别抢成复制单元格
      if (getFocusArea() === 'tree') return
      // 文档里有选中的文字（网格单元格内的文字，或表属性面板 DDL / 触发器里的文本）：
      // 交给浏览器原生复制，只复制选中的片段。否则下面 preventDefault 会把整格（几千字符的 JSON）
      // 或网格当前单元格（点过单元格后 activeCell 还在）塞进剪贴板，看起来就像「选中的没复制上」。
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.toString().trim()) return
      if (!selectedCols.length && !selectedRows.length && selected == null && !activeCell && !sparseCells.size) return
      e.preventDefault(); e.stopPropagation()
      copySelection()
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  })
  /**
   * Ctrl+V：粘贴整行 / 多行。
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
      // 同 Ctrl+C：真实输入框（筛选框/搜索框/对话框）一律放行原生粘贴；只有点完网格后焦点仍留在
      // 上方 CodeMirror 的残留情形才按网格粘贴，否则筛选框里 Ctrl+V 会被抢走、值反被粘进结果集。
      if (target?.closest?.('input, textarea, .cm-editor, [contenteditable="true"]')
        && (target.closest('.grid-wrap') || !target.closest('.cm-editor') || getFocusArea() !== 'grid')) return
      // 最后一次点击在对象树里 → 这组 C/V 属于树（粘表），让 Sidebar 处理
      if (getFocusArea() === 'tree' || e.defaultPrevented) return
      // 选中的是网格外的文本（表属性面板 DDL 等）：这是文本编辑的 Ctrl+V，别把剪贴板内容粘进数据网格
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.anchorNode && !el.contains(sel.anchorNode)) return
      const rowAt = cellRange ? cellRange.r1 : activeCell ? activeCell.row : (selMode === 'row' ? (selectedRowList()[0] ?? null) : selected)
      const colAt = cellRange ? visibleColumns[cellRange.c1] : activeCell && selMode === 'cell' ? activeCell.col : (visibleColumns[0] || baseColumns[0])
      const rowIdx = rowAt == null ? rows.length : rowAt
      e.preventDefault()
      // 抢占后别再让 Sidebar 的冒泡监听看到：否则「网格里粘数据」还会顺带弹「复制表为」
      e.stopPropagation()
      // 多格选区（矩形块 / 离散点选 / 整列）→ 批量替换整个选区；单格 → 原单点粘贴
      void (async () => {
        if (await pasteIntoRange()) return
        void pasteInto(rowIdx, colAt)
      })()
    }
    // 捕获阶段监听：真实按键时焦点可能还留在上方 SQL 编辑器（.cm-content），
    // 编辑器/默认行为可能在冒泡前 preventDefault，导致冒泡阶段收到时已无法处理（Ctrl+V 没反应）。
    // 用捕获阶段先在 window 拿到事件，确认最后落点在网格后再 stopPropagation，不让事件流到编辑器。
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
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
    let start = Math.max(0, Math.floor(el.scrollTop / rowH) - OVERSCAN)
    const count = Math.ceil(el.clientHeight / rowH) + OVERSCAN * 2
    // 兜底：数据变短后旧 scrollTop 可能超出总高度（顶部占位虚高时浏览器不会自己夹回去），
    // 夹到最后一屏，保证窗口里始终有行可渲染
    if (start >= rows.length && rows.length > 0) {
      start = Math.max(0, Math.ceil(rows.length - count))
      if (el.scrollTop > start * rowH) el.scrollTop = start * rowH
    }
    const end = Math.min(rows.length, Math.max(start, start + count))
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
  /**
   * 翻页 / 切换每页行数 / 结果集行数变化时滚回顶部。
   * 否则旧滚动位置会落在新数据范围之外：虚拟窗口的 start 超过新 rows.length，一条可见行都算不出来，
   * 而巨大的顶部占位又把 scrollHeight 撑得很大、浏览器不会自动把 scrollTop 夹回去 —— 界面就白成一片。
   * 注意只在「偏移量或总行数」变化时重置：单元格补丁（rows 引用变、行数不变）不能把用户滚回顶部。
   */
  const dataKeyRef = useRef('')
  useEffect(() => {
    const key = `${rowOffset}:${rows.length}`
    const prev = dataKeyRef.current
    dataKeyRef.current = key
    if (!prev || prev === key) return
    const el = scrollRef.current
    if (!el) return
    // 无缝刷新替换（新增补生成值）：行数变了也不回顶，恢复提交前滚动位置，
    // 整个数据框不跳、不闪；虚拟窗口按恢复后的位置重算
    const seamless = seamlessSwapRef.current
    if (seamless) {
      // 提交当下本地行数先变（删行/新增行落位）也会进这里：先恢复滚动但
      // 不消费标记，等无缝刷新的新行集真正替换进来再消费，避免二次回顶
      if (seamless.swapped) seamlessSwapRef.current = null
      el.scrollTop = seamless.top
      el.scrollLeft = seamless.left
      recompute()
      return
    }
    if (!useVirtual) return
    el.scrollTop = 0
    recompute()
  }, [rowOffset, rows.length, useVirtual, recompute])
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
            if (sparseCells.size) {
              const { text, count } = sparseSelectionText()
              if (count) void copy(text, count > 1 ? t('已复制 {n} 个单元格', { n: count }) : t('已复制单元格'))
            } else if (selectedCols.length) {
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
          void exportRows((d.format || 'xlsx') as ExportFmt)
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

  /** 提交本格；返回是否落位成功（Tab 连续下一列靠它决定要不要前进，校验失败不前进） */
  const commit = async (): Promise<boolean> => {
    const cell = editing
    setEditing(null)
    setEditingDirty(false)
    if (!cell || !ctx || readOnly) return false
    const { row, col, initial } = cell
    const draft = draftRef.current
    // 多格选区键盘填值：把值一次性暂存到选区内所有值会变的格（回车/点别处提交都走这里）
    if (cell.fill && cell.fill.length > 1) {
      const value = draft === 'NULL' ? null : draft
      const targets = batchFillCells(cell.fill, value,
        (r, c) => localRows[r]?.[c], r => r >= localRows.length || delRows.includes(r))
      if (!targets.length) return true
      const edits: Record<number, Record<string, any>> = {}
      let next: typeof pending | null = null
      for (const tg of targets) {
        if (!edits[tg.row]) edits[tg.row] = {}
        edits[tg.row][tg.col] = value
        if (!isNewRow(tg.row)) {
          if (!next) next = { ...pending }
          next[`${tg.row}:${tg.col}`] = { row: tg.row, col: tg.col, value }
        }
      }
      if (next) setPending(next)
      setLocalRows(prev => prev.map((r, i) => (edits[i] ? { ...r, ...edits[i] } : r)))
      return true
    }
    if (draft === initial) return true
    const value = draft === 'NULL' ? null : draft
    // ObjectId 是文档身份，`$set` 时会被主进程剔掉，暂存了也提交不了；直接说清楚，别让它进待应用队列
    if (/ObjectId/.test(columnTypes[col] || '')) {
      toast(t('_id 由数据库生成，不支持修改'), 'info')
      return false
    }
    // 列类型校验放在点 ✓ 提交时统一做（applyPendingInner）：编辑/暂存阶段不拦也不提示，避免边改边被打断
    // 新增行无论哪种编辑模式都只在本地暂存：整行在点 ✓ 时拼成一条 INSERT
    if (isNewRow(row)) {
      setLocalRows(prev => prev.map((r, i) => i === row ? { ...r, [col]: value } : r))
      return true
    }
    // 表数据 / 查询结果统一走「暂存 → 应用」模式：回车只标洋红，点 ✓ 才写库。
    // 不做 toast —— 反馈就是洋红单元格 + 底栏「已暂存 N 处」。
    if (stageEdits) {
      setPending(prev => ({ ...prev, [`${row}:${col}`]: { row, col, value } }))
      setLocalRows(prev => prev.map((r, i) => i === row ? { ...r, [col]: value } : r))
      return true
    }
    // 非暂存模式回车即直接写库，没有「提交」这一步可依赖，必须当场校验，避免数据库静默转换/截断
    const invalid = validateCellValue(value, columnTypes[col], t)
    if (invalid) { toast(`${col}: ${invalid}`, 'err'); return false }
    const pks = requirePk()
    if (!pks) return false
    const key: any = {}
    for (const k of pks) key[k] = sourceRows[row]?.[k]
    const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, { [col]: value })
    if (res.ok) { toast(m(res.message), 'ok'); patchCellLocally(row, col, value); return true }
    toast(m(res.message), 'err')
    return false
  }

  /**
   * 新行编辑 Tab / Shift+Tab：先提交本格，再连续进入下一列 / 上一列编辑
   * （此前 Tab 焦点跳到「添加记录」按钮，填一行要反复双击）。
   * 末列 Tab 去下一条新增行首列；没有下一条就提交后退出编辑、活动格留在末列，
   * 不自动加行、不跳按钮。校验失败不前进（与回车一致，本格不落位）。
   */
  const tabMove = async (dir: 1 | -1) => {
    const cell = editing
    if (!cell) return
    const target = nextNewRowEditTarget(visibleColumns, cell.col, dir, newRows, cell.row)
    if (!(await commit())) return
    if (target) {
      // 虚拟滚动下目标行可能不在渲染窗口内：先滚过去，编辑框才挂得上、焦点才落得下
      if (useVirtual && scrollRef.current) {
        const el = scrollRef.current
        const top = target.row * rowH
        if (top < el.scrollTop || top > el.scrollTop + el.clientHeight - rowH * 2) {
          el.scrollTop = Math.max(0, top - 60)
        }
      }
      beginEdit(target.row, target.col)
    }
  }

  /**
   * 把正在编辑的单元格一并纳入本次提交。
   *  ✓ 在单元格仍处于编辑态时就可点；此前按钮按 pendingCount 禁用，
   * 而输入框失焦才会暂存，点禁用按钮既不会失焦也不会提交 —— 焦点被锁死。
   */
  const flushEditing = () => {
    if (!editingDirty || !editing) return { cells: Object.values(pending), effectiveRows: localRows }
    const { row, col } = editing
    const draft = draftRef.current
    const value = draft === 'NULL' ? null : draft
    // 多格选区键盘填值：所有值会变的选中格一起进暂存；单格/新增行与旧逻辑一致
    const batch = !!editing.fill && editing.fill.length > 1
    const targets = batch
      ? batchFillCells(editing.fill!, value,
          (r, c) => localRows[r]?.[c], r => r >= localRows.length || delRows.includes(r))
      : [{ row, col }]
    // 新增行整行拼一条 INSERT、本格不单独进 pending（与 commit 一致）：
    // 否则应用校验失败留下的 pending 会和新增行双计，暂存数又变 2 处
    const edits: Record<number, Record<string, any>> = {}
    let next: typeof pending = pending
    for (const tg of targets) {
      if (!edits[tg.row]) edits[tg.row] = {}
      edits[tg.row][tg.col] = value
      if (!isNewRow(tg.row)) next = { ...next, [`${tg.row}:${tg.col}`]: { row: tg.row, col: tg.col, value } }
    }
    // effectiveRows 是同步快照，apply 同 tick 读它组装 INSERT，
    // 不能读尚未生效的 localRows state，否则最后填的字段会丢
    const effectiveRows = localRows.map((r, i) => (edits[i] ? { ...r, ...edits[i] } : r))
    setLocalRows(effectiveRows)
    setPending(next)
    setEditing(null)
    setEditingDirty(false)
    return { cells: Object.values(next), effectiveRows }
  }
  const applyingRef = useRef(false)

  /**
   * 校验/应用出错时定位到出错的「那一格」：只选该单元格并滚进可视区。
   * 不用 setSelected(row)——那会把整行铺蓝，多格暂存时看不出到底哪列出错。
   */
  const locateCell = (row: number, col: string) => {
    setSelectedRows([]); setSelectedCols([]); setSelected(null)
    setCellAnchor({ row, col }); setActiveCell({ row, col }); setSelMode('cell')
    onActiveCell?.({ row, col })
    scrollHitIntoView({ row, col })
  }

  /** 应用所有暂存修改：先插新行，再改值，最后删行 */
  const applyPending = async () => {
    if (!ctx || readOnly || applyingRef.current) return
    applyingRef.current = true
    // 立即（同步）通知外层进入「修改中」：等 React 渲染再通知会留出一次点击的空窗
    onApplyingChange?.(true)
    try { await applyPendingInner() } finally { applyingRef.current = false; setApplyProgress(null); onApplyingChange?.(false) }
  }
  const applyPendingInner = async () => {
    if (!ctx || readOnly) return
    const { cells, effectiveRows } = flushEditing()
    if (!cells.length && !newRows.length && !delRows.length) { toast(t('没有待应用的修改'), 'info'); return }
    // 提交前统一校验：粘贴/批量填入的值不经过 commitCell，必须在这里兜底，
    // 否则非法文本会被数据库静默转换（DECIMAL←'abc' 变 0）而界面报「已应用」
    for (const c of cells) {
      const invalid = validateCellValue(c.value, columnTypes[c.col], t)
      if (invalid) { locateCell(c.row, c.col); toast(`${c.col}: ${invalid}`, 'err'); return }
    }
    // M-01：没有主键就不能安全定位行；只允许新增（INSERT），改值/删行一律拒绝
    const pks = tm?.primaryKeys || []
    if ((cells.length || delRows.length) && !pks.length) {
      toast(t('该表没有主键，无法安全定位行；请在表设计器中设置主键后再编辑'), 'err')
      return
    }
    // 无模式集合（MongoDB）不能按采样出的字段做 NOT NULL 校验：没填的字段本来就可以不存在
    const schemaless = tm?.kind === 'collection' || tm?.kind === 'key'
    // 提交前整体校验新增行：NOT NULL、无默认值、非自增的列必须填。
    // 只要有一条没填就先停下并聚焦到那一行 —— 避免「一半插进去一半失败」把用户填的数据冲掉。
    for (const idx of newRows) {
      if (schemaless) break
      const filled: Record<string, any> = {}
      // 空表时结果集没有列（columns 为空），必须按表结构（baseColumns）收集，否则新行永远被判成「没有任何字段」
      for (const c of baseColumns) {
        const v = effectiveRows[idx]?.[c]
        if (v !== null && v !== undefined) filled[c] = v
      }
      const missing = (tm?.columns || []).find(c =>
        !c.nullable && !c.autoIncrement && c.defaultValue == null && !(c.name in filled))
      if (missing) {
        locateCell(idx, missing.name)
        toast(t('{c} 不能为空，请先填写', { c: missing.name }), 'err')
        return
      }
      // 类型校验：新增行里填的非法数字/日期不能悄悄写进库
      for (const c of baseColumns) {
        const v = effectiveRows[idx]?.[c]
        const invalid = validateCellValue(v, columnTypes[c], t)
        if (invalid) { locateCell(idx, c); toast(`${c}: ${invalid}`, 'err'); return }
      }
    }
    let ok = 0, fail = 0, firstErr = '', autoSkipped = 0
    // 逐行记成败，提交后按结果原地合并行集（applyCommitOutcome）：
    // 成功原地保留、失败原地回滚，不再整表重取把整个数据框闪一下
    const insertedRows = new Set<number>()
    const failedInsertRows = new Set<number>()
    const deletedRows = new Set<number>()
    const failedDeleteRows = new Set<number>()
    const failedCells: PendingCell[] = []
    // 定位行用编辑前的原始主键（sourceRows），同行多格合并一条 UPDATE：
    // 改的正是主键列时用新值定位永远更新 0 行，刷新后数据还原
    const plans = planRowUpdates(cells, sourceRows, pks, new Set([...newRows, ...delRows]))
    // 批量应用的进度：每完成一条写库操作推进一格，BusyOverlay 延迟 300ms 才显示，快提交不闪
    const totalSteps = newRows.length + plans.length + delRows.length
    let done = 0
    const tick = () => { done++; setApplyProgress({ done, total: totalSteps }) }
    if (totalSteps > 0) setApplyProgress({ done: 0, total: totalSteps })
    for (const idx of newRows) {
      // 留空的列不写进 INSERT —— 交给数据库默认值/NULL 规则
      const values: Record<string, any> = {}
      for (const c of baseColumns) {
        const v = effectiveRows[idx]?.[c]
        if (v !== null && v !== undefined) values[c] = v
      }
      // 粘贴带进来的自增列值：用户没改动过就跳过，交给数据库生成（否则复制一行必撞主键）
      for (const c of autoIncr) {
        if (!(c in values)) continue
        if (`${idx}:${c}` in pastedAuto && String(values[c]) === String(pastedAuto[`${idx}:${c}`])) {
          delete values[c]; autoSkipped++
        }
      }
      if (!Object.keys(values).length) { fail++; failedInsertRows.add(idx); firstErr = firstErr || t('新增行没有任何字段'); tick(); continue }
      const res = await window.api.data.insert(ctx.connId, ctx.database, ctx.table, values)
      if (res.ok) { ok++; insertedRows.add(idx) } else { fail++; failedInsertRows.add(idx); firstErr = firstErr || res.message }
      tick()
    }
    for (const plan of plans) {
      const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, plan.key, plan.values)
      if (res.ok) {
        ok += plan.cells.length
        // 有原地行集回写时基线由 commitRowsLocally 整份更新，不再逐格补丁
        if (!onRowsCommitted) for (const c of plan.cells) onCellPatched?.(c.row, c.col, c.value)
      } else { fail += plan.cells.length; failedCells.push(...plan.cells); firstErr = firstErr || res.message }
      tick()
    }
    for (const idx of delRows) {
      const key: any = {}
      for (const k of pks) key[k] = sourceRows[idx]?.[k]
      const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
      if (res.ok) { ok++; deletedRows.add(idx) } else { fail++; failedDeleteRows.add(idx); firstErr = firstErr || res.message }
      tick()
    }
    // 改过又标删、删除失败的行：暂存值没写库，一并回滚到原值，不假装已保存
    for (const c of cells) if (failedDeleteRows.has(c.row)) failedCells.push(c)
    const committed = applyCommitOutcome(effectiveRows, sourceRows, {
      insertedRows, failedInsertRows, deletedRows, failedCells
    })
    preserveScrollOnCommit(committed.needsRefresh)
    setPending({}); setNewRows([]); setDelRows([]); setPastedAuto({})
    commitRowsLocally(committed.rows, committed.totalDelta)
    // 选中/活动格跟随行号平移：被删行落到下一存活行，其余原地不动
    const remap = (i: number) => committed.indexMap.get(i) ?? null
    setSelected(s => (s == null ? s : nearestCommittedIndex(committed.indexMap, s, committed.rows.length)))
    setSelectedRows(list => list.map(remap).filter((i): i is number => i != null))
    if (anchorRow.current != null) anchorRow.current = remap(anchorRow.current)
    const nextActive = activeCell
      ? (() => {
          const r = nearestCommittedIndex(committed.indexMap, activeCell.row, committed.rows.length)
          return r == null ? null : { ...activeCell, row: r }
        })()
      : null
    setActiveCell(nextActive); onActiveCell?.(nextActive)
    setCellAnchor(c => {
      if (!c) return c
      const r = remap(c.row)
      return r == null ? null : { ...c, row: r }
    })
    setSparseCells(set => new Set([...set].flatMap(k => {
      const sep = k.indexOf('\u0000')
      const r = remap(Number(k.slice(0, sep)))
      return r == null ? [] : [`${r}\u0000${k.slice(sep + 1)}`]
    })))
    const tail = autoSkipped ? t('（{n} 个自增列由数据库生成）', { n: autoSkipped }) : ''
    if (!fail) {
      toast(t('已应用 {n} 处修改', { n: ok }) + tail, 'ok')
    } else {
      // M-03：失败必须给出原因（toast + 状态栏），不能只把出错单元格选中就静默回滚；
      // 同时保留定位，用户能一眼看到是哪一格失败。
      const fc = failedCells[0]
      const fr = fc ? remap(fc.row) : failedDeleteRows.size ? remap(Math.min(...failedDeleteRows)) : null
      const fcol = fc ? fc.col : (visibleColumns[0] || baseColumns[0])
      if (fr != null && fcol) locateCell(fr, fcol)
      const f = firstErr ? friendly(firstErr) : null
      toast(`${t('应用完成：成功 {ok} 处，失败 {fail} 处', { ok, fail })}${f ? ` — ${f.summary}` : ''}`,
        'err', f?.detail && f.detail !== f.summary ? { detail: f.detail } : undefined)
    }
    // 纯修改/删除（含失败回滚）到此结束：不重跑 SQL、不重拉整页，数据框不闪。
    // 只有新增成功要补数据库生成值，走无缝刷新：旧数据顶着、新数据就绪再替换。
    if (committed.needsRefresh) {
      if (onSeamlessRefresh) onSeamlessRefresh()
      else if (onRefresh) onRefresh()
      else onChanged?.()
    } else if (!onRowsCommitted) {
      if (onRefresh) onRefresh(); else onChanged?.()
    }
  }

  /** 丢弃暂存修改，恢复原始值 */
  const cancelPending = () => {
    if (!pendingCount && !editingDirty) return
    setPending({}); setNewRows([]); setDelRows([]); setEditing(null); setEditingDirty(false); setPastedAuto({})
    setLocalRows(sourceRows)
    toast(t('已取消 {n} 处暂存修改', { n: displayPendingCount }), 'info')
  }

  /**
   * 有暂存修改时先确认：翻页 / 排序 / 刷新都会重新拉数据，未应用的改动会丢。
   * 暂存模式下这是唯一会让用户「白改一场」的入口，必须挡一下。
   */
  const confirmDiscard = async (action: string) => {
    if (!pendingCount && !editingDirty) return true
    return await confirmOk({
      tone: 'warning',
      message: t('有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？', { n: displayPendingCount, action })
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
    // 同一批里连点 ＋ 时 localRows 还没更新：用 ref 递增拿新行号，否则多行拿到同一个 idx，
    // newRows/selected/activeCell 全部指向同一行
    const idx = addRowIdxRef.current ?? localRows.length
    addRowIdxRef.current = idx + 1
    const blank: Record<string, any> = Object.fromEntries(cols.map(c => [c, null]))
    setLocalRows(prev => [...prev, blank])
    setNewRows(list => (list.includes(idx) ? list : [...list, idx]))
    setSelected(idx)
    // 新增行必须是唯一焦点：残留的整行/整列选区会让 Ctrl+V 的落点判断跑到别的行上去
    setSelectedRows([]); setSelectedCols([]); setSelMode('cell')
    if (sparseCells.size) setSparseCells(new Set())
    setActiveCell({ row: idx, col: visibleColumns[0] ?? cols[0] })
    setCellAnchor({ row: idx, col: visibleColumns[0] ?? cols[0] })
    setTimeout(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight }, 40)
  }

  /** −：标记选中行待删除；如果这行本身就是刚新增的，直接撤掉 */
  const deleteStagedRow = (idx?: number) => {
    const i = idx ?? selected ?? activeCell?.row ?? null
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
    const idx = selected ?? activeCell?.row ?? null
    if (idx == null || !ctx) return
    const pks = requirePk()
    if (!pks) return
    const key: any = {}
    for (const k of pks) key[k] = sourceRows[idx]?.[k]
    if (!(await confirmOk({ tone: 'warning', message: (`${t('确定删除这一行吗？')}\n${t('定位条件：')}${JSON.stringify(key)}`) }))) return
    const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
    if (res.ok) { toast(m(res.message), 'ok'); removeRowLocally(idx) }
    else toast(m(res.message), 'err')
  }

  /**
   * ＋添加记录：先在网格里插一条**客户端空行**，用户填完点 ✓ 才 INSERT。
   */
  const addRow = () => { addStagedRow() }

  /** 查找命中项（字段名 + 单元格值）：字段名命中记 row = -1，单元格命中记行号 + 列名。
   *  匹配逻辑抽到 shared/gridFind（P3：文本矩阵打开查找时建一次，敲键只扫候选行） */
  const findQuery = findText.trim()
  const findMatrix = useMemo(
    () => (findOpen ? buildGridFindMatrix(rows, columns, cellText) : null),
    // cellText 是纯函数（无闭包状态），rows/columns 引用变化才重建矩阵
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [findOpen, rows, columns]
  )
  const hits = useMemo(
    () => (findMatrix ? gridFindHits(findMatrix, columns, findQuery, { useRegex, wholeWord }) : [] as GridHit[]),
    [findMatrix, columns, findQuery, useRegex, wholeWord]
  )
  /** 命中按行分组：行 memo 只拿本行那份，查找变化不连带全部行重绘 */
  const hitByRow = useMemo(() => {
    const map = new Map<number, Set<string>>()
    for (const h of hits) {
      if (h.row < 0) continue
      let set = map.get(h.row)
      if (!set) { set = new Set(); map.set(h.row, set) }
      set.add(h.col)
    }
    return map
  }, [hits])
  /** 字段名命中集合（高亮对应表头） */
  const colHitSet = useMemo(() => new Set(hits.filter(h => h.row < 0).map(h => h.col)), [hits])
  /** 当前跳到的那一处命中：在满屏黄底里用橙底单独标出，否则点「下一个」看不出落在哪格 */
  const currentHit = hits.length ? hits[hitIndex % hits.length] : null
  /**
   * 把命中项滚进可视区：水平按列偏移算 scrollLeft（列虚拟化下命中列可能
   * 根本不在 DOM 里，量表头 th 会找不到；行号列 sticky 在左要让开），
   * 垂直按行位置滚（虚拟滚动算 scrollTop，非虚拟直接量 DOM 行），已完整可见时不动，避免连续跳转时乱抖。
   */
  const scrollHitIntoView = (hit: { row: number; col: string }) => {
    const sc = scrollRef.current
    if (!sc) return
    const sr = sc.getBoundingClientRect()
    const ci = colIndex.get(hit.col)
    if (ci != null) {
      const left = colOffsets[ci]
      const right = colOffsets[ci + 1]
      const viewLeft = sc.scrollLeft + (showRowNumbers ? ROWNUM_W : 0)
      const viewRight = sc.scrollLeft + sc.clientWidth
      if (left < viewLeft) sc.scrollLeft = Math.max(0, left - (showRowNumbers ? ROWNUM_W : 0))
      else if (right > viewRight) sc.scrollLeft = right - sc.clientWidth
      recomputeCols()
    }
    if (hit.row < 0) return
    const thead = sc.querySelector<HTMLElement>('.dtable thead')
    const headH = thead ? thead.getBoundingClientRect().height : 0
    const viewTop = sr.top + headH
    if (useVirtual) {
      const rowTop = headH + hit.row * rowH
      const rowBottom = rowTop + rowH
      const viewStart = sc.scrollTop + headH
      const viewEnd = sc.scrollTop + sc.clientHeight
      if (rowTop < viewStart) sc.scrollTop = Math.max(0, rowTop - headH - rowH)
      else if (rowBottom > viewEnd) sc.scrollTop = rowBottom - sc.clientHeight + rowH
    } else {
      const tr = sc.querySelector<HTMLElement>(`tbody tr[data-row="${hit.row}"]`)
      if (tr) {
        const r = tr.getBoundingClientRect()
        if (r.top < viewTop) sc.scrollTop -= (viewTop - r.top) + rowH
        else if (r.bottom > sr.bottom) sc.scrollTop += Math.min((r.bottom - sr.bottom) + rowH, r.top - viewTop)
      }
    }
  }
  const gotoHit = (idx: number) => {
    const list = hits
    if (!list.length) return
    const n = ((idx % list.length) + list.length) % list.length
    setHitIndex(n)
    const hit = list[n]
    if (hit.row >= 0) setSelected(hit.row)
    scrollHitIntoView(hit)
  }
  // 查找词 / 全字 / 正则变化导致命中列表更新时，把当前命中滚进可视区（第一处命中常在屏幕外）
  useEffect(() => {
    if (!findOpen || !hits.length) return
    scrollHitIntoView(hits[hitIndex % hits.length])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits])

  const copy = async (text: string, label?: string) => {
    // 复制反馈走状态栏一行，不弹浮层
    await copyToClipboard(text, label || t('已添加到剪贴板'))
  }


  /**
   * 复制出来的 SQL 必须能直接粘贴执行。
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
   * 右键批量操作的作用范围：整列 > Ctrl 离散点选 > 矩形块 > 多选行 / 整行 > 右键那一格。
   * 设为 NULL / 设置 UUID 值共用同一套选区语义（整列支持表头 Ctrl 多选列）。
   */
  const selectionTargets = (): Array<{ row: number; col: string }> => {
    const targets: Array<{ row: number; col: string }> = []
    if (!menu) return targets
    const cols = selectedCols.filter(c => visibleColumns.includes(c))
    if (cols.length) {
      for (let row = 0; row < rows.length; row++) for (const col of cols) targets.push({ row, col })
    } else if (sparseCells.size) {
      sparseCells.forEach(k => {
        const sep = k.indexOf('\u0000')
        const row = Number(k.slice(0, sep))
        const col = k.slice(sep + 1)
        if (row >= 0 && row < rows.length && col) targets.push({ row, col })
      })
    } else if (cellRange) {
      for (let row = cellRange.r1; row <= cellRange.r2; row++) {
        for (let ci = cellRange.c1; ci <= cellRange.c2; ci++) {
          const col = visibleColumns[ci]
          if (col != null) targets.push({ row, col })
        }
      }
    } else {
      const idxs = selectedRowList()
      // 多选行、或行号右键选中的整行（selMode=row）：整行生效；
      // 单元格右键单格时 selMode=cell，仍只作用于那一格
      if (idxs.length > 1 || (selMode === 'row' && idxs.length === 1)) {
        for (const row of idxs) for (const col of columns) targets.push({ row, col })
      } else {
        targets.push({ row: menu.row, col: menu.col })
      }
    }
    return targets
  }

  /**
   * 右键「设为 NULL」（参考 dbx）：把可编辑选区批量置 NULL。
   * 作用范围见 selectionTargets；与单元格编辑一样只暂存（洋红 + 底栏「已暂存 N 处」），点 ✓ 才写库；
   * 主键 / 自增 / ObjectId 列不能为 NULL（更新时要用主键定位行），直接跳过。
   */
  const setSelectionNull = () => {
    if (readOnly || !menu) return
    const targets = selectionTargets()
    const pks = new Set(tm?.primaryKeys || [])
    const blocked = (col: string) => pks.has(col) || autoIncr.has(col)
      || (tm?.columns || []).some(c => c.name === col && (c.primaryKey || c.autoIncrement))
      || /ObjectId/.test(columnTypes[col] || '')
    const next = { ...pending }
    const edits: Record<number, Record<string, any>> = {}
    let count = 0, skipped = 0
    for (const { row, col } of targets) {
      if (row < 0 || row >= rows.length || !rows[row] || delRows.includes(row)) continue
      if (blocked(col)) { skipped++; continue }
      // 本地显示同步为 null（否则单元格还是旧值，看不到变化）：
      // 新增行还没插入数据库，点 ✓ 时 NULL 不进 INSERT（交给默认值 / NULL 规则）；
      // 已有行同时进暂存队列，点 ✓ 才写库
      edits[row] = edits[row] || {}
      edits[row][col] = null
      if (!isNewRow(row)) next[`${row}:${col}`] = { row, col, value: null }
      count++
    }
    setPending(next)
    if (Object.keys(edits).length) {
      setLocalRows(prev => prev.map((r, i) => edits[i] ? { ...r, ...edits[i] } : r))
    }
    // 编辑中的草稿会被 flushEditing 覆盖回 pending：命中目标格时丢弃草稿，让 NULL 生效
    if (editing && targets.some(t => t.row === editing.row && t.col === editing.col)) {
      setEditing(null); setEditingDirty(false)
    }
    if (count) toast(t('已将 {n} 个单元格设为 NULL，点 ✓ 应用', { n: count }), 'info')
    if (skipped) toast(t('{n} 个主键 / 自增列已跳过，不能设为 NULL', { n: skipped }), 'info', { important: true })
    if (!count && !skipped) toast(t('请先选择单元格'), 'info')
  }

  /**
   * 右键「设置 UUID 值」：为选区里每个可写单元格各生成一个独立 UUID（v4 随机 / v1 时间序），
   * 作用范围与「设为 NULL」一致（表头 Ctrl 多选整列 / 离散点选 / 矩形块 / 多选行）。
   * 与单元格编辑一样只暂存（洋红 + 点 ✓ 应用）；自增 / 数值 / 二进制等存不下 UUID 的列跳过，
   * CHAR/VARCHAR 长度 32–35 时去掉连字符存 32 位。
   */
  const setSelectionUuid = (kind: 'v4' | 'v1') => {
    if (readOnly || !menu) return
    const targets = selectionTargets()
    const next = { ...pending }
    const edits: Record<number, Record<string, any>> = {}
    let count = 0, skipped = 0
    for (const { row, col } of targets) {
      if (row < 0 || row >= rows.length || !rows[row] || delRows.includes(row)) continue
      const type = columnTypes[col] || ''
      const fit = uuidColumnFit(type, {
        autoIncrement: autoIncr.has(col) || (tm?.columns || []).some(c => c.name === col && c.autoIncrement),
        objectId: /ObjectId/.test(type)
      })
      if (fit === 'skip') { skipped++; continue }
      const raw = kind === 'v1' ? uuidV1() : uuidV4()
      const value = fit === 'compact' ? raw.replaceAll('-', '') : raw
      // 本地显示同步为 UUID（否则单元格还是旧值）；新增行点 ✓ 时随 INSERT 写入，已有行进暂存队列
      edits[row] = edits[row] || {}
      edits[row][col] = value
      if (!isNewRow(row)) next[`${row}:${col}`] = { row, col, value }
      count++
    }
    setPending(next)
    if (Object.keys(edits).length) {
      setLocalRows(prev => prev.map((r, i) => edits[i] ? { ...r, ...edits[i] } : r))
    }
    // 编辑中的草稿会被 flushEditing 覆盖回 pending：命中目标格时丢弃草稿，让 UUID 生效
    if (editing && targets.some(t => t.row === editing.row && t.col === editing.col)) {
      setEditing(null); setEditingDirty(false)
    }
    if (count) toast(t('已为 {n} 个单元格生成 UUID，点 ✓ 应用', { n: count }), 'info')
    if (skipped) toast(t('{n} 个单元格已跳过（列类型不能存 UUID）', { n: skipped }), 'info', { important: true })
    if (!count && !skipped) toast(t('请先选择单元格'), 'info')
  }

  /**
   * 右键「删除行」：作用于当前选中行 / 多选行（右键落在多选内保留多选，
   * 与复制、设为 NULL 一致；落在选区外菜单打开时已收拢到该行）。
   * 必须先确认才删除：危险确认默认焦点与回车都在「取消」。
   * 确认后走现有删除链路——暂存模式标记待删除、点 ✓ 应用才写库
   * （新增行直接撤掉），非暂存模式逐行直删；失败走状态栏一行提示。
   */
  const deleteRowsFromMenu = async () => {
    if (!menu || readOnly || !ctx) return
    const targets = (selectedRows.length > 1 && selectedRows.includes(menu.row)
      ? selectedRowList()
      : [menu.row]).filter(i => rows[i] && !delRows.includes(i))
    if (!targets.length) return
    const message = targets.length > 1
      ? t('确定删除选中的 {n} 行吗？', { n: targets.length })
      : t('确定删除这一行吗？')
    if (!(await confirmOk({ tone: 'warning', message }))) return
    if (stageEdits) {
      const newTargets = targets.filter(i => isNewRow(i))
      const existingTargets = targets.filter(i => !isNewRow(i))
      if (newTargets.length) {
        // 新增行还没写库：直接撤掉，其余行号平移，暂存/选区跟着走不串行
        const removed = new Set(newTargets)
        const indexMap = new Map<number, number>()
        let nextIdx = 0
        for (let i = 0; i < rows.length; i++) if (!removed.has(i)) indexMap.set(i, nextIdx++)
        const remap = (i: number) => indexMap.get(i) ?? null
        setLocalRows(prev => prev.filter((_, i) => !removed.has(i)))
        setNewRows(list => list.flatMap(i => { const r = remap(i); return r == null ? [] : [r] }))
        setDelRows(list => [...new Set([
          ...list.flatMap(i => { const r = remap(i); return r == null ? [] : [r] }),
          ...existingTargets.flatMap(i => { const r = remap(i); return r == null ? [] : [r] })
        ])])
        setPending(prev => {
          const next: typeof prev = {}
          for (const v of Object.values(prev)) {
            const r = remap(v.row)
            if (r != null) next[`${r}:${v.col}`] = { ...v, row: r }
          }
          return next
        })
        setPastedAuto(prev => {
          const next: Record<string, any> = {}
          for (const [key, v] of Object.entries(prev)) {
            const sep = key.indexOf(':')
            const r = remap(Number(key.slice(0, sep)))
            if (r != null) next[`${r}:${key.slice(sep + 1)}`] = v
          }
          return next
        })
        setSelected(sel => (sel == null ? sel : remap(sel)))
        setSelectedRows(list => list.flatMap(i => { const r = remap(i); return r == null ? [] : [r] }))
        if (anchorRow.current != null) anchorRow.current = remap(anchorRow.current)
        if (activeCell) {
          const r = remap(activeCell.row)
          const next = r == null ? null : { ...activeCell, row: r }
          setActiveCell(next); onActiveCell?.(next)
        }
        setCellAnchor(cell => {
          if (!cell) return cell
          const r = remap(cell.row)
          return r == null ? null : { ...cell, row: r }
        })
        setSparseCells(set => new Set([...set].flatMap(k => {
          const sep = k.indexOf('\u0000')
          const r = remap(Number(k.slice(0, sep)))
          return r == null ? [] : [`${r}\u0000${k.slice(sep + 1)}`]
        })))
        if (editing) {
          const r = remap(editing.row)
          if (r == null) { setEditing(null); setEditingDirty(false) }
          else if (r !== editing.row) setEditing({ ...editing, row: r })
        }
      } else {
        setDelRows(list => [...new Set([...list, ...existingTargets])])
      }
      if (existingTargets.length) {
        toast(t('已标记删除 {n} 行，点 ✓ 应用', { n: existingTargets.length }), 'info')
      }
      return
    }
    // 非暂存：逐行直删，成功行原地移除，失败行保留并在状态栏明示
    const pks = requirePk()
    if (!pks) return
    const deleted: number[] = []
    let fail = 0, firstErr = ''
    for (const idx of targets) {
      const key: any = {}
      for (const k of pks) key[k] = sourceRows[idx]?.[k]
      const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
      if (res.ok) deleted.push(idx)
      else { fail++; firstErr = firstErr || res.message }
    }
    if (deleted.length) {
      if (pendingCount) { if (onRefresh) onRefresh(); else onChanged?.() }
      else {
        preserveScrollOnCommit(false)
        const removed = new Set(deleted)
        const nextRows = localRows.filter((_, i) => !removed.has(i))
        commitRowsLocally(nextRows, -deleted.length)
        setSelected(sel => (sel == null || removed.has(sel)
          ? (nextRows.length ? Math.min(sel ?? 0, nextRows.length - 1) : null)
          : sel - deleted.filter(i => i < sel).length))
        setSelectedRows(list => list.filter(i => !removed.has(i)).map(i => i - deleted.filter(d => d < i).length))
        if (!onRowsCommitted) onChanged?.()
      }
    }
    toast(fail
      ? `${t('删除完成：成功 {ok} 行，失败 {fail} 行', { ok: deleted.length, fail })}${firstErr ? ` — ${m(firstErr).slice(0, 120)}` : ''}`
      : t('已删除 {n} 行', { n: deleted.length }), fail ? 'err' : 'ok')
  }

  /**
   * 单元格右键：复制 / 复制为 / 粘贴 / 设为 NULL / 导出为 / 删除行。
   * 复制整列、排序、筛选、显示、刷新、保存数据为… 不从菜单走 ——
   * 排序与隐藏列在表头右键、刷新在工具栏、筛选在筛选栏、导出在弹窗里。
   */
  const menuItems = (): ContextMenuItem[] => {
    if (!menu) return []
    const writable = !readOnly && !!ctx
    return [
      { id: 'editCell', label: t('编辑单元格'), icon: 'edit', shortcut: 'F2', disabled: !writable, onClick: () => beginEdit(menu.row, menu.col) },
      { id: 'copy', label: t('复制'), icon: 'copy', shortcut: 'Ctrl+C', onClick: copySelection },
      {
        id: 'copyAs', label: t('复制为'), icon: 'copy', children: [
          { id: 'ca.json', label: t('JSON'), onClick: () => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'copyAs', format: 'json' } })) },
          { id: 'ca.insert', label: t('INSERT 语句'), onClick: copyAsInsert },
          { id: 'ca.sql', label: t('SQL 语句'), onClick: copyAsInsert }
        ]
      },
      { id: 'paste', label: t('粘贴'), icon: 'edit', shortcut: 'Ctrl+V', disabled: !writable, onClick: () => void (async () => { if (await pasteIntoRange()) return; void pasteInto(menu.row, menu.col) })() },
      { id: 'setNull', label: t('设为 NULL'), icon: 'close', disabled: !writable, onClick: setSelectionNull },
      {
        id: 'setUuid', label: t('设置 UUID 值'), icon: 'key', disabled: !writable, children: [
          { id: 'uuid.v4', label: t('UUID v4（随机）'), disabled: !writable, onClick: () => setSelectionUuid('v4') },
          { id: 'uuid.v1', label: t('UUID v1（时间序）'), disabled: !writable, onClick: () => setSelectionUuid('v1') }
        ]
      },
      {
        id: 'export', label: t('导出为'), icon: 'download', children: [
          { id: 'ex.xlsx', label: t('Excel 工作簿…'), onClick: () => void exportRows('xlsx') },
          { id: 'ex.csv', label: t('CSV 文件…'), onClick: () => void exportRows('csv') },
          { id: 'ex.json', label: t('JSON 文件…'), onClick: () => void exportRows('json') },
          { id: 'ex.sql', label: t('INSERT 语句…'), onClick: () => void exportRows('sql') },
          { id: 'ex.md', label: 'Markdown…', onClick: () => void exportRows('markdown') }
        ]
      },
      { kind: 'sep' },
      { id: 'deleteRow', label: t('删除行'), icon: 'trash', danger: true, disabled: !writable, onClick: () => void deleteRowsFromMenu() }
    ]
  }

  /** 表头右键菜单：表头是选中整列，排序/隐藏走右键（与列选择不冲突） */
  const headerMenuItems = (): ContextMenuItem[] => {
    if (!headerMenu) return []
    const c = headerMenu.col
    return [
      { id: 'hm.copy', label: t('复制整列'), icon: 'copy', onClick: () => {
        setSelectedCols([c]); setSelectedRows([]); setSelected(null); setCellAnchor(null); setActiveCell(null)
        setSparseCells(new Set())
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
    const pks = requirePk()
    if (!pks) return
    const key: any = {}
    for (const k of pks) key[k] = sourceRows[rowIdx]?.[k]
    const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, { [col]: value })
    toast(m(res.message), res.ok ? 'ok' : 'err')
    if (res.ok) patchCellLocally(rowIdx, col, value)
  }

  /** 删除指定行 */
  const deleteRow = async (rowIdx: number) => {
    if (!ctx || readOnly) { toast(t('仅在表数据视图中可编辑'), 'err'); return }
    const pks = requirePk()
    if (!pks) return
    const key: any = {}
    for (const k of pks) key[k] = sourceRows[rowIdx]?.[k]
    if (!(await confirmOk({ tone: 'warning', message: (`${t('确定删除这一行吗？')}\n${t('定位条件：')}${JSON.stringify(key)}`) }))) return
    const res = await window.api.data.remove(ctx.connId, ctx.database, ctx.table, key)
    toast(m(res.message), res.ok ? 'ok' : 'err')
    if (res.ok) removeRowLocally(rowIdx)
  }

  /**
   * 选区批量粘贴：Ctrl+V 时若存在多格选区（矩形块 / Ctrl 离散点选 / 整列），
   * 把剪贴板内容批量替换进**整个选区**，而不是只从左上角单格展开：
   * - 剪贴板只有一个值（复制的单个单元格）→ 选中每个格都替换成该值（批量改值）；
   * - 剪贴板是多行多列块 → 按选区形状平铺（超出部分循环取值）。
   * 与单元格编辑一致先暂存（洋红），点 ✓ 才写库；选区显式包含主键列（如 id）时
   * 按粘贴值覆盖（定位行用的仍是编辑前原主键，只改主键本身），单格/整行粘贴仍跳过主键。
   * 返回 true 表示已按选区处理（调用方不再走单格 pasteInto）。
   */
  const pasteIntoRange = async (): Promise<boolean> => {
    if (!ctx || readOnly) return false
    const colsSel = selMode === 'col' ? selectedCols.filter(c => visibleColumns.includes(c)) : []
    const sparse = selMode === 'cell' && sparseCells.size > 1
    const rangeSel = selMode === 'cell' && !sparse && !!cellRange
    const multiRange = rangeSel && (cellRange!.r1 !== cellRange!.r2 || cellRange!.c1 !== cellRange!.c2)
    if (!sparse && !multiRange && !colsSel.length) return false
    let text = ''
    try {
      const raw = await readGridClipboard()
      if (raw == null) { toast(t('剪贴板不可用'), 'err'); return true }
      text = raw
    } catch { toast(t('剪贴板不可用'), 'err'); return true }
    if (!text) { toast(t('剪贴板里没有可粘贴的数据'), 'info'); return true }
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const block = lines.map(l => l.split('\t')).filter(r => r.length > 0)
    if (!block.length) { toast(t('剪贴板里没有可粘贴的数据'), 'info'); return true }
    /** 目标格：按行、行内按列排列 */
    const targets: Array<{ row: number; col: string; value: string }> = []
    if (sparse) {
      const picked = [...sparseCells].map(k => {
        const sep = k.indexOf('\u0000')
        return { row: Number(k.slice(0, sep)), col: k.slice(sep + 1) }
      }).filter(p => p.row >= 0 && p.row < rows.length && colIndex.has(p.col))
      picked.sort((a, b) => a.row - b.row || (colIndex.get(a.col)! - colIndex.get(b.col)!))
      const groups: Array<Array<{ row: number; col: string }>> = []
      for (const p of picked) {
        const g = groups[groups.length - 1]
        if (g && g[0].row === p.row) g.push(p); else groups.push([p])
      }
      groups.forEach((g, gi) => {
        const rowVals = block[gi % block.length]
        g.forEach((p, j) => targets.push({ row: p.row, col: p.col, value: rowVals[j % rowVals.length] ?? '' }))
      })
    } else if (colsSel.length) {
      for (let r = 0; r < rows.length; r++) {
        const rowVals = block[r % block.length]
        colsSel.forEach((col, j) => targets.push({ row: r, col, value: rowVals[j % rowVals.length] ?? '' }))
      }
    } else if (cellRange) {
      const { r1, r2, c1, c2 } = cellRange
      for (let r = r1; r <= r2; r++) {
        const rowVals = block[(r - r1) % block.length]
        for (let ci = c1; ci <= c2; ci++) {
          const col = visibleColumns[ci]
          if (col == null) continue
          targets.push({ row: r, col, value: rowVals[(ci - c1) % rowVals.length] ?? '' })
        }
      }
    }
    if (!targets.length) return true
    // 非暂存模式（可编辑场景实际不会走到）退回单格逻辑
    if (!stageEdits) return false
    const patchByRow = new Map<number, Record<string, any>>()
    const pendingNext: Record<string, { row: number; col: string; value: any }> = {}
    const autoSeen: Record<string, any> = {}
    const newRowSet = new Set<number>()
    for (const tg of targets) {
      if (isNewRow(tg.row)) {
        patchByRow.set(tg.row, { ...(patchByRow.get(tg.row) || {}), [tg.col]: tg.value })
        if (autoIncr.has(tg.col)) autoSeen[`${tg.row}:${tg.col}`] = tg.value
        newRowSet.add(tg.row)
        continue
      }
      // 选区是用户显式圈出来的（含选中 id 列），主键列也按粘贴值覆盖；
      // 提交时仍用 sourceRows 的原主键定位行，所以改主键不会导致定位错行/更新 0 行
      patchByRow.set(tg.row, { ...(patchByRow.get(tg.row) || {}), [tg.col]: tg.value })
      pendingNext[`${tg.row}:${tg.col}`] = { row: tg.row, col: tg.col, value: tg.value }
    }
    if (!patchByRow.size) return true
    if (Object.keys(pendingNext).length) setPending(prev => ({ ...prev, ...pendingNext }))
    setLocalRows(prev => prev.map((r, i) => {
      const patch = patchByRow.get(i)
      return patch ? { ...r, ...patch } : r
    }))
    if (Object.keys(autoSeen).length) setPastedAuto(prev => ({ ...prev, ...autoSeen }))
    const staged = Object.keys(pendingNext).length
    if (staged) toast(t('已暂存 {n} 处，点 ✓ 应用', { n: staged }), 'ok')
    else if (newRowSet.size) toast(t('已填入 {n} 条待提交记录，点 ✓ 提交', { n: newRowSet.size }), 'ok')
    return true
  }

  /** 从剪贴板粘贴到单元格（多行则以制表符切分到相邻列） */
  /**
   * 粘贴：支持「整行 / 多行」的剪贴板内容。
   * 三种落点，语义必须区分开：
   * - 落点是 ＋ 新增出来的空行（newRows）→ 只把值填进这条**本地空行**，什么都不写库，
   *   点 ✓ 才拼成 INSERT。
   * - 落点是已有记录 → 覆盖（按编辑前原主键定位；落点是主键格时同样按粘贴值覆盖）。
   *   stageEdits 模式下与单元格编辑一致：只进「暂存」队列（洋红标记），点 ✓ 才写库，
   *   点 ✕ 可整批放弃；不再粘贴即自动提交。
   * - 落点超出当前结果集 → 追加成本地新增行（同样待提交）。
   * 自增列的值会照原样填进来（显示上是一条完整的行），
   * 但提交时若用户没改过它，就不写进 INSERT，交给数据库生成 —— 复制一行插一条不会撞主键。
   */
  const pasteInto = async (rowIdx: number, col: string) => {
    if (!ctx || readOnly) { toast(t('仅在表数据视图中可编辑'), 'err'); return }
    let text = ''
    try {
      const raw = await readGridClipboard()
      if (raw == null) { toast(t('剪贴板不可用'), 'err'); return }
      text = raw
    } catch { toast(t('剪贴板不可用'), 'err'); return }
    if (!text) { toast(t('剪贴板里没有可粘贴的数据'), 'info'); return }
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const start = baseColumns.indexOf(col)
    if (start < 0) { toast(t('找不到要粘贴的列'), 'err'); return }
    const pks = requirePk()
    if (!pks) return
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
    const appliedPatches = new Map<number, Record<string, any>>() // 直写成功的已有行 → 原地补丁
    const stagedPatches = new Map<number, Record<string, any>>()  // 暂存模式：已有行待提交补丁（点 ✓ 才写库）
    for (let li = 0; li < patches.length; li++) {
      const target = rowIdx + li
      if (target >= rows.length) {
        // 保留整行（含自增列的源值）：提交时再决定跳不跳过
        appended.push({ ...patches[li] })
        noteAuto(rows.length + appended.length - 1, patches[li])
        continue
      }
      if (isNewRow(target)) {
        fill.set(target, { ...patches[li] })
        noteAuto(target, patches[li])
        continue
      }
      // 落点就是用户点中的单元格（含选中 id 主键格）：按粘贴值覆盖；
      // 更新定位仍用 sourceRows 的编辑前原主键，改主键不会定位错行
      const rowPatch = { ...patches[li] }
      if (!Object.keys(rowPatch).length) continue
      // 暂存模式：不直写数据库，和单元格编辑一样进 pending，等用户点 ✓ 确认提交
      if (stageEdits) {
        stagedPatches.set(target, { ...(stagedPatches.get(target) || {}), ...rowPatch })
        continue
      }
      const key: any = {}
      for (const k of pks) key[k] = sourceRows[target]?.[k]
      const res = await window.api.data.update(ctx.connId, ctx.database, ctx.table, key, rowPatch)
      if (res.ok) { updated++; appliedPatches.set(target, rowPatch) } else failed++
    }
    const pendingFilled = fill.size + appended.length
    const stagedCount = [...stagedPatches.values()].reduce((n, p) => n + Object.keys(p).length, 0)
    if (appliedPatches.size || stagedPatches.size || pendingFilled) {
      const blank = Object.fromEntries((columns.length ? columns : baseColumns).map(c => [c, null]))
      setLocalRows(prev => {
        const next = prev.map((r, i) => {
          const patch = { ...(appliedPatches.get(i) || {}), ...(stagedPatches.get(i) || {}), ...(fill.get(i) || {}) }
          return Object.keys(patch).length ? { ...r, ...patch } : r
        })
        return appended.length ? [...next, ...appended.map(p => ({ ...blank, ...p }))] : next
      })
      if (stagedPatches.size) {
        setPending(prev => {
          const next = { ...prev }
          for (const [r, patch] of stagedPatches) {
            for (const [c, v] of Object.entries(patch)) next[`${r}:${c}`] = { row: r, col: c, value: v }
          }
          return next
        })
      }
      // 直写成功的格子逐格补外层基线；含待提交新增行/暂存格时不能整份回写，
      // 否则未提交行会混进基线。原地补丁不整表刷新，数据框不闪、暂存不冲掉
      for (const [r, patch] of appliedPatches) {
        for (const [c, v] of Object.entries(patch)) onCellPatched?.(r, c, v)
      }
      if (appended.length) {
        const base = rows.length
        setNewRows(list => [...list, ...appended.map((_, k) => base + k)])
      }
      if (Object.keys(autoSeen).length) setPastedAuto(prev => ({ ...prev, ...autoSeen }))
    }
    const msg = [updated ? t('已覆盖 {n} 行', { n: updated }) : '',
      stagedCount ? t('已暂存 {n} 处，点 ✓ 应用', { n: stagedCount }) : '',
      pendingFilled ? t('已填入 {n} 条待提交记录，点 ✓ 提交', { n: pendingFilled }) : '',
      failed ? t('失败 {n} 条', { n: failed }) : ''].filter(Boolean).join('，')
    toast(msg || t('剪贴板里没有可粘贴的数据'), failed ? 'err' : 'ok')
  }

  /**
   * 导出当前结果集（Excel / CSV / JSON / INSERT SQL）。
   * 走主进程的原生保存对话框，用户能在对话框里改格式（改了扩展名就按扩展名写）。
   * 查询结果集的行是分页后的，必须交给外层用完整结果导出，否则只会导出当前页。
   */
  const exportRows = async (fmt: ExportFmt) => {
    if (onExport) { onExport(fmt); return }
    const name = tableName || ctx?.table || 'result'
    const stamp = new Date().toISOString().slice(0, 10)
    const path = await window.api.file.savePath(`${name}_${stamp}.${fmt === 'markdown' ? 'md' : fmt}`, EXPORT_FILTERS)
    if (!path) return
    const real = formatOfPath(path, fmt)
    rememberExportFormat(real)
    // INSERT 脚本的标识符引号要跟连接方言一致，否则 MySQL 上 `"t"` 会被当成字符串
    const dialect = useStore.getState().connections.find(c => c.id === ctx?.connId)?.type
    const res = await window.api.file.writeData(path, rows, real, name, dialect, columnTypes)
    toast(res.ok ? t('已导出 {n} 行', { n: rows.length.toLocaleString() }) : res.message, res.ok ? 'ok' : 'err')
  }

  // U-18：估算总数不 ceil 生成空末页（满页可探下一页）；真实总数原逻辑
  const paging = total != null
    ? tablePagingView({ total, totalEstimated, page, pageSize, rowCount: sourceRows.length, provenEmptyPage })
    : null
  const pages = paging?.totalPages ?? 1

  /* —— 行 memo 接线（性能组 4）：派生集合按行分组，事件走 ref 转发保持引用恒定 —— */
  const selectedRowSet = useMemo(() => new Set(selectedRows), [selectedRows])
  const selectedColSet = useMemo(() => new Set(selectedCols), [selectedCols])
  const dirtyByRow = useMemo(() => {
    const map = new Map<number, Set<string>>()
    for (const k of Object.keys(pending)) {
      const sep = k.indexOf(':')
      const row = Number(k.slice(0, sep))
      let set = map.get(row)
      if (!set) { set = new Set(); map.set(row, set) }
      set.add(k.slice(sep + 1))
    }
    return map
  }, [pending])
  const sparseByRow = useMemo(() => {
    const map = new Map<number, Set<string>>()
    sparseCells.forEach(k => {
      const sep = k.indexOf('\u0000')
      const row = Number(k.slice(0, sep))
      let set = map.get(row)
      if (!set) { set = new Set(); map.set(row, set) }
      set.add(k.slice(sep + 1))
    })
    return map
  }, [sparseCells])
  const fillByRow = useMemo(() => {
    const map = new Map<number, Set<string>>()
    editing?.fill?.forEach(({ row, col }) => {
      let set = map.get(row)
      if (!set) { set = new Set(); map.set(row, set) }
      set.add(col)
    })
    return map
  }, [editing?.fill])
  const rowHandlersRef = useRef<RowHandlers | null>(null)
  rowHandlersRef.current = {
    clickRowNum,
    rowNumMouseDown,
    rowNumContextMenu: openRowNumMenu,
    cellMouseDown: (row, col, e) => {
      if (e.button !== 0) return
      // 编辑框里按下是拖选文字，不是拉选区
      if ((e.target as HTMLElement).closest?.('input, textarea')) return
      e.stopPropagation()
      // Ctrl/Cmd+点击：离散多选，不进入拖选
      if (e.ctrlKey || e.metaKey) { toggleSparseCell(row, col); return }
      selectCell(row, col, e.shiftKey)
      dragSelect.current = true
      document.body.classList.add('grid-selecting')
    },
    cellMouseEnter: (row, col) => { if (dragSelect.current) selectCell(row, col, true) },
    cellContextMenu: openCellMenu,
    cellDoubleClick: beginEdit,
    draftInput: onDraftInput,
    commit: () => void commit(),
    cancel: cancelEditing,
    tabMove: dir => void tabMove(dir)
  }
  const rowHandlers = useMemo<RowHandlers>(() => ({
    clickRowNum: (i, e) => rowHandlersRef.current!.clickRowNum(i, e),
    rowNumMouseDown: (i, e) => rowHandlersRef.current!.rowNumMouseDown(i, e),
    rowNumContextMenu: (i, e) => rowHandlersRef.current!.rowNumContextMenu(i, e),
    cellMouseDown: (r, c, e) => rowHandlersRef.current!.cellMouseDown(r, c, e),
    cellMouseEnter: (r, c) => rowHandlersRef.current!.cellMouseEnter(r, c),
    cellContextMenu: (r, c, e) => rowHandlersRef.current!.cellContextMenu(r, c, e),
    cellDoubleClick: (r, c) => rowHandlersRef.current!.cellDoubleClick(r, c),
    draftInput: v => rowHandlersRef.current!.draftInput(v),
    commit: () => rowHandlersRef.current!.commit(),
    cancel: () => rowHandlersRef.current!.cancel(),
    tabMove: dir => rowHandlersRef.current!.tabMove(dir)
  }), [])

  // 拖动连选用最新的行数 / 可见列（effect 只挂一次监听，靠 ref 读当前值）
  dragLive.current = { rowCount: rows.length, cols: visibleColumns }
  /**
   * 行号列 / 表头按住拖动连选：mousedown 定锚（dragRow / dragCol），
   * window mousemove 按指针下的 tr[data-row] / th[data-col] 扩展整段选中；
   * 指针贴近滚动容器上下（行）/ 左右（列）边缘时每帧自动滚动并继续扩选，松手结束。
   */
  useEffect(() => {
    const rangeOf = (a: number, b: number) => {
      const [lo, hi] = [Math.min(a, b), Math.max(a, b)]
      const out: number[] = []
      for (let i = lo; i <= hi; i++) out.push(i)
      return out
    }
    const applyAt = (x: number, y: number) => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null
      if (!el) return
      if (dragRow.current != null) {
        const tr = el.closest('tr[data-row]') as HTMLElement | null
        if (!tr) return
        const r = Number(tr.dataset.row)
        if (!Number.isFinite(r) || r < 0 || r >= dragLive.current.rowCount) return
        const next = rangeOf(dragRow.current, r)
        setSelectedRows(prev => (prev.length === next.length && prev[0] === next[0] ? prev : next))
        setSelected(r)
      } else if (dragCol.current != null) {
        const th = el.closest('th[data-col]') as HTMLElement | null
        if (!th) return
        const cols = dragLive.current.cols
        const ia = cols.indexOf(dragCol.current)
        const ib = cols.indexOf(th.dataset.col || '')
        if (ia < 0 || ib < 0) return
        const next = cols.slice(Math.min(ia, ib), Math.max(ia, ib) + 1)
        setSelectedCols(prev => (prev.length === next.length && prev[0] === next[0] ? prev : next))
      }
    }
    const step = () => {
      if (dragRow.current == null && dragCol.current == null) { dragRaf.current = 0; return }
      const sc = scrollRef.current
      const { x, y } = dragPt.current
      let scrolled = false
      if (sc) {
        const rc = sc.getBoundingClientRect()
        const EDGE = 28
        if (dragRow.current != null && x >= rc.left && x <= rc.right) {
          if (y < rc.top + EDGE) { sc.scrollTop = Math.max(0, sc.scrollTop - Math.min(48, Math.ceil((rc.top + EDGE - y) / 2))); scrolled = true }
          else if (y > rc.bottom - EDGE) { sc.scrollTop += Math.min(48, Math.ceil((y - (rc.bottom - EDGE)) / 2)); scrolled = true }
        } else if (dragCol.current != null && y >= rc.top && y <= rc.bottom) {
          if (x < rc.left + EDGE) { sc.scrollLeft = Math.max(0, sc.scrollLeft - Math.min(64, Math.ceil((rc.left + EDGE - x) / 2))); scrolled = true }
          else if (x > rc.right - EDGE) { sc.scrollLeft += Math.min(64, Math.ceil((x - (rc.right - EDGE)) / 2)); scrolled = true }
        }
      }
      // 滚动后指针下的行/列变了：按新位置重新扩展
      if (scrolled) applyAt(x, y)
      dragRaf.current = requestAnimationFrame(step)
    }
    const onMove = (e: MouseEvent) => {
      if (dragRow.current == null && dragCol.current == null) return
      dragPt.current = { x: e.clientX, y: e.clientY }
      applyAt(e.clientX, e.clientY)
      if (!dragRaf.current) dragRaf.current = requestAnimationFrame(step)
    }
    const onUp = () => {
      if (dragRow.current == null && dragCol.current == null) return
      dragRow.current = null; dragCol.current = null
      if (dragRaf.current) { cancelAnimationFrame(dragRaf.current); dragRaf.current = 0 }
      document.body.classList.remove('grid-selecting')
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      if (dragRaf.current) { cancelAnimationFrame(dragRaf.current); dragRaf.current = 0 }
    }
  }, [])

  // M5：行 key 用主键值（排序/刷新后同一行不串编辑/选中态），重复主键加出现序
  const rowKeys = useMemo(() => {
    const pkCols = tm?.primaryKeys || []
    const counts = new Map<string, number>()
    return rows.map((r, i) => {
      const base = stableRowKey(r, pkCols, i)
      const n = counts.get(base) || 0
      counts.set(base, n + 1)
      return n ? `${base}#${n}` : base
    })
  }, [rows, tm])
  const renderRow = (r: Record<string, any>, absoluteIndex: number) => {
    const inBand = !!cellRange && absoluteIndex >= cellRange.r1 && absoluteIndex <= cellRange.r2
    const fillCols = fillByRow.get(absoluteIndex) || null
    return <GridRow key={rowKeys[absoluteIndex] ?? absoluteIndex}
      row={r} index={absoluteIndex}
      cols={windowCols} colStart={colWin.start}
      widths={displayWidths} numCols={numCols}
      showRowNumbers={!!showRowNumbers} baseOffset={baseOffset}
      rowHl={selectedRows.length ? selectedRowSet.has(absoluteIndex) : selected === absoluteIndex}
      multisel={selectedRows.length > 1 && selectedRowSet.has(absoluteIndex)}
      inBand={inBand}
      isNew={newSet.has(absoluteIndex)} isDel={delSet.has(absoluteIndex)}
      sparse={sparseCells.size > 0} sparseCols={sparseByRow.get(absoluteIndex) || null}
      cellRange={inBand ? cellRange : null}
      activeCol={activeCell?.row === absoluteIndex ? activeCell.col : null}
      editingCol={editing?.row === absoluteIndex ? editing.col : null}
      editingInitial={editing?.row === absoluteIndex ? (editing.seed ?? editing.initial) : ''}
      fillCols={fillCols}
      fillText={fillCols ? (fillText ?? '') : null}
      dirtyCols={dirtyByRow.get(absoluteIndex) || null}
      selectedColSet={selectedColSet}
      hitCols={hitByRow.get(absoluteIndex) || null}
      currentHitCol={currentHit?.row === absoluteIndex ? currentHit.col : null}
      lang={lang}
      leftPad={colWin.leftPad} rightPad={colWin.rightPad}
      handlers={rowHandlers} />
  }

  return (
    <div className="grid-wrap" onMouseDownCapture={e => {
      // 点网格即收回网格外的文本选区（如右侧表属性 DDL 里拖选的文字被浏览器的 mousedown
      // preventDefault 保留了下来）：否则随后 Ctrl+C / Ctrl+V 会被当成「在复制/粘贴面板文本」而绕过网格
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && sel.anchorNode && !(e.currentTarget as HTMLElement).contains(sel.anchorNode)) sel.removeAllRanges()
      // 表头/行号按下会 preventDefault，焦点不会像点单元格那样自然离开 SQL 编辑器：
      // 不主动收回焦点的话，随后敲字符仍打在编辑器里，网格的键盘输入收不到
      const ae = document.activeElement as HTMLElement | null
      if (ae && !ae.closest('.grid-wrap') && ae.closest('input, textarea, .cm-editor, [contenteditable="true"]')) ae.blur()
      // 正在编辑单元格时点网格其它地方（表头/行号/别的格）：表头与行号按下 preventDefault，
      // 编辑框不会失焦、一直吃键盘 —— 选了新列再输入，改的还是旧列。点别处即结束当前编辑（失焦提交）
      // 正在编辑单元格时点网格其它地方（表头/行号/别的格）：表头与行号按下 preventDefault，
      // 编辑框不会失焦、一直吃键盘 —— 选了新列再输入，改的还是旧列。点别处即结束当前编辑（失焦提交）
      else if (ae && ae.tagName === 'INPUT' && ae.closest('.grid-wrap td.editing')
        && !(e.target as HTMLElement | null)?.closest?.('input, textarea')) ae.blur()
      setFocusArea('grid')
    }}>
      {/* 结果集没有常驻工具栏：复制全量 / 复制为 INSERT 走右键「复制为」，
          查找条只由聚焦数据网格后按 Ctrl+F 打开（见 main.tsx openFind → grid-op find） */}
      {findOpen && <div className="findbar-inline">
        <Icon name="search" size={13} color="var(--fg-3)" />
        <input className="input" placeholder={t('查找内容')} value={findText} onChange={e => { setFindText(e.target.value); setHitIndex(0) }} autoFocus />
        <button className={`btn ghost ${useRegex ? 'primary' : ''}`} style={{ fontSize: 12, padding: '2px 7px' }} title={t('按正则表达式查找')} aria-pressed={useRegex} onClick={() => { setUseRegex(v => !v); setHitIndex(0) }}>.*</button>
        <button className={`btn ghost ${wholeWord ? 'primary' : ''}`} style={{ fontSize: 12, padding: '2px 7px' }} title={t('全字匹配')} aria-pressed={wholeWord} onClick={() => { setWholeWord(v => !v); setHitIndex(0) }}>ab</button>
        <span className="hint">{hits.length ? t('{i} / {n}', { i: (hitIndex % hits.length) + 1, n: hits.length }) : t('无匹配')}</span>
        <button className="btn ghost" onClick={() => gotoHit(hitIndex - 1)}>◀</button>
        <button className="btn ghost" onClick={() => gotoHit(hitIndex + 1)}>▶</button>
        <button className="btn ghost icon" onClick={() => { setFindOpen(false); setFindText('') }}><Icon name="close" size={13} /></button>
      </div>}
      <div className="grid-scroll" ref={scrollRef} onScroll={() => { hideColTip(); recomputeCols() }}>
        <table className={`dtable ${gridZebra !== false ? 'zebra' : ''}`}>
          <thead>
            <tr>
              {showRowNumbers && <th className="rownum" style={{ minWidth: 44 }} title={t('点击全选所有行，再点取消')} onClick={toggleAllRows}>#</th>}
              {colWin.leftPad > 0 && <th aria-hidden style={{ width: colWin.leftPad, minWidth: colWin.leftPad, maxWidth: colWin.leftPad, padding: 0, border: 'none' }} />}
              {windowCols.map(c => (
                <th key={c} data-col={c}
                  className={[selectedCols.includes(c) ? 'col-selected' : '', colHitSet.has(c) ? 'th-hit' : '', currentHit && currentHit.row < 0 && currentHit.col === c ? 'th-hit-active' : ''].filter(Boolean).join(' ')}
                  aria-label={columnComments[c] ? `${c} · ${columnTypes[c] || ''} · ${t('备注')}：${columnComments[c]}` : (columnTypes[c] ? `${c} · ${columnTypes[c]}` : t('点击选择整列（按住左右拖动可连选多列），右键排序'))}
                  onMouseEnter={e => showColTip(c, e.currentTarget)}
                  onMouseLeave={hideColTip}
                  onMouseDown={e => { hideColTip(); headerMouseDown(c, e) }}
                  style={displayWidths[c] ? { width: displayWidths[c], minWidth: displayWidths[c], maxWidth: displayWidths[c] } : undefined}
                  onContextMenu={e => { e.preventDefault(); setHeaderMenu({ x: e.clientX, y: e.clientY, col: c }) }}>
                  {/* 两行表头：列名 + 类型 */}
                  <span className="th-name">{c}{(() => {
                    const i = (sorts || []).findIndex(s => s.field === c)
                    if (i < 0) return null
                    const s = (sorts || [])[i]
                    return <span style={{ color: 'var(--accent-ink)' }}> {s.order === 'asc' ? '↑' : '↓'}{(sorts || []).length > 1 ? <sup style={{ fontSize: 12 }}>{i + 1}</sup> : null}</span>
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
              {colWin.rightPad > 0 && <th aria-hidden style={{ width: colWin.rightPad, minWidth: colWin.rightPad, maxWidth: colWin.rightPad, padding: 0, border: 'none' }} />}
            </tr>
          </thead>
          <tbody>
            {useVirtual && range.start > 0 && <tr style={{ height: range.start * rowH }} aria-hidden><td colSpan={colSpan} style={{ padding: 0, border: 'none' }} /></tr>}
            {visible.map((r, ri) => renderRow(r, useVirtual ? range.start + ri : ri))}
            {useVirtual && range.end < rows.length && <tr style={{ height: (rows.length - range.end) * rowH }} aria-hidden><td colSpan={colSpan} style={{ padding: 0, border: 'none' }} /></tr>}
            {/* 不再渲染底部星号空行：结果集有几条就显示几行。
                新增记录走工具栏 ＋／快捷键，粘贴时落点自动落到末尾之后的暂存行 */}
            {/* 空结果时不渲染占位块（按用户要求移除），表头照常保留 */}
          </tbody>
        </table>
      </div>
      {bottomSlot}
      {/* 查询结果集：底栏「行 · 列 · 耗时」+ 右侧提示，不再重复记录导航 */}
      {total == null && rows.length > 0 && !hideStatus && <div className="grid-status">
        <span className="gs-strong">{t('{n} 行', { n: rows.length.toLocaleString() })}</span>
        <i>·</i>
        <span>{t('{n} 列', { n: visibleColumns.length })}</span>
        {durationMs != null && <><i>·</i><span>{durationMs} ms</span></>}
        <div className="spacer" />
        {!readOnly && ctx && <span className="gs-hint">{pendingCount || editingDirty ? t('已暂存 {n} 处，点 ✓ 应用', { n: displayPendingCount }) : t('双击或 F2 编辑单元格，回车暂存，点 ✓ 应用')}</span>}
        {readOnly && <span className="gs-hint">{t('右键单元格可复制为 JSON / INSERT')}</span>}
        {!readOnly && ctx && <>
          <button className={`btn ghost icon${pendingCount || editingDirty ? ' armed' : ''}`} disabled={!pendingCount && !editingDirty} title={t('应用 ✓')} onMouseDown={e => e.preventDefault()} onClick={() => void applyPending()}><Icon name="check" size={17} strokeWidth={3.2} /></button>
          <button className={`btn ghost icon${pendingCount || editingDirty ? ' armed' : ''}`} disabled={!pendingCount && !editingDirty} title={t('取消 ✕')} onMouseDown={e => e.preventDefault()} onClick={cancelPending}><Icon name="close" size={16} strokeWidth={3} /></button>
        </>}
        {onRefresh && <button className="btn ghost icon" title={t('刷新 ⟳')} onClick={onRefresh}><Icon name="refresh" size={17} /></button>}
        <button className="btn ghost icon" title={t('复制全部 (CSV)')} onClick={() => void copy([columns.join(','), ...rows.map(r => visibleColumns.map(c => cellText(r[c])).join(','))].join('\n'), t('已复制全部结果'))}><Icon name="copy" size={16} /></button>
      </div>}
      {/* 表数据视图：底栏顺序 ＋ − ✓ ✕ ⟳ | 记录导航 | 统计 | 视图切换 */}
      {total != null && <div className="rec-nav">
        {!readOnly && ctx && <>
          <button className="btn ghost icon" onClick={() => void addRow()} title={t('添加记录 ＋')}><Icon name="plus" size={17} /></button>
          <button className="btn ghost icon" onClick={() => { if (stageEdits) deleteStagedRow(); else void deleteSelected() }} disabled={selected == null && !activeCell} title={t('删除记录 −')}><Icon name="minusCircle" size={17} /></button>
          {displayPendingCount > 0 && <span className="rec-pending">{t('已暂存 {n} 处', { n: displayPendingCount })}</span>}
          <button className={`btn ghost icon${pendingCount || editingDirty ? ' armed' : ''}`} disabled={!pendingCount && !editingDirty} onMouseDown={e => e.preventDefault()} onClick={() => void applyPending()} title={t('应用 ✓')}><Icon name="check" size={17} strokeWidth={3.2} /></button>
          <button className={`btn ghost icon${pendingCount || editingDirty ? ' armed' : ''}`} disabled={!pendingCount && !editingDirty} onMouseDown={e => e.preventDefault()} onClick={cancelPending} title={t('取消 ✕')}><Icon name="close" size={16} strokeWidth={3} /></button>
          <button className="btn ghost icon" onClick={async () => { if (await confirmDiscard(t('刷新'))) onChanged?.() }} title={t('刷新 ⟳')}><Icon name="refresh" size={17} /></button>
          <span className="mtb-sep" />
        </>}
        {/* 记录导航（网格底部工具栏） */}
        <button className="btn ghost icon" disabled={page <= 1} onClick={() => void goPage(1)} title={t('首页')}><Icon name="skipStart" size={15} /></button>
        <button className="btn ghost icon" disabled={page <= 1} onClick={() => void goPage(page - 1)} title={t('上一页')}><Icon name="chevronLeft" size={15} /></button>
        <span className="rec-pos" title={totalEstimated ? t('总行数为估算值，与实际行数可能有偏差') : undefined}>{t('第 {i} 条记录（共 {n} 条）', { i: ((page - 1) * pageSize + 1).toLocaleString(), n: (totalEstimated ? t('约 {n}', { n: total.toLocaleString() }) : total.toLocaleString()) })}</span>
        <button className="btn ghost icon" disabled={!paging?.canNext} onClick={() => void goPage(page + 1)} title={t('下一页')}><Icon name="chevron" size={15} /></button>
        <button className="btn ghost icon" disabled={!paging?.canLast} onClick={() => void goPage(paging?.lastPage ?? pages)} title={t('末页')}><Icon name="skipEnd" size={15} /></button>
        <span className="rec-pages">{t('第 {p} / {pages} 页', { p: page, pages })}</span>
        {!readOnly && ctx && <span className="mtb-sep" />}
        <div className="spacer" style={{ flex: 1 }} />
        {onView && <div className="view-toggle">
          <button className={`vt-btn ${view !== 'form' ? 'on' : ''}`} title={t('网格视图')} onClick={() => void switchView('grid')}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 15h18M9 9v11M15 9v11" /></svg>
          </button>
          <button className={`vt-btn ${view === 'form' ? 'on' : ''}`} title={t('表单视图')} onClick={() => void switchView('form')}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>
          </button>
        </div>}
      </div>}
      {cornerSlot}
      {applyProgress && (
        <BusyOverlay active label={t('正在应用修改 {done}/{total}', { done: applyProgress.done, total: applyProgress.total })} />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}
      {headerMenu && <ContextMenu x={headerMenu.x} y={headerMenu.y} items={headerMenuItems()} onClose={() => setHeaderMenu(null)} />}
      {/* 表头悬浮提示：字段名 / 类型 / 备注（取表元数据里的列注释） */}
      {colTip && (() => {
        const c = colTip.col
        const comment = columnComments[c]
        const type = columnTypes[c]
        return (
          <div className="col-tip" role="tooltip" style={{ left: colTip.left, top: colTip.top }}>
            <div className="col-tip-name">{c}</div>
            {type && <div className="col-tip-type">{type}</div>}
            {comment && <div className="col-tip-comment">
              {/* 按用户要求去掉「备注」标签，直接展示列注释 */}
              <span className="col-tip-text">{comment}</span>
            </div>}
            {!type && !comment && <div className="col-tip-hint">{t('点击选择整列，右键排序')}</div>}
          </div>
        )
      })()}
    </div>
  )
}
