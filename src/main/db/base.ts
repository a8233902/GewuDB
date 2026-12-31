import type {
  ConnectionConfig, DbObject, TableMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, CheckConstraint, PartitionInfo, DependencyInfo, TableProperties,
  FilterCondition
} from '../../shared/types'
import { bi } from '../../shared/i18n'
import {
  DEFAULT_MAX_ROWS, QUERY_PAGE_SIZE, planQueryPage, finalizePagedResult,
  planQueryCount, clampQueryCount, parseSimpleTableSelect, planDeepQueryPage,
  DEEP_PAGE_OFFSET,
  type PagingDialect, type QueryPagePlan
} from '../../shared/queryPaging'
import { buildFilterTree, treeToSql } from '../../shared/filters'
import { TtlCache, isMutatingText, withTimeout, DISTINCT_TIMEOUT_MS, stableKey } from './perf'
import { dedupeColumnNames, unionColumns, isoWithLocalOffset, ringPush } from '../../shared/batchM'
import { AsyncLocalStorage } from 'node:async_hooks'

/** 查询执行选项：paged = 查询窗口离散分页取一页（offset + limit=每页行数） */
export interface QueryExecOptions { paged?: boolean; offset?: number; limit?: number; timeoutMs?: number; capRows?: boolean; continueOnError?: boolean }

/**
 * 适配器角色（P2-3 连接池放大修复）：
 * - shared：每连接一条，持有元数据池（对象树/分页/DDL/网格 DML/COUNT 借连接），
 *   同时保留自己的会话连接供作业（导入事务/还原 USE 等）使用；
 * - session：每查询标签一条，只持有会话物理连接（事务/USE/#temp/@变量隔离），
 *   元数据通道经 metaPeer 借 shared 的池，不再每标签复制一整套池；
 * - standalone：测试连接/独立使用，行为与旧版一致（会话 + 元数据池齐全）。
 */
export type AdapterRole = 'shared' | 'session' | 'standalone'
export interface AdapterOptions { role?: AdapterRole; metaPeer?: BaseAdapter }

/** COUNT 执行通道：meta = 共享元数据池逐请求借一条连接（多标签并行、库上下文随借随设）；
 *  session = 标签会话串行（依赖 USE/#temp/@变量/未提交事务时必须）。 */
export interface CountOptions {
  lane?: 'meta' | 'session'
  /** 驱动把「只取消这一次 COUNT」的入口注册回来，主进程按标签生成号调用 */
  registerCancel?: (cancel: () => Promise<void> | void) => void
}
export type { QueryPagePlan }

/** 表维护结果：执行的语句 + 数据库回显的结果行（界面直接展示，不再只闪一行提示） */
export type MaintainResult = { sql: string[]; lines: string[] }

/**
 * 归一化排序参数：新调用方给 sorts（多字段），旧调用方给 sort（单字段）。
 * 数组顺序即优先级，生成 `ORDER BY a ASC, b DESC`。
 */
export function sortKeys(opts: { sort?: { field: string; order: 'asc' | 'desc' }; sorts?: { field: string; order: 'asc' | 'desc' }[] }) {
  const list = opts.sorts?.length ? opts.sorts : (opts.sort ? [opts.sort] : [])
  return list.filter(s => s && s.field)
}

/**
 * 是否是无筛选的「裸表浏览」。
 * 只有带筛选条件时才需要精确统计。这里统一判定，避免每个适配器各写一遍。
 */
export function isPlainBrowse(opts: DataQueryOptions): boolean {
  return !opts.conditions?.length && !Object.keys(opts.filters || {}).length && !opts.whereSql?.trim()
}

/** 拼 ` ORDER BY ...`；没有排序键时返回空串 */
export function orderBySql(
  opts: { sort?: { field: string; order: 'asc' | 'desc' }; sorts?: { field: string; order: 'asc' | 'desc' }[] },
  quote: (s: string) => string
): string {
  const keys = sortKeys(opts)
  if (!keys.length) return ''
  return ' ORDER BY ' + keys.map(k => `${quote(k.field)} ${k.order === 'desc' ? 'DESC' : 'ASC'}`).join(', ')
}

/** 所有数据库适配器的统一契约 —— UI 层完全不感知具体数据库 */
export abstract class BaseAdapter {
  /**
   * 查询结果总上限（可由设置下发，默认 100000 与 DBX 一致）。
   * 只约束不可分页语句的单次取回；可分页 SELECT 每页取 pageSize 条替换显示，
   * 翻页范围不受此上限卡（offset 超过上限照常取页）。
   */
  protected maxRowsLimit = DEFAULT_MAX_ROWS
  /** 查询窗口统一超时（毫秒）；0=不限制。只由主进程对用户查询显式传入，作业/元数据不继承。 */
  protected queryTimeoutMs = 0
  /** 服务端离散分页方言；null = 不支持分页（MongoDB / Redis），单页回落总上限截断 */
  protected pagingDialect: PagingDialect | null = null
  /** 最近一次执行的 SQL（供错误定位与 DDL 预览） */
  protected lastSql: string[] = []

  readonly role: AdapterRole
  /** session 角色借用的 shared 适配器（只借元数据池，绝不借会话连接） */
  protected metaPeer: BaseAdapter | null

  constructor(protected cfg: ConnectionConfig, opts?: AdapterOptions) {
    this.role = opts?.role || 'standalone'
    this.metaPeer = opts?.metaPeer || null
  }

  /** shared 适配器被重建时，主进程把存量标签会话的元数据借用指向新池 */
  setMetaPeer(peer: BaseAdapter | null): void { this.metaPeer = peer }

  /** 由主进程在设置变更时下发（0 表示不限制） */
  setMaxRows(n: number): void {
    if (n === 0) { this.maxRowsLimit = Number.MAX_SAFE_INTEGER; return }
    if (Number.isFinite(n) && n > 0) this.maxRowsLimit = Math.floor(n)
  }

  setQueryTimeoutMs(n: number): void {
    const v = Math.floor(Number(n))
    this.queryTimeoutMs = Number.isFinite(v) && v > 0 ? Math.min(v, 86400000) : 0
  }
  protected timeoutOf(opts?: QueryExecOptions): number {
    const v = Math.floor(Number(opts?.timeoutMs))
    return Number.isFinite(v) && v > 0 ? Math.min(v, 86400000) : 0
  }

  /** 记录最近执行的 SQL（M6 环形缓冲，只留 50 条，长会话不无界增长） */
  protected noteSql(sql: string): void { ringPush(this.lastSql, sql, 50) }

  // ——— M14 draining：在途计数 + 断连等待 ———
  private inFlight = 0
  private leases = 0
  private draining = false
  private drainWaiters: Array<() => void> = []
  get busyCount(): number { return this.inFlight + this.leases }
  get isDraining(): boolean { return this.draining }

  private trackAls = new AsyncLocalStorage<boolean>()
  protected async track<T>(fn: () => Promise<T>): Promise<T> {
    // draining 后拒绝新工作，但放行在途工作的嵌套调用（page 内取 tableMeta 等）
    if (this.draining && !this.trackAls.getStore()) throw new Error(bi('连接正在断开，请稍后重试', 'Connection is closing; please retry'))
    this.inFlight++
    try { return await this.trackAls.run(true, fn) } finally {
      this.inFlight--
      if (this.inFlight === 0 && this.leases === 0) { const w = this.drainWaiters; this.drainWaiters = []; w.forEach(f => f()) }
    }
  }

  /**
   * 作业租约：长作业（导入/还原/传输等）批次之间 inFlight 会归零，
   * 没有租约时断连/换适配器会在批次间把连接关掉，下一批撞 closed state
   * （六类作业同根之一）。租约持有期间 drainAndClose 不关闭，
   * 租约上下文内的调用也不被 draining 拒绝。
   */
  async withLease<T>(fn: () => Promise<T>): Promise<T> {
    this.leases++
    try { return await this.trackAls.run(true, fn) } finally {
      this.leases--
      if (this.inFlight === 0 && this.leases === 0) { const w = this.drainWaiters; this.drainWaiters = []; w.forEach(f => f()) }
    }
  }

  /** 标记 draining：拒绝新工作，等在途与作业租约完成后再关闭，不再半路掐断 */
  async drainAndClose(timeoutMs = 15000): Promise<void> {
    this.draining = true
    if (this.leases > 0) {
      // 作业租约不设超时强关：强关正是 closed state / 还原丢表的来源；
      // 作业有终态与取消兜底，租约必然释放。
      await new Promise<void>(res => this.drainWaiters.push(res))
    } else if (this.inFlight > 0) {
      await Promise.race([
        new Promise<void>(res => this.drainWaiters.push(res)),
        new Promise<void>(res => setTimeout(res, timeoutMs))
      ])
    }
    await this.close()
  }

  async page(opts: DataQueryOptions): Promise<DataPageResult> {
    return this.track(() => this.pageFresh(opts))
  }

  abstract connect(): Promise<void>
  abstract close(): Promise<void>
  abstract listDatabases(): Promise<string[]>
  abstract listObjectsFresh(database: string): Promise<DbObject[]>
  abstract tableMetaFresh(database: string, table: string): Promise<TableMeta>
  /**
   * opts.paged=true 表示这次是查询窗口的离散分页取页（offset=(page-1)*limit）：
   * 可分页 SELECT 只取该页并标 hasMore，不可分页语句回落原路径按总上限截断（单页）。
   * 内部调用（元数据/作业/导出）不传 opts，行为与原来一致（按总上限一次取回）。
   */
  abstract queryFresh(sql: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult>
  abstract pageFresh(opts: DataQueryOptions): Promise<DataPageResult>
  abstract insertFresh(database: string, table: string, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
  abstract updateFresh(database: string, table: string, key: RowKey, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
  abstract removeFresh(database: string, table: string, key: RowKey): Promise<{ ok: boolean; message: string }>
  abstract cancel(): Promise<void>

  // ——— 性能层：元数据/计数/建议值缓存与写后失效（子类只实现 *Fresh） ———
  /**
   * 缓存分工：objects/meta/props/distinct/count 各一张表，key 以 \0 分段。
   * 失效策略：
   * - DDL 类方法（建/删/改名/截断/设计器/索引/外键/约束/分区/复制）完成或
   *   部分失败后全清（finally），对象树刷新随之拿到新结构；
   * - DML（网格增删改、批量导入）只清该表的 meta/props/distinct/count，
   *   对象列表的行数估算靠 TTL（30s）收敛，避免每次编辑都重拉对象树；
   * - 查询窗口的写语句（INSERT/CREATE/Redis SET/Mongo insert…）全清；
   * - 外部进程变更最多滞后一个 TTL。刷新按钮无 force 标志（渲染层未改），
   *   故 TTL 刻意取短：结构 30s、属性（含行数/大小）10s、计数 15s。
   * 返回值做 structuredClone，调用方改结果不会污染缓存。
   */
  private objectsCache = new TtlCache<DbObject[]>()
  private metaCache = new TtlCache<TableMeta>()
  private propsCache = new TtlCache<TableProperties>()
  private distinctCache = new TtlCache<string[]>()
  private countCache = new TtlCache<number>()

  /** 各类缓存 TTL（毫秒）；Redis 键变化快，子类覆盖调短 */
  protected metaTtlMs(kind: 'objects' | 'meta' | 'props' | 'distinct' | 'count'): number {
    return kind === 'props' ? 10000 : kind === 'count' ? 15000 : 30000
  }

  /** 子类自有缓存的失效钩子（MySQL 表名索引 / MSSQL 主键 / Redis 扫描续点） */
  protected onMetaInvalidated(): void { /* 默认无 */ }

  /** 全清元数据缓存（DDL / 查询窗口写语句后） */
  invalidateMeta(): void {
    this.objectsCache.clear(); this.metaCache.clear(); this.propsCache.clear()
    this.distinctCache.clear(); this.countCache.clear()
    this.onMetaInvalidated()
  }

  /** 只清某表的数据相关缓存（DML 后） */
  protected invalidateData(database: string, table: string): void {
    const seg = `${database}\0${table}`
    this.metaCache.delete(seg)
    this.propsCache.delete(seg)
    this.distinctCache.deletePrefix(seg + '\0')
    this.countCache.deletePrefix(seg + '\0')
  }

  async listObjects(database: string): Promise<DbObject[]> {
    return this.track(async () => {
      const v = await this.objectsCache.get(database, this.metaTtlMs('objects'), () => this.listObjectsFresh(database))
      return structuredClone(v)
    })
  }

  async tableMeta(database: string, table: string): Promise<TableMeta> {
    return this.track(async () => {
      const v = await this.metaCache.get(`${database}\0${table}`, this.metaTtlMs('meta'), () => this.tableMetaFresh(database, table))
      return structuredClone(v)
    })
  }

  async tableProperties(database: string, table: string): Promise<TableProperties> {
    const v = await this.propsCache.get(`${database}\0${table}`, this.metaTtlMs('props'), () => this.tablePropertiesFresh(database, table))
    return structuredClone(v)
  }

  /**
   * 建议值：缓存 + 超时。超时返回空数组（筛选面板无建议优于挂住），
   * 底层查询在连接池里跑完即弃；各方言另有限流/采样/服务端超时。
   */
  async distinctValues(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const n = Math.max(1, Math.min(1000, Math.floor(limit) || 300))
    const key = `${database}\0${table}\0${column}\0${n}`
    const v = await this.distinctCache.get(key, this.metaTtlMs('distinct'),
      () => withTimeout(this.distinctValuesFresh(database, table, column, n), DISTINCT_TIMEOUT_MS, [] as string[]))
    return [...v]
  }

  /** 筛选计数缓存：翻页时同一筛选只 COUNT 一次（15s 内），DML 后失效 */
  protected cachedCount(database: string, table: string, filterKey: string, loader: () => Promise<number>): Promise<number> {
    return this.countCache.get(`${database}\0${table}\0${stableKey([filterKey])}`, this.metaTtlMs('count'), loader)
  }

  /** 列类型映射（走 tableMeta 缓存；失败回空，筛选退回字符串比较） */
  protected async columnTypesOf(database: string, table: string): Promise<Record<string, string>> {
    try {
      const meta = await this.tableMeta(database, table)
      return Object.fromEntries((meta.columns || []).map(c => [c.name, c.type]))
    } catch { return {} }
  }

  /** 深分页取主键（走 tableMeta 缓存，零额外往返）；失败回落直查 */
  protected async pkForPage(database: string, table: string): Promise<string[]> {
    try { return (await this.tableMeta(database, table)).primaryKeys || [] } catch { return [] }
  }

  /**
   * F-13：分页稳定排序键：主键优先；无主键表/视图用全部列做 tiebreaker，
   * 否则排序值并列时跨页顺序不稳定，会重复/漏行。
   */
  protected async pageSortCols(database: string, table: string): Promise<{ pk: string[]; tie: string[] }> {
    try {
      const meta = await this.tableMeta(database, table)
      const pk = meta.primaryKeys || []
      const cols = (meta.columns || []).map(c => c.name).filter(Boolean)
      return { pk, tie: pk.length ? pk : cols }
    } catch { return { pk: [], tie: [] } }
  }

  async query(sql: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const timeoutMs = this.timeoutOf(opts)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const work = this.track(() => this.queryFresh(sql, database, opts))
      if (!timeoutMs) return await work
      return await Promise.race([
        work,
        new Promise<QueryResult>((_resolve, reject) => {
          timer = setTimeout(() => {
            void this.cancel().catch(() => {})
            reject(new Error(bi(`查询超时（${Math.ceil(timeoutMs / 1000)} 秒），已请求取消`, `Query timed out (${Math.ceil(timeoutMs / 1000)}s); cancellation requested`)))
          }, timeoutMs)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (isMutatingText(sql)) this.invalidateMeta()
    }
  }

  /** 为分页取数生成改写计划；不支持续取的方言/语句返回 null（回落原路径） */
  protected planPage(sql: string, offset: number, limit: number = QUERY_PAGE_SIZE): QueryPagePlan | null {
    if (!this.pagingDialect) return null
    const size = Math.floor(Number(limit))
    return planQueryPage(sql, this.pagingDialect, offset,
      Number.isFinite(size) && size >= 1 ? Math.min(size, 10000) : QUERY_PAGE_SIZE)
  }

  /**
   * 分页计划（深分页版）：offset 够大且单表简单 SELECT 有主键时走延迟关联
   * （内层只扫主键定位本页，外层回表），否则回落普通 LIMIT/OFFSET 直查。
   * 主键走 tableMeta 缓存；查不到主键/解析不满足一律回落，不改语义。
   */
  protected async planPageAsync(
    sql: string, database: string | undefined, offset: number, limit: number = QUERY_PAGE_SIZE
  ): Promise<QueryPagePlan | null> {
    const base = this.planPage(sql, offset, limit)
    if (!base || !this.pagingDialect || offset < DEEP_PAGE_OFFSET) return base
    try {
      const simple = parseSimpleTableSelect(sql, this.pagingDialect)
      if (!simple) return base
      const db = simple.database || database
      if (!db) return base
      let pk = await this.pkForPage(db, simple.table)
      if (!pk.length && this.pagingDialect === 'sqlite') {
        const meta = await this.tableMeta(db, simple.table).catch(() => null)
        if (meta?.kind === 'table') pk = ['rowid']
      }
      return planDeepQueryPage(sql, this.pagingDialect, offset, base.pageSize, pk) || base
    } catch {
      return base // 元数据查不到就直查，深分页优化不能拖垮取页本身
    }
  }

  /**
   * H4 非分页限行计划：可安全分析的 SELECT 在服务端只取 maxRows+1 行。
   * maxRows=不限制时返回 null（用户显式选择）；不可分析语句回落原路径并由 makeResult 截断。
   */
  protected planCap(sql: string): QueryPagePlan | null {
    if (!this.pagingDialect || this.maxRowsLimit >= Number.MAX_SAFE_INTEGER - 1) return null
    return planQueryPage(sql, this.pagingDialect, 0, this.maxRowsLimit)
  }
  protected finalizeCapped(result: QueryResult, plan: QueryPagePlan): QueryResult {
    const out = finalizePagedResult(result, plan, 0)
    // 非分页语义：撞上限是 truncated，不是可继续翻页的 hasMore
    return { ...out, pageable: false, hasMore: false, truncated: !!out.hasMore || !!out.truncated, totalRowsExact: undefined }
  }

  /** 分页批次收尾：丢探针行、判 hasMore / truncated / 真实总数 */
  protected finalizePaged(result: QueryResult, plan: QueryPagePlan, offset: number): QueryResult {
    return finalizePagedResult(result, plan, offset)
  }

  /**
   * 服务端离散分页取一页（offset=(page-1)*limit）。
   * 不可分页语句直接报错，绝不重跑原语句冒充翻页（写语句重跑会重复执行）。
   * offset 超过 maxRows 总上限不报错：分页取页不受总上限卡，任意页可翻。
   */
  async queryPage(sql: string, database: string | undefined, offset: number, limit: number = QUERY_PAGE_SIZE, timeoutMs = 0): Promise<QueryResult> {
    if (!(await this.planPageAsync(sql, database, offset, limit))) {
      throw new Error(bi('该语句不支持分页取页（多语句/锁读/INTO 等只能单页取回）',
        'This statement does not support paged fetching (multi-statement/locking/INTO results are fetched as a single page)'))
    }
    return this.query(sql, database, { paged: true, offset, limit, timeoutMs, capRows: true })
  }

  /**
   * 真实总行数：对可安全计数的 SELECT 生成 COUNT SQL 并在**本适配器（同一会话）**
   * 上执行，返回还原原 LIMIT/TOP/OFFSET 语义后的总数；不可计数/执行失败返回
   * null，绝不抛错——总数只是分页 UI 的辅助信息，不能拖垮已经取回的查询结果。
   *
   * 执行连接由主进程选择（爸爸决定自动 COUNT 保留）：普通 SELECT 走共享
   * 元数据池逐请求借连接与翻页并行（P2-4：不再每连接一条 COUNT 适配器
   * 让多标签串行/串库），不占查询会话队列；依赖会话上下文（USE 当前库 /
   * #temp / @变量 / 未提交事务）的语句由 countNeedsSession + 会话状态跟踪
   * 判定后回落标签会话串行，换连接数错库/找不到临时表的问题不存在。
   * 渲染层在首屏显示后异步发起（不挡首屏）；用户点「停止」时主进程按
   * 标签生成号只取消该标签这一次 COUNT，旧结果丢弃，失败回落无总数。
   *
   * 经 this.query 执行且不传 paged opts：COUNT 只回 1 行，不会递归分页；
   * database 与原查询一致，保证 USE/search_path 上下文相同。
   */
  async countQueryRows(sql: string, database?: string, timeoutMs = 0): Promise<number | null> {
    return (await this.countQueryRowsDetailed(sql, database, timeoutMs)).total
  }

  /**
   * meta 通道 COUNT 的驱动实现：从共享元数据池逐请求借一条物理连接，
   * 在借来的连接上设库上下文（USE/search_path）后执行，归还前复位/销毁。
   * 多标签因此真正并行（池大小即并发上限，超限在池队列排队），
   * 一标签的 USE 不会串到另一标签，取消也只杀这一次请求。
   * 默认回落会话通道（SQLite 等无池方言）；mysql/mssql/postgres 覆盖。
   * 返回 COUNT 首行首列的原始值。
   */
  protected async countQueryFresh(
    sql: string, database: string | undefined, timeoutMs: number,
    _registerCancel?: CountOptions['registerCancel']
  ): Promise<any> {
    const r = await this.query(sql, database, { timeoutMs })
    const row = (r.rows || [])[0] as Record<string, any> | undefined
    if (!row || typeof row !== 'object') return undefined
    const firstCol = r.columns?.[0]
    return firstCol != null && firstCol in row ? row[firstCol] : Object.values(row)[0]
  }

  /** 同上，但把失败原因带出来：末页/「计算总数」失败必须明示，不能静默当未知 */
  async countQueryRowsDetailed(
    sql: string, database?: string, timeoutMs = 0, opts?: CountOptions
  ): Promise<{ total: number | null; error?: string }> {
    if (!this.pagingDialect) {
      return { total: null, error: bi('该数据库类型不支持对查询结果计算总数', 'Counting rows is not supported for this database type') }
    }
    const plan = planQueryCount(sql, this.pagingDialect)
    if (!plan) {
      return { total: null, error: bi('该语句不可安全计算总数（锁读/INTO/副作用/多语句等），总页数未知', 'This statement cannot be counted safely (locking/INTO/side effects/multi-statement); total pages unknown') }
    }
    try {
      // meta 通道走共享池借连接（并行、不串库、单请求取消）；session 通道
      // 保持旧语义在本会话串行。track 让 drain/空闲回收看得见在途 COUNT。
      const raw = opts?.lane === 'meta'
        ? await this.track(() => this.countQueryFresh(plan.sql, database, timeoutMs, opts.registerCancel))
        : await (async () => {
            const r = await this.query(plan.sql, database, { timeoutMs })
            const row = (r.rows || [])[0] as Record<string, any> | undefined
            if (!row || typeof row !== 'object') return undefined
            const firstCol = r.columns?.[0]
            return firstCol != null && firstCol in row ? row[firstCol] : Object.values(row)[0]
          })()
      if (raw === undefined) {
        return { total: null, error: bi('计算总数失败：COUNT 未返回结果', 'Failed to count rows: COUNT returned no result') }
      }
      const n = typeof raw === 'bigint' ? Number(raw) : Number(raw)
      if (!Number.isFinite(n) || n < 0) {
        return { total: null, error: bi('计算总数失败：COUNT 返回值不合法', 'Failed to count rows: invalid COUNT value') }
      }
      return { total: clampQueryCount(n, plan) }
    } catch (err: any) {
      return { total: null, error: err?.message || String(err) }
    }
  }

  async insert(database: string, table: string, row: Record<string, any>) {
    const r = await this.track(() => this.insertFresh(database, table, row))
    if (r.ok) this.invalidateData(database, table)
    return r
  }

  async update(database: string, table: string, key: RowKey, row: Record<string, any>) {
    const r = await this.track(() => this.updateFresh(database, table, key, row))
    if (r.ok) this.invalidateData(database, table)
    return r
  }

  async remove(database: string, table: string, key: RowKey) {
    const r = await this.track(() => this.removeFresh(database, table, key))
    if (r.ok) this.invalidateData(database, table)
    return r
  }

  async insertMany(database: string, table: string, rows: Record<string, any>[]) {
    const r = await this.track(() => this.insertManyFresh(database, table, rows))
    if (r.ok) this.invalidateData(database, table)
    return r
  }

  // DDL 包装：无论成功或中途失败都全清（多语句 DDL 可能已部分生效）
  async createDatabase(name: string): Promise<void> { try { await this.track(() => this.createDatabaseFresh(name)) } finally { this.invalidateMeta() } }
  async dropDatabase(name: string): Promise<void> { try { await this.track(() => this.dropDatabaseFresh(name)) } finally { this.invalidateMeta() } }
  async createObject(database: string, kind: string, name: string): Promise<void> { try { await this.track(() => this.createObjectFresh(database, kind, name)) } finally { this.invalidateMeta() } }
  async dropObject(database: string, kind: string, name: string): Promise<void> { try { await this.track(() => this.dropObjectFresh(database, kind, name)) } finally { this.invalidateMeta() } }
  async renameObject(database: string, kind: string, oldName: string, newName: string): Promise<void> { try { await this.track(() => this.renameObjectFresh(database, kind, oldName, newName)) } finally { this.invalidateMeta() } }
  async truncateObject(database: string, kind: string, name: string): Promise<void> { try { await this.track(() => this.truncateObjectFresh(database, kind, name)) } finally { this.invalidateMeta() } }
  async copyTable(database: string, table: string, newName: string, withData: boolean, targetDb?: string): Promise<string[]> {
    try { return await this.track(() => this.copyTableFresh(database, table, newName, withData, targetDb)) } finally { this.invalidateMeta() }
  }
  async maintainTable(database: string, table: string, op: string): Promise<MaintainResult> {
    try { return await this.track(() => this.maintainTableFresh(database, table, op)) } finally { this.invalidateMeta() }
  }
  async createTableWithColumns(database: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    try { return await this.track(() => this.createTableWithColumnsFresh(database, table, columns)) } finally { this.invalidateMeta() }
  }
  async alterTable(database: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    try { return await this.track(() => this.alterTableFresh(database, table, plan)) } finally { this.invalidateMeta() }
  }
  async createIndex(database: string, table: string, index: IndexMeta): Promise<string> {
    try { return await this.track(() => this.createIndexFresh(database, table, index)) } finally { this.invalidateMeta() }
  }
  async dropIndex(database: string, table: string, name: string): Promise<string> {
    try { return await this.track(() => this.dropIndexFresh(database, table, name)) } finally { this.invalidateMeta() }
  }
  async addCheck(database: string, table: string, name: string, expression: string): Promise<string> {
    try { return await this.track(() => this.addCheckFresh(database, table, name, expression)) } finally { this.invalidateMeta() }
  }
  async dropCheck(database: string, table: string, name: string): Promise<string> {
    try { return await this.track(() => this.dropCheckFresh(database, table, name)) } finally { this.invalidateMeta() }
  }
  async setPartition(database: string, table: string, sql: string): Promise<string> {
    try { return await this.track(() => this.setPartitionFresh(database, table, sql)) } finally { this.invalidateMeta() }
  }
  async addForeignKey(database: string, table: string, fk: ForeignKeyMeta): Promise<string> {
    try { return await this.track(() => this.addForeignKeyFresh(database, table, fk)) } finally { this.invalidateMeta() }
  }
  async dropForeignKey(database: string, table: string, name: string): Promise<string> {
    try { return await this.track(() => this.dropForeignKeyFresh(database, table, name)) } finally { this.invalidateMeta() }
  }

  /** 标识符引用字符（MySQL 用反引号，其余用双引号） */
  protected identQuote = '"'

  /** 表在 SQL 里的完整引用（SQL Server 覆盖为 db.schema.table） */
  protected tableRef(database: string, table: string): string {
    return `${quoteIdent(database, this.identQuote)}.${quoteIdent(table, this.identQuote)}`
  }

  /**
   * 取某列的去重值，供筛选面板的「建议值」下拉使用。
   * 默认走 `SELECT DISTINCT ... LIMIT`（MySQL / PostgreSQL / SQLite）；
   * SQL Server（TOP）与 MongoDB（distinct 命令）各自覆盖。
   */
  async distinctValuesFresh(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const col = quoteIdent(column, this.identQuote)
    const n = Math.max(1, Math.min(2000, limit))
    const r = await this.query(
      `SELECT DISTINCT ${col} AS v FROM ${this.tableRef(database, table)} WHERE ${col} IS NOT NULL ORDER BY 1 LIMIT ${n}`,
      database
    )
    return (r.rows || [])
      .map((x: any) => String(x.v ?? ''))
      .filter(v => v !== '' && v !== 'null')
  }

  /** 批量插入（子类应覆盖为多值 INSERT / 事务写入） */
  async insertManyFresh(database: string, table: string, rows: Record<string, any>[]): Promise<{ ok: boolean; message: string }> {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    for (const row of rows) {
      const r = await this.insert(database, table, row)
      if (!r.ok) return r
    }
    return { ok: true, message: bi(`已插入 ${rows.length} 行`, `Inserted ${rows.length} row(s)`) }
  }

  // ——— 对象管理（DDL）：子类按需覆盖 ———
  /** 新建数据库/集合库 */
  async createDatabaseFresh(_name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持新建数据库', 'Creating database is not supported for this database type')) }
  /** 删除数据库 */
  async dropDatabaseFresh(_name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持删除数据库', 'Dropping database is not supported for this database type')) }
  /** 新建表/集合 */
  async createObjectFresh(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持新建该对象', 'Creating this object is not supported')) }
  /** 删除表/视图/集合/存储过程等 */
  async dropObjectFresh(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持删除该对象', 'Dropping this object is not supported')) }
  /** 重命名表/集合 */
  async renameObjectFresh(_database: string, _kind: string, _oldName: string, _newName: string): Promise<void> { throw new Error(bi('当前数据库类型不支持重命名该对象', 'Renaming this object is not supported')) }
  /** 清空表/集合数据 */
  async truncateObjectFresh(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持清空该对象', 'Truncating this object is not supported')) }

  /** 复制表（结构 + 可选数据）；targetDb 用于「粘贴到另一个数据库」（同连接内跨库） */
  async copyTableFresh(_database: string, _table: string, _newName: string, _withData: boolean, _targetDb?: string): Promise<string[]> {
    throw new Error(bi('当前数据库类型不支持复制表', 'Copying tables is not supported'))
  }
  /** 表维护（检查/优化/分析/修复）：返回执行的语句与该语句的结果行，供界面展示 */
  async maintainTableFresh(_database: string, _table: string, _op: string): Promise<MaintainResult> {
    throw new Error(bi('当前数据库类型不支持表维护', 'Table maintenance is not supported'))
  }
  /** 按字段定义建表（表设计器） */
  async createTableWithColumnsFresh(_database: string, _table: string, _columns: ColumnDef[]): Promise<string[]> {
    throw new Error(bi('当前数据库类型不支持表设计器', 'Table designer is not supported for this database type'))
  }

  /** 按差异计划修改表结构（表设计器） */
  async alterTableFresh(_database: string, _table: string, _plan: TableDesignPlan): Promise<string[]> {
    throw new Error(bi('当前数据库类型不支持修改表结构', 'Altering table structure is not supported for this database type'))
  }

  /**
   * 按表名反查它属于哪个库（单条系统表查询）。
   *
   * 用途：未指定默认库时，编辑器要靠「表名 → 库」才能补字段。之前是逐个库拉对象列表
   * 再比对，20+ 个库要 1~2 秒，补全等不到结果就不弹了。系统表一次查询约 80ms。
   * 找不到返回 ''；数据库类型不支持时也返回 ''（调用方回落到旧逻辑）。
   */
  async locateTable(_table: string): Promise<string> { return '' }

  /**
   * 全库「表名索引」：[{ database, name, kind, comment }]。
   *
   * 编辑器补全原本按库逐个拉对象列表，20+ 个库要 1~2 秒，键击触发的补全等不到就作废了
   * （表现为「敲了没提示」）。这里用一条系统表查询把全库表名一次拿回，补全只查内存。
   * 返回 null 表示该类型不支持，调用方回落到逐库拉取。
   */
  async tableIndex(): Promise<Array<{ database: string; name: string; kind: string; comment?: string }> | null> { return null }

  /**
   * 表属性（右侧面板）。默认实现只复用 tableMeta（字段/索引/外键/DDL），
   * 表信息只有名称/库/注释/行数/排序规则；能查系统表的适配器各自覆盖补全。
   */
  async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const meta = await this.tableMeta(database, table)
    return {
      name: meta.name || table,
      database,
      kind: meta.kind,
      comment: meta.comment || undefined,
      ddl: meta.ddl || undefined,
      columns: meta.columns || [],
      indexes: meta.indexes || [],
      foreignKeys: meta.foreignKeys || [],
      triggers: [],
      rowCount: meta.rowCount,
      collation: meta.collation || undefined,
      charset: meta.charset || undefined,
      supported: {
        ddl: !!meta.ddl,
        indexes: (meta.kind !== 'collection' && meta.kind !== 'key') || (meta.indexes?.length ?? 0) > 0,
        foreignKeys: meta.kind === 'table',
        triggers: false
      }
    }
  }

  /** 读取视图 / 存储过程 / 函数 / 触发器定义 */
  async objectDefinition(_database: string, _kind: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持读取该对象定义', 'Reading this object definition is not supported'))
  }

  // ——— 索引 / 外键维护（子类按需覆盖，返回生成的 SQL） ———
  async createIndexFresh(_database: string, _table: string, _index: IndexMeta): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理索引', 'Index management is not supported for this database type'))
  }
  async dropIndexFresh(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理索引', 'Index management is not supported for this database type'))
  }
  /** 检查约束（默认不支持，由具体适配器覆写） */
  async listChecks(_database: string, _table: string): Promise<CheckConstraint[]> { return [] }
  async addCheckFresh(_database: string, _table: string, _name: string, _expression: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持检查约束', 'Check constraints are not supported'))
  }
  async dropCheckFresh(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持检查约束', 'Check constraints are not supported'))
  }
  /** 分区信息 */
  async listPartitions(_database: string, _table: string): Promise<PartitionInfo[]> { return [] }
  async setPartitionFresh(_database: string, _table: string, _sql: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持分区', 'Partitioning is not supported'))
  }

  /** 依赖关系（谁引用我 / 我引用谁） */
  async dependencies(_database: string, _table: string): Promise<DependencyInfo> { return { referrers: [], references: [] } }

  async addForeignKeyFresh(_database: string, _table: string, _fk: ForeignKeyMeta): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理外键', 'Foreign key management is not supported for this database type'))
  }
  async dropForeignKeyFresh(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理外键', 'Foreign key management is not supported for this database type'))
  }

  // ——— 服务器信息 ———
  /** 数据库用户 / 角色列表（服务器安全） */
  async users(): Promise<DbUser[]> { return [] }
  /** 服务器状态指标（服务器监控） */
  async serverStatus(): Promise<ServerStatusItem[]> { return [] }

  /** 执行计划：默认按标准 EXPLAIN 前缀实现，方言差异由子类覆盖 */
  async explain(sqlText: string, database?: string, timeoutMs = 0): Promise<QueryResult> {
    return this.query(`EXPLAIN ${sqlText}`, database, { timeoutMs, capRows: true })
  }

  /** 判断连接是否仍然存活（子类可覆盖） */
  async ping(): Promise<boolean> { return true }
}

/** PostgreSQL pg_trigger.tgtype 位掩码解码：1=ROW 2=BEFORE 4=INSERT 8=DELETE 16=UPDATE 32=TRUNCATE 64=INSTEAD OF */
export function pgTriggerTimingEvent(tgtype: number): { timing: string; event: string } {
  const t = Number(tgtype) || 0
  const timing = (t & 64) ? 'INSTEAD OF' : (t & 2) ? 'BEFORE' : 'AFTER'
  const events: string[] = []
  if (t & 4) events.push('INSERT')
  if (t & 16) events.push('UPDATE')
  if (t & 8) events.push('DELETE')
  if (t & 32) events.push('TRUNCATE')
  return { timing, event: events.join(' OR ') }
}

/**
 * M-04：字段类型校验：支持多词类型（DOUBLE PRECISION / timestamp with time zone）、
 * 下划线类型（sql_variant）、括号参数（DECIMAL(18,4) / NVARCHAR(MAX) / enum('a','b')）与
 * 括号后的修饰词（int(11) unsigned）。只允许类型定义字符，拒绝分号/注释/顶层逗号/括号外引号/
 * 危险关键字；非法直接报错，不再静默降级成 VARCHAR(255)。
 */
export function safeColumnType(t: string): string {
  const s = String(t || '').trim()
  const fail = (): never => { throw new Error(bi(`字段类型不合法：${s || '(空)'}`, `Invalid column type: ${s || '(empty)'}`)) }
  if (!/^[A-Za-z]/.test(s) || !/^[A-Za-z0-9_ ,()'"]+$/.test(s)) fail()
  let depth = 0
  let quote = ''
  let top = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) { if (s[i + 1] === quote) { i++; continue } quote = '' }
      continue
    }
    if (ch === "'" || ch === '"') { if (depth === 0) fail(); quote = ch; continue }
    if (ch === '(') { depth++; if (depth > 4) fail(); continue }
    if (ch === ')') { depth--; if (depth < 0) fail(); continue }
    if (ch === ',' && depth === 0) fail()
    if (depth === 0) top += ch
  }
  if (depth !== 0 || quote) fail()
  // 顶层词只允许类型名与修饰词，拦截借类型串塞约束/默认值
  const bad = /\b(?:default|primary|key|unique|check|references|constraint|null|not|identity|auto_increment|comment|collate|on|update|delete|cascade|drop|alter|create|insert|select)\b/i
  if (bad.test(top)) fail()
  return s
}
/**
 * M-05：默认值白名单：字面量（数字/字符串/N'x'）、NULL/TRUE/FALSE、
 * 常见函数默认值（CURRENT_TIMESTAMP / GETDATE / SYSDATETIME / NEWID / NOW / UUID…）、
 * 以及 MSSQL 元数据里带外层括号的形式 ((0)) / (getdate())。
 * 含分号/注释等危险内容直接报错，不再静默丢弃。
 */
export function safeDefault(v: string): string {
  const raw = String(v).trim()
  if (!raw) return ''
  // 引号内的分号是字面量内容（'a;b' 合法）；引号外的分号/注释/空字节一律拒绝
  if (hasDefaultDelimiter(raw)) {
    throw new Error(bi(`默认值不合法（不允许分号或注释）：${raw}`, `Invalid default value (semicolons/comments are not allowed): ${raw}`))
  }
  // 去掉冗余外层括号：MSSQL 元数据默认值是 ((0)) / (getdate()) / ('ok')
  let inner = raw
  for (let depth = 0; depth < 8; depth++) {
    if (inner.startsWith('(') && inner.endsWith(')')) {
      const body = inner.slice(1, -1).trim()
      if (balancedParens(body)) { inner = body; continue }
    }
    break
  }
  const isNum = /^-?\d+(?:\.\d+)?$/.test(inner)
  const isWord = /^(?:NULL|TRUE|FALSE)$/i.test(inner)
  const isStr = /^(?:N)?'(?:[^']|'')*'$/.test(inner) || /^"(?:[^"]|"")*"$/.test(inner)
  const isFn = /^(?:CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|UTC_TIMESTAMP|UTC_DATE|UTC_TIME|CURDATE|CURTIME|LOCALTIME|LOCALTIMESTAMP|NOW|GETDATE|GETUTCDATE|SYSDATETIME|SYSUTCDATETIME|SYSDATETIMEOFFSET|NEWID|NEWSEQUENTIALID|UUID|GEN_RANDOM_UUID|RANDOM|RAND|CURRENT_USER|SESSION_USER|USER|DATABASE|SCHEMA)\s*(?:\(\s*(?:\d+)?\s*\))?$/i.test(inner)
  if (isNum || isWord || isStr || isFn) return inner
  throw new Error(bi(`默认值不合法：${raw}`, `Invalid default value: ${raw}`))
}
/** 引号外是否存在分号/注释/空字节 */
function hasDefaultDelimiter(s: string): boolean {
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) {
        if (s[i + 1] === quote) { i++; continue }
        quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === ';' || ch === '\0') return true
    if (ch === '-' && s[i + 1] === '-') return true
    if (ch === '/' && s[i + 1] === '*') return true
    if (ch === '*' && s[i + 1] === '/') return true
  }
  return false
}
/** 括号是否成对且不跨越引号 */
function balancedParens(s: string): boolean {
  let depth = 0
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) {
        if (s[i + 1] === quote) { i++; continue }
        quote = ''
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth < 0) return false }
  }
  return depth === 0 && !quote
}

export function columnDdl(c: ColumnDef, opts: { quote: (s: string) => string; identity?: 'mysql' | 'mssql' | 'none'; comment?: boolean }): string {
  const q = opts.quote
  const type = safeColumnType(c.type || 'VARCHAR(255)')
  let s = `${q(c.name)} ${type}`
  if (c.autoIncrement) {
    if (opts.identity === 'mysql') s = `${q(c.name)} ${type} NOT NULL AUTO_INCREMENT`
    else if (opts.identity === 'mssql') s = `${q(c.name)} ${type} IDENTITY(1,1) NOT NULL`
    else s += ' NOT NULL'
  } else {
    s += c.nullable ? ' NULL' : ' NOT NULL'
    if (c.defaultValue != null) {
      const d = safeDefault(String(c.defaultValue))
      if (d) s += ` DEFAULT ${d}`
    }
  }
  if (c.comment && opts.comment) s += ` COMMENT '${String(c.comment).replaceAll("'", "''")}'`
  return s
}

/**
 * 二进制值 → IPC 形状（H11）：始终带完整 base64。
 * 旧版 >64KB 只报大小，导出/备份/传输/编辑都会静默丢数据；行数已由分页/maxRows 约束。
 */
/** 二进制单元格的线格式（IPC/导出往返） */
export interface BinaryCellValue { __binary: true; encoding: 'base64'; size: number; data: string }
export function binaryValue(buf: Uint8Array): BinaryCellValue {
  return { __binary: true, encoding: 'base64', size: buf.length, data: Buffer.from(buf).toString('base64') }
}

/** __binary → Buffer；无数据时抛错，绝不静默写 NULL 清掉 BLOB。非二进制返回 null。 */
export function decodeBinaryValue(v: unknown): Buffer | null {
  if (!v || typeof v !== 'object' || !(v as { __binary?: unknown }).__binary) return null
  const b = v as { data?: unknown; size?: unknown }
  if (typeof b.data !== 'string' || (!b.data && Number(b.size) > 0)) {
    throw new Error(bi('二进制数据不完整，已拒绝写入以免清空原值；请刷新后重试', 'Binary data is incomplete; write refused to avoid clearing the original value. Refresh and retry'))
  }
  const buf = Buffer.from(b.data as string, 'base64')
  if (Number(b.size) > 0 && buf.length !== Number(b.size)) {
    throw new Error(bi('二进制数据长度不一致，已拒绝写入', 'Binary data length mismatch; write refused'))
  }
  return buf
}

/** 二进制 SQL 字面量（备份/导出）；无数据抛错，不写 NULL。 */
export function binarySqlLiteral(v: unknown, dialect?: string): string | null {
  const buf = decodeBinaryValue(v)
  if (!buf) return null
  const hex = buf.toString('hex')
  const d = String(dialect || '').toLowerCase()
  if (d === 'postgres' || d === 'postgresql') return `'\\x${hex}'`
  if (d === 'mssql' || d === 'sqlserver') return `0x${hex || '00'}`
  return `X'${hex}'`
}

/**
 * BSON 特殊类型（mongodb 驱动）→ 可读值。
 * ObjectId 把内部字节挂在 Symbol 上，`Object.entries()` 一个键都取不到，
 * 之前走通用对象分支直接被序列化成 `{}`，于是集合的 `_id` 列整列空白，
 * 行定位键也成了 `{}`（更新时匹配 0 条，编辑「点了没反应」）。D-22
 */
function bsonValue(v: any): any {
  switch (v._bsontype) {
    case 'ObjectId':
      return typeof v.toHexString === 'function' ? v.toHexString() : String(v)
    case 'Long': case 'Timestamp': case 'Decimal128': case 'Int32': case 'Double':
      return typeof v.toString === 'function' ? v.toString() : String(v)
    case 'Binary':
      return v.buffer instanceof Uint8Array ? binaryValue(v.buffer) : String(v)
    case 'BSONRegExp':
      return `/${v.pattern ?? ''}/${v.options ?? ''}`
    case 'Code':
      return String(v.code ?? '')
    case 'MinKey':
      return 'MinKey'
    case 'MaxKey':
      return 'MaxKey'
    case 'DBRef':
      return v.oid ? String(v.oid) : String(v)
    default:
      return undefined
  }
}

/** 把任意数据库返回的对象转换成可结构化克隆的 JSON 安全值 */
export function sanitize(value: any): any {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return value
  // M12：本地墙钟 + 偏移，保留瞬时时刻且显示不差时区（旧 toISOString 显示 UTC）
  if (value instanceof Date) return isoWithLocalOffset(value)
  if (Buffer.isBuffer(value)) return binaryValue(value)
  if (Array.isArray(value)) return value.map(sanitize)
  if (typeof value === 'object') {
    if (typeof value._bsontype === 'string') {
      const b = bsonValue(value)
      if (b !== undefined) return b
    }
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) out[k] = sanitize(v)
    return out
  }
  return String(value)
}

/**
 * 清洗整行（热路径）。
 * 数据库返回的行 99% 是「一层扁平对象 + 原始类型」。
 *
 * 大结果集优化：先做**整行探测**，若这一行全是原始值（含 null），
 * 直接复用驱动返回的行对象，不再逐列 Object.keys + 新建对象。
 * 这一步对 5 万行能省掉 25 万次属性拷贝和同等数量的对象分配；
 * 只有出现 Date / Buffer / bigint / 嵌套对象时才走逐格清洗。
 */
export function sanitizeRows(rows: any[], homogeneous = false): Record<string, any>[] {
  // homogeneous=true（SQL 驱动结果集，同构行）：键集只取一次复用，
  // 省掉逐行 Object.keys 分配；异构来源（Mongo 等）保持逐行探测
  const sharedKeys = homogeneous && rows.length && rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])
    ? Object.keys(rows[0]) : null
  const out: Record<string, any>[] = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (r === null || typeof r !== 'object') { out[i] = r; continue }
    if (Array.isArray(r)) { out[i] = sanitize(r); continue }
    const keys = sharedKeys || Object.keys(r)
    // 整行探测：全是原始值就原样复用（它们本来就结构化克隆安全）
    let plain = true
    for (let k = 0; k < keys.length; k++) {
      const v = (r as any)[keys[k]]
      if (v === null || v === undefined) continue
      const t = typeof v
      if (t !== 'string' && t !== 'number' && t !== 'boolean') { plain = false; break }
    }
    if (plain) { out[i] = r; continue }
    const o: Record<string, any> = {}
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k]
      const v = (r as any)[key]
      if (v === null || v === undefined) { o[key] = null; continue }
      const t = typeof v
      if (t === 'string' || t === 'number' || t === 'boolean') { o[key] = v; continue }
      if (t === 'bigint') { o[key] = (v as bigint).toString(); continue }
      // Date / Buffer / 嵌套对象 / 数组：这一格走完整清洗
      o[key] = sanitize(v)
    }
    out[i] = o
  }
  return out
}


/**
 * 数组行 → 对象行单遍转换（rowsAsArray 批量通道）：驱动以数组返回行时
 * 省掉逐行建对象 + 键名重复解析，这里一次遍历同时完成建对象与清洗
 * （原始值直通，Date/Buffer/bigint/嵌套才走 sanitize），语义与
 * sanitizeRows 一致：undefined→null、重复列名后者覆盖（与 mysql2
 * 对象模式一致）、类型/NULL/日期字符串原样保留。
 */
export function arrayRowsToObjects(columns: string[], arrayRows: any[][]): Record<string, any>[] {
  // M11：重名列加后缀（a, a_2），后列不再覆盖前列
  columns = dedupeColumnNames(columns)
  const out: Record<string, any>[] = new Array(arrayRows.length)
  const ncols = columns.length
  for (let i = 0; i < arrayRows.length; i++) {
    const arr = arrayRows[i]
    const o: Record<string, any> = {}
    for (let c = 0; c < ncols; c++) {
      const v = arr ? arr[c] : null
      if (v === null || v === undefined) { o[columns[c]] = null; continue }
      const t = typeof v
      o[columns[c]] = (t === 'string' || t === 'number' || t === 'boolean') ? v : sanitize(v)
    }
    out[i] = o
  }
  return out
}

/**
 * 列名统一为字符串。
 *
 * 大结果集优化：绝大多数结果集是同构的（同一 SELECT 列固定），
 * 抽样前若干行即可定论；不再对 5 万行逐行 Object.keys()。
 * 抽样发现异构时才回退到全量并集（Mongo 无模式集合等场景）。
 */
export function columnsOf(rows: Record<string, any>[]): string[] {
  // M11：键名并集（旧版抽样只比键数量，同数量不同键名判同构而丢列）
  return unionColumns(rows)
}

/** 构建结果对象 */
export function makeResult(rows: any[], startedAt: number, opts: { maxRows?: number; affectedRows?: number; info?: string; columnTypes?: Record<string, string>; columns?: string[]; homogeneous?: boolean; sanitized?: boolean } = {}): QueryResult {
  const max = opts.maxRows ?? DEFAULT_MAX_ROWS
  // 先截断再清洗，避免百万行全量递归 sanitize 造成内存峰值
  const src = rows || []
  const truncated = src.length > max
  const kept = opts.sanitized ? (truncated ? src.slice(0, max) : src) : sanitizeRows(truncated ? src.slice(0, max) : src, opts.homogeneous)
  return {
    // 允许调用方显式给列头。Redis GET nil 这类空结果需要保留表头，
    // 才能渲染成「带列的空网格」而不是退化成 Query Info 提示。
    // F-14：列头统一去重（dup, dup_2），与 arrayRowsToObjects 的键名一致，避免幽灵列
    columns: opts.columns ? dedupeColumnNames(opts.columns) : columnsOf(kept),
    rows: kept,
    rowCount: kept.length,
    affectedRows: opts.affectedRows,
    durationMs: Date.now() - startedAt,
    truncated,
    info: opts.info,
    // 列类型（驱动元数据）：结果网格据此决定数值列右对齐 / 表头第二行显示什么
    columnTypes: opts.columnTypes
  }
}

/** 筛选条件拼 WHERE 时各数据库的差异点 */
export interface WhereDialect {
  /** 标识符引用 */
  quote: (name: string) => string
  /** 参数占位符（index 从 0 开始）：? / $1 / @p0 */
  ph: (index: number) => string
  /** 文本模糊比较函数（MySQL / MSSQL / SQLite 用 LIKE，PostgreSQL 用 ILIKE） */
  like?: 'LIKE' | 'ILIKE'
  /** 文本类运算符参与比较前先转文本*/
  text?: (col: string) => string
  /** 列名 → 类型（M9 筛选值按类型强转） */
  columnTypes?: Record<string, string>
}

export interface WhereBuild { sql: string; params: any[] }

/**
 * 把筛选面板的准则列表拼成 WHERE 片段（不含 WHERE 关键字）。
 * `(` / `)` 行把中间的行括起来，从而支持 a AND (b OR c) 这类组合。
 */
export function buildWhere(
  conds: FilterCondition[] | undefined,
  d: WhereDialect,
  legacy?: Record<string, string>
): WhereBuild {
  const rows: FilterCondition[] = conds && conds.length
    ? conds
    : Object.entries(legacy || {}).map(([field, value]): FilterCondition => ({ field, op: 'contains', value }))
  const params: any[] = []
  const sql = treeToSql(buildFilterTree(rows), {
    quote: d.quote,
    text: d.text,
    like: d.like || 'LIKE',
    columnType: d.columnTypes ? (field: string) => d.columnTypes![field] : undefined,
    value: (v: any) => { params.push(v); return d.ph(params.length - 1) }
  })
  return { sql, params }
}

/** 安全的标识符引用（白名单字符） */
export function quoteIdent(name: string, quote = '"'): string {
  return `${quote}${String(name).replaceAll(quote, quote + quote)}${quote}`
}

/** SQL Server 方括号标识符（M8：不依赖 QUOTED_IDENTIFIER 开关） */
export function bracketIdent(name: string): string {
  return `[${String(name).replaceAll(']', ']]')}]`
}

export interface SplitOptions {
  /**
   * 字符串里反斜杠是否转义下一个字符（MySQL 默认 sql_mode 下 \' 是转义引号，不是字符串结束）。
   * PostgreSQL 普通字符串 / SQLite / SQL Server 里反斜杠只是普通字符，传 false；
   * PG 的 E'...' 串无论此项如何都按转义处理。缺省 true：备份还原等无方言上下文的
   * 调用方面对的多是 MySQL 导出脚本，漏认 \' 会把语句切碎。
   */
  backslashEscapes?: boolean
  /** # 是否是行注释（MySQL 是；PG 里 # 是运算符，MyBatis #{} 占位也不能吞） */
  hashComment?: boolean
}

/** 引号前是不是独立的 E（PG E'...' 转义串） */
function isEscapeStringPrefix(sql: string, quoteAt: number): boolean {
  if (quoteAt < 1) return false
  const e = sql[quoteAt - 1]
  if (e !== 'E' && e !== 'e') return false
  const before = sql[quoteAt - 2]
  return before === undefined || !/[A-Za-z0-9_$]/.test(before)
}

/**
 * 语句切分：忽略单引号/双引号/反引号/方括号内的分隔符，忽略行注释与块注释内的分号，
 * 支持 PostgreSQL 美元引号。`delimiter` 可为多字符（MySQL 的 `DELIMITER $$`）。
 */
export function smartSplit(sql: string, delimiter = ';', opts: SplitOptions = {}): string[] {
  const backslashEscapes = opts.backslashEscapes !== false
  const parts: string[] = []
  let cur = ''
  let quote: string | null = null
  let quoteEscapes = false
  let lineComment = false
  let blockComment = false
  let dollarTag: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (lineComment) {
      cur += ch
      if (ch === '\n' || ch === '\r') lineComment = false
      continue
    }
    if (blockComment) {
      cur += ch
      if (ch === '*' && next === '/') { cur += next; i++; blockComment = false }
      continue
    }
    if (dollarTag) {
      cur += ch
      if (sql.startsWith(dollarTag, i)) { cur += dollarTag.slice(1); i += dollarTag.length - 1; dollarTag = null }
      continue
    }
    if (quote) {
      cur += ch
      // 反斜杠转义（MySQL \' / PG E'...'）：被转义的引号不结束字符串，
      // 否则含转义引号的字面量会被误切成两条。反引号/方括号标识符不认反斜杠。
      if (quoteEscapes && ch === '\\' && next !== undefined) { cur += next; i++; continue }
      if (ch === quote) {
        if (next === quote) { cur += quote; i++ } else quote = null
      }
      continue
    }
    if (ch === '-' && next === '-') { lineComment = true; cur += ch; continue }
    if (opts.hashComment && ch === '#' && next !== '{') { lineComment = true; cur += ch; continue }
    if (ch === '/' && next === '*') { blockComment = true; cur += ch; continue }
    if (ch === '$') {
      // 自定义分隔符本身就是 $$（MySQL DELIMITER）时，别把它当成 PostgreSQL 美元引号，
      // 否则整段 CREATE PROCEDURE 会被「引号」吞掉、结尾的 $$ 留在语句里发到服务器
      const isDelimiter = delimiter.length > 1 && sql.startsWith(delimiter, i)
      if (!isDelimiter) {
        const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i))
        if (m) { dollarTag = m[0]; cur += m[0]; i += m[0].length - 1; continue }
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      quoteEscapes = ch !== '`' && (backslashEscapes || (ch === "'" && isEscapeStringPrefix(sql, i)))
      cur += ch
      continue
    }
    if (ch === '[') { quote = ']'; quoteEscapes = false; cur += ch; continue }
    // 多字符分隔符（DELIMITER $$ / //）：按整串比较，命中后跳过分隔符本身
    if (delimiter.length === 1 ? ch === delimiter : sql.startsWith(delimiter, i)) {
      if (delimiter.length > 1) i += delimiter.length - 1
      if (cur.trim()) parts.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

/**
 * 这段 SQL 里有没有「真要发给服务器」的内容。
 * 不然 `-- 说明` 这种脚本会报 MySQL 1065 `Query was empty`。
 * 引号感知：`SELECT '--x'` 不会被误判成注释。
 */
export function hasExecutableSql(text: string, opts: SplitOptions = {}): boolean {
  const backslashEscapes = opts.backslashEscapes !== false
  let quote: string | null = null
  let quoteEscapes = false
  let lineComment = false
  let blockComment = false
  let dollarTag: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) { if (ch === '\n' || ch === '\r') lineComment = false; continue }
    if (blockComment) { if (ch === '*' && next === '/') { i++; blockComment = false } continue }
    if (dollarTag) { if (text.startsWith(dollarTag, i)) { i += dollarTag.length - 1; dollarTag = null } ; continue }
    if (quote) {
      if (quoteEscapes && ch === '\\' && next !== undefined) { i++; continue }
      if (ch === quote) { if (next === quote) i++; else quote = null }
      continue
    }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue }
    if (opts.hashComment && ch === '#' && next !== '{') { lineComment = true; i++; continue }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue }
    if (ch === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(text.slice(i))
      if (m) { dollarTag = m[0]; i += m[0].length - 1; continue }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      quoteEscapes = ch !== '`' && (backslashEscapes || (ch === "'" && isEscapeStringPrefix(text, i)))
      continue
    }
    if (ch === '[') { quote = ']'; quoteEscapes = false; continue }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') continue
    return true
  }
  return false
}

/**
 * 按方言切分一段脚本（查询窗口用）。
 *
 * - MySQL / MariaDB：认 `DELIMITER $$` 这种客户端指令，指令行自身不发服务器，
 *   指令之后换成新分隔符切 —— 否则带分号的存储过程/触发器会被切碎。
 * - SQL Server：认独占一行的 `GO`（可带次数），它是批分隔符，同样不发服务器。
 * - 其余（PostgreSQL 等）：按分号切，美元引号内的分号不切。
 *
 * 返回值已剔除纯注释语句。
 */
export function splitStatements(sql: string, dialect?: string): string[] {
  // 反斜杠转义只有 MySQL 系默认开启；PG/SQLite/MSSQL 普通字符串里反斜杠是字面字符，
  // 一律按转义处理会把含反斜杠结尾字面量的语句吞成一条。# 注释同理仅 MySQL 系。
  const opts: SplitOptions = dialect === 'mysql' || dialect === 'mariadb'
    ? { backslashEscapes: true, hashComment: true }
    : dialect
      ? { backslashEscapes: false }
      : {}
  if (dialect === 'mssql') return splitByGo(sql, opts)
  if (dialect === 'mysql' || dialect === 'mariadb') {
    if (/^[ \t]*DELIMITER[ \t]+\S+/im.test(sql)) return splitByDelimiterDirective(sql, opts)
    // 没有写 DELIMITER、但整段就是一条 CREATE PROCEDURE / FUNCTION / TRIGGER / EVENT：
    // 复合语句体里的分号不是语句分隔符，按分号拆只会得到 "…BEGIN SELECT 1" + "END" 两段，
    // 前一段必然语法错误，不能把「已执行 1/2 条语句」当成全部成功。
    // 服务端解析器本身认 BEGIN…END，整段发过去即可。
    if (MYSQL_COMPOUND_OBJECT.test(sql)) return [sql.trim()]
  }
  return smartSplit(sql, ';', opts).filter(s => hasExecutableSql(s, opts))
}

/** 整段是一条带 BEGIN…END 体的 MySQL 可编程对象（存储过程/函数/触发器/事件） */
const MYSQL_COMPOUND_OBJECT = /^\s*CREATE\s+(?:DEFINER\s*=\s*\S+\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b[\s\S]*\bEND\s*;?\s*$/i

/**
 * SQL Server：`GO` 是批分隔符，批内仍用分号分隔语句。
 * `GO` 必须独占一行（允许前后空白与次数），字符串里的 "GO" 不受影响。
 */
export function splitGoBatchesText(sql: string): string[] {
  // M10：引号/注释感知扫描，字符串内独占一行的 GO 不再误切
  const batches: string[] = []
  let cur = ''
  let quote: string | null = null
  let lineComment = false
  let blockComment = false
  let lineStart = true
  for (let i = 0; i < sql.length; i++) {
    if (lineStart && !quote && !lineComment && !blockComment) {
      const m = /^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:\r?\n|$)/i.exec(sql.slice(i))
      if (m) { batches.push(cur); cur = ''; i += m[0].length - 1; lineStart = true; continue }
    }
    const ch = sql[i]
    const next = sql[i + 1]
    cur += ch
    lineStart = ch === '\n'
    if (lineComment) { if (ch === '\n') lineComment = false; continue }
    if (blockComment) { if (ch === '*' && next === '/') { cur += next; i++; blockComment = false } continue }
    if (quote) {
      if (ch === quote) {
        if (next === quote) { cur += next; i++ } else quote = null
      }
      continue
    }
    if (ch === '-' && next === '-') lineComment = true
    else if (ch === '/' && next === '*') blockComment = true
    else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '[') quote = ']'
  }
  batches.push(cur)
  return batches
}

function splitByGo(sql: string, opts: SplitOptions = {}): string[] {
  const out: string[] = []
  for (const batch of splitGoBatchesText(sql)) out.push(...smartSplit(batch, ';', opts))
  return out.map(s => s.trim()).filter(s => s && hasExecutableSql(s, opts))
}

/** 把 `DELIMITER $$` 指令切开，每段用当时生效的分隔符再切 */
function splitByDelimiterDirective(sql: string, opts: SplitOptions = {}): string[] {
  const chunks = sql.split(/^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*$/im)
  const out: string[] = []
  const first = chunks[0] ?? ''
  out.push(...smartSplit(first, ';', opts))
  for (let i = 1; i < chunks.length; i += 2) {
    const delim = chunks[i] || ';'
    const seg = chunks[i + 1] ?? ''
    out.push(...smartSplit(seg, delim, opts))
  }
  return out.map(s => s.trim()).filter(s => s && hasExecutableSql(s, opts))
}
