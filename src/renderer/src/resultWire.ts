import type { QueryResult } from '@shared/types'
import { columnarRowCount } from '@shared/resultWire'

/**
 * 列式结果 → QueryResult（渲染层接收端）。
 *
 * 主进程传来的结果集是列式的（columns + cols[列][行]，见 shared/resultWire.ts）。
 * 这里还原成界面熟悉的 QueryResult：
 *   - 行数不超过 EAGER_ROWS：直接物化成普通对象数组（小结果集没必要绕代理）；
 *   - 行数更多：rows 是「惰性数组」—— 读第 i 行 / 切片某段时才构造那一行的对象并缓存。
 *     查询结果分页（默认 1000 行/页）与虚拟滚动只碰可见窗口，因此 5 万行结果
 *     也只会真正构造当前页那 1000 个行对象；`slice` 还会返回同样惰性的子视图，
 *     不复制底层列数据。
 */

/** 物化阈值：不超过这个行数的结果直接生成对象数组 */
const EAGER_ROWS = 300

/** 列式数据 → 普通行对象数组（一次性全部物化） */
export function materializeRows(columns: string[], cols: any[][], offset = 0, count?: number): Record<string, any>[] {
  const n = count ?? columnarRowCount({ cols })
  const out: Record<string, any>[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const row: Record<string, any> = {}
    for (let c = 0; c < columns.length; c++) row[columns[c]] = cols[c][offset + i]
    out[i] = row
  }
  return out
}

/**
 * 惰性行数组：代理一个稀疏数组，访问到下标 i 时才从列数据构造第 i 行并写回代理目标。
 * 支持 Array 的常规操作（length / 下标 / 迭代 / map / forEach / filter / slice / JSON 等）；
 * slice 返回同源的惰性子视图，不触发物化。
 */
function lazyRows(columns: string[], cols: any[][], offset: number, count: number): Record<string, any>[] {
  const target: Record<string, any>[] = new Array(count)
  const build = (i: number): Record<string, any> => {
    const row: Record<string, any> = {}
    for (let c = 0; c < columns.length; c++) row[columns[c]] = cols[c][offset + i]
    return row
  }
  const getRow = (i: number): Record<string, any> => {
    let r = target[i]
    if (r === undefined) { r = build(i); target[i] = r }
    return r
  }
  /** 合法下标（0 ≤ i < count）返回数字，否则 -1 */
  const idx = (k: PropertyKey): number => {
    if (typeof k !== 'string') return -1
    const i = Number(k)
    return Number.isInteger(i) && i >= 0 && i < count ? i : -1
  }
  return new Proxy(target, {
    get(t, k, recv) {
      if (k === 'slice') {
        return (a?: number, b?: number): Record<string, any>[] => {
          const s = Math.max(0, Math.min(count, a === undefined ? 0 : a < 0 ? count + a : a))
          const e = Math.max(s, Math.min(count, b === undefined ? count : b < 0 ? count + b : b))
          return lazyRows(columns, cols, offset + s, e - s)
        }
      }
      const i = idx(k)
      if (i >= 0) return getRow(i)
      return Reflect.get(t, k, recv)
    },
    has(t, k) {
      return idx(k) >= 0 || Reflect.has(t, k)
    },
    ownKeys(_t) {
      const keys: string[] = new Array(count + 1)
      for (let i = 0; i < count; i++) keys[i] = String(i)
      keys[count] = 'length'
      return keys
    },
    getOwnPropertyDescriptor(t, k) {
      const i = idx(k)
      if (i >= 0) {
        if (Object.prototype.hasOwnProperty.call(t, i)) return Reflect.getOwnPropertyDescriptor(t, i)
        // 还没物化的下标：报成可枚举的取值器，Object.assign / 展开 等读值时照常触发物化
        return { get: () => getRow(i), enumerable: true, configurable: true }
      }
      return Reflect.getOwnPropertyDescriptor(t, k)
    }
  })
}

/** 把线上结果还原成界面使用的 QueryResult（未打包的对象原样返回） */
export function adoptResult<T = QueryResult>(wire: any): T {
  if (!wire || typeof wire !== 'object' || Array.isArray(wire)) return wire as T
  // 没带 columnar 标记（本就不是结果对象，或旧格式已带 rows）就原样交回
  if (wire.columnar !== true) {
    if (Array.isArray(wire.resultSets)) {
      return { ...wire, resultSets: wire.resultSets.map((s: any) => ({ sql: s.sql, result: adoptResult(s.result) })) } as T
    }
    return wire as T
  }
  const { cols, columnar: _c, resultSets, ...rest } = wire
  const out: any = { ...rest }
  const columns: string[] = Array.isArray(rest.columns) ? rest.columns : []
  const n = columnarRowCount(wire)
  if (n > 0 && columns.length) {
    out.rows = n <= EAGER_ROWS ? materializeRows(columns, cols, 0, n) : lazyRows(columns, cols, 0, n)
  } else {
    out.rows = []
  }
  if (Array.isArray(resultSets)) {
    out.resultSets = resultSets.map((s: any) => ({ sql: s.sql, result: adoptResult(s.result) }))
  }
  return out as T
}
