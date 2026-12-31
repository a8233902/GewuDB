import sql from 'mssql'
import { log } from '../services/log'
import { BaseAdapter, makeResult, bracketIdent, splitGoBatchesText, type MaintainResult, columnDdl, safeColumnType, safeDefault, buildWhere, isPlainBrowse, sortKeys, type QueryExecOptions, type CountOptions, decodeBinaryValue } from './base'
import { deferredJoinSql, DEEP_OFFSET } from './perf'
import { bi } from '../../shared/i18n'
import { normalizeFkAction, assertSingleSqlFragment, affectedResult, isTzAwareIso } from '../../shared/batchM'
import { normalizeNaiveTemporalRows } from '../../shared/mssqlTemporal'
import { safePageWindow, mssqlTlsOptions } from '../../shared/security'
import { stableOrderBySql } from '../../shared/batchL'
import type {
  CheckConstraint,
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, TableProperties
} from '../../shared/types'

const SYSTEM_DBS = new Set(['master', 'tempdb', 'model', 'msdb'])

/**
 * 单独一行的 GO 才是分隔符，行内出现 GO 当普通文本；没有 GO 时原样返回一段。
 */
function splitGoBatches(text: string): string[] {
  // M10：引号感知（字符串内 GO 不误切），与 splitStatements 共用扫描器
  const batches = splitGoBatchesText(String(text)).map(s => s.trim()).filter(Boolean)
  return batches.length ? batches : ['']
}

/** mssql 的记录集带着列元数据（recordset.columns），取出「列名 → 类型名」给结果网格用 */
function typesOfRecordset(rows: any): Record<string, string> | undefined {
  const cols = rows?.columns
  if (!cols || typeof cols !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [name, meta] of Object.entries<any>(cols)) {
    const decl = meta?.type?.declaration || meta?.type?.name || ''
    if (decl) out[name] = String(decl).toLowerCase()
  }
  return Object.keys(out).length ? out : undefined
}

export class MSSqlAdapter extends BaseAdapter {
  /** 服务端分页续取：OFFSET/FETCH 改写（TOP 摘除后由 FETCH 钳制） */
  protected pagingDialect = 'mssql' as const
  /** 建议值查询用 TOP 而不是 LIMIT，且表名是 db.schema.table 三段式，单独覆盖 */
  async distinctValuesFresh(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const parts = table.split('.')
    const schema = parts.length > 1 ? parts[0] : 'dbo'
    const name = parts.length > 1 ? parts.slice(1).join('.') : table
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const col = bracketIdent(column)
    const n = Math.max(1, Math.min(1000, limit))
    // 走主池而非会话池：原 this.query 落在单连接会话池上，会被查询窗口慢 SQL
    // 队头阻塞、还污染会话的当前库。基类超时竞速 + 主池隔离兜底。
    const r = await this.req().query<any>(
      `SELECT DISTINCT TOP ${n} ${col} AS v FROM ${full} WHERE ${col} IS NOT NULL ORDER BY ${col}`
    )
    return (r.recordset || [])
      .map((x: any) => String(x.v ?? ''))
      .filter(v => v !== '' && v !== 'null')
  }

  private pool: sql.ConnectionPool | null = null
  /**
   * 会话池：max 1 且常驻，专供「查询窗口里的 SQL」使用。
   * 连接池的 request() 不保证复用同一物理连接，一旦换连接，#temp / SET / @变量 全部丢失。
   * 元数据查询（对象树、表结构、分页）仍走主池，避免一条慢查询把整个界面堵住。
   */
  private sessionPool: sql.ConnectionPool | null = null
  /** 所有在途请求；停止时只取消当前连接上的在途请求，避免只取消「最后一个」 */
  /** 会话池在途请求：cancel 只取消查询窗口的语句，不误杀元数据/分页 */
  private activeRequests = new Set<sql.Request>()
  protected override onMetaInvalidated(): void { this.pkCache.clear() }
  /** 表主键缓存（分页稳定排序用） */
  private pkCache = new Map<string, string[]>()

  /**
   * 库不存在预检：SQL Server 对「默认库不存在」和「密码错误」都返回 18456，
   * 直接用目标库连接会把「库不存在」误导成「用户 'sa' 登录失败」。
   * 这里先用 master 建一条短连接查 DB_ID，确认库是否真的存在；
   * 检查本身失败（网络/认证问题）返回 null，交给后续正式连接报原始错误。
   */
  private async databaseExists(db: string): Promise<boolean | null> {
    let probe: sql.ConnectionPool | null = null
    try {
      probe = await new sql.ConnectionPool({
        server: this.cfg.host, port: this.cfg.port || 1433,
        user: this.cfg.user, password: this.cfg.password,
        database: 'master',
        options: {
          ...mssqlTlsOptions(this.cfg),
          enableArithAbort: true, connectTimeout: 6000, requestTimeout: 6000
        },
        pool: { max: 1, min: 0, idleTimeoutMillis: 1000 }
      }).connect()
      const r = await probe.request().input('db', sql.NVarChar, db).query('SELECT DB_ID(@db) AS id')
      return !!r.recordset?.[0]?.id
    } catch (e) { log.warn('mssql', e); return null }
    finally { try { await probe?.close() } catch (e) { log.warn('mssql', e) } }
  }

  async connect(): Promise<void> {
    const targetDb = this.cfg.database || 'master'
    const cfg: sql.config = {
      server: this.cfg.host,
      port: this.cfg.port || 1433,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database || 'master',
      options: {
        ...mssqlTlsOptions(this.cfg),
        enableArithAbort: true,
        connectTimeout: 15000,
        requestTimeout: 0
      },
      pool: { max: 5, min: 0, idleTimeoutMillis: 30000 }
    }
    // P2-3：session 角色（每查询标签）不复制主池（max 5），只建自己的
    // 单连接会话池；元数据/COUNT 经 metaPool() 借 shared 的主池。
    // D-09：原先「探库 → 主池 → 会话池」三次握手串行（远程 SQL Server 首连 ~2.7s）。
    // 三者互不依赖（探库走 master 独立连接、两个池各自握手），并行发起即可省掉两次等待；
    // 探库结果为「库不存在」时仍返回原来的友好提示，不让底层登录报错顶替。
    const needProbe = this.role !== 'session' && targetDb.toLowerCase() !== 'master'
    const poolP = this.role !== 'session' ? new sql.ConnectionPool(cfg).connect() : Promise.resolve(null)
    // 单连接常驻池：min 1 让它一开始就建好；idleTimeout 拉到 24h，避免空闲回收导致 #temp 丢失
    // （tarn 不接受 0，用一个大值等价于「不回收」）
    const sessP = new sql.ConnectionPool({
      ...cfg,
      pool: { max: 1, min: 1, idleTimeoutMillis: 24 * 60 * 60 * 1000 }
    }).connect()
    const probeP = needProbe ? this.databaseExists(targetDb) : Promise.resolve(true)
    const [poolR, sessR, probeR] = await Promise.allSettled([poolP, sessP, probeP])
    const closeQuietly = async (p: sql.ConnectionPool | null | undefined) => { try { await p?.close() } catch (e) { log.warn('mssql', e) } }
    if (probeR.status === 'fulfilled' && probeR.value === false) {
      if (poolR.status === 'fulfilled') await closeQuietly(poolR.value)
      if (sessR.status === 'fulfilled') await closeQuietly(sessR.value)
      throw new Error(bi(`数据库「${targetDb}」不存在或无访问权限`, `Database "${targetDb}" does not exist or is not accessible`))
    }
    if (poolR.status === 'rejected') {
      if (sessR.status === 'fulfilled') await closeQuietly(sessR.value)
      throw poolR.reason
    }
    if (sessR.status === 'rejected') {
      if (poolR.status === 'fulfilled') await closeQuietly(poolR.value)
      throw sessR.reason
    }
    // P2-3：session 角色不持有主池（元数据借 shared），只有 shared 才赋值
    if (this.role !== 'session') this.pool = poolR.value
    this.sessionPool = sessR.value
  }

  async close(): Promise<void> {
    try { await this.sessionPool?.close() } catch (e) { log.warn('mssql', e); /* ignore */ }
    try { await this.pool?.close() } catch (e) { log.warn('mssql', e); /* ignore */ }
    this.sessionPool = null
    this.pool = null
  }

  /** 主池：自己的（shared/standalone）或借 shared 的（session 角色） */
  private metaPool(): sql.ConnectionPool | null {
    return this.pool || (this.metaPeer as MSSqlAdapter | null)?.pool || null
  }

  async ping(): Promise<boolean> {
    const pool = this.metaPool() || this.sessionPool
    if (!pool) return false
    try { await pool.request().query('SELECT 1'); return true } catch (e) { log.warn('mssql', e); return false }
  }

  /**
   * P2-4 meta 通道 COUNT：主池上一个独立 Request（池内一条连接），
   * USE 与 COUNT 同批发出，库上下文只作用于这次请求；多标签并行
   * （主池 max 5 即并发上限，超限排队），取消只 cancel 这一个 Request，
   * 不再像旧 COUNT 适配器那样全标签挤一条会话池串行、停一个杀全部。
   */
  protected override async countQueryFresh(
    sqlText: string, database: string | undefined, timeoutMs: number,
    registerCancel?: CountOptions['registerCancel']
  ): Promise<any> {
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    this.noteSql(sqlText)
    const req = pool.request()
    if (timeoutMs) (req as any).timeout = timeoutMs
    let cancelled = false
    registerCancel?.(() => { cancelled = true; try { req.cancel() } catch (e) { log.warn('mssql', e) } })
    if (cancelled) throw new Error(bi('计算总数已取消', 'Row count cancelled'))
    const prefix = database ? `USE ${bracketIdent(database)};\n` : ''
    const r = await req.batch(prefix + sqlText)
    const sets: any[] = ((r.recordsets || []) as any[]).filter((s: any) => Array.isArray(s) && s.length)
    const row = sets.length ? sets[sets.length - 1][0] : r.recordset?.[0]
    return row && typeof row === 'object' ? Object.values(row)[0] : undefined
  }

  private makeReq(pool: sql.ConnectionPool | null, track = false): sql.Request {
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    const r = pool.request()
    if (track) this.activeRequests.add(r)
    // 包装 query：无论成功失败，结束后从在途集合移除
    const orig = r.query.bind(r)
    ;(r as any).query = (...args: any[]) => {
      const p = (orig as any)(...args)
      Promise.resolve(p).finally(() => this.activeRequests.delete(r)).catch(() => {})
      return p
    }
    const origBatch = r.batch.bind(r)
    ;(r as any).batch = (...args: any[]) => {
      const p = (origBatch as any)(...args)
      Promise.resolve(p).finally(() => this.activeRequests.delete(r)).catch(() => {})
      return p
    }
    return r
  }

  /** 主池请求（元数据 / DDL / 分页等一次性操作；session 角色借 shared 主池） */
  private req(): sql.Request {
    return this.makeReq(this.metaPool())
  }

  /** 会话池请求（查询窗口的 SQL，保证跨语句复用同一物理连接） */
  private sessionReq(): sql.Request {
    return this.makeReq(this.sessionPool || this.pool, true)
  }

  /** 执行并记录 SQL（供 DDL 预览与错误定位） */
  private async run(text: string): Promise<any> {
    this.noteSql(text)
    return this.req().query(text)
  }

  /**
   * 在会话池上执行查询窗口的 SQL。
   * 必须用 batch() 而不是 query()：query() 走 sp_executesql，动态批处理返回时
   * 里面的 #临时表 会被立刻销毁（症状就是 CREATE 成功、紧接着 INSERT 报 208）；
   */
  private async runSession(text: string): Promise<any> {
    this.noteSql(text)
    return this.sessionReq().batch(text)
  }

  async listDatabases(): Promise<string[]> {
    const r = await this.req().query<{ name: string }>(
      `SELECT name FROM sys.databases WHERE state_desc = 'ONLINE' ORDER BY name`
    )
    return r.recordset.map((x: any) => x.name as string).filter((n: string) => !SYSTEM_DBS.has(n))
  }

  async listObjectsFresh(database: string): Promise<DbObject[]> {
    const db = bracketIdent(database)
    // 表/过程/大小/修改日期 4 条互不依赖，主池并行（原串行 4 轮）
    const empty = { recordset: [] as any[] }
    const [tables, procs, sz, mt] = await Promise.all([
      this.req().query<any>(
        `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM ${db}.INFORMATION_SCHEMA.TABLES ORDER BY TABLE_NAME`
      ),
      this.req().query<any>(
        `SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE FROM ${db}.INFORMATION_SCHEMA.ROUTINES ORDER BY ROUTINE_NAME`
      ),
      this.req().query<any>(
        `SELECT s.name AS sch, t.name AS tbl, SUM(p.used_page_count) * 8192 AS bytes
         FROM ${db}.sys.dm_db_partition_stats p
         JOIN ${db}.sys.tables t ON t.object_id = p.object_id
         JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
         GROUP BY s.name, t.name`
      ).catch(e => { log.warn('mssql', e); return empty /* 无权限或版本不支持时忽略 */ }),
      this.req().query<any>(
        `SELECT s.name AS sch, o.name AS obj, CONVERT(varchar(19), o.modify_date, 120) AS mtime
         FROM ${db}.sys.objects o
         JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE o.type IN ('U','V','P','FN','IF','TF','TR')`
      ).catch(e => { log.warn('mssql', e); return empty /* 权限不足时忽略 */ })
    ])
    const sizes = new Map<string, number>()
    for (const r of sz.recordset) sizes.set(`${r.sch}.${r.tbl}`, Number(r.bytes) || 0)
    const mtimes = new Map<string, string>()
    for (const r of mt.recordset) mtimes.set(`${r.sch}.${r.obj}`, String(r.mtime || ''))
    const out: DbObject[] = []
    for (const r of tables.recordset) {
      out.push({
        kind: r.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
        name: r.TABLE_SCHEMA !== 'dbo' ? `${r.TABLE_SCHEMA}.${r.TABLE_NAME}` : r.TABLE_NAME,
        container: database,
        meta: {
          schema: r.TABLE_SCHEMA,
          bytes: sizes.get(`${r.TABLE_SCHEMA}.${r.TABLE_NAME}`) || 0,
          mtime: mtimes.get(`${r.TABLE_SCHEMA}.${r.TABLE_NAME}`) || null
        }
      })
    }
    for (const r of procs.recordset) {
      out.push({
        kind: r.ROUTINE_TYPE === 'FUNCTION' ? 'function' : 'procedure',
        name: r.ROUTINE_NAME,
        container: database,
        meta: { mtime: mtimes.get(`${r.ROUTINE_SCHEMA}.${r.ROUTINE_NAME}`) || null }
      })
    }
    return out
  }

  /**
   * 表元数据。
   *
   * 列/索引/外键 3 条并行 1 轮（视图 DDL 再加 1 轮），结果与 tableProperties 共享缓存。
   * 列查询避免 COLUMNPROPERTY(object_id(...), ...) 逐行调用与 INFORMATION_SCHEMA
   * 三表 JOIN（NVARCHAR 参数与 VARCHAR 列比较触发隐式转换，走不了索引）。
   */
  async tableMetaFresh(database: string, table: string): Promise<TableMeta> {
    const [schema, name] = this.split(table)
    const db = bracketIdent(database)
    const colsTask = this.req()
      .input('schema', sql.NVarChar(128), schema)
      .input('table', sql.NVarChar(128), name)
      .query<any>(`SELECT c.name AS COLUMN_NAME, ty.name AS DATA_TYPE,
                          c.max_length AS MAX_LEN, c.precision AS NUM_PREC, c.scale AS NUM_SCALE,
                          c.is_nullable AS IS_NULLABLE, c.is_identity AS IS_IDENTITY,
                          dc.definition AS COLUMN_DEFAULT, c.column_id AS ORDINAL_POSITION,
                          CAST(CASE WHEN pk.column_id IS NULL THEN 0 ELSE 1 END AS int) AS IS_PK,
                          -- sys.objects.type 是 char(2)，会带尾空格，必须 RTRIM，否则 'V ' !== 'V'
                          RTRIM(o.type) AS OBJ_TYPE
                   FROM ${db}.sys.objects o
                   JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
                   JOIN ${db}.sys.columns c ON c.object_id = o.object_id
                   JOIN ${db}.sys.types ty ON ty.user_type_id = c.user_type_id
                   LEFT JOIN ${db}.sys.default_constraints dc ON dc.object_id = c.default_object_id
                   LEFT JOIN ${db}.sys.indexes i ON i.object_id = o.object_id AND i.is_primary_key = 1
                   LEFT JOIN ${db}.sys.index_columns pk
                     ON pk.object_id = i.object_id AND pk.index_id = i.index_id AND pk.column_id = c.column_id
                   WHERE s.name = @schema AND o.name = @table AND o.type IN ('U','V')
                   ORDER BY c.column_id`)
    const warnings: string[] = []
    const ixTask = this.req()
      .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
      .query<any>(`SELECT i.name AS name, i.is_unique AS is_unique, i.is_primary_key AS is_pk, c.name AS col, ic.key_ordinal
                   FROM ${db}.sys.indexes i
                   JOIN ${db}.sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                   JOIN ${db}.sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                   JOIN ${db}.sys.tables t ON t.object_id = i.object_id
                   JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
                   WHERE s.name = @schema AND t.name = @table AND i.name IS NOT NULL
                   ORDER BY i.name, ic.key_ordinal`)
      .then(ix => {
        const map = new Map<string, IndexMeta>()
        for (const row of ix.recordset as any[]) {
          let item = map.get(row.name)
          if (!item) { item = { name: row.name, columns: [], unique: !!row.is_unique, primary: !!row.is_pk }; map.set(row.name, item) }
          item.columns.push(row.col)
        }
        return [...map.values()]
      })
      .catch(e => { log.warn('mssql', e); warnings.push(bi('索引读取失败（可能无权限）', 'Failed to read indexes (permission?)')); return [] as IndexMeta[] })

    const fkTask = this.req()
      .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
      .query<any>(`SELECT fk.name AS name, pc.name AS col, rs.name AS ref_schema, rt.name AS ref_table, rc.name AS ref_col,
                          fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update,
                          fkc.constraint_column_id AS ord
                   FROM ${db}.sys.foreign_keys fk
                   JOIN ${db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
                   JOIN ${db}.sys.tables pt ON pt.object_id = fk.parent_object_id
                   JOIN ${db}.sys.schemas ps ON ps.schema_id = pt.schema_id
                   JOIN ${db}.sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
                   JOIN ${db}.sys.tables rt ON rt.object_id = fk.referenced_object_id
                   JOIN ${db}.sys.schemas rs ON rs.schema_id = rt.schema_id
                   JOIN ${db}.sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
                   WHERE ps.name = @schema AND pt.name = @table
                   ORDER BY fk.name, fkc.constraint_column_id`)
      .then(fk => {
        const map = new Map<string, ForeignKeyMeta>()
        for (const row of fk.recordset as any[]) {
          let item = map.get(row.name)
          if (!item) {
            item = {
              name: row.name, columns: [], refColumns: [],
              refTable: row.ref_schema && row.ref_schema !== 'dbo' ? `${row.ref_schema}.${row.ref_table}` : row.ref_table,
              onDelete: row.on_delete, onUpdate: row.on_update
            }
            map.set(row.name, item)
          }
          item.columns.push(row.col)
          item.refColumns.push(row.ref_col)
        }
        return [...map.values()]
      })
      .catch(e => { log.warn('mssql', e); warnings.push(bi('外键读取失败（可能无权限）', 'Failed to read foreign keys (permission?)')); return [] as ForeignKeyMeta[] })

    const [r, indexes, foreignKeys] = await Promise.all([colsTask, ixTask, fkTask])
    const columns: ColumnMeta[] = r.recordset.map((c: any) => ({
      name: c.COLUMN_NAME,
      type: this.typeText(c),
      nullable: !!c.IS_NULLABLE,
      defaultValue: c.COLUMN_DEFAULT ?? null,
      primaryKey: c.IS_PK === 1,
      autoIncrement: !!c.IS_IDENTITY,
      comment: '',
      ordinal: c.ORDINAL_POSITION
    }))
    const primaryKeys = columns.filter(c => c.primaryKey).map(c => c.name)
    this.pkCache.set(`${database}.${table}`, primaryKeys); if (this.pkCache.size > 500) this.pkCache.delete(this.pkCache.keys().next().value as string)



    const kind: TableMeta['kind'] = r.recordset[0]?.OBJ_TYPE === 'V' ? 'view' : 'table'
    const meta: TableMeta = { name: table, kind, columns, primaryKeys, indexes, foreignKeys, ddl: '', warnings: warnings.length ? warnings : undefined }
    /**
     * 这里不能调 this.objectDefinition()：它对表会再调一次 tableMeta()，
     * 两边互相 await 形成无限递归 —— 表现就是打开 SQL Server 表（元数据/设计器）
     * 永远转圈，同时把连接池占满，之后所有请求都排队卡死。
     * 表的 DDL 直接由已经取到的列信息拼装。
     */
    if (kind === 'table') meta.ddl = this.buildCreateTable(database, meta)
    else { try { meta.ddl = await this.objectDefinition(database, kind, table) } catch (e) { log.warn('mssql', e); /* ignore */ } }
    return meta
  }

  /** 由列/主键信息拼 CREATE TABLE（与 objectDefinition 的表分支共用） */
  private buildCreateTable(database: string, meta: TableMeta): string {
    const q = (s: string) => bracketIdent(s)
    const defs = meta.columns.map(c => {
      let s = `${q(c.name)} ${c.type}`
      if (c.autoIncrement) s += ' IDENTITY(1,1)'
      s += c.nullable ? ' NULL' : ' NOT NULL'
      if (c.defaultValue) s += ` DEFAULT ${c.defaultValue}`
      return s
    })
    if (meta.primaryKeys.length) defs.push(`PRIMARY KEY (${meta.primaryKeys.map(q).join(', ')})`)
    return `CREATE TABLE ${q(database)}.${q(meta.name)} (\n  ${defs.join(',\n  ')}\n);`
  }

  private typeText(c: any): string {
    const t = String(c.DATA_TYPE || '')
    const len = Number(c.MAX_LEN)
    // text / ntext / image 的 max_length 是 16 字节指针，不是字符长度，别拼到类型串上
    const lob = /^(text|ntext|image)$/i.test(t)
    if (!lob && /char|binary/i.test(t)) {
      if (len === -1) return `${t}(MAX)`
      // nchar / nvarchar 的 max_length 是字节数
      if (len > 0) return `${t}(${/^n/i.test(t) ? len / 2 : len})`
      return t
    }
    if (/decimal|numeric/i.test(t)) return `${t}(${c.NUM_PREC ?? 18},${c.NUM_SCALE ?? 0})`
    if (/^(datetime2|time|datetimeoffset)$/i.test(t) && c.NUM_SCALE != null) return `${t}(${c.NUM_SCALE})`
    return t
  }

  /** 表属性：sys.tables + 分区统计（大小/行数）+ sys.triggers */
  override async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const [schema, name] = this.split(table)
    const db = bracketIdent(database)
    const num = (v: any) => (v === null || v === undefined || v === '' ? undefined : Number(v))
    const dt = (v: any) => {
      if (!v) return undefined
      const d = v instanceof Date ? v : new Date(v)
      return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('sv-SE').replace('T', ' ')
    }
    const empty = { recordset: [] as any[] }
    // 基础信息（共享 tableMeta 缓存）/ 统计 / 触发器三路并行（原串行）
    const infoTask = this.req()
      .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
      .query<any>(`SELECT t.create_date, t.modify_date,
                            CAST(ep.value AS nvarchar(4000)) AS comment,
                            (SELECT SUM(p.rows) FROM ${db}.sys.partitions p
                              WHERE p.object_id = t.object_id AND p.index_id IN (0,1)) AS row_count,
                            (SELECT SUM(a.total_pages) * 8 * 1024 FROM ${db}.sys.partitions p
                              JOIN ${db}.sys.allocation_units a ON a.container_id = p.partition_id
                              WHERE p.object_id = t.object_id) AS total_size,
                            (SELECT SUM(a.used_pages) * 8 * 1024 FROM ${db}.sys.partitions p
                              JOIN ${db}.sys.allocation_units a ON a.container_id = p.partition_id
                              WHERE p.object_id = t.object_id AND p.index_id IN (0,1)) AS data_size
                     FROM ${db}.sys.tables t
                     JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
                     LEFT JOIN ${db}.sys.extended_properties ep
                       ON ep.major_id = t.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
                     WHERE s.name = @schema AND t.name = @table`)
      .catch(e => { log.warn('mssql', e); return empty /* 视图或权限不足时只显示基础信息 */ })
    const trigTask = this.req()
      .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
      .query<any>(`SELECT tr.name AS name, OBJECT_DEFINITION(tr.object_id) AS def,
                            tr.is_instead_of_trigger AS instead_of, tr.is_disabled AS disabled,
                            (SELECT STRING_AGG(te.type_desc, ' OR ') FROM ${db}.sys.trigger_events te
                              WHERE te.object_id = tr.object_id) AS events
                     FROM ${db}.sys.triggers tr
                     JOIN ${db}.sys.objects t ON t.object_id = tr.parent_id
                     JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
                     WHERE s.name = @schema AND t.name = @table AND tr.is_ms_shipped = 0
                     ORDER BY tr.name`)
      .then(r => r.recordset.map((x: any) => ({
        name: x.name,
        timing: x.instead_of ? 'INSTEAD OF' : 'AFTER',
        event: [x.events || '', x.disabled ? '(disabled)' : ''].filter(Boolean).join(' '),
        statement: x.def || ''
      })))
      .catch(async e => {
        // STRING_AGG 需 SQL Server 2017+；旧版/权限不足时回退到不带事件的查询
        log.warn('mssql', e)
        try {
          const r = await this.req()
            .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
            .query<any>(`SELECT tr.name AS name, OBJECT_DEFINITION(tr.object_id) AS def,
                              tr.is_instead_of_trigger AS instead_of
                       FROM ${db}.sys.triggers tr
                       JOIN ${db}.sys.objects t ON t.object_id = tr.parent_id
                       JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
                       WHERE s.name = @schema AND t.name = @table AND tr.is_ms_shipped = 0
                       ORDER BY tr.name`)
          return r.recordset.map((x: any) => ({
            name: x.name, timing: x.instead_of ? 'INSTEAD OF' : 'AFTER', statement: x.def || ''
          }))
        } catch (e2) { log.warn('mssql', e2); return null /* 仍失败则保持 supported=false */ }
      })
    const [base, info, triggers] = await Promise.all([
      super.tablePropertiesFresh(database, table), infoTask, trigTask
    ])
    const row: any = info.recordset[0]
    if (row) {
      base.createdAt = dt(row.create_date)
      base.updatedAt = dt(row.modify_date)
      base.comment = row.comment || undefined
      base.rowCount = num(row.row_count)
      base.totalSize = num(row.total_size)
      base.dataSize = num(row.data_size)
      if (base.totalSize !== undefined && base.dataSize !== undefined) {
        base.indexSize = Math.max(0, base.totalSize - base.dataSize)
      }
    }
    if (triggers) {
      base.triggers = triggers
      base.supported.triggers = true
    }
    return base
  }

  async queryFresh(sqlText: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    // 会话池保证同一标签的连续执行落在同一条物理连接上，#temp / @变量 / SET 才能跨语句存活；
    // USE 仍然显式带上，切换标签里的目标库时不必依赖上一条语句的副作用。
    //
    // 例外：CREATE VIEW / PROCEDURE / FUNCTION / TRIGGER 要求「必须是批次里的第一条语句」，
    // 和 USE 拼在一起会直接报 111（编辑器里选了库就永远建不出视图，D-02）。
    // 这种语句先用独立的批次切库，再单独发本体（会话复用保证切库仍然生效）。
    const ownBatch = /^\s*CREATE\s+(?:OR\s+ALTER\s+)?(?:VIEW|PROC|PROCEDURE|FUNC|FUNCTION|TRIGGER|SCHEMA|SYNONYM)\b/i.test(sqlText)
    if (database && ownBatch) await this.runSession(`USE ${bracketIdent(database)};`)
    const prefix = database && !ownBatch ? `USE ${bracketIdent(database)};\n` : ''
    const batches = splitGoBatches(sqlText)
    // 分页取数：单批可分页 SELECT 改写成 OFFSET/FETCH 只取一批；
    // GO 多批 / 不可分页语句回落原路径按总上限截断
    const plan = opts?.paged && batches.length <= 1 ? await this.planPageAsync(sqlText, database, opts.offset || 0, opts.limit) : null
    if (plan) {
      const r = await this.runSession(prefix + plan.sql)
      return this.finalizePaged(this.shape(r, sqlText, t0, plan.fetch), plan, opts?.offset || 0)
    }
    // 直接整段发过去会报语法错误，而且 CREATE VIEW / PROCEDURE 必须独占一个批次。
    if (batches.length > 1) {
      let last: QueryResult | null = null
      let affected = 0
      for (let i = 0; i < batches.length; i++) {
        const res = await this.runSession((i === 0 ? prefix : '') + batches[i])
        affected += res.rowsAffected?.reduce((a: number, b: number) => a + b, 0) ?? 0
        const shaped = this.shape(res, sqlText, t0)
        // 只保留「最后一个有行」的结果；全都没有行时用最后一批的影响行数
        if (shaped.rowCount > 0 || !last) last = shaped
      }
      const out = last || makeResult([], t0, { affectedRows: affected })
      return out.rowCount > 0 ? out : { ...out, affectedRows: affected || out.affectedRows }
    }
    const capPlan = opts?.capRows ? this.planCap(sqlText) : null
    const r = await this.runSession(prefix + (capPlan ? capPlan.sql : sqlText))
    const shaped = this.shape(r, sqlText, t0, capPlan ? capPlan.fetch : undefined)
    return capPlan ? this.finalizeCapped(shaped, capPlan) : shaped
  }

  /** 把一次 batch() 的结果整理成界面用的 QueryResult（多记录集保留成「结果 1/2…」） */
  private shape(r: any, sqlText: string, t0: number, capOverride?: number): QueryResult {
    const cap = capOverride ?? this.maxRowsLimit
    // 前置 USE 会先产生一个空记录集，必须取「最后一个有数据的记录集」，否则 SELECT 结果会被丢掉
    const sets: any[] = (r.recordsets || []).filter((s: any) => Array.isArray(s))
    // 带列元数据的记录集才算「结果」；前置 USE 产生的空记录集没有列，要排除
    const dataSets = sets.filter(s => s.length || (s.columns && Object.keys(s.columns).length))
    const withRows = dataSets.filter(s => s.length)
    const rows = withRows.length ? withRows[withRows.length - 1] : (dataSets.length ? dataSets[dataSets.length - 1] : (r.recordset || []))
    /* 存储过程返回多个记录集时，之前只留下最后一个，前几段结果直接丢掉 */
    const multi: QueryResult['resultSets'] = dataSets.length > 1
      ? dataSets.map(s => {
          const ct = typesOfRecordset(s)
          return { sql: sqlText, result: makeResult(normalizeNaiveTemporalRows(s, ct), t0, { maxRows: cap, homogeneous: true, columnTypes: ct }) }
        })
      : undefined
    if (rows && rows.length) {
      const ct = typesOfRecordset(rows)
      const one = makeResult(normalizeNaiveTemporalRows(rows, ct), t0, { maxRows: cap, homogeneous: true, columnTypes: ct })
      return multi ? { ...one, resultSets: multi } : one
    }
    const affected = r.rowsAffected?.reduce((a: number, b: number) => a + b, 0) ?? 0
    const one = makeResult(rows || [], t0, {
      affectedRows: affected,
      info: bi(`${affected} 行受影响`, `${affected} row(s) affected`),
      // 命中 0 行时也要能出表头类型（SQL Server 的空记录集同样带 columns 元数据）
      columnTypes: typesOfRecordset(rows)
    })
    return multi ? { ...one, resultSets: multi } : one
  }

  /**
   * 只取主键列（无显式排序时的翻页排序依据）。
   * 单条 sys 目录查询 + 进程内缓存：命中后零往返，未命中也只有 1 次，
   * 不必为了排序拉取整套表元数据。
   */
  private async pkOf(database: string, table: string): Promise<string[]> {
    const key = `${database}.${table}`
    const hit = this.pkCache.get(key)
    if (hit) return hit
    const [schema, name] = this.split(table)
    const db = bracketIdent(database)
    try {
      const r = await this.req()
        .input('schema', sql.NVarChar(128), schema).input('table', sql.NVarChar(128), name)
        .query<any>(`SELECT c.name AS COLUMN_NAME
                     FROM ${db}.sys.objects o
                     JOIN ${db}.sys.schemas s ON s.schema_id = o.schema_id
                     JOIN ${db}.sys.columns c ON c.object_id = o.object_id
                     JOIN ${db}.sys.indexes i ON i.object_id = o.object_id AND i.is_primary_key = 1
                     JOIN ${db}.sys.index_columns ic
                       ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.column_id = c.column_id
                     WHERE s.name = @schema AND o.name = @table AND o.type = 'U'
                     ORDER BY ic.key_ordinal`)
      const pk = r.recordset.map((x: any) => x.COLUMN_NAME as string)
      this.pkCache.set(key, pk); if (this.pkCache.size > 500) this.pkCache.delete(this.pkCache.keys().next().value as string)
      return pk
    } catch (e) { log.warn('mssql', e); return [] }
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const parts = opts.table.split('.')
    const schema = parts.length > 1 ? parts[0] : 'dbo'
    const name = parts.length > 1 ? parts.slice(1).join('.') : opts.table
    const full = `${bracketIdent(opts.database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const columnTypes = opts.conditions?.length ? await this.columnTypesOf(opts.database, opts.table) : undefined
    const w = buildWhere(
      opts.conditions,
      { quote: f => bracketIdent(f), ph: i => `@p${i}`, like: 'LIKE', text: col => `CAST(${col} AS NVARCHAR(MAX))`, columnTypes },
      opts.filters
    )
    const where: string[] = []
    if (w.sql) where.push(w.sql)
    if (opts.whereSql && opts.whereSql.trim()) where.push('(' + assertSingleSqlFragment(opts.whereSql, '自定义 WHERE') + ')')
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const bind = (req: any) => { w.params.forEach((v, i) => req.input(`p${i}`, this.infer(v), v == null ? null : v)) } // M9 按类型绑定，不再全 NVarChar
    const { pageSize, offset } = safePageWindow(opts.page, opts.pageSize)
    const plain = isPlainBrowse(opts)
    // 取页 SQL：深分页延迟关联（主键走 pkCache/tableMeta）；L11 浅页无显式排序主键定序、
    // 显式排序补主键 tiebreaker；无主键用 ORDER BY (SELECT NULL) 满足 OFFSET/FETCH
    const rowsTask = (async () => {
      const pk = await this.pkOf(opts.database, opts.table)
      // F-13：无主键时用全部可排序列兜底，避免并列排序键跨页重复/漏行
      let tie: string[] = pk
      if (!pk.length) {
        try {
          const meta = await this.tableMeta(opts.database, opts.table)
          tie = (meta.columns || [])
            .filter(c => !/^(text|ntext|image|xml|geometry|geography|hierarchyid|sql_variant)\b/i.test(String(c.type || '')))
            .map(c => c.name).filter(Boolean)
        } catch (e) { log.warn('mssql', e); /* ignore */ }
      }
      let sqlText = ''
      if (offset >= DEEP_OFFSET) {
        sqlText = deferredJoinSql({
          tableRef: full, pkCols: pk, whereSql, sorts: sortKeys(opts),
          quote: c => bracketIdent(c), offset, limit: pageSize, dialect: 'mssql'
        }) || ''
      }
      if (!sqlText) {
        const sortSql = stableOrderBySql(sortKeys(opts), pk, s => bracketIdent(s), tie) || ' ORDER BY (SELECT NULL)'
        sqlText = `SELECT * FROM ${full}${whereSql}${sortSql} OFFSET ${offset} ROWS FETCH NEXT ${pageSize} ROWS ONLY`
      }
      const req = this.req()
      bind(req)
      return req.query<any>(sqlText)
    })()
    // 计数与取页并行；筛选计数 15s 缓存；裸表读 sys.partitions 估算（跨库用三段式目录）
    const countTask = plain
      ? (() => {
          const c = this.req()
          c.input('schema', sql.NVarChar, schema).input('table', sql.NVarChar, name)
          const db = bracketIdent(opts.database)
          return c.query<any>(
            `SELECT SUM(p.rows) AS c FROM ${db}.sys.partitions p
             JOIN ${db}.sys.tables t ON t.object_id = p.object_id
             JOIN ${db}.sys.schemas s ON s.schema_id = t.schema_id
             WHERE s.name = @schema AND t.name = @table AND p.index_id IN (0,1)`
          ).then(cr => {
            const v = Number(cr.recordset[0]?.c)
            return Number.isFinite(v) && v > 0 ? { total: v, estimated: true } : null
          }).catch(e => { log.warn('mssql', e); return null /* 权限不足时回退 COUNT(*) */ })
        })()
      : this.cachedCount(opts.database, opts.table, whereSql + JSON.stringify(w.params), async () => {
          const c = this.req()
          bind(c)
          const cr = await c.query<any>(`SELECT COUNT(*) AS c FROM ${full}${whereSql}`)
          return Number(cr.recordset[0]?.c || 0)
        }).then(total => ({ total, estimated: false }))
    const [counted, r] = await Promise.all([countTask, rowsTask])
    let total = counted?.total ?? 0
    let totalEstimated = counted?.estimated ?? false
    if (!counted) {
      total = await this.cachedCount(opts.database, opts.table, 'plain', async () => {
        const cr = await this.req().query<any>(`SELECT COUNT(*) AS c FROM ${full}`)
        return Number(cr.recordset[0]?.c || 0)
      })
      totalEstimated = false
    }
    const res = makeResult(normalizeNaiveTemporalRows(r.recordset, typesOfRecordset(r.recordset)), t0, {
      maxRows: Math.max(this.maxRowsLimit, pageSize),
      columnTypes: typesOfRecordset(r.recordset)
    })
    return { ...res, total, totalEstimated }
  }

  async insertFresh(database: string, table: string, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const [schema, name] = this.split(table)
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const req = this.req()
    keys.forEach((k, i) => req.input(`v${i}`, this.infer(row[k]), this.norm(row[k])))
    const s = `INSERT INTO ${full} (${keys.map(k => bracketIdent(k)).join(',')}) VALUES (${keys.map((_, i) => `@v${i}`).join(',')})`
    try { await req.query(s); return { ok: true, message: bi('已插入 1 行', 'Inserted 1 row') } }
    catch (e: any) { return { ok: false, message: e.message } }
  }

  /**
   * M-01：按主键定位行的安全闸。
   * 无主键表用「第一列」拼 WHERE 会一次改写/删除多行（状态栏还报「已应用 1 处」）；
   * 渲染层已阻止这种编辑，这里再在 API 层兜底：无主键直接拒绝，键必须覆盖全部主键列。
   */
  private async keyGuard(database: string, table: string, key: RowKey): Promise<string | null> {
    const pk = await this.pkOf(database, table)
    if (!pk.length) {
      return bi('该表没有主键，无法安全定位行；请在表设计器中设置主键后再编辑', 'This table has no primary key; cannot locate a row safely. Set a primary key in the table designer first')
    }
    const keyNames = Object.keys(key || {}).map(k => k.toLowerCase())
    const missing = pk.filter(k => !keyNames.includes(k.toLowerCase()))
    if (missing.length) {
      return bi(`定位条件缺少主键列：${missing.join(', ')}`, `Row key is missing primary key column(s): ${missing.join(', ')}`)
    }
    return null
  }

  async updateFresh(database: string, table: string, key: RowKey, row: Record<string, any>) {
    const keys = Object.keys(row)
    const kk = Object.keys(key)
    if (!keys.length) return { ok: false, message: bi('没有可更新的字段', 'No updatable columns') }
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const guard = await this.keyGuard(database, table, key)
    if (guard) return { ok: false, message: guard }
    const [schema, name] = this.split(table)
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const req = this.req()
    keys.forEach((k, i) => req.input(`v${i}`, this.infer(row[k]), this.norm(row[k])))
    kk.forEach((k, i) => req.input(`k${i}`, this.infer(key[k]), this.norm(key[k])))
    const sets = keys.map((k, i) => `${bracketIdent(k)} = @v${i}`).join(', ')
    const cond = kk.map((k, i) => `${bracketIdent(k)} = @k${i}`).join(' AND ')
    try {
      const r = await req.query(`UPDATE ${full} SET ${sets} WHERE ${cond}`)
      return affectedResult(r.rowsAffected?.[0] || 0, 'update', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async removeFresh(database: string, table: string, key: RowKey) {
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const guard = await this.keyGuard(database, table, key)
    if (guard) return { ok: false, message: guard }
    const [schema, name] = this.split(table)
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const req = this.req()
    kk.forEach((k, i) => req.input(`k${i}`, this.infer(key[k]), this.norm(key[k])))
    const cond = kk.map((k, i) => `${bracketIdent(k)} = @k${i}`).join(' AND ')
    try {
      const r = await req.query(`DELETE FROM ${full} WHERE ${cond}`)
      return affectedResult(r.rowsAffected?.[0] || 0, 'remove', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async cancel(): Promise<void> {
    // 只取消会话池在途请求（查询窗口），主池元数据/分页不受影响
    for (const r of this.activeRequests) { try { r.cancel() } catch (e) { log.warn('mssql', e); /* ignore */ } }
  }

  /** 批量插入：多行 VALUES + 事务；自动处理 IDENTITY 列 */
  async insertManyFresh(database: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    const metaPool = this.metaPool()
    if (!metaPool) return { ok: false, message: bi('连接未建立', 'Not connected') }
    const keys: string[] = []
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const [schema, name] = this.split(table)
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(name)}`
    const chunkSize = Math.max(1, Math.min(200, Math.floor(1900 / keys.length)))
    let hasIdentity = false
    try {
      const meta = await this.tableMeta(database, table)
      hasIdentity = meta.columns.some(c => c.autoIncrement && keys.includes(c.name))
    } catch (e) { log.warn('mssql', e); /* ignore */ }

    const tx = new sql.Transaction(metaPool)
    try {
      await tx.begin()
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize)
        const req = new sql.Request(tx)
        const valuesSql = chunk.map((_, ri) => `(${keys.map((__, ki) => `@v${ri}_${ki}`).join(',')})`).join(',')
        chunk.forEach((r, ri) => keys.forEach((k, ki) => req.input(`v${ri}_${ki}`, this.infer(r[k]), this.norm(r[k]))))
        const stmt = `INSERT INTO ${full} (${keys.map(k => bracketIdent(k)).join(',')}) VALUES ${valuesSql}`
        if (hasIdentity) {
          await req.batch(`SET IDENTITY_INSERT ${full} ON; ${stmt}; SET IDENTITY_INSERT ${full} OFF;`)
        } else {
          await req.query(stmt)
        }
      }
      await tx.commit()
      return { ok: true, message: bi(`已插入 ${rows.length} 行`, `Inserted ${rows.length} row(s)`) }
    } catch (e: any) {
      try { await tx.rollback() } catch (e) { log.warn('mssql', e); /* ignore */ }
      return { ok: false, message: e?.message || String(e) }
    }
  }

  // ——— 表设计器 ———
  async createTableWithColumnsFresh(database: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    if (!columns.length) throw new Error(bi('至少需要一个字段', 'At least one column is required'))
    const [schema, name] = this.split(table)
    const q = (s: string) => bracketIdent(s)
    const defs = columns.map(c => columnDdl(c, { quote: q, identity: 'mssql' }))
    const pks = columns.filter(c => c.primaryKey).map(c => q(c.name))
    if (pks.length) defs.push(`CONSTRAINT ${q('PK_' + name)} PRIMARY KEY (${pks.join(', ')})`)
    const text = `CREATE TABLE ${q(database)}.${q(schema)}.${q(name)} (\n  ${defs.join(',\n  ')}\n)`
    await this.run(text)
    return [text]
  }

  async alterTableFresh(database: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    const [schema, name] = this.split(table)
    const q = (s: string) => bracketIdent(s)
    const full = `${q(database)}.${q(schema)}.${q(name)}`
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    // M-07：先查表上各列的默认值约束名——改列类型/删列前必须先 DROP CONSTRAINT
    const dfRows = await this.req()
      .input('s', sql.NVarChar, schema).input('t', sql.NVarChar, name)
      .query<any>(`SELECT dc.name AS df, c.name AS col
                   FROM ${q(database)}.sys.default_constraints dc
                   JOIN ${q(database)}.sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
                   JOIN ${q(database)}.sys.tables tb ON tb.object_id = dc.parent_object_id
                   JOIN ${q(database)}.sys.schemas s ON s.schema_id = tb.schema_id
                   WHERE s.name = @s AND tb.name = @t`)
      .catch(e => { log.warn('mssql', e); return { recordset: [] as any[] } })
    const dfByCol = new Map<string, string>()
    for (const r of (dfRows.recordset || [])) dfByCol.set(String(r.col), String(r.df))
    const stmts: string[] = []
    for (const col of plan.drop) {
      const df = dfByCol.get(col)
      if (df) stmts.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(df)}`)
      stmts.push(`ALTER TABLE ${full} DROP COLUMN ${q(col)}`)
    }
    for (const c of plan.add) stmts.push(`ALTER TABLE ${full} ADD ${columnDdl(c, { quote: q, identity: 'mssql' })}`)
    for (const c of plan.modify) {
      const oldName = c.oldName || c.name
      const df = dfByCol.get(oldName) || dfByCol.get(c.name)
      if (df) stmts.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(df)}`)
      if (c.oldName && c.oldName !== c.name) stmts.push(`EXEC sp_rename ${sql_quote(`${schema}.${name}.${c.oldName}`)}, ${sql_quote(c.name)}, 'COLUMN'`)
      // M-08：modify 与 add 共用 safeColumnType（支持 NVARCHAR(MAX)/VARBINARY(MAX)，拦截分号注入）
      const type = safeColumnType(c.type || 'VARCHAR(255)')
      stmts.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${type} ${c.nullable ? 'NULL' : 'NOT NULL'}`)
      // M-08：默认值可修改：删旧约束后按新值重建；传空表示移除默认值
      if (c.defaultValue != null && String(c.defaultValue).trim() !== '') {
        const def = safeDefault(String(c.defaultValue))
        const cname = `DF_${name}_${c.name}`.slice(0, 120)
        stmts.push(`ALTER TABLE ${full} ADD CONSTRAINT ${q(cname)} DEFAULT ${def} FOR ${q(c.name)}`)
      }
    }
    if (plan.primaryKey) {
      const current = await this.tableMetaFresh(database, table)
      const next = plan.primaryKey.filter(Boolean)
      if (next.join(',') !== current.primaryKeys.join(',')) {
        if (current.primaryKeys.length) {
          const cons = await this.req().input('s', sql.NVarChar, schema).input('t', sql.NVarChar, name)
            .query<any>(`SELECT kc.name FROM ${q(database)}.sys.key_constraints kc
                         JOIN ${q(database)}.sys.tables tb ON tb.object_id = kc.parent_object_id
                         JOIN ${q(database)}.sys.schemas s ON s.schema_id = tb.schema_id
                         WHERE kc.type = 'PK' AND s.name = @s AND tb.name = @t`)
          const cname = cons.recordset?.[0]?.name
          if (cname) stmts.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(cname)}`)
        }
        if (next.length) stmts.push(`ALTER TABLE ${full} ADD CONSTRAINT ${q('PK_' + name)} PRIMARY KEY (${next.map(q).join(', ')})`)
      }
    }
    // M-06：整批 DDL 放进事务，任一步失败回滚，表不会停在「主键已删未建」的中间态
    const tx = new sql.Transaction(pool)
    try {
      await tx.begin()
      for (const s of stmts) {
        this.noteSql(s)
        await new sql.Request(tx).query(s)
      }
      await tx.commit()
    } catch (e) {
      try { await tx.rollback() } catch (e2) { log.warn('mssql', e2); /* ignore */ }
      throw e
    }
    return stmts
  }

  async objectDefinition(database: string, kind: string, name: string): Promise<string> {
    if (kind === 'table') {
      // tableMeta 已经算出表 DDL（见 buildCreateTable），直接复用，避免两边互相递归
      return (await this.tableMeta(database, name)).ddl || ''
    }
    const [schema, obj] = this.split(name)
    const r = await this.req()
      .input('full', sql.NVarChar, `${schema}.${obj}`)
      .query<any>(`SELECT OBJECT_DEFINITION(OBJECT_ID(@full)) AS def`)
    return String(r.recordset?.[0]?.def || '')
  }

  // ——— 对象管理（DDL） ———
  async createDatabaseFresh(name: string): Promise<void> {
    await this.run(`CREATE DATABASE ${bracketIdent(name)}`)
  }
  async dropDatabaseFresh(name: string): Promise<void> {
    await this.run(`ALTER DATABASE ${bracketIdent(name)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${bracketIdent(name)}`)
  }
  async createObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('请使用 SQL 编辑器创建该对象', 'Use the SQL editor to create this object'))
    const [schema, obj] = this.split(name)
    await this.run(`CREATE TABLE ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)} (id BIGINT IDENTITY(1,1) PRIMARY KEY)`)
  }
  async listChecks(database: string, table: string): Promise<CheckConstraint[]> {
    const [schema, obj] = this.split(table)
    const r = await this.run(
      `SELECT cc.name, cc.definition FROM ${bracketIdent(database)}.sys.check_constraints cc
       JOIN ${bracketIdent(database)}.sys.objects o ON o.object_id = cc.parent_object_id
       JOIN ${bracketIdent(database)}.sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = ${bracketIdent(schema)} AND o.name = ${bracketIdent(obj)}`)
    return (r.recordset || []).map((x: any) => ({ name: x.name, expression: String(x.definition || '').replace(/^\(|\)$/g, '') }))
  }
  async addCheckFresh(database: string, table: string, name: string, expression: string): Promise<string> {
    const [schema, obj] = this.split(table)
    const sql = `ALTER TABLE ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)} ADD CONSTRAINT ${bracketIdent(name)} CHECK (${assertSingleSqlFragment(expression, 'CHECK 表达式')})`
    await this.run(sql)
    return sql
  }
  async dropCheckFresh(database: string, table: string, name: string): Promise<string> {
    const [schema, obj] = this.split(table)
    const sql = `ALTER TABLE ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)} DROP CONSTRAINT ${bracketIdent(name)}`
    await this.run(sql)
    return sql
  }

  async dropObjectFresh(database: string, kind: string, name: string): Promise<void> {
    const [schema, obj] = this.split(name)
    const kw = kind === 'view' ? 'VIEW' : kind === 'procedure' ? 'PROCEDURE' : kind === 'function' ? 'FUNCTION' : 'TABLE'
    // DROP VIEW / PROCEDURE / FUNCTION 不接受库名前缀（报 “does not allow specifying the database name”，D-04），
    // 只有 DROP TABLE 能以四部分名删除；可编程对象先 USE 再删
    if (kw !== 'TABLE') {
      await this.run(`USE ${bracketIdent(database)}; DROP ${kw} IF EXISTS ${bracketIdent(schema)}.${bracketIdent(obj)}`)
      return
    }
    await this.run(`DROP ${kw} IF EXISTS ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)}`)
  }
  async renameObjectFresh(database: string, _kind: string, oldName: string, newName: string): Promise<void> {
    const [schema, obj] = this.split(oldName)
    const [, nw] = this.split(newName)
    // sp_rename 的对象名只接受 [schema.]object，不能带库名前缀（带库名会报
    // “No item by the name of 'db.tbl' could be found”，D-03）；先切库再改名
    await this.run(`USE ${bracketIdent(database)}; EXEC sp_rename ${sql_quote(`${schema}.${obj}`)}, ${sql_quote(nw)}`)
  }
  async truncateObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('仅支持清空数据表', 'Only tables can be truncated'))
    const [schema, obj] = this.split(name)
    await this.run(`TRUNCATE TABLE ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)}`)
  }

  /** 复制表：SELECT INTO 复制结构与数据；仅结构时加 WHERE 1=0（targetDb 用于跨库粘贴） */
  async copyTableFresh(database: string, table: string, newName: string, withData: boolean, targetDb?: string): Promise<string[]> {
    const [schema, obj] = this.split(table)
    const [ns, nobj] = newName.includes('.') ? this.split(newName) : [schema, newName]
    const sql = `SELECT * INTO ${bracketIdent(targetDb || database)}.${bracketIdent(ns)}.${bracketIdent(nobj)} FROM ${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)}${withData ? '' : ' WHERE 1 = 0'}`
    await this.run(sql)
    return [sql]
  }

  /**
   * 表维护：DBCC CHECKTABLE / 重建索引 / 更新统计信息。
   * 注意 DBCC 的对象名是**字符串字面量**，不能再套方括号，否则会报语法错。
   */
  async maintainTableFresh(database: string, table: string, op: string): Promise<MaintainResult> {
    const [schema, obj] = this.split(table)
    const full = `${bracketIdent(database)}.${bracketIdent(schema)}.${bracketIdent(obj)}`
    const literal = `${database}.${schema}.${obj}`.replace(/'/g, "''")
    let sql: string
    switch (op) {
      case 'optimize': sql = `ALTER INDEX ALL ON ${full} REBUILD`; break
      case 'analyze': sql = `UPDATE STATISTICS ${full}`; break
      case 'repair': sql = `DBCC CHECKTABLE(N'${literal}', REPAIR_FAST)`; break
      case 'check': sql = `DBCC CHECKTABLE(N'${literal}')`; break
      default: throw new Error(bi(`不支持的维护操作: ${op}`, `Unsupported maintain operation: ${op}`))
    }
    const r = await this.query(sql)
    const lines = (r.rows || []).map((row: any) =>
      Object.values(row).map(v => (v == null ? '' : String(v))).join('  ·  '))
    // DBCC / ALTER INDEX 正常时不会返回结果集，只发一条 info 消息（适配器不转发），
    // 所以没有行时给一句明确的「无错误输出」，而不是把执行的 SQL 当结果回显。
    return { sql: [sql], lines: lines.length ? lines : [bi('已执行，数据库未报告错误', 'Executed; the database reported no errors')] }
  }

  // ——— 索引 / 外键 / 服务器信息 ———
  async createIndexFresh(database: string, table: string, index: IndexMeta): Promise<string> {
    const q = (s: string) => bracketIdent(s)
    const [schema, name] = this.split(table)
    const sql = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(database)}.${q(schema)}.${q(name)} (${index.columns.map(q).join(', ')})`
    await this.run(sql)
    return sql
  }
  async dropIndexFresh(database: string, table: string, name: string): Promise<string> {
    const q = (s: string) => bracketIdent(s)
    const [schema, tbl] = this.split(table)
    const sql = `DROP INDEX ${q(name)} ON ${q(database)}.${q(schema)}.${q(tbl)}`
    await this.run(sql)
    return sql
  }
  async addForeignKeyFresh(database: string, table: string, fk: ForeignKeyMeta): Promise<string> {
    const q = (s: string) => bracketIdent(s)
    const [schema, name] = this.split(table)
    const [refSchema, refName] = this.split(fk.refTable)
    const sql = `ALTER TABLE ${q(database)}.${q(schema)}.${q(name)} WITH CHECK ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(q).join(', ')}) `
      + `REFERENCES ${q(database)}.${q(refSchema)}.${q(refName)} (${fk.refColumns.map(q).join(', ')})`
      + (normalizeFkAction(fk.onDelete, 'mssql') ? ` ON DELETE ${normalizeFkAction(fk.onDelete, 'mssql')}` : '')
    await this.run(sql)
    return sql
  }
  async dropForeignKeyFresh(database: string, table: string, name: string): Promise<string> {
    const q = (s: string) => bracketIdent(s)
    const [schema, tbl] = this.split(table)
    const sql = `ALTER TABLE ${q(database)}.${q(schema)}.${q(tbl)} DROP CONSTRAINT ${q(name)}`
    await this.run(sql)
    return sql
  }
  async users(): Promise<DbUser[]> {
    try {
      const [r, s] = await Promise.all([
        this.req().query<any>(`SELECT name, type_desc, is_disabled, principal_id
          FROM sys.server_principals
          WHERE type IN ('S','U','G','R') AND name NOT LIKE '##%' ORDER BY name`),
        this.req().query<any>(`SELECT p.name FROM sys.server_role_members m
          JOIN sys.server_principals r ON r.principal_id = m.role_principal_id
          JOIN sys.server_principals p ON p.principal_id = m.member_principal_id
          WHERE r.name = 'sysadmin'`).catch(e => { log.warn('mssql', e); return { recordset: [] as any[] } })
      ])
      const sysadmin = new Set<string>((s.recordset as any[]).map(row => row.name))
      return r.recordset.map((x: any) => ({
        name: x.name,
        isRole: String(x.type_desc).includes('ROLE'),
        superuser: sysadmin.has(x.name),
        canLogin: !x.is_disabled && !String(x.type_desc).includes('ROLE'),
        note: x.type_desc
      }))
    } catch (e: any) {
      return [{ name: '-', note: e?.message || String(e) }]
    }
  }
  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const empty = { recordset: [] as any[] }
      const [v, s, sz, w] = await Promise.all([
        this.req().query<any>(`SELECT @@VERSION AS v, @@SERVERNAME AS n, SERVERPROPERTY('Edition') AS e`),
        this.req().query<any>(`SELECT
            (SELECT COUNT(*) FROM sys.dm_exec_sessions) AS sessions,
            (SELECT COUNT(*) FROM sys.dm_exec_requests) AS requests,
            (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE status = 'running') AS running,
            (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS user_sessions,
            (SELECT SUM(CAST(size AS BIGINT)) * 8 FROM sys.master_files) AS kb_total`),
        this.req().query<any>(`SELECT TOP 15 t.name AS name, SUM(p.rows) AS rows_,
            SUM(a.total_pages) * 8 AS kb
          FROM sys.tables t
          JOIN sys.indexes i ON i.object_id = t.object_id
          JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id = i.index_id
          JOIN sys.allocation_units a ON a.container_id = p.partition_id
          GROUP BY t.name ORDER BY kb DESC`).catch(e => { log.warn('mssql', e); return empty }),
        this.req().query<any>(`SELECT TOP 20
            r.session_id, s.login_name, r.status, r.command,
            r.total_elapsed_time / 1000 AS elapsed_ms, SUBSTRING(t.text, 1, 80) AS stmt
          FROM sys.dm_exec_requests r
          LEFT JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
          OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
          WHERE r.session_id <> @@SPID`)
      ])
      const row = v.recordset?.[0] || {}
      out.push({ key: 'server', value: String(row.n || '-'), group: 'Server' })
      out.push({ key: 'version', value: String(row.v || '').split('\n')[0] || '-', group: 'Server' })
      out.push({ key: 'edition', value: String(row.e || '-'), group: 'Server' })
      for (const [k, val] of Object.entries(s.recordset?.[0] || {})) {
        if (k === 'kb_total') out.push({ key: 'database_size_mb', value: (Number(val) / 1024).toFixed(1), group: 'Storage' })
        else out.push({ key: k, value: String(val), group: 'Sessions' })
      }
      for (const r of sz.recordset as any[]) {
        out.push({ key: r.name, value: Number(r.rows_ || 0).toLocaleString() + ' 行 · ' + (Number(r.kb) / 1024).toFixed(2) + ' MB', group: 'Top tables' })
      }
      for (const r of w.recordset as any[]) {
        out.push({ key: `${r.session_id} · ${r.login_name || '-'}`, value: `${r.status}/${r.command} · ${r.elapsed_ms}ms · ${r.stmt || ''}`, group: 'Active' })
      }
    } catch (e: any) {
      out.push({ key: 'error', value: e?.message || String(e), group: 'Error' })
    }
    return out
  }
  async explain(sqlText: string, database?: string, _timeoutMs = 0): Promise<QueryResult> {
    const head = sqlText.trim().slice(0, 10).toUpperCase()
    if (!/^(SELECT|WITH|INSERT|UPDATE|DELETE)/.test(head)) {
      throw new Error(bi('仅支持对 SELECT/INSERT/UPDATE/DELETE 语句生成执行计划', 'Execution plan is only available for SELECT/INSERT/UPDATE/DELETE'))
    }
    const t0 = Date.now()
    /**
     * SQL Server 要求 SET SHOWPLAN 语句必须是批次里唯一的语句，
     * 原来的写法把 ON / 业务 SQL / OFF 塞进一批，必报
     * 「The SET SHOWPLAN statements must be the only statements in the batch」。
     * 这里拆成独立批次，并在会话池（max:1，物理连接固定）上执行，保证 SET 状态跨批保留。
     */
    // 每个批次用一个新 Request（一个 Request 只能执行一次）；sessionPool max:1
    // 保证这些 Request 落在同一条物理连接上，SET SHOWPLAN 状态才跨批有效。
    try {
      if (database) await this.sessionReq().batch(`USE ${bracketIdent(database)}`)
      await this.sessionReq().batch('SET SHOWPLAN_ALL ON')
      // SHOWPLAN 打开后，batch 不再执行 SQL，而是返回该语句的估计执行计划行
      const plan = await this.sessionReq().batch(sqlText)
      const rows = (plan?.recordset || []) as any[]
      return makeResult(rows, t0, { maxRows: this.maxRowsLimit })
    } finally {
      // 无论成功失败都要关掉 SHOWPLAN，否则这条会话后续所有查询都只返回计划
      try { await this.sessionReq().batch('SET SHOWPLAN_ALL OFF') } catch (e) { log.warn('mssql', e) }
    }
  }

  private split(t: string): [string, string] {
    const p = t.split('.')
    return p.length > 1 ? [p[0], p.slice(1).join('.')] : ['dbo', t]
  }
  private infer(v: any): any {
    if (typeof v === 'number') return Number.isInteger(v) ? sql.Int : sql.Float
    if (typeof v === 'boolean') return sql.Bit
    if (v instanceof Date) return sql.DateTime2
    // M-02：norm() 会把带偏移 ISO 串转成 Date，类型推断必须与 norm 一致；
    // 旧实现推断成 NVarChar 却传入 Date → 「Validation failed for parameter 'v0'. Invalid string.」
    if (typeof v === 'string' && isTzAwareIso(v)) return sql.DateTimeOffset
    if (Buffer.isBuffer(v) || (v && typeof v === 'object' && v.__binary)) return sql.VarBinary(sql.MAX)
    return sql.NVarChar
  }
  private norm(v: any): any {
    if (v === undefined || v === null) return null
    const bin = decodeBinaryValue(v); if (bin) return bin
    if (isTzAwareIso(v)) return new Date(v) // M12：naive ISO 文本不误转
    if (typeof v === 'object') return JSON.stringify(v)
    return v
  }
}

/** T-SQL 字符串字面量（用于 sp_rename 等系统存储过程） */
function sql_quote(s: string): string {
  return `'${String(s).replaceAll("'", "''")}'`
}
