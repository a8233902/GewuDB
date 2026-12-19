/**
 * 查询结果离散分页的纯计算（DBX 式组织，GewuDB 自己的实现）。
 *
 * 模型与旧版累计 append + 本地切片完全不同：
 * - 当前页是独立状态；翻页按 offset=(page-1)*pageSize、limit=pageSize
 *   向主进程取该页，返回行替换当前显示，不累计、不本地切片。
 * - 每页行数按配置 settings.pageSize（选项 → 数据 → 数据页大小），
 *   可选 50/100/200/500/1000/5000，配置默认 100；状态栏下拉与配置
 *   选项一致，改下拉写回配置，localStorage 旧值不再决定每页条数。
 * - 总页数只在真实总数（exact COUNT 或已耗尽推定）已知时给出；
 *   未知时 pageCount=undefined。界面（底部状态栏）执行后自动 COUNT
 *   回填，计数中显示「共 … 条」，绝不拿已加载行数冒充总数。
 * - canGoNext 顺序（DBX）：后端 hasMore 优先，其次 exact total，
 *   其次本页是否满页的启发式。
 * - 不可分页语句单页：pageCount=1、不可翻页，行全量显示（虚拟滚动）。
 */

export const RESULT_PAGE_SIZES = [50, 100, 200, 500, 1000, 5000] as const
/** 配置 settings.pageSize 的默认值（与 store 默认设置一致） */
export const DEFAULT_RESULT_PAGE_SIZE = 100

const isValidSize = (v: number) => (RESULT_PAGE_SIZES as readonly number[]).includes(v)

/** 配置值 → 每页行数：50/200 等配置选项原样接受，非法/缺失回落配置默认 100 */
export function normalizeResultPageSize(n: number): number {
  return isValidSize(n) ? n : DEFAULT_RESULT_PAGE_SIZE
}

/** 第 page 页的服务端偏移（离散翻页的唯一 offset 来源） */
export function pageOffsetOf(page: number, pageSize: number): number {
  const size = normalizeResultPageSize(pageSize)
  return (Math.max(1, Math.floor(page) || 1) - 1) * size
}

/** 真实总数 → 总页数 / 末页（总数 0 也是 1 页） */
export function pageCountOf(totalRowsExact: number, pageSize: number): number {
  const size = normalizeResultPageSize(pageSize)
  const total = Math.max(0, Math.floor(totalRowsExact) || 0)
  return Math.max(1, Math.ceil(total / size))
}

export interface DiscretePagingInput {
  /** 当前页独立状态（未钳制） */
  page: number
  pageSize: number
  /** 当前页实际显示行数（不是累计已加载） */
  pageRowCount: number
  /** 后端探针给出的「本页之后还有行」；undefined = 后端没给 */
  hasMore?: boolean
  /** 真实总行数（COUNT）；未知 undefined，估算值不许进这里 */
  totalRowsExact?: number
  /** 是否可服务端分页；false = 单页全量 */
  pageable: boolean
  /** 已撞 maxRows 总上限截断，本页之后不可达 */
  truncated?: boolean
}

export interface DiscretePagingView {
  pageSize: number
  curPage: number
  /** 本页首行偏移（行号跨页连续）；单页为 0 */
  pageStart: number
  /** 总页数；未知为 undefined（界面不显示假总页数） */
  pageCount?: number
  pageCountKnown: boolean
  /** 真实总行数；未知 undefined */
  totalRowsExact?: number
  /** 总数未知时已证实的下限（本页末尾，hasMore 时再 +1 探针） */
  atLeastRows: number
  canPrev: boolean
  canNext: boolean
  /** 末页可点：已知未到末页，或未知但还有更多（点击先 COUNT 再跳） */
  canLast: boolean
  pageable: boolean
}

export function discretePagingView(input: DiscretePagingInput): DiscretePagingView {
  const pageSize = normalizeResultPageSize(input.pageSize)
  const rows = Math.max(0, Math.floor(input.pageRowCount) || 0)
  const pageable = !!input.pageable
  const rawPage = pageable ? Math.max(1, Math.floor(input.page) || 1) : 1
  const pageStart = pageable ? (rawPage - 1) * pageSize : 0

  // 真实总数：显式 COUNT 优先；本页已耗尽（无 hasMore、未截断）时
  // 本页末尾即总数；单页未截断时本页行数即总数。
  let exact: number | undefined
  if (input.totalRowsExact != null && Number.isFinite(input.totalRowsExact) && input.totalRowsExact >= 0) {
    exact = Math.floor(input.totalRowsExact)
  } else if (!input.truncated && (!pageable || input.hasMore === false)) {
    exact = pageStart + rows
  }
  // hasMore 探针证明总数至少到本页末尾之后一行，旧 COUNT 不能报得更小
  if (exact != null && pageable && input.hasMore) {
    exact = Math.max(exact, pageStart + rows + 1)
  }

  const pageCount = !pageable ? 1 : exact != null ? pageCountOf(exact, pageSize) : undefined
  const curPage = pageCount != null ? Math.min(rawPage, pageCount) : rawPage
  const start = pageable ? (curPage - 1) * pageSize : 0

  // canGoNext（DBX 顺序）：hasMore 优先 → exact total → 满页启发。
  // truncated（撞总上限）时本页之后不可达，一律不可翻。
  let canNext = false
  if (pageable && !input.truncated) {
    if (input.hasMore != null) canNext = input.hasMore
    else if (exact != null) canNext = curPage < pageCountOf(exact, pageSize)
    else canNext = rows >= pageSize
  }

  return {
    pageSize,
    curPage,
    pageStart: start,
    pageCount,
    pageCountKnown: pageCount != null,
    totalRowsExact: exact,
    atLeastRows: start + rows + (pageable && input.hasMore ? 1 : 0),
    canPrev: pageable && curPage > 1,
    canNext,
    // 末页：已知总数未到末页可点（点击仍先重新 COUNT 核对）；
    // 未知时还有下一页才可点（先 COUNT 才知道末页）；截断不可达禁用。
    canLast: pageable && !input.truncated &&
      (pageCount != null ? curPage < pageCount : canNext),
    pageable
  }
}

/**
 * 跳页钳制：总数已知钳到 [1, 总页数]；未知只钳下限，
 * 目标页取回来是空页时由调用方留在当前页并明示，不假跳。
 */
export function clampDiscretePage(p: number, view: Pick<DiscretePagingView, 'pageCount' | 'pageable'>): number {
  if (!view.pageable) return 1
  const target = Math.max(1, Math.floor(p) || 1)
  return view.pageCount != null ? Math.min(target, view.pageCount) : target
}

/** 末页（先 COUNT 拿到真实总数后）要跳的页 */
export function lastPageOf(totalRowsExact: number, pageSize: number): number {
  return pageCountOf(totalRowsExact, pageSize)
}

/** 改每页行数一律回第一页重新取（offset 语义随 pageSize 变，不能沿用旧页码） */
export function pageAfterPageSizeChange(): number {
  return 1
}

/**
 * 执行新 SQL 后是否需要自动 COUNT 回填真实总数（状态栏常显真实
 * 总行数，不等用户点「末页」先 COUNT）。
 * - 可分页且真实总数未知（还有更多 / 已截断、本页未耗尽）→ 需要；
 * - 本页已耗尽时 discretePagingView 已推定真实总数，不必再数；
 * - 不可分页单页总数即本页行数，不数；
 * - 已停止 / 部分结果 / 出错的结果集不数（总数对不上当前显示，
 *   数了反而误导），调用方以 flags 传入。
 */
export function needsAutoCount(input: DiscretePagingInput & {
  stopped?: boolean
  partial?: boolean
  error?: unknown
}): boolean {
  if (!input.pageable || input.stopped || input.partial || input.error) return false
  return discretePagingView(input).totalRowsExact == null
}

/**
 * 状态栏 recordPos 区间「第 a - b 条」：a/b 为跨页连续行号（1 起）。
 * 空结果 a=b=0（显示「第 0 - 0 条 (共 0 条)」），不显示第 1 - 0 条。
 */
export function pagingRange(view: Pick<DiscretePagingView, 'pageStart'>, pageRowCount: number): { a: number; b: number } {
  const rows = Math.max(0, Math.floor(pageRowCount) || 0)
  if (rows === 0) return { a: 0, b: 0 }
  return { a: view.pageStart + 1, b: view.pageStart + rows }
}

/**
 * 状态栏翻页按钮禁用态：首页/上一页在第 1 页禁用，
 * 下一页/末页在末页（或不可再翻）禁用；取页/计数加载中全部禁用；
 * 不可分页单页全部禁用。总页数未知时下一页/末页按 canNext/canLast
 * 放行（末页点击先 COUNT 再跳，不假跳）。
 */
export function pagingBarDisabled(view: DiscretePagingView, busy: boolean): {
  first: boolean; prev: boolean; next: boolean; last: boolean
} {
  return {
    first: busy || !view.canPrev,
    prev: busy || !view.canPrev,
    next: busy || !view.canNext,
    last: busy || !view.canLast
  }
}
