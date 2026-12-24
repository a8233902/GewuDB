/**
 * 网格在线编辑回写计划（纯函数，可测）。
 *
 * 关键：定位行必须用编辑前的原始主键值（sourceRows），不能用暂存后的
 * 本地行——改的正是主键列时，用新值做 WHERE 永远定位不到原行，
 * 更新 0 行被判失败、刷新后数据还原（爸爸反馈的「更改数据异常」）。
 * 同一行多格合并成一条 UPDATE，避免先改主键后其余格子定位失效。
 */
export interface PendingCell { row: number; col: string; value: any }
export interface RowUpdatePlan {
  row: number
  key: Record<string, any>
  values: Record<string, any>
  cells: PendingCell[]
}

export function planRowUpdates(
  cells: PendingCell[],
  sourceRows: Array<Record<string, any> | undefined>,
  pks: string[],
  skipRows: ReadonlySet<number> = new Set()
): RowUpdatePlan[] {
  const byRow = new Map<number, RowUpdatePlan>()
  for (const c of cells) {
    if (skipRows.has(c.row)) continue
    let plan = byRow.get(c.row)
    if (!plan) {
      const key: Record<string, any> = {}
      for (const k of pks) key[k] = sourceRows[c.row]?.[k]
      plan = { row: c.row, key, values: {}, cells: [] }
      byRow.set(c.row, plan)
    }
    plan.values[c.col] = c.value
    plan.cells.push(c)
  }
  return [...byRow.values()]
}

export interface EditTarget { row: number; col: string }

/** 单元格当前值是否与将要填入的值相同（null/空串互认，数字与字符串按文本比） */
export function sameCellValue(raw: any, value: any): boolean {
  if (raw === null || raw === undefined) return value === null || value === ''
  if (value === null) return false
  return (typeof raw === 'object' ? JSON.stringify(raw) : String(raw)) === String(value)
}

/**
 * 选区批量填值：键盘输入从「只改活动格」扩成「改所有选中的格」。
 * 去重、跳过已删/越界行，并挑出值真正会变的格（避免把原值相同的格也标成暂存）。
 */
export function batchFillCells(
  targets: EditTarget[],
  value: any,
  read: (row: number, col: string) => any,
  skipRow: (row: number) => boolean
): EditTarget[] {
  const seen = new Set<string>()
  const out: EditTarget[] = []
  for (const t of targets) {
    if (t.row < 0 || skipRow(t.row)) continue
    const k = `${t.row}\u0000${t.col}`
    if (seen.has(k)) continue
    seen.add(k)
    if (sameCellValue(read(t.row, t.col), value)) continue
    out.push({ row: t.row, col: t.col })
  }
  return out
}

/**
 * 提交结果原地合并（纯函数，可测）：提交后不整表重取、不卸载网格。
 *
 * 此前应用成功一律整段 SQL 重跑 / 整页重拉：查询页先把结果置空卸载网格、
 * 表数据页新 rows 触发网格清选中，整个数据框闪一下（DBX 提交后原地更新
 * 已保存行、保持挂载/滚动/选中）。这里按每行实际成败拼出提交后的行集：
 * - 修改成功：本地暂存值即新值，原地保留；
 * - 删除成功：行原地移除；删除失败：行保留（去掉待删标记由调用方清暂存）；
 * - 新增成功：行原地保留，但自增/默认值由数据库生成、本地不知道，
 *   needsRefresh 标记调用方走无缝刷新（旧数据保留到新数据就绪再替换）；
 * - 新增失败：本地暂存行移除；修改失败：失败格回滚到编辑前原值。
 * indexMap 给出旧行号 → 新行号（被移除为 null），调用方据此平移选中/活动格。
 */
export interface CommitOutcome {
  /** 成功插入的暂存行号 */
  insertedRows?: ReadonlySet<number>
  /** 插入失败的暂存行号 */
  failedInsertRows?: ReadonlySet<number>
  /** 成功删除的行号 */
  deletedRows?: ReadonlySet<number>
  /** 更新失败的单元格（回滚到 sourceRows 原值） */
  failedCells?: PendingCell[]
}
export interface CommittedRows {
  rows: Array<Record<string, any>>
  indexMap: Map<number, number | null>
  /** 总行数增量（成功新增 − 成功删除），底栏/分页总数原地修正 */
  totalDelta: number
  /** 有成功新增时需要无缝刷新补齐数据库生成值；纯修改/删除不需要 */
  needsRefresh: boolean
}

export function applyCommitOutcome(
  effectiveRows: Array<Record<string, any>>,
  sourceRows: Array<Record<string, any> | undefined>,
  outcome: CommitOutcome
): CommittedRows {
  const inserted = outcome.insertedRows || new Set<number>()
  const failedInsert = outcome.failedInsertRows || new Set<number>()
  const deleted = outcome.deletedRows || new Set<number>()
  const revert = new Map<number, Record<string, any>>()
  for (const c of outcome.failedCells || []) {
    const patch = revert.get(c.row) || {}
    patch[c.col] = sourceRows[c.row]?.[c.col]
    revert.set(c.row, patch)
  }
  const rows: Array<Record<string, any>> = []
  const indexMap = new Map<number, number | null>()
  effectiveRows.forEach((r, i) => {
    if (deleted.has(i) || failedInsert.has(i)) { indexMap.set(i, null); return }
    indexMap.set(i, rows.length)
    const patch = revert.get(i)
    rows.push(patch ? { ...r, ...patch } : r)
  })
  return {
    rows,
    indexMap,
    totalDelta: inserted.size - deleted.size,
    needsRefresh: inserted.size > 0
  }
}

/**
 * CHAR/VARCHAR 的字符长度上限（取不到返回 null）。
 * 非严格模式 MySQL（如开发库 sql_mode 无 STRICT_TRANS_TABLES）遇到超长值会静默截断：
 * 把 id 多打一位再应用，UPDATE 影响 1 行、界面报「已应用」，刷新后却变回原值。
 * 必须在提交前按列定义拦下来，不能指望数据库报错。
 */
export function charMaxLength(type: string | undefined): number | null {
  const m = /^(?:VAR)?CHAR\(\s*(\d+)\s*\)/i.exec(String(type || '').trim())
  return m ? Number(m[1]) : null
}

/** 标准文本 UUID 的长度（8-4-4-4-12，含 4 个连字符） */
export const UUID_TEXT_LENGTH = 36

/**
 * 判定某列能否存文本 UUID，以及存成什么形态：
 * - full：标准 36 位带连字符
 * - compact：CHAR/VARCHAR 长度 32–35，去掉连字符存 32 位十六进制
 * - skip：自增 / 数值 / 布尔 / 枚举 / 二进制列，或字符长度 < 32（连 32 位都放不下）
 * 非严格模式下超长会静默截断，必须在这里先拦，和 charMaxLength 是同一套思路。
 */
export function uuidColumnFit(
  type: string | undefined,
  flags: { autoIncrement?: boolean; objectId?: boolean } = {}
): 'full' | 'compact' | 'skip' {
  if (flags.autoIncrement || flags.objectId) return 'skip'
  const t = String(type || '').trim()
  if (/^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|SERIAL|YEAR|DECIMAL|NUMERIC|DEC|FIXED|FLOAT|DOUBLE|REAL|BIT|NUMBER|MONEY|SMALLMONEY|BOOL|BOOLEAN|ENUM|SET)\b/i.test(t)) return 'skip'
  if (/^(?:BINARY|VARBINARY|TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB|BYTEA)\b/i.test(t)) return 'skip'
  const max = charMaxLength(t)
  if (max != null && max < 32) return 'skip'
  if (max != null && max < UUID_TEXT_LENGTH) return 'compact'
  return 'full'
}

/**
 * 提交后选中行平移：原行还在就跟到新行号；原行被删/新增失败被移除时
 * 落到其后第一行存活行，没有则落到最后一行，行集为空返回 null。
 */
export function nearestCommittedIndex(
  indexMap: Map<number, number | null>,
  index: number,
  rowCount: number
): number | null {
  if (rowCount <= 0) return null
  const mapped = indexMap.get(index)
  if (mapped != null) return mapped
  for (let i = index + 1; ; i++) {
    if (!indexMap.has(i)) break
    const m = indexMap.get(i)
    if (m != null) return m
  }
  return rowCount - 1
}

/**
 * 手动列宽记忆键：连接/库/表 + 列集。
 * 应用后整表重跑会卸载网格，列宽只存组件 state 就会还原；
 * 按此键存模块级缓存，重挂载后恢复爸爸拉长的列宽。
 */
export function gridWidthCacheKey(
  ctx: { connId?: string; database?: string; table?: string } | undefined,
  tableName: string | undefined,
  baseColumns: string[]
): string {
  const scope = ctx?.table
    ? `${ctx.connId || ''}\u0000${ctx.database || ''}\u0000${ctx.table}`
    : (tableName || 'result')
  return `${scope}\u0001${baseColumns.join('\u0000')}`
}
