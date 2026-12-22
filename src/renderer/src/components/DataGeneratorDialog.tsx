import React, { useEffect, useMemo, useState } from 'react'
import { Icon, dbGlyph } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { DbObject, GeneratorConfig, GeneratorProfile, GeneratorType, JobProgress, TableMeta } from '@shared/types'
import { GENERATOR_LABELS, generatorFields, previewSampleCount } from '@shared/generator-meta'
import { confirmOk } from './ConfirmDialog'

/** 数据生成：按列配置生成器 → 预览 → 批量写入（「数据生成」核心子集） */
export function DataGeneratorDialog({ initialConn, initialDb, initialTable, onClose }: {
  initialConn?: string; initialDb?: string; initialTable?: string; onClose: () => void
}) {
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const { t, m, lang, friendly } = useI18n()
  useEscClose(onClose)
  const [step, setStep] = useState(0)

  const [connId, setConnId] = useState(initialConn || '')
  const [database, setDatabase] = useState(initialDb || '')
  const [table, setTable] = useState(initialTable || '')
  const [dbs, setDbs] = useState<string[]>([])
  const [objects, setObjects] = useState<DbObject[]>([])
  const [meta, setMeta] = useState<TableMeta | null>(null)
  const [configs, setConfigs] = useState<GeneratorConfig[]>([])
  const [rows, setRows] = useState(100)
  const [truncate, setTruncate] = useState(false)
  const [preview, setPreview] = useState<{ columns: string[]; rows: Array<Record<string, any>> } | null>(null)
  const [busy, setBusy] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [progress, setProgress] = useState<JobProgress | null>(null)
  const [profiles, setProfiles] = useState<GeneratorProfile[]>([])
  const [profileName, setProfileName] = useState('')

  useEffect(() => { void window.api.generator.profiles().then(setProfiles) }, [])

  useEffect(() => window.api.onJobProgress(p => { if (jobId && p.jobId === jobId) setProgress(p) }), [jobId])
  useEffect(() => { if (!connId) return; void window.api.meta.databases(connId).then(setDbs).catch(e => toast(m(e.message), 'err')) }, [connId])
  useEffect(() => {
    if (!connId || !database) { setObjects([]); return }
    void window.api.meta.objects(connId, database).then(setObjects).catch(e => toast(m(e.message), 'err'))
  }, [connId, database])

  const tables = objects.filter(o => o.kind === 'table' || o.kind === 'collection')
  const conn = connections.find(c => c.id === connId)
  const isMongo = conn?.type === 'mongodb'

  const loadMeta = async (tbl: string) => {
    if (!tbl) { setMeta(null); setConfigs([]); return }
    setBusy(true)
    try {
      const tm = await window.api.meta.tableMeta(connId, database, tbl)
      setMeta(tm)
      setConfigs(await window.api.generator.recommend(connId, database, tbl))
    } catch (e: any) { toast(t('读取表结构失败：{msg}', { msg: m(e?.message) }), 'err') }
    finally { setBusy(false) }
  }

  /**
   * 从表右键进入时表单自带 initialTable，但结构只在点击列表项时才读取，
   * 结果「下一步」提示「请先在上一步选择表」，必须先手动再点一次那个表。
   * 对象列表到位后自动补一次，右键进来就能直接往下走。
   */
  useEffect(() => {
    if (!table || meta) return
    if (!tables.some(x => x.name === table)) return
    void loadMeta(table)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objects, table])

  const patch = (i: number, p: Partial<GeneratorConfig>) => setConfigs(list => list.map((c, idx) => idx === i ? { ...c, ...p } : c))

  /** 保存 / 套用生成配置 */
  const saveProfile = async () => {
    if (!profileName.trim()) { toast(t('请填写配置名称'), 'err'); return }
    const p: GeneratorProfile = {
      id: `gp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: profileName.trim(), dbType: conn?.type || 'mysql', table, configs,
      createdAt: Date.now()
    }
    await window.api.generator.saveProfile(p)
    setProfiles(await window.api.generator.profiles())
    setProfileName('')
    toast(t('生成配置已保存'), 'ok')
  }

  const applyProfile = (id: string) => {
    const p = profiles.find(x => x.id === id)
    if (!p) return
    // 只套用当前表仍存在的列
    const names = new Set((meta?.columns || []).map(c => c.name))
    setConfigs(p.configs.filter(c => names.has(c.column)))
    toast(t('已套用配置：{name}', { name: p.name }), 'ok')
  }
  const changeType = (i: number, type: GeneratorType) => {
    setConfigs(list => list.map((c, idx) => {
      if (idx !== i) return c
      const keep: Partial<GeneratorConfig> = { column: c.column, type }
      if (type === 'enum' && !c.values?.length) keep.values = ['active', 'pending', 'closed']
      return { ...keep } as GeneratorConfig
    }))
  }

  const previewNow = async () => {
    setBusy(true)
    try {
      // 样例行数不超过实际生成行数（生成 10 行不再预览 12 行）；truncate 影响序列起点校准
      setPreview(await window.api.generator.preview(connId, database, table, configs, previewSampleCount(rows), truncate))
    } catch (e: any) { toast(t('预览失败：{msg}', { msg: m(e?.message) }), 'err') }
    finally { setBusy(false) }
  }

  const start = async () => {
    setBusy(true)
    try {
      const id = await window.api.job.start({
        kind: 'generate', name: `${t('生成数据')} ${table}`,
        sourceConnId: connId, sourceDatabase: database, sourceTable: table,
        options: { rows, truncate, configs }
      })
      setJobId(id); setStep(2)
      const p = await window.api.job.progress(id).catch(() => null)
      if (p) setProgress(p)
    } catch (e: any) { toast(m(e?.message), 'err') }
    finally { setBusy(false) }
  }

  const done = !!progress?.done
  const failed = !!progress?.error
  const pct = progress && progress.total ? Math.round(progress.current / progress.total * 100) : 0

  const paramCells = (c: GeneratorConfig, i: number) => {
    const fields = generatorFields(c.type)
    if (!fields.length) return <span className="gen-hint">{t('无需参数')}</span>
    return <div className="gen-params">
      {fields.includes('min') && <label>{t('最小')}<input className="input" type="number" value={c.min ?? 0} onChange={e => patch(i, { min: Number(e.target.value) })} /></label>}
      {fields.includes('max') && <label>{t('最大')}<input className="input" type="number" value={c.max ?? 100} onChange={e => patch(i, { max: Number(e.target.value) })} /></label>}
      {fields.includes('decimals') && <label>{t('小数位')}<input className="input" type="number" value={c.decimals ?? 2} onChange={e => patch(i, { decimals: Number(e.target.value) })} /></label>}
      {fields.includes('step') && <label>{t('步长')}<input className="input" type="number" value={c.step ?? 1} onChange={e => patch(i, { step: Number(e.target.value) })} /></label>}
      {fields.includes('length') && <label>{t('长度')}<input className="input" type="number" value={c.length ?? 12} onChange={e => patch(i, { length: Number(e.target.value) })} /></label>}
      {fields.includes('pattern') && <label className="wide">{t('模式（# 数字 ? 字母）')}<input className="input" value={c.pattern ?? ''} placeholder="###-????" onChange={e => patch(i, { pattern: e.target.value })} /></label>}
      {fields.includes('values') && <label className="wide">{t('候选值（每行一个）')}
        <textarea className="input" rows={2} value={(c.values || []).join('\n')} onChange={e => patch(i, { values: e.target.value.split('\n').map(s => s.trim()).filter(Boolean) })} /></label>}
      {fields.includes('dateRange') && <>
        <label>{t('起始')}<input className="input" type="date" value={(c.dateFrom || '2020-01-01').slice(0, 10)} onChange={e => patch(i, { dateFrom: e.target.value })} /></label>
        <label>{t('结束')}<input className="input" type="date" value={(c.dateTo || new Date().toISOString()).slice(0, 10)} onChange={e => patch(i, { dateTo: e.target.value })} /></label>
      </>}
      {fields.includes('expression') && <label className="wide">{t('表达式（可引用其它列）')}
        <input className="input" value={c.expression ?? ''} placeholder={t('qty * price 或 round(amount * 1.1, 2)')} onChange={e => patch(i, { expression: e.target.value })} /></label>}
      {fields.includes('refTable') && <>
        <label>{t('引用表')}
          <select className="select" value={c.refTable || ''} onChange={e => patch(i, { refTable: e.target.value, refColumn: '' })}>
            <option value="">{t('选择表…')}</option>
            {tables.map(tb => <option key={tb.name} value={tb.name}>{tb.name}</option>)}
          </select>
        </label>
        <label>{t('引用列')}
          <input className="input" value={c.refColumn || ''} placeholder="_id / id" onChange={e => patch(i, { refColumn: e.target.value })} />
        </label>
      </>}
      {fields.includes('prefixSuffix') && <>
        <label>{t('前缀')}<input className="input" value={c.prefix ?? ''} onChange={e => patch(i, { prefix: e.target.value })} /></label>
        <label>{t('后缀')}<input className="input" value={c.suffix ?? ''} onChange={e => patch(i, { suffix: e.target.value })} /></label>
      </>}
      <label className="gen-unique" title={t('重复值会自动重新生成')}>
        <input type="checkbox" checked={!!c.unique} onChange={e => patch(i, { unique: e.target.checked })} /> {t('唯一')}
      </label>
    </div>
  }

  const stepTitles = useMemo(() => [t('选择目标'), t('列与生成器'), t('生成')], [t])

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !jobId) onClose() }}>
      <div className="modal wide gen-modal">
        <div className="modal-head">
          <Icon name="sparkles" size={17} color="var(--accent-ink)" />
          {t('数据生成')}
          <span style={{ fontSize: 11, color: 'var(--fg-3)', marginLeft: 8 }}>{t('按列规则批量生成测试数据')}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="wizard-steps">
            {stepTitles.map((s, i) => <React.Fragment key={s}>
              <div className={`wstep ${i === step ? 'active' : ''} ${i < step ? 'done' : ''}`}><span className="num">{i < step ? '✓' : i + 1}</span>{s}</div>
              {i < 2 && <div className="wstep"><div className="bar" /></div>}
            </React.Fragment>)}
          </div>

          {step === 0 && <>
            <div className="row">
              <div className="field"><label>{t('连接')}</label>
                <select className="select" style={{ width: '100%' }} value={connId} onChange={e => { setConnId(e.target.value); setDatabase(''); setTable('') }}>
                  <option value="">{t('选择连接…')}</option>
                  {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name}</option>)}
                </select>
              </div>
              <div className="field"><label>{t('数据库')}</label>
                <select className="select" style={{ width: '100%' }} value={database} onChange={e => { setDatabase(e.target.value); setTable('') }}>
                  <option value="">{t('选择数据库…')}</option>
                  {dbs.map(db => <option key={db} value={db}>{db}</option>)}
                </select>
              </div>
            </div>
            <div className="field"><label>{t('目标表 / 集合')}</label>
              <div className="select-list" style={{ maxHeight: 180 }}>
                {tables.map(tb => <div key={tb.name} className={`item ${table === tb.name ? 'active' : ''}`} onClick={() => { setTable(tb.name); void loadMeta(tb.name) }}>
                  <Icon name={tb.kind === 'collection' ? 'collection' : 'table'} size={13} /> {tb.name}
                  <div className="spacer" />
                  {tb.meta?.rows != null && <span style={{ color: 'var(--fg-3)', fontSize: 11 }}>{Number(tb.meta.rows).toLocaleString()} {t('行')}</span>}
                </div>)}
                {tables.length === 0 && <div className="item" style={{ color: 'var(--fg-3)' }}>{t('请先选择数据库')}</div>}
              </div>
            </div>
            <div className="row">
              <div className="field"><label>{t('生成行数')}</label>
                <input className="input" type="number" min={1} value={rows} onChange={e => setRows(Math.max(1, Number(e.target.value)))} />
                <span className="hint">{t('常用：100 / 1,000 / 10,000')}</span>
              </div>
              <div className="field"><label>{t('写入方式')}</label>
                <label className="checkbox" style={{ marginTop: 8 }}><input type="checkbox" checked={truncate} onChange={e => setTruncate(e.target.checked)} /> {t('生成前清空目标表数据')}</label>
                {isMongo && <span className="hint">{t('MongoDB 集合按文档写入')}</span>}
              </div>
            </div>
          </>}

          {step === 1 && <>
            {!meta && <div className="msg warn">{t('请先在上一步选择表')}</div>}
            {meta && <>
              <div className="gen-head">
                <span>{t('字段')}</span><span>{t('数据库类型')}</span><span>{t('生成器')}</span><span>{t('参数')}</span>
              </div>
              <div className="gen-body">
                {configs.map((c, i) => {
                  const col = meta.columns.find(x => x.name === c.column)
                  return <div className="gen-row" key={c.column}>
                    <span className="gen-col" title={c.column}>
                      {col?.primaryKey ? <Icon name="key" size={12} color="var(--amber)" /> : null}
                      {c.column}
                    </span>
                    <span className="gen-type" title={col?.type}>{col?.type}</span>
                    <span className="gen-sel">
                      <select className="select" value={c.type} onChange={e => changeType(i, e.target.value as GeneratorType)}>
                        {GENERATOR_LABELS.map(g => <option key={g.type} value={g.type}>{lang === 'en' ? g.en : g.zh}</option>)}
                      </select>
                    </span>
                    <span className="gen-param-cell">{paramCells(c, i)}</span>
                  </div>
                })}
                {configs.length === 0 && <div style={{ padding: 20, textAlign: 'center', color: 'var(--fg-3)' }}>{t('该表没有可生成的字段')}</div>}
              </div>
              <div className="hint-line" style={{ marginTop: 10 }}>{t('生成规则已按字段名与类型自动推荐，可逐列调整。外键引用会从目标表随机取值；表达式可按列名引用同行其它列。')}</div>
              <div className="gen-profiles">
                <span className="hint">{t('生成配置')}</span>
                <input className="input" placeholder={t('配置名称，例如：订单测试数据')} value={profileName} onChange={e => setProfileName(e.target.value)} />
                <button className="btn" onClick={() => void saveProfile()}>{t('保存当前配置')}</button>
                <select className="select" value="" onChange={e => { if (e.target.value) applyProfile(e.target.value) }}>
                  <option value="">{t('套用已保存配置…')}</option>
                  {profiles.map(p => <option key={p.id} value={p.id}>{p.name}（{p.configs.length} 列）</option>)}
                </select>
                {profiles.length > 0 && <button className="btn ghost danger" onClick={async () => {
                  const p = profiles[profiles.length - 1]
                  if (!(await confirmOk({ tone: 'warning', message: (t('确定删除配置「{name}」吗？此操作不可撤销。', { name: p.name })) }))) return
                  await window.api.generator.deleteProfile(p.id)
                  setProfiles(await window.api.generator.profiles())
                }}>{t('删除最近配置')}</button>}
              </div>
            </>}
          </>}

          {step === 2 && <>
            {!jobId && <>
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <div className="field" style={{ flex: 0 }}>
                  <button className="btn" onClick={() => void previewNow()} disabled={busy}>{busy ? <span className="spinner" /> : <Icon name="search" size={13} />} {t('刷新预览')}</button>
                </div>
                <div className="field"><span className="hint">{t('预览为前 {s} 行样例（序列值与实际写入一致，其余随机值会重新生成）。共生成 {n} 行 → {table}', { s: preview?.rows.length ?? previewSampleCount(rows), n: rows, table })}</span></div>
              </div>
              {preview && <div className="gen-preview">
                <table className="dtable">
                  <thead><tr>{preview.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
                  <tbody>
                    {preview.rows.map((r, i) => <tr key={i}>{preview.columns.map(c => <td key={c} title={String(r[c] ?? '')}>{r[c] === null ? <i style={{ color: 'var(--fg-3)' }}>NULL</i> : String(r[c])}</td>)}</tr>)}
                  </tbody>
                </table>
              </div>}
            </>}
            {jobId && <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                {done || failed
                  ? <Icon name={failed ? 'warning' : 'check'} size={16} color={failed ? 'var(--red)' : 'var(--green)'} />
                  : <span className="spinner" style={{ width: 16, height: 16 }} role="status" aria-label={t('执行中')} />}
                <b>{failed ? t('生成失败') : done ? t('生成完成') : t('正在生成')}</b>
                <div style={{ flex: 1 }} />
                {progress && <span style={{ color: 'var(--fg-3)' }}>{m(progress.phase)}</span>}
              </div>
              <div className="progress-bar"><div className="fill" style={{ width: `${done ? 100 : pct}%`, background: failed ? 'var(--red)' : undefined }} /></div>
              <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--fg-2)' }}>{m(progress?.message) || t('正在准备…')}</div>
              {failed && <div className="msg err" style={{ marginTop: 10 }}>{friendly(progress?.error).summary}
              {friendly(progress?.error).known && friendly(progress?.error).detail !== friendly(progress?.error).summary &&
                <div className="msg-detail" title={friendly(progress?.error).detail}>{friendly(progress?.error).detail}</div>}
            </div>}
              {done && !failed && <div className="msg ok" style={{ marginTop: 10 }}>✓ {m(progress?.message)}</div>}
            </>}
          </>}
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          {step === 1 && <button className="btn" onClick={() => setStep(0)}>{t('上一步')}</button>}
          {step === 0 && <button className="btn primary" onClick={() => { if (!table) { toast(t('请选择目标表'), 'err'); return } setStep(1) }} disabled={busy || !table}>{t('下一步')}</button>}
          {step === 1 && <button className="btn primary" onClick={() => { setStep(2); void previewNow() }} disabled={!configs.length}>{t('下一步（预览）')}</button>}
          {step === 2 && !jobId && <button className="btn primary" onClick={() => void start()} disabled={busy}><Icon name="play" size={13} /> {t('开始生成 {n} 行', { n: rows })}</button>}
          {jobId && done && <button className="btn" onClick={() => { setJobId(null); setProgress(null) }}>{t('再生成一次')}</button>}
          <button className="btn" onClick={onClose}>{jobId && !done ? t('后台运行') : t('关闭')}</button>
        </div>
      </div>
    </div>
  )
}
