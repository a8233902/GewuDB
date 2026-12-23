import type { BaseAdapter } from '../db/base'
import type {
  ColumnDiff, ColumnMeta, DbType, FkDiff, ForeignKeyMeta, IndexDiff, StructureDiffResult,
  StructureSyncOptions, TableDiff, TableMeta
} from '../../shared/types'
import { quoteIdent, bracketIdent } from '../db/base'
import { normalizeFkAction, mapLimit } from '../../shared/batchM'

/**
 * 结构同步 —— 比对两端对象的列 / 索引 / 主键差异，并生成目标端的同步语句。
 * 语句生成复用适配器能力（ADD/DROP/MODIFY 由各适配器按方言实现），
 * 索引与主键之外的差异通过标准 SQL 生成。
 */

const SQL_QUOTES: Record<DbType, (s: string) => string> = {
  mysql: s => quoteIdent(s, '`'),
  mariadb: s => quoteIdent(s, '`'),
  mssql: s => bracketIdent(s),
  mongodb: s => s,
  postgres: s => quoteIdent(s, '"'),
  sqlite: s => quoteIdent(s, '"'),
  redis: s => s
}

export interface CompareInput {
  sourceConnId: string
  sourceDatabase: string
  targetConnId: string
  targetDatabase: string
  tables?: string[]
}

/** 归一化类型串，避免大小写/空白造成误判 */
function normType(t: string): string {
  return String(t || '').toLowerCase().replace(/\s+/g, '').replace(/integer/g, 'int').replace(/nvarchar/g, 'varchar')
}

function normDefault(v: string | null | undefined): string {
  if (v === null || v === undefined) return ''
  return String(v).replace(/^\(|\)$/g, '').replace(/^'(.*)'$/, '$1').trim().toLowerCase()
}

export async function compareStructures(
  src: BaseAdapter, dst: BaseAdapter,
  input: CompareInput,
  srcType: DbType, dstType: DbType
): Promise<StructureDiffResult> {
  const presenceOnly = srcType === 'mongodb' || dstType === 'mongodb'

  const [srcAll, dstAll] = await Promise.all([src.listObjects(input.sourceDatabase), dst.listObjects(input.targetDatabase)])
  const srcObjects = srcAll.filter(o => o.kind === 'table' || o.kind === 'collection' || o.kind === 'view')
  const dstObjects = dstAll.filter(o => o.kind === 'table' || o.kind === 'collection' || o.kind === 'view')
  const dstNames = new Set(dstObjects.map(o => o.name))
  const srcNames = new Set(srcObjects.map(o => o.name))

  const wanted = input.tables?.length ? new Set(input.tables) : null
  const tables: TableDiff[] = []

  // M3：逐表 tableMeta 限并发 6（百表不再上千次串行往返），保序
  const compared = await mapLimit(srcObjects, 6, async (obj): Promise<TableDiff | null> => {
    if (wanted && !wanted.has(obj.name)) return null
    if (!dstNames.has(obj.name)) {
      return {
        name: obj.name, status: 'missing', kind: obj.kind as any, columns: [], indexes: [], foreignKeys: [],
        primaryKeyChanged: false, sourcePrimaryKeys: [], targetPrimaryKeys: [], targetColumnNames: []
      }
    }
    if (presenceOnly) {
      return {
        name: obj.name, status: 'same', kind: obj.kind as any, columns: [], indexes: [], foreignKeys: [],
        primaryKeyChanged: false, sourcePrimaryKeys: [], targetPrimaryKeys: [], targetColumnNames: []
      }
    }
    const [sm, tm] = await Promise.all([
      src.tableMeta(input.sourceDatabase, obj.name),
      dst.tableMeta(input.targetDatabase, obj.name)
    ])
    return diffOne(obj.name, sm, tm)
  })
  for (const d of compared) if (d) tables.push(d)

  for (const obj of dstObjects) {
    if (wanted && !wanted.has(obj.name)) continue
    if (srcNames.has(obj.name)) continue
    tables.push({
      name: obj.name, status: 'extra', kind: obj.kind as any, columns: [], indexes: [], foreignKeys: [],
      primaryKeyChanged: false, sourcePrimaryKeys: [], targetPrimaryKeys: [], targetColumnNames: []
    })
  }

  tables.sort((a, b) => a.name.localeCompare(b.name))
  return {
    source: { connId: input.sourceConnId, database: input.sourceDatabase, type: srcType },
    target: { connId: input.targetConnId, database: input.targetDatabase, type: dstType },
    presenceOnly,
    tables,
    summary: {
      missing: tables.filter(t => t.status === 'missing').length,
      extra: tables.filter(t => t.status === 'extra').length,
      different: tables.filter(t => t.status === 'different').length,
      same: tables.filter(t => t.status === 'same').length
    }
  }
}

function diffOne(name: string, sm: TableMeta, tm: TableMeta): TableDiff {
  const srcCols = new Map(sm.columns.map(c => [c.name, c]))
  const dstCols = new Map(tm.columns.map(c => [c.name, c]))
  const columns: ColumnDiff[] = []

  for (const c of sm.columns) {
    const d = dstCols.get(c.name)
    if (!d) { columns.push({ name: c.name, change: 'added', source: c, details: [`${c.type}${c.nullable ? '' : ' NOT NULL'}`] }); continue }
    const details: string[] = []
    if (normType(c.type) !== normType(d.type)) details.push(`类型 ${d.type} → ${c.type}`)
    if (c.nullable !== d.nullable) details.push(`可空 ${d.nullable ? 'Y' : 'N'} → ${c.nullable ? 'Y' : 'N'}`)
    if (normDefault(c.defaultValue) !== normDefault(d.defaultValue)) details.push(`默认值 ${d.defaultValue ?? '—'} → ${c.defaultValue ?? '—'}`)
    if ((c.comment || '') !== (d.comment || '')) details.push(`注释 ${d.comment || '—'} → ${c.comment || '—'}`)
    if (c.autoIncrement !== d.autoIncrement) details.push(`自增 ${d.autoIncrement ? 'Y' : 'N'} → ${c.autoIncrement ? 'Y' : 'N'}`)
    if (details.length) columns.push({ name: c.name, change: 'modified', source: c, target: d, details })
  }
  for (const c of tm.columns) {
    if (!srcCols.has(c.name)) columns.push({ name: c.name, change: 'removed', target: c, details: [`目标端多出：${c.type}`] })
  }

  const srcIdx = new Map((sm.indexes || []).filter(i => !i.primary).map(i => [i.name, i]))
  const dstIdx = new Map((tm.indexes || []).filter(i => !i.primary).map(i => [i.name, i]))
  const indexes: IndexDiff[] = []
  for (const ix of srcIdx.values()) {
    const d = dstIdx.get(ix.name)
    if (!d) { indexes.push({ name: ix.name, change: 'added', source: ix, details: [`(${ix.columns.join(', ')})${ix.unique ? ' UNIQUE' : ''}`] }); continue }
    const details: string[] = []
    if (ix.columns.join(',') !== d.columns.join(',')) details.push(`列 ${d.columns.join(',')} → ${ix.columns.join(',')}`)
    if (ix.unique !== d.unique) details.push(`唯一 ${d.unique ? 'Y' : 'N'} → ${ix.unique ? 'Y' : 'N'}`)
    if (details.length) indexes.push({ name: ix.name, change: 'modified', source: ix, target: d, details })
  }
  for (const ix of dstIdx.values()) {
    if (!srcIdx.has(ix.name)) indexes.push({ name: ix.name, change: 'removed', target: ix, details: [`目标端多出：(${ix.columns.join(', ')})`] })
  }

  const fks = diffForeignKeys(sm, tm)

  const pkChanged = sm.primaryKeys.join(',') !== tm.primaryKeys.join(',')
  const status: TableDiff['status'] = (columns.length || indexes.length || fks.length || pkChanged) ? 'different' : 'same'
  return {
    name,
    status,
    kind: sm.kind === 'key' ? 'table' : sm.kind,
    columns,
    indexes,
    foreignKeys: fks,
    primaryKeyChanged: pkChanged,
    sourcePrimaryKeys: sm.primaryKeys || [],
    targetPrimaryKeys: tm.primaryKeys || [],
    targetColumnNames: tm.columns.map(c => c.name)
  }
}

/** 外键差异（按名称比对：列组合 / 引用目标 / 级联规则） */
function diffForeignKeys(sm: TableMeta, tm: TableMeta): FkDiff[] {
  const srcFk = new Map((sm.foreignKeys || []).map(f => [f.name, f]))
  const dstFk = new Map((tm.foreignKeys || []).map(f => [f.name, f]))
  const out: FkDiff[] = []
  const sig = (f: ForeignKeyMeta) => `${f.columns.join(',')}→${f.refTable}(${f.refColumns.join(',')})${f.onDelete || ''}${f.onUpdate || ''}`
  for (const f of srcFk.values()) {
    const d = dstFk.get(f.name)
    if (!d) {
      out.push({ name: f.name, change: 'added', source: f, details: [`${f.columns.join(', ')} → ${f.refTable}(${f.refColumns.join(', ')})`] })
      continue
    }
    if (sig(f) !== sig(d)) {
      out.push({ name: f.name, change: 'modified', source: f, target: d, details: [`${sig(d)} → ${sig(f)}`] })
    }
  }
  for (const f of dstFk.values()) {
    if (!srcFk.has(f.name)) {
      out.push({ name: f.name, change: 'removed', target: f, details: [`目标端多出：${sig(f)}`] })
    }
  }
  return out
}

/** 单表同步结果（由作业引擎执行后回填） */
export interface BuiltStatement { table: string; statements: string[] }

/** 生成索引同步语句（不含主键，主键由适配器 alterTable 处理） */
export function indexStatements(diff: TableDiff, targetDb: string, type: DbType, opts: StructureSyncOptions): string[] {
  if (!opts.syncIndexes || type === 'mongodb') return []
  const q = SQL_QUOTES[type]
  const targetColumns = new Set(diff.targetColumnNames)
  // MSSQL 的表名可能是 schema.table 两段式
  const parts = diff.name.split('.')
  const schema = type === 'mssql' ? (parts.length > 1 ? parts[0] : 'dbo') : ''
  const bare = type === 'mssql' ? (parts.length > 1 ? parts.slice(1).join('.') : diff.name) : diff.name
  const full = type === 'mssql' ? `${q(targetDb)}.${q(schema)}.${q(bare)}` : `${q(targetDb)}.${q(diff.name)}`
  const out: string[] = []
  for (const ix of diff.indexes) {
    if (ix.change === 'added' && ix.source) {
      if (!ix.source.columns.every(c => targetColumns.has(c))) continue
      out.push(`CREATE ${ix.source.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name)} ON ${full} (${ix.source.columns.map(q).join(', ')})`)
    } else if (ix.change === 'removed' && ix.target && opts.dropExtraIndexes) {
      out.push(`DROP INDEX ${q(ix.name)} ON ${full}`)
    } else if (ix.change === 'modified' && ix.source && ix.target) {
      out.push(`DROP INDEX ${q(ix.name)} ON ${full}`)
      if (ix.source.columns.every(c => targetColumns.has(c))) {
        out.push(`CREATE ${ix.source.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name)} ON ${full} (${ix.source.columns.map(q).join(', ')})`)
      }
    }
  }
  return out
}

/** 生成外键同步语句（新增/变更/删除） */
export function foreignKeyStatements(diff: TableDiff, targetDb: string, type: DbType, opts: StructureSyncOptions): string[] {
  if (!opts.syncForeignKeys || type === 'mongodb' || type === 'sqlite') return []
  const q = SQL_QUOTES[type]
  const parts = diff.name.split('.')
  const schema = type === 'mssql' ? (parts.length > 1 ? parts[0] : 'dbo') : ''
  const bare = type === 'mssql' ? (parts.length > 1 ? parts.slice(1).join('.') : diff.name) : diff.name
  const full = type === 'mssql' ? `${q(targetDb)}.${q(schema)}.${q(bare)}` : `${q(targetDb)}.${q(bare)}`
  const refTable = (name: string) => {
    const p = name.split('.')
    if (type === 'mssql') return `${q(targetDb)}.${q(p.length > 1 ? p[0] : 'dbo')}.${q(p.length > 1 ? p.slice(1).join('.') : name)}`
    return `${q(targetDb)}.${q(name)}`
  }
  const cols = new Set(diff.targetColumnNames)
  const out: string[] = []
  for (const fk of diff.foreignKeys) {
    if (fk.change === 'added' && fk.source) {
      // 本表列必须已在目标端存在（列同步之后执行）
      if (!fk.source.columns.every(c => cols.has(c))) continue
      out.push(`ALTER TABLE ${full} ADD CONSTRAINT ${q(fk.source.name)} FOREIGN KEY (${fk.source.columns.map(q).join(', ')}) `
        + `REFERENCES ${refTable(fk.source.refTable)} (${fk.source.refColumns.map(q).join(', ')})`
        + (normalizeFkAction(fk.source.onDelete, type) && normalizeFkAction(fk.source.onDelete, type) !== 'NO ACTION' ? ` ON DELETE ${normalizeFkAction(fk.source.onDelete, type)}` : ''))
    } else if (fk.change === 'removed' && opts.dropExtraForeignKeys) {
      out.push(dropFkSql(type, full, fk.name))
    } else if (fk.change === 'modified' && fk.source) {
      out.push(dropFkSql(type, full, fk.name))
      if (fk.source.columns.every(c => cols.has(c))) {
        out.push(`ALTER TABLE ${full} ADD CONSTRAINT ${q(fk.source.name)} FOREIGN KEY (${fk.source.columns.map(q).join(', ')}) `
          + `REFERENCES ${refTable(fk.source.refTable)} (${fk.source.refColumns.map(q).join(', ')})`
          + (normalizeFkAction(fk.source.onDelete, type) && normalizeFkAction(fk.source.onDelete, type) !== 'NO ACTION' ? ` ON DELETE ${normalizeFkAction(fk.source.onDelete, type)}` : ''))
      }
    }
  }
  return out
}

function dropFkSql(type: DbType, full: string, name: string): string {
  const q = SQL_QUOTES[type]
  if (type === 'mssql') return `ALTER TABLE ${full} DROP CONSTRAINT ${q(name)}`
  return `ALTER TABLE ${full} DROP FOREIGN KEY ${q(name)}`
}

/** 把列级差异整理成适配器可执行的 TableDesignPlan */
export function tablePlan(diff: TableDiff, opts: StructureSyncOptions) {
  const add = diff.columns.filter(c => c.change === 'added' && c.source).map(c => toColumnDef(c.source!))
  const modify = diff.columns.filter(c => c.change === 'modified' && c.source).map(c => ({ ...toColumnDef(c.source!), oldName: c.source!.name }))
  const drop = opts.dropColumns ? diff.columns.filter(c => c.change === 'removed').map(c => c.name) : []
  return {
    add,
    modify,
    drop,
    primaryKey: (opts.syncPrimaryKey && diff.primaryKeyChanged) ? diff.sourcePrimaryKeys : undefined
  }
}

function toColumnDef(c: ColumnMeta) {
  return {
    name: c.name,
    type: c.type,
    nullable: c.nullable,
    defaultValue: c.defaultValue,
    primaryKey: c.primaryKey,
    autoIncrement: c.autoIncrement,
    comment: c.comment
  }
}

export { SQL_QUOTES }
