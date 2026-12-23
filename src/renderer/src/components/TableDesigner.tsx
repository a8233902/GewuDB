import { useEffect, useMemo, useState } from 'react'
import { Icon } from './Icon'
import { ContextMenu } from './ContextMenu'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { ColumnDef, TableMeta, TableDesignPlan, CheckConstraint, PartitionInfo } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { EmptyState } from './EmptyState'
import { AsyncButton } from './AsyncButton'

type Row = ColumnDef & { _new?: boolean; _orig?: ColumnDef; _uid?: number }
let rowUidSeq = 1

const TYPES: Record<string, string[]> = {
  mysql: ['BIGINT', 'INT', 'SMALLINT', 'TINYINT', 'DECIMAL(18,4)', 'FLOAT', 'DOUBLE', 'VARCHAR(255)', 'TEXT', 'LONGTEXT', 'DATETIME', 'TIMESTAMP', 'DATE', 'TIME', 'JSON', 'BLOB'],
  mariadb: ['BIGINT', 'INT', 'SMALLINT', 'TINYINT', 'DECIMAL(18,4)', 'DOUBLE', 'VARCHAR(255)', 'TEXT', 'LONGTEXT', 'DATETIME', 'TIMESTAMP', 'DATE', 'JSON', 'BLOB'],
  mssql: ['BIGINT', 'INT', 'SMALLINT', 'TINYINT', 'DECIMAL(18,4)', 'FLOAT', 'REAL', 'NVARCHAR(255)', 'NVARCHAR(MAX)', 'DATETIME2', 'DATE', 'TIME', 'BIT', 'VARBINARY(MAX)', 'UNIQUEIDENTIFIER'],
  postgres: ['BIGSERIAL', 'BIGINT', 'INTEGER', 'SMALLINT', 'NUMERIC(18,4)', 'DOUBLE PRECISION', 'REAL', 'VARCHAR(255)', 'TEXT', 'TIMESTAMP', 'TIMESTAMPTZ', 'DATE', 'TIME', 'BOOLEAN', 'JSONB', 'BYTEA'],
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATE', 'DATETIME'],
  mongodb: ['string', 'int', 'long', 'double', 'bool', 'date', 'objectId', 'array', 'object']
}

const isAutoType = (t: string) => /^(int|integer|bigint|smallint|tinyint)/i.test(t.trim())

/** 默认值候选（输入框右侧的下拉预设，按字段类型给出可选项） */
const defaultPresets = (type: string): Array<{ label: string; value: string }> => {
  const ty = (type || '').toLowerCase()
  const out: Array<{ label: string; value: string }> = [{ label: 'NULL', value: 'NULL' }]
  if (/int|decimal|numeric|float|double|real|money|serial/.test(ty)) out.push({ label: '0', value: '0' }, { label: '1', value: '1' })
  if (/char|text|json|enum|set|uuid/.test(ty)) out.push({ label: "'' （空字符串）", value: "''" })
  if (/date|time|timestamp/.test(ty)) {
    if (!/^date$/i.test(ty)) out.push({ label: 'CURRENT_TIMESTAMP', value: 'CURRENT_TIMESTAMP' })
    if (!/time|timestamp/i.test(ty) || /^date/i.test(ty)) out.push({ label: 'CURRENT_DATE', value: 'CURRENT_DATE' })
  }
  if (/bool|bit/.test(ty)) out.push({ label: '0', value: '0' }, { label: '1', value: '1' })
  if (/uuid|uniqueidentifier/i.test(ty)) out.push({ label: 'UUID()', value: 'UUID()' })
  return out
}

/** 默认值的配色：NULL 灰、函数琥珀、字符串绿、数字常规 */
const defaultTone = (v: string | null | undefined): string => {
  const text = (v ?? '').trim()
  if (!text) return 'tone-empty'
  if (/^null$/i.test(text)) return 'tone-null'
  if (/^(current_timestamp|current_date|current_time|now\(|uuid\(|uuid_generate|newid\(|sysdate)/i.test(text)) return 'tone-fn'
  if (/^'.*'$/.test(text)) return 'tone-str'
  if (/^-?\d+(\.\d+)?$/.test(text)) return 'tone-num'
  return ''
}

const partitionTable = (_connId: string, db: string, table: string): string => '`' + db + '`.`' + table + '`'

export function TableDesigner({ connId, database, table, onClose, onSaved }: {
  connId: string
  database: string
  /** 传入表示设计已有表；不传表示新建表 */
  table?: string
  onClose: () => void
  onSaved: () => void
}) {
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const { t, m } = useI18n()
  useEscClose(onClose)
  const conn = connections.find(c => c.id === connId)
  const isMongo = conn?.type === 'mongodb'
  const types = TYPES[conn?.type || 'mysql'] || TYPES.mysql

  const [name, setName] = useState(table || '')
  const [rows, setRows] = useState<Row[]>([])
  const [originals, setOriginals] = useState<ColumnDef[]>([])
  const [pk, setPk] = useState<string[]>([])
  const [loading, setLoading] = useState(!!table)
  const [busy, setBusy] = useState(false)
  const [executed, setExecuted] = useState<string[] | null>(null)
  const [tab, setTab] = useState<'columns' | 'indexes' | 'fks' | 'checks' | 'partition'>('columns')
  const [meta, setMeta] = useState<TableMeta | null>(null)
  const [newIndex, setNewIndex] = useState({ name: '', columns: '', unique: false })
  const [newFk, setNewFk] = useState({ name: '', columns: '', refTable: '', refColumns: '', onDelete: 'NO ACTION' })
  const [checks, setChecks] = useState<CheckConstraint[]>([])
  const [newCheck, setNewCheck] = useState({ name: '', expression: '' })
  const [parts, setParts] = useState<PartitionInfo[]>([])
  const [partForm, setPartForm] = useState({ method: 'RANGE', column: 'id', ranges: '1000,2000' })
  /** 默认值预设下拉（行索引 + 锚点右边缘/下边缘） */
  const [defMenu, setDefMenu] = useState<{ i: number; x: number; y: number } | null>(null)

  const loadMeta = (): Promise<void> => {
    if (!table) {
      // 新建表：首行标记 _new（没有 _orig），plan 计算时按「新增列」处理
      const defType = isMongo ? 'objectId' : conn?.type === 'sqlite' ? 'INTEGER' : conn?.type === 'postgres' ? 'BIGSERIAL' : 'BIGINT'
      const initial: Row = { name: 'id', type: defType, nullable: false, primaryKey: true, autoIncrement: !isMongo, comment: '', _new: true, _uid: rowUidSeq++ }
      setRows([initial]); setOriginals([]); setPk(['id'])
      return Promise.resolve()
    }
    setLoading(true)
    return window.api.meta.tableMeta(connId, database, table).then((meta: TableMeta) => {
      setMeta(meta)
      const list: Row[] = meta.columns.map(c => ({
        _uid: rowUidSeq++,
        name: c.name,
        type: c.type,
        nullable: c.nullable,
        defaultValue: c.defaultValue,
        primaryKey: c.primaryKey,
        autoIncrement: c.autoIncrement,
        comment: c.comment,
        _orig: { name: c.name, type: c.type, nullable: c.nullable, defaultValue: c.defaultValue, primaryKey: c.primaryKey, autoIncrement: c.autoIncrement, comment: c.comment }
      }))
      setRows(list)
      setOriginals(list.map(r => ({ ...r._orig! })))
      setPk(meta.primaryKeys || [])
    }).catch((e: any) => toast(t('读取表结构失败：{msg}', { msg: m(e?.message) }), 'err'))
      .finally(() => setLoading(false))
  }

  useEffect(() => { void loadMeta() }, [connId, database, table])

  const loadChecks = async () => {
    if (!table) return
    const r = await window.api.object.checks(connId, database, table)
    if (r.ok) setChecks(r.list || [])
  }
  const loadParts = async () => {
    if (!table) return
    const r = await window.api.object.partitions(connId, database, table)
    if (r.ok) setParts(r.list || [])
  }
  useEffect(() => { if (tab === 'checks') void loadChecks(); if (tab === 'partition') void loadParts() }, [tab, table])

  const doCheck = async (op: 'add' | 'drop', name = '') => {
    if (op === 'add' && (!newCheck.name.trim() || !newCheck.expression.trim())) { toast(t('请填写约束名与表达式'), 'err'); return }
    setBusy(true)
    try {
      const r = op === 'add'
        ? await window.api.object.addCheck(connId, database, table!, newCheck.name.trim(), newCheck.expression.trim())
        : await window.api.object.dropCheck(connId, database, table!, name)
      if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return }
      toast(m(r.message), 'ok')
      if (op === 'add') setNewCheck({ name: '', expression: '' })
      await loadChecks()
    } finally { setBusy(false) }
  }

  /** 分区 DDL 预览：ALTER TABLE ... PARTITION BY RANGE (col) (PARTITION p0 VALUES LESS THAN (1000), ...) */
  const partitionSql = useMemo(() => {
    if (!table) return ''
    const t2 = partitionTable(connId, database, table)
    const col = partForm.column.trim() || 'id'
    const nums = partForm.ranges.split(',').map(x => x.trim()).filter(Boolean)
    if (partForm.method === 'HASH') return `ALTER TABLE ${t2} PARTITION BY HASH(${col}) PARTITIONS ${Math.max(1, Number(nums[0]) || 4)}`
    if (partForm.method === 'LIST') return `ALTER TABLE ${t2} PARTITION BY LIST(${col}) (${nums.map((v, i) => `PARTITION p${i} VALUES IN (${v})`).join(', ')})`
    const list = nums.map((v, i) => `PARTITION p${i} VALUES LESS THAN (${v})`)
    return `ALTER TABLE ${t2} PARTITION BY RANGE(${col}) (${list.join(', ')}, PARTITION pmax VALUES LESS THAN MAXVALUE)`
  }, [table, connId, database, partForm])

  const applyPartition = async () => {
    if (!table) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定执行以下分区语句吗？可能重建表。') + '\n\n' + partitionSql) }))) return
    const r = await window.api.object.setPartition(connId, database, table, partitionSql)
    if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return }
    toast(m(r.message), 'ok')
    await loadParts()
  }

  const patch = (i: number, p: Partial<Row>) => setRows(list => list.map((r, idx) => idx === i ? { ...r, ...p } : r))
  /** 默认值预设的菜单项（在渲染外构造，避免 JSX 属性里嵌太深的对象字面量） */
  const presetItems = (i: number) => defaultPresets(rows[i]?.type || '').map(p => ({
    id: `preset-${p.value}`,
    label: t(p.label),
    onClick: () => { patch(i, { defaultValue: p.value }); setDefMenu(null) }
  }))
  const addRow = () => setRows(list => [...list, { name: `column_${list.length + 1}`, type: types.includes('VARCHAR(255)') ? 'VARCHAR(255)' : types[0], nullable: true, primaryKey: false, autoIncrement: false, comment: '', _new: true, _uid: rowUidSeq++ }])
  const removeRow = (i: number) => setRows(list => list.filter((_, idx) => idx !== i))
  const move = (i: number, dir: -1 | 1) => setRows(list => {    const j = i + dir
    if (j < 0 || j >= list.length) return list
    const next = [...list]
    const tmp = next[i]; next[i] = next[j]; next[j] = tmp
    return next
  })

  const togglePk = (i: number, on: boolean) => {
    patch(i, { primaryKey: on, nullable: on ? false : rows[i].nullable })
    setPk(list => on ? [...new Set([...list, rows[i].name])] : list.filter(x => x !== rows[i].name))
  }

  /** 生成的变更计划（编辑已有表时使用） */
  const plan: TableDesignPlan = useMemo(() => {
    const add: ColumnDef[] = []
    const drop: string[] = []
    const modify: ColumnDef[] = []
    const currentNames = rows.map(r => r.name)
    for (const r of rows) {
      const def: ColumnDef = { name: r.name, type: r.type, nullable: r.nullable, defaultValue: r.defaultValue, primaryKey: r.primaryKey, autoIncrement: r.autoIncrement, comment: r.comment }
      if (r._new) { add.push(def); continue }
      const o = r._orig
      // 兜底：历史状态/异常初始化可能没有 _orig，按新增列对待，避免整页崩溃
      if (!o) { add.push(def); continue }
      const changed = o.name !== r.name || o.type !== r.type || o.nullable !== r.nullable ||
        String(o.defaultValue ?? '') !== String(r.defaultValue ?? '') || o.autoIncrement !== r.autoIncrement || (o.comment || '') !== (r.comment || '')
      if (changed) modify.push({ ...def, oldName: o.name })
    }
    for (const o of originals) if (!currentNames.includes(o.name)) drop.push(o.name)
    const nextPk = rows.filter(r => r.primaryKey).map(r => r.name)
    const pkChanged = nextPk.join(',') !== pk.join(',')
    return { add, drop, modify, primaryKey: pkChanged ? nextPk : undefined }
  }, [rows, pk, originals])

  const previewText = useMemo(() => {
    if (!table) {
      const isSqlite = conn?.type === 'sqlite'
      const defs: string[] = []
      for (const r of rows) {
        // SQLite 自增主键必须写成 INTEGER PRIMARY KEY AUTOINCREMENT（不能有独立 PRIMARY KEY 子句）
        if (isSqlite && r.primaryKey && r.autoIncrement && /^int/i.test(r.type)) {
          defs.push(`  ${r.name} INTEGER PRIMARY KEY AUTOINCREMENT`)
          continue
        }
        defs.push(`  ${r.name} ${r.type}${r.nullable ? '' : ' NOT NULL'}${r.autoIncrement && !isSqlite ? ' AUTO_INCREMENT' : ''}${r.defaultValue ? ` DEFAULT ${r.defaultValue}` : ''}`)
      }
      const pks = rows.filter(r => r.primaryKey && !(isSqlite && r.autoIncrement && /^int/i.test(r.type))).map(r => r.name)
      if (pks.length) defs.push(`  PRIMARY KEY (${pks.join(', ')})`)
      return `CREATE TABLE ${isSqlite ? name || '<新表>' : `${database}.${name || '<新表>'}`} (\n${defs.join(',\n')}\n);`
    }
    const lines: string[] = []
    plan.drop.forEach(c => lines.push(`-- DROP COLUMN ${c}`))
    plan.add.forEach(c => lines.push(`-- ADD COLUMN ${c.name} ${c.type}`))
    plan.modify.forEach(c => lines.push(`-- MODIFY COLUMN ${c.oldName} → ${c.name} ${c.type}`))
    if (plan.primaryKey) lines.push(`-- PRIMARY KEY (${plan.primaryKey.join(', ')})`)
    return lines.length ? lines.join('\n') : t('-- 未检测到结构变化')
  }, [rows, plan, table, name, database, t, conn?.type])

  /** 创建 / 删除索引与外键（要求表已存在） */
  const doIndex = async (action: 'create' | 'drop', name?: string) => {
    if (!table) return
    const cols = newIndex.columns.split(',').map(s => s.trim()).filter(Boolean)
    if (action === 'create' && (!newIndex.name.trim() || !cols.length)) { toast(t('请填写索引名与列'), 'err'); return }
    const r = action === 'create'
      ? await window.api.object.createIndex(connId, database, table, { name: newIndex.name.trim(), columns: cols, unique: newIndex.unique, primary: false })
      : await window.api.object.dropIndex(connId, database, table, name!)
    toast(r.ok ? t('索引已更新') : t('操作失败：{msg}', { msg: m(r.message) }), r.ok ? 'ok' : 'err')
    if (r.ok) { setNewIndex({ name: '', columns: '', unique: false }); await loadMeta(); onSaved() }
  }

  const doFk = async (action: 'create' | 'drop', name?: string) => {
    if (!table) return
    const cols = newFk.columns.split(',').map(s => s.trim()).filter(Boolean)
    const refCols = newFk.refColumns.split(',').map(s => s.trim()).filter(Boolean)
    if (action === 'create' && (!newFk.name.trim() || !cols.length || !newFk.refTable.trim() || !refCols.length)) {
      toast(t('请填写外键名、列、引用表与引用列'), 'err'); return
    }
    const r = action === 'create'
      ? await window.api.object.addForeignKey(connId, database, table, {
        name: newFk.name.trim(), columns: cols, refTable: newFk.refTable.trim(), refColumns: refCols,
        onDelete: newFk.onDelete === 'NO ACTION' ? undefined : newFk.onDelete
      })
      : await window.api.object.dropForeignKey(connId, database, table, name!)
    toast(r.ok ? t('外键已更新') : t('操作失败：{msg}', { msg: m(r.message) }), r.ok ? 'ok' : 'err')
    if (r.ok) { setNewFk({ name: '', columns: '', refTable: '', refColumns: '', onDelete: 'NO ACTION' }); await loadMeta(); onSaved() }
  }

  const save = async () => {
    if (!name.trim()) { toast(t('请填写表名'), 'err'); return }
    if (!rows.length) { toast(t('至少需要一个字段'), 'err'); return }
    if (rows.some(r => !r.name.trim())) { toast(t('字段名不能为空'), 'err'); return }
    setBusy(true)
    try {
      if (!table) {
        const r = await window.api.object.createTable(connId, database, name.trim(), rows.map(r => ({ name: r.name, type: r.type, nullable: r.nullable, defaultValue: r.defaultValue, primaryKey: r.primaryKey, autoIncrement: r.autoIncrement, comment: r.comment })))
        if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return }
        toast(t('已创建数据表'), 'ok')
      } else {
        const r = await window.api.object.alterTable(connId, database, table, plan)
        if (!r.ok) { toast(t('操作失败：{msg}', { msg: m(r.message) }), 'err'); return }
        setExecuted(r.sql || [])
        toast(m(r.message), 'ok')
        // 重新读取结构，避免重复提交同一批变更
        await loadMeta()
      }
      onSaved()
      if (!table) onClose()
    } finally { setBusy(false) }
  }

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal wide designer">
        <div className="modal-head">
          <Icon name="columns" size={17} color="var(--accent-ink)" />
          {table ? t('设计表：{name}', { name: table }) : t('新建表')}
          <span style={{ color: 'var(--fg-3)', fontSize: 12, marginLeft: 8 }}>{database}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="row" style={{ marginBottom: 12 }}>
            <div className="field" style={{ flex: 1 }}>
              <label>{t('表名')}</label>
              <input className="input" value={name} disabled={!!table} onChange={e => setName(e.target.value)} />
            </div>
            <div className="field" style={{ flex: 2, display: 'flex', alignItems: 'flex-end', gap: 8 }}>
              <button className="btn" onClick={addRow} disabled={isMongo}><Icon name="plus" size={13} /> {t('添加字段')}</button>
              <span style={{ color: 'var(--fg-3)', fontSize: 12 }}>{t('勾选主键列会同步更新主键定义')}</span>
            </div>
          </div>

          {!isMongo && <div className="tabs-mini" style={{ marginBottom: 10 }}>
            <button className={tab === 'columns' ? 'active' : ''} onClick={() => setTab('columns')}>{t('字段')}</button>
            <button className={tab === 'indexes' ? 'active' : ''} onClick={() => setTab('indexes')} disabled={!table}>{t('索引')}</button>
            <button className={tab === 'fks' ? 'active' : ''} onClick={() => setTab('fks')} disabled={!table}>{t('外键')}</button>
            <button className={tab === 'checks' ? 'active' : ''} onClick={() => setTab('checks')} disabled={!table}>{t('检查约束')}</button>
            <button className={tab === 'partition' ? 'active' : ''} onClick={() => setTab('partition')} disabled={!table}>{t('分区')}</button>
            {!table && <span className="hint" style={{ marginLeft: 10 }}>{t('索引与外键在表创建后可用')}</span>}
          </div>}

          {isMongo ? <div className="msg warn">{t('MongoDB 为无模式集合，仅支持创建集合；字段结构请直接编辑文档。')}</div> : <>
            {tab === 'indexes' && table && <>
              <div className="form-section-title">{t('已有索引')}</div>
              <div className="sync-list" style={{ maxHeight: '26vh' }}>
                {(meta?.indexes || []).length === 0 && <EmptyState compact icon="index" title={t('暂无索引')} hint={t('在下方填写索引名与列，即可创建第一个索引')} />}
                {(meta?.indexes || []).map(ix => <div className="sync-row-head" key={ix.name}>
                  <Icon name="index" size={13} color={ix.primary ? 'var(--amber)' : 'var(--fg-3)'} />
                  <span className="name">{ix.name}</span>
                  <span className="sync-pill">{ix.columns.join(', ')}</span>
                  {ix.unique && <span className="sync-pill miss">{t('唯一')}</span>}
                  {ix.primary && <span className="sync-pill extra">{t('主键')}</span>}
                  <div style={{ flex: 1 }} />
                  {!ix.primary && <button className="btn ghost danger" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void doIndex('drop', ix.name)}><Icon name="trash" size={12} /> {t('删除')}</button>}
                </div>)}
              </div>
              <div className="form-section-title">{t('新建索引')}</div>
              {/* 索引行专用布局（.designer-index-row）：输入框可收缩/换行，
                  复选框与按钮按内容宽不被挤压——此前 flex:0 使其基准宽为 0，
                  「创建索引」按钮压住列输入框、「唯一索引」被右边缘裁剪 */}
              <div className="row designer-index-row">
                <div className="field"><label>{t('索引名')}</label><input className="input" value={newIndex.name} placeholder="idx_name" onChange={e => setNewIndex(v => ({ ...v, name: e.target.value }))} /></div>
                <div className="field"><label>{t('列（逗号分隔）')}</label><input className="input" value={newIndex.columns} placeholder="col_a, col_b" onChange={e => setNewIndex(v => ({ ...v, columns: e.target.value }))} /></div>
                <div className="field designer-index-check">
                  <label className="checkbox" style={{ marginTop: 24 }}><input type="checkbox" checked={newIndex.unique} onChange={e => setNewIndex(v => ({ ...v, unique: e.target.checked }))} /> {t('唯一索引')}</label>
                </div>
                <div className="field designer-index-action">
                  <AsyncButton className="btn primary" icon="plus" busyLabel={t('创建中…')} onClick={() => doIndex('create')}>{t('创建索引')}</AsyncButton>
                </div>
              </div>
            </>}

            {tab === 'fks' && table && <>
              <div className="form-section-title">{t('已有外键')}</div>
              <div className="sync-list" style={{ maxHeight: '26vh' }}>
                {(meta?.foreignKeys || []).length === 0 && <EmptyState compact icon="key" title={t('暂无外键')} hint={t('在下方填写引用表与列，即可创建第一个外键')} />}
                {(meta?.foreignKeys || []).map(fk => <div className="sync-row-head" key={fk.name}>
                  <Icon name="key" size={13} color="var(--amber)" />
                  <span className="name">{fk.name}</span>
                  <span className="sync-pill">{fk.columns.join(', ')} → {fk.refTable}({fk.refColumns.join(', ')})</span>
                  {fk.onDelete && fk.onDelete !== 'NO ACTION' && <span className="sync-pill">{`ON DELETE ${fk.onDelete}`}</span>}
                  <div style={{ flex: 1 }} />
                  <button className="btn ghost danger" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void doFk('drop', fk.name)}><Icon name="trash" size={12} /> {t('删除')}</button>
                </div>)}
              </div>
              <div className="form-section-title">{t('新建外键')}</div>
              <div className="row">
                <div className="field"><label>{t('外键名')}</label><input className="input" value={newFk.name} placeholder="fk_orders_user" onChange={e => setNewFk(v => ({ ...v, name: e.target.value }))} /></div>
                <div className="field"><label>{t('本表列')}</label><input className="input" value={newFk.columns} placeholder="user_id" onChange={e => setNewFk(v => ({ ...v, columns: e.target.value }))} /></div>
              </div>
              <div className="row">
                <div className="field"><label>{t('引用表')}</label><input className="input" value={newFk.refTable} placeholder="users" onChange={e => setNewFk(v => ({ ...v, refTable: e.target.value }))} /></div>
                <div className="field"><label>{t('引用列')}</label><input className="input" value={newFk.refColumns} placeholder="id" onChange={e => setNewFk(v => ({ ...v, refColumns: e.target.value }))} /></div>
                <div className="field"><label>{t('删除规则')}</label>
                  <select className="select" value={newFk.onDelete} onChange={e => setNewFk(v => ({ ...v, onDelete: e.target.value }))}>
                    <option value="NO ACTION">NO ACTION</option>
                    <option value="CASCADE">CASCADE</option>
                    <option value="SET NULL">SET NULL</option>
                    <option value="RESTRICT">RESTRICT</option>
                  </select>
                </div>
                <div className="field" style={{ flex: 0, display: 'flex', alignItems: 'flex-end' }}>
                  <AsyncButton className="btn primary" icon="plus" busyLabel={t('创建中…')} onClick={() => doFk('create')}>{t('创建外键')}</AsyncButton>
                </div>
              </div>
            </>}

            {tab === 'checks' && table && <>
              <div className="form-section-title">{t('已有检查约束')}</div>
              <div className="sync-list" style={{ maxHeight: '26vh' }}>
                {checks.length === 0 && <EmptyState compact icon="check" title={t('暂无检查约束')} hint={t('在下方填写约束名与表达式，即可创建第一个检查约束')} />}
                {checks.map(c => <div className="sync-row-head" key={c.name}>
                  <Icon name="check" size={13} color="var(--green)" />
                  <span className="name">{c.name}</span>
                  <span className="sync-pill" style={{ fontFamily: 'var(--mono)' }}>{c.expression}</span>
                  <div style={{ flex: 1 }} />
                  <button className="btn ghost danger" style={{ fontSize: 12, padding: '2px 8px' }} onClick={() => void doCheck('drop', c.name)}><Icon name="trash" size={12} /> {t('删除')}</button>
                </div>)}
              </div>
              <div className="form-section-title">{t('新建检查约束')}</div>
              <div className="row">
                <div className="field"><label>{t('约束名')}</label><input className="input" value={newCheck.name} placeholder="chk_amount_positive" onChange={e => setNewCheck(v => ({ ...v, name: e.target.value }))} /></div>
                <div className="field" style={{ flex: 2 }}><label>{t('表达式')}</label><input className="input" style={{ fontFamily: 'var(--mono)' }} value={newCheck.expression} placeholder="amount > 0" onChange={e => setNewCheck(v => ({ ...v, expression: e.target.value }))} /></div>
                <div className="field" style={{ flex: 0, display: 'flex', alignItems: 'flex-end' }}>
                  <AsyncButton className="btn primary" icon="plus" busy={busy} busyLabel={t('创建中…')} onClick={() => doCheck('add')}>{t('创建')}</AsyncButton>
                </div>
              </div>
              <div className="hint-line">{t('MySQL 8.0.16+ 与 SQL Server 支持检查约束；旧版本会报错。')}</div>
            </>}

            {tab === 'partition' && table && <>
              <div className="form-section-title">{t('现有分区')}</div>
              <div className="sync-list" style={{ maxHeight: '24vh' }}>
                {parts.length === 0 && <div style={{ padding: 14, color: 'var(--fg-3)', fontSize: 12.5, textAlign: 'center' }}>{t('该表未分区')}</div>}
                {parts.map(x => <div className="sync-row-head" key={x.name}>
                  <Icon name="columns" size={13} color="var(--accent-ink)" />
                  <span className="name">{x.name}</span>
                  <span className="sync-pill">{x.method}</span>
                  {x.expression && <span className="sync-pill" style={{ fontFamily: 'var(--mono)' }}>{x.expression}</span>}
                  {x.description && <span className="sync-pill">LESS THAN {x.description}</span>}
                  <span className="sync-pill">{t('{n} 行', { n: (x.tableRows || 0).toLocaleString() })}</span>
                </div>)}
              </div>
              <div className="form-section-title">{t('分区设计')}</div>
              <div className="row">
                <div className="field"><label>{t('分区方式')}</label>
                  <select className="select" value={partForm.method} onChange={e => setPartForm(v => ({ ...v, method: e.target.value }))}>
                    <option value="RANGE">RANGE ({t('按范围')})</option>
                    <option value="LIST">LIST ({t('按枚举')})</option>
                    <option value="HASH">HASH ({t('按哈希')})</option>
                  </select>
                </div>
                <div className="field"><label>{t('分区键')}</label><input className="input" value={partForm.column} onChange={e => setPartForm(v => ({ ...v, column: e.target.value }))} /></div>
                <div className="field" style={{ flex: 2 }}><label>{partForm.method === 'HASH' ? t('分区数量') : t('边界值（逗号分隔）')}</label>
                  <input className="input" value={partForm.ranges} onChange={e => setPartForm(v => ({ ...v, ranges: e.target.value }))} /></div>
              </div>
              <div className="field"><label>{t('SQL 预览')}</label>
                <pre className="sql-preview">{partitionSql}</pre>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn primary" disabled={busy} onClick={() => void applyPartition()}><Icon name="play" size={13} /> {t('执行分区变更')}</button>
                <span className="hint">{t('分区只能整表重建（ALTER TABLE ... PARTITION BY）；已有分区需先 REMOVE PARTITIONING。')}</span>
              </div>
            </>}

            {tab === 'columns' && (loading ? <div style={{ padding: 20, color: 'var(--fg-3)' }}>{t('加载中…')}</div> : <div className="designer-grid">
              <div className="dg-head">
                <span className="c-idx">#</span>
                <span className="c-name">{t('字段名')}</span>
                <span className="c-type">{t('类型')}</span>
                <span className="c-null">{t('可空')}</span>
                <span className="c-def">{t('默认值')}</span>
                <span className="c-pk">{t('主键')}</span>
                <span className="c-ai">{t('自增')}</span>
                <span className="c-cmt">{t('注释')}</span>
                <span className="c-act" />
              </div>
              {rows.map((r, i) => <div className="dg-row" key={r._uid ?? i}>
                <span className="c-idx">{i + 1}</span>
                <span className="c-name"><input className="input" value={r.name} onChange={e => patch(i, { name: e.target.value })} /></span>
                <span className="c-type">
                  <input className="input" list="gewudb-types" value={r.type} onChange={e => patch(i, { type: e.target.value })} />
                </span>
                <span className="c-null"><input type="checkbox" checked={r.nullable} onChange={e => patch(i, { nullable: e.target.checked })} /></span>
                <span className="c-def">
                  {/* 默认值：输入框 + 预设下拉 + 按值类型着色*/}
                  <div className={`def-cell ${defaultTone(r.defaultValue)}`}>
                    <input className="input" placeholder={t('NULL / 值 / 函数')} value={r.defaultValue ?? ''} onChange={e => patch(i, { defaultValue: e.target.value })} />
                    <button type="button" className="def-caret" title={t('默认值预设')} aria-label={t('默认值预设')}
                      onClick={e => {
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                        setDefMenu(defMenu?.i === i ? null : { i, x: rect.right, y: rect.bottom + 2 })
                      }}><Icon name="chevronDown" size={14} strokeWidth={2.4} /></button>
                  </div>
                </span>
                <span className="c-pk"><input type="checkbox" checked={r.primaryKey} onChange={e => togglePk(i, e.target.checked)} /></span>
                <span className="c-ai"><input type="checkbox" checked={r.autoIncrement} disabled={!isAutoType(r.type)} onChange={e => patch(i, { autoIncrement: e.target.checked })} /></span>
                <span className="c-cmt"><input className="input" value={r.comment ?? ''} onChange={e => patch(i, { comment: e.target.value })} /></span>
                <span className="c-act">
                  <button className="row-act" title={t('上移')} aria-label={t('上移')} onClick={() => move(i, -1)}><Icon name="chevron" size={14} style={{ transform: 'rotate(-90deg)' }} /></button>
                  <button className="row-act" title={t('下移')} aria-label={t('下移')} onClick={() => move(i, 1)}><Icon name="chevron" size={14} style={{ transform: 'rotate(90deg)' }} /></button>
                  <button className="row-act danger" title={t('删除字段')} aria-label={t('删除字段')} onClick={() => removeRow(i)}><Icon name="trash" size={15} /></button>
                </span>
              </div>)}
              <datalist id="gewudb-types">{types.map(x => <option key={x} value={x} />)}</datalist>
            </div>)}

            {tab === 'columns' && <>
              <div className="form-section-title">{t('SQL 预览')}</div>
              <pre className="code-preview">{previewText}</pre>
            </>}

            {executed && executed.length > 0 && <>
              <div className="form-section-title">{t('已执行的语句')}</div>
              <pre className="code-preview">{executed.join('\n')}</pre>
            </>}
          </>}
        </div>
        <div className="modal-foot">
          <span style={{ color: 'var(--fg-3)', fontSize: 12 }}>{t('改动会直接作用于数据库，请先确认 SQL 预览')}</span>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>{t('关闭')}</button>
          <AsyncButton className="btn primary" icon="save" busy={busy} disabled={isMongo}
            busyLabel={table ? t('保存中…') : t('创建中…')} onClick={() => save()}>
            {table ? t('保存结构变更') : t('创建表')}
          </AsyncButton>
        </div>
      </div>
      {/* 默认值预设（NULL / 0 / 1 / 空串 / CURRENT_TIMESTAMP …，按字段类型过滤） */}
      {defMenu && <ContextMenu x={defMenu.x} y={defMenu.y} alignRight={defMenu.x} onClose={() => setDefMenu(null)} items={presetItems(defMenu.i)} />}
    </div>
  )
}
