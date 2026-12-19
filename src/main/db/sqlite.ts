import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { log } from '../services/log'
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { BaseAdapter, makeResult, quoteIdent, columnDdl, buildWhere, orderBySql } from './base'
import { bi } from '../../shared/i18n'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, ForeignKeyMeta, DbUser, ServerStatusItem, TableProperties
} from '../../shared/types'

let SQL: SqlJsStatic | null = null

const q = (s: string) => quoteIdent(s, '"')
const lit = (s: string) => `'${String(s).replaceAll("'", "''")}'`
const uniqName = (base: string, taken: Set<string>): string => {
  let n = `${base}_new`
  while (taken.has(n)) n += '_'
  return n
}

const MUTATING_HEADS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'DROP', 'ALTER',
  'TRUNCATE', 'VACUUM', 'REINDEX', 'ANALYZE', 'COMMIT', 'END'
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
  private db: Database | null = null
  private filePath = ''

  /** SQLite 只有主库，表名不能带库前缀（与 page 里的 FROM 写法一致，建议值查询也走这里） */
  protected tableRef(_database: string, table: string): string {
    return q(table)
  }

  async connect(): Promise<void> {
    this.filePath = (this.cfg.database || '').trim()
    if (!this.filePath) throw new Error(bi('请在「数据库」中填写 SQLite 文件路径（.db / .sqlite）', 'Set the SQLite file path (.db / .sqlite) in the Database field'))
    if (!SQL) SQL = await initSqlJs()
    const isNew = !existsSync(this.filePath)
    this.db = isNew ? new SQL.Database() : new SQL.Database(readFileSync(this.filePath))
    if (isNew) this.persist()
    try { this.run0('PRAGMA foreign_keys = ON') } catch (e) { log.warn('sqlite', e); /* ignore */ }
  }

  async close(): Promise<void> {
    try { this.persist() } catch (e) { log.warn('sqlite', e); /* ignore */ }
    try { this.db?.close() } catch (e) { log.warn('sqlite', e); /* ignore */ }
    this.db = null
  }

  async ping(): Promise<boolean> { return !!this.db }

  /** 写回磁盘（sql.js 在内存中操作） */
  private persist(): void {
    if (!this.db || !this.filePath) return
    writeFileSync(this.filePath, Buffer.from(this.db.export()))
  }

  /** 执行任意 SQL，返回列与行（DDL/DML 返回受影响行数） */
  private exec(sqlText: string, params: any[] = [], persist = false): { columns: string[]; rows: any[]; affected: number } {
    if (!this.db) throw new Error(bi('连接未建立', 'Not connected'))
    this.lastSql.push(sqlText)
    const norm = (v: any): any => {
      if (v instanceof Uint8Array) return { __binary: true, size: v.length }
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
        if (params.length) stmt.bind(params.map(p => (p && typeof p === 'object' && !(p instanceof Date) ? JSON.stringify(p) : p)))
        while (stmt.step()) {
          const raw = stmt.getAsObject()
          const row: Record<string, any> = {}
          for (const k of Object.keys(raw)) row[k] = norm(raw[k])
          rows.push(row)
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
    this.db.run(sqlText, params.map(p => (p && typeof p === 'object' && !(p instanceof Date) ? JSON.stringify(p) : p)) as any)
  }

  async listDatabases(): Promise<string[]> {
    const name = basename(this.filePath).replace(/\.(db|sqlite3?|db3)$/i, '')
    return [name || 'main']
  }

  async listObjects(_database: string): Promise<DbObject[]> {
    const r = this.exec(`SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`)
    const out: DbObject[] = []
    for (const row of r.rows as any[]) out.push({ kind: row.type === 'view' ? 'view' : 'table', name: row.name, container: 'main' })
    // 触发器
    const tg = this.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)
    for (const row of tg.rows as any[]) out.push({ kind: 'trigger', name: row.name, container: 'main' })
    return out
  }

  private pragma(name: string, table: string): any[] {
    return this.exec(`PRAGMA ${name}(${lit(table)})`).rows
  }

  async tableMeta(_database: string, table: string): Promise<TableMeta> {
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
      for (const ix of this.pragma('index_list', table) as any[]) {
        const info = this.pragma('index_info', ix.name)
        indexes.push({
          name: ix.name,
          columns: info.map((i: any) => i.name).filter(Boolean),
          unique: Number(ix.unique) === 1,
          primary: ix.origin === 'pk'
        })
      }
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
    const kind = this.exec(`SELECT type FROM sqlite_master WHERE name = ?`, [table]).rows[0]
    let ddl = ''
    try { ddl = await this.objectDefinition('main', (kind as any)?.type === 'view' ? 'view' : 'table', table) } catch (e) { log.warn('sqlite', e); /* ignore */ }
    return { name: table, kind: (kind as any)?.type === 'view' ? 'view' : 'table', columns, primaryKeys: columns.filter(c => c.primaryKey).map(c => c.name), indexes, foreignKeys, ddl }
  }

  /** 表属性：行数 COUNT + dbstat 大小（可用时）+ sqlite_master 触发器 */
  override async tableProperties(database: string, table: string): Promise<TableProperties> {
    const base = await super.tableProperties(database, table)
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

  async query(sqlText: string, _database?: string): Promise<QueryResult> {
    const t0 = Date.now()
    const r = this.exec(sqlText, [], isMutatingSqliteSql(sqlText))
    if (r.columns.length) return { ...makeResult(r.rows, t0, { maxRows: this.maxRowsLimit }), columns: r.columns }
    return makeResult([], t0, {
      affectedRows: r.affected,
      info: bi(`${r.affected} 行受影响`, `${r.affected} row(s) affected`)
    })
  }

  async page(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const table = q(opts.table)
    const where: string[] = []
    const w = buildWhere(
      opts.conditions,
      { quote: f => q(f), ph: () => '?', like: 'LIKE', text: col => `CAST(${col} AS TEXT)` },
      opts.filters
    )
    if (w.sql) where.push(w.sql)
    const params = w.params
    if (opts.whereSql && opts.whereSql.trim()) where.push('(' + opts.whereSql.trim() + ')')
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const sortSql = orderBySql(opts, q)
    const offset = Math.max(0, (opts.page - 1) * opts.pageSize)
    const total = Number(this.exec(`SELECT COUNT(*) AS c FROM ${table}${whereSql}`, params).rows[0]?.c || 0)
    const r = this.exec(`SELECT * FROM ${table}${whereSql}${sortSql} LIMIT ${opts.pageSize} OFFSET ${offset}`, params)
    const res = { ...makeResult(r.rows, t0, { maxRows: Math.max(this.maxRowsLimit, opts.pageSize) }), columns: r.columns }
    return { ...res, total }
  }

  private norm(v: any): any {
    if (v === undefined || v === null) return null
    if (typeof v === 'boolean') return v ? 1 : 0
    if (v && typeof v === 'object' && (v as any).__binary) return null
    if (v && typeof v === 'object') return JSON.stringify(v)
    return v
  }

  async insert(_db: string, table: string, row: Record<string, any>) {
    const keys = Object.keys(row)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    try {
      this.exec(`INSERT INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map(k => this.norm(row[k])), true)
      return { ok: true, message: bi('已插入 1 行', 'Inserted 1 row') }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async insertMany(_db: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    const keys: string[] = []
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k)
    if (!keys.length) return { ok: false, message: bi('没有可插入的字段', 'No insertable columns') }
    const sqlText = `INSERT INTO ${q(table)} (${keys.map(q).join(',')}) VALUES (${keys.map(() => '?').join(',')})`
    try {
      this.run0('BEGIN')
      for (const row of rows) this.run0(sqlText, keys.map(k => this.norm(row[k])))
      this.run0('COMMIT')
      this.persist()
      return { ok: true, message: bi(`已插入 ${rows.length} 行`, `Inserted ${rows.length} row(s)`) }
    } catch (e: any) {
      try { this.run0('ROLLBACK') } catch (e) { log.warn('sqlite', e); /* ignore */ }
      return { ok: false, message: e?.message || String(e) }
    }
  }

  async update(_db: string, table: string, key: RowKey, row: Record<string, any>) {
    const keys = Object.keys(row)
    const kk = Object.keys(key)
    if (!keys.length) return { ok: false, message: bi('没有可更新的字段', 'No updatable columns') }
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params: any[] = keys.map(k => this.norm(row[k]))
    const sets = keys.map(k => `${q(k)} = ?`).join(', ')
    const cond = kk.map(k => { params.push(this.norm(key[k])); return `${q(k)} = ?` }).join(' AND ')
    try {
      const r = this.exec(`UPDATE ${q(table)} SET ${sets} WHERE ${cond}`, params, true)
      return { ok: true, message: bi(`已更新 ${r.affected} 行`, `Updated ${r.affected} row(s)`) }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async remove(_db: string, table: string, key: RowKey) {
    const kk = Object.keys(key)
    if (!kk.length) return { ok: false, message: bi('缺少主键，无法定位行', 'Missing primary key; cannot locate the row') }
    const params = kk.map(k => this.norm(key[k]))
    const cond = kk.map(k => `${q(k)} = ?`).join(' AND ')
    try {
      const r = this.exec(`DELETE FROM ${q(table)} WHERE ${cond}`, params, true)
      return { ok: true, message: bi(`已删除 ${r.affected} 行`, `Deleted ${r.affected} row(s)`) }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async cancel(): Promise<void> { /* sql.js 为同步执行，无需取消 */ }

  async createObject(_db: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('SQLite 请在 SQL 编辑器中创建视图/触发器', 'Create views/triggers in the SQL editor for SQLite'))
    this.exec(`CREATE TABLE ${q(name)} (id INTEGER PRIMARY KEY AUTOINCREMENT)`, [], true)
  }
  async dropObject(_db: string, kind: string, name: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : kind === 'trigger' ? 'TRIGGER' : 'TABLE'
    this.exec(`DROP ${kw} IF EXISTS ${q(name)}`, [], true)
  }
  async renameObject(_db: string, kind: string, oldName: string, newName: string): Promise<void> {
    const kw = kind === 'view' ? 'VIEW' : 'TABLE'
    this.exec(`ALTER ${kw} ${q(oldName)} RENAME TO ${q(newName)}`, [], true)
  }
  async truncateObject(_db: string, kind: string, name: string): Promise<void> {
    if (kind !== 'table') throw new Error(bi('仅支持清空数据表', 'Only tables can be truncated'))
    this.exec(`DELETE FROM ${q(name)}`, [], true)
    try { this.run0(`DELETE FROM sqlite_sequence WHERE name = ${lit(name)}`) } catch (e) { log.warn('sqlite', e); /* 无 AUTOINCREMENT 时忽略 */ }
    this.persist()
  }

  async createTableWithColumns(_db: string, table: string, columns: ColumnDef[]): Promise<string[]> {
    if (!columns.length) throw new Error(bi('至少需要一个字段', 'At least one column is required'))
    const sql = `CREATE TABLE ${q(table)} (\n  ${sqliteDefs(columns).join(',\n  ')}\n)`
    this.exec(sql, [], true)
    return [sql]
  }

  async alterTable(_db: string, table: string, plan: TableDesignPlan): Promise<string[]> {
    const current = await this.tableMeta('main', table)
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
      try {
        this.run0('PRAGMA foreign_keys = OFF')
        this.run0('BEGIN')
        for (const s of stmts) this.run0(s)
        this.run0('COMMIT')
      } catch (e: any) {
        try { this.run0('ROLLBACK') } catch (e) { log.warn('sqlite', e); /* ignore */ }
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

  async createIndex(_db: string, table: string, index: IndexMeta): Promise<string> {
    const sql = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${q(table)} (${index.columns.map(q).join(', ')})`
    this.exec(sql, [], true)
    return sql
  }
  async dropIndex(_db: string, _table: string, name: string): Promise<string> {
    const sql = `DROP INDEX ${q(name)}`
    this.exec(sql, [], true)
    return sql
  }
  async addForeignKey(): Promise<string> {
    throw new Error(bi('SQLite 不支持为已有表添加外键（需在 CREATE TABLE 时定义）；可在表设计器中重建表', 'SQLite cannot add foreign keys to an existing table; define them at CREATE TABLE time'))
  }
  async dropForeignKey(): Promise<string> {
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

  async explain(sqlText: string): Promise<QueryResult> {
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
