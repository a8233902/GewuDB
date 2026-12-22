/**
 * 性能渲染层共享纯函数（对象树上限 / 网格列窗口 / 标签 LRU / 补全排名）。
 * 抽到 shared 是为了能被 tests/ 直接回归：这些逻辑一旦写错，
 * 表现是「对象找不到 / 列错位 / 标签状态丢 / 补全顺序乱」，都很难靠肉眼发现。
 */

/* —— 对象树分类上限 ——
 * 一个分类（表/视图/键…）展开时最多先渲染这么多叶子行，超出部分用
 * 「显示更多」逐段放开。20k 张表的库以前一次渲染 20k 行 DOM（每行图标+标签），
 * 展开/搜索一帧就要几百毫秒；上限后首帧恒定 ~200 行。
 * 搜索时上限更小：搜索会同时展开多个连接/库/分类，每类 200 行叠起来仍是几千行。 */
export const TREE_CAT_CAP = 200
export const TREE_SEARCH_CAP = 100
/** 点一次「显示更多」放开的行数 */
export const TREE_CAT_STEP = 500
/** 搜索防抖：停手这么久才真正过滤整棵树（输入框本身即时回显） */
export const TREE_SEARCH_DEBOUNCE_MS = 150

/**
 * 某分类当前应渲染的叶子数。
 * extra = 用户点「显示更多」累计放开的行数（按分类 key 记）；
 * mustIncludeIndex = 必须可见的那一行下标（正在重命名 / 当前选中），
 * 它在上限之外时把窗口撑到包含它，避免编辑中的行被上限吞掉。
 */
export function treeShownCount(total: number, searching: boolean, extra: number, mustIncludeIndex = -1): number {
  const base = searching ? TREE_SEARCH_CAP : TREE_CAT_CAP
  let shown = Math.min(total, base + Math.max(0, extra))
  if (mustIncludeIndex >= shown && mustIncludeIndex < total) shown = mustIncludeIndex + 1
  return shown
}

/* —— 网格列虚拟化 ——
 * offsets 是列左边缘的前缀和（length = 列数 + 1，offsets[0] 为行号列宽或 0，
 * offsets[i+1] - offsets[i] 为第 i 列宽）。按 scrollLeft + 视口宽算出要渲染的
 * 列区间 [start, end)，左右用等宽占位格撑住总宽，横向滚动条长度不变。 */
export type ColumnWindow = { start: number; end: number; leftPad: number; rightPad: number }

export function columnWindow(
  offsets: number[],
  scrollLeft: number,
  viewportW: number,
  overscanPx = 600
): ColumnWindow {
  const n = Math.max(0, offsets.length - 1)
  if (!n) return { start: 0, end: 0, leftPad: 0, rightPad: 0 }
  const totalW = offsets[n]
  const lo = Math.max(0, scrollLeft - overscanPx)
  const hi = scrollLeft + Math.max(0, viewportW) + overscanPx
  // start：最后一个左边缘 <= lo 的列（二分，offsets 单调不减）
  let a = 0, b = n
  while (a < b) {
    const mid = (a + b + 1) >> 1
    if (offsets[mid] <= lo) a = mid; else b = mid - 1
  }
  const start = Math.min(a, n - 1)
  // end：第一个左边缘 >= hi 的列（不含），至少 start+1
  a = start; b = n
  while (a < b) {
    const mid = (a + b) >> 1
    if (offsets[mid] >= hi) b = mid; else a = mid + 1
  }
  const end = Math.max(start + 1, Math.min(n, a))
  return {
    start,
    end,
    leftPad: offsets[start] - offsets[0],
    rightPad: totalW - offsets[end]
  }
}

/* —— 标签 keep-alive LRU ——
 * 默认只挂载最近 9 个重型标签（此前 20：每个挂载标签都是一整套编辑器+网格 DOM，
 * 主题/语言切换、全局状态变化都要连带重渲染）。localStorage
 * `gewudb.tabKeepAlive` 可配置：0 = 不限制（旧语义保留），正数夹到 1–30，
 * 缺失/非法回退默认 9。 */
export const KEEP_ALIVE_DEFAULT = 9
export const KEEP_ALIVE_MAX = 30

export function keepAliveLimit(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === '') return KEEP_ALIVE_DEFAULT
  const v = Number(raw)
  if (!Number.isFinite(v)) return KEEP_ALIVE_DEFAULT
  if (v <= 0) return 0
  return Math.max(1, Math.min(KEEP_ALIVE_MAX, Math.floor(v)))
}

/**
 * LRU 触摸：剪掉已关闭的标签、把当前标签移到队尾、按上限截断。
 * 此前只在 activeTab 变化时修剪，关掉的标签 id 会一直占着名额，
 * 导致实际挂载数比上限还少、切回时无谓重建。
 * limit <= 0 表示不限制（全部保留）。
 */
export function lruTouch(prev: string[], tabIds: string[], active: string | null, limit: number): string[] {
  const alive = new Set(tabIds)
  const next = prev.filter(id => alive.has(id) && id !== active)
  if (active && alive.has(active)) next.push(active)
  // 新开但还没被激活过的标签不在 LRU 里：由调用方把 active 视为已挂载，
  // 这里不补齐，避免一次打开很多标签时把旧标签全顶掉。
  return limit > 0 ? next.slice(-limit) : next
}

/* —— 补全排名 + validFor ——
 * 排名语义与此前一致：label 前缀命中 > label 包含 > detail（注释）包含，
 * 组内按 boost 降序，截断到 limit。区别只在性能：
 * label/detail 的小写形式按对象身份缓存（WeakMap），候选池本身也被调用方
 * 缓存后，敲键不再为几万张表重建选项对象 + 反复 toLowerCase。 */
export type RankOption = { label: string; detail?: string; boost?: number }

const lowerCache = new WeakMap<RankOption, { l: string; d?: string }>()
function lowerLabel(o: RankOption): string {
  let hit = lowerCache.get(o)
  if (!hit) { hit = { l: o.label.toLowerCase() }; lowerCache.set(o, hit) }
  return hit.l
}
function lowerDetail(o: RankOption): string {
  const hit = lowerCache.get(o)!
  // detail 小写懒算：label 已命中的候选（绝大多数）不用为注释串付 toLowerCase
  if (hit.d === undefined) hit.d = (o.detail || '').toLowerCase()
  return hit.d
}

export function rankOptions<T extends RankOption>(opts: T[], typed: string, limit: number): T[] {
  const byBoost = (x: T, y: T) => (y.boost || 0) - (x.boost || 0)
  const q = typed.toLowerCase()
  if (!q) return [...opts].sort(byBoost).slice(0, limit)
  const head: T[] = [], mid: T[] = [], byDetail: T[] = []
  // 桶内若已按 boost 非递增（候选池常态：同类 boost 相同、字段在表名前），跳过排序
  let headSorted = true, midSorted = true, detailSorted = true
  const push = (bucket: T[], o: T): boolean => {
    const ordered = !bucket.length || (bucket[bucket.length - 1].boost || 0) >= (o.boost || 0)
    bucket.push(o)
    return ordered
  }
  for (const o of opts) {
    const l = lowerLabel(o)
    if (l.startsWith(q)) headSorted = push(head, o) && headSorted
    else if (l.includes(q)) midSorted = push(mid, o) && midSorted
    else if (lowerDetail(o).includes(q)) detailSorted = push(byDetail, o) && detailSorted
  }
  if (!headSorted) head.sort(byBoost)
  if (!midSorted) mid.sort(byBoost)
  if (!detailSorted) byDetail.sort(byBoost)
  return [...head, ...mid, ...byDetail].slice(0, limit)
}

/**
 * CodeMirror validFor：已输入部分全是标识符字符时，结果可由 CM 在本地
 * 继续过滤，不必每个键击都重跑补全源（此前每键都全量重建候选池）。
 * 含中文等非标识符字符时是「按注释搜」模式，CM 的本地过滤只看 label、
 * 会把注释命中的候选滤掉，所以那种情况不给 validFor，仍逐键重查。
 * 注意：validFor 与 filter:false 不能同时给（CM 文档明示），调用方二选一。
 */
export const COMPLETION_VALID_FOR = /^[\w$-]*$/
export function completionValidFor(typed: string): boolean {
  return COMPLETION_VALID_FOR.test(typed)
}
/**
 * validFor 的有效期守卫：本地过滤最多撑 2 个新字符就重查补全源。
 * 候选池有上限（1000），超大库里靠后的表在短前缀时进不了池子；
 * 若一直本地过滤，敲全表名也补不出来。每 3 个字符重查一次，
 * 池子按更长前缀刷新，准确性与此前逐键重查一致，源调用降到约 1/3。
 * 退格（text 不再以 initial 开头）同样重查，让池子重新放宽。
 */
export function completionStillValid(initial: string, text: string): boolean {
  return COMPLETION_VALID_FOR.test(text)
    && text.length <= initial.length + 2
    && text.toLowerCase().startsWith(initial.toLowerCase())
}
/** validFor 模式下一次给 CM 的候选池大小（本地过滤的素材；渲染仍由 maxRenderedOptions 封顶） */
export const COMPLETION_POOL_LIMIT = 1000
/** 非 validFor（注释搜索）模式的候选上限，与此前一致 */
export const COMPLETION_RANK_LIMIT = 60

/* —— 对象树过滤小写缓存（P3）——
 * 搜索时 hit() 对每个连接/库/对象名反复 toLowerCase，同一名字一帧内被
 * connHasHit/dbLeafHit/分类过滤问多次、每帧重问。按字符串缓存小写形式，
 * 上限封顶整表清空（名字集合有限，清掉重建成本低）。 */
const lowerStringCache = new Map<string, string>()
export function lowerCached(s: string): string {
  let v = lowerStringCache.get(s)
  if (v === undefined) {
    if (lowerStringCache.size > 20000) lowerStringCache.clear()
    v = s.toLowerCase()
    lowerStringCache.set(s, v)
  }
  return v
}
