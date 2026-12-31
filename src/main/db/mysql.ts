import mysql, { type Connection, type Pool, type ResultSetHeader, type FieldPacket } from 'mysql2/promise'
import { log } from '../services/log'
import { BaseAdapter, makeResult, arrayRowsToObjects, quoteIdent, columnDdl, buildWhere, isPlainBrowse, sortKeys, type MaintainResult, type QueryExecOptions, type CountOptions, decodeBinaryValue } from './base'
import { deferredJoinSql, isMutatingText, DEEP_OFFSET } from './perf'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, CheckConstraint, PartitionInfo, DependencyInfo, ObjectDependency, TableProperties
} from '../../shared/types'
import { bi } from '../../shared/i18n'
import { normalizeFkAction, assertSingleSqlFragment, affectedResult, isTzAwareIso, propNum as num, propDateText as dt, dedupeColumnNames } from '../../shared/batchM'
import { safePageWindow } from '../../shared/security'
import { stableOrderBySql } from '../../shared/batchL'
import { validateMysqlRow } from './mysqlValidate'

const SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

/**
 * MySQL 协议里的类型码 → 可读类型名。
 * 结果网格靠它做两件事：数值列右对齐、表头第二行显示类型。
 * 只覆盖常用类型，未列出的留空（界面按数据推断兜底）。
 */
const MY_TYPE: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double',
  7: 'timestamp', 8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time', 12: 'datetime',
  13: 'year', 14: 'date', 15: 'varchar', 16: 'bit', 245: 'json', 246: 'decimal',
  247: 'enum', 248: 'set', 249: 'tinyblob', 250: 'mediumblob', 251: 'longblob',
  252: 'blob', 253: 'varchar', 254: 'char', 255: 'geometry'
}

/** 把 mysql2 的 fields 元数据整理成「列名 → 类型名」 */
function typesOfFields(fields: FieldPacket[] | undefined): Record<string, string> | undefined {
  if (!fields?.length) return undefined
  const out: Record<string, string> = {}
  for (const f of fields) {
    if (!f?.name) continue
    out[f.name] = MY_TYPE[(f as any).columnType] || ''
  }
  return out
}

function navicatQuotes(sql: string): string {
  return sql
    .replace(/"((?:[^"]|"")+)"(?=\s*\.)/g, (_m, n) => '`' + String(n).replace(/""/g, '"') + '`')
    .replace(/(\.\s*)"((?:[^"]|"")+)"/g, (_m, pre, n) => pre + '`' + String(n).replace(/""/g, '"') + '`')
}

/**
 * 给最外层 SELECT 追加/收紧 LIMIT，从源头限制服务端传输量。
 *
 * 原来只在客户端收到第 maxRows+1 行时 destroy 连接，Mysql 服务端仍要把整张结果集发完；
 * `SELECT * FROM big_table` 因此要等几十秒，用户感受到的「卡顿」主要来自这里。
 * 现在执行前就告诉服务端最多发 maxRows+1 行，客户端仍能按原有逻辑标记 truncated。
 *
 * 只改最外层 SELECT / WITH...SELECT；已有 LIMIT 只收紧过大的行数（保留 OFFSET 与逗号写法）；
 * SELECT ... INTO / 锁读 / LIMIT ? 参数化 / 多语句等保持原样，避免改变语义或参数顺序。
 */
function limitSelect(sql: string, maxRows: number): string {
  if (!Number.isFinite(maxRows) || maxRows < 1 || maxRows >= Number.MAX_SAFE_INTEGER - 1) return sql
  const cap = Math.max(1, Math.floor(maxRows) + 1)
  const trimmed = sql.trim()
  // 尾部注释要留在 LIMIT 之后，否则追加的 LIMIT 会被 `--` 吃掉
  const tail = /((?:\s+--[^\n]*|\s+\/\*[\s\S]*?\*\/)+)\s*$/.exec(trimmed)
  const body = (tail ? trimmed.slice(0, tail.index) : trimmed).replace(/;+\s*$/, '')
  const comment = tail ? tail[1] : ''
  if (!/^(SELECT|WITH)\b/i.test(body)) return sql
  if (body.includes(';')) return sql // 多语句由主进程切分后逐条执行，这里不碰
  if (/\bINTO\s+(OUTFILE|DUMPFILE|@)/i.test(body)) return sql
  if (/\b(FOR\s+UPDATE|LOCK\s+IN\s+SHARE\s+MODE|FOR\s+SHARE)\b/i.test(body)) return sql

  const lim = /(\bLIMIT\s+)(\d+)(\s*,\s*(\d+))?(\s+OFFSET\s+\d+)?\s*$/i.exec(body)
  if (lim) {
    const pair = !!lim[3]
    const count = pair ? Number(lim[4]) : Number(lim[2])
    if (count <= cap) return sql
    const replacement = lim[1] + (pair ? lim[2] + lim[3].replace(/\d+/, String(cap)) : String(cap)) + (lim[5] || '')
    return body.slice(0, lim.index) + replacement + comment
  }
  // 已有 LIMIT ? / LIMIT ALL 等非字面量形式：不动，否则追加后会出现两个 LIMIT
  if (/\bLIMIT\b/i.test(body)) return sql
  return body + ` LIMIT ${cap}` + comment
}

export class MysqlAdapter extends BaseAdapter {
  /** MySQL 的标识符引用用反引号（建议值查询等通用 SQL 拼装依赖它） */
  protected identQuote = '`'
  /** 服务端分页续取：LIMIT/OFFSET 改写（MariaDB 同走此适配器） */
  protected pagingDialect = 'mysql' as const
  /**
   * 会话连接：只供查询窗口 SQL（USE/临时表/@变量/用户事务）与批量插入事务。
   * 元数据/分页/网格 DML 走下面的连接池，慢查询不再队头阻塞整个界面，
   * 元数据并行查询也才真正并行（单连接上 Promise.all 只是排队）。
   */
  private conn: Connection | null = null
  /** 元数据连接池（4 条）：对象树/表结构/属性/分页/计数/建议值/DDL/网格 DML */
  private pool: Pool | null = null
  private sessionPending: Promise<Connection> | null = null
  /** 用户点过「停止」：流式查询据此把半截结果当成功返回 */
  /** 正在流式返回的查询的收尾钩子（销毁连接不一定触发 Query 的 error/end） */
  private cancelHook: (() => void) | null = null
  /** 连接参数：停止时用另一条连接发 KILL QUERY，真正中止服务端执行 */
  private connOpts: mysql.ConnectionOptions | null = null
  /** 全库表名索引缓存（补全用，60 秒内复用；建表/删表后最多滞后一分钟） */
  /** 会话状态：连接死亡重建后需重放（USE 库 / 外键检查开关）；事务中死亡不可重放 */
  private sessionDb: string | null = null
  private sessionFkOff = false
  private sessionTx = false
  private tblIdxCache: { at: number; data: Array<{ database: string; name: string; kind: string; comment?: string }> } | null = null

  async connect(): Promise<void> {
    const ssl = this.cfg.ssl?.enabled ? {
      ca: this.cfg.ssl.caPath ? await readFileSafe(this.cfg.ssl.caPath) : undefined,
      cert: this.cfg.ssl.certPath ? await readFileSafe(this.cfg.ssl.certPath) : undefined,
      key: this.cfg.ssl.keyPath ? await readFileSafe(this.cfg.ssl.keyPath) : undefined,
      rejectUnauthorized: this.cfg.ssl.rejectUnauthorized
    } : undefined

    this.connOpts = {
      host: this.cfg.host,
      port: this.cfg.port || 3306,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database || undefined,
      ssl,
      multipleStatements: false,
      // 日期时间一律按服务器返回的原文取字符串（'YYYY-MM-DD HH:mm:ss'）。
      // 用 Date 对象会被驱动按本地时区解析、再经 IPC 序列化成 UTC ISO，界面就比库里小 8 小时。
      dateStrings: true,
      connectTimeout: 15000,
      // 保留大数据类型原样，由 sanitize 处理
      supportBigNumbers: true,
      bigNumberStrings: true,
      // 会话连接与池同开 TCP 保活：旧版只有池保活，会话连接闲置被服务端
      // wait_timeout 关闭后无人察觉，作业写路径（insertMany/query）全报 closed state，
      // 而池上的读路径正常——六类作业同根即此。
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000
    }
    this.adoptSession(await mysql.createConnection(this.connOpts))
    // P2-3：session 角色（每查询标签）不复制元数据池，meta 通道借
    // shared 适配器的池（见 metaPool）；每连接池恒为 4 条，不随标签放大。
    if (this.role !== 'session') {
      this.pool = mysql.createPool({
        ...this.connOpts,
        connectionLimit: 4,
        waitForConnections: true,
        queueLimit: 64,
        enableKeepAlive: true
      })
    }
    const [ver] = await this.conn!.query('SELECT VERSION() AS v')
    const v = (ver as any[])[0]?.v || ''
    if (/mariadb/i.test(String(v))) this.cfg.type = 'mariadb'
  }

  async close(): Promise<void> {
    try { await this.pool?.end() } catch (e) { log.warn('mysql', e); /* ignore */ }
    this.pool = null
    try { await this.conn?.end() } catch (e) { log.warn('mysql', e); /* 连接可能已断开 */ }
    try { this.conn?.destroy() } catch (e) { log.warn('mysql', e); /* ignore */ }
    this.conn = null
    this.sessionDb = null
    this.sessionFkOff = false
    this.sessionTx = false
  }

  protected override onMetaInvalidated(): void { this.tblIdxCache = null }

  /** 接管一条会话连接：死亡（fatal error / end）时立刻摘除，下次使用自动重建 */
  private adoptSession(c: Connection): Connection {
    this.conn = c
    const core: any = (c as any).connection
    const drop = () => { if (this.conn === c) this.conn = null }
    try { core?.once?.('error', drop); core?.once?.('end', drop) } catch (e) { log.warn('mysql', e) }
    return c
  }

  private sessionAlive(c: Connection | null): boolean {
    if (!c) return false
    const state = (c as any).connection?.state
    return state !== 'disconnected' && state !== 'error'
  }

  /**
   * 会话连接可能被截断/取消销毁，或闲置被服务端 wait_timeout 关闭；
   * 使用前验活，死了就重建并重放 USE / 外键检查开关（池不受影响）。
   * 事务中死亡：未提交事务已被服务端回滚，绝不悄悄换连接续跑，明确报错。
   */
  private async ensureSession(): Promise<Connection> {
    if (this.conn && this.sessionAlive(this.conn)) return this.conn
    if (this.conn) {
      const dying = this.conn
      this.conn = null
      try { dying.destroy() } catch (e) { log.warn('mysql', e) }
      if (this.sessionTx) {
        this.sessionTx = false
        throw new Error(bi('会话连接已断开，未提交的事务已被回滚，请重试', 'Session connection lost; the uncommitted transaction was rolled back. Please retry'))
      }
    }
    if (!this.connOpts) throw new Error(bi('连接未建立', 'Not connected'))
    if (!this.sessionPending) {
      this.sessionPending = (async () => {
        const c = this.adoptSession(await mysql.createConnection(this.connOpts!))
        // 重放会话状态：还原/作业依赖 USE 目标库与 FOREIGN_KEY_CHECKS=0，
        // 换了新连接不重放会在错库执行或建表被外键顺序挡住。
        if (this.sessionDb) await c.query(`USE ${quoteIdent(this.sessionDb, '`')}`)
        if (this.sessionFkOff) await c.query('SET FOREIGN_KEY_CHECKS=0')
        return c
      })().finally(() => { this.sessionPending = null })
    }
    return this.sessionPending
  }

  /** 跟踪会话状态语句（USE / 外键开关 / 事务边界），供重建时重放与事务保护 */
  private noteSessionSql(sql: string): void {
    const t = sql.trim().replace(/;+\s*$/, '')
    const use = /^USE\s+`?([^`\s;]+)`?$/i.exec(t)
    if (use) { this.sessionDb = use[1]; return }
    if (/^SET\s+FOREIGN_KEY_CHECKS\s*=\s*0$/i.test(t)) { this.sessionFkOff = true; return }
    if (/^SET\s+FOREIGN_KEY_CHECKS\s*=\s*1$/i.test(t)) { this.sessionFkOff = false; return }
    if (/^(START\s+TRANSACTION|BEGIN)$/i.test(t)) { this.sessionTx = true; return }
    if (/^(COMMIT|ROLLBACK)$/i.test(t)) { this.sessionTx = false }
  }

  private isClosedState(e: any): boolean {
    return /closed state/i.test(String(e?.message || e || ''))
  }

  /** 元数据池：自己的（shared/standalone）或借 shared 的（session 角色） */
  private metaPool(): Pool | null {
    return this.pool || (this.metaPeer as MysqlAdapter | null)?.pool || null
  }

  async ping(): Promise<boolean> {
    const pool = this.metaPool()
    if (!pool && !this.conn) return false
    // 走池探测：会话连接正跑慢查询时 ping 不应排队误判断线。
    // 探测失败只说明连接已断，是正常状态，不写日志（否则断网时会刷屏）
    try {
      if (pool) { const c = await pool.getConnection(); try { await c.ping() } finally { c.release() } }
      else await this.conn!.ping()
      return true
    } catch { return false }
  }

  /**
   * P2-4 meta 通道 COUNT：从共享池借一条连接，USE 目标库后数，
   * 多标签并行互不串库；取消只 KILL 这条借出连接的 thread。
   * 归还前把当前库复位回连接默认库；无默认库可复位时销毁连接，
   * 绝不把改过 USE 的连接还回池里污染后续元数据查询。
   */
  protected override async countQueryFresh(
    sql: string, database: string | undefined, timeoutMs: number,
    registerCancel?: CountOptions['registerCancel']
  ): Promise<any> {
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    this.noteSql(sql)
    let cancelled = false
    let threadId = 0
    registerCancel?.(async () => {
      cancelled = true
      if (!threadId || !this.connOpts) return
      try {
        const killer = await mysql.createConnection({ ...this.connOpts, database: undefined })
        try { await killer.query(`KILL QUERY ${threadId}`) } finally { killer.destroy() }
      } catch (e) { log.warn('mysql', e); /* 无权限/已结束时忽略，生成号仍丢弃旧结果 */ }
    })
    const conn = await pool.getConnection()
    threadId = Number((conn as any).connection?.threadId || (conn as any).threadId || 0)
    let destroy = false
    try {
      if (cancelled) throw new Error(bi('计算总数已取消', 'Row count cancelled'))
      if (database) await conn.query(`USE ${quoteIdent(database, '`')}`)
      const text = navicatQuotes(sql)
      const [rows] = (timeoutMs
        ? await conn.query({ sql: text, timeout: timeoutMs })
        : await conn.query(text)) as [any, FieldPacket[]]
      const row = Array.isArray(rows) ? rows[0] : undefined
      return row && typeof row === 'object' ? Object.values(row)[0] : undefined
    } catch (e) {
      destroy = true // 出错/被 KILL 的连接状态不可信，不还池
      throw e
    } finally {
      if (!destroy && database && database !== this.cfg.database) {
        if (this.cfg.database) {
          try { await conn.query(`USE ${quoteIdent(this.cfg.database, '`')}`) }
          catch (e) { log.warn('mysql', e); destroy = true }
        } else destroy = true
      }
      if (destroy) conn.destroy(); else conn.release()
    }
  }

  /**
   * lane='meta'（默认）走连接池：无会话状态依赖的元数据/分页/DDL/网格 DML；
   * lane='session' 走会话连接：查询窗口 SQL、EXPLAIN、批量插入事务内的语句。
   * 注意网格 DML 不再与查询窗口同事务——用户在查询窗口 BEGIN 后，
   * 网格编辑是独立自动提交（会话隔离的预期语义）。
   */
  private async exec(sql: string, params?: any[], lane: 'meta' | 'session' = 'meta', timeoutMs = 0): Promise<[any, FieldPacket[]]> {
    this.noteSql(sql)
    if (lane === 'session') {
      const run = async (): Promise<[any, FieldPacket[]]> => {
        const conn = await this.ensureSession()
        const r = await (timeoutMs ? conn.query({ sql, timeout: timeoutMs }, params) : conn.query(sql, params)) as [any, FieldPacket[]]
        this.noteSessionSql(sql)
        return r
      }
      try {
        return await run()
      } catch (e: any) {
        // closed state = 命令根本没发出去（连接此前已死）：重建后安全重试一次。
        // 事务中不重试——ensureSession 会明确报事务已回滚，避免半截续跑。
        if (!this.isClosedState(e) || this.sessionTx) throw e
        if (this.conn) { const dying = this.conn; this.conn = null; try { dying.destroy() } catch (err) { log.warn('mysql', err) } }
        return run()
      }
    }
    const pool = this.metaPool()
    if (!pool) throw new Error(bi('连接未建立', 'Not connected'))
    return pool.query(sql, params) as Promise<[any, FieldPacket[]]>
  }

  /**
   * 建议值（索引友好 + 服务端超时）：GROUP BY 可走松散索引扫描（skip scan），
   * 只取前 n 个不同值；MySQL 用 MAX_EXECUTION_TIME 提示在服务端 3s 截断，
   * MariaDB 不支持该提示，靠基类超时竞速 + 池隔离兜底。
   */
  override async distinctValuesFresh(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const col = quoteIdent(column, '`')
    const n = Math.max(1, Math.min(1000, limit))
    const hint = this.cfg.type === 'mariadb' ? '' : '/*+ MAX_EXECUTION_TIME(3000) */ '
    const [rows] = await this.exec(
      `SELECT ${hint}${col} AS v FROM ${quoteIdent(database, '`')}.${quoteIdent(table, '`')} WHERE ${col} IS NOT NULL GROUP BY ${col} ORDER BY ${col} LIMIT ${n}`
    )
    return (rows as any[]).map(r => String(r.v ?? '')).filter(v => v !== '' && v !== 'null')
  }

  async listDatabases(): Promise<string[]> {
    const [rows] = await this.exec('SHOW DATABASES')
    return (rows as any[])
      .map(r => Object.values(r)[0] as string)
      .filter(n => n && !SYSTEM_DBS.has(n))
      .sort()
  }

  async listObjectsFresh(database: string): Promise<DbObject[]> {
    const t0 = Date.now()
    // 4 条 information_schema 查询互不依赖：走元数据池并行（原单连接串行 4 轮往返，
    // 且被查询窗口慢 SQL 队头阻塞）。触发器/事件无权限时单独降级为空。
    const empty: [any[], any] = [[], []]
    const [[tables], [routines], [trgs], [evs]] = await Promise.all([
      this.exec(
        `SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT, TABLE_ROWS,
                COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS BYTES,
                DATE_FORMAT(UPDATE_TIME, '%Y-%m-%d %H:%i:%s') AS MTIME
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME`,
        [database]
      ),
      this.exec(
        `SELECT ROUTINE_NAME, ROUTINE_TYPE,
                DATE_FORMAT(LAST_ALTERED, '%Y-%m-%d %H:%i:%s') AS MTIME
         FROM information_schema.ROUTINES
         WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
        [database]
      ),
      this.exec(
        `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION,
                DATE_FORMAT(CREATED, '%Y-%m-%d %H:%i:%s') AS MTIME
         FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`, [database]
      ).catch(e => { log.warn('mysql', e); return empty /* 低版本或无权限时忽略 */ }),
      this.exec(
        `SELECT EVENT_NAME, STATUS, EVENT_TYPE, INTERVAL_VALUE, INTERVAL_FIELD,
                DATE_FORMAT(LAST_ALTERED, '%Y-%m-%d %H:%i:%s') AS MTIME
         FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`, [database]
      ).catch(e => { log.warn('mysql', e); return empty /* 事件调度器未启用时忽略 */ })
    ])
    const out: DbObject[] = []
    for (const r of tables as any[]) {
      out.push({
        kind: r.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
        name: r.TABLE_NAME,
        container: database,
        meta: { comment: r.TABLE_COMMENT, rows: r.TABLE_ROWS, bytes: Number(r.BYTES) || 0, mtime: r.MTIME || null, loadMs: Date.now() - t0 }
      })
    }
    for (const r of routines as any[]) {
      out.push({
        kind: r.ROUTINE_TYPE === 'FUNCTION' ? 'function' : 'procedure',
        name: r.ROUTINE_NAME,
        container: database,
        meta: { mtime: r.MTIME || null }
      })
    }
    for (const r of trgs as any[]) {
      out.push({ kind: 'trigger', name: r.TRIGGER_NAME, container: database, meta: { table: r.EVENT_OBJECT_TABLE, timing: r.ACTION_TIMING, event: r.EVENT_MANIPULATION, mtime: r.MTIME || null } })
    }
    for (const r of evs as any[]) {
      out.push({ kind: 'event', name: r.EVENT_NAME, container: database, meta: { status: r.STATUS, every: `${r.INTERVAL_VALUE || ''} ${r.INTERVAL_FIELD || ''}`.trim(), mtime: r.MTIME || null } })
    }
    return out
  }

  /**
   * MySQL 的 information_schema.COLUMN_DEFAULT 不返回字符串引号（'new' 会返回 new），
   * 重建表/生成 DDL 时必须还原成合法字面量，否则 CREATE TABLE 会语法报错。
   */
  private defaultLiteral(type: string, def: any): string | null {
    if (def === null || def === undefined) return null
    const s = String(def)
    if (s === 'NULL') return 'NULL'
    if (/^(tinyint|smallint|mediumint|int|bigint|decimal|numeric|float|double|bit|year)/i.test(String(type))) return s
    if (/^(current_timestamp|now\(\)|curdate\(\)|curtime\(\)|uuid\(\)|localtime|localtimestamp)/i.test(s)) return s
    if (/^'.*'$/.test(s) || /^".*"$/.test(s) || /^\(.*\)$/.test(s)) return s
    return `'${s.replaceAll("'", "''")}'`
  }

  /**
   * 全库表名索引：一条 information_schema 查询替代「逐库 listObjects」。
   * 27 个库实测从 2.1 秒降到 0.2 秒左右，编辑器补全才来得及出结果。
   */
  async tableIndex(): Promise<Array<{ database: string; name: string; kind: string; comment?: string }> | null> {
    if (this.tblIdxCache && Date.now() - this.tblIdxCache.at < 60000) return this.tblIdxCache.data
    try {
      const [rows] = await this.exec(
        `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS t, TABLE_COMMENT AS c
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
         ORDER BY TABLE_SCHEMA, TABLE_NAME`
      )
      const data = (rows as any[]).map(r => ({
        database: String(r.db),
        name: String(r.name),
        kind: r.t === 'VIEW' ? 'view' : 'table',
        comment: String(r.c || '')
      }))
      this.tblIdxCache = { at: Date.now(), data }
      return data
    } catch (e) { log.warn('mysql', e); return null }
  }

  /**
   * 表名 → 库名，一条系统表查询搞定（约 80ms）。
   * 多个库有同名表时优先连接默认库，其次按库名字典序取第一个，保证结果稳定。
   * 系统库不参与匹配，避免把 mysql.proc 这类内部表当业务表补全。
   */
  async locateTable(table: string): Promise<string> {
    try {
      const pref = this.cfg.database || ''
      const [rows] = await this.exec(
        `SELECT TABLE_SCHEMA AS db FROM information_schema.TABLES
         WHERE TABLE_NAME = ?
           AND TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
         ORDER BY (TABLE_SCHEMA = ?) DESC, TABLE_SCHEMA
         LIMIT 1`,
        [table, pref]
      )
      return ((rows as any[])[0]?.db as string) || ''
    } catch (e) { log.warn('mysql', e); return '' }
  }

  async tableMetaFresh(database: string, table: string): Promise<TableMeta> {
    // 原 6 条串行（列/索引/外键/类型/SHOW CREATE/字符集）；现合并类型+字符集+注释+行数
    // 为一条 TABLES 查询，与列/索引/外键 4 路并行，SHOW CREATE 依赖类型再发：共 2 轮。
    const empty: [any[], any] = [[], []]
    const warnings: string[] = []
    const [[cols], [idx], [fks], [tinfo]] = await Promise.all([
      this.exec(
        `SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA,
                COLUMN_KEY, COLUMN_COMMENT, ORDINAL_POSITION
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION`,
        [database, table]
      ),
      this.exec(`SHOW INDEX FROM ${quoteIdent(database, '`')}.${quoteIdent(table, '`')}`).catch(e => { log.warn('mysql', e); warnings.push(bi('索引读取失败（可能无权限）', 'Failed to read indexes (permission?)')); return empty }),
      this.exec(
        `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
                r.DELETE_RULE, r.UPDATE_RULE, k.ORDINAL_POSITION
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
         WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        [database, table]
      ).catch(e => { log.warn('mysql', e); warnings.push(bi('外键读取失败（可能无权限）', 'Failed to read foreign keys (permission?)')); return empty }),
      this.exec(
        `SELECT t.TABLE_TYPE, t.TABLE_COMMENT, t.TABLE_ROWS, t.TABLE_COLLATION AS c, co.CHARACTER_SET_NAME AS s
         FROM information_schema.TABLES t
         LEFT JOIN information_schema.COLLATIONS co ON co.COLLATION_NAME = t.TABLE_COLLATION
         WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`,
        [database, table]
      ).catch(e => { log.warn('mysql', e); return empty /* ignore */ })
    ])
    const columns: ColumnMeta[] = (cols as any[]).map(c => ({
      name: c.COLUMN_NAME,
      type: c.COLUMN_TYPE,
      nullable: c.IS_NULLABLE === 'YES',
      defaultValue: this.defaultLiteral(c.COLUMN_TYPE, c.COLUMN_DEFAULT),
      primaryKey: c.COLUMN_KEY === 'PRI',
      autoIncrement: /auto_increment/i.test(c.EXTRA || ''),
      comment: c.COLUMN_COMMENT || '',
      ordinal: c.ORDINAL_POSITION
    }))
    const indexes: IndexMeta[] = []
    for (const i of idx as any[]) {
      let found = indexes.find(x => x.name === i.Key_name)
      if (!found) {
        found = { name: i.Key_name, columns: [], unique: Number(i.Non_unique) === 0, primary: i.Key_name === 'PRIMARY' }
        indexes.push(found)
      }
      found.columns[Number(i.Seq_in_index || 1) - 1] = i.Column_name
    }
    const fkMap = new Map<string, ForeignKeyMeta>()
    for (const f of fks as any[]) {
      let item = fkMap.get(f.CONSTRAINT_NAME)
      if (!item) {
        item = { name: f.CONSTRAINT_NAME, columns: [], refTable: f.REFERENCED_TABLE_NAME, refColumns: [], onDelete: f.DELETE_RULE, onUpdate: f.UPDATE_RULE }
        fkMap.set(f.CONSTRAINT_NAME, item)
      }
      item.columns.push(f.COLUMN_NAME)
      item.refColumns.push(f.REFERENCED_COLUMN_NAME)
    }
    const trow: any = (tinfo as any[])[0] || {}
    const kind: TableMeta['kind'] = trow.TABLE_TYPE === 'VIEW' ? 'view' : 'table'
    let ddl = ''
    try {
      const [r] = await this.exec(`SHOW CREATE ${kind === 'view' ? 'VIEW' : 'TABLE'} ${quoteIdent(database, '`')}.${quoteIdent(table, '`')}`)
      const row = (r as any[])[0] || {}
      ddl = row['Create Table'] || row['Create View'] || ''
    } catch (e) { log.warn('mysql', e); /* 视图可能没有 */ }
    return {
      name: table,
      kind,
      columns,
      primaryKeys: indexes.find(i => i.primary)?.columns?.filter(Boolean) || columns.filter(c => c.primaryKey).map(c => c.name),
      ddl,
      indexes,
      foreignKeys: [...fkMap.values()],
      charset: kind === 'table' ? (trow.s || '') : '',
      collation: kind === 'table' ? (trow.c || '') : '',
      comment: trow.TABLE_COMMENT || '',
      rowCount: trow.TABLE_ROWS == null ? undefined : Number(trow.TABLE_ROWS),
      warnings: warnings.length ? warnings : undefined
    }
  }

  /** 表属性：与 tableMeta 共享缓存；统计/触发器与基础信息并行（原 8 条串行 → 2 轮，缓存命中 0 条） */
  override async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const empty: [any[], any] = [[], []]
    const [base, [rows], [trgs]] = await Promise.all([
      super.tablePropertiesFresh(database, table),
      this.exec(
        `SELECT TABLE_COMMENT, TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, ENGINE,
                CREATE_TIME, UPDATE_TIME, TABLE_COLLATION, ROW_FORMAT,
                AVG_ROW_LENGTH, MAX_DATA_LENGTH, AUTO_INCREMENT, DATA_FREE
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [database, table]
      ).catch(e => { log.warn('mysql', e); return empty /* 权限不足时只显示基础信息 */ }),
      this.exec(
        `SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
         FROM information_schema.TRIGGERS
         WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
         ORDER BY TRIGGER_NAME`,
        [database, table]
      ).catch(e => { log.warn('mysql', e); return empty /* ignore */ })
    ])
    const r: any = (rows as any[])[0]
    if (r) {
      base.comment = r.TABLE_COMMENT || undefined
      base.rowCount = num(r.TABLE_ROWS)
      base.dataSize = num(r.DATA_LENGTH)
      base.indexSize = num(r.INDEX_LENGTH)
      base.totalSize = (base.dataSize ?? 0) + (base.indexSize ?? 0) || undefined
      base.engine = r.ENGINE || undefined
      base.createdAt = dt(r.CREATE_TIME)
      base.updatedAt = dt(r.UPDATE_TIME)
      base.collation = r.TABLE_COLLATION || base.collation
      base.rowFormat = r.ROW_FORMAT || undefined
      base.avgRowLength = num(r.AVG_ROW_LENGTH)
      base.maxDataLength = num(r.MAX_DATA_LENGTH)
      base.autoIncrement = num(r.AUTO_INCREMENT)
      base.dataFree = num(r.DATA_FREE)
    }
    if ((trgs as any[]).length || rows) {
      base.triggers = (trgs as any[]).map((x: any) => ({
        name: x.TRIGGER_NAME, timing: x.ACTION_TIMING, event: x.EVENT_MANIPULATION, statement: x.ACTION_STATEMENT || ''
      }))
      base.supported.triggers = true
    }
    base.supported.foreignKeys = base.kind === 'table'
    return base
  }

  async queryFresh(sql: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    if (database) await this.exec(`USE ${quoteIdent(database, '`')}`, undefined, 'session')
    // 分页取数：可分页 SELECT 改写成 LIMIT 1001 OFFSET n 只取一批；
    // 不可分页语句 plan 为 null，回落原路径按总上限截断
    const plan = opts?.paged ? await this.planPageAsync(sql, database, opts.offset || 0, opts.limit) : null
    const capPlan = !plan && opts?.capRows ? this.planCap(sql) : null
    const effective = plan || capPlan
    const [rows, fields] = await this.exec(
      navicatQuotes(effective ? effective.sql : (opts?.capRows ? limitSelect(sql, this.maxRowsLimit) : sql)),
      undefined, 'session', this.timeoutOf(opts))
    if (Array.isArray(rows)) {
      const r = makeResult(rows, t0, {
        maxRows: effective ? effective.fetch : this.maxRowsLimit,
        homogeneous: true,
        columnTypes: typesOfFields(fields as any[])
      })
      if (plan) return this.finalizePaged(r, plan, opts?.offset || 0)
      return capPlan ? this.finalizeCapped(r, capPlan) : r
    }
    const header = rows as ResultSetHeader & { warningCount?: number }
    return makeResult([], t0, {
      affectedRows: header.affectedRows,
      info: header.warningCount
        ? bi(`${header.affectedRows} 行受影响, ${header.warningCount} 个警告`, `${header.affectedRows} row(s) affected, ${header.warningCount} warning(s)`)
        : bi(`${header.affectedRows} 行受影响`, `${header.affectedRows} row(s) affected`)
    })
  }

  /**
   * 流式执行：结果行边到边推送进度，用户中途「停止」时
   * 把已经取回的行原样返回（partial: true），而不是丢掉整个结果。
   */
  async queryStream(
    sql: string,
    database: string | undefined,
    onProgress?: (p: { rows: number; elapsedMs: number; columns: string[] }) => void,
    opts?: QueryExecOptions
  ): Promise<QueryResult> {
    const t0 = Date.now()
    this.cancelHook = null
    await this.ensureSession()
    if (database) await this.exec(`USE ${quoteIdent(database, '`')}`, undefined, 'session')
    this.noteSql(sql)
    const core: any = (this.conn as any).connection
    // 分页取数（查询窗口单条 SELECT）：改写成 LIMIT 1001 OFFSET n，每次只取一批，
    // 翻页再续取下一批，能看完全部；不可分页语句回落总上限注入（服务端只发 maxRows+1 行）
    const plan = opts?.paged ? await this.planPageAsync(sql, database, opts.offset || 0, opts.limit) : null
    const rowCap = plan ? plan.fetch : this.maxRowsLimit
    const finalSql = plan ? navicatQuotes(plan.sql) : limitSelect(navicatQuotes(sql), this.maxRowsLimit)

    try {
      return await new Promise<QueryResult>((resolve, reject) => {
      let rows: any[] = []
      let columns: string[] = []
      let fieldTypes: Record<string, string> | undefined
      let header: any = null
      let truncated = false
      /** 已达行数上限：此时断开连接会把 error 当取消处理，不能当失败抛给界面 */
      let limitHit = false
      let lastEmit = 0
      let settled = false
      /** 本流是否被取消（流级标记：共享标记会被下一条流重置/误标） */
      let streamCancelled = false
      const hook = () => { streamCancelled = true; settle() }
      /** 累计已取回行数（多结果集时按段累加，进度条不回跳） */
      let totalRows = 0
      /** CALL / 多结果集：每段结果单独存一份，渲染端据此出「结果 1 / 结果 2 …」页签 */
      const sets: Array<{ sql: string; result: QueryResult }> = []

      const emit = (force = false) => {
        if (!onProgress) return
        const now = Date.now()
        if (!force && now - lastEmit < 220) return
        lastEmit = now
        try { onProgress({ rows: totalRows, elapsedMs: now - t0, columns }) } catch (e) { log.warn('mysql', e); /* 渲染端已关闭 */ }
      }

      /** 把当前缓冲收成一段结果集（下一段 fields 到来时、以及收尾时调用） */
      const flushSet = () => {
        if (!columns.length && !rows.length) return
        // rowsAsArray 数组行单遍转对象+清洗，不再逐行事件建对象后二次 sanitize
        const objRows = rows.length && Array.isArray(rows[0])
          ? arrayRowsToObjects(columns, rows as any[][]) : rows
        const r = makeResult(objRows, t0, {
          maxRows: Number.MAX_SAFE_INTEGER, columnTypes: fieldTypes,
          columns: columns.length ? columns : undefined, sanitized: true
        })
        if (!r.columns.length && columns.length) { r.columns = dedupeColumnNames(columns); r.columnTypes = fieldTypes }
        r.durationMs = Date.now() - t0
        sets.push({ sql, result: r })
      }

      const settle = (err?: any) => {
        if (settled) return
        settled = true
        // 只清自己的钩子：旧流晚 settle 不能清掉新流的 cancelHook
        if (this.cancelHook === hook) this.cancelHook = null
        const elapsed = Date.now() - t0
        // 用户点过「停止」：把已取回的行当成结果返回
        if (err && !streamCancelled && !limitHit) { reject(err); return }
        // 最后一段缓冲也要收走，否则多结果集里最后一张网格是空的
        flushSet()
        if (header && !rows.length && !sets.length) {
          resolve(makeResult([], t0, {
            affectedRows: header.affectedRows,
            info: header.warningCount
              ? bi(`${header.affectedRows} 行受影响, ${header.warningCount} 个警告`, `${header.affectedRows} row(s) affected, ${header.warningCount} warning(s)`)
              : bi(`${header.affectedRows} 行受影响`, `${header.affectedRows} row(s) affected`)
          }))
          return
        }
        // 一条 CALL 里有多段结果集
        if (sets.length > 1) {
          const first = sets[0].result
          const total = sets.reduce((n, s) => n + s.result.rowCount, 0)
          first.durationMs = elapsed
          first.truncated = truncated
          first.hasMore = false
          // F-04：sets[0].result === first，直接挂上去会形成自引用环，
          // 渲染层 packResult 递归打包时栈溢出（RangeError: Maximum call stack size exceeded）
          first.resultSets = sets.filter(s => s.result !== first)
          if (streamCancelled) {
            first.partial = true
            first.info = bi(`已停止：显示已取回的 ${total} 行`, `Stopped: showing ${total} row(s) fetched so far`)
          } else if (truncated) {
            first.info = bi('结果超过上限，仅显示前面几段', 'Result exceeds the limit; only the first part is shown')
          }
          try { onProgress?.({ rows: total, elapsedMs: elapsed, columns: first.columns }) } catch (e) { log.warn('mysql', e); /* ignore */ }
          resolve(first)
          return
        }
        // 单结果集时 flushSet() 已经 makeResult 过一次：直接复用，避免对同一个
        // N 万行数组做第二次 sanitizeRows + columnsOf（大结果集曾因此翻倍耗时）。
        const res = sets.length === 1
          ? sets[0].result
          : makeResult(
              rows.length && Array.isArray(rows[0]) ? arrayRowsToObjects(columns, rows as any[][]) : rows,
              t0, { maxRows: Number.MAX_SAFE_INTEGER, columnTypes: fieldTypes, sanitized: true })
        // SELECT 命中 0 行时 mysql2 不发 result 事件，makeResult 从行里推不出列名，
        // 结果只剩 id/# 两列，用户看不到表结构也无法追加记录；这里把 fields 事件里的列名补回去
        if (!res.columns.length && columns.length) { res.columns = dedupeColumnNames(columns); res.columnTypes = fieldTypes }
        res.truncated = truncated
        if (streamCancelled) {
          res.partial = true
          res.durationMs = elapsed
          res.info = bi(`已停止：显示已取回的 ${res.rowCount} 行`, `Stopped: showing ${res.rowCount} row(s) fetched so far`)
        } else if (truncated) {
          res.info = bi(`结果超过上限，仅显示前 ${res.rowCount} 行`, `Result exceeds the limit; showing the first ${res.rowCount} row(s)`)
        }
        // 分页批次收尾：丢探针行、判 hasMore/truncated（取消时 partial 已标，不续取）
        const finalRes = plan && !streamCancelled ? this.finalizePaged(res, plan, opts?.offset || 0) : res
        try { onProgress?.({ rows: finalRes.rowCount, elapsedMs: elapsed, columns: finalRes.columns }) } catch (e) { log.warn('mysql', e); /* ignore */ }
        resolve(finalRes)
      }

      let q: any
      try {
        q = core.query({ sql: finalSql, timeout: this.timeoutOf(opts), rowsAsArray: true })
      } catch (err) { reject(err); return }
      // 停止时由 cancel() 直接调用，带着当前 rows 收尾
      this.cancelHook = hook

      q.on('fields', (f: any[]) => {
        // 这段是「下一段结果集」的开头：先把上一段收走（CALL 存储过程会连发多段 fields/result）
        if (f && f.length && (columns.length || rows.length)) {
          flushSet()
          rows = []
          fieldTypes = undefined
        }
        columns = (f || []).map(x => x.name)
        fieldTypes = typesOfFields(f)
        emit(true)
      })
      q.on('result', (row: any) => {
        // 非查询语句（INSERT/UPDATE/DDL）只会给出一个 ResultSetHeader（OkPacket）。
        // 注意：mysql2 对 DDL 也会先发一次空的 fields 事件，所以不能只看 fields 事件，
        // 否则 OkPacket 会被当成一行数据，界面就冒出 fieldCount/affectedRows 这种「结果集」。
        const isOkPacket = row && typeof row === 'object' &&
          'affectedRows' in row && 'serverStatus' in row && 'insertId' in row && 'fieldCount' in row
        // OkPacket 永远不是数据行：CALL 存储过程时它会跟在结果集后面再来一个，
        // 之前只在 rows 为空时拦截，导致网格末尾多出一行 { fieldCount:0, affectedRows:0, … }
        if (isOkPacket) {
          // 还没取到任何行、也没有前序结果集：把它当「受影响行数」用（DDL/DML 走这条路）。
          // CALL 收尾时最后一段可能是空结果集，此时不能把 OkPacket 当成 DML 而丢掉整串结果
          if (!rows.length && !sets.length) header = row
          return
        }
        if (rows.length < rowCap) { rows.push(row); totalRows++ }
        else if (!truncated) {
          /**
           * 到上限就立即收尾：mysql2 要等服务器把剩余行全部读完才发 end，
           * 4 万行的表能拖一分多钟（界面一直转「正在执行…」）。
           * 先把已取到的行交出去，再断开连接丢掉剩余数据 —— 顺序反了会先收到
           * mysql2 的「reply was never sent」，界面就变成报错。
           */
          truncated = true
          limitHit = true
          settle()
          try { q.removeAllListeners('error'); q.on('error', () => { /* 主动丢弃剩余行 */ }) } catch (e) { log.warn('mysql', e); /* ignore */ }
          const dying = this.conn
          this.conn = null
          try { dying?.destroy() } catch (e) { log.warn('mysql', e); /* ignore */ }
          return
        }
        emit()
      })
      q.on('error', (err: any) => settle(err))
      q.on('end', () => settle())
      })
    } finally {
      // 流式通道绕过 query() 包装，写语句后同样失效元数据缓存
      if (isMutatingText(sql)) this.invalidateMeta()
    }
  }

  /** 离散分页取页走流式通道：与首次加载一致，可「停止」、有进度 */
  override async queryPage(sql: string, database: string | undefined, offset: number, limit?: number, timeoutMs = 0): Promise<QueryResult> {
    if (!(await this.planPageAsync(sql, database, offset, limit))) {
      throw new Error(bi('该语句不支持分页取页（多语句/锁读/INTO 等只能单页取回）',
        'This statement does not support paged fetching (multi-statement/locking/INTO results are fetched as a single page)'))
    }
    return this.queryStream(sql, database, undefined, { paged: true, offset, limit, timeoutMs, capRows: true })
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const table = quoteIdent(opts.database, '`') + '.' + quoteIdent(opts.table, '`')
    const where: string[] = []
    const columnTypes = opts.conditions?.length ? await this.columnTypesOf(opts.database, opts.table) : undefined
    const w = buildWhere(opts.conditions, { quote: f => quoteIdent(f, '`'), ph: () => '?', like: 'LIKE', columnTypes }, opts.filters)
    if (w.sql) where.push(w.sql)
    const params = w.params
    if (opts.whereSql && opts.whereSql.trim()) where.push('(' + assertSingleSqlFragment(opts.whereSql, '自定义 WHERE') + ')')
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const { pageSize, offset } = safePageWindow(opts.page, opts.pageSize)
    const plain = isPlainBrowse(opts)
    // L11：浅页也定序——无显式排序按主键序，显式排序补主键 tiebreaker，翻页不重复/漏行；
    // 主键走 tableMeta 缓存。深分页延迟关联同理（perf 内层已补 tiebreaker）。
    const rowsSql = async (): Promise<string> => {
      const { pk, tie } = await this.pageSortCols(opts.database, opts.table)
      if (offset >= DEEP_OFFSET) {
        const dj = deferredJoinSql({
          tableRef: table, pkCols: pk, whereSql, sorts: sortKeys(opts),
          quote: c => quoteIdent(c, '`'), offset, limit: pageSize, dialect: 'limit'
        })
        if (dj) return dj
      }
      const sortSql = stableOrderBySql(sortKeys(opts), pk, s => quoteIdent(s, '`'), tie)
      return `SELECT * FROM ${table}${whereSql}${sortSql} LIMIT ${pageSize} OFFSET ${offset}`
    }
    // 计数与取页并行（池上两条连接）：原串行 COUNT 全表扫完才取页，
    // 筛选翻页每页都付一次全表扫；现计数 15s 缓存，翻页只取页。
    // 裸表浏览读 TABLE_ROWS 估算（毫秒级）；估算无效才回退精确 COUNT。
    const countTask = plain
      ? this.exec(
          `SELECT TABLE_ROWS AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1`,
          [opts.database, opts.table]
        ).then(([stats]) => {
          const c = (stats as any[])[0]?.c
          return c != null && Number(c) > 0 ? { total: Number(c), estimated: true } : null
        })
      : this.cachedCount(opts.database, opts.table, whereSql + JSON.stringify(params), async () => {
          const [countRows] = await this.exec(`SELECT COUNT(*) AS c FROM ${table}${whereSql}`, params)
          return Number((countRows as any[])[0]?.c || 0)
        }).then(total => ({ total, estimated: false }))
    const [counted, [rows]] = await Promise.all([
      countTask,
      rowsSql().then(sql => this.exec(sql, params))
    ])
    let total = counted?.total ?? 0
    let totalEstimated = counted?.estimated ?? false
    if (!counted) {
      // 估算为 0 不能判定表真的空（统计未刷新 / 视图 TABLE_ROWS 为 NULL），回退精确统计
      total = await this.cachedCount(opts.database, opts.table, 'plain', async () => {
        const [countRows] = await this.exec(`SELECT COUNT(*) AS c FROM ${table}`, [])
        return Number((countRows as any[])[0]?.c || 0)
      })
      totalEstimated = false
    }
    const res = makeResult(rows, t0, { maxRows: Math.max(this.maxRowsLimit, pageSize) })
    return { ...res, total, totalEstimated }
  }

  /** F-01：写入前按表结构做客户端校验；元数据读不到时跳过，让数据库自己报错 */
  private async checkRowValues(database: string, table: string, row: Record<string, any>): Promise<string | null> {
    try {
      const meta = await this.tableMeta(database, table)
      if (!meta?.columns?.length) return null
      return validateMysqlRow(row, meta.columns)
    } catch (e) { log.warn('mysql', e); return null }
  }

  async insertFresh(database: string, table: string, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const invalid = await this.checkRowValues(database, table, row)
    if (invalid) return { ok: false, message: invalid }
    const sql = `INSERT INTO ${quoteIdent(database, '`')}.${quoteIdent(table, '`')} (${keys.map(k => quoteIdent(k, '`')).join(',')}) VALUES (${keys.map(() => '?').join(',')})`
    try {
      const [r] = await this.exec(sql, keys.map(k => this.norm(row[k])))
      return affectedResult((r as ResultSetHeader).affectedRows, 'insert', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async updateFresh(database: string, table: string, key: RowKey, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可更新的字段', 'No updatable columns') }
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行（请先在表设计器中设置主键）', 'Missing primary key; cannot locate the row (set a primary key in the table designer first)') }
    const invalid = await this.checkRowValues(database, table, row)
    if (invalid) return { ok: false, message: invalid }
    const sets = keys.map(k => `${quoteIdent(k, '`')} = ?`).join(', ')
    const cond = kk.map(k => `${quoteIdent(k, '`')} <=> ?`).join(' AND ')
    const sql = `UPDATE ${quoteIdent(database, '`')}.${quoteIdent(table, '`')} SET ${sets} WHERE ${cond}`
    try {
      const [r] = await this.exec(sql, [...keys.map(k => this.norm(row[k])), ...kk.map(k => this.norm(key[k]))])
      return affectedResult((r as ResultSetHeader).affectedRows, 'update', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async removeFresh(database: string, table: string, key: RowKey) {
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const cond = kk.map(k => `${quoteIdent(k, '`')} <=> ?`).join(' AND ')
    const sql = `DELETE FROM ${quoteIdent(database, '`')}.${quoteIdent(table, '`')} WHERE ${cond}`
    try {
      // X-01：删除前查外键级联，删除后把连带删除的子行数写进提示，不再静默连带删除
      const cascade = await this.cascadeChildCounts(database, table, key).catch(e => { log.warn('mysql', e); return null })
      const [r] = await this.exec(sql, kk.map(k => this.norm(key[k])))
      const affected = (r as ResultSetHeader).affectedRows
      if (cascade && cascade.total > 0 && affected > 0) {
        return {
          ok: true,
          message: bi(
            `已删除 ${affected} 行（级联删除子记录 ${cascade.total} 行：${cascade.parts}）`,
            `Deleted ${affected} row(s) (cascade-deleted ${cascade.total} child row(s): ${cascade.parts})`
          )
        }
      }
      return affectedResult(affected, 'remove', bi)
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  /**
   * X-01：找出 ON DELETE CASCADE 引用本表的外键，并按当前删除行的键值统计会被连带删除的子行数。
   * 元数据读不到/键列不匹配时返回 null（不影响删除本身）。
   */
  private async cascadeChildCounts(database: string, table: string, key: RowKey): Promise<{ total: number; parts: string } | null> {
    const [fks] = await this.exec(
      `SELECT KCU.CONSTRAINT_NAME AS cname, KCU.TABLE_NAME AS child, KCU.COLUMN_NAME AS child_col,
              KCU.REFERENCED_COLUMN_NAME AS parent_col
       FROM information_schema.KEY_COLUMN_USAGE KCU
       JOIN information_schema.REFERENTIAL_CONSTRAINTS RC
         ON RC.CONSTRAINT_SCHEMA = KCU.CONSTRAINT_SCHEMA AND RC.CONSTRAINT_NAME = KCU.CONSTRAINT_NAME
       WHERE KCU.REFERENCED_TABLE_SCHEMA = ? AND KCU.REFERENCED_TABLE_NAME = ?
         AND RC.DELETE_RULE = 'CASCADE'
       ORDER BY KCU.CONSTRAINT_NAME, KCU.ORDINAL_POSITION`,
      [database, table]
    )
    const list = (fks as any[]) || []
    if (!list.length) return null
    const groups = new Map<string, { child: string; pairs: Array<{ childCol: string; parentCol: string }> }>()
    for (const f of list) {
      const id = `${f.cname}\0${f.child}`
      if (!groups.has(id)) groups.set(id, { child: String(f.child), pairs: [] })
      groups.get(id)!.pairs.push({ childCol: String(f.child_col), parentCol: String(f.parent_col) })
    }
    let total = 0
    const parts: string[] = []
    for (const g of groups.values()) {
      if (g.pairs.some(p => key[p.parentCol] === undefined)) continue
      const where = g.pairs.map(p => `${quoteIdent(p.childCol, '`')} <=> ?`).join(' AND ')
      const params = g.pairs.map(p => this.norm(key[p.parentCol]))
      const [cr] = await this.exec(
        `SELECT COUNT(*) AS c FROM ${quoteIdent(database, '`')}.${quoteIdent(g.child, '`')} WHERE ${where}`,
        params
      )
      const n = Number((cr as any[])[0]?.c || 0)
      if (n > 0) { total += n; parts.push(`${g.child} ${n}`) }
    }
    return total > 0 ? { total, parts: parts.join('，') } : null
  }

  async cancel(): Promise<void> {
    // 只取消会话连接上的查询窗口语句：元数据池上的分页/对象树不受影响，
    // 也不再 destroy 连接打断其它标签。流式查询带着已取回的行正常结束。
    const threadId = Number((this.conn as any)?.connection?.threadId || 0)
    const hook = this.cancelHook
    this.cancelHook = null
    try { hook?.() } catch (e) { log.warn('mysql', e); /* ignore */ }
    // 仅 resolve 不够：服务端仍在跑，这条连接会一直被占用，后续查询全部排队。
    // 用另一条连接发 KILL QUERY，让服务端真正中止（用户对自己发起的线程有权限）。
    if (threadId && this.connOpts) {
      try {
        const killer = await mysql.createConnection({ ...this.connOpts, database: undefined })
        try { await killer.query(`KILL QUERY ${threadId}`) } finally { killer.destroy() }
      } catch (e) { log.warn('mysql', e); /* 无权限或连接已断开时忽略，界面仍已拿到半截结果 */ }
    }
  }

  /** 批量插入：多值 INSERT + 事务，避免逐行往返与半截数据 */
  async insertManyFresh(database: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    let session: Connection
    try { session = await this.ensureSession() } catch (e: any) {
      return { ok: false, message: e?.message || bi('连接未建立', 'Not connected') }
    }
    const keys: string[] = []
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    // F-01：批量导入/同步同样先做客户端校验，避免非严格模式下整批静默截断
    try {
      const meta = await this.tableMeta(database, table)
      if (meta?.columns?.length) {
        for (let i = 0; i < rows.length; i++) {
          const invalid = validateMysqlRow(rows[i], meta.columns)
          if (invalid) return { ok: false, message: bi(`第 ${i + 1} 行：`, `Row ${i + 1}: `) + invalid }
        }
      }
    } catch (e) { log.warn('mysql', e) }
    const chunkSize = Math.max(1, Math.min(500, Math.floor(2000 / keys.length)))
    const prefix = `INSERT INTO ${quoteIdent(database, '`')}.${quoteIdent(table, '`')} (${keys.map(k => quoteIdent(k, '`')).join(',')}) VALUES `
    let inserted = 0
    try {
      await session.beginTransaction()
      this.sessionTx = true
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize)
        const valuesSql = chunk.map(() => `(${keys.map(() => '?').join(',')})`).join(',')
        const params: any[] = []
        for (const r of chunk) for (const k of keys) params.push(this.norm(r[k]))
        await this.exec(prefix + valuesSql, params, 'session')
        inserted += chunk.length
      }
      await session.commit()
      this.sessionTx = false
      return { ok: true, message: bi(`已插入 ${inserted} 行`, `Inserted ${inserted} row(s)`) }
    } catch (e: any) {
      this.sessionTx = false
      try { await session.rollback() } catch (e) { log.warn('mysql', e); /* ignore */ }
      return { ok: false, message: e?.message || String(e) }
    }
  }

  // ——— 索引 / 外键 / 服务器信息 ———
  async createIndexFresh(database: string, table: string, index: IndexMeta): Promise<string> {
    const q = (s: string) => quoteIdent(s, '`')
    // F-07：primary:true 之前被静默忽略，建出普通非唯一索引却提示「索引已创建」。
    // MySQL 主键只能通过 ALTER TABLE ... ADD PRIMARY KEY 创建，名称固定 PRIMARY。
    if (index.primary) {
      if (!index.columns?.length) throw new Error(bi('主键索引至少需要一列', 'Primary key requires at least one column'))
      const sql = `ALTER TABLE ${q(database)}.${q(table)} ADD PRIMARY KEY (${index.columns.map(q).join(', ')})`
      await this.exec(sql)
      return sql
    }
    const sql = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(database)}.${q(table)} (${index.columns.map(q).join(', ')})`
    await this.exec(sql)
    return sql
  }
  async dropIndexFresh(database: string, table: string, name: string): Promise<string> {
    const q = (s: string) => quoteIdent(s, '`')
    const sql = `DROP INDEX ${q(name)} ON ${q(database)}.${q(table)}`
    await this.exec(sql)
    return sql
  }
  async addForeignKeyFresh(database: string, table: string, fk: ForeignKeyMeta): Promise<string> {
    const q = (s: string) => quoteIdent(s, '`')
    const refParts = fk.refTable.split('.')
    const refTable = refParts.length > 1 ? `${q(refParts[0])}.${q(refParts.slice(1).join('.'))}` : `${q(database)}.${q(fk.refTable)}`
    const sql = `ALTER TABLE ${q(database)}.${q(table)} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(q).join(', ')}) `
      + `REFERENCES ${refTable} (${fk.refColumns.map(q).join(', ')})`
      + (normalizeFkAction(fk.onDelete) ? ` ON DELETE ${normalizeFkAction(fk.onDelete)}` : '')
      + (normalizeFkAction(fk.onUpdate) ? ` ON UPDATE ${normalizeFkAction(fk.onUpdate)}` : '')
    await this.exec(sql)
    return sql
  }
  async dropForeignKeyFresh(database: string, table: string, name: string): Promise<string> {
    const q = (s: string) => quoteIdent(s, '`')
    const sql = `ALTER TABLE ${q(database)}.${q(table)} DROP FOREIGN KEY ${q(name)}`
    await this.exec(sql)
    return sql
  }
  async users(): Promise<DbUser[]> {
    try {
      // 显式转成数字：驱动对 IF() 的返回可能是字符串 "0"，`!"0"` 为 false 会把所有账号误判为已锁定
      const [rows] = await this.exec(`SELECT User AS name, Host AS host, Super_priv AS superuser, IF(account_locked='Y',1,0) AS locked FROM mysql.user ORDER BY User, Host`)
      return (rows as any[]).map(r => {
        const locked = Number(r.locked) === 1
        return {
          name: r.name, host: r.host, superuser: r.superuser === 'Y', canLogin: !locked,
          note: locked ? 'account_locked' : ''
        }
      })
    } catch (e) { log.warn('mysql', e);
      const [rows] = await this.exec('SELECT CURRENT_USER() AS cu, VERSION() AS v')
      return [{ name: (rows as any[])[0]?.cu || '-', note: bi('权限不足，仅显示当前用户', 'Insufficient privileges; showing current user only') }]
    }
  }
  async serverStatus(): Promise<ServerStatusItem[]> {
    const wanted = new Set(['Uptime', 'Threads_connected', 'Threads_running', 'Threads_created', 'Queries', 'Slow_queries',
      'Connections', 'Aborted_connects', 'Bytes_received', 'Bytes_sent', 'Innodb_rows_read', 'Innodb_buffer_pool_reads',
      'Innodb_buffer_pool_read_requests', 'Table_locks_waited', 'Open_tables', 'Max_used_connections'])
    const out: ServerStatusItem[] = []
    try {
      // 4 条互不依赖，池上并行（原串行）
      const [[rows], [vars], [sizeRows], [proc]] = await Promise.all([
        this.exec('SHOW GLOBAL STATUS'),
        this.exec(`SHOW VARIABLES WHERE Variable_name IN ('version','version_comment','character_set_server','max_connections','innodb_buffer_pool_size')`),
        this.exec(
          `SELECT TABLE_NAME AS name, TABLE_ROWS AS rows_, DATA_LENGTH AS data_len, INDEX_LENGTH AS idx_len, ENGINE AS engine, TABLE_COLLATION AS collation
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
           ORDER BY (IFNULL(DATA_LENGTH,0) + IFNULL(INDEX_LENGTH,0)) DESC LIMIT 15`),
        this.exec('SHOW PROCESSLIST')
      ])
      for (const r of rows as any[]) {
        if (wanted.has(r.Variable_name)) out.push({ key: r.Variable_name, value: String(r.Value), group: r.Variable_name.startsWith('Innodb') ? 'InnoDB' : 'Global' })
      }
      for (const r of vars as any[]) out.push({ key: r.Variable_name, value: String(r.Value), group: 'Variables' })
      for (const r of sizeRows as any[]) {
        const mb = ((Number(r.data_len) + Number(r.idx_len)) / 1024 / 1024).toFixed(2)
        out.push({ key: r.name, value: `${Number(r.rows_ || 0).toLocaleString()} 行 · ${mb} MB · ${r.engine || '-'} · ${r.collation || '-'}`, group: 'Top tables' })
      }
      out.push({ key: 'process_count', value: String((proc as any[]).length), group: 'Sessions' })
      for (const r of (proc as any[]).slice(0, 30)) {
        out.push({ key: `${r.Id} · ${r.User}@${r.Host}`, value: `${r.Command} · ${r.Time}s · ${String(r.Info || '').slice(0, 60)}`, group: 'Sessions' })
      }
    } catch (e: any) {
      out.push({ key: 'error', value: e?.message || String(e), group: 'Error' })
    }
    return out
  }
  async explain(sqlText: string, database?: string, _timeoutMs = 0): Promise<QueryResult> {
    const head = sqlText.trim().slice(0, 12).toUpperCase()
    if (!/^(SELECT|UPDATE|DELETE|INSERT|REPLACE|WITH|TABLE)/.test(head)) {
      throw new Error(bi('仅支持对 SELECT/UPDATE/DELETE/INSERT 语句生成执行计划', 'Execution plan is only available for SELECT/UPDATE/DELETE/INSERT'))
    }
    const t0 = Date.now()
    // USE 必须单独执行（驱动默认不开启多语句），否则会报语法错误
    if (database) await this.exec(`USE ${quoteIdent(database, '`')}`, undefined, 'session')
    const [rows] = await this.exec(`EXPLAIN ${sqlText}`, undefined, 'session')
    return makeResult(rows as any[], t0, { maxRows: this.maxRowsLimit })
  }

  // ——— 表设计器 ———
  async createTableWithColumnsFresh(database: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    const q = (s: string) => quoteIdent(s, '`')
    if (!columns.length) throw new Error(bi('至少需要一个字段', 'At least one column is required'))
    const defs = columns.map(c => columnDdl(c, { quote: q, identity: 'mysql', comment: true }))
    const pks = columns.filter(c => c.primaryKey).map(c => q(c.name))
    if (pks.length) defs.push(`PRIMARY KEY (${pks.join(', ')})`)
    const sql = `CREATE TABLE ${q(database)}.${q(table)} (\n  ${defs.join(',\n  ')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    await this.exec(sql)
    return [sql]
  }

  async alterTableFresh(database: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    const q = (s: string) => quoteIdent(s, '`')
    const full = `${q(database)}.${q(table)}`
    const current = await this.tableMetaFresh(database, table)
    const currentPk = current.primaryKeys || []
    const clauses: string[] = []
    for (const name of plan.drop) clauses.push(`DROP COLUMN ${q(name)}`)
    for (const c of plan.add) clauses.push(`ADD COLUMN ${columnDdl(c, { quote: q, identity: 'mysql', comment: true })}`)
    for (const c of plan.modify) {
      const def = columnDdl(c, { quote: q, identity: 'mysql', comment: true })
      if (c.oldName && c.oldName !== c.name) clauses.push(`CHANGE COLUMN ${q(c.oldName)} ${def}`)
      else clauses.push(`MODIFY COLUMN ${def}`)
    }
    if (plan.primaryKey) {
      const next = plan.primaryKey.filter(Boolean)
      if (next.join(',') !== currentPk.join(',')) {
        if (currentPk.length) clauses.push('DROP PRIMARY KEY')
        if (next.length) clauses.push(`ADD PRIMARY KEY (${next.map(q).join(', ')})`)
      }
    }
    if (!clauses.length) return []
    const sql = `ALTER TABLE ${full}\n  ${clauses.join(',\n  ')}`
    await this.exec(sql)
    return [sql]
  }

  async objectDefinition(database: string, kind: string, name: string): Promise<string> {
    const kw = kind === 'view' ? 'VIEW' : kind === 'procedure' ? 'PROCEDURE' : kind === 'function' ? 'FUNCTION'
      : kind === 'trigger' ? 'TRIGGER' : kind === 'event' ? 'EVENT' : 'TABLE'
    const [r] = await this.exec(`SHOW CREATE ${kw} ${quoteIdent(database, '`')}.${quoteIdent(name, '`')}`)
    const row = (r as any[])[0] || {}
    // 注意：SHOW CREATE TRIGGER 的正文列名叫「SQL Original Statement」，不是 Create Trigger，
    // 按 /^Create / 找不到，之前转储就把触发器漏掉了
    const key = Object.keys(row).find(k => /^Create /i.test(k)) || (kind === 'trigger' ? 'SQL Original Statement' : undefined)
    const ddl = key ? String(row[key]) : ''
    if (kind !== 'view') return ddl
    // 视图定义会随会话当前库变化而带上 `源库`.`视图` 前缀；跨库同步/还原前必须归一化，
    // 否则视图会被建到源库（或报 already exists）。同时去掉 DEFINER，避免跨账号还原失败。
    return ddl
      .replace(/DEFINER=`[^`]*`@`[^`]*`\s*/i, '')
      .replace(/VIEW\s+`[^`]+`\.`([^`]+)`/i, 'VIEW `$1`')
  }

  // ——— 对象管理（DDL） ———
  private q(name: string): string { return quoteIdent(name, '`') }

  async createDatabaseFresh(name: string): Promise<void> {
    await this.exec(`CREATE DATABASE IF NOT EXISTS ${this.q(name)}`)
  }
  async dropDatabaseFresh(name: string): Promise<void> {
    await this.exec(`DROP DATABASE ${this.q(name)}`)
  }
  async createObjectFresh(database: string, kind: string, name: string): Promise<void> {
    const db = this.q(database), obj = this.q(name)
    if (kind === 'view') throw new Error(bi('请使用 SQL 编辑器 CREATE VIEW 创建视图', 'Use the SQL editor to CREATE VIEW'))
    if (kind === 'procedure' || kind === 'function') throw new Error(bi('请使用 SQL 编辑器创建存储过程/函数', 'Use the SQL editor to create routines'))
    // 触发器和事件必须带完整定义（BEFORE/AFTER、ON SCHEDULE 等），不能像表一样建空壳；
    // 没有这道拦截时，右键「新建触发器」会掉到最后一行、建出一张同名的表
    if (kind === 'trigger' || kind === 'event') throw new Error(bi('请使用 SQL 编辑器创建触发器/事件', 'Use the SQL editor to create triggers/events'))
    if (kind !== 'table') throw new Error(bi('不支持新建该类型对象', 'Cannot create this object type'))
    await this.exec(`CREATE TABLE ${db}.${obj} (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)
  }
  async dropObjectFresh(database: string, kind: string, name: string): Promise<void> {
    const full = `${this.q(database)}.${this.q(name)}`
    const kw = kind === 'view' ? 'VIEW' : kind === 'procedure' ? 'PROCEDURE' : kind === 'function' ? 'FUNCTION'
      : kind === 'trigger' ? 'TRIGGER' : kind === 'event' ? 'EVENT' : 'TABLE'
    await this.exec(`DROP ${kw} IF EXISTS ${full}`)
  }
  async renameObjectFresh(database: string, kind: string, oldName: string, newName: string): Promise<void> {
    if (kind === 'view' || kind === 'procedure' || kind === 'function') throw new Error(bi('仅支持重命名数据表', 'Only tables can be renamed'))
    await this.exec(`RENAME TABLE ${this.q(database)}.${this.q(oldName)} TO ${this.q(database)}.${this.q(newName)}`)
  }
  async truncateObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('仅支持清空数据表', 'Only tables can be truncated'))
    await this.exec(`TRUNCATE TABLE ${this.q(database)}.${this.q(name)}`)
  }

  // ——— 依赖关系 ———
  async dependencies(database: string, table: string): Promise<DependencyInfo> {
    const empty: [any[], any] = [[], []]
    const grab = (sql: string, params: any[]) => this.exec(sql, params).catch(e => { log.warn('mysql', e); return empty })
    const [[fkIn], [vs], [ts], [fkOut]] = await Promise.all([
      grab(`SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS c FROM information_schema.KEY_COLUMN_USAGE
            WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ? AND TABLE_NAME <> ?`,
        [database, table, table]),
      grab(`SELECT DISTINCT VIEW_NAME AS v FROM information_schema.VIEW_TABLE_USAGE
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [database, table]),
      grab(`SELECT TRIGGER_NAME AS n FROM information_schema.TRIGGERS
            WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?`, [database, table]),
      grab(`SELECT DISTINCT REFERENCED_TABLE_NAME AS t, CONSTRAINT_NAME AS c FROM information_schema.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
        [database, table])
    ])
    const referrers: ObjectDependency[] = [
      ...(fkIn as any[]).map(r => ({ name: r.t, kind: 'table', detail: `FK ${r.c}` })),
      ...(vs as any[]).map(r => ({ name: r.v, kind: 'view' })),
      ...(ts as any[]).map(r => ({ name: r.n, kind: 'trigger' }))
    ]
    const references: ObjectDependency[] = (fkOut as any[]).map(r => ({ name: r.t, kind: 'table', detail: `FK ${r.c}` }))
    return { referrers, references }
  }

  // ——— 检查约束 ———
  async listChecks(database: string, table: string): Promise<CheckConstraint[]> {
    const [rows] = await this.exec(
      `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expr
       FROM information_schema.TABLE_CONSTRAINTS tc
       JOIN information_schema.CHECK_CONSTRAINTS cc
         ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
       WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'
       ORDER BY tc.CONSTRAINT_NAME`, [database, table])
    return (rows as any[]).map(r => ({ name: r.name, expression: r.expr }))
  }
  async addCheckFresh(database: string, table: string, name: string, expression: string): Promise<string> {
    const sql = `ALTER TABLE ${this.q(database)}.${this.q(table)} ADD CONSTRAINT ${this.q(name)} CHECK (${assertSingleSqlFragment(expression, 'CHECK 表达式')})`
    await this.exec(sql)
    return sql
  }
  async dropCheckFresh(database: string, table: string, name: string): Promise<string> {
    const sql = `ALTER TABLE ${this.q(database)}.${this.q(table)} DROP CHECK ${this.q(name)}`
    await this.exec(sql)
    return sql
  }

  // ——— 分区 ———
  async listPartitions(database: string, table: string): Promise<PartitionInfo[]> {
    const [rows] = await this.exec(
      `SELECT PARTITION_NAME AS name, PARTITION_METHOD AS method, PARTITION_EXPRESSION AS expr,
              PARTITION_DESCRIPTION AS descr, TABLE_ROWS AS rows
       FROM information_schema.PARTITIONS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND PARTITION_NAME IS NOT NULL
       ORDER BY PARTITION_ORDINAL_POSITION`, [database, table])
    return (rows as any[]).map(r => ({
      name: r.name, method: r.method || '', expression: r.expr || '', description: r.descr || '', tableRows: Number(r.rows) || 0
    }))
  }
  async setPartitionFresh(database: string, table: string, sql: string): Promise<string> {
    // M8：只允许对目标表本身的 ALTER TABLE ... PARTITION，且单条语句
    const stmt = assertSingleSqlFragment(sql.replace(/;\s*$/, ''), '分区语句')
    const m = /^ALTER\s+TABLE\s+(?:`([^`]+)`\s*\.\s*)?`?([A-Za-z0-9_$]+)`?\b[\s\S]*\bPARTITION\b/i.exec(stmt)
    if (!m || (m[1] && m[1] !== database) || m[2] !== table) {
      throw new Error(bi('分区语句必须是针对当前表的 ALTER TABLE ... PARTITION BY', 'Partition statement must be ALTER TABLE ... PARTITION BY for the current table'))
    }
    await this.exec(stmt)
    return stmt
  }

  /** 复制表：CREATE TABLE ... LIKE 复制结构，可选 INSERT ... SELECT 复制数据 */
  async copyTableFresh(database: string, table: string, newName: string, withData: boolean, targetDb?: string): Promise<string[]> {
    const src = this.q(database)
    const tgt = this.q(targetDb || database)
    const sqls = [`CREATE TABLE ${tgt}.${this.q(newName)} LIKE ${src}.${this.q(table)}`]
    await this.exec(sqls[0])
    if (withData) {
      const ins = `INSERT INTO ${tgt}.${this.q(newName)} SELECT * FROM ${src}.${this.q(table)}`
      await this.exec(ins)
      sqls.push(ins)
    }
    return sqls
  }

  /** 表维护：CHECK / OPTIMIZE / ANALYZE / REPAIR —— 返回结果行，界面里逐行展示 */
  async maintainTableFresh(database: string, table: string, op: string): Promise<MaintainResult> {
    const kw = op === 'optimize' ? 'OPTIMIZE' : op === 'analyze' ? 'ANALYZE' : op === 'repair' ? 'REPAIR' : op === 'check' ? 'CHECK' : ''
    if (!kw) throw new Error(bi(`不支持的维护操作: ${op}`, `Unsupported maintain operation: ${op}`))
    const sql = `${kw} TABLE ${this.q(database)}.${this.q(table)}`
    const [rows] = await this.exec(sql)
    const lines = (Array.isArray(rows) ? rows : []).map((r: any) =>
      Object.values(r).map(v => (v == null ? '' : String(v))).join('  ·  '))
    return { sql: [sql], lines: lines.length ? lines : [sql] }
  }

  private norm(v: any): any {
    if (v === undefined) return null
    const bin = decodeBinaryValue(v); if (bin) return bin
    if (typeof v === 'string') {
      if (isTzAwareIso(v)) return new Date(v) // M12：naive ISO 文本不误转
    }
    // F-02：JSON 列读回是 object/array，回写时 mysql2 会把它序列化成 [object Object]；
    // 对象统一 JSON.stringify（Date / Buffer / 二进制结构除外）。
    if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) return JSON.stringify(v)
    return v
  }
}

async function readFileSafe(path: string): Promise<Buffer> {
  const { readFile } = await import('node:fs/promises')
  return readFile(path)
}
