import { Pool } from 'pg'
import { log } from '../services/log'
import { readFileSync } from 'node:fs'
import { BaseAdapter, makeResult, quoteIdent, columnDdl, buildWhere, isPlainBrowse, pgTriggerTimingEvent, sortKeys, type QueryExecOptions, type CountOptions, decodeBinaryValue } from './base'
import { deferredJoinSql, DEEP_OFFSET } from './perf'
import { bi } from '../../shared/i18n'
import { normalizeFkAction, assertSingleSqlFragment, affectedResult, propNum as num } from '../../shared/batchM'
import { safePageWindow } from '../../shared/security'
import { stableOrderBySql } from '../../shared/batchL'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, TableProperties
} from '../../shared/types'

const SYSTEM_DBS = new Set(['postgres', 'template0', 'template1'])

/** PostgreSQL 类型 OID → 可读类型名（只列常用，结果网格判数值列 / 表头类型行用） */
const PG_TYPE: Record<number, string> = {
  16: 'bool', 20: 'bigint', 21: 'smallint', 23: 'int', 25: 'text', 26: 'oid',
  700: 'float', 701: 'double', 790: 'money', 1043: 'varchar', 1082: 'date',
  1114: 'timestamp', 1184: 'timestamptz', 1560: 'bit', 1562: 'varbit',
  1700: 'decimal', 2950: 'uuid'
}

function typesOfPgFields(fields: any[] | undefined): Record<string, string> | undefined {
  if (!fields?.length) return undefined
  const out: Record<string, string> = {}
  for (const f of fields) {
    if (!f?.name) continue
    out[f.name] = PG_TYPE[f.dataTypeID] || ''
  }
  return out
}

/** PostgreSQL 适配器（pg 驱动，纯 JS，无原生依赖） */
function readFileSafe(p?: string): string | undefined {
  if (!p) return undefined
  try { return readFileSync(p, 'utf8') } catch (e) { log.warn('postgres', e); return undefined }
}

export class PostgresAdapter extends BaseAdapter {
  /** 服务端分页续取：LIMIT/OFFSET 改写 */
  protected pagingDialect = 'postgres' as const
  private pool: Pool | null = null
  /** 本次查询的 backend pid，停止时只取消它，避免误杀同库其它会话 */
  private activePids = new Set<number>()

  /** 建议值走连接池（不占查询窗口的专用 client、不污染 cancel 的 pid）；基类超时竞速兜底 */
  override async distinctValuesFresh(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const col = quoteIdent(column)
    const n = Math.max(1, Math.min(1000, limit))
    const r = await this.q<any>(
      `SELECT DISTINCT ${col} AS v FROM ${quoteIdent(database)}.${quoteIdent(table)} WHERE ${col} IS NOT NULL ORDER BY 1 LIMIT ${n}`
    )
    return r.rows.map((x: any) => String(x.v ?? '')).filter(v => v !== '' && v !== 'null')
  }

  async connect(): Promise<void> {
    this.pool = new Pool({
      host: this.cfg.host,
      port: this.cfg.port || 5432,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database || 'postgres',
      ssl: this.cfg.ssl?.enabled ? {
        rejectUnauthorized: this.cfg.ssl.rejectUnauthorized !== false,
        ca: readFileSafe(this.cfg.ssl.caPath),
        cert: readFileSafe(this.cfg.ssl.certPath),
        key: readFileSafe(this.cfg.ssl.keyPath)
      } : undefined,
      // P2-3：shared/standalone 池 max 4（元数据+作业）；session 角色
      // 每标签只留 max 1 的会话池，同一物理 client 跨语句复用，
      // 事务/临时表/search_path 不串标签，元数据与 COUNT 借 shared 池。
      max: this.role === 'session' ? 1 : 4,
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: this.role === 'session' ? 0 : 30000
    })
    const c = await this.pool.connect()
    c.release()
  }

  async close(): Promise<void> {
    try { await this.pool?.end() } catch (e) { log.warn('postgres', e); /* ignore */ }
    this.pool = null
  }

  /** 元数据池：session 角色借 shared 的池，其余用自己的 */
  private metaPool(): Pool | null {
    if (this.role === 'session') return (this.metaPeer as PostgresAdapter | null)?.pool || this.pool
    return this.pool
  }

  async ping(): Promise<boolean> {
    const pool = this.metaPool()
    if (!pool) return false
    try { await pool.query('SELECT 1'); return true } catch (e) { log.warn('postgres', e); return false }
  }

  /**
   * P2-4 meta 通道 COUNT：从共享池借一个 client，SET search_path
   * 只作用于借出的连接，归还前 RESET；多标签并行（池 max 4 为上限），
   * 取消只 pg_cancel_backend 这一次 COUNT 的 pid，不误杀会话查询。
   */
  protected override async countQueryFresh(
    sqlText: string, database: string | undefined, timeoutMs: number,
    registerCancel?: CountOptions['registerCancel']
  ): Promise<any> {
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    this.noteSql(sqlText)
    let cancelled = false
    let pid = 0
    registerCancel?.(async () => {
      cancelled = true
      if (!pid) return
      try { await pool.query('SELECT pg_cancel_backend($1)', [pid]) }
      catch (e) { log.warn('postgres', e); /* 已结束时忽略，生成号仍丢弃旧结果 */ }
    })
    const client = await pool.connect()
    let destroy = false
    try {
      if (cancelled) throw new Error(bi('计算总数已取消', 'Row count cancelled'))
      if (database && database !== this.currentDb()) {
        await client.query(`SET search_path TO ${quoteIdent(database)}`)
      }
      const pidRows = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      pid = pidRows.rows[0]?.pid || 0
      if (cancelled && pid) await pool.query('SELECT pg_cancel_backend($1)', [pid]).catch((e: any) => log.warn('postgres', e))
      const r: any = timeoutMs
        ? await client.query({ text: sqlText, query_timeout: timeoutMs } as any)
        : await client.query(sqlText)
      const row = r.rows?.[0]
      return row && typeof row === 'object' ? Object.values(row)[0] : undefined
    } catch (e) {
      destroy = true // 被取消/出错的 client 不还池，避免残留状态
      throw e
    } finally {
      if (!destroy) {
        try { await client.query('RESET search_path') } catch (e) { log.warn('postgres', e); destroy = true }
      }
      client.release(destroy ? new Error('count client discarded') : undefined)
    }
  }

  private async q<T = any>(text: string, params: any[] = [], database?: string): Promise<{ rows: T[] }> {
    // pg 的 QueryResult 泛型与自定义类型不完全兼容，这里统一按 T[] 处理
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    this.noteSql(text)
    if (database && database !== this.currentDb()) {
      const c = await pool.connect()
      try {
        await c.query(`SET search_path TO ${quoteIdent(database)}`)
        return await c.query<any>(text, params) as any
      } finally {
        // 归还连接前必须复位，否则 search_path 会残留到池中其它请求
        try { await c.query('RESET search_path') } catch (e) { log.warn('postgres', e); /* ignore */ }
        c.release()
      }
    }
    return await pool.query<any>(text, params) as any
  }

  private currentDb(): string { return this.cfg.database || 'postgres' }

  async listDatabases(): Promise<string[]> {
    const r = await this.q<{ datname: string }>(`SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname`)
    return r.rows.map(x => x.datname).filter(n => !SYSTEM_DBS.has(n))
  }

  async listObjectsFresh(database: string): Promise<DbObject[]> {
    // 表/视图与函数互不依赖，池上并行（原串行 2 轮）
    const [rel, fns] = await Promise.all([
      this.q<any>(
        `SELECT c.relname AS name, c.relkind AS kind, obj_description(c.oid) AS comment
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f')
         ORDER BY c.relname`, [database]),
      this.q<any>(
        `SELECT p.proname AS name, p.prokind AS kind FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.prokind IN ('f','p') ORDER BY p.proname`, [database])
    ])
    const out: DbObject[] = rel.rows.map((r: any) => ({
      kind: r.kind === 'v' || r.kind === 'm' ? 'view' : 'table',
      name: r.name,
      container: database,
      meta: { schema: database, comment: r.comment || '' }
    }))
    for (const f of fns.rows) out.push({ kind: f.kind === 'p' ? 'procedure' : 'function', name: f.name, container: database })
    return out
  }

  private typeText(r: any): string {
    // format_type 会给出带长度/精度的完整类型（如 character varying(50)）
    const base = String(r.data_type || '')
    const map: Record<string, string> = {
      'character varying': `varchar(${r.character_maximum_length ?? 255})`,
      character: `char(${r.character_maximum_length ?? 1})`,
      'timestamp without time zone': 'timestamp',
      'timestamp with time zone': 'timestamptz',
      'time without time zone': 'time'
    }
    if (r.numeric_precision && /numeric|decimal/.test(base)) return `${base}(${r.numeric_precision},${r.numeric_scale ?? 0})`
    return map[base] || base
  }

  async tableMetaFresh(database: string, table: string): Promise<TableMeta> {
    // 列/主键/索引/外键/类型 5 条互不依赖，池上并行（原串行 5 轮，视图再加 DDL 1 轮）
    const empty = { rows: [] as any[] }
    const warnings: string[] = []
    const [cols, pk, ix, fk, k] = await Promise.all([
      this.q<any>(
        `SELECT c.column_name, c.data_type, c.character_maximum_length, c.numeric_precision, c.numeric_scale,
                c.is_nullable, c.column_default, c.ordinal_position, c.is_identity,
                col_description(pgc.oid, c.ordinal_position) AS comment
         FROM information_schema.columns c
         JOIN pg_class pgc ON pgc.relname = c.table_name
         JOIN pg_namespace pgn ON pgn.oid = pgc.relnamespace AND pgn.nspname = c.table_schema
         WHERE c.table_schema = $1 AND c.table_name = $2
         ORDER BY c.ordinal_position`, [database, table]),
      this.q<any>(
        `SELECT a.attname AS name FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
         WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2`, [database, table]),
      this.q<any>(
        `SELECT i.relname AS name, ix.indisunique AS uniq, ix.indisprimary AS pk, a.attname AS col, k.ord
         FROM pg_index ix
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.ord`, [database, table]
      ).catch(e => { log.warn('postgres', e); warnings.push(bi('索引读取失败（可能无权限）', 'Failed to read indexes (permission?)')); return empty }),
      this.q<any>(
        `SELECT tc.constraint_name AS name, kcu.column_name AS col, ccu.table_name AS ref_table, ccu.column_name AS ref_col,
                rc.delete_rule AS on_delete, rc.update_rule AS on_update, kcu.ordinal_position AS ord
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
         JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
         JOIN information_schema.referential_constraints rc ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2
         ORDER BY tc.constraint_name, kcu.ordinal_position`, [database, table]
      ).catch(e => { log.warn('postgres', e); warnings.push(bi('外键读取失败（可能无权限）', 'Failed to read foreign keys (permission?)')); return empty }),
      this.q<any>(`SELECT relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2`, [database, table]
      ).catch(e => { log.warn('postgres', e); return empty })
    ])
    const primaryKeys = pk.rows.map((r: any) => r.name as string)
    const columns: ColumnMeta[] = cols.rows.map((r: any) => ({
      name: r.column_name,
      type: this.typeText(r),
      nullable: r.is_nullable === 'YES',
      defaultValue: r.column_default ?? null,
      primaryKey: primaryKeys.includes(r.column_name),
      autoIncrement: r.is_identity === 'YES' || /nextval\(/.test(String(r.column_default || '')),
      comment: r.comment || '',
      ordinal: r.ordinal_position
    }))
    const ixMap = new Map<string, IndexMeta>()
    for (const r of ix.rows as any[]) {
      let item = ixMap.get(r.name)
      if (!item) { item = { name: r.name, columns: [], unique: !!r.uniq, primary: !!r.pk }; ixMap.set(r.name, item) }
      item.columns.push(r.col)
    }
    const fkMap = new Map<string, ForeignKeyMeta>()
    for (const r of fk.rows as any[]) {
      let item = fkMap.get(r.name)
      if (!item) { item = { name: r.name, columns: [], refTable: r.ref_table, refColumns: [], onDelete: r.on_delete, onUpdate: r.on_update }; fkMap.set(r.name, item) }
      item.columns.push(r.col)
      item.refColumns.push(r.ref_col)
    }
    const rk = k.rows[0]?.relkind
    const kind: TableMeta['kind'] = rk === 'v' || rk === 'm' ? 'view' : 'table'
    let ddl = ''
    // 只有视图才走 objectDefinition；表 DDL 直接由列信息拼（objectDefinition 的表分支会回调
    // tableMeta，二者互相 await 会无限递归，把连接池占满 —— 与 SQL Server 同一个坑）
    if (kind === 'view') { try { ddl = await this.objectDefinition(database, 'view', table) } catch (e) { log.warn('postgres', e); /* ignore */ } }
    if (!ddl) ddl = this.buildCreateTable(database, table, columns, primaryKeys)
    return { name: table, kind, columns, primaryKeys, indexes: [...ixMap.values()], foreignKeys: [...fkMap.values()], ddl, warnings: warnings.length ? warnings : undefined }
  }

  /** 由列/主键信息拼 CREATE TABLE（objectDefinition 的表分支共用） */
  private buildCreateTable(database: string, name: string, columns: ColumnMeta[], primaryKeys: string[]): string {
    const q = (s: string) => quoteIdent(s, '"')
    const defs = columns.map(c => {
      let s = `${q(c.name)} ${/serial/i.test(c.type) ? c.type : c.type}`
      if (c.autoIncrement && !/serial/i.test(c.type)) s = `${q(c.name)} BIGSERIAL`
      else {
        if (!c.nullable) s += ' NOT NULL'
        if (c.defaultValue) s += ` DEFAULT ${c.defaultValue}`
      }
      return s
    })
    if (primaryKeys.length) defs.push(`PRIMARY KEY (${primaryKeys.map(q).join(', ')})`)
    return `CREATE TABLE ${q(database)}.${q(name)} (\n  ${defs.join(',\n  ')}\n);`
  }

  /** 表属性：pg_class 统计 + 触发器；database 参数在本适配器里是 schema 名 */
  override async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const empty = { rows: [] as any[] }
    // 基础信息（共享 tableMeta 缓存）/ 统计 / 触发器三路并行
    const [base, stats, trgs] = await Promise.all([
      super.tablePropertiesFresh(database, table),
      this.q<any>(
        `SELECT c.reltuples::bigint AS rows_est,
                pg_total_relation_size(c.oid) AS total_size,
                pg_relation_size(c.oid) AS data_size,
                pg_indexes_size(c.oid) AS index_size,
                obj_description(c.oid) AS comment,
                am.amname AS engine
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_am am ON am.oid = c.relam
         WHERE n.nspname = $1 AND c.relname = $2`, [database, table]
      ).catch(e => { log.warn('postgres', e); return empty }),
      this.q<any>(
        `SELECT t.tgname AS name, t.tgtype AS tgtype, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
         ORDER BY t.tgname`, [database, table]
      ).catch(e => { log.warn('postgres', e); return null })
    ])
    const row: any = stats.rows[0]
    if (row) {
      base.rowCount = num(row.rows_est) !== undefined && Number(row.rows_est) >= 0 ? Number(row.rows_est) : undefined
      base.totalSize = num(row.total_size)
      base.dataSize = num(row.data_size)
      base.indexSize = num(row.index_size)
      base.comment = row.comment || undefined
      base.engine = row.engine || undefined
    }
    if (trgs) {
      base.triggers = trgs.rows.map((x: any) => ({ name: x.name, ...pgTriggerTimingEvent(x.tgtype), statement: x.def || '' }))
      base.supported.triggers = true
    }
    return base
  }

  async queryFresh(sqlText: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    // 用专用 client 执行查询并记录其 backend pid，使「停止」只取消本次查询
    if (!this.pool) throw new Error(bi('连接未建立', 'Not connected'))
    const client = await this.pool.connect()
    try {
      if (database && database !== this.currentDb()) await client.query(`SET search_path TO ${quoteIdent(database)}`)
      const pidRows = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const pid = pidRows.rows[0]?.pid
      if (pid) this.activePids.add(pid)
      try {
      const plan = opts?.paged ? await this.planPageAsync(sqlText, database, opts.offset || 0, opts.limit) : null
      const capPlan = !plan && opts?.capRows ? this.planCap(sqlText) : null
      const effective = plan || capPlan
      const timeoutMs = this.timeoutOf(opts)
      const r: any = timeoutMs
        ? await client.query({ text: effective ? effective.sql : sqlText, query_timeout: timeoutMs } as any)
        : await client.query(effective ? effective.sql : sqlText)
      if (Array.isArray(r.rows) && r.rows.length) {
        const res = makeResult(r.rows, t0, {
          maxRows: effective ? effective.fetch : this.maxRowsLimit,
          homogeneous: true,
          columnTypes: typesOfPgFields(r.fields)
        })
        if (plan) return this.finalizePaged(res, plan, opts?.offset || 0)
        return capPlan ? this.finalizeCapped(res, capPlan) : res
      }
      const affected = r.rowCount ?? 0
      // SELECT 命中 0 行：r.rows 为空但仍有 fields，表头照样能显示列名和类型
      const empty = makeResult([], t0, { affectedRows: affected, info: bi(`${affected} 行受影响`, `${affected} row(s) affected`), columnTypes: typesOfPgFields(r.fields) })
      if (!affected && Array.isArray(r.fields) && r.fields.length) empty.columns = r.fields.map((f: any) => f.name)
      if (plan) return this.finalizePaged(empty, plan, opts?.offset || 0)
      return capPlan ? this.finalizeCapped(empty, capPlan) : empty
      } finally {
        if (pid) this.activePids.delete(pid)
      }
    } finally {
      try { await client.query('RESET search_path') } catch (e) { log.warn('postgres', e); /* ignore */ }
      client.release()
    }
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const table = `${quoteIdent(opts.database)}.${quoteIdent(opts.table)}`
    const columnTypes = opts.conditions?.length ? await this.columnTypesOf(opts.database, opts.table) : undefined
    const w = buildWhere(
      opts.conditions,
      { quote: f => quoteIdent(f), ph: i => `$${i + 1}`, like: 'ILIKE', text: col => `CAST(${col} AS TEXT)`, columnTypes },
      opts.filters
    )
    const params = w.params
    const where: string[] = []
    if (w.sql) where.push(w.sql)
    if (opts.whereSql && opts.whereSql.trim()) where.push('(' + assertSingleSqlFragment(opts.whereSql, '自定义 WHERE') + ')')
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const { pageSize, offset } = safePageWindow(opts.page, opts.pageSize)
    const plain = isPlainBrowse(opts)
    // L11：浅页主键定序 / 显式排序补主键 tiebreaker（同 mysql）
    const rowsSql = async (): Promise<string> => {
      const { pk, tie } = await this.pageSortCols(opts.database, opts.table)
      if (offset >= DEEP_OFFSET) {
        const dj = deferredJoinSql({
          tableRef: table, pkCols: pk, whereSql, sorts: sortKeys(opts),
          quote: c => quoteIdent(c), offset, limit: pageSize, dialect: 'limit'
        })
        if (dj) return dj
      }
      const sortSql = stableOrderBySql(sortKeys(opts), pk, s => quoteIdent(s), tie)
      return `SELECT * FROM ${table}${whereSql}${sortSql} LIMIT ${pageSize} OFFSET ${offset}`
    }
    // 计数与取页并行；筛选计数 15s 缓存（翻页不再每页全表 COUNT）；
    // 裸表读 reltuples 估算，无效才回退精确计数
    const countTask = plain
      ? this.q<any>(
          `SELECT c.reltuples::bigint AS c FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','m','v') LIMIT 1`,
          [opts.database, opts.table]
        ).then(est => {
          const c = est.rows[0]?.c
          return c != null && Number(c) > 0 ? { total: Number(c), estimated: true } : null
        })
      : this.cachedCount(opts.database, opts.table, whereSql + JSON.stringify(params), async () => {
          const count = await this.q<any>(`SELECT COUNT(*)::bigint AS c FROM ${table}${whereSql}`, params)
          return Number(count.rows[0]?.c || 0)
        }).then(total => ({ total, estimated: false }))
    const [counted, r] = await Promise.all([
      countTask,
      rowsSql().then(sql => this.q<any>(sql, params))
    ])
    let total = counted?.total ?? 0
    let totalEstimated = counted?.estimated ?? false
    if (!counted) {
      total = await this.cachedCount(opts.database, opts.table, 'plain', async () => {
        const count = await this.q<any>(`SELECT COUNT(*)::bigint AS c FROM ${table}`, [])
        return Number(count.rows[0]?.c || 0)
      })
      totalEstimated = false
    }
    const res = makeResult(r.rows, t0, { maxRows: Math.max(this.maxRowsLimit, pageSize) })
    return { ...res, total, totalEstimated }
  }

  private norm(v: any): any {
    if (v === undefined) return null
    const bin = decodeBinaryValue(v); if (bin) return bin
    if (v && typeof v === 'object' && !(v instanceof Date)) return JSON.stringify(v)
    return v
  }

  async insertFresh(database: string, table: string, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const sql = `INSERT INTO ${quoteIdent(database)}.${quoteIdent(table)} (${keys.map(k => quoteIdent(k)).join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`
    try {
      await this.q(sql, keys.map(k => this.norm(row[k])), database)
      return { ok: true, message: bi('已插入 1 行', 'Inserted 1 row') }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async insertManyFresh(database: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    if (!this.pool) return { ok: false, message: bi('连接未建立', 'Not connected') }
    const keys: string[] = []
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const chunkSize = Math.max(1, Math.min(500, Math.floor(32000 / keys.length)))
    const prefix = `INSERT INTO ${quoteIdent(database)}.${quoteIdent(table)} (${keys.map(k => quoteIdent(k)).join(',')}) VALUES `
    const c = await this.pool.connect()
    let inserted = 0
    try {
      await c.query('BEGIN')
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize)
        const params: any[] = []
        let n = 1
        const valuesSql = chunk.map(r => `(${keys.map(k => { params.push(this.norm(r[k])); return `$${n++}` }).join(',')})`).join(',')
        await c.query(prefix + valuesSql, params)
        inserted += chunk.length
        this.noteSql(prefix + valuesSql)
      }
      await c.query('COMMIT')
      return { ok: true, message: bi(`已插入 ${inserted} 行`, `Inserted ${inserted} row(s)`) }
    } catch (e: any) {
      try { await c.query('ROLLBACK') } catch (e) { log.warn('postgres', e); /* ignore */ }
      return { ok: false, message: e?.message || String(e) }
    } finally { c.release() }
  }

  async updateFresh(database: string, table: string, key: RowKey, row: Record<string, any>) {
    const keys = Object.keys(row)
    const kk = Object.keys(key)
    if (!keys.length) return { ok: false, message: bi('没有可更新的字段', 'No updatable columns') }
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params: any[] = []
    const sets = keys.map(k => { params.push(this.norm(row[k])); return `${quoteIdent(k)} = $${params.length}` }).join(', ')
    const cond = kk.map(k => { params.push(this.norm(key[k])); return `${quoteIdent(k)} IS NOT DISTINCT FROM $${params.length}` }).join(' AND ')
    try {
      const r = await this.q(`UPDATE ${quoteIdent(database)}.${quoteIdent(table)} SET ${sets} WHERE ${cond}`, params, database)
      return affectedResult((r as any).rowCount || 0, 'update', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async removeFresh(database: string, table: string, key: RowKey) {
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params: any[] = []
    const cond = kk.map(k => { params.push(this.norm(key[k])); return `${quoteIdent(k)} IS NOT DISTINCT FROM $${params.length}` }).join(' AND ')
    try {
      const r = await this.q(`DELETE FROM ${quoteIdent(database)}.${quoteIdent(table)} WHERE ${cond}`, params, database)
      return affectedResult((r as any).rowCount || 0, 'remove', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async cancel(): Promise<void> {
    try {
      // session 池 max 1 正被查询占着，取消信号必须走共享元数据池，
      // 否则 pg_cancel_backend 会排在被取消的查询后面永远发不出去
      const pool = this.metaPool()
      if (!this.activePids.size || !pool) return
      await Promise.all([...this.activePids].map(pid => pool.query('SELECT pg_cancel_backend($1)', [pid])))
    } catch (e) { log.warn('postgres', e); /* ignore */ }
  }

  // ——— DDL ———
  async createDatabaseFresh(name: string): Promise<void> { await this.q(`CREATE DATABASE ${quoteIdent(name)}`, [], 'postgres') }
  async dropDatabaseFresh(name: string): Promise<void> {
    await this.q(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name], 'postgres')
    await this.q(`DROP DATABASE ${quoteIdent(name)}`, [], 'postgres')
  }
  async createObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('请使用 SQL 编辑器创建该对象', 'Use the SQL editor to create this object'))
    await this.q(`CREATE TABLE ${quoteIdent(database)}.${quoteIdent(name)} (id BIGSERIAL PRIMARY KEY)`, [], database)
  }
  async dropObjectFresh(database: string, kind: string, name: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : kind === 'procedure' ? 'PROCEDURE' : kind === 'function' ? 'FUNCTION' : 'TABLE'
    await this.q(`DROP ${kw} IF EXISTS ${quoteIdent(database)}.${quoteIdent(name)} CASCADE`, [], database)
  }
  async renameObjectFresh(database: string, kind: string, oldName: string, newName: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : 'TABLE'
    await this.q(`ALTER ${kw} ${quoteIdent(database)}.${quoteIdent(oldName)} RENAME TO ${quoteIdent(newName)}`, [], database)
  }
  async truncateObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('仅支持清空数据表', 'Only tables can be truncated'))
    await this.q(`TRUNCATE TABLE ${quoteIdent(database)}.${quoteIdent(name)}`, [], database)
  }

  async createTableWithColumnsFresh(database: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    if (!columns.length) throw new Error(bi('至少需要一个字段', 'At least one column is required'))
    const q = (s: string) => quoteIdent(s, '"')
    const serial = (t: string) => /^bigint/i.test(t) ? 'BIGSERIAL' : /^smallint/i.test(t) ? 'SMALLSERIAL' : 'SERIAL'
    const defs = columns.map(c => c.autoIncrement
      ? `${q(c.name)} ${serial(c.type)} NOT NULL`
      : columnDdl(c, { quote: q, identity: 'none' }))
    const pks = columns.filter(c => c.primaryKey).map(c => q(c.name))
    if (pks.length) defs.push(`PRIMARY KEY (${pks.join(', ')})`)
    const sql = `CREATE TABLE ${q(database)}.${q(table)} (\n  ${defs.join(',\n  ')}\n)`
    await this.q(sql, [], database)
    return [sql]
  }

  async alterTableFresh(database: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    const q = (s: string) => quoteIdent(s, '"')
    const full = `${q(database)}.${q(table)}`
    const stmts: string[] = []
    for (const name of plan.drop) stmts.push(`ALTER TABLE ${full} DROP COLUMN ${q(name)}`)
    for (const c of plan.add) stmts.push(`ALTER TABLE ${full} ADD COLUMN ${columnDdl(c, { quote: q, identity: 'none' })}`)
    for (const c of plan.modify) {
      if (c.oldName && c.oldName !== c.name) stmts.push(`ALTER TABLE ${full} RENAME COLUMN ${q(c.oldName)} TO ${q(c.name)}`)
      stmts.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} TYPE ${c.type}`)
      stmts.push(`ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} ${c.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`)
      stmts.push(c.defaultValue ? `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} SET DEFAULT ${c.defaultValue}` : `ALTER TABLE ${full} ALTER COLUMN ${q(c.name)} DROP DEFAULT`)
    }
    if (plan.primaryKey) {
      const current = await this.tableMetaFresh(database, table)
      const next = plan.primaryKey.filter(Boolean)
      if (next.join(',') !== current.primaryKeys.join(',')) {
        if (current.primaryKeys.length) stmts.push(`ALTER TABLE ${full} DROP CONSTRAINT ${q(`${table}_pkey`)}`)
        if (next.length) stmts.push(`ALTER TABLE ${full} ADD PRIMARY KEY (${next.map(q).join(', ')})`)
      }
    }
    for (const s of stmts) await this.q(s, [], database)
    return stmts
  }

  async objectDefinition(database: string, kind: string, name: string): Promise<string> {
    if (kind === 'view') {
      const r = await this.q<any>(`SELECT pg_get_viewdef(${quoteIdent(database)}.${quoteIdent(name)}::regclass, true) AS def`)
      return `CREATE OR REPLACE VIEW ${quoteIdent(database)}.${quoteIdent(name)} AS\n${r.rows[0]?.def || ''}`
    }
    if (kind === 'procedure' || kind === 'function') {
      const r = await this.q<any>(
        `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1`, [database, name])
      return r.rows[0]?.def || ''
    }
    // 表：由元数据反推 CREATE TABLE
    const meta = await this.tableMeta(database, name)
    return this.buildCreateTable(database, name, meta.columns, meta.primaryKeys)
  }

  async createIndexFresh(database: string, table: string, index: IndexMeta): Promise<string> {
    const q = (s: string) => quoteIdent(s, '"')
    const sql = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(database)}.${q(table)} (${index.columns.map(q).join(', ')})`
    await this.q(sql, [], database)
    return sql
  }
  async dropIndexFresh(database: string, _table: string, name: string): Promise<string> {
    const sql = `DROP INDEX ${quoteIdent(database)}.${quoteIdent(name)}`
    await this.q(sql, [], database)
    return sql
  }
  async addForeignKeyFresh(database: string, table: string, fk: ForeignKeyMeta): Promise<string> {
    const q = (s: string) => quoteIdent(s, '"')
    const sql = `ALTER TABLE ${q(database)}.${q(table)} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(q).join(', ')}) `
      + `REFERENCES ${q(database)}.${q(fk.refTable)} (${fk.refColumns.map(q).join(', ')})`
      + (normalizeFkAction(fk.onDelete) ? ` ON DELETE ${normalizeFkAction(fk.onDelete)}` : '')
      + (normalizeFkAction(fk.onUpdate) ? ` ON UPDATE ${normalizeFkAction(fk.onUpdate)}` : '')
    await this.q(sql, [], database)
    return sql
  }
  async dropForeignKeyFresh(database: string, table: string, name: string): Promise<string> {
    const q = (s: string) => quoteIdent(s, '"')
    const sql = `ALTER TABLE ${q(database)}.${q(table)} DROP CONSTRAINT ${q(name)}`
    await this.q(sql, [], database)
    return sql
  }

  async users(): Promise<DbUser[]> {
    try {
      const r = await this.q<any>(
        `SELECT r.rolname AS name, r.rolsuper AS superuser, r.rolcanlogin AS canlogin, r.rolvaliduntil AS until
         FROM pg_roles r WHERE r.rolname NOT LIKE 'pg\\_%' ORDER BY r.rolname`)
      return r.rows.map((x: any) => ({
        name: x.name, isRole: !x.canlogin, superuser: !!x.superuser, canLogin: !!x.canlogin,
        note: x.until ? `valid until ${new Date(x.until).toLocaleDateString()}` : ''
      }))
    } catch (e: any) { return [{ name: '-', note: e?.message || String(e) }] }
  }

  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const [v, s, a, t] = await Promise.all([
        this.q<any>(`SELECT version() AS v, current_database() AS db, pg_size_pretty(pg_database_size(current_database())) AS size`),
        this.q<any>(
          `SELECT COUNT(*)::int AS sessions,
                  COUNT(*) FILTER (WHERE state = 'active')::int AS active,
                  COUNT(*) FILTER (WHERE state = 'idle')::int AS idle,
                  COUNT(*) FILTER (WHERE wait_event_type IS NOT NULL)::int AS waiting
           FROM pg_stat_activity WHERE datname = current_database()`),
        this.q<any>(
          `SELECT pid, usename, state, wait_event_type,
                  EXTRACT(EPOCH FROM (now() - query_start))::int AS secs, LEFT(query, 80) AS q
           FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
           ORDER BY query_start LIMIT 20`),
        this.q<any>(
          `SELECT relname AS name, n_live_tup::bigint AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
           FROM pg_stat_user_tables ORDER BY n_live_tup DESC LIMIT 15`)
      ])
      out.push({ key: 'version', value: String(v.rows[0]?.v || '').split(' ').slice(0, 2).join(' '), group: 'Server' })
      out.push({ key: 'database', value: String(v.rows[0]?.db || '-'), group: 'Server' })
      out.push({ key: 'database_size', value: String(v.rows[0]?.size || '-'), group: 'Storage' })
      for (const [k, val] of Object.entries(s.rows[0] || {})) out.push({ key: k, value: String(val), group: 'Sessions' })
      for (const row of a.rows as any[]) {
        out.push({ key: `${row.pid} · ${row.usename || '-'}`, value: `${row.state || ''}${row.wait_event_type ? '/' + row.wait_event_type : ''} · ${row.secs}s · ${row.q || ''}`, group: 'Activity' })
      }
      for (const row of t.rows as any[]) out.push({ key: `${row.name}`, value: `${row.rows} rows · ${row.size}`, group: 'Top tables' })
    } catch (e: any) { out.push({ key: 'error', value: e?.message || String(e), group: 'Error' }) }
    return out
  }
}
