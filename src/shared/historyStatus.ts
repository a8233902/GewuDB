/**
 * 查询历史状态判定（纯函数）。
 *
 * 旧记录只有 success 布尔：被「停止」取消的多语句也写 success=true，
 * 历史详情把已取消的第二条标成「成功」。新记录带 status
 * （success/failed/cancelled）与逐条 statements，success 保持
 * status==='success' 以兼容旧筛选/展示；旧记录无 status 时按
 * success/error 回退判定（旧的误标成功无法追溯修正）。
 */

export type HistoryStatus = 'success' | 'failed' | 'cancelled'
export type HistoryStatementStatus = 'ok' | 'error' | 'cancelled' | 'skipped'

export interface HistoryStatement {
  sql: string
  status: HistoryStatementStatus
  error?: string
}

export interface HistoryOutcome {
  success: boolean
  status: HistoryStatus
  statements?: HistoryStatement[]
}

interface BatchLike {
  sql: string
  ok?: boolean
  status?: string
  error?: string
}

const STMT_SQL_MAX = 1000

export function historyStatements(batches?: BatchLike[] | null): HistoryStatement[] | undefined {
  if (!batches || !batches.length) return undefined
  return batches.map(b => ({
    sql: String(b.sql ?? '').slice(0, STMT_SQL_MAX),
    status: (b.status === 'error' || b.status === 'cancelled' || b.status === 'skipped'
      ? b.status
      : b.ok === false ? 'error' : 'ok') as HistoryStatementStatus,
    ...(b.error ? { error: b.error } : {})
  }))
}

/**
 * 由逐条结果汇总整体状态：
 * 任一条 cancelled/skipped（或整体 stopped/partial）→ cancelled；
 * 否则任一条 error 或整体 error → failed；其余 success。
 * 取消优先于失败：停止后未执行的语句不能把整体说成失败或成功。
 */
export function deriveHistoryOutcome(input: {
  batches?: BatchLike[] | null
  stopped?: boolean
  partial?: boolean
  error?: string
}): HistoryOutcome {
  const statements = historyStatements(input.batches)
  const has = (s: HistoryStatementStatus) => !!statements?.some(x => x.status === s)
  let status: HistoryStatus = 'success'
  if (input.stopped || input.partial || has('cancelled') || has('skipped')) status = 'cancelled'
  else if (input.error || has('error')) status = 'failed'
  return { success: status === 'success', status, statements }
}

/** 读一条历史记录的整体状态（兼容无 status 的旧记录） */
export function historyStatusOf(entry: {
  success: boolean
  status?: string
  error?: string
}): HistoryStatus {
  if (entry.status === 'success' || entry.status === 'failed' || entry.status === 'cancelled') {
    return entry.status
  }
  return entry.success ? 'success' : 'failed'
}
