/**
 * 低优先级体验项第 3 / 11 / 12 项的纯逻辑（可单测）：
 * - 窄列结果集铺满容器（手动列宽不被破坏）
 * - 新行 Tab 连续下一列的落点、暂存计数口径
 * - 更新检查当前版本显示（不闪假旧号）
 */

/**
 * 列宽总和小于容器可用宽时铺满：
 * - 手动拉过的列保持原宽（记忆不被铺满改写），其余列按原宽比例分摊多余空间；
 * - 全部列都手动过时只让末列弹性吸收（仍铺满）；
 * - 总和已 ≥ 容器（宽表）或容器宽未知时原样返回（同一引用，横向滚动不变）。
 * 只算展示宽，不写回手动列宽记忆。
 */
export function stretchColumnWidths(
  columns: string[],
  widths: Record<string, number>,
  manualCols: ReadonlySet<string>,
  available: number
): Record<string, number> {
  if (!columns.length || !(available > 0)) return widths
  const wOf = (c: string) => widths[c] ?? 120
  const sum = columns.reduce((a, c) => a + wOf(c), 0)
  if (sum >= available) return widths
  let flex = columns.filter(c => !manualCols.has(c))
  if (!flex.length) flex = [columns[columns.length - 1]]
  const flexSum = flex.reduce((a, c) => a + wOf(c), 0)
  const flexAvail = available - (sum - flexSum)
  if (flexAvail <= flexSum) return widths
  const out: Record<string, number> = { ...widths }
  let assigned = 0
  flex.forEach((c, i) => {
    if (i === flex.length - 1) {
      out[c] = flexAvail - assigned // 末个弹性列吃掉取整余数，总和精确等于容器宽
    } else {
      out[c] = Math.round((wOf(c) * flexAvail) / flexSum)
      assigned += out[c]
    }
  })
  return out
}

/**
 * 暂存计数口径（编辑中与回车后一致，不重复计数）：
 * 基础数 = 待应用单元格 + 新增行 + 删除行；
 * 正在编辑且改过原文时，只有当这一格还没被基础数算进去才 +1 ——
 * 新增行本身已按行计 1、已暂存的单元格已按格计 1，编辑中再加就是双计
 * （此前新行编辑中显示 2 处、回车后变 1 处）。
 */
export function stagedDisplayCount(args: {
  pendingKeys: ReadonlySet<string> | readonly string[]
  newRows: readonly number[]
  delRows: readonly number[]
  editing: { row: number; col: string } | null
  editingDirty: boolean
}): number {
  const pendingKeys: ReadonlySet<string> = args.pendingKeys instanceof Set ? args.pendingKeys : new Set(args.pendingKeys)
  const base = pendingKeys.size + args.newRows.length + args.delRows.length
  if (!args.editingDirty || !args.editing) return base
  const { row, col } = args.editing
  const alreadyCounted = args.newRows.includes(row) || args.delRows.includes(row)
    || pendingKeys.has(`${row}:${col}`)
  return alreadyCounted ? base : base + 1
}

/**
 * 新行编辑 Tab / Shift+Tab 的下一落点：
 * 同行下一列 / 上一列；末列 Tab 去下一条新增行首列、首列 Shift+Tab 去上一条新增行末列；
 * 没有可去之处返回 null（提交后退出编辑，不跳到「添加记录」按钮、不自动加行）。
 */
export function nextNewRowEditTarget(
  columns: string[],
  col: string,
  dir: 1 | -1,
  newRows: readonly number[],
  row: number
): { row: number; col: string } | null {
  const ci = columns.indexOf(col)
  if (ci < 0 || !columns.length) return null
  const next = ci + dir
  if (next >= 0 && next < columns.length) return { row, col: columns[next] }
  const sorted = [...newRows].sort((a, b) => a - b)
  if (dir > 0) {
    const below = sorted.find(r => r > row)
    return below == null ? null : { row: below, col: columns[0] }
  }
  const above = [...sorted].reverse().find(r => r < row)
  return above == null ? null : { row: above, col: columns[columns.length - 1] }
}

/**
 * 更新检查「当前版本」显示值：优先检查结果里的真实版本，
 * 其次主进程 app.getVersion() 提前取到的真实版本；都还没有时返回空串
 * （界面显示占位符），绝不拿写死的旧版本号顶替——此前检查中先闪 1.0.0 再变真实版本。
 */
export function currentVersionDisplay(
  checkedCurrent: string | null | undefined,
  fetchedVersion: string | null | undefined
): string {
  return (checkedCurrent || '').trim() || (fetchedVersion || '').trim()
}
