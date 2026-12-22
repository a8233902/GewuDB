/**
 * 表数据浏览分页的纯计算（U-18）。
 *
 * total 有两种来源，语义不能混：
 * - 真实总数（COUNT(*) 等精确计数）：总页数 = ceil(total / pageSize)，
 *   与旧行为完全一致，整除不虚增一页。
 * - 估算总数（MySQL TABLE_ROWS / PG reltuples / MSSQL partitions /
 *   Mongo estimatedDocumentCount）：估算可能偏大也可能偏小，拿它
 *   ceil 出来的末页可能根本不存在（实际 10000、估算约 10193、
 *   500/页 → 第 21 页是空页，还误导成「这张表还没有记录」），
 *   也可能少算一页把真实行藏起来。所以估算时：
 *   · 总页数按 floor 生成，估算的零头不单独生成一页；
 *   · 当前页满页时允许探下一页（零头行靠探页到达，不被藏）；
 *   · 探到空页由调用方退回上一页并记住已证实的空页边界，
 *     之后不再放行探页；空页本身永不作为结果页展示；
 *   · 当前页不满页即已证实的真实末页，总页数以当前页为准，
 *     真实总数 = (page-1)*pageSize + 本页行数。
 */

export interface TablePagingInput {
  /** 后端给出的总行数（真实或估算，看 totalEstimated） */
  total: number
  /** total 是否为元数据估算值 */
  totalEstimated?: boolean
  /** 当前页（1 起） */
  page: number
  pageSize: number
  /** 当前页实际取回的行数 */
  rowCount: number
  /** 已探明为空的最小页码（估算探页的证实边界）；未知为 null/undefined */
  provenEmptyPage?: number | null
}

export interface TablePagingView {
  /** 展示用总页数（估算时不含估算零头生成的空末页） */
  totalPages: number
  /** 下一页是否可点（估算时满页可探，已证实空边界之后不可探） */
  canNext: boolean
  /** 末页是否可点 */
  canLast: boolean
  /** 末页按钮的目标页 */
  lastPage: number
  /**
   * 当前页是估算探出的空页时要退回的页码；其余情况 null。
   * 调用方拿到非 null 时不要把空页设为当前结果，退回该页重新取数。
   */
  correctionPage: number | null
}

const normSize = (pageSize: number) => Math.max(1, Math.floor(pageSize) || 1)
const normPage = (page: number) => Math.max(1, Math.floor(page) || 1)
const normTotal = (total: number) => Math.max(0, Math.floor(total) || 0)
const normRows = (rowCount: number) => Math.max(0, Math.floor(rowCount) || 0)

/**
 * 估算总数下本页已证实的真实总数：本页不满页说明取数已耗尽，
 * 真实总数就是本页末尾。满页 / 真实总数时返回 null（无新证实）。
 */
export function provenExactTotal(input: TablePagingInput): number | null {
  if (!input.totalEstimated) return null
  const size = normSize(input.pageSize)
  const rows = normRows(input.rowCount)
  if (rows >= size) return null
  return (normPage(input.page) - 1) * size + rows
}

export function tablePagingView(input: TablePagingInput): TablePagingView {
  const size = normSize(input.pageSize)
  const page = normPage(input.page)
  const total = normTotal(input.total)
  const rows = normRows(input.rowCount)

  if (!input.totalEstimated) {
    // 真实总数：原逻辑不变
    const totalPages = Math.max(1, Math.ceil(total / size))
    const canNext = page < totalPages
    return { totalPages, canNext, canLast: canNext, lastPage: totalPages, correctionPage: null }
  }

  // 估算探到空页：这一页不存在，退回上一页，空页不展示
  if (rows === 0 && page > 1) {
    const totalPages = Math.max(1, page - 1)
    return { totalPages, canNext: false, canLast: page - 1 < totalPages, lastPage: totalPages, correctionPage: page - 1 }
  }

  const provenEmpty = input.provenEmptyPage != null && Number.isFinite(input.provenEmptyPage)
    ? Math.max(2, Math.floor(input.provenEmptyPage))
    : null

  let totalPages: number
  if (rows < size) {
    // 本页不满页 = 已证实的真实末页（第 1 页不满页含空表）
    totalPages = page
  } else {
    // 满页：估算零头不生成一页；已探到的真实页码不被估算压回去
    totalPages = Math.max(1, Math.floor(total / size), page)
    // 已证实的空页边界封顶（探空过第 21 页，总页数不再报 21）
    if (provenEmpty != null) totalPages = Math.min(totalPages, Math.max(1, provenEmpty - 1))
    totalPages = Math.max(totalPages, Math.min(page, provenEmpty != null ? provenEmpty - 1 : page))
  }

  // 满页才可能有下一页；已证实下一页为空时不再放行
  const canNext = rows >= size && (provenEmpty == null || page + 1 < provenEmpty)
  const canLast = page < totalPages
  return { totalPages, canNext, canLast, lastPage: totalPages, correctionPage: null }
}
