import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { sql, PostgreSQL, MySQL, MSSQL } from '@codemirror/lang-sql'
import { acceptCompletion, autocompletion, closeCompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { Prec, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, hoverTooltip, keymap } from '@codemirror/view'
import { toggleComment } from '@codemirror/commands'
import { Icon } from './Icon'
import { QueryPick } from './QueryPick'
import { useStore, tableKey } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { resolveTheme } from '../appearance'
import { useI18n, tPlain, currentLang } from '../i18n'
import { rankOptions, completionValidFor, completionStillValid, COMPLETION_POOL_LIMIT, COMPLETION_RANK_LIMIT } from '@shared/perf'
import { splitStatements, statementAt } from '../sqlStatements'
import { sqlEditorExtensions } from '../sqlTheme'
import { beautifySql } from '../sqlFormat'
import { explainSqlError } from '../sqlHelp'
import { buildTableDdl, createTableHoverDom, identifierAt } from '../tableHover'
import { insertPairHighlight } from '../insertPair'
import type { QueryResult } from '@shared/types'
import { adoptResult } from '../resultWire'
import { treeFetchSeq } from '../refreshConsistency'
import { DataGrid, type ExportFmt } from './DataGrid'
import { ExportFormatButton, lastExportFormat, rememberExportFormat } from './ExportFormatMenu'
import { StatementGrid } from './StatementGrid'
import { BusyOverlay } from './BusyOverlay'
import { copyToClipboard } from '../utils/clipboard'
import { setFocusArea } from '../utils/uiFocus'
import { resolveShortcuts, matchCombo, comboToCodeMirror } from '../shortcuts'
import { confirmOk } from './ConfirmDialog'
import { findDangerousStatements, type DangerKind } from '@shared/dangerousSql'
import { adoptDiscretePage } from '@shared/queryPaging'
import {
  normalizeResultPageSize, discretePagingView, clampDiscretePage, pageOffsetOf,
  lastPageOf, pageAfterPageSizeChange,
  needsAutoCount
} from '@shared/resultPaging'

/** 全库表名索引的一条记录：补全的「表名候选 / 表→库定位」都基于它 */
type TableIdxEntry = { database: string; name: string; kind: string; comment?: string }

/** INSERT 字段 ↔ 值 联动高亮：模块级单例，扩展数组重建时不丢装饰状态 */
const insertPairExt = insertPairHighlight()

/**
 * 窗口内查找（Ctrl+F）在编辑框里的高亮。
 * 用自绘 decoration，不用 Chromium 的 findInPage —— 那个是整页查找，侧栏/状态栏里同样的字
 * 也会被涂黄，而且清空关键字后高亮会留在页面上。这里查什么词就画什么，词一空立刻消失。
 */
const setEditorFind = StateEffect.define<string>()
const editorFindQuery = StateField.define<string>({
  create: () => '',
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setEditorFind)) return e.value
    return v
  }
})
const FIND_HIT_DECO = Decoration.mark({ class: 'cm-find-hit' })
/** 当前跳到的那一处：比其余命中更亮，否则「查找下一个」看不出跳到哪了 */
const FIND_ACTIVE_DECO = Decoration.mark({ class: 'cm-find-hit cm-find-hit-active' })
const setEditorFindActive = StateEffect.define<number>()
const editorFindActive = StateField.define<number>({
  create: () => -1,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setEditorFindActive)) return e.value
    return tr.docChanged ? -1 : v
  }
})
const editorFindDeco = EditorView.decorations.compute([editorFindQuery, editorFindActive, 'doc'], state => {
  const q = state.field(editorFindQuery).trim().toLowerCase()
  if (!q) return Decoration.none
  const active = state.field(editorFindActive)
  const text = state.doc.toString().toLowerCase()
  const ranges: any[] = []
  let i = 0
  while (ranges.length < 3000) {
    const at = text.indexOf(q, i)
    if (at < 0) break
    ranges.push((at === active ? FIND_ACTIVE_DECO : FIND_HIT_DECO).range(at, at + q.length))
    i = at + q.length
  }
  return Decoration.set(ranges, true)
})

/** 去掉 Electron IPC 的包装前缀，只留数据库返回的原始报错 */function errText(e: any): string {
  return String(e?.message || e || '')
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^(Error|Uncaught Error):\s*/i, '')
    .trim()
}

/** 从报错中取错误码（MySQL 1064 / SQL Server 102 / PostgreSQL 42601 …） */
function errCode(msg: string): string | null {
  const m = /^(?:\[[^\]]*\]\s*)?(\d{3,5})\b/.exec(msg) || /\b(ER_[A-Z_]+|42P01|42601|42S02|23505)\b/.exec(msg)
  return m ? m[1] : null
}

/** SQL 保留字：被当成表名/列名时 MySQL 会直接抛 1064，这里给出可操作的改法 */
const RESERVED_IDENTS = new Set([
  'order', 'group', 'key', 'index', 'desc', 'asc', 'range', 'condition', 'interval', 'system', 'usage',
  'references', 'match', 'rank', 'row', 'rows', 'over', 'partition', 'window', 'values', 'table', 'select',
  'from', 'where', 'join', 'on', 'limit', 'by', 'and', 'or', 'not', 'null', 'default', 'primary', 'unique',
  'check', 'foreign', 'add', 'all', 'distinct', 'case', 'when', 'then', 'else', 'end', 'like', 'in', 'is'
])

/** filter:false 时由我们给出匹配高亮区间 */
function matchRanges(label: string, typed: string): number[] {
  const at = typed ? label.toLowerCase().indexOf(typed.toLowerCase()) : -1
  return at < 0 ? [] : [at, at + typed.length]
}

/**
 * 允许库名/表名用双引号包起来（如 "healthy-shop".product_order），
 * 库名里可以带连字符、空格。按引号感知拆分限定名，而不是简单地 split('.')。
 */
function splitQualified(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote = ''
  for (const ch of text) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') { quote = ch === '[' ? ']' : ch; cur += ch; continue }
    if (ch === '.') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
const unquoteIdent = (s: string) => s.replace(/^([`"[])|([`"\]])$/g, '').replace(/""/g, '"')

/** FROM/JOIN 后面这些词是子句关键字，不是别名 */
const ALIAS_STOP = new Set('WHERE ORDER GROUP HAVING LIMIT OFFSET ON JOIN LEFT RIGHT INNER OUTER FULL CROSS UNION USING SET VALUES FOR LOCK ASC DESC AND OR NOT SELECT'.split(' '))

type TableAliasHit = { db?: string; table: string; alias?: string; aliasSql?: string }

/**
 * 从语句里提取 表名/别名 → 库.表。补全与悬停共用：
 * `FROM health.tb_dept d` 之后敲 `d.` 要能出字段，鼠标停在 `d` 上也要能弹表结构。
 * 带引号的标识符一律当表名，不拿 ALIAS_STOP 过滤 —— `order`、`set` 都是常见表名。
 * 别名键单独挂一份带 alias / aliasSql 的记录：补全要把别名本身当候选列出来，
 * 选中后原样写回（带引号的别名不能被拆坏）。
 */
function tableAliasesIn(text: string): Map<string, TableAliasHit> {
  const map = new Map<string, TableAliasHit>()
  const id = '(`[^`]*`|"[^"]*"|\\[[^\\]]+\\]|[\\w$-]+)'
  const re = new RegExp(`\\b(?:from|join|update|into)\\s+${id}(?:\\s*\\.\\s*${id})?(?:\\s+(?:as\\s+)?${id})?`, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const first = m[1] ? unquoteIdent(m[1]) : ''
    const second = m[2] ? unquoteIdent(m[2]) : ''
    const table = second || first
    const quoted = /^[`"[]/.test((second ? m[2] : m[1]) || '')
    if (!table || (!quoted && ALIAS_STOP.has(table.toUpperCase()))) continue
    const hit: TableAliasHit = { db: second ? first : undefined, table }
    map.set(table.toLowerCase(), hit)
    const alias = m[3] ? unquoteIdent(m[3]) : ''
    if (alias && alias.toLowerCase() !== table.toLowerCase() && !ALIAS_STOP.has(alias.toUpperCase())) {
      map.set(alias.toLowerCase(), { ...hit, alias, aliasSql: m[3] })
    }
  }
  return map
}

/** 已占用的别名（表名本身不算别名） */
function usedAliasNames(aliases: Map<string, TableAliasHit>): Set<string> {
  const out = new Set<string>()
  for (const [key, hit] of aliases) if (key !== hit.table.toLowerCase()) out.add(key)
  return out
}

/** 别名不能撞上的词：保留字 + 常见子句关键字 */
const ALIAS_UNSAFE = new Set([...RESERVED_IDENTS, ...'SELECT FROM WHERE AND OR NOT IN IS NULL AS BY ON JOIN LEFT RIGHT INNER OUTER FULL CROSS UNION ORDER GROUP HAVING LIMIT OFFSET USING SET VALUES FOR LOCK ASC DESC INSERT UPDATE DELETE CREATE DROP ALTER USE SHOW DESCRIBE INTO TABLE'.toLowerCase().split(' ')])

/**
 * 表别名：order_pe_service → ops（各段首字母），tb_add → ta，
 * 单词表名优先「首字母+首个辅音」（user → usr），都被占用就加 2、3…
 */
function aliasCandidates(table: string): string[] {
  const parts = table.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  if (parts.length > 1) {
    const initials = parts.map(p => p[0]).join('')
    return [initials.length >= 2 ? initials : '', parts[0].slice(0, 2), parts[0].slice(0, 3)].filter(Boolean)
  }
  const name = parts[0] || table.toLowerCase().replace(/[^a-z0-9]/g, '')
  const chars = [...name]
  const consonants = chars.slice(1).filter(ch => /[a-z]/.test(ch) && !'aeiou'.includes(ch))
  const out: string[] = []
  if (chars.length <= 3) out.push(name)
  if (chars.length >= 2 && consonants[0]) out.push(`${chars[0]}${consonants[0]}`)
  if (chars.length >= 2) out.push(chars.slice(0, 2).join(''))
  if (chars.length >= 3 && consonants.length >= 2) out.push(`${chars[0]}${consonants[0]}${consonants[1]}`)
  if (chars.length >= 3) out.push(chars.slice(0, 3).join(''))
  return out.filter(Boolean)
}

function generateTableAlias(table: string, used: Set<string>): string {
  for (const candidate of aliasCandidates(table)) {
    if (!ALIAS_UNSAFE.has(candidate) && !used.has(candidate)) return candidate
    for (let i = 2; i < 100; i++) {
      const numbered = `${candidate}${i}`
      if (!ALIAS_UNSAFE.has(numbered) && !used.has(numbered)) return numbered
    }
  }
  return ''
}

/** 当前输入位置是否处在「可以写表别名」的位置：FROM/JOIN 之后，或 FROM 的逗号列表里 */
function aliasContextAt(before: string): boolean {
  const tail = before.slice(Math.max(0, before.length - 400))
  if (/(?:^|\s)(?:from|join)\s+[\w$`"[\]\.-]*$/i.test(tail)) return true
  const lower = tail.toLowerCase()
  const from = lower.lastIndexOf('from')
  if (from < 0) return false
  const list = lower.slice(from)
  if (/\b(where|group\s+by|order\s+by|having|limit|union|on|using)\b/.test(list)) return false
  return /,[\s\w$`"[\]\.-]*$/.test(list)
}

/**
 * 光标前的限定名（db.表.字段 / "db-with-dash".表），不含已敲的半截词。
 * 注意：`base` 是 `text` 在文档里的起始位置（补全只看光标前 400 字符的窗口）。
 * 返回的 `from` 必须是**文档绝对位置** —— CodeMirror 拿它当替换起点，
 * 只给窗口内相对下标会替换到别处（实测会把上方整段 SQL 删掉）。
 */
function qualifierBefore(text: string, base = 0): { parts: string[]; typed: string; from: number } | null {
  // 末尾允许出现尚未闭合的引号（用户刚敲下 "heal 的瞬间也要弹候选）
  const re = /(?:[\w$-]+|`[^`]*`|"[^"]*"|\[[^\]]+\])(?:\s*\.\s*(?:[\w$-]+|`[^`]*`|"[^"]*"|\[[^\]]+\]|[\w$`"\[\]-]*))*$/g
  let m: RegExpExecArray | null
  let last: RegExpExecArray | null = null
  while ((m = re.exec(text))) last = m
  if (!last || !last[0].includes('.')) return null
  const raw = last[0]
  const parts = splitQualified(raw)
  if (/\.\s*$/.test(raw)) return { parts, typed: '', from: base + text.length }
  if (parts.length < 2) return null
  const typedRaw = parts[parts.length - 1]
  return { parts: parts.slice(0, -1), typed: unquoteIdent(typedRaw), from: base + text.length - typedRaw.length }
}

/**
 * 光标是否落在字符串 / 注释里。
 * 不能用 /'[^']*$/ 这种「最后一个引号之后」的写法：遇到 `id = '1' and id`
 * 会把闭合引号当成字符串起点，导致字符串后面的字段全部不再提示。
 * 逐字符扫描才能正确区分成对引号、MySQL 的 \' 与标准 SQL 的 '' 转义。
 */
function inStringOrComment(text: string): boolean {
  let quote = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (lineComment) {
      if (c === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (c === '*' && n === '/') { blockComment = false; i++ }
      continue
    }
    if (quote) {
      if (c === '\\') { i++; continue }      // MySQL 反斜杠转义
      if (c === "'") {
        if (n === "'") { i++; continue }      // SQL 标准 '' 转义
        quote = false
      }
      continue
    }
    if (c === "'") { quote = true; continue }
    if (c === '-' && n === '-') { lineComment = true; i++; continue }
    if (c === '/' && n === '*') { blockComment = true; i++; continue }
  }
  return quote || lineComment || blockComment
}

function reservedWordHint(sqlText: string, err: string): { word: string } | null {
  if (!/1064|syntax/i.test(err)) return null
  const re = /\b(?:from|join|update|into|table)\s+(?:[`"]?[\w$]+[`"]?\.)?([`"]?)([\w$]+)\1/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(sqlText))) {
    if (RESERVED_IDENTS.has(m[2].toLowerCase())) return { word: m[2] }
  }
  return null
}

/** 解析「单表简单查询」，用于判断结果集是否可就地编辑（单表 + 有主键才可改） */
function parseSingleTable(sqlText: string): { db?: string; table: string } | null {
  const text = sqlText.trim().replace(/;+\s*$/, '')
  if (!/^select\b/i.test(text)) return null
  if (/\b(join|union|group\s+by|having|distinct)\b/i.test(text)) return null
  // 括号不能一刀切拒绝：对 `WHERE id IN ('a','b')` 这类单表查询仍可编辑。
  // 只拒绝「聚合/标量子查询等会改变行结构」的写法，WHERE 里的值列表括号照常放行。
  if (/\b(?:count|sum|avg|min|max)\s*\(/i.test(text)) return null          // 聚合
  if (/\bfrom\s*\(\s*select\b/i.test(text)) return null                      // FROM 子查询
  if (/\bwhere\b[\s\S]*\b(?:in|exists|any|all)\s*\(\s*select\b/i.test(text)) return null // WHERE 子查询
  if (/\bselect\b[\s\S]*?\bfrom\b/.test(text) && /\(\s*select\b/i.test(text)) return null // 其它子查询
  const m = /^select\s+.+?\s+from\s+((?:`[^`]*`|"[^"]*"|\[[^\]]+\]|[\w$-]+)(?:\s*\.\s*(?:`[^`]*`|"[^"]*"|\[[^\]]+\]|[\w$-]+))?)(?:\s+(?:as\s+)?(?!where\b|order\b|limit\b|group\b|having\b)([A-Za-z_]\w*))?\s*([\s\S]*)$/i.exec(text)
  if (!m) return null
  // FROM 后面只允许接这些子句；出现逗号（多表）或别的连接方式时不给编辑
  const rest = (m[3] || '').trim()
  if (rest && !/^(where|order\s+by|limit|group\s+by|having|for\s+update|lock\s+in)\b/i.test(rest)) return null
  // WHERE 里允许普通括号（IN 值列表 / OR 分组），但不允许逗号分隔的多表 FROM（rest 已挡住 FROM 后的逗号）
  const parts = splitQualified(m[1]).map(unquoteIdent)
  if (parts.length > 2) return null
  return parts.length === 2 ? { db: parts[0], table: parts[1] } : { table: parts[0] }
}

/** 选区大小写转换（ Ctrl+Shift+U / Ctrl+Shift+L） */
const caseSel = (upper: boolean) => (view: EditorView): boolean => {
  const { state } = view
  const ranges = state.selection.ranges.filter(r => !r.empty)
  if (!ranges.length) return false
  view.dispatch({
    changes: ranges.map(r => {
      const text = state.sliceDoc(r.from, r.to)
      return { from: r.from, to: r.to, insert: upper ? text.toUpperCase() : text.toLowerCase() }
    }),
    userEvent: 'input'
  })
  return true
}

/** 一个结果集（一条产生结果集的 SQL 对应一个「结果 N」页签） */
type ResultSet = {
  sql: string
  result: QueryResult
  /** 产生该结果集时的连接/库：离散取页必须回到同一会话上下文 */
  connId?: string
  database?: string
  /** 该结果集自己的当前页 / 每页行数：切结果集回来恢复，不串页 */
  page?: number
  pageSize?: number
  /**
   * 自动 COUNT 状态（各结果集独立）：undefined=尚未计数（执行后/切到该
   * 结果集时自动触发），counting=计数中（状态栏「共 … 条」），
   * done=真实总数已回填，failed=失败明示可重试（不自动重试防死循环）。
   */
  countPhase?: 'counting' | 'done' | 'failed'
  countError?: string
}

/** 结果集是否可服务端离散分页（与 discretePagingView 的 pageable 同源） */
const isPageableResult = (r: QueryResult | null | undefined): boolean =>
  !!r && (r.pageable ?? (r.fetchSize != null || r.pageOffset != null))

export function QueryEditor({ tabId, connId, database }: { tabId: string; connId: string; database: string }) {
  // 首帧直接从标签取 SQL：历史「恢复到编辑器」/ 保存的查询打开时，
  // 不能等后续 effect 再灌进来（先渲染空编辑器再补内容，会闪一下且丢掉初始焦点）
  const [sqlText, setSqlText] = useState(() =>
    useStore.getState().tabs.find(x => x.id === tabId)?.sql || '')
  const [result, setResult] = useState<QueryResult | null>(() =>
    useStore.getState().tabs.find(x => x.id === tabId)?.cachedResult || null)
  const [error, setError] = useState<string | null>(null)
  /** 本次执行是否被用户停止：结果区显示持久「已取消」标记，不随 toast 4 秒消失 */
  const [cancelled, setCancelled] = useState(false)
  const [running, setRunning] = useState(false)
  const [exporting, setExporting] = useState(false)
  /** 多语句执行时每个结果集各占一个页签 */
  const [resultSets, setResultSets] = useState<ResultSet[]>([])
  const resultSetsRef = useRef<ResultSet[]>([])
  resultSetsRef.current = resultSets
  /** 多语句执行时每条语句的执行情况 */
  const [batches, setBatches] = useState<NonNullable<QueryResult['batches']>>([])
  /**
   * 执行过程实时清单。
   * 与最终结果 batches 分开存：执行中是主进程一条条推过来的，执行完再被最终结果整体覆盖，
   * 这样即使某条推送晚于返回也不会重复。
   */
  const [liveBatches, setLiveBatches] = useState<NonNullable<QueryResult['batches']>>([])
  /** 正在执行的那一条：{ 序号, SQL, 总条数 }，界面上给它一行「执行中…」 */
  const [liveStmt, setLiveStmt] = useState<{ index: number; total: number; sql: string } | null>(null)
  /** 当前结果页签：-1 = 信息（语句清单），>=0 = 结果 N */
  const [activeRs, setActiveRs] = useState(0)
  /** 最后一次执行的实际耗时：报错时既没有结果对象也没有语句清单，状态栏靠它显示「运行时间」 */
  const [lastMs, setLastMs] = useState<number | null>(null)
  const [dbs, setDbs] = useState<string[]>([])
  /** 库列表加载中：切换连接后下拉先显示「加载中…」，不要留一个空白框 */
  const [dbLoading, setDbLoading] = useState(false)
  /**
   * 库列表读取失败的原因（连不上 / 密码解不开 / 网络不通）。
   * 以前这里 catch 掉不吭声，下拉里只剩「（不指定数据库）」，用户会以为「选不了库」——
   * 必须把原因显示在下拉里并弹一条状态栏提示。
   */
  const [dbErr, setDbErr] = useState('')
  const [message, setMessage] = useState('')
  /** 实时运行时间（毫秒）与已取回行数 */
  const [elapsed, setElapsed] = useState(0)
  const [liveRows, setLiveRows] = useState(0)
  /** 排队序号（>0 表示本查询标签已有查询在跑，本次排在后面；不同标签各有独立会话，不互排队） */
  const [queuePos, setQueuePos] = useState(0)
  /** 停止中：按钮置灰，等主进程把已取回的行交回来 */
  const [stopping, setStopping] = useState(false)
  /**
   * 结果离散分页（DBX 式）：当前页独立状态，翻页按 offset/limit 向主进程
   * 取该页替换显示，不累计、不本地切片。行号跨页连续。
   * 每页行数：settings.pageSize（选项 → 数据 → 每页行数）只是
   * 新查询窗口的默认值，本窗口打开时取它；之后底部下拉只改本窗口
   * 自己的条数，不写回设置，设置里改默认值也只影响之后新开的窗口，
   * 已打开窗口保持自己的（多窗口互不影响）。
   * 设置尚未从主进程载入时先用 store 默认值，载入完成时采纳一次
   * 真实默认值（见下方 adoptDefaultPageSize effect）。
   */
  const [pageSize, setPageSize] = useState(() =>
    normalizeResultPageSize(useStore.getState().settings.pageSize))
  /** 本窗口是否已手动调整过每页行数（手动后不再采纳设置默认值） */
  const pageSizeManualRef = useRef(false)
  /** 是否已采纳过启动载入的设置默认值（只采纳一次） */
  const pageSizeDefaultAdoptedRef = useRef(useStore.getState().settingsLoaded)
  const [page, setPage] = useState(1)
  /** 离散取页 / COUNT 中：分页控件禁用 + spinner，防重复点击 */
  const [fetchingMore, setFetchingMore] = useState(false)
  const [, setFetchingPage] = useState<number | null>(null)
  /** 浮层点「停止执行」取消取页中：按钮置灰，等取页以 partial/取消收尾 */
  const [stoppingFetch, setStoppingFetch] = useState(false)
  const fetchingRef = useRef(false)
  /** 取页失败原因：条带展示并可重试，当前页数据与页码不受影响（不假跳） */
  const [fetchError, setFetchError] = useState('')
  /** COUNT 失败原因：明示，不静默当总数未知 */
  const [countError, setCountError] = useState('')
  /** 分页提示（如旧主进程未重启）：条带常显直到下一次成功取页 */
  const [pageNotice, setPageNotice] = useState('')
  /** 上一次失败的翻页动作，重试按钮原样再来（已确认过暂存丢弃的不再问） */
  const lastNavRef = useRef<{ kind: 'goto' | 'size' | 'last' | 'count'; page?: number; size?: number } | null>(null)
  /** 分页世代：重跑/切连接/切库后，旧取页返回直接丢弃（切结果集不 bump，计数可跨页签完成） */
  const pageGenRef = useRef(0)
  /** 结果世代：重跑/切连接/切库后，旧自动 COUNT 返回直接丢弃 */
  const resultGenRef = useRef(0)
  /** 当前结果页签镜像：异步 COUNT 完成时判断该不该同步到当前显示 */
  const activeRsRef = useRef(0)
  /** 当前显示的是 EXPLAIN 结果（不在 resultSets 里）：不触发自动 COUNT */
  const explainShownRef = useRef(false)
  /**
   * 取页串行队列：取页在标签会话物理连接上执行（USE/#temp/@变量上下文），
   * 同一时刻只取一页。自动 COUNT 不进这条队列——主进程让普通 SELECT 的
   * COUNT 走独立连接与翻页并行（爸爸决定 COUNT 不加开关、按现有规则），
   * 翻页不再排队等 COUNT；依赖会话的 COUNT 由主进程回落同会话，
   * 渲染层靠 countQueue 串行化计数本身、靠世代检查防串话。
   */
  const sessionQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const countQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  /** 是否有 COUNT 正在真正执行（排队中不算）：新执行时据此取消 */
  const countingActiveRef = useRef(false)
  const enqueueSession = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = sessionQueueRef.current.then(fn, fn)
    sessionQueueRef.current = run.then(() => undefined, () => undefined)
    return run
  }
  const enqueueCount = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = countQueueRef.current.then(fn, fn)
    countQueueRef.current = run.then(() => undefined, () => undefined)
    return run
  }
  /**
   * 新 SQL 执行前取代在途的自动 COUNT / 取页：先取消会话上的在途语句，
   * 再等队列排空（排队中的旧 COUNT 靠 resultGen 世代检查直接跳过），
   * 保证新查询不与旧 COUNT 并发在同一连接上。取消无效时最多等 5 秒，
   * 不让执行按钮无限挂起。
   */
  const supersedeSessionWork = async (forConnId: string) => {
    if (countingActiveRef.current || fetchingRef.current) {
      try { await window.api.query.cancel(forConnId, undefined, tabId) } catch { /* 取消失败靠队列排空兜底 */ }
    }
    // 取页队列必须排空；COUNT 队列只等取消落地（独立 COUNT 连接已被
    // query:cancel 一并取消，旧计数靠 resultGen 世代检查丢弃，不串话）
    await Promise.race([
      Promise.all([sessionQueueRef.current, countQueueRef.current]),
      new Promise<void>(resolve => window.setTimeout(resolve, 5000))
    ])
  }
  /** 暂存修改条数（DataGrid 上报，底栏据此显示「应用 / 取消」） */
  const [pendingCount, setPendingCount] = useState(0)
  /** 单元格仍在编辑态且改过原文：小勾此时也可直接点，不能等失焦 */
  const [editDirty, setEditDirty] = useState(false)
  /** 批量应用暂存修改进行中（DataGrid 逐条写库）：此时点击执行只提示、不并发跑查询 */
  const applyingEditsRef = useRef(false)
  const onApplyingChange = useCallback((applying: boolean) => { applyingEditsRef.current = applying }, [])
  const runIdRef = useRef('')
  /** W-04：快捷键/按钮重入守卫（ref 同步置位，双击 Ctrl+Enter 不会发出第二条 SQL） */
  const runBusyRef = useRef(false)
  const startedAtRef = useRef(0)
  /** 停止中的即时标记（state 有延迟，catch 里要据此区分「停止」和「报错」） */
  const stoppingRef = useRef(false)
  /** 字号缩放提示（Ctrl+滚轮） */
  const [zoomTip, setZoomTip] = useState<number | null>(null)
  const zoomSaveTimer = useRef<number | null>(null)
  const zoomTipTimer = useRef<number | null>(null)
  /** 结果集可编辑上下文：仅单表查询且能定位主键时给出 */
  const [editCtx, setEditCtx] = useState<{ connId: string; database: string; table: string } | null>(null)
  /** 只读原因（只有「能定位到一张有主键的表」的结果才可编辑，其余一律只读） */
  const [editWhy, setEditWhy] = useState('')
  /** 暂存修改对应的 UPDATE 语句，显示在状态栏左侧 */
  const [pendingSql, setPendingSql] = useState('')
  /**
   * 出错的那条语句原文（保留反引号、大小写与换行）。
   * 数据库返回的错误文本里的库名/表名是驱动自己拼的，通常会去掉反引号，
   * 用户会误以为「工具把反引号删了」；这里把真正发出去的语句原样附在错误下方。
   */
  const [failedSql, setFailedSql] = useState('')
  /** 查询窗口高度占比（拖动分隔条调整，记在本地） */
  const [editorPct, setEditorPct] = useState(() => {
    const v = Number(localStorage.getItem('gewudb.queryEditorPct'))
    return Number.isFinite(v) && v >= 18 && v <= 85 ? v : 50
  })
  // 细粒度订阅：元数据写入 store 时不重渲染编辑器，避免补全弹窗被重建
  const connections = useStore(s => s.connections)
  const updateTab = useStore(s => s.updateTab)
  // 只订阅编辑器真正用到的设置字段（性能组 10）：此前订阅整个 settings，
  // 改外观/语言等任意设置都会重渲染每个挂载的查询标签（keep-alive 下最多 9 个），
  // 并连带 extensions/basicSetup 重建 → CodeMirror 全量 reconfigure。
  const settings = useStore(useShallow(s => ({
    autoComplete: s.settings.autoComplete,
    editorBracketMatch: s.settings.editorBracketMatch,
    editorFontSize: s.settings.editorFontSize,
    editorLineNumbers: s.settings.editorLineNumbers,
    editorSyntaxHighlight: s.settings.editorSyntaxHighlight,
    editorSyntaxMaxMB: s.settings.editorSyntaxMaxMB,
    editorTabSize: s.settings.editorTabSize,
    editorWordWrap: s.settings.editorWordWrap,
    shortcuts: s.settings.shortcuts,
    theme: s.settings.theme,
    pageSize: s.settings.pageSize,
    settingsLoaded: s.settingsLoaded
  })))
  /** 设置里的每页行数默认值（选项 → 数据 → 每页行数）：只决定新窗口初值 */
  const configuredPageSize = normalizeResultPageSize(settings.pageSize)
  // 「跟随系统」时系统明暗变化也要让编辑器 chrome 跟上（此前靠 settings 整体换引用偶然触发）
  const [, setSysThemeTick] = useState(0)
  useEffect(() => {
    if (settings.theme !== 'system') return
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const h = () => setSysThemeTick(v => v + 1)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [settings.theme])
  const { t, m } = useI18n()
  /**
   * Ctrl+滚轮缩放字号：先改 CSS 变量立即生效，
   * 400ms 后写回设置（避免滚轮狂转时反复落盘）；右下角给一个字号提示。
   */
  const onZoom = useCallback((size: number) => {
    document.documentElement.style.setProperty('--sql-font-size', `${size}px`)
    setZoomTip(size)
    if (zoomTipTimer.current) window.clearTimeout(zoomTipTimer.current)
    zoomTipTimer.current = window.setTimeout(() => setZoomTip(null), 1200)
    if (zoomSaveTimer.current) window.clearTimeout(zoomSaveTimer.current)
    zoomSaveTimer.current = window.setTimeout(() => {
      const next = { ...useStore.getState().settings, editorFontSize: size }
      useStore.getState().setSettings(next)
      void window.api.app.saveSettings(next)
    }, 400)
  }, [])
  const conn = connections.find(c => c.id === connId)
  // 未保存修改标记：已保存的查询比对上次保存的正文，新查询只要有内容就算改动
  const tabQueryId = useStore(s => s.tabs.find(x => x.id === tabId)?.queryId)
  const tabSavedSql = useStore(s => s.tabs.find(x => x.id === tabId)?.savedSql)
  const queryDirty = tabQueryId ? sqlText !== (tabSavedSql ?? '') : !!sqlText.trim()
  /** 编辑器是否有非空选区：决定执行按钮显示「执行」还是「执行已选择的」 */
  const [hasSelection, setHasSelection] = useState(false)
  const viewRef = useRef<EditorView | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  /** 快捷键回调走 ref，避免编辑器扩展 memo 后闭包拿到旧的 run */
  const runRef = useRef<(mode?: 'auto' | 'all', override?: string, opts?: { seamless?: boolean }) => void>(() => {})
  /** 无缝重跑进行中（提交新增后补生成值）：旧结果网格保持挂载，信息表推送不顶掉它 */
  const seamlessRunRef = useRef(false)
  const lastSqlRef = useRef('')
  /** 结果面板当前是否可见（run 里据此决定要不要把结果区拉高一次） */
  const hasPanelRef = useRef(false)
  /** 同一份元数据只发一次请求，后续敲键直接 await 同一个 Promise */
  const dbFetch = useRef(new Map<string, Promise<any[]>>())
  const tmFetch = useRef(new Map<string, Promise<any>>())
  /** 表名 → 所属库（未指定默认库时用；'' 表示确认过这 30 个库里没有这张表，避免每次点号都重扫一遍） */
  const dbOfCache = useRef(new Map<string, string>())

  useEffect(() => { const tab = useStore.getState().tabs.find(x => x.id === tabId); if (tab?.sql) setSqlText(tab.sql) }, [tabId])

  /**
   * 新开 / 恢复的查询标签要直接把键盘焦点放进编辑器。
   * 否则从历史详情点「恢复到编辑器」后焦点还留在原按钮上，新标签看着打开了，
   * 但敲字没有落点，容易被当成恢复失败。
   */
  useEffect(() => {
    const id = window.setTimeout(() => {
      const v = viewRef.current
      if (!v) return
      v.focus()
      v.dispatch({ selection: { anchor: v.state.doc.length } })
    }, 60)
    return () => window.clearTimeout(id)
  }, [tabId])

  /* —— Ctrl+F 查找：只在编辑框与结果网格里高亮（见 store.find） —— */
  const find = useStore(s => s.find)
  const isActiveTab = useStore(s => s.activeTab === tabId)
  // 词一空 decoration 自动清掉；换词即重画，不会留上一次的黄块
  useEffect(() => {
    const v = viewRef.current
    if (!v) return
    const q = find.query.trim()
    const effects: any[] = [setEditorFind.of(find.query), setEditorFindActive.of(-1)]
    // 命中可能在可视区外：滚到最近的一处（已经可见时 'nearest' 不会再动）
    if (q) {
      const at = v.state.doc.toString().toLowerCase().indexOf(q.toLowerCase())
      if (at >= 0) effects.push(EditorView.scrollIntoView(at, { y: 'nearest' }))
    }
    v.dispatch({ effects })
  }, [find.query])
  const editorHits = useMemo(() => {
    const q = find.query.trim().toLowerCase()
    if (!q) return 0
    const text = sqlText.toLowerCase()
    let n = 0, i = 0
    while (n < 3000) {
      const at = text.indexOf(q, i)
      if (at < 0) break
      n++; i = at + q.length
    }
    return n
  }, [sqlText, find.query])
  // 只有当前激活的标签上报，否则多开几个查询时顶部数字会来回跳。
  // 依赖里必须带上 find.query：setFindQuery 每次都会把 editor/grid 归零，
  // 而命中数没变时 effect 不会重跑 —— 数字就会永远停在 0（改动前搜 "id" 显示 0 处的原因）。
  useEffect(() => {
    if (isActiveTab) useStore.getState().setFindHits('editor', editorHits)
  }, [editorHits, isActiveTab, tabId, find.query])
  // 「查找下一个」：编辑器有命中就滚编辑器；一个都没有时留给结果网格去跳，避免两处同时滚动
  useEffect(() => {
    if (!find.seq) return
    const v = viewRef.current
    const q = find.query.trim().toLowerCase()
    if (!v || !q || v.dom.offsetParent === null) return
    const text = v.state.doc.toString().toLowerCase()
    const poses: number[] = []
    let i = 0
    while (poses.length < 3000) {
      const at = text.indexOf(q, i)
      if (at < 0) break
      poses.push(at); i = at + q.length
    }
    if (!poses.length) return
    const cur = v.state.selection.main.head
    const next = poses.find(p => p > cur) ?? poses[0]
    v.dispatch({
      selection: { anchor: next, head: next + q.length },
      effects: [setEditorFindActive.of(next), EditorView.scrollIntoView(next, { y: 'center' })]
    })
  }, [find.seq])

  /** 每个标签独占一条物理会话：标签关闭 / 换连接时释放，避免连接泄漏（W10-4） */
  useEffect(() => {
    const owned = connId
    return () => { if (owned) void window.api.query.closeSession(owned, tabId) }
  }, [connId, tabId])

  /**
   * 预热会话：标签一旦拿到连接就把物理连接建好。
   * 否则首次点「执行」要额外等建连。
   * D-05：延迟 400ms 太长——用户开标签后往往立刻回车执行，仍会撞上冷建连；
   * 压到 120ms（编辑器首帧渲染后即预热），既让出首帧又不给「冷标签首查」留窗口。
   */
  useEffect(() => {
    if (!connId || !tabId) return
    const timer = setTimeout(() => { void window.api.query.warmSession(connId, tabId) }, 120)
    return () => clearTimeout(timer)
  }, [connId, tabId])

  /**
   * 连接被换掉（工具栏下拉 / 外部改 tab）时，把结果区清空 ——
   * 否则底栏还挂着上一个连接的 SQL、行数与翻页，看着像串了库。
   */
  const prevConnRef = useRef(connId)
  useEffect(() => {
    if (prevConnRef.current === connId) return
    prevConnRef.current = connId
    pageGenRef.current++; resultGenRef.current++; explainShownRef.current = false
    navBusyRef.current = 0; fetchingRef.current = false; setFetchingMore(false); setFetchingPage(null)
    setFetchError(''); setCountError(''); setPageNotice('')
    setResult(null); setResultSets([]); setActiveRs(0)
    setError(null); setMessage(''); setEditCtx(null); setEditWhy(''); setPendingSql('')
    setPage(1); setPendingCount(0); setEditDirty(false); setElapsed(0); setLiveRows(0)
    useStore.getState().setStatusInfo({ tabId, sql: '', message: '', durationMs: undefined, rowCount: undefined })
  }, [connId])

  // 连接切换后重新读取该连接的数据库列表（先取侧栏缓存，保证下拉秒开）
  useEffect(() => {
    if (!connId) { setDbs([]); setDbLoading(false); setDbErr(''); return }
    let cancelled = false
    const cached = (useStore.getState().tree[`${connId}::`] || []).filter(o => o.kind === 'database').map(o => o.name)
    // 先清空再填充：避免切换连接时残留上一个连接（例如 SQLite）的库名
    setDbs(cached)
    setDbErr('')
    setDbLoading(!cached.length)
    const rootSeq = treeFetchSeq.begin(`${connId}::`)
    void window.api.meta.databases(connId).then(list => {
      if (cancelled) return
      setDbs(list)
      // 查询窗口已经真实连上该连接（meta.databases 内部会 ensureConnected），状态栏要跟上
      const st = useStore.getState()
      if (!st.connectedIds.includes(connId)) st.setConnectedIds([...st.connectedIds, connId])
      // 同步到左侧树的根层：新建查询可能先连上连接，而侧栏还没刷新，
      // 否则侧栏会显示「（没有可访问的数据库）」。
      if (Array.isArray(list) && list.length && treeFetchSeq.isLatest(`${connId}::`, rootSeq)) {
        st.setTree(`${connId}::`, list.map((name: string) => ({ kind: 'database' as const, name, container: '' })))
      }
      // 查询窗口默认不选库：SQL 里直接写 "库名".表 或 库名.表 即可。
      // 这里只登记库列表供补全使用，绝不替用户自动选库。
      // 例外（问题 15b）：已选库与服务器真实库名仅大小写不同（SQL Server 默认库
      // 手填 firsthealth vs 实际 FirstHealth1）时规范化为真实写法，否则下拉里
      // 会同时出现两个同名库、补全/对象树也对不上。仅限 mssql（其库名不分大小写；
      // MySQL/PG 库名大小写敏感，不能这样合并）。
      const cur = useStore.getState().tabs.find(x => x.id === tabId)?.database || ''
      if (cur && useStore.getState().connections.find(c => c.id === connId)?.type === 'mssql') {
        const actual = (list as string[]).find(d => d.toLowerCase() === cur.toLowerCase())
        if (actual && actual !== cur) updateTab(tabId, { database: actual })
      }
    }).catch((e: any) => {
      // 连接没建起来（密码解不开 / 网络不通）时库列表必然为空：把原因留在下拉里，别让用户对着空白框猜
      if (cancelled) return
      // 主进程抛的是中英双语编码串，必须过 m() 解码，否则下拉里会出现 \u0001DBI18N 原始标记
      const msg = m(errText(e))
      setDbErr(msg)
      useStore.getState().toast(t('读取数据库列表失败：{msg}', { msg }), 'err')
    })
      .finally(() => { if (!cancelled) setDbLoading(false) })
    return () => { cancelled = true }
  }, [connId, tabId, updateTab])

  /** 切换连接：不自动选库；SQLite 沿用连接里的文件路径 */
  const switchConn = async (nextId: string) => {
    if (!nextId || nextId === connId) return
    // 上一个连接还在跑：先停掉，否则「正在执行…」会挂在新连接上
    if (running) {
      stoppingRef.current = false
      await window.api.query.cancel(connId, runIdRef.current || undefined, tabId)
      setRunning(false); setStopping(false)
    }
    runIdRef.current = ''
    const st = useStore.getState()
    if (!st.connectedIds.includes(nextId)) st.setConnectedIds([...st.connectedIds, nextId])
    const target = connections.find(c => c.id === nextId)
    const db = target?.type === 'sqlite' ? (target?.database || '') : ''
    // 标题不再拼「@ 连接」（按用户要求去掉描述）；切换结果由 toast 提示
    updateTab(tabId, {
      connId: nextId,
      database: db
    })
    setDbs([])
    setDbErr('')
    pageGenRef.current++; resultGenRef.current++; explainShownRef.current = false
    navBusyRef.current = 0; fetchingRef.current = false; setFetchingMore(false); setFetchingPage(null)
    setFetchError(''); setCountError(''); setPageNotice('')
    setResult(null); setResultSets([]); setBatches([]); setActiveRs(0); activeRsRef.current = 0
    setError(null); setMessage(''); setEditCtx(null); setEditWhy(''); setPendingSql('')
    setElapsed(0); setLiveRows(0); setLiveBatches([]); setLiveStmt(null); setLastMs(null)
    setCancelled(false); setFailedSql('')
    setPage(1); setPendingCount(0); setEditDirty(false); lastSqlRef.current = ''
    // 状态栏也别再挂着上一个连接的结果
    useStore.getState().setStatusInfo({ tabId, sql: '', message: '', durationMs: undefined, rowCount: undefined })
    useStore.getState().toast(t('已切换到 {n}', { n: target?.name || nextId }), 'ok')
  }
  const switchDb = (db: string) => {
    if (db === (database || '')) return
    updateTab(tabId, { database: db })
    if (running) { runIdRef.current = ''; void window.api.query.cancel(connId, undefined, tabId); setRunning(false); setStopping(false) }
    pageGenRef.current++; resultGenRef.current++; explainShownRef.current = false
    navBusyRef.current = 0; fetchingRef.current = false; setFetchingMore(false); setFetchingPage(null)
    setFetchError(''); setCountError(''); setPageNotice('')
    setResult(null); setResultSets([]); setBatches([]); setActiveRs(0); activeRsRef.current = 0
    setError(null); setMessage(''); setEditCtx(null); setEditWhy(''); setPendingSql('')
    setElapsed(0); setLiveRows(0); setLiveBatches([]); setLiveStmt(null); setLastMs(null)
    setCancelled(false); setFailedSql('')
    setPage(1); setPendingCount(0); setEditDirty(false)
    lastSqlRef.current = ''
    useStore.getState().setStatusInfo({ tabId, sql: '', message: '', durationMs: undefined, rowCount: undefined })
  }

  // 格式命令：大写/小写/首字母大写/注释/取消注释/缩进（作用于选区，无选区则全文）
  const formatCmd = useStore(s => s.formatCmd)
  useEffect(() => {
    if (!formatCmd || formatCmd.tabId !== tabId) return // 只处理发给本标签的格式命令
    const v = viewRef.current
    const sel = v ? v.state.selection.main : null
    const from = sel ? sel.from : 0
    const to = sel ? sel.to : sqlText.length
    const target = sqlText.slice(from, to)
    if (!target.trim()) { useStore.getState().clearFormatCmd(); return }
    const apply = (fn: (s: string) => string) => {
      const next = sqlText.slice(0, from) + fn(target) + sqlText.slice(to)
      if (v && sel && !sel.empty) v.dispatch({ changes: { from, to, insert: fn(target) } })
      else setSqlText(next)
      useStore.getState().clearFormatCmd()
    }
    switch (formatCmd.cmd) {
      case 'upper': apply(s => s.replace(/\b(select|from|where|insert|into|values|update|set|delete|create|table|alter|add|index|view|join|left|right|inner|on|group|by|order|having|limit|offset|and|or|as|distinct|count|sum|avg|min|max)\b/gi, m => m.toUpperCase())); break
      case 'lower': apply(s => s.replace(/\b(SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|ALTER|ADD|INDEX|VIEW|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|AND|OR|AS|DISTINCT)\b/g, m => m.toLowerCase())); break
      case 'initcap': apply(s => s.replace(/\b[a-z]+\b/gi, m => m.charAt(0).toUpperCase() + m.slice(1).toLowerCase())); break
      case 'comment': apply(s => s.split('\n').map(l => l.trim() ? '-- ' + l : l).join('\n')); break
      case 'uncomment': apply(s => s.split('\n').map(l => l.replace(/^\s*--\s?/, '')).join('\n')); break
      case 'indent': apply(s => beautifySql(s)); break
      default: useStore.getState().clearFormatCmd()
    }
  }, [formatCmd])

  /**
   * SQL 防抖同步（Top12 #4）：每键写全局 store 会让订阅 tabs 的 App/对象树
   * 整树重渲染。本地 sqlText 即时更新（编辑器/执行/脏标记都用它），
   * 停顿 300ms 后才同步 store；卸载、窗口失焦、以及主界面关闭/保存前
   * 广播的 gewudb:flush-sql 都立即 flush，保证 tab.sql 不丢最后几键。
   */
  const sqlSyncTimer = useRef<number | null>(null)
  const pendingSqlRef = useRef<string | null>(null)
  useEffect(() => {
    pendingSqlRef.current = sqlText
    if (sqlSyncTimer.current) window.clearTimeout(sqlSyncTimer.current)
    sqlSyncTimer.current = window.setTimeout(() => {
      sqlSyncTimer.current = null
      if (pendingSqlRef.current !== null) { updateTab(tabId, { sql: pendingSqlRef.current }); pendingSqlRef.current = null }
    }, 300)
  }, [sqlText, tabId, updateTab])
  useEffect(() => {
    const flush = () => {
      if (sqlSyncTimer.current) { window.clearTimeout(sqlSyncTimer.current); sqlSyncTimer.current = null }
      if (pendingSqlRef.current !== null) { updateTab(tabId, { sql: pendingSqlRef.current }); pendingSqlRef.current = null }
    }
    window.addEventListener('gewudb:flush-sql', flush)
    window.addEventListener('blur', flush)
    return () => { window.removeEventListener('gewudb:flush-sql', flush); window.removeEventListener('blur', flush); flush() }
  }, [tabId, updateTab])

  // 「选项 → 编辑器」改了字号：清掉 Ctrl+滚轮留下的内联字号，让设置真正生效
  useEffect(() => {
    const v = viewRef.current
    if (v) v.dom.style.fontSize = ''
  }, [settings.editorFontSize])

  /* —— 补全元数据：按需拉取并写回 store；返回 Promise 让补全可以等元数据到达 —— */
  const ensureDbObjects = useCallback((db: string): Promise<any[]> => {
    if (!connId || !db) return Promise.resolve([])
    const key = `${connId}::${db}`
    const cached = useStore.getState().tree[key]
    if (cached?.length) return Promise.resolve(cached)
    const inflight = dbFetch.current.get(key)
    if (inflight) return inflight
    const seq = treeFetchSeq.begin(key)
    const p = window.api.meta.objects(connId, db)
      .then((list: any[]) => { if (list?.length && treeFetchSeq.isLatest(key, seq)) useStore.getState().setTree(key, list); return list || [] })
      .catch(() => [] as any[])
      .finally(() => { dbFetch.current.delete(key) })
    dbFetch.current.set(key, p)
    return p
  }, [connId])

  const ensureTableMeta = useCallback((db: string, table: string): Promise<any> => {
    if (!connId || !table) return Promise.resolve(null)
    const key = tableKey(connId, db, table)
    const cached = useStore.getState().tableMeta[key]
    if (cached) return Promise.resolve(cached)
    const inflight = tmFetch.current.get(key)
    if (inflight) return inflight
    const p = window.api.meta.tableMeta(connId, db, table)
      .then((tm: any) => { if (tm) useStore.getState().setTableMeta(key, tm); return tm })
      .catch(() => null)
      .finally(() => { tmFetch.current.delete(key) })
    tmFetch.current.set(key, p)
    return p
  }, [connId])

  /**
   * 库列表兜底：刚连上/刚开窗口时拉 meta.databases 的那一趟可能还没回来，
   * 这时 `dbs` 是空的 —— 补全若只看 dbs 就会「什么都不弹」。这里按需补一次，
   * 结果按连接号记在 ref 里（state 到位后以 state 为准），避免每次键击都发请求。
   */
  const dbsRef = useRef<{ connId: string; list: string[] }>({ connId: '', list: [] })
  useEffect(() => { dbsRef.current = { connId, list: dbs } }, [connId, dbs])
  const dbsFetch = useRef<{ connId: string; p: Promise<string[]> } | null>(null)
  const getDbs = useCallback(async (): Promise<string[]> => {
    if (!connId) return []
    if (dbsRef.current.connId === connId && dbsRef.current.list.length) return dbsRef.current.list
    if (dbsFetch.current?.connId !== connId) {
      const p = window.api.meta.databases(connId)
        .then((list: string[]) => { dbsRef.current = { connId, list: list || [] }; return list || [] })
        .catch(() => [] as string[])
        .finally(() => { if (dbsFetch.current?.p === p) dbsFetch.current = null })
      dbsFetch.current = { connId, p }
    }
    return dbsFetch.current!.p
  }, [connId])

  /**
   * 全库表名索引：一次 IPC（MySQL 走 information_schema，约 0.2 秒）拿回所有库的表名，
   * 之后 60 秒内全部走内存。补全的表名候选、库名候选、表→库定位都基于它，
   * 不再逐库拉对象列表——27 个库逐个拉要 1~2 秒，键击触发的补全根本等不到。
   */
  const idxRef = useRef<{ connId: string; at: number; list: TableIdxEntry[] | null }>({ connId: '', at: 0, list: null })
  const idxFetch = useRef<{ connId: string; p: Promise<TableIdxEntry[] | null> } | null>(null)
  const getTableIndex = useCallback(async (): Promise<TableIdxEntry[] | null> => {
    if (!connId) return null
    const now = Date.now()
    if (idxRef.current.connId === connId && idxRef.current.list && now - idxRef.current.at < 60000) return idxRef.current.list
    if (idxFetch.current?.connId !== connId) {
      const p = window.api.meta.tableIndex(connId)
        .then((list: TableIdxEntry[] | null) => { if (list) idxRef.current = { connId, at: Date.now(), list }; return list })
        .catch(() => null)
        .finally(() => { if (idxFetch.current?.p === p) idxFetch.current = null })
      idxFetch.current = { connId, p }
    }
    return idxFetch.current!.p
  }, [connId])

  /**
   * 未指定默认库时，`FROM tb_dept d WHERE d.` 里的表不知道属于哪个库。
   * 先查全库索引（内存），再退回系统表单查。都拿不到就返回 ''（本次不弹字段），
   * 且**不缓存空值**：元数据可能只是还没就绪，缓存了之后怎么敲都不再提示。
   */
  const resolveTableDb = useCallback(async (table: string, ctx: CompletionContext): Promise<string> => {
    if (database) return database
    if (!connId || !table) return ''
    const low = table.toLowerCase()
    const known = dbOfCache.current.get(low)
    if (known !== undefined) return known
    const idx = await getTableIndex()
    if (ctx.aborted) return ''
    const hit = idx?.find(o => o.name.toLowerCase() === low)
    if (hit) { dbOfCache.current.set(low, hit.database); return hit.database }
    // 索引不可用（非 MySQL 等）：退回系统表单查
    const db2 = await window.api.meta.locateTable(connId, table).catch(() => '')
    if (ctx.aborted) return ''
    if (db2) { dbOfCache.current.set(low, db2); return db2 }
    return ''
  }, [connId, database, getTableIndex])

  // 换连接（或库列表刷新）后对象树是另一套，表 → 库的定位结果作废
  useEffect(() => { dbOfCache.current.clear(); idxRef.current = { connId: '', at: 0, list: null } }, [connId, dbs.length])

  // 补全数据懒加载（19）：打开编辑器不再预取全库表索引——只看不敲补全的
  // 标签不付这份负载；第一次真正触发表名/字段补全时 getTableIndex 按需拉取并缓存。

  /**
   * 异步补全：库名. → 该库表（带中文注释）；表名. / 别名. → 字段；
   * db.table. → 字段；前缀、包含、注释都能匹配，实在没命中时保留全表供选择。
   */
  /**
   * 补全候选池缓存（性能组 8）：表名池按「连接/库/位置/已用别名/语言」缓存，
   * 源数据（全库索引数组 / 对象列表 / tableMeta）引用不变就复用同一批选项对象。
   * 此前每个键击都为几万张表重建选项对象 + detail 字符串 + toLowerCase；
   * 现在配合 validFor，敲标识符字符时补全源根本不重跑，CM 本地过滤。
   * detail 里含「表/视图」等本地化文案，语言必须进缓存键，否则切语言后串话。
   */
  const optPoolCache = useRef(new Map<string, { src: unknown; opts: any[] }>())
  const cachedPool = useCallback((key: string, src: unknown, build: () => any[]): any[] => {
    const hit = optPoolCache.current.get(key)
    if (hit && hit.src === src) return hit.opts
    const opts = build()
    if (optPoolCache.current.size > 64) optPoolCache.current.clear()
    optPoolCache.current.set(key, { src, opts })
    return opts
  }, [])

  const completion = useMemo(() => {
    const KEYWORDS = ('SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE DROP ALTER ADD COLUMN INDEX JOIN LEFT RIGHT INNER OUTER ON GROUP BY ORDER HAVING LIMIT OFFSET AS AND OR NOT NULL IS IN LIKE BETWEEN DISTINCT COUNT SUM AVG MIN MAX CASE WHEN THEN ELSE END UNION ALL EXISTS USE SHOW DESCRIBE').split(' ')
    /** 内置片段：敲前缀就给出整段模板，回车直接铺开多行 */
    const SNIPPETS = [
      { body: 'INSERT INTO table (columns)\nVALUES (values);' },
      { body: 'UPDATE table\nSET column = value\nWHERE condition;' },
      { body: 'DELETE FROM table\nWHERE condition;' },
      { body: 'WITH name AS (\n  SELECT columns\n  FROM table\n)\nSELECT *\nFROM name;' },
      { body: 'JOIN table ON left_column = right_column' },
      { body: 'CASE\n  WHEN condition THEN value\n  ELSE default\nEND' }
    ]

    type Opt = { label: string; type: string; detail?: string; boost?: number; apply?: string }
    /** 需要反引号才能执行的标识符：保留字，或含连字符/空格等非 [\w$] 字符（如 healthy-shop） */
    const needsQuote = (s: string) => !/^[\w$]+$/.test(s) || RESERVED_IDENTS.has(s.toLowerCase())
    /** detail = 弹窗右侧信息（库.表 / 「表  [类型]  -- 注释」），同一套排法 */
    const mk = (label: string, type: string, detail?: string, boost = 0, note?: string, alias?: string): Opt => {
      let apply: string | undefined
      if (type === 'namespace') {
        // 库名（healthy-shop）：补成 `healthy-shop`. 并带点，选中后直接进入表名补全
        apply = needsQuote(label) ? `\`${label}\`.` : undefined
      } else if (type === 'class' || type === 'property') {
        // 表名 / 字段名（order、带连字符的视图名）同样补反引号
        apply = needsQuote(label) ? `\`${label}\`` : undefined
        // 选表时顺手带出别名：FROM order_pe_service → ... ops
        if (type === 'class' && alias) apply = `${apply ?? label} ${alias}`
      }
      return {
        label, type,
        // 把注释直接接在 detail 尾巴上（`表  [类型]  -- 注释`），一行读完；
        // 之前单开第三列定宽，短名字的行右侧会留一大片空白，弹窗被撑到 620px。
        detail: note ? (detail ? `${detail}  -- ${note}` : note) : detail,
        boost, apply
      }
    }
    // 排名语义不变（前缀 > 包含 > 注释，组内 boost 降序，字段 boost 3 排表名前），
    // 实现走 shared/perf 的 rankOptions：小写形式按对象缓存，不再每键全量 toLowerCase。
    // 注意不能再原地 sort 入参——候选池现在是缓存共享的，原地排序会污染缓存顺序。
    const rank = (opts: Opt[], typed: string, limit: number): Opt[] => rankOptions(opts, typed, limit)
    const aliasesIn = tableAliasesIn
    /**
     * 光标所在**整条**语句（不只看光标之前）：`SELECT id, ▮ from order_pe_service` 这种
     * 「先写完整句、再回头点字段」的写法很常见，只看光标前就等于看不见 FROM，字段一个也补不出来。
     * 大文档不整篇扫描，只在光标前后各取一段窗口。
     */
    const stmtOf = (ctx: CompletionContext): string => {
      const doc = ctx.state.doc
      if (doc.length <= 8000) return statementAt(doc.toString(), ctx.pos)?.text ?? doc.toString()
      const from = Math.max(0, ctx.pos - 4000)
      const to = Math.min(doc.length, ctx.pos + 4000)
      const win = ctx.state.sliceDoc(from, to)
      return statementAt(win, ctx.pos - from)?.text ?? win
    }
    const tableOpts = (objs: any[], db?: string, aliasFor?: (name: string) => string): Opt[] => objs
      .filter(o => ['table', 'view', 'collection'].includes(o.kind))
      .map(o => mk(
        o.name, 'class',
        db ? `${db}.${o.name}` : undefined,
        0,
        o.meta?.comment || (o.kind === 'view' ? tPlain('视图') : tPlain('表')),
        aliasFor?.(o.name)
      ))
    const withMatch = (opts: Opt[], typed: string, from: number): CompletionResult | null => {
      // validFor（性能组 8）：已敲部分是标识符字符时，一次给足候选池，
      // 后续键击由 CodeMirror 本地过滤，不再重跑补全源（此前每键全量重建+排名）。
      // 含中文等非标识符字符是按注释搜，CM 本地过滤只看 label 会误杀注释命中，
      // 那种情况保留旧路径：filter:false + 自定义高亮，逐键重查。
      // validFor 与 filter:false 不能同时给（CM 文档明示）。
      if (completionValidFor(typed)) {
        const list = rank(opts, typed, COMPLETION_POOL_LIMIT)
        if (!list.length) return null
        // 本地过滤最多撑 2 个新字符就重查（completionStillValid），
        // 防止超大库靠后候选进不了 1000 池子、敲全名也补不出来
        return { from, options: list, validFor: (text: string) => completionStillValid(typed, text) }
      }
      const list = rank(opts, typed, COMPLETION_RANK_LIMIT)
      // 候选被输入内容过滤光时**不要弹窗**：以前返回空 options，CodeMirror 会渲染一个
      // 空的小白框（截图里那个 40px 的空块），既没信息又挡住视线。
      if (!list.length) return null
      return { from, options: list, filter: false, getMatch: c => matchRanges(c.label, typed) }
    }

    const qualified = async (ctx: CompletionContext, parts: string[], typed: string, from: number): Promise<CompletionResult | null> => {
      const names = parts.map(unquoteIdent)
      const last = names[names.length - 1]
      if (names.length >= 2) {
        // db.table. → 该表字段（支持 "db-name"."table".字段）
        // SQL Server 的两段限定名是「架构.表」（如 dbo.qa_crud），不是「库.表」：
        // dbo 是架构名而非库名，不能传给 tableMeta。
        // 正确做法：库取当前连接库，表传完整 schema.table，交给 tableMeta.split() 拆解。
        const isMs = conn?.type === 'mssql'
        const metaDb = isMs ? database : (names[0] || database)
        const metaTable = isMs && names.length === 2 ? `${names[0]}.${last}` : last
        const tm = await ensureTableMeta(metaDb, metaTable)
        if (ctx.aborted) return null
        // 字段行第二列是「表名 [类型]」，第三列是注释，比只显示类型更好认
        const opts = cachedPool(`fld|${connId}|${metaDb}|${metaTable}|0|${last}`, tm, () =>
          (tm?.columns || []).map((c: any) => mk(c.name, 'property', `${last}  [${c.type}]`, 0, c.comment)))
        return withMatch(opts, typed, from)
      }
      const q = last
      const dbList = dbs.length ? dbs : await getDbs()
      if (ctx.aborted) return null
      // 选库名里的表时也要带别名（FROM health.tb_dept → tb_dept d）
      const allowAlias = aliasContextAt(ctx.state.sliceDoc(Math.max(0, ctx.pos - 400), ctx.pos))
      // 已用别名只算一次：此前 aliasFor 每张表都重解析整条语句，库里表多时是平方级浪费
      const usedAliases = allowAlias ? usedAliasNames(aliasesIn(stmtOf(ctx))) : null
      const aliasSig = usedAliases ? [...usedAliases].sort().join(',') : '-'
      const aliasFor = usedAliases
        ? (name: string) => generateTableAlias(name, usedAliases)
        : undefined
      if (dbList.includes(q) || useStore.getState().tree[`${connId}::${q}`]) {
        // 库名. → 该库的表
        const cachedObjs = useStore.getState().tree[`${connId}::${q}`]
        if (!cachedObjs?.length) {
          // 先用全库索引过滤，省掉一次对象列表往返
          const idx = await getTableIndex()
          if (ctx.aborted) return null
          if (idx) {
            const opts = cachedPool(`qidx|${connId}|${q}|${aliasSig}|${currentLang()}`, idx, () =>
              idx.filter(o => o.database === q)
                .map(o => mk(o.name, 'class', `${q}.${o.name}`, 0,
                  o.comment || tPlain(o.kind === 'view' ? '视图' : '表'),
                  aliasFor?.(o.name))))
            return withMatch(opts, typed, from)
          }
        }
        const objs = cachedObjs?.length ? cachedObjs : await ensureDbObjects(q)
        if (ctx.aborted) return null
        // 补全弹窗右两列分别显示「库.表」与中文注释
        const opts = cachedPool(`objs|${connId}|${q}|0|${aliasSig}|${currentLang()}`, objs, () => tableOpts(objs, q, aliasFor))
        return withMatch(opts, typed, from)
      }
      // 表名. / 别名. → 字段（未指定默认库时先跨库定位这张表在哪个库）
      const hit = aliasesIn(stmtOf(ctx)).get(q.toLowerCase())
      const tbl = hit?.table || q
      const dbOf = hit?.db || await resolveTableDb(tbl, ctx)
      if (ctx.aborted) return null
      if (!dbOf) return null
      const tm = await ensureTableMeta(dbOf, tbl)
      if (ctx.aborted) return null
      const opts = cachedPool(`fld|${connId}|${dbOf}|${tbl}|0|${tbl}`, tm, () =>
        (tm?.columns || []).map((c: any) => mk(c.name, 'property', `${tbl}  [${c.type}]`, 0, c.comment)))
      return opts.length ? withMatch(opts, typed, from) : null
    }

    return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
      const winStart = Math.max(0, ctx.pos - 400)
      const before = ctx.state.sliceDoc(winStart, ctx.pos)
      if (inStringOrComment(before)) return null // 注释 / 字符串里不补全（用光标前窗口，支持跨行）
      // 词边界要包含连字符，否则输入 healthy-sh 时只把 sh 当待替换词，
      // 选库名后会拼成 healthy-sheet1
      const seg = /[\w$`"\[\]-]*$/.exec(before)?.[0] || ''
      const typed = unquoteIdent(seg)

      const qual = qualifierBefore(before, winStart)
      if (qual) return qualified(ctx, qual.parts, qual.typed, qual.from)
      const stmt = stmtOf(ctx)

      const word = ctx.matchBefore(/[\w$-]+$/)
      // 触发时机：停在 WHERE / AND / ON / SELECT 列表、逗号或左括号后面，
      // 一个字母都没敲也直接弹字段列表。这里以前只认「已经敲了字符」，
      // 所以 `WHERE ▮` 这种位置必须按 Ctrl+Space 才出候选。
      const valueSlot = /(?:^|\s)(?:select|where|and|or|on|having|group\s+by|order\s+by|set|values)\s+$/i.test(before)
        || /[,.(]\s*$/.test(before)
      if (!word && !ctx.explicit && !valueSlot) return null
      const clause = /(?:^|\s)(from|join|update|into|table|describe|desc|use|show)\s+[\w$`"\[\]]*$/i.exec(before)?.[1]?.toLowerCase()
      const dbOnly = clause === 'use' || clause === 'show'
      const tableFirst = !!clause && !dbOnly
      const opts: Opt[] = []
      // 库列表还没到位时（刚开窗口）也补一次，否则这里连库名都列不出来
      const dbList = dbs.length ? dbs : await getDbs()
      if (ctx.aborted) return null
      // 选表时自动带别名；光标后面已经写了别名（FROM tb▮ t）就不再重复追加
      const afterCursor = ctx.state.sliceDoc(ctx.pos, Math.min(ctx.state.doc.length, ctx.pos + 40))
      const aliasAllowed = aliasContextAt(before) && !/^\s+(?:as\s+)?[\w$`"[]+/i.test(afterCursor)
      const existingAliases = usedAliasNames(aliasesIn(stmt))
      const aliasFor = aliasAllowed
        ? (name: string) => generateTableAlias(name, existingAliases)
        : undefined

      if (!dbOnly) {
        // 全库表名索引优先：一次 IPC 即可给出所有库的表名，不再逐库拉对象列表
        const idx = await getTableIndex()
        if (ctx.aborted) return null
        const aliasSig = aliasAllowed ? [...existingAliases].sort().join(',') : '-'
        if (idx) {
          // 有默认库时只给该库的表；没有默认库时跨库列（右侧第二列显示「库.表」）
          const boost = tableFirst ? (database ? 2 : 1) : 0
          const pool = cachedPool(`idx|${connId}|${database}|${boost}|${aliasSig}|${currentLang()}`, idx, () =>
            (database ? idx.filter(o => o.database === database) : idx)
              .map(o => mk(o.name, 'class', `${o.database}.${o.name}`, boost,
                o.comment || tPlain(o.kind === 'view' ? '视图' : '表'),
                aliasFor?.(o.name))))
          for (const o of pool) opts.push(o)
        } else if (database) {
          let objs = useStore.getState().tree[`${connId}::${database}`]
          if (!objs?.length) objs = await ensureDbObjects(database)
          if (ctx.aborted) return null
          const boost = tableFirst ? 2 : 0
          const pool = cachedPool(`objs|${connId}|${database}|${boost}|${aliasSig}|${currentLang()}`, objs, () =>
            tableOpts(objs || [], database, aliasFor).map(o => ({ ...o, boost })))
          for (const o of pool) opts.push(o)
        } else {
          // 索引不支持（非 MySQL 等）：退回逐库拉取
          const scope = dbList.slice(0, 30)
          const lists = await Promise.all(scope.map(db => ensureDbObjects(db)))
          if (ctx.aborted) return null
          const boost = tableFirst ? 1 : 0
          scope.forEach((db, i) => {
            const pool = cachedPool(`objs|${connId}|${db}|${boost}|${aliasSig}|${currentLang()}`, lists[i], () =>
              tableOpts(lists[i], db, aliasFor).map(o => ({ ...o, boost })))
            for (const o of pool) opts.push(o)
          })
        }
      }
      for (const d of dbList) opts.push(mk(d, 'namespace', tPlain('数据库'), tableFirst ? 1 : 0))
      if (!tableFirst) {
        // 语句里已定义的表别名本身也是候选（WHERE o▮ → ops / 表别名 · order_pe_service），
        // 排在字段前面；没敲前缀时不列，否则空位上会多出一排用不上的别名
        if (typed && !dbOnly) {
          for (const hit of aliasesIn(stmt).values()) {
            if (!hit.alias) continue
            opts.push({
              label: hit.alias, type: 'text',
              detail: `${tPlain('表别名')} · ${hit.db ? `${hit.db}.${hit.table}` : hit.table}`,
              boost: 20, apply: hit.aliasSql ?? hit.alias
            })
          }
        }
        // 语句里已提到的表/别名：把字段也放进来（SELECT / WHERE 里直接敲列名）
        // 同一张表会同时以「表名」和「别名」两个键登记，这里按 库.表 去重，否则字段列两遍
        const seenTables = new Set<string>()
        for (const hit of aliasesIn(stmt).values()) {
          // 未指定默认库时也要能定位到表所属的库，否则这里同样是拿空库名去查、一条字段都出不来
          const dbOf = hit.db || await resolveTableDb(hit.table, ctx)
          if (ctx.aborted) return null
          if (!dbOf) continue
          const tk = `${dbOf.toLowerCase()}.${hit.table.toLowerCase()}`
          if (seenTables.has(tk)) continue
          seenTables.add(tk)
          const tm = await ensureTableMeta(dbOf, hit.table)
          if (ctx.aborted) return null
          // 字段优先于表名：在 SELECT 列表里补的是列，不是再挑一张表（表名会把前 60 项占满）
          // 第二列带表名 + 类型、第三列带注释，多表 JOIN 时才分得清这个字段来自哪张表
          const pool = cachedPool(`fld|${connId}|${dbOf}|${hit.table}|3|${hit.table}`, tm, () =>
            (tm?.columns || []).map((c: any) => mk(c.name, 'property', `${hit.table}  [${c.type}]`, 3, c.comment)))
          for (const o of pool) opts.push(o)
        }
        // 片段建议（ins → INSERT INTO table (columns) VALUES (values);）：只在已经敲了前缀时才给，
        // 否则 `WHERE ▮` 这种空位会把整段模板排到字段列表最前面，反而挡住要补的字段。
        if (typed) {
          const q = typed.toLowerCase()
          for (const s of SNIPPETS) {
            const one = s.body.replace(/\s+/g, ' ').trim()
            if (!one.toLowerCase().startsWith(q)) continue
            opts.push({ ...mk(one, 'snippet', undefined, 6), apply: s.body })
          }
        }
        for (const k of KEYWORDS) opts.push(mk(k, 'keyword', undefined, 1))
      }
      if (!opts.length) return null
      return withMatch(opts, typed, word ? word.from : ctx.pos)
    }
  }, [connId, database, dbs, ensureDbObjects, ensureTableMeta, resolveTableDb, getDbs, getTableIndex, cachedPool])

  /**
   * 表名悬停 → 表结构浮层。
   * 支持 FROM/JOIN 后的表名、`库.表`、以及语句里定义过的别名；
   * 别名.字段 这种限定列不会当成表名弹整张表。DDL 优先用元数据里的 SHOW CREATE TABLE 原文。
   */
  const tableHover = useMemo(() => hoverTooltip(async (view, pos) => {
    if (!connId) return null
    const docText = view.state.doc.toString()
    const hit = identifierAt(docText, pos)
    if (!hit || !hit.parts.length) return null
    const stmt = statementAt(docText, hit.from)?.text ?? docText
    const aliases = tableAliasesIn(stmt)
    const isMs = conn?.type === 'mssql'
    let table = ''
    let metaTable = ''
    let db = ''

    if (hit.parts.length >= 2) {
      const first = hit.parts[0]
      const last = hit.parts[hit.parts.length - 1]
      const aliasHit = aliases.get(first.toLowerCase())
      // ops.balance_id：别名限定的字段，不弹表结构
      if (aliasHit && aliasHit.table.toLowerCase() !== last.toLowerCase()) return null
      table = last
      if (isMs) {
        // SQL Server 两段是「架构.表」，三段才是「库.架构.表」
        metaTable = hit.parts.slice(-2).join('.')
        db = hit.parts.length >= 3 ? hit.parts[0] : (database || '')
      } else {
        metaTable = last
        db = first
      }
    } else {
      const name = hit.parts[0]
      const aliasHit = aliases.get(name.toLowerCase())
      if (aliasHit) {
        table = aliasHit.table
        metaTable = table
        db = aliasHit.db || ''
      } else {
        const idx = await getTableIndex()
        const found = idx?.find(o => o.name.toLowerCase() === name.toLowerCase())
        if (!found) return null
        table = found.name
        metaTable = found.name
        db = found.database
      }
    }
    if (!table) return null
    if (!db) db = database || await window.api.meta.locateTable(connId, table).catch(() => '')
    if (!db) return null
    const tm = await ensureTableMeta(db, metaTable)
    if (!tm) return null
    const ddl = (tm.ddl && String(tm.ddl).trim()) || buildTableDdl(conn?.type, table, tm)
    if (!ddl) return null
    return {
      pos: hit.from,
      end: hit.to,
      above: true,
      create: () => ({
        dom: createTableHoverDom({
          table,
          kind: tm.kind,
          comment: tm.comment,
          ddl,
          onCopy: (text: string) => { void copyToClipboard(text) }
        })
      })
    }
  }, { hoverTime: 350, hideOnChange: true }), [connId, database, conn, ensureTableMeta, getTableIndex])

  const dialect = useMemo(() => {
    if (!conn) return [sql()]
    if (conn.type === 'mysql' || conn.type === 'mariadb') return [sql({ dialect: MySQL })]
    if (conn.type === 'mssql') return [sql({ dialect: MSSQL })]
    return [sql({ dialect: PostgreSQL })] // MongoDB 使用类 JS 语法，高亮够用
  }, [conn])

  // 「选项 → 编辑器」：大文件超过阈值时自动关语法高亮，避免卡顿
  const syntaxOff = settings.editorSyntaxHighlight === false
    || sqlText.length > (settings.editorSyntaxMaxMB ?? 10) * 1024 * 1024
  const extensions = useMemo(() => [
    ...dialect,
    // 选区变化 → 执行按钮在「执行 / 执行已选择的」间切换
    EditorView.updateListener.of(u => {
      if (u.selectionSet || u.docChanged) setHasSelection(!u.state.selection.main.empty)
    }),
    tableHover,
    // INSERT 的字段清单与 VALUES 联动：光标在字段上点亮同列所有值，在值上点亮字段
    insertPairExt,
    autocompletion({
      override: [completion],
      activateOnTyping: settings.autoComplete !== false,
      maxRenderedOptions: 50,
      icons: true,
      // 行 class 带上类型：表行（class）与字段行（property）用同一套两列排布，
      // （对象名 | 「库.表  [类型]  -- 注释」），不再单开定宽注释列
      optionClass: (c: any) => `q-opt q-opt-${c.type || 'text'}`
    }),
    // 补全菜单打开时 Tab 接受选中补全（与 Enter 一致）；没打开时 acceptCompletion
    // 返回 false 放行，Tab 仍走 basicSetup 的缩进。Shift+Tab 不绑，保持反缩进。
    Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    // 编辑器命令键位来自快捷键定义表（选项→快捷键可改绑/解绑，默认 Ctrl+Shift+Enter /
    // Ctrl+Enter / Ctrl+R / Ctrl+/ / Ctrl+Shift+U / Ctrl+Shift+L）。
    // 必须抢在 CodeMirror 默认 Mod-Enter（插入换行）之前，否则执行键会先塞空行；
    // 解绑（空串）则不注册，恢复编辑器默认行为。顺序即优先级：执行全部排最前。
    Prec.highest(keymap.of((() => {
      const sc = resolveShortcuts(settings.shortcuts)
      const bind = (id: string, run: (view: any) => boolean) => {
        const key = comboToCodeMirror(sc[id] || '')
        return key ? [{ key, run }] : []
      }
      return [
        ...bind('runAll', () => { runRef.current('all'); return true }),
        ...bind('runCurrent', () => { runRef.current('auto'); return true }),
        ...bind('runQuery', () => { runRef.current('auto'); return true }),
        ...bind('toggleComment', toggleComment),
        ...bind('caseUpper', caseSel(true)),
        ...bind('caseLower', caseSel(false))
      ]
    })())),
    ...(settings.editorWordWrap !== false ? [EditorView.lineWrapping] : []),
    editorFindQuery,
    editorFindActive,
    editorFindDeco,
    // 主题只以「是否深色」进依赖（性能组 10）：换色系/调密度/切语言都不重建 extensions，
    // 颜色走 CSS 变量即时生效；深浅切换时 sqlTheme 内部也只是换 chrome 单例。
    ...sqlEditorExtensions(resolveTheme(settings.theme || 'dark') === 'dark', syntaxOff, onZoom)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [dialect, completion, tableHover, settings.autoComplete, resolveTheme(settings.theme || 'dark'), settings.editorWordWrap, settings.shortcuts, syntaxOff, onZoom])

  /**
   * basicSetup 必须记忆化（性能组 10）：@uiw/react-codemirror 把它放进
   * reconfigure effect 的依赖里，此前内联对象每帧新引用 → 每次重渲染
   * （敲键、状态栏、计时）都对编辑器做一次全量 StateEffect.reconfigure。
   */
  const basicSetup = useMemo(() => ({
    // 不要行号左侧的折叠箭头：sqlTheme 已把它做成小尺寸，但视觉上仍是噪声，
    // 且 SQL 编辑器里折叠极少用到（关掉后 foldKeymap 也一并卸载，Ctrl-Shift-[ 不再生效）
    foldGutter: false,
    lineNumbers: settings.editorLineNumbers !== false,
    highlightActiveLine: true,
    highlightActiveLineGutter: settings.editorLineNumbers !== false,
    // 选中文本只画一层蓝色选区：不额外把「相同文字的另一处」涂成绿色
    highlightSelectionMatches: false,
    // 编辑器内 Ctrl+F 交给应用自己的查找条（main.tsx 全局快捷键），
    // 否则 CodeMirror 会在编辑器底部再弹一个 Find / Replace 面板（两个查找框并存）
    searchKeymap: false,
    bracketMatching: settings.editorBracketMatch !== false,
    closeBrackets: true,
    autocompletion: false,
    syntaxHighlighting: !syntaxOff,
    tabSize: settings.editorTabSize ?? 2,
    indentOnInput: settings.editorBracketMatch !== false
  }), [settings.editorLineNumbers, settings.editorBracketMatch, settings.editorTabSize, syntaxOff])

  /**
   * 取出要执行的部分：
   * - 有选中文本 → 只执行选区
   * - 没有选中 → 执行当前面板里的**全部** SQL（不做「光标所在语句」的裁剪）
   *
   * 一律从编辑器文档取文本，不读 React state：按 Ctrl+R 的瞬间 state 可能还没提交，
   * 读到上一版就会少跑最后敲的那几个字符。
   */
  const pickSql = (): { text: string; scope: 'selection' | 'all'; from: number } => {
    const v = viewRef.current
    if (v) {
      const doc = v.state.doc.toString()
      const sel = v.state.selection.main
      if (!sel.empty) return { text: v.state.sliceDoc(sel.from, sel.to), scope: 'selection', from: sel.from }
      return { text: doc, scope: 'all', from: 0 }
    }
    return { text: sqlText, scope: 'all', from: 0 }
  }

  /**
   * 文档里光标位置「当前生效」的 MySQL DELIMITER（选区执行时要用它兜底）。
   * 只扫光标之前的部分：`DELIMITER $$` 之后的语句都按 $$ 切。
   */
  const activeDelimiter = (text: string, pos: number): string => {
    const re = /^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*$/gim
    let d = ';'
    let m: RegExpExecArray | null
    const before = text.slice(0, pos)
    while ((m = re.exec(before))) d = m[1]
    return d
  }

  /**
   * 取出「一条」语句（「解释」用，EXPLAIN 不接受多语句脚本）：
   * 优先选区 → 光标所在语句 → 全文。
   * 选区跨多条时只取选区内**第一条**，否则整段丢给 EXPLAIN 必然 1064。
   */
  const pickStatement = (): string => {
    const v = viewRef.current
    if (v) {
      const doc = v.state.doc.toString()
      const sel = v.state.selection.main
      if (!sel.empty) {
        const slice = v.state.sliceDoc(sel.from, sel.to)
        const first = splitStatements(slice)[0]
        return (first ? first.text : slice).trim()
      }
      const hit = statementAt(doc, sel.head)
      return (hit ? hit.text : doc).trim()
    }
    const first = splitStatements(sqlText)[0]
    return (first ? first.text : sqlText).trim()
  }

  // 菜单栏「查询」命令（运行/停止/解释）路由到当前活动编辑器
  useEffect(() => {
    const handler = (ev: Event) => {
      const pane = rootRef.current?.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      const kind = (ev as CustomEvent).type
      if (kind === 'gewudb:query-run') void run()
      else if (kind === 'gewudb:query-run-all') void run('all')
      else if (kind === 'gewudb:query-stop') void cancel()
      else if (kind === 'gewudb:query-explain') void explain()
    }
    const names = ['gewudb:query-run', 'gewudb:query-run-all', 'gewudb:query-stop', 'gewudb:query-explain']
    names.forEach(n => window.addEventListener(n, handler))
    return () => names.forEach(n => window.removeEventListener(n, handler))
  })

  // 结果区固定为网格视图（不再提供表单/文本切换）
  useEffect(() => { window.dispatchEvent(new CustomEvent('gewudb:result-view', { detail: { view: 'grid' } })) }, [])

  /**
   * 结果集是否可就地编辑
   * ① 单表 SELECT（无 JOIN / UNION / 子查询 / 聚合 / GROUP BY / DISTINCT / 表达式）
   * ② 必须知道库上下文（库下拉 + SQL 里能定位到表）
   * ③ 这张表得有主键，且主键列要在结果集里（否则定位不到行）
   * 任一条不满足就是只读，状态栏只显示「只读」
   */
  const resolveEditable = async (text: string, cols: string[] = []) => {
    const target = parseSingleTable(text)
    if (!target) { setEditCtx(null); setEditWhy(t('只读：仅单表 SELECT 的结果可编辑')); return }
    const db = target.db || database
    if (!db) { setEditCtx(null); setEditWhy(t('只读：请先在左上角选择数据库')); return }
    const key = tableKey(connId, db, target.table)
    let tm = useStore.getState().tableMeta[key]
    if (!tm) {
      try {
        tm = await window.api.meta.tableMeta(connId, db, target.table)
        useStore.getState().setTableMeta(key, tm)
      } catch { setEditCtx(null); setEditWhy(t('只读：无法读取表结构 {n}', { n: `${db}.${target.table}` })); return }
    }
    const pks: string[] = tm?.primaryKeys || []
    if (!pks.length) { setEditCtx(null); setEditWhy(t('只读：{n} 没有主键，无法定位行', { n: target.table })); return }
    const missing = pks.filter(k => !cols.includes(k))
    if (missing.length) {
      setEditCtx(null)
      setEditWhy(t('只读：结果集缺少主键列 {n}', { n: missing.join(', ') }))
      return
    }
    setEditWhy('')
    setEditCtx({ connId, database: db, table: target.table })
  }

  const runOnce = async (mode: 'auto' | 'all' = 'auto', override?: string, opts?: { seamless?: boolean }) => {
    // 批量提交修改逐条写库中：不允许再执行（会与写库抢连接/把结果集换掉），只提示
    if (applyingEditsRef.current) {
      const msg = t('数据正在修改中，请稍候再执行')
      useStore.getState().setStatusInfo({ tabId, message: msg, durationMs: undefined, rowCount: undefined })
      useStore.getState().toast(msg, 'info', { important: true })
      return
    }
    // 无缝重跑（提交新增后补生成值）：不先清空结果卸载网格，
    // 旧数据顶着、新数据就绪整份替换，整个数据框不闪一下
    const seamless = !!opts?.seamless
    // 执行时收起补全弹窗
    if (viewRef.current) closeCompletion(viewRef.current)
    const picked = mode === 'all'
      ? { text: override ?? (viewRef.current ? viewRef.current.state.doc.toString() : sqlText), scope: 'all' as const, from: 0 }
      : pickSql()
    const text = picked.text.trim()
    // 空内容 / 只有注释：在本地就拦下来，别把 1065「Query was empty」这种驱动错误甩给用户。
    // 注意用「提示」而不是红条： 执行纯注释脚本不报错，也不清掉上一次的结果
    if (!text || !text.replace(/--[^\n]*/g, '').replace(/#[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()) {
      // 三种来源分开说：选区内为空 / 整个面板为空 / 只剩注释。
      // 结果区只要还有上一次的结果，.re-title 就不渲染 → 这条提示会被结果挡住看不见，
      // 所以三种来源都补一条状态栏通知（ch.15 复测：无选中执行空 SQL 时界面毫无反应）
      const msg = !text
        ? t(picked.scope === 'selection' ? '选区内没有可执行的语句' : '请输入要执行的 SQL')
        : t('没有可执行的语句（只有注释）')
      setError(null); setMessage(msg)
      useStore.getState().setStatusInfo({ tabId, message: msg, durationMs: undefined, rowCount: undefined })
      useStore.getState().toast(msg, 'info')
      return
    }
    // 选区执行时补上「当前生效的 DELIMITER」：选中存储过程/触发器主体（不含 DELIMITER 行）
    // 时，主进程会按 ; 把它拆成好几条 → 报语法错。带上指令后与「跑整个面板」完全等价
    const docText = viewRef.current ? viewRef.current.state.doc.toString() : sqlText
    const delim = picked.scope === 'selection' ? activeDelimiter(docText, picked.from) : ';'
    const sqlToSend = picked.scope === 'selection' && delim !== ';' ? `DELIMITER ${delim}\n${text}` : text
    lastSqlRef.current = text
    if (!connId) {
      // 执行前校验属于查询错误：走结果区内联错误条，不能只靠 toast（查询页里会被状态栏覆盖）
      const msg = t('请先在左上角选择连接')
      setError(msg); setMessage(msg)
      useStore.getState().setStatusInfo({ tabId, sql: text.replace(/\s+/g, ' ').slice(0, 120), message: msg, durationMs: undefined, rowCount: undefined })
      return
    }
    // 没选默认库时，只有「确实引用了未限定表名」才拦下来给可操作提示。
    // 旧实现只用一条 from/join/update/into + 两段名的正则判断「SQL 已带库名」，于是
    //   DROP TABLE IF EXISTS db.schema.table   ← 三段式 + DDL 动词 + IF EXISTS 修饰
    // 被误判成未限定名，在 (no database) 状态下拦下来，直接阻断正常操作。
    // 现在拆成两条独立判断：带全限定名（两段或三段）→ 放行；本身不依赖库上下文 → 放行。
    // 判断前先剔除注释和单引号字符串，避免字符串里的 "a.b" 造成误判。
    const ctxCode = text
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/'(?:''|[^'])*'/g, "''")
    const ident = '(?:`[^`]*`|"[^"]*"|\\[[^\\]]+\\]|[A-Za-z_$][\\w$-]*)'
    // 动词后跟限定名；允许 IF EXISTS / ONLY 等修饰词插在动词和表名之间
    const qualified = new RegExp(
      `\\b(?:from|join|update|into|table|truncate|alter)\\b[\\s\\S]{0,60}?${ident}\\s*\\.\\s*${ident}`, 'i'
    ).test(ctxCode)
    // 不依赖库上下文的语句：USE、SHOW DATABASES、纯表达式 SELECT（VERSION/@@VERSION/DB_NAME 等）、库级 DDL
    const noDbNeeded = /\buse\s+/i.test(ctxCode)
      || /\bshow\s+(?:databases|schemas|variables|global|session|processlist|engines|collation|charset|grants)\b/i.test(ctxCode)
      || /\b(?:create|drop|alter)\s+database\b/i.test(ctxCode)
      || (/^\s*select\b/i.test(ctxCode) && !/\bfrom\b/i.test(ctxCode))
    if (conn && ['mysql', 'mariadb', 'mssql', 'postgres'].includes(conn.type) && !database && !qualified && !noDbNeeded) {
      const msg = t('请先在左上角选择数据库，或写成 库名.表名 再执行')
      setError(msg); setMessage(msg); setFailedSql(text)
      useStore.getState().setStatusInfo({ tabId, sql: text.replace(/\s+/g, ' ').slice(0, 120), message: msg, durationMs: undefined, rowCount: undefined })
      return
    }
    // 危险语句二次确认（组D 13b）：DROP/TRUNCATE/无 WHERE 的 DELETE·UPDATE
    // （及 Redis FLUSH*/Mongo drop）执行前必须确认；确认框默认焦点与回车
    // 都落在「取消」（ConfirmDialog 对 warning 的既有行为），误触回车不会删。
    // 框里写清目标连接/库，顺带防「继承了上一标签连接却没察觉」误执行到错库。
    const dangers = findDangerousStatements(text)
    if (dangers.length) {
      const reasonOf = (k: DangerKind) => t(
        k === 'drop' ? 'DROP 会删除对象且不可撤销'
          : k === 'truncate' ? 'TRUNCATE 会清空整张表且不可撤销'
            : k === 'delete-no-where' ? 'DELETE 没有 WHERE，会删除整张表的数据'
              : k === 'update-no-where' ? 'UPDATE 没有 WHERE，会修改整张表的数据'
                : k === 'flush' ? 'FLUSH 会清空 Redis 数据且不可撤销'
                  : 'drop 会删除集合/数据库且不可撤销')
      const target = `${conn?.name || connId}${database ? ' / ' + database : ''}`
      const ok = await confirmOk({
        tone: 'warning',
        title: t('危险语句确认'),
        message: t('即将在 {target} 执行 {n} 条危险语句，确定继续吗？', { target, n: dangers.length }),
        detail: dangers.map(d => `${reasonOf(d.kind)}：${d.statement}`).join('\n'),
        buttons: [
          { id: 'ok', label: t('仍要执行'), variant: 'danger-solid' },
          { id: 'cancel', label: t('取消') }
        ]
      })
      if (!ok) {
        setMessage(t('已取消执行危险语句'))
        useStore.getState().setStatusInfo({ tabId, sql: text.replace(/\s+/g, ' ').slice(0, 120), message: t('已取消执行危险语句'), durationMs: undefined, rowCount: undefined })
        return
      }
    }
    // 重跑会换掉结果集并冲掉暂存修改：与翻页/切结果集一致，有暂存时先弹确认提示（默认取消）
    // 注意：确认框走 ConfirmDialog 的全局宿主注册表（见 ConfirmDialog.tsx），别改回模块变量
    if (!seamless && !(await confirmDiscardPending(t('重新执行')))) return
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    // 第一次从「无结果」变成「有结果」：把结果区拉大一点；
    // 用户自己拖过分隔条时（本地有记录）不覆盖
    if (!hasPanelRef.current && !localStorage.getItem('gewudb.queryEditorPct')) setEditorPct(40)
    runIdRef.current = runId
    seamlessRunRef.current = seamless
    startedAtRef.current = Date.now()
    setRunning(true); setStopping(false); setError(null); setCancelled(false)
    if (!seamless) { setResult(null); setResultSets([]); setBatches([]); setActiveRs(0); setLastMs(null) }
    setFailedSql('')
    // 清掉上一次的实时清单：这次的「信息」表从空开始，一条条长出来
    setLiveBatches([]); setLiveStmt(null)
    // 无缝重跑保留可编辑上下文与页码：网格不卸载、不变只读、不跳页
    if (!seamless) { setEditCtx(null); setEditWhy(''); setPendingSql('') }
    setLiveRows(0); setElapsed(0); setMessage('')
    if (!seamless) { setPage(1); setPendingCount(0); setEditDirty(false) }
    setQueuePos(0)
    pageGenRef.current++; resultGenRef.current++; explainShownRef.current = false; navBusyRef.current = 0
    setFetchingMore(false); fetchingRef.current = false; setFetchingPage(null); setFetchError(''); setCountError(''); setPageNotice(''); lastNavRef.current = null
    try {
      // 上一轮的自动 COUNT / 取页还在同一会话上：先取消并排空再跑新 SQL，
      // 不与旧 COUNT 并发（上一条查询还在跑时走主进程排队，不取消它）
      if (!running) await supersedeSessionWork(connId)
      if (runIdRef.current !== runId) return
      // 等队列排空期间点了「停止」：不要再把新 SQL 发出去
      if (stoppingRef.current) { setMessage(t('已停止')); setCancelled(true); return }
      // 主进程按列式传输结果（shared/resultWire.ts），这里还原成带惰性 rows 的 QueryResult
      const r = adoptResult<QueryResult>(await window.api.query.run(connId, sqlToSend, database || undefined, runId, tabId, undefined, pageSize))
      // 期间切了连接 / 又执行了一次：这次的结果已经过时，直接丢掉
      if (runIdRef.current !== runId) return
      // 主进程的 info 是中英双语编码串，显示前必须解码
      const info = r.stopped
        ? t('已停止')
        : r.partial
          ? t('已停止，显示已取回的 {n} 行', { n: r.rowCount })
          : (r.info ? m(r.info) : (r.affectedRows != null ? t('受影响 {n} 行', { n: r.affectedRows }) : t('{n} 行', { n: r.rowCount })))
      setMessage(info)
      // 用户停止：结果区保留持久「已取消」标记（不随 toast 消失），已取回的行仍可查看
      if (r.stopped) setCancelled(true)
      // 多语句某条失败：前序结果仍保留，错误以红条展示；「停止」不算错误
      if (r.error && !r.stopped) {
        setError(m(r.error))
        const bad = r.batches?.find(b => b.status === 'error' || (b.error && !b.ok))
        setFailedSql(bad?.sql || text)
      }
      // 收集本次所有结果集：多条 SELECT → 结果 1 / 结果 2 …；DDL/DML 没有结果集
      const sets: ResultSet[] = (r.resultSets?.length
        ? r.resultSets
        : (r.columns.length ? [{ sql: text, result: r }] : []))
        .map(x => ({ ...x, connId, database: database || undefined, page: 1, pageSize }))
      // 第一页按离散模型采纳：旧主进程忽略 pageSize 时（未重启 dev）
      // 多回的行只显示一页并明示，少回且称还有更多则明示重启，不静默错页
      if (sets[0] && (sets[0].result.pageable || sets[0].result.fetchSize != null)) {
        const outcome = adoptDiscretePage(null, sets[0].result, 0, pageSize)
        sets[0] = { ...sets[0], result: outcome.result }
        if (!outcome.ok && outcome.reason !== 'partial') {
          setFetchError(t('主进程返回的每页行数与设置不一致（可能未重启 dev），请重启 dev 后重新执行'))
          lastNavRef.current = null
        } else if (outcome.staleMain) {
          setPageNotice(t('主进程仍按旧的每页行数取数（未重启 dev），已按当前每页行数显示；请重启 dev 后重新执行'))
        }
      }
      setResultSets(sets)
      setBatches(r.batches || [])
      // 只有语句清单、没有结果集时默认停在「信息」页签；
      // 被「停止」的脚本停在信息页签，让用户先看到哪几条没跑
      setActiveRs(r.stopped || !sets.length ? -1 : 0)
      activeRsRef.current = r.stopped || !sets.length ? -1 : 0
      // 首屏已显示；真实总数由自动 COUNT 异步回填（见下方 effect），不挡首屏
      const nextResult = sets[0]?.result || null
      setResult(nextResult)
      // keep-alive：只缓存单页完整的小结果集；可分页且不止一页的结果
      // 缓存里没有取页上下文，切回会翻不了页，不缓存
      updateTab(tabId, { cachedResult: nextResult && !nextResult.hasMore && !nextResult.truncated
        && nextResult.rows.length <= 2000
        && (nextResult.totalRowsExact == null || nextResult.totalRowsExact <= nextResult.rows.length)
        ? nextResult : undefined })
      setPage(1)
      useStore.getState().setStatusInfo({ tabId,
        sql: text.replace(/\s+/g, ' ').slice(0, 120),
        durationMs: r.durationMs,
        rowCount: r.rowCount,
        message: r.stopped ? t('已停止') : r.partial ? t('已停止，显示已取回的 {n} 行', { n: r.rowCount }) : info
      })
      if (sets[0]) void resolveEditable(sets[0].sql, sets[0].result.columns)
      else { setEditCtx(null); setEditWhy('') }
    } catch (e: any) {
      if (runIdRef.current !== runId) return
      const msg = m(errText(e))
      // 非流式数据库（SQL Server / PG / Mongo）停止时会断开连接，
      // 这里不要把「连接被关闭」当成 SQL 报错弹给用户
      if (stoppingRef.current && /connection|closed|lost|socket|aborted|取消/i.test(msg)) {
        setMessage(t('已停止'))
        setCancelled(true)
        useStore.getState().setStatusInfo({ tabId, sql: text.replace(/\s+/g, ' ').slice(0, 120), message: t('已停止'), durationMs: undefined, rowCount: undefined })
        return
      }
      setError(msg)
      setMessage(msg)
      setFailedSql(text)
      // 整条查询直接失败（建连失败、第一条就报错…）：清掉上一次的结果，
      // 否则下面还挂着上一轮的数据，看着像是这次跑出来的。
      // 无缝重跑失败则保留旧结果（提交已成功，只是补生成值的重跑没成），
      // 错误条明示，网格不卸载闪一下
      if (!seamless) { setResult(null); setResultSets([]); setBatches([]); setActiveRs(-1) }
      useStore.getState().setStatusInfo({ tabId, sql: text.replace(/\s+/g, ' ').slice(0, 120), message: msg.split('\n')[0].slice(0, 160), durationMs: undefined, rowCount: undefined })
    } finally {
      // 已被切换连接 / 新执行取代时不要动状态，否则会把新一次的「执行中」关掉
      if (runIdRef.current === runId) { setRunning(false); setStopping(false); stoppingRef.current = false; seamlessRunRef.current = false; setQueuePos(0); setLastMs(Date.now() - startedAtRef.current) }
    }
  }
  /**
   * W-04：查询执行入口加同步重入守卫。
   * 快捷键在 CodeMirror keymap 里无条件调用 runRef.current，而按钮有 disabled={running}；
   * 双击 Ctrl+Enter 时两次调用都在 setRunning(true) 渲染前进入，导致 INSERT 被执行两次。
   */
  const run = async (mode: 'auto' | 'all' = 'auto', override?: string, opts?: { seamless?: boolean }) => {
    if (runBusyRef.current) return
    runBusyRef.current = true
    try { await runOnce(mode, override, opts) } finally { runBusyRef.current = false }
  }
  runRef.current = run

  /**
   * 在编辑器里选中对应的那条语句（信息表双击行触发）。
   * batches 里的 sql 就是主进程切分出来的原文，直接在文档里找位置即可；
   * 找不到（用户改过脚本）就退化成按首行片段定位，避免双击没反应。
   */
  const locateStatement = (sql: string) => {
    const v = viewRef.current
    if (!v) return
    const doc = v.state.doc.toString()
    const needle = sql.trim()
    if (!needle) return
    let from = doc.indexOf(needle)
    if (from < 0) {
      const head = needle.split(/\r?\n/)[0].trim().slice(0, 60)
      from = head ? doc.indexOf(head) : -1
    }
    if (from < 0) return
    v.dispatch({ selection: { anchor: from, head: from + needle.length }, scrollIntoView: true })
    v.focus()
  }

  /* —— 实时运行时间：在结果区右下角一直跳「运行时间: 12.4s」 —— */
  useEffect(() => {
    if (!running) return
    const id = window.setInterval(() => setElapsed(Date.now() - startedAtRef.current), 100)
    return () => window.clearInterval(id)
  }, [running])

  /* —— 执行进度：主进程边取行边推送，表格下面实时显示行数与耗时 —— */
  useEffect(() => window.api.query.onProgress(p => {
    if (p.connId !== connId) return
    // 只接受本标签本次执行（runId）的进度；空闲标签不接受任何进度
    if (!runIdRef.current || (p.runId && p.runId !== runIdRef.current)) return
    setLiveRows(p.rows)
    setElapsed(p.elapsedMs)
    // 已经拿到进度说明排队结束、真正开跑了
    setQueuePos(0)
  }), [connId])

  /* —— 排队通知：同一个查询标签已有查询在跑时，主进程告诉本次排在第几位 —— */
  useEffect(() => window.api.query.onQueued(p => {
    if (p.connId !== connId) return
    if (!runIdRef.current || (p.runId && p.runId !== runIdRef.current)) return
    setQueuePos(p.position)
  }), [connId])

  /**
   * 逐条语句的执行过程（ 「信息」页就是边跑边追加的）。
   * 脚本一跑几十条时，只等最后一次汇总返回会让人以为卡死 ——
   * 这里跟着主进程的推送把「信息」表一行行长出来，正在跑的那条单独占一行。
   */
  useEffect(() => window.api.query.onStmt(p => {
    if (p.connId !== connId) return
    // 只认本标签本次执行；切换标签 / 重跑后旧推送直接丢掉
    if (!runIdRef.current || (p.runId && p.runId !== runIdRef.current)) return
    // 无缝重跑不切「信息」表：旧结果网格保持挂载，新数据就绪整份替换
    if (seamlessRunRef.current) return
    if (p.begin) { setLiveStmt({ index: p.index, total: p.total, sql: p.sql || '' }); return }
    if (!p.batch) return
    setLiveStmt(null)
    const batch = p.batch
    setLiveBatches(prev => {
      // 按序号落位：同一条被改过状态（例如「停止」把 ok 改成 cancelled）会重推，覆盖即可
      const next = prev.slice()
      next[p.index] = batch
      return next.filter(Boolean) as NonNullable<QueryResult['batches']>
    })
  }), [connId])

  /** 刷新按钮：原样重跑产生当前结果的 SQL */
  const refreshResult = () => {
    const last = lastSqlRef.current.trim()
    if (!last) { void run(); return }
    void runRef.current('all', last)
  }

  /** 提交新增后的无缝刷新：保留旧结果网格重跑，新数据就绪整份替换，不闪 */
  const refreshResultSeamless = () => {
    const last = lastSqlRef.current.trim()
    if (!last) return
    void runRef.current('all', last, { seamless: true })
  }

  /**
   * 停止：只发取消请求，等主进程把「已取回的行」交回来再收尾。
   * 等数据交回再收尾，才能看到半截结果。
   */
  const cancel = () => {
    if (!running || stopping) return
    stoppingRef.current = true
    setStopping(true)
    void window.api.query.cancel(connId, runIdRef.current || undefined, tabId)
    // 兜底：极端情况下后端不返回，3 秒后恢复按钮（不强行清空已有结果）
    window.setTimeout(() => setStopping(false), 3000)
  }

  /**
   * 中央浮层「停止执行」：执行中走 cancel()；取页中取消会话在途语句，
   * 取页以 partial 收尾并在条带明示未跳转可重试，当前页数据不受影响。
   * 末页等自动 COUNT 阶段（还没真正取页）则作废本次导航并取消计数连接，
   * 手动收掉忙碌态（导航 finally 因令牌失效不会再清）。
   */
  const cancelBusy = async () => {
    if (running) { cancel(); return }
    if (!fetchingMore || stoppingFetch) return
    setStoppingFetch(true)
    const set = resultSetsRef.current[activeRsRef.current]
    // 等取消落地再收尾：fire-and-forget 的取消晚到会误杀紧接着的新取页
    try { await window.api.query.cancel(set?.connId || connId, undefined, tabId) } catch { /* 取页 partial 收尾兜底 */ }
    if (!fetchingRef.current) {
      navBusyRef.current = 0
      setFetchingMore(false); setFetchingPage(null); setStoppingFetch(false)
    }
  }
  // 取页收尾后复位停止中标记，下一次取页浮层按钮恢复可点
  useEffect(() => { if (!fetchingMore) setStoppingFetch(false) }, [fetchingMore])

  /** 执行计划：按方言生成 EXPLAIN（只读，不修改数据） */
  const explain = async () => {
    const text = pickStatement().trim()
    if (!text || !text.replace(/--[^\n]*/g, '').replace(/#[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()) {
      const msg = t(text ? '没有可执行的语句（只有注释）' : '请输入要执行的 SQL')
      setError(msg); setMessage(msg)
      useStore.getState().setStatusInfo({ tabId, message: msg, durationMs: undefined, rowCount: undefined })
      return
    }
    setRunning(true); setError(null); setResult(null); setEditCtx(null); setEditWhy(''); setPendingSql('')
    resultGenRef.current++; explainShownRef.current = true
    setFetchError(''); setCountError(''); setPageNotice('')
    try {
      if (!running) await supersedeSessionWork(connId)
      const r = adoptResult<QueryResult>(await window.api.query.explain(connId, text, database || undefined, tabId))
      // 状态栏的 sql 是由下面的 effect 按 lastSqlRef 回写的；这里不改的话
      // 解释完状态栏还挂着上一次「执行」的语句（看着像解释了别的东西）
      lastSqlRef.current = 'EXPLAIN ' + text
      setResult(r); setPage(1)
      useStore.getState().setStatusInfo({ tabId, sql: 'EXPLAIN ' + text.replace(/\s+/g, ' ').slice(0, 100), durationMs: r.durationMs, rowCount: r.rowCount })
    } catch (e: any) {
      const msg = m(errText(e))
      setError(msg)
      useStore.getState().setStatusInfo({ tabId, message: msg.split('\n')[0].slice(0, 160), durationMs: undefined, rowCount: undefined })
    }
    finally { setRunning(false) }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    // 「执行选区/全部」键（默认 Ctrl+Enter，可改绑）在编辑器外（结果区等）也生效
    const combo = resolveShortcuts(useStore.getState().settings.shortcuts).runCurrent
    if (combo && matchCombo(e.nativeEvent, combo)) {
      // 编辑器内部由 CodeMirror keymap 处理（否则会同时插入换行 + 执行两次）；
      // 输入控件内不抢键。stopPropagation 防止冒泡到全局分发再执行一遍。
      if ((e.target as HTMLElement)?.closest?.('.cm-editor, input, textarea, select')) return
      e.preventDefault()
      e.stopPropagation()
      void run()
    }
  }

  /** 拖动分隔条：调整查询窗口 / 结果窗口高度（双击复位） */
  const startSplit = (e: React.MouseEvent) => {
    e.preventDefault()
    const body = rootRef.current
    if (!body) return
    const rect = body.getBoundingClientRect()
    const move = (ev: MouseEvent) => {
      const pct = Math.min(85, Math.max(18, ((ev.clientY - rect.top) / rect.height) * 100))
      setEditorPct(pct)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setEditorPct(p => { localStorage.setItem('gewudb.queryEditorPct', String(Math.round(p))); return p })
    }
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  /** 切换结果页签：换成对应结果集 */
  const selectResultSet = async (i: number) => {
    const set = resultSets[i]
    // 取页中不切（完成回调会把旧集的页写到当前显示）；自动 COUNT 中可切，
    // 计数在会话队列里继续，完成时回填它自己的结果集，不串页
    if (!set || i === activeRs || fetchingRef.current) return
    if (!(await confirmDiscardPending(t('切换结果集')))) return
    navBusyRef.current = 0
    explainShownRef.current = false
    setActiveRs(i)
    activeRsRef.current = i
    setResult(set.result)
    setFetchError(''); setCountError(set.countError || ''); setPageNotice(''); lastNavRef.current = null
    setPage(set.page || 1)
    if (set.pageSize) setPageSize(normalizeResultPageSize(set.pageSize))
    // 状态栏跟随当前结果集，显示这条语句而不是整段脚本
    lastSqlRef.current = set.sql
    useStore.getState().setStatusInfo({ tabId,
      sql: set.sql.replace(/\s+/g, ' ').slice(0, 200),
      durationMs: set.result.durationMs,
      rowCount: set.result.rowCount,
      message: ''
    })
    void resolveEditable(set.sql, set.result.columns)
  }

  const code = error ? errCode(error) : null
  const hint = error ? reservedWordHint(sqlText, error) : null
  /** 数据库原始错误的「人话解释」：错误正文下方给一句解释 + 排查建议 */
  const help = error ? explainSqlError(error, conn?.type) : null

  /* —— 结果离散分页（DBX 式）：当前页独立状态 ——
   * 翻页按 offset=(page-1)*pageSize、limit=pageSize 向主进程取该页，
   * 返回行替换显示；不累计 append、不本地切片。总页数只在真实总数
   * 已知时显示，未知显示「还有更多」；末页先 COUNT 再跳；
   * 取页失败保留当前页数据与页码，可重试，不假跳。 */
  const pageRowCount = result ? result.rows.length : 0
  const pageable = isPageableResult(result)
  const paging = discretePagingView({
    page,
    pageSize,
    pageRowCount,
    hasMore: result?.hasMore,
    totalRowsExact: result?.totalRowsExact,
    pageable,
    truncated: !!result?.truncated
  })
  const { pageCount, curPage, pageStart } = paging
  const pageScale = paging.pageSize
  // 当前页行原样给网格（引用稳定，暂存编辑不被父组件重渲染冲掉）
  const pagedRows = result ? result.rows : []
  /** 当前结果集自动 COUNT 中：状态栏显示「共 … 条」且导航禁用（加载中禁用） */
  const activeSet = activeRs >= 0 ? resultSets[activeRs] : undefined
  const counting = !explainShownRef.current && activeSet?.countPhase === 'counting'
  const countFailed = !explainShownRef.current && activeSet?.countPhase === 'failed'
  /** 结果网格有暂存修改时，翻页/改页大小/切结果集会冲掉暂存，先确认 */
  const confirmDiscardPending = async (action: string) => {
    const n = pendingCount
    if (!n) return true
    return await confirmOk({
      tone: 'warning',
      message: t('有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？', { n, action })
    })
  }
  const staleMainMsg = () => t('主进程仍按旧的每页行数取数（未重启 dev），请重启 dev 后重新执行再翻页')
  /** 翻页动作进行中令牌（含暂存确认弹窗）：防重复触发；旧动作收尾不误清新动作 */
  const navBusyRef = useRef(0)
  const navTokenRef = useRef(0)

  /**
   * 取目标页并替换显示。调用方已持有 navBusy 守卫并确认过暂存丢弃。
   * 成功才换页码/页大小/数据；失败/空页/批次不一致留在当前页明示。
   */
  async function doFetchPage(target: number, size: number, knownTotal?: number): Promise<boolean> {
    const set = resultSets[activeRs]
    if (!result || !set?.sql) {
      setFetchError(t('当前结果没有可翻页的语句上下文，请重新执行后再翻页'))
      return false
    }
    const offset = pageOffsetOf(target, size)
    fetchingRef.current = true
    setFetchingMore(true)
    setFetchingPage(target)
    const gen = pageGenRef.current
    try {
      // 取页走会话队列；自动 COUNT 在独立连接并行，翻页不再排队等它
      const pageRes = adoptResult<QueryResult>(await enqueueSession(async () => {
        if (pageGenRef.current === gen) setFetchingPage(target)
        return await window.api.query.page(
          set.connId || connId, set.sql, set.database, offset, tabId, size)
      }))
      if (pageGenRef.current !== gen) return false
      // 末页流程刚 COUNT 出的总数不在本闭包的 result 里（state 尚未回流），
      // 显式带入采纳，否则取页完成会把真实总数冲回未知
      const prev = knownTotal != null ? { ...result, totalRowsExact: knownTotal } : result
      const outcome = adoptDiscretePage(prev, pageRes, offset, size)
      if (!outcome.ok) {
        setFetchError(outcome.reason === 'empty'
          ? t('第 {p} 页没有数据，未跳转（当前仍在第 {c} 页）；可点「末页」先计算总数再跳', { p: target, c: curPage })
          : outcome.reason === 'partial'
            ? t('取第 {p} 页被取消或未完成，未跳转（当前仍在第 {c} 页），可重试', { p: target, c: curPage })
            : staleMainMsg())
        return false
      }
      setResult(outcome.result)
      setResultSets(list => list.map((x, i) => (i === activeRs
        ? { ...x, result: outcome.result, page: target, pageSize: size } : x)))
      setPage(target)
      if (size !== pageSize) setPageSize(size)
      setFetchError('')
      setPageNotice(outcome.staleMain ? staleMainMsg() : '')
      if (outcome.result.info) setMessage(m(outcome.result.info))
      return true
    } catch (e: any) {
      if (pageGenRef.current !== gen) return false
      const raw = errText(e)
      const msg = /No handler registered|query:page|query:count/i.test(raw)
        ? staleMainMsg()
        : m(raw)
      setFetchError(t('取第 {p} 页失败：{msg}（当前页数据不受影响）', { p: target, msg }))
      return false
    } finally {
      if (pageGenRef.current === gen) {
        fetchingRef.current = false
        setFetchingMore(false)
        setFetchingPage(null)
      }
    }
  }

  /**
   * 真实总数 COUNT（自动触发 / 末页 / 失败重试共用，计数队列串行）。
   * 成功回填该结果集的 totalRowsExact（总页数随之算出）；失败明示并
   * 标 failed 可重试，绝不拿已加载行数冒充总数。计数不占 fetchingRef：
   * 首屏可读、可切结果集、可导出，只有当前集的分页导航在计数中禁用。
   */
  async function doCount(setIndex: number = activeRs): Promise<number | null> {
    const set = resultSets[setIndex]
    if (!set?.sql) {
      setCountError(t('当前结果没有可计算总数的语句上下文，请重新执行'))
      return null
    }
    if (set.countPhase === 'counting') return null
    const gen = resultGenRef.current
    const sql = set.sql
    // 同步标记 counting：自动 COUNT effect 重跑时不会重复触发
    setResultSets(list => list.map((x, i) => (i === setIndex
      ? { ...x, countPhase: 'counting' as const, countError: undefined } : x)))
    if (activeRsRef.current === setIndex) setCountError('')
    const fail = (msg: string): null => {
      if (resultGenRef.current !== gen) return null
      setResultSets(list => list.map((x, i) => (i === setIndex && x.sql === sql
        ? { ...x, countPhase: 'failed' as const, countError: msg } : x)))
      if (activeRsRef.current === setIndex) setCountError(msg)
      return null
    }
    try {
      const r = await enqueueCount(async () => {
        // 排队期间已重跑/切连接：旧 COUNT 直接跳过，不占连接
        if (resultGenRef.current !== gen) return null
        countingActiveRef.current = true
        try {
          return await window.api.query.count(set.connId || connId, sql, set.database, tabId)
        } finally { countingActiveRef.current = false }
      })
      if (r == null || resultGenRef.current !== gen) return null
      if (r.total == null) {
        return fail(t('计算总数失败：{msg}（总页数仍未知）', { msg: r.error ? m(r.error) : t('未知原因') }))
      }
      // 探针已证明总数至少到本页末尾之后；COUNT 期间数据被删也不能
      // 把总数报到本页末尾之下，否则总页数与 hasMore 自相矛盾
      const atLeast = setIndex === activeRs
        ? paging.atLeastRows
        : (Math.max(1, set.page || 1) - 1) * normalizeResultPageSize(set.pageSize || pageSize)
          + set.result.rows.length + (set.result.hasMore ? 1 : 0)
      const total = Math.max(r.total, atLeast)
      setResultSets(list => list.map((x, i) => (i === setIndex && x.sql === sql
        ? { ...x, result: { ...x.result, totalRowsExact: total }, countPhase: 'done' as const, countError: undefined }
        : x)))
      if (activeRsRef.current === setIndex && !explainShownRef.current) {
        setResult(prev => (prev ? { ...prev, totalRowsExact: total } : prev))
        setCountError('')
        setMessage(t('共 {n} 条', { n: total.toLocaleString() }))
      }
      return total
    } catch (e: any) {
      if (resultGenRef.current !== gen) return null
      const raw = errText(e)
      return fail(/No handler registered|query:count/i.test(raw)
        ? staleMainMsg()
        : t('计算总数失败：{msg}（总页数仍未知）', { msg: m(raw) }))
    }
  }

  /**
   * 自动 COUNT：执行新 SQL 首屏显示后、或切到尚未计数的结果集时，
   * 若可分页且真实总数未知，异步 COUNT 回填总行数/总页数。
   * 只数当前显示的结果集（多结果集切到哪个数哪个，不一次打爆会话）；
   * failed 不自动重试（条带明示「重新计算总数」），done 不重复数。
   */
  useEffect(() => {
    if (running || explainShownRef.current || activeRs < 0) return
    const set = resultSets[activeRs]
    if (!set || set.countPhase) return
    const need = needsAutoCount({
      page: set.page || 1,
      pageSize: set.pageSize || pageSize,
      pageRowCount: set.result.rows.length,
      hasMore: set.result.hasMore,
      totalRowsExact: set.result.totalRowsExact,
      pageable: isPageableResult(set.result),
      truncated: !!set.result.truncated,
      stopped: set.result.stopped,
      partial: set.result.partial,
      error: set.result.error
    })
    if (need) void doCount(activeRs)
    // doCount/pageSize 不放进依赖：resultSets/activeRs/running 变化才重新判定，
    // countPhase 同步标记保证同一结果集只触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resultSets, activeRs, running])

  /**
   * 取页中再点导航：取代在途取页（深分页尾页可能很慢，按钮不能点了没反应）。
   * bump 世代丢弃旧取页结果 + 取消会话上在途语句，新取页随后在串行队列执行。
   * 自动 COUNT 在途时不取消：它在独立连接并行，取页直接走会话队列。
   */
  const supersedeFetch = async () => {
    if (!fetchingRef.current) return
    pageGenRef.current++
    fetchingRef.current = false
    const set = resultSetsRef.current[activeRsRef.current]
    // 必须等取消真正落到主进程/服务端再发新取页：旧写法 fire-and-forget，
    // 取消 IPC 晚到时会把刚发出的首页/尾页取页当成在途语句误杀
    // （cancelHook settle 新流 / KILL QUERY 命中新查询），点击看似无效果。
    // 等队列排空同理：旧取页 promise 被 cancelHook 提前 settle 时，
    // 服务端连接可能还在跑旧语句，新取页排在它后面串行执行。
    try { await window.api.query.cancel(set?.connId || connId, undefined, tabId) } catch { /* 取消失败靠队列排空兜底 */ }
    await Promise.race([
      sessionQueueRef.current,
      new Promise<void>(resolve => window.setTimeout(resolve, 5000))
    ])
  }

  const gotoPage = async (p: number, skipConfirm = false) => {
    if (!result) return
    if (!pageable) { setPage(1); return }
    const target = clampDiscretePage(p, paging)
    if (target === curPage && !fetchingRef.current) return
    const navToken = ++navTokenRef.current
    navBusyRef.current = navToken
    try {
      if (!skipConfirm && !(await confirmDiscardPending(t('翻页')))) return
      if (navBusyRef.current !== navToken) return
      setFetchingMore(true); setFetchingPage(target)
      await supersedeFetch()
      if (navBusyRef.current !== navToken) return
      lastNavRef.current = { kind: 'goto', page: target }
      if (await doFetchPage(target, pageScale)) lastNavRef.current = null
    } finally {
      if (navBusyRef.current === navToken) {
        navBusyRef.current = 0
        if (!fetchingRef.current) { setFetchingMore(false); setFetchingPage(null) }
      }
    }
  }

  /** 末页：总数已知直接跳（不重复 COUNT）；未知才 COUNT，COUNT 在途则等它完成 */
  const gotoLast = async (skipConfirm = false) => {
    if (!result || !pageable) return
    const navToken = ++navTokenRef.current
    navBusyRef.current = navToken
    try {
      if (!skipConfirm && !(await confirmDiscardPending(t('翻页')))) return
      if (navBusyRef.current !== navToken) return
      setFetchingMore(true); setFetchingPage(null)
      await supersedeFetch()
      if (navBusyRef.current !== navToken) return
      lastNavRef.current = { kind: 'last' }
      let total = paging.totalRowsExact
      if (total == null && counting) {
        // 自动 COUNT 已在途：等它回填（条带明示），不重复打 COUNT、不静默无反应
        setFetchingMore(true); setFetchingPage(null)
        try {
          for (let i = 0; i < 600 && navBusyRef.current === navToken; i++) {
            const set = resultSetsRef.current[activeRsRef.current]
            if (set?.countPhase !== 'counting') { total = set?.result.totalRowsExact; break }
            await new Promise<void>(r => window.setTimeout(r, 200))
          }
        } finally { if (!fetchingRef.current) setFetchingMore(false) }
        if (navBusyRef.current !== navToken) return
      }
      if (total == null) total = (await doCount()) ?? undefined
      if (total == null) return
      const last = lastPageOf(total, pageScale)
      if (last === curPage && !fetchingRef.current) { lastNavRef.current = null; return }
      if (await doFetchPage(last, pageScale, total)) lastNavRef.current = null
    } finally {
      if (navBusyRef.current === navToken) {
        navBusyRef.current = 0
        // COUNT 失败/已在末页等早退路径也要收掉取页条带，不假死
        if (!fetchingRef.current) { setFetchingMore(false); setFetchingPage(null) }
      }
    }
  }

  /** 重新计算总数（自动 COUNT 失败后重试）：只 COUNT 回填，不换页 */
  const countTotal = async () => {
    if (!result || !pageable || fetchingRef.current || navBusyRef.current || counting) return
    const navToken = ++navTokenRef.current
    navBusyRef.current = navToken
    try {
      lastNavRef.current = { kind: 'count' }
      if (await doCount() != null) lastNavRef.current = null
    } finally { if (navBusyRef.current === navToken) navBusyRef.current = 0 }
  }

  /**
   * 改本窗口每页行数：回第一页按新 limit 重新取；取失败保留旧页大小与当前页。
   * 只改当前查询窗口，绝不写回 settings.pageSize（那是新窗口的默认值）。
   * fromDefault=true 仅用于启动载入时采纳一次设置默认值，不算手动调整。
   */
  const changePageSize = async (raw: number, skipConfirm = false, fromDefault = false) => {
    const n = normalizeResultPageSize(raw)
    if (n === pageSize || fetchingRef.current || navBusyRef.current) return
    if (!fromDefault) pageSizeManualRef.current = true
    if (!result || !pageable) {
      setPageSize(n)
      setPage(pageAfterPageSizeChange())
      setResultSets(list => list.map((x, i) => (i === activeRs ? { ...x, page: 1, pageSize: n } : x)))
      return
    }
    const navToken = ++navTokenRef.current
    navBusyRef.current = navToken
    try {
      if (!skipConfirm && !(await confirmDiscardPending(t('切换每页行数')))) return
      lastNavRef.current = { kind: 'size', size: n }
      if (await doFetchPage(pageAfterPageSizeChange(), n)) lastNavRef.current = null
    } finally { if (navBusyRef.current === navToken) navBusyRef.current = 0 }
  }

  /** 失败重试：原样重做上一次翻页/末页/改页大小/计算总数 */
  const retryNav = () => {
    const last = lastNavRef.current
    if (!last) return
    if (last.kind === 'goto') void gotoPage(last.page || curPage, true)
    else if (last.kind === 'size') void changePageSize(last.size || pageSize, true)
    else if (last.kind === 'last') void gotoLast(true)
    else void countTotal()
  }

  /** 导出：离散分页下当前只有一页，未全量必须先明示确认再导 */
  const handleExport = async (fmt: ExportFmt) => {
    // UX-20：导出忙碌态防重复，大结果集写盘期间按钮禁用+提示，不像卡死
    if (!result || exporting) return
    setExporting(true)
    try { await handleExportInner(fmt) } finally { setExporting(false) }
  }
  const handleExportInner = async (fmt: ExportFmt) => {
    if (!result) return
    const full = !result.truncated && !result.hasMore && curPage === 1
      && (paging.totalRowsExact == null || pageRowCount >= paging.totalRowsExact)
    if (!full) {
      const ok = await confirmOk({
        tone: 'warning',
        title: t('导出当前页'),
        message: paging.totalRowsExact != null
          ? t('当前只导出第 {p} 页的 {n} 行（共 {m} 条），不是全量，继续吗？', { p: curPage, n: pageRowCount.toLocaleString(), m: paging.totalRowsExact.toLocaleString() })
          : t('当前只导出第 {p} 页的 {n} 行（总行数未知，至少 {m} 条），不是全量，继续吗？', { p: curPage, n: pageRowCount.toLocaleString(), m: paging.atLeastRows.toLocaleString() })
      })
      if (!ok) return
    }
    await exportResult(result, fmt, editCtx?.table || parseSingleTable(lastSqlRef.current)?.table || 'result', conn?.type)
  }
  /** 结果区出现条件：新建查询时只有编辑器 + 底部状态栏，结果区根本不出现 */
  const hasPanel = running || !!result || !!error || !!message || resultSets.length > 0
  hasPanelRef.current = hasPanel

  /** 语句清单：单条语句也会有一行 */
  const stmtRows = batches
  /**
   * 执行中的「信息」表用实时清单（主进程逐条推），执行完换成最终结果的 batches。
   * 两者分开存，避免推送晚于返回时同一条语句被执行两遍、出现重复行。
   */
  const liveRunning = running && (liveBatches.length > 0 || !!liveStmt)
  const shownStmt = liveRunning ? liveBatches : stmtRows
  /** 当前该显示语句清单而不是结果表格 */
  const showStmt = liveRunning || (stmtRows.length > 0 && (activeRs < 0 || !result))
  /** 普通的单条 SELECT：保持「只有结果网格、没有页签条」的简洁版式 */
  const singleSelectOnly = stmtRows.length === 1 && resultSets.length === 1

  /* —— 底部状态栏分页（旧排版还原）：右「(共 M 条)」+
   * 「分页」下拉（选项与配置一致）+ 图标导航 + 页码。真实总数已知
   * 才报 M；计数中/未知明示「共 … 条」，失败明示，不冒充总数。 */
  const elapsedSec = running ? Math.floor(elapsed / 100) * 100 : 0
  // COUNT 独立连接并行，不再让分页控件忙碌/禁用；计数中只在 recordPos 显示「共 … 条」
  const pagingBusy = fetchingMore
  const showPaging = !!result && !showStmt
  const recordPos = !showPaging ? undefined
    : paging.totalRowsExact != null
      ? t('(共 {n} 条)', { n: paging.totalRowsExact.toLocaleString() })
      : countFailed
        ? t('(共 ? 条，计算总数失败)')
        : result?.truncated && !pageable
          ? t('(共 ? 条，已达总上限)')
          : t('(共 … 条)')
  useEffect(() => {
    const st = useStore.getState()
    // 状态栏按标签隔离（组D 10）：本标签只写自己那份，后台跑完/计时
    // 不会覆盖当前标签；切回本标签时状态栏读的正是这份
    st.setStatusInfo({ tabId,
      mode: 'query',
      // 有暂存修改时，在状态栏左侧直接显示即将执行的 UPDATE，这里照做
      sql: ((pendingCount > 0 || editDirty) && pendingSql ? pendingSql : lastSqlRef.current).replace(/\s+/g, ' ').slice(0, 200),
      /**
       * 运行时间：单条语句用结果集自带的耗时；
       * 多语句则要报**整段脚本**的耗时。
       * result.durationMs 只是当前页签那条语句的耗时，多语句不能用它。
       */
      durationMs: running
        ? elapsedSec
        : (stmtRows.length > 1
          ? (lastMs ?? stmtRows.reduce((a, b) => a + b.durationMs, 0))
          : (result?.durationMs ?? (stmtRows.length ? stmtRows.reduce((a, b) => a + b.durationMs, 0) : (lastMs ?? undefined)))),
      rowCount: running ? liveRows : result?.rowCount,
      message: running ? '' : (error ? error.split('\n')[0].slice(0, 160) : message),
      readOnly: !!result && !editCtx,
      roWhy: result && !editCtx ? editWhy : '',
      running,
      recordPos,
      page: showPaging ? curPage : undefined,
      pageSize: showPaging ? pageScale : undefined,
      pageCount: showPaging ? pageCount : undefined,
      pageBusy: showPaging ? pagingBusy : undefined,
      canPrev: showPaging ? paging.canPrev : undefined,
      canNext: showPaging ? paging.canNext : undefined,
      canLast: showPaging ? paging.canLast : undefined,
      pending: pendingCount
    })
    // t 不放进依赖：i18n 的 t 每次渲染都是新函数，放进去会来回触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, result, error, message, running, elapsedSec, pendingCount, editDirty, editCtx, editWhy, pendingSql, liveRows, lastMs,
    recordPos, showPaging, curPage, pageScale, pageCount, pagingBusy, paging.canPrev, paging.canNext, paging.canLast])

  /** 底部状态栏的翻页按钮 / 每页行数下拉：全局状态栏只管显示，动作回到这里执行 */
  useEffect(() => {
    const onNav = (e: Event) => {
      const d: any = (e as CustomEvent).detail || {}
      if (d.tabId && d.tabId !== tabId) return
      if (d.op === 'size') { void changePageSize(Number(d.size)); return }
      if (d.op === 'first') void gotoPage(1)
      else if (d.op === 'prev') void gotoPage(curPage - 1)
      else if (d.op === 'next') void gotoPage(curPage + 1)
      else if (d.op === 'last') void gotoLast()
    }
    window.addEventListener('gewudb:query-nav', onNav as EventListener)
    return () => window.removeEventListener('gewudb:query-nav', onNav as EventListener)
  })

  /**
   * 采纳设置默认值（只一次）：窗口打开时设置可能还没从主进程载入，
   * 初值先是 store 默认；载入完成时若本窗口还没手动调整过条数，
   * 就采纳真实默认值。之后设置里改默认值不再同步到已打开窗口，
   * 只影响之后新开的查询窗口。
   */
  useEffect(() => {
    if (!settings.settingsLoaded || pageSizeDefaultAdoptedRef.current) return
    if (running || fetchingMore || counting || navBusyRef.current) return
    pageSizeDefaultAdoptedRef.current = true
    if (pageSizeManualRef.current) return
    if (configuredPageSize !== pageSize) void changePageSize(configuredPageSize, true, true)
    // changePageSize 每渲染都是新闭包，靠上面几个状态变化驱动重试即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.settingsLoaded, configuredPageSize, pageSize, running, fetchingMore, counting])

  /** 结果网格右键「保存数据为…」：工具栏的复制/导出按钮已移除，导出统一走右键菜单 */
  useEffect(() => {
    const onExport = () => {
      // 只响应当前活动标签的右键菜单，避免别的查询标签跟着导出
      const pane = rootRef.current?.closest('.tab-pane')
      if (pane && !pane.classList.contains('active')) return
      if (result) void handleExport(lastExportFormat(['xlsx', 'csv', 'json', 'sql', 'markdown']) as ExportFmt)
    }
    window.addEventListener('gewudb:export-table', onExport)
    return () => window.removeEventListener('gewudb:export-table', onExport)
  }, [result, conn])

  return (
    <div className="query-body" ref={rootRef} onKeyDown={onKeyDown} onMouseDownCapture={() => setFocusArea('other')}>
      {/* 查询工具栏：保存 / 目标连接 / 数据库 + 执行 / 停止 / 美化 SQL */}
      <div className="query-toolbar">
        <button className={`btn q-act q-save ${queryDirty ? 'dirty' : ''}`}
          onClick={() => window.dispatchEvent(new CustomEvent('gewudb:save-query', { detail: { tabId } }))}
          title={t('保存（Ctrl+S）')}>
          <Icon name="save" size={12} /> {t('保存')}
        </button>
        <span className="qt-sep" />
        <QueryPick
          label={t('连接')}
          icon="database"
          title={t('当前连接：{target}', { target: conn?.name || t('（未选择连接）') })}
          value={connId}
          placeholder={t('（未选择连接）')}
          options={[
            ...(!conn ? [{ value: '', label: t('（未选择连接）') }] : []),
            ...connections.map(c => ({ value: c.id, label: c.name }))
          ]}
          onPick={v => { if (v !== connId) void switchConn(v) }}
        />
        {conn?.type !== 'sqlite' && <QueryPick
          label={t('数据库')}
          icon="cylinderW"
          title={dbErr || t('当前数据库：{target}', { target: database || t('（不指定数据库）') })}
          value={database || ''}
          placeholder={t('（不指定数据库）')}
          options={[
            { value: '', label: t('（不指定数据库）') },
            // 当前库不在列表里（刚切连接/库被删）时也要显示出来，避免下拉变空白
            ...(database && !dbs.includes(database) ? [{ value: database, label: database }] : []),
            ...(dbLoading && !dbs.length ? [{ value: '', label: t('加载中…'), disabled: true, loading: true }] : []),
            // 读取失败时把原因写进下拉：否则列表为空，看着就像「选不了库」
            ...(!dbLoading && dbErr && !dbs.length
              ? [{ value: '', label: t('读取失败：{msg}', { msg: dbErr }), disabled: true }]
              : []),
            ...dbs.map(d => ({ value: d, label: d }))
          ]}
          onPick={v => switchDb(v)}
        />}
        <span className="qt-sep" />
        <button className="btn primary q-act" onClick={() => void run()} disabled={running || !sqlText.trim()}
          title={hasSelection ? t('执行选中部分（Ctrl+R / Ctrl+Enter）') : t('执行（Ctrl+R / Ctrl+Enter）')}>
          {running
            ? <><span className="spinner" /> {queuePos > 0 ? t('排队中') : t('执行中')}</>
            : <><Icon name="play" size={12} /> {hasSelection ? t('执行已选择的') : t('执行')}</>}
        </button>
        <button className="btn q-act" onClick={cancel} disabled={!running || stopping || conn?.type === 'redis' || conn?.type === 'sqlite'}
          title={conn?.type === 'redis' || conn?.type === 'sqlite' ? t('该数据库类型不支持中途停止，请等待执行完成') : t('停止（已取回的数据会保留）')}>
          {stopping ? <><span className="spinner" /> {t('停止中')}</> : <><Icon name="stop" size={12} /> {t('停止')}</>}
        </button>
        <button className="btn q-act" onClick={() => setSqlText(beautifySql(sqlText))} disabled={!sqlText.trim()} title={t('美化 SQL')}><Icon name="code" size={12} /> {t('美化 SQL')}</button>
      </div>

      <div className="editor-wrap" style={hasPanel ? { flex: `0 0 ${editorPct}%` } : { flex: '1 1 auto' }}>
        {/* theme="none"：不引入 @uiw 自带的 oneDark（它会偷偷带上紫色关键字与自己的背景），全部样式交给 sqlTheme + 选项设置 */}
        <CodeMirror value={sqlText} height="100%" extensions={extensions} theme="none"
          onChange={setSqlText} onCreateEditor={v => {
            viewRef.current = v
            // 打开标签时查找条可能已经开着（词还在），新编辑器要立刻跟上高亮
            const q = useStore.getState().find.query
            if (q) v.dispatch({ effects: setEditorFind.of(q) })
          }}
          basicSetup={basicSetup} />
      </div>

      {hasPanel && <>
      <div className="q-splitter" onMouseDown={startSplit} onDoubleClick={() => { setEditorPct(50); localStorage.setItem('gewudb.queryEditorPct', '50') }}
        role="separator" aria-orientation="horizontal" aria-label={t('调整查询窗口与结果窗口高度')}
        aria-valuemin={18} aria-valuemax={85} aria-valuenow={Math.round(editorPct)} tabIndex={0}
        onKeyDown={e => {
          const step = e.shiftKey ? 10 : 2
          let pct: number | null = null
          if (e.key === 'ArrowUp') pct = editorPct - step
          else if (e.key === 'ArrowDown') pct = editorPct + step
          else if (e.key === 'Home') pct = 18
          else if (e.key === 'End') pct = 85
          if (pct === null) return
          e.preventDefault()
          pct = Math.round(Math.max(18, Math.min(85, pct)))
          setEditorPct(pct); localStorage.setItem('gewudb.queryEditorPct', String(pct))
        }}
        title={t('拖动调整查询窗口与结果窗口高度（方向键调整，双击复位）')} />

      <div className="result-panel">
        {/* 执行中顶部 2px 不确定进度条：即使查询没有流式进度，用户也能确认「还在跑」 */}
        {running && <div className="q-runbar" aria-hidden><span /></div>}
        {/* 已取消：持久标记，覆盖状态栏 toast 4 秒消失的空档；已取回的行仍可查看 */}
        {cancelled && !running && <div className="q-cancelled-strip">
          <Icon name="stop" size={12} />
          <span>{t('已取消执行')}{result?.rowCount ? ` · ${t('已取回 {n} 行', { n: result.rowCount })}` : ''}</span>
          <span className="q-cancelled-note">{t('取消前的执行记录仍保留在查询历史中')}</span>
        </div>}
        {/* 结果页签：信息 / 结果 1 / 结果 2 … */}
        {!singleSelectOnly && (stmtRows.length > 0 || resultSets.length > 1) && <div className="result-bar">
          {stmtRows.length > 0 && <div className={`rb-tab ${activeRs < 0 ? 'active' : ''}`}
            onClick={() => { setActiveRs(-1); activeRsRef.current = -1 }} title={t('每条语句的执行情况')}>
            {t('信息')}
          </div>}
          {resultSets.map((rs, i) => (
            <div key={i} className={`rb-tab ${activeRs === i ? 'active' : ''}`} onClick={() => selectResultSet(i)}
              title={rs.sql.replace(/\s+/g, ' ').slice(0, 140)}>
              {t('结果 {n}', { n: i + 1 })}
            </div>
          ))}
        </div>}

        <div className="result-body">
          {/* 报错条：多语句时错误已经在「信息」表里逐条标红，这里只留一条细提示带，别把表格挤掉 */}
          {error && stmtRows.length > 0 && <div className="qerr-strip">
            <span className="qerr-badge">{t('错误')}</span>
            {code && <span className="qerr-code">{code}</span>}
            <span className="qerr-strip-text" title={help ? `${error}\n\n${t(help.title)}：${help.tips.map(x => t(x)).join('；')}` : error}>{error}</span>
            <button className="btn ghost" style={{ fontSize: 12, padding: '2px 8px' }}
              onClick={() => void copyToClipboard(error, t('已复制错误信息'))}>{t('复制错误')}</button>
            <button className="btn ghost icon" title={t('关闭')} onClick={() => { setError(null); setMessage('') }}><Icon name="close" size={12} /></button>
          </div>}
          {error && stmtRows.length === 0 && <div className="qerr qerr-inline">
            <div className="qerr-head">
              <span className="qerr-badge">{t('错误')}</span>
              {code && <span className="qerr-code">{code}</span>}
              <div style={{ flex: 1 }} />
              <button className="btn ghost" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void copyToClipboard(error, t('已复制错误信息'))}>{t('复制错误')}</button>
              <button className="btn ghost icon" title={t('关闭')} onClick={() => { setError(null); setMessage('') }}><Icon name="close" size={12} /></button>
            </div>
            <pre className="qerr-msg">{error}</pre>
            {failedSql && <div className="qerr-stmt">
              <div className="qerr-stmt-head">
                <span>{t('出错语句')}</span>
                <span className="qerr-stmt-note">{t('以下是实际发给数据库的原文（反引号、大小写均按你所写）')}</span>
              </div>
              <pre>{failedSql.length > 1200 ? `${failedSql.slice(0, 1200)} …` : failedSql}</pre>
            </div>}
            {help && <div className="qerr-help">
              <Icon name="info" size={13} color="var(--accent-ink)" />
              <div className="qerr-help-body">
                <b>{t(help.title)}</b>
                {help.tips.length > 0 && <ul>
                  {help.tips.map((tip, i) => <li key={i}>{t(tip)}</li>)}
                </ul>}
              </div>
            </div>}
            {hint && <div className="qerr-hint">
              {t('「{n}」是 SQL 保留字，作为表名或列名时需要用反引号包起来，例如 SELECT * FROM `{n}`;', { n: hint.word })}
            </div>}
          </div>}

          {/* 执行中（还没有结果集）；已经有实时语句清单时不再显示这块占位，
              否则「执行中… 已取回 N 行」会把信息表挤到最下面只剩一条缝 */}
          {!error && running && !result && !liveRunning && <div className="res-empty">
            <span className="spinner" />
            {queuePos > 0
              ? <>
                <div className="re-title">{t('等待前一个查询完成…（前面还有 {n} 个）', { n: queuePos })}</div>
                <div className="re-sub">{t('当前查询标签一次只能执行一条 SQL；可「停止」前一条查询，或在新标签中执行')}</div>
              </>
              : <div className="re-title">{t('执行中… 已取回 {n} 行', { n: liveRows.toLocaleString() })}</div>}
          </div>}

          {/* 无结果集也没有语句清单（尚未执行 / 连接级失败）：给执行信息 */}
          {!error && !running && !result && stmtRows.length === 0 && <div className="res-empty">
            <Icon name="table" size={26} color="var(--fg-3)" />
            <div className="re-title">{message || t('尚无查询结果')}</div>
            <div className="re-sub">{message ? '' : t('按 Ctrl+R / Ctrl+Enter 执行全部 SQL，或选中一段后只执行选中部分')}</div>
          </div>}

          {/* 多语句执行清单：查询 / 信息 / 查询时间（出错的行在「信息」列标红）。
              执行中主进程逐条推结果，这里一行行实时长出来，正在跑的那条显示在最下面。 */}
          {showStmt && <StatementGrid batches={shownStmt} live={liveStmt} onLocate={i => locateStatement(shownStmt[i]?.sql || '')} />}

          {/* 离散分页条带：取页失败/COUNT 失败/旧主进程/截断明说；
              取页中改由中央浮层提示（不重复堆叠），总数与计数状态在底部状态栏常显 */}
          {result && !showStmt && (fetchError || countError || pageNotice
            || (result.truncated && !pageable)
            || (pageable && paging.totalRowsExact == null && !counting && !countFailed)) && (
            <div className="q-loadmore-strip">
              {fetchError
                  ? <><span>{fetchError}</span>
                      {lastNavRef.current && <button className="btn ghost" style={{ fontSize: 12, padding: '2px 8px' }} onClick={retryNav}>{t('重试')}</button>}</>
                  : countError
                    ? <><span>{countError}</span>
                        <button className="btn ghost" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void countTotal()}>{t('重新计算总数')}</button></>
                    : pageNotice
                      ? <span>{pageNotice}</span>
                      : pageable && paging.totalRowsExact == null && !counting && !countFailed
                        ? <><span>{t('总行数未知 · 至少 {n} 条，还有更多', { n: paging.atLeastRows.toLocaleString() })}</span>
                            <button className="btn ghost" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void countTotal()}>{t('计算总数')}</button></>
                        : <span>{paging.totalRowsExact != null
                          ? t('共 {m} 条，已达到总上限，后续数据不可达（可在「选项 → 数据 → 查询结果总上限」调大）', { m: paging.totalRowsExact.toLocaleString() })
                          : t('已达到总上限 {n} 条，后续数据不可达（可在「选项 → 数据 → 查询结果总上限」调大）', { n: (pageStart + pageRowCount).toLocaleString() })}</span>}
            </div>
          )}

          {/* 结果网格：脚本中间某条失败时，前面成功的结果集仍然要能看（错误由顶部提示带承担） */}
          {result && !showStmt && <DataGrid columns={result.columns} rows={pagedRows}
            readOnly={!editCtx} readOnlyWhy={editWhy || undefined} ctx={editCtx || undefined} virtual
            tableName={editCtx?.table || parseSingleTable(lastSqlRef.current)?.table || 'result'} durationMs={result.durationMs}
            onExport={fmt => void handleExport(fmt)}
            columnTypeMap={result.columnTypes}
            stageEdits={!!editCtx} onRefresh={refreshResult} onSeamlessRefresh={refreshResultSeamless} rowOffset={pageStart} hideStatus onPendingCount={setPendingCount} singleHeader
            onRowsCommitted={(rows, totalDelta) => {
              // 提交原地落位：换行集基线并修正计数，不重跑整段 SQL，网格不卸载不闪
              const patch = (r: QueryResult): QueryResult => ({
                ...r, rows,
                rowCount: Math.max(0, r.rowCount + totalDelta),
                loadedRows: r.loadedRows != null ? Math.max(0, r.loadedRows + totalDelta) : r.loadedRows,
                totalRowsExact: r.totalRowsExact != null ? Math.max(0, r.totalRowsExact + totalDelta) : r.totalRowsExact
              })
              setResult(prev => (prev ? patch(prev) : prev))
              setResultSets(list => list.map((s, i) => (i === activeRs ? { ...s, result: patch(s.result) } : s)))
            }}
            onPendingSql={setPendingSql} onEditingDirty={setEditDirty} onApplyingChange={onApplyingChange}
            cornerSlot={<div className="grid-editbar">
              {/* 结果网格底栏的 ＋ − ✓ ✕（通栏一条、24px 按钮）：＋ 追加空行、− 标记删除，均暂存到点 ✓ 时写库 */}
              <button disabled={!editCtx} title={editCtx ? t('添加记录 ＋') : t('只读结果集不能添加记录')}
                onClick={() => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'addRow' } }))}>
                <Icon name="plus" size={17} strokeWidth={3.2} />
              </button>
              <button disabled={!editCtx} title={editCtx ? t('删除选中记录 −') : t('只读结果集不能删除记录')}
                onClick={() => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'deleteRow' } }))}>
                <Icon name="minus" size={17} strokeWidth={3.2} />
              </button>
              <button className={`ok${pendingCount || editDirty ? ' armed' : ''}`} disabled={!pendingCount && !editDirty}
                onMouseDown={e => e.preventDefault()}
                title={pendingCount || editDirty ? t('应用 {n} 处修改 ✓', { n: pendingCount }) : t('没有待应用的修改')}
                onClick={() => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'applyPending' } }))}>
                <Icon name="check" size={17} strokeWidth={3.2} />
              </button>
              <button className={pendingCount || editDirty ? 'armed' : undefined} disabled={!pendingCount && !editDirty} onMouseDown={e => e.preventDefault()} title={t('取消 ✕')}
                onClick={() => window.dispatchEvent(new CustomEvent('gewudb:grid-op', { detail: { op: 'cancelPending' } }))}>
                <Icon name="close" size={16} strokeWidth={3} />
              </button>
              {/* 导出放在网格自己的底栏（＋ − ✓ ✕ 同排，右端）：多结果集时跟着当前网格走，不会认错。
                  先选格式（记住上次选择）再进保存框，不再直达保存框默认 xlsx */}
              <ExportFormatButton className="ge-export" disabled={running} busy={exporting}
                title={t('导出当前结果集（先选择格式）')}
                formats={['xlsx', 'csv', 'json', 'sql', 'markdown']}
                onPick={fmt => { if (result) void handleExport(fmt as ExportFmt) }} />
            </div>}
            onCellPatched={(ri, col, v) => {
              // 离散分页下 rows 就是当前页，ri 即页内下标（行号偏移只用于显示）
              const idx = ri
              const patch = (r: QueryResult): QueryResult => {
                const rows = r.rows as Record<string, any>[]
                const cur = rows[idx]
                if (cur !== undefined) rows[idx] = { ...cur, [col]: v }
                return { ...r, rows }
              }
              setResult(prev => (prev ? patch(prev) : prev))
              setResultSets(list => list.map((s, i) => (i === activeRs ? { ...s, result: patch(s.result) } : s)))
            }} />}

          {/* 慢加载中央浮层（DBX 式）：执行/取页过 300ms 显示 spinner+耗时+停止执行；
              自动 COUNT 在独立连接后台并行，不盖浮层挡读数（状态栏「共 … 条」明示） */}
          <BusyOverlay active={running || fetchingMore} onCancel={cancelBusy}
            cancelling={running ? stopping : stoppingFetch} />
        </div>
      </div>
      </>}
      {zoomTip != null && <div className="sql-zoom-tip">{t('字号')} {zoomTip}</div>}
    </div>
  )
}

async function exportResult(r: QueryResult, fmt: ExportFmt = 'xlsx', tableName = 'result', dialect?: string) {
  const stamp = new Date().toISOString().slice(0, 10)
  // 默认名按表名 + 日期，扩展名按所选格式
  const path = await window.api.file.savePath(`${tableName}_${stamp}.${fmt === 'markdown' ? 'md' : fmt}`, [
    { name: tPlain('Excel 工作簿'), extensions: ['xlsx'] },
    { name: 'CSV', extensions: ['csv'] },
    { name: 'JSON', extensions: ['json'] },
    { name: 'INSERT SQL', extensions: ['sql'] },
    { name: 'Markdown', extensions: ['md'] }
  ])
  if (!path) return
  const lower = path.toLowerCase()
  // 用户在对话框里改了扩展名就按扩展名写；没改就按点进来的那个格式
  const format = lower.endsWith('.json') ? 'json' : lower.endsWith('.xlsx') || lower.endsWith('.xls') ? 'xlsx'
    : lower.endsWith('.sql') ? 'sql' : lower.endsWith('.md') ? 'markdown' : lower.endsWith('.csv') ? 'csv' : fmt
  rememberExportFormat(format)
  // rows 可能是惰性数组代理：导出走 IPC 前先摊平成普通数组，保证跨 contextBridge 克隆可靠
  const allRows = Array.isArray(r.rows) ? [...r.rows] : []
  const res = await window.api.file.writeData(path, allRows, format as any, tableName, dialect, r.columnTypes)
  useStore.getState().toast(
    res.ok
      ? tPlain('已导出 {n} 行到 {name}', { n: allRows.length.toLocaleString(), name: path.split(/[\\/]/).pop() || '' })
      : res.message,
    res.ok ? 'ok' : 'err'
  )
  // 离散分页下导出的只是当前页（导出前已确认明示），导完再提醒一次别当全量
  if (res.ok && (r.hasMore || (r.pageOffset ?? 0) > 0)) useStore.getState().toast(tPlain('导出的是当前页（共 {n} 行），不是全量结果', { n: allRows.length.toLocaleString() }), 'info', { important: true })
  else if (res.ok && r.truncated) useStore.getState().toast(tPlain('结果集已达到总上限，导出的是当前页（共 {n} 行）', { n: r.rowCount.toLocaleString() }), 'info', { important: true })
}
