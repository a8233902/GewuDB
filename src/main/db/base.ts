import type {
  ConnectionConfig, DbObject, TableMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, CheckConstraint, PartitionInfo, DependencyInfo, TableProperties,
  FilterCondition
} from '../../shared/types'
import { bi } from '../../shared/i18n'
import { buildFilterTree, treeToSql } from '../../shared/filters'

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
  /** 单次查询返回行数上限（可由设置下发） */
  protected maxRowsLimit = 5000
  /** 最近一次执行的 SQL（供错误定位与 DDL 预览） */
  protected lastSql: string[] = []

  constructor(protected cfg: ConnectionConfig) {}

  /** 由主进程在设置变更时下发（0 表示不限制） */
  setMaxRows(n: number): void {
    if (n === 0) { this.maxRowsLimit = Number.MAX_SAFE_INTEGER; return }
    if (Number.isFinite(n) && n > 0) this.maxRowsLimit = Math.floor(n)
  }

  /** 取出并清空最近执行的 SQL 记录 */
  drainSql(): string[] {
    const s = this.lastSql
    this.lastSql = []
    return s
  }

  abstract connect(): Promise<void>
  abstract close(): Promise<void>
  abstract listDatabases(): Promise<string[]>
  abstract listObjects(database: string): Promise<DbObject[]>
  abstract tableMeta(database: string, table: string): Promise<TableMeta>
  abstract query(sql: string, database?: string): Promise<QueryResult>
  abstract page(opts: DataQueryOptions): Promise<DataPageResult>
  abstract insert(database: string, table: string, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
  abstract update(database: string, table: string, key: RowKey, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
  abstract remove(database: string, table: string, key: RowKey): Promise<{ ok: boolean; message: string }>
  abstract cancel(): Promise<void>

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
  async distinctValues(database: string, table: string, column: string, limit = 300): Promise<string[]> {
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
  async insertMany(database: string, table: string, rows: Record<string, any>[]): Promise<{ ok: boolean; message: string }> {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    for (const row of rows) {
      const r = await this.insert(database, table, row)
      if (!r.ok) return r
    }
    return { ok: true, message: bi(`已插入 ${rows.length} 行`, `Inserted ${rows.length} row(s)`) }
  }

  // ——— 对象管理（DDL）：子类按需覆盖 ———
  /** 新建数据库/集合库 */
  async createDatabase(_name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持新建数据库', 'Creating database is not supported for this database type')) }
  /** 删除数据库 */
  async dropDatabase(_name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持删除数据库', 'Dropping database is not supported for this database type')) }
  /** 新建表/集合 */
  async createObject(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持新建该对象', 'Creating this object is not supported')) }
  /** 删除表/视图/集合/存储过程等 */
  async dropObject(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持删除该对象', 'Dropping this object is not supported')) }
  /** 重命名表/集合 */
  async renameObject(_database: string, _kind: string, _oldName: string, _newName: string): Promise<void> { throw new Error(bi('当前数据库类型不支持重命名该对象', 'Renaming this object is not supported')) }
  /** 清空表/集合数据 */
  async truncateObject(_database: string, _kind: string, _name: string): Promise<void> { throw new Error(bi('当前数据库类型不支持清空该对象', 'Truncating this object is not supported')) }

  /** 复制表（结构 + 可选数据）；targetDb 用于「粘贴到另一个数据库」（同连接内跨库） */
  async copyTable(_database: string, _table: string, _newName: string, _withData: boolean, _targetDb?: string): Promise<string[]> {
    throw new Error(bi('当前数据库类型不支持复制表', 'Copying tables is not supported'))
  }
  /** 表维护（检查/优化/分析/修复）：返回执行的语句与该语句的结果行，供界面展示 */
  async maintainTable(_database: string, _table: string, _op: string): Promise<MaintainResult> {
    throw new Error(bi('当前数据库类型不支持表维护', 'Table maintenance is not supported'))
  }
  /** 按字段定义建表（表设计器） */
  async createTableWithColumns(_database: string, _table: string, _columns: ColumnDef[]): Promise<string[]> {
    throw new Error(bi('当前数据库类型不支持表设计器', 'Table designer is not supported for this database type'))
  }

  /** 按差异计划修改表结构（表设计器） */
  async alterTable(_database: string, _table: string, _plan: TableDesignPlan): Promise<string[]> {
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
  async tableProperties(database: string, table: string): Promise<TableProperties> {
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
        indexes: meta.kind !== 'collection' || (meta.indexes?.length ?? 0) > 0,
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
  async createIndex(_database: string, _table: string, _index: IndexMeta): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理索引', 'Index management is not supported for this database type'))
  }
  async dropIndex(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理索引', 'Index management is not supported for this database type'))
  }
  /** 检查约束（默认不支持，由具体适配器覆写） */
  async listChecks(_database: string, _table: string): Promise<CheckConstraint[]> { return [] }
  async addCheck(_database: string, _table: string, _name: string, _expression: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持检查约束', 'Check constraints are not supported'))
  }
  async dropCheck(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持检查约束', 'Check constraints are not supported'))
  }
  /** 分区信息 */
  async listPartitions(_database: string, _table: string): Promise<PartitionInfo[]> { return [] }
  async setPartition(_database: string, _table: string, _sql: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持分区', 'Partitioning is not supported'))
  }

  /** 依赖关系（谁引用我 / 我引用谁） */
  async dependencies(_database: string, _table: string): Promise<DependencyInfo> { return { referrers: [], references: [] } }

  async addForeignKey(_database: string, _table: string, _fk: ForeignKeyMeta): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理外键', 'Foreign key management is not supported for this database type'))
  }
  async dropForeignKey(_database: string, _table: string, _name: string): Promise<string> {
    throw new Error(bi('当前数据库类型不支持管理外键', 'Foreign key management is not supported for this database type'))
  }

  // ——— 服务器信息 ———
  /** 数据库用户 / 角色列表（服务器安全） */
  async users(): Promise<DbUser[]> { return [] }
  /** 服务器状态指标（服务器监控） */
  async serverStatus(): Promise<ServerStatusItem[]> { return [] }

  /** 执行计划：默认按标准 EXPLAIN 前缀实现，方言差异由子类覆盖 */
  async explain(sqlText: string, database?: string): Promise<QueryResult> {
    return this.query(`EXPLAIN ${sqlText}`, database)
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

/** 把字段定义转成 DDL 片段（通用实现，方言差异由 quote / 自增语法参数控制） */
/** 字段类型白名单：只允许 字母开头 + 可选 (数字[,数字]) + 可选 unsigned 等后缀，防止 DDL 注入 */
function safeColumnType(t: string): string {
  const s = String(t || '').trim()
  if (/^[A-Za-z][A-Za-z0-9 ]*(\(\s*\d+\s*(,\s*\d+\s*)?\))?$/i.test(s)) return s
  return 'VARCHAR(255)'
}
/** 默认值只允许字面量（数字、引号字符串、NULL、CURRENT_TIMESTAMP 等），拒绝分号与注释 */
function safeDefault(v: string): string {
  const s = String(v).trim()
  if (/^(NULL|TRUE|FALSE|CURRENT_TIMESTAMP(\(\))?|CURRENT_DATE|CURRENT_TIME|-?\d+(\.\d+)?|'(?:[^']|'')*'|"(?:[^"]|"")*")$/i.test(s)) return s
  return ''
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

/** 二进制值 → IPC 安全形状（小数据带 base64，大数据只报大小，避免 IPC 崩溃） */
function binaryValue(buf: Uint8Array): any {
  const n = buf.length
  return n <= 64 * 1024
    ? { __binary: true, encoding: 'base64', size: n, data: Buffer.from(buf).toString('base64') }
    : { __binary: true, encoding: 'none', size: n, data: null }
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
  if (value instanceof Date) return value.toISOString()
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
export function sanitizeRows(rows: any[]): Record<string, any>[] {
  const out: Record<string, any>[] = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (r === null || typeof r !== 'object') { out[i] = r; continue }
    if (Array.isArray(r)) { out[i] = sanitize(r); continue }
    const keys = Object.keys(r)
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
 * 列名统一为字符串。
 *
 * 大结果集优化：绝大多数结果集是同构的（同一 SELECT 列固定），
 * 抽样前若干行即可定论；不再对 5 万行逐行 Object.keys()。
 * 抽样发现异构时才回退到全量并集（Mongo 无模式集合等场景）。
 */
export function columnsOf(rows: Record<string, any>[]): string[] {
  if (!rows.length) return []
  const first = rows[0] || {}
  const keys = Object.keys(first)
  const probe = Math.min(rows.length, 64)
  let same = true
  for (let i = 1; i < probe; i++) {
    const r = rows[i]
    if (!r || Object.keys(r).length !== keys.length) { same = false; break }
  }
  if (same) return keys
  const set = new Set(keys)
  for (const r of rows) for (const k of Object.keys(r)) set.add(k)
  return [...set]
}

/** 构建结果对象 */
export function makeResult(rows: any[], startedAt: number, opts: { maxRows?: number; affectedRows?: number; info?: string; columnTypes?: Record<string, string>; columns?: string[] } = {}): QueryResult {
  const max = opts.maxRows ?? 5000
  // 先截断再清洗，避免百万行全量递归 sanitize 造成内存峰值
  const src = rows || []
  const truncated = src.length > max
  const kept = sanitizeRows(truncated ? src.slice(0, max) : src)
  return {
    // 允许调用方显式给列头。Redis GET nil 这类空结果需要保留表头，
    // 才能渲染成「带列的空网格」而不是退化成 Query Info 提示。
    columns: opts.columns ?? columnsOf(kept),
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

/** 把用户输入的筛选值转成 SQL LIKE 模式 */
export function likePattern(value: string): string {
  if (!value) return '%'
  return value.includes('%') || value.includes('_') ? value : `%${value}%`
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
    value: (v: any) => { params.push(v); return d.ph(params.length - 1) }
  })
  return { sql, params }
}

/** 安全的标识符引用（白名单字符） */
export function quoteIdent(name: string, quote = '"'): string {
  return `${quote}${String(name).replaceAll(quote, quote + quote)}${quote}`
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
function splitByGo(sql: string, opts: SplitOptions = {}): string[] {
  const batches = sql.split(/^[ \t]*GO(?:[ \t]+\d+)?[ \t]*(?:\r?\n|$)/im)
  const out: string[] = []
  for (const batch of batches) {
    out.push(...smartSplit(batch, ';', opts))
  }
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
