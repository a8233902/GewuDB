import type { QueryResult } from './types'
import { dedupeColumnNames, unionColumns } from './batchM'

/**
 * 列式结果线上格式（主进程 → 渲染进程 IPC）。
 *
 * 背景：大结果集（5 万行 × 12 列）按「逐行对象」过 IPC 时，每行都要重复 12 个键名，
 * 结构化克隆 + 渲染层跨 contextBridge 拷贝要构建 5 万个对象；实测本地 SQLite 5 万行
 * 光「主进程 → 渲染层」这一段就占 280ms（总耗时的 44%）。
 *
 * 现在主进程出口把行拍平成「列名 + 列值数组」（cols[列][行]）：
 *   - 键名只传一次，值数组是扁平的原语序列，IPC 序列化体量小、拷贝快；
 *   - 渲染层收到后不急着还原 5 万个行对象 —— QueryResult.rows 用惰性数组代理，
 *     分页 / 虚拟滚动访问到哪一行才物化哪一行（见 renderer/src/resultWire.ts）。
 *
 * 兼容：没有行数据或结构不规整时原样返回（packResult 幂等且对非结果对象透明）。
 */
export interface ColumnarResult extends Omit<QueryResult, 'rows' | 'resultSets'> {
  /** 列式行数据：cols[i] 是第 i 列（对应 columns[i]）的值数组；没有行数据时缺省 */
  cols?: any[][]
  /** 已按列式打包的标记（渲染层据此决定走 adoptResult） */
  columnar?: true
  resultSets?: Array<{ sql: string; result: ColumnarResult }>
}

/** QueryResult → 列式线上格式。行按 columns 顺序拍平；多结果集递归处理。 */
export function packResult(r: QueryResult): any {
  if (!r || typeof r !== 'object') return r
  const anyR = r as any
  // 不是结果集对象（没有 rows / resultSets / columns 数组）就原样返回，避免误伤
  if (!Array.isArray(anyR.columns)) {
    if (Array.isArray(anyR.resultSets)) {
      return { ...anyR, resultSets: anyR.resultSets.map((s: any) => ({ sql: s.sql, result: packResult(s.result) })) }
    }
    return r
  }
  const src: any[] = Array.isArray(anyR.rows) ? anyR.rows : []
  // M11/F-14：异构行多出的键补进列集、重名列加后缀，拍平不再静默丢列；
  // 先对原列头去重再算差集，避免旧结果（列头未去重）被再补一次后缀生出幽灵列。
  const baseColumns: string[] = dedupeColumnNames(anyR.columns)
  const extra = unionColumns(src).filter(c => !baseColumns.includes(c))
  const rawColumns: string[] = [...baseColumns, ...extra]
  const columns: string[] = dedupeColumnNames(rawColumns)
  const { rows, resultSets, ...rest } = anyR
  const out: ColumnarResult = { ...rest, columns, columnar: true }
  const n = src.length
  if (n > 0 && columns.length > 0) {
    const cols: any[][] = new Array(columns.length)
    for (let c = 0; c < columns.length; c++) cols[c] = new Array(n)
    for (let i = 0; i < n; i++) {
      const row = src[i]
      if (row === null || row === undefined) {
        for (let c = 0; c < columns.length; c++) cols[c][i] = null
        continue
      }
      for (let c = 0; c < columns.length; c++) cols[c][i] = row[rawColumns[c]]
    }
    out.cols = cols
  }
  if (Array.isArray(resultSets)) {
    out.resultSets = resultSets.map((s: any) => ({ sql: s.sql, result: packResult(s.result) }))
  }
  return out
}

/** 列式数据拍平后的行数（0 表示没有列式数据） */
export function columnarRowCount(w: any): number {
  const cols = w && w.cols
  if (!Array.isArray(cols) || !cols.length || !Array.isArray(cols[0])) return 0
  return cols[0].length
}
