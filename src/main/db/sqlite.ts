import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { log } from '../services/log'
import { existsSync, readFileSync, writeFileSync, statSync, realpathSync, lstatSync, readlinkSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { BaseAdapter, makeResult, quoteIdent, columnDdl, buildWhere, sortKeys, type QueryExecOptions, binaryValue, decodeBinaryValue } from './base'
import { deferredJoinSql, DEEP_OFFSET } from './perf'
import { bi } from '../../shared/i18n'
import { assertSingleSqlFragment, affectedResult } from '../../shared/batchM'
import { safePageWindow } from '../../shared/security'
import { stableOrderBySql } from '../../shared/batchL'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, TableProperties
} from '../../shared/types'

let SQL: SqlJsStatic | null = null

/**
 * 同一 SQLite 文件的共享实例（P1-2 整库副本修复）。
 *
 * sql.js 是整库读入内存的：旧实现每个适配器（共享适配器 / 每标签会话 /
 * COUNT 适配器）各 `new SQL.Database(fileBytes)` 一份副本，写后只导出
 * 自己那份、close 时无条件整库覆盖 —— 其他标签读旧数据，后关者赢、
 * 先写者的数据被整库回滚。
 *
 * 现在按规范化文件路径共享同一个 sql.js Database，引用计数管理生命期：
 * - 所有标签读写同一实例，写后立刻读到新数据；
 * - 非最后引用 close 只摘引用，不导出、不关实例，绝不覆盖；
 * - 最后引用 close 才整库导出落盘并释放实例；
 * - 每次落盘（即每次写）同步失效全部共享适配器的元数据/计数缓存。
 *
 * 代价（sql.js 本身的限制，无增量落盘）：每次写仍是整库 export 写回
 * 文件，大库写放大与旧实现相同；且共享同一实例意味着标签间不再有
 * 事务/PRAGMA 隔离（一个标签 BEGIN，其他标签的写也在同一事务里，
 * 未提交数据互相可见）—— 这是「同一文件一份内存库」的必然结果，
 * 换来的是不再整库互相覆盖丢数据。
 */
interface SharedSqliteDb {
  key: string
  /** 规范化后的落盘路径（所有引用统一写这里） */
  filePath: string
  db: Database | null
  refs: Set<SqliteAdapter>
  /** 打开中去重：并发 connect 同一文件只真正读一次整库 */
  ready: Promise<Database>
}

const sharedDbs = new Map<string, SharedSqliteDb>()
let savepointSeq = 0

/** 规范化路径：相对转绝对、消 `.`/`..`、解析符号链接（文件不存在时解析父目录） */
function canonicalSqlitePath(raw: string): string {
  const abs = resolve(raw)
  const stripWinPrefix = (p: string): string =>
    p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  try { return stripWinPrefix(realpathSync.native(abs)) } catch { /* 文件尚不存在 */ }
  // 悬空符号链接（目标还没建）：realpath 失败，按链接指向的目标规范化，
  // 否则先经链接建库、再经真实路径打开会命中两个实例
  try {
    if (lstatSync(abs).isSymbolicLink()) return canonicalSqlitePath(resolve(dirname(abs), readlinkSync(abs)))
  } catch { /* 不是链接/不存在，继续 */ }
  try { return resolve(stripWinPrefix(realpathSync.native(dirname(abs))), basename(abs)) } catch { return abs }
}

/** 注册表 key：Windows 路径大小写不敏感，同文件不同大小写写法必须命中同一实例 */
function sharedKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath
}

const q = (s: string) => quoteIdent(s, '"')
const lit = (s: string) => `'${String(s).replaceAll("'", "''")}'`
const uniqName = (base: string, taken: Set<string>): string => {
  let n = `${base}_new`
  while (taken.has(n)) n += '_'
  return n
}

const MUTATING_HEADS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'DROP', 'ALTER',
  'TRUNCATE', 'VACUUM', 'REINDEX', 'ANALYZE', 'COMMIT', 'END',
  // ROLLBACK/RELEASE 不直接改数据，但事务内写的落盘被 export 忙碌推迟，
  // 事务结束时必须补一次 persist + 失效其他标签缓存（共享实例下尤其如此）
  'ROLLBACK', 'RELEASE'
])

/**
 * 这条语句会不会改动库文件（决定要不要 persist 落盘）。
 * 不能只看开头：`WITH ... INSERT/UPDATE/DELETE` 的写动词在 CTE 之后，
 * 块注释/行注释打头也一样。做法是扫顶层（括号深度 0）的词，
 * 跳过字符串/引用标识符/注释：
 * - 首词是写动词 → 写；
 * - 首词 WITH → CTE 体都在括号里被跳过，顶层第一个 INSERT/UPDATE/DELETE/SELECT/VALUES 定性；
 * - PRAGMA x = y（赋值型）→ 写，只读 PRAGMA 不算；
 * - EXPLAIN 开头不执行本体 → 不算。
 */
export function isMutatingSqliteSql(sqlText: string): boolean {
  const src = String(sqlText || '')
  let depth = 0
  let first = true
  let withCte = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '-' && next === '-') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 1; continue }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      i++
      while (i < src.length) {
        if (src[i] === close) { if (src[i + 1] === close) { i += 2; continue } break }
        i++
      }
      first = false
      continue
    }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++
      const word = src.slice(i, j).toUpperCase()
      i = j - 1
      if (depth > 0) continue
      if (first) {
        first = false
        if (word === 'WITH') { withCte = true; continue }
        if (word === 'PRAGMA') return /=/.test(src.slice(j).split(';')[0])
        return MUTATING_HEADS.has(word)
      }
      if (withCte) {
        if (word === 'INSERT' || word === 'UPDATE' || word === 'DELETE' || word === 'REPLACE') return true
        if (word === 'SELECT' || word === 'VALUES') return false
      }
      continue
    }
  }
  return false
}

/**
 * SQLite 适配器（sql.js / WASM 实现，无原生依赖）。
 * 连接参数放在「数据库」字段里，填 .db / .sqlite 文件路径；文件不存在会自动创建。
 */
export class SqliteAdapter extends BaseAdapter {
  /** 服务端分页续取：LIMIT/OFFSET 改写（sql.js 同步执行，改写后只物化一批行） */
  protected pagingDialect = 'sqlite' as const
  private db: Database | null = null
  private filePath = ''
  /** 本适配器持有的共享实例引用；close 时摘引用，最后引用才落盘释放 */
  private shared: SharedSqliteDb | null = null

  /** SQLite 只有主库，表名不能带库前缀（与 page 里的 FROM 写法一致，建议值查询也走这里） */
  protected tableRef(_database: string, table: string): string {
    return q(table)
  }

  /**
   * 建议值（P3）：DISTINCT + LIMIT 取满 n 个不同值即停，不再只扫前 5 万行采样截断
   * （采样会漏掉 5 万行之后才出现的值，且结果偏向表头）。无 ORDER BY 时 SQLite
   * 凑满 n 个不同值就停扫；不同值很少时需扫全表确认，结果精确。排序在 JS 侧做。
   */
  override async distinctValuesFresh(_database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const col = q(column)
    const n = Math.max(1, Math.min(1000, limit))
    const r = this.exec(
      `SELECT DISTINCT ${col} AS v FROM ${q(table)} WHERE ${col} IS NOT NULL LIMIT ${n}`
    )
    return r.rows.map((x: any) => String(x.v ?? '')).filter(v => v !== '' && v !== 'null').sort()
  }

  async connect(): Promise<void> {
    const raw = (this.cfg.database || '').trim()
    if (!raw) throw new Error(bi('请在「数据库」中填写 SQLite 文件路径（.db / .sqlite）', 'Set the SQLite file path (.db / .sqlite) in the Database field'))
    const filePath = canonicalSqlitePath(raw)
    const key = sharedKey(filePath)
    if (this.shared) {
      if (this.shared.key === key && this.db) return // 已连同一文件，重复 connect 不重复计数
      await this.close() // 同一适配器改连别的文件：先摘旧引用
    }
    let entry = sharedDbs.get(key)
    if (!entry) {
      // 先占位再 await：并发 connect 同一文件只打开一份整库，其余等 ready
      const created: SharedSqliteDb = {
        key, filePath, db: null, refs: new Set(),
        ready: Promise.resolve(null as unknown as Database) // 下一行立即替换为真实打开任务
      }
      sharedDbs.set(key, created)
      created.ready = (async () => {
        if (!SQL) SQL = await initSqlJs()
        const isNew = !existsSync(filePath)
        const db = isNew ? new SQL.Database() : new SQL.Database(readFileSync(filePath))
        created.db = db
        if (isNew) writeFileSync(filePath, Buffer.from(db.export()))
        try { db.run('PRAGMA foreign_keys = ON') } catch (e) { log.warn('sqlite', e); /* ignore */ }
        return db
      })()
      entry = created
    }
    // await 前先登记引用：打开期间其他标签 close 不会把实例当最后引用释放掉
    entry.refs.add(this)
    this.shared = entry
    this.filePath = entry.filePath
    try {
      const db = await entry.ready
      if (this.shared !== entry) {
        // 打开期间已被 close 摘引用：若已无引用，释放刚打开的实例，不留孤儿
        if (!entry.refs.size && entry.db) {
          if (sharedDbs.get(key) === entry) sharedDbs.delete(key)
          const orphan = entry.db; entry.db = null
          try { orphan.close() } catch (e) { log.warn('sqlite', e); /* ignore */ }
        }
        throw new Error(bi('连接在打开期间已被关闭', 'Connection was closed while opening'))
      }
      this.db = db
      this.invalidateMeta() // 重连/新引用不吃旧缓存
    } catch (e) {
      // 打开失败/打开期间被关：摘引用；无引用残留时清注册表，
      // 不能把已 reject 的 ready 留在表里毒化后续 connect
      if (this.shared === entry) { this.shared = null; this.db = null }
      entry.refs.delete(this)
      if (!entry.refs.size) {
        if (sharedDbs.get(key) === entry) sharedDbs.delete(key)
        if (entry.db) {
          const db = entry.db; entry.db = null
          try { db.close() } catch (err) { log.warn('sqlite', err); /* ignore */ }
        }
      }
      throw e
    }
  }

  async close(): Promise<void> {
    const entry = this.shared
    this.shared = null
    this.db = null
    if (!entry) return // 未连接/重复 close 不重复扣引用
    entry.refs.delete(this)
    if (entry.refs.size > 0) return // 非最后引用：不导出覆盖、不关共享实例，其余标签继续用
    if (sharedDbs.get(entry.key) === entry) sharedDbs.delete(entry.key)
    const db = entry.db
    entry.db = null
    if (!db) return // 还在打开中：connect 收尾发现已脱离引用后自行释放
    // 最后引用才整库导出落盘（sql.js 无增量落盘）并释放实例
    try { writeFileSync(entry.filePath, Buffer.from(db.export())) } catch (e) { log.warn('sqlite', e); /* ignore */ }
    try { db.close() } catch (e) { log.warn('sqlite', e); /* ignore */ }
  }

  async ping(): Promise<boolean> { return !!this.db }

  /**
   * 写回磁盘（sql.js 在内存中操作，只能整库 export，无增量落盘）。
   * 写的是共享实例，所有标签的已提交写都在里面，不会整库回滚别人的写。
   * 显式事务未结束时 export 会报 busy/locked：此时推迟落盘（未提交数据
   * 本就不该进文件），COMMIT/ROLLBACK/RELEASE 与最后引用 close 时补落盘；
   * 其他落盘错误（磁盘满/无权限）照常抛出，不静默吞。
   * 无论落盘成败都同步失效全部共享适配器的元数据/计数缓存，
   * 否则其他标签在 TTL 内读到旧对象树/旧行数。
   */
  private persist(): void {
    if (!this.db || !this.filePath) return
    const entry = this.shared
    try {
      writeFileSync(entry?.filePath || this.filePath, Buffer.from(this.db.export()))
    } catch (e: any) {
      if (!/busy or locked/i.test(String(e?.message || e))) throw e
      log.warn('sqlite', e) // 事务未结束，落盘推迟到事务结束/最后引用 close
    } finally {
      if (entry) { for (const peer of entry.refs) peer.invalidateMeta() }
      else this.invalidateMeta()
    }
  }

  /** 执行任意 SQL，返回列与行（DDL/DML 返回受影响行数） */
  private exec(sqlText: string, params: any[] = [], persist = false, rowCap = 0): { columns: string[]; rows: any[]; affected: number } {
    if (!this.db) throw new Error(bi('连接未建立', 'Not connected'))
    this.noteSql(sqlText)
    const norm = (v: any): any => {
      if (v instanceof Uint8Array) return binaryValue(v)
      return v
    }
    // 落盘判定不能只靠调用方传的 persist：INSERT...RETURNING 有结果列、
    // WITH...INSERT 写动词不在开头，旧逻辑两条路都漏 persist（界面成功、文件没写）。
    // 这里统一以语句本身定性兜底，调用方显式要求 persist 时也照做。
    const shouldPersist = persist || isMutatingSqliteSql(sqlText)
    const stmt = this.db.prepare(sqlText)
    const columns = stmt.getColumnNames()
    if (columns.length) {
      const rows: any[] = []
      try {
        if (params.length) stmt.bind(params.map(p => (p && typeof p === 'object' && !(p instanceof Date) && !(p instanceof Uint8Array) ? JSON.stringify(p) : p)))
        const cap = rowCap > 0 && !shouldPersist ? rowCap : 0
        while (stmt.step()) {
          const raw = stmt.getAsObject()
          const row: Record<string, any> = {}
          for (const k of Object.keys(raw)) row[k] = norm(raw[k])
          rows.push(row)
          if (cap && rows.length >= cap) break
        }
      } finally { stmt.free() }
      const affected = this.db.getRowsModified()
      if (shouldPersist) this.persist()
      return { columns, rows, affected }
    }
    stmt.free()
    this.run0(sqlText, params)
    const affected = this.db.getRowsModified()
    if (shouldPersist) this.persist()
    return { columns: [], rows: [], affected }
  }

  private run0(sqlText: string, params: any[] = []): void {
    if (!this.db) throw new Error(bi('连接未建立', 'Not connected'))
    this.db.run(sqlText, params.map(p => (p && typeof p === 'object' && !(p instanceof Date) && !(p instanceof Uint8Array) ? JSON.stringify(p) : p)) as any)
  }

  async listDatabases(): Promise<string[]> {
    const name = basename(this.filePath).replace(/\.(db|sqlite3?|db3)$/i, '')
    return [name || 'main']
  }

  async listObjectsFresh(_database: string): Promise<DbObject[]> {
    // 一条查询取表/视图/触发器（原两条串行）
    const r = this.exec(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%'
       ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 ELSE 2 END, type, name`
    )
    return (r.rows as any[]).map(row => ({
      kind: row.type === 'trigger' ? 'trigger' as const : row.type === 'view' ? 'view' as const : 'table' as const,
      name: row.name, container: 'main'
    }))
  }

  private pragma(name: string, table: string): any[] {
    return this.exec(`PRAGMA ${name}(${lit(table)})`).rows
  }

  async tableMetaFresh(_database: string, table: string): Promise<TableMeta> {
    const cols = this.pragma('table_info', table)
    const columns: ColumnMeta[] = cols.map((c: any) => {
      const type = String(c.type || 'TEXT')
      return {
        name: c.name,
        type,
        nullable: Number(c.notnull) === 0,
        defaultValue: c.dflt_value ?? null,
        primaryKey: Number(c.pk) > 0,
        autoIncrement: Number(c.pk) === 1 && /^integer/i.test(type) && Number(c.notnull) === 0,
        comment: '',
        ordinal: Number(c.cid) + 1
      }
    })
    // INTEGER PRIMARY KEY 在 SQLite 中即 rowid 自增
    const pkCount = columns.filter(c => c.primaryKey).length
    if (pkCount === 1) {
      const single = columns.find(c => c.primaryKey)!
      if (/^integer/i.test(single.type)) single.autoIncrement = true
    }
    let indexes: IndexMeta[] = []
    try {
      // pragma 表值函数一条查询取全部索引列（原每索引一条 PRAGMA，N+1）
      const rows = this.exec(
        `SELECT il.name AS ix_name, il."unique" AS ix_unique, il.origin AS ix_origin, ii.name AS col_name
         FROM pragma_index_list(?) il
         LEFT JOIN pragma_index_info(il.name) ii ON 1 = 1
         ORDER BY il.seq, ii.seqno`, [table]).rows as any[]
      const map = new Map<string, IndexMeta>()
      for (const r of rows) {
        let item = map.get(r.ix_name)
        if (!item) {
          item = { name: r.ix_name, columns: [], unique: Number(r.ix_unique) === 1, primary: r.ix_origin === 'pk' }
          map.set(r.ix_name, item)
        }
        if (r.col_name) item.columns.push(r.col_name)
      }
      indexes = [...map.values()]
    } catch (e) { log.warn('sqlite', e); /* ignore */ }
    let foreignKeys: ForeignKeyMeta[] = []
    try {
      const map = new Map<string, ForeignKeyMeta>()
      for (const fk of this.pragma('foreign_key_list', table) as any[]) {
        const key = `fk_${table}_${fk.id}`
        let item = map.get(key)
        if (!item) {
          item = { name: key, columns: [], refTable: fk.table, refColumns: [], onDelete: fk.on_delete, onUpdate: fk.on_update }
          map.set(key, item)
        }
        item.columns.push(fk.from)
        item.refColumns.push(fk.to)
      }
      foreignKeys = [...map.values()]
    } catch (e) { log.warn('sqlite', e); /* ignore */ }
    // 类型与 DDL 同一条 sqlite_master 查询（原先查类型后再 objectDefinition 查一次）
    const master = this.exec(`SELECT type, sql FROM sqlite_master WHERE name = ?`, [table]).rows[0] as any
    return {
      name: table,
      kind: master?.type === 'view' ? 'view' : 'table',
      columns,
      primaryKeys: columns.filter(c => c.primaryKey).map(c => c.name),
      indexes, foreignKeys,
      ddl: master?.sql || ''
    }
  }

  /** 表属性：行数 COUNT + dbstat 大小（可用时）+ sqlite_master 触发器 */
  override async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const base = await super.tablePropertiesFresh(database, table)
    try {
      const r = this.exec(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`)
      base.rowCount = Number(r.rows[0]?.n) || 0
    } catch (e) { log.warn('sqlite', e); /* ignore */ }
    try {
      const r = this.exec(`SELECT SUM(pgsize) AS s FROM dbstat WHERE name = ?`, [table])
      const s = Number(r.rows[0]?.s)
      if (Number.isFinite(s) && s > 0) { base.dataSize = s; base.totalSize = s }
    } catch { /* dbstat 未编译时跳过大小 */ }
    try {
      const r = this.exec(
        `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name`, [table])
      base.triggers = r.rows.map((x: any) => ({ name: x.name, statement: x.sql || '' }))
      base.supported.triggers = true
    } catch (e) { log.warn('sqlite', e); /* ignore */ }
    return base
  }

  async queryFresh(sqlText: string, _database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    // 分页取数：可分页 SELECT 改写成 LIMIT 1001 OFFSET n 只取一批，不可分页回落总上限
    const plan = opts?.paged ? await this.planPageAsync(sqlText, _database, opts.offset || 0, opts.limit) : null
    const capPlan = !plan && opts?.capRows ? this.planCap(sqlText) : null
    const effective = plan || capPlan
    const rowCap = opts?.capRows && this.maxRowsLimit < Number.MAX_SAFE_INTEGER - 1 ? this.maxRowsLimit + 1 : 0
    const r = this.exec(effective ? effective.sql : sqlText, [], effective ? false : isMutatingSqliteSql(sqlText), rowCap)
    if (r.columns.length) {
      const res = { ...makeResult(r.rows, t0, { maxRows: effective ? effective.fetch : this.maxRowsLimit, homogeneous: true }), columns: r.columns }
      if (plan) return this.finalizePaged(res, plan, opts?.offset || 0)
      if (capPlan) return this.finalizeCapped(res, capPlan)
      if (rowCap && r.rows.length > this.maxRowsLimit) return { ...res, rows: res.rows.slice(0, this.maxRowsLimit), rowCount: this.maxRowsLimit, truncated: true }
      return res
    }
    return makeResult([], t0, {
      affectedRows: r.affected,
      info: bi(`${r.affected} 行受影响`, `${r.affected} row(s) affected`)
    })
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const table = q(opts.table)
    const where: string[] = []
    const columnTypes = opts.conditions?.length ? await this.columnTypesOf(opts.database, opts.table) : undefined
    const w = buildWhere(
      opts.conditions,
      { quote: f => q(f), ph: () => '?', like: 'LIKE', text: col => `CAST(${col} AS TEXT)`, columnTypes },
      opts.filters
    )
    if (w.sql) where.push(w.sql)
    const params = w.params
    if (opts.whereSql && opts.whereSql.trim()) where.push('(' + assertSingleSqlFragment(opts.whereSql, '自定义 WHERE') + ')')
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const { pageSize, offset } = safePageWindow(opts.page, opts.pageSize)
    // 计数 15s 缓存：翻页不再每页 COUNT 全扫（sql.js 同步执行，省的是主进程阻塞）
    const total = await this.cachedCount(opts.database, opts.table, whereSql + JSON.stringify(params),
      async () => Number(this.exec(`SELECT COUNT(*) AS c FROM ${table}${whereSql}`, params).rows[0]?.c || 0))
    // L11：浅页主键定序（无主键 rowid 表用 rowid，视图无主键时用全部列兜底）；深分页延迟关联同键集
    const meta = await this.tableMeta(opts.database, opts.table).catch(() => null)
    const pk = meta?.primaryKeys?.length ? meta.primaryKeys : meta?.kind === 'table' ? ['rowid'] : []
    const tie = pk.length ? pk : (meta?.columns || []).map(c => c.name).filter(Boolean)
    const sortSql = stableOrderBySql(sortKeys(opts), pk, q, tie)
    let rowsSql = `SELECT * FROM ${table}${whereSql}${sortSql} LIMIT ${pageSize} OFFSET ${offset}`
    if (offset >= DEEP_OFFSET) {
      const dj = deferredJoinSql({
        tableRef: table, pkCols: pk, whereSql, sorts: sortKeys(opts),
        quote: q, offset, limit: pageSize, dialect: 'limit'
      })
      if (dj) rowsSql = dj
    }
    const r = this.exec(rowsSql, params)
    const res = { ...makeResult(r.rows, t0, { maxRows: Math.max(this.maxRowsLimit, pageSize) }), columns: r.columns }
    return { ...res, total }
  }

  private norm(v: any): any {
    if (v === undefined || v === null) return null
    if (typeof v === 'boolean') return v ? 1 : 0
    const bin = decodeBinaryValue(v); if (bin) return new Uint8Array(bin)
    if (v && typeof v === 'object') return JSON.stringify(v)
    return v
  }

  async insertFresh(_db: string, table: string, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    try {
      this.exec(`INSERT INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map(k => this.norm(row[k])), true)
      return { ok: true, message: bi('已插入 1 行', 'Inserted 1 row') }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async insertManyFresh(_db: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    const keys: string[] = []
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const sqlText = `INSERT INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(() => '?').join(',')})`
    // SAVEPOINT 而非 BEGIN：共享实例下别的标签可能已开显式事务，
    // BEGIN 会直接报错、ROLLBACK 会误回滚别人的事务；SAVEPOINT 两头都成立
    const sp = `gewu_sp_${++savepointSeq}`
    try {
      this.run0(`SAVEPOINT ${sp}`)
      for (const row of rows) this.run0(sqlText, keys.map(k => this.norm(row[k])))
      this.run0(`RELEASE ${sp}`)
      this.persist()
      return { ok: true, message: bi(`已插入 ${rows.length} 行`, `Inserted ${rows.length} row(s)`) }
    } catch (e: any) {
      try { this.run0(`ROLLBACK TO ${sp}`); this.run0(`RELEASE ${sp}`) } catch (e) { log.warn('sqlite', e); /* ignore */ }
      return { ok: false, message: e?.message || String(e) }
    }
  }

  async updateFresh(_db: string, table: string, key: RowKey, row: Record<string, any>) {
    const keys = Object.keys(row)
    const kk = Object.keys(key)
    if (!keys.length) return { ok: false, message: bi('没有可更新的字段', 'No updatable columns') }
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params: any[] = keys.map(k => this.norm(row[k]))
    const sets = keys.map(k => `${q(k)} = ?`).join(', ')
    const cond = kk.map(k => { params.push(this.norm(key[k])); return `${q(k)} IS ?` }).join(' AND ')
    try {
      const r = this.exec(`UPDATE ${q(table)} SET ${sets} WHERE ${cond}`, params, true)
      return affectedResult(r.affected, 'update', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async removeFresh(_db: string, table: string, key: RowKey) {
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params = kk.map(k => this.norm(key[k]))
    const cond = kk.map(k => `${q(k)} = ?`).join(' AND ')
    try {
      const r = this.exec(`DELETE FROM ${q(table)} WHERE ${cond}`, params, true)
      return affectedResult(r.affected, 'remove', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async cancel(): Promise<void> { /* sql.js 为同步执行，无需取消 */ }

  async createObjectFresh(_db: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('SQLite 请在 SQL 编辑器中创建视图/触发器', 'Create views/triggers in the SQL editor for SQLite'))
    this.exec(`CREATE TABLE ${q(name)} (id INTEGER PRIMARY KEY AUTOINCREMENT)`, [], true)
  }
  async dropObjectFresh(_db: string, kind: string, name: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : kind === 'trigger' ? 'TRIGGER' : 'TABLE'
    this.exec(`DROP ${kw} IF EXISTS ${q(name)}`, [], true)
  }
  async renameObjectFresh(_db: string, kind: string, oldName: string, newName: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : 'TABLE'
    this.exec(`ALTER ${kw} ${q(oldName)} RENAME TO ${q(newName)}`, [], true)
  }
  async truncateObjectFresh(_db: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('仅支持清空数据表', 'Only tables can be truncated'))
    this.exec(`DELETE FROM ${q(name)}`, [], true)
    try { this.run0(`DELETE FROM sqlite_sequence WHERE name = ${lit(name)}`) } catch (e) { log.warn('sqlite', e); /* 无 AUTOINCREMENT 时忽略 */ }
    this.persist()
  }

  async createTableWithColumnsFresh(_db: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    if (!columns.length) throw new Error(bi('至少需要一个字段', 'At least one column is required'))
    const sql = `CREATE TABLE ${q(table)} (\n  ${sqliteDefs(columns).join(',\n  ')}\n)`
    this.exec(sql, [], true)
    return [sql]
  }

  async alterTableFresh(_db: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    const current = await this.tableMetaFresh('main', table)
    const needRebuild = plan.modify.some(c => {
      const old = current.columns.find(x => x.name === (c.oldName || c.name))
      return !old || simplify(old.type) !== simplify(c.type) || old.nullable !== c.nullable
    })
    const stmts: string[] = []
    if (needRebuild) {
      // SQLite 修改列类型/约束需要重建表
      const nextCols: ColumnDef[] = []
      for (const c of current.columns) {
        const mod = plan.modify.find(m => (m.oldName || m.name) === c.name)
        const dropped = plan.drop.includes(c.name)
        if (dropped) continue
        nextCols.push(mod
          ? { name: mod.name, type: mod.type, nullable: mod.nullable, defaultValue: mod.defaultValue, primaryKey: mod.primaryKey ?? c.primaryKey, autoIncrement: mod.autoIncrement ?? c.autoIncrement, comment: '' }
          : { name: c.name, type: simplify(c.type), nullable: c.nullable, defaultValue: c.defaultValue, primaryKey: c.primaryKey, autoIncrement: c.autoIncrement, comment: '' })
      }
      for (const c of plan.add) nextCols.push(c)
      const tmp = uniqName(table, new Set(current.columns.map(c => c.name)))
      const commonCols = nextCols.map(c => c.name).filter(n => current.columns.some(oc => oc.name === n))
      stmts.push(`ALTER TABLE ${q(table)} RENAME TO ${q(tmp)}`)
      stmts.push(`CREATE TABLE ${q(table)} (\n  ${sqliteDefs(nextCols).join(',\n  ')}\n)`)
      if (commonCols.length) {
        stmts.push(`INSERT INTO ${q(table)} (${commonCols.map(q).join(',')}) SELECT ${commonCols.map(q).join(',')} FROM ${q(tmp)}`)
      }
      stmts.push(`DROP TABLE ${q(tmp)}`)
      // 重建会丢弃索引，按重建前的定义补回（列仍存在的）
      const nextNames = new Set(nextCols.map(c => c.name))
      for (const ix of (current.indexes || []).filter(i => !i.primary)) {
        if (!ix.columns.length || !ix.columns.every(c => nextNames.has(c))) continue
        stmts.push(`CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name)} ON ${q(table)} (${ix.columns.map(q).join(', ')})`)
      }
      // 同 insertMany：SAVEPOINT 兼容别的标签已开的显式事务，不误回滚
      const sp = `gewu_sp_${++savepointSeq}`
      try {
        this.run0('PRAGMA foreign_keys = OFF')
        this.run0(`SAVEPOINT ${sp}`)
        for (const s of stmts) this.run0(s)
        this.run0(`RELEASE ${sp}`)
      } catch (e: any) {
        try { this.run0(`ROLLBACK TO ${sp}`); this.run0(`RELEASE ${sp}`) } catch (e) { log.warn('sqlite', e); /* ignore */ }
        throw e
      } finally {
        try { this.run0('PRAGMA foreign_keys = ON') } catch (e) { log.warn('sqlite', e); /* ignore */ }
        this.persist()
      }
      return stmts
    }

    for (const name of plan.drop) {
      const sql = `ALTER TABLE ${q(table)} DROP COLUMN ${q(name)}`
      this.exec(sql, [], true); stmts.push(sql)
    }
    for (const c of plan.add) {
      const sql = `ALTER TABLE ${q(table)} ADD COLUMN ${sqliteDefs([c])[0]}`
      this.exec(sql, [], true); stmts.push(sql)
    }
    for (const c of plan.modify) {
      if (c.oldName && c.oldName !== c.name) {
        const sql = `ALTER TABLE ${q(table)} RENAME COLUMN ${q(c.oldName)} TO ${q(c.name)}`
        this.exec(sql, [], true); stmts.push(sql)
      } else if (c.defaultValue != null && String(c.defaultValue) !== '' && current.columns.find(x => x.name === c.name)?.defaultValue == null) {
        const sql = `ALTER TABLE ${q(table)} ADD COLUMN ${sqliteDefs([c])[0]}`
        stmts.push(bi(`-- SQLite 不支持直接修改默认值，已跳过：${c.name}`, `-- SQLite cannot alter defaults; skipped: ${c.name}`))
        void sql
      }
    }
    return stmts
  }

  async objectDefinition(_db: string, kind: string, name: string): Promise<string> {
    const r = this.exec(`SELECT sql FROM sqlite_master WHERE name = ? AND type = ?`, [name, kind === 'view' ? 'view' : kind === 'trigger' ? 'trigger' : 'table'])
    return String((r.rows[0] as any)?.sql || '')
  }

  async createIndexFresh(_db: string, table: string, index: IndexMeta): Promise<string> {
    const sql = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(table)} (${index.columns.map(q).join(', ')})`
    this.exec(sql, [], true)
    return sql
  }
  async dropIndexFresh(_db: string, _table: string, name: string): Promise<string> {
    const sql = `DROP INDEX ${q(name)}`
    this.exec(sql, [], true)
    return sql
  }
  async addForeignKeyFresh(): Promise<string> {
    throw new Error(bi('SQLite 不支持为已有表添加外键（需在 CREATE TABLE 时定义）；可在表设计器中重建表', 'SQLite cannot add foreign keys to an existing table; define them at CREATE TABLE time'))
  }
  async dropForeignKeyFresh(): Promise<string> {
    throw new Error(bi('SQLite 不支持删除已有外键（需重建表）', 'SQLite cannot drop foreign keys on an existing table'))
  }

  async users(): Promise<DbUser[]> {
    return [{ name: '-', note: bi('SQLite 无用户与角色体系（单文件数据库）', 'SQLite has no users/roles (single-file database)') }]
  }

  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const pageCount = Number(this.exec('PRAGMA page_count').rows[0]?.page_count || 0)
      const pageSize = Number(this.exec('PRAGMA page_size').rows[0]?.page_size || 0)
      out.push({ key: 'file', value: this.filePath, group: 'Database' })
      out.push({ key: 'file_size_kb', value: existsSync(this.filePath) ? (statSync(this.filePath).size / 1024).toFixed(1) : '0', group: 'Database' })
      out.push({ key: 'page_count', value: String(pageCount), group: 'Database' })
      out.push({ key: 'page_size', value: String(pageSize), group: 'Database' })
      out.push({ key: 'size_kb_by_page', value: ((pageCount * pageSize) / 1024).toFixed(1), group: 'Database' })
      out.push({ key: 'sqlite_version', value: String((this.exec('SELECT sqlite_version() AS v').rows[0] as any)?.v || '-'), group: 'Server' })
      out.push({ key: 'journal_mode', value: String((this.exec('PRAGMA journal_mode').rows[0] as any)?.journal_mode || '-'), group: 'Server' })
      out.push({ key: 'foreign_keys', value: String((this.exec('PRAGMA foreign_keys').rows[0] as any)?.foreign_keys ?? '-'), group: 'Server' })
      const objs = this.exec(`SELECT type, COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' GROUP BY type`)
      for (const row of objs.rows as any[]) out.push({ key: `objects.${row.type}`, value: String(row.n), group: 'Objects' })
      const tables = this.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 20`)
      for (const row of tables.rows as any[]) {
        const n = this.exec(`SELECT COUNT(*) AS c FROM ${q(row.name)}`).rows[0] as any
        out.push({ key: row.name, value: `${Number(n?.c || 0).toLocaleString()} rows`, group: 'Top tables' })
      }
    } catch (e: any) { out.push({ key: 'error', value: e?.message || String(e), group: 'Error' }) }
    return out
  }

  async explain(sqlText: string, _database?: string, _timeoutMs = 0): Promise<QueryResult> {
    const t0 = Date.now()
    const r = this.exec(`EXPLAIN QUERY PLAN ${sqlText}`)
    return { ...makeResult(r.rows, t0, { maxRows: 200 }), columns: r.columns }
  }
}

/** 简化 SQLite 类型描述（去掉长度/精度，便于比较与重建） */
function simplify(type: string): string {
  return String(type || 'TEXT').replace(/\(.*?\)/g, '').trim().toUpperCase()
}

/** 生成 SQLite 列定义 */
function sqliteDefs(columns: ColumnDef[]): string[] {
  return columns.map(c => {
    const isIntPk = c.primaryKey && /^int/i.test(c.type) && c.autoIncrement
    if (isIntPk) return `${q(c.name)} INTEGER PRIMARY KEY AUTOINCREMENT`
    return columnDdl({ ...c, autoIncrement: false }, { quote: q, identity: 'none' })
  })
}
