/**
 * 刷新一致性工具（对象树 / 表属性 / 结构同步校验共用）。
 *
 * 背景：新建表后「表列表正确、对象树显旧表，稍后自行刷新」——
 * 1) 树刷新此前只重读「已展开分类」的库，分类收起 / 库已打开但未展开时
 *    tree 缓存停在旧值，侧栏搜索过滤的正是这份缓存，于是搜不到新表、
 *    还能搜到已删表，直到下一次恰好展开分类的刷新才收敛；
 * 2) 多趟刷新并发时没有先后保护，DDL 前发起、被主进程 30s 结构缓存
 *    喂了旧数据的那趟若后到，会把 DDL 后刷新写好的新列表覆盖回去。
 * 这里把「刷新要覆盖哪些库」与「同 key 只认最后一趟」抽成纯逻辑，
 * 供侧栏 / 对象列表 / 查询补全共用同一把序号锁。
 */

/** 同 key 并发拉取只认最后发起的一趟：旧趟后到不许覆盖新结果 */
export class LatestOnly {
  private seq = new Map<string, number>()
  private counter = 0

  /** 发起一趟拉取，返回本趟序号 */
  begin(key: string): number {
    const n = ++this.counter
    this.seq.set(key, n)
    return n
  }

  /** 本趟是否仍是该 key 最新的一趟（不是则结果作废） */
  isLatest(key: string, n: number): boolean {
    return this.seq.get(key) === n
  }

  /** 断开/删除连接时作废该连接全部在途拉取，避免清完缓存又被旧趟写回 */
  invalidatePrefix(prefix: string): void {
    for (const k of [...this.seq.keys()]) if (k.startsWith(prefix)) this.seq.delete(k)
  }
}

/** 对象树缓存（tree: connId::db）写入的全局序号锁，跨组件共用 */
export const treeFetchSeq = new LatestOnly()

export type TreeDbRef = { connId: string; db: string }

/**
 * 一趟树刷新要重读对象列表的库集合：
 * - 已有 tree 缓存的库（搜索过滤、收起的分类都读这份缓存，必须跟上 DDL）；
 * - 已打开且展开了分类的库（哪怕上次拉取失败没留下缓存）；
 * - 搜索进行中时全部已打开的库（搜索结果要与表列表一致）。
 * 未连接的连接跳过；从未拉取、未打开的库不预拉（保持点小三角才加载）。
 */
export function treeDbsToRefresh(input: {
  cachedKeys: string[]
  openedDbs: string[]
  expanded: Iterable<string>
  connectedIds: string[]
  searching: boolean
}): TreeDbRef[] {
  const connected = new Set(input.connectedIds)
  const expanded = [...input.expanded]
  const out = new Map<string, TreeDbRef>()
  const add = (connId: string, db: string) => {
    if (!connId || !db || !connected.has(connId)) return
    out.set(`${connId}::${db}`, { connId, db })
  }
  for (const key of input.cachedKeys) {
    const [connId, ...rest] = key.split('::')
    add(connId, rest.join('::'))
  }
  for (const key of input.openedDbs) {
    const [connId, ...rest] = key.split('::')
    const db = rest.join('::')
    if (input.searching || expanded.some(k => k.startsWith(`cat::${connId}::${db}::`))) add(connId, db)
  }
  return [...out.values()]
}

/** 结构同步第 1 步校验：返回错误类别，null = 可比对（文案由调用方走 i18n） */
export function syncSelectionError(sel: {
  sourceConn: string; sourceDb: string; targetConn: string; targetDb: string
}): 'missing' | 'same' | null {
  if (!sel.sourceConn || !sel.sourceDb || !sel.targetConn || !sel.targetDb) return 'missing'
  if (sel.sourceConn === sel.targetConn && sel.sourceDb === sel.targetDb) return 'same'
  return null
}
