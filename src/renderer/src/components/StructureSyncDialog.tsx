import React, { useEffect, useState } from 'react'
import { Icon, dbGlyph, dbLabel } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { JobProgress, StructureDiffResult, StructureSyncItem, StructureSyncOptions, TableDiff } from '@shared/types'
import { syncSelectionError } from '../refreshConsistency'

const STATUS_META: Record<TableDiff['status'], { zh: string; en: string; cls: string }> = {
  missing: { zh: '目标缺失', en: 'Missing', cls: 'miss' },
  extra: { zh: '目标多出', en: 'Extra', cls: 'extra' },
  different: { zh: '有差异', en: 'Different', cls: 'diff' },
  same: { zh: '一致', en: 'Same', cls: 'same' }
}

/** 结构同步：比对源/目标库的表结构 → 勾选差异 → 生成并执行同步语句 */
export function StructureSyncDialog({ initialConn, initialDb, onClose }: {
  initialConn?: string; initialDb?: string; onClose: () => void
}) {
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const { t, m, lang, friendly } = useI18n()
  useEscClose(onClose)
  const [step, setStep] = useState(0)

  const [sourceConn, setSourceConn] = useState(initialConn || '')
  const [sourceDb, setSourceDb] = useState(initialDb || '')
  const [targetConn, setTargetConn] = useState('')
  const [targetDb, setTargetDb] = useState('')
  const [dbs, setDbs] = useState<string[]>([])
  const [targetDbs, setTargetDbs] = useState<string[]>([])

  const [opts, setOpts] = useState<StructureSyncOptions>({ syncIndexes: true, syncForeignKeys: true, dropExtraTables: false, dropColumns: false, dropExtraIndexes: false, dropExtraForeignKeys: false, syncPrimaryKey: false })
  const [diff, setDiff] = useState<StructureDiffResult | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [progress, setProgress] = useState<JobProgress | null>(null)
  const [items, setItems] = useState<StructureSyncItem[] | null>(null)
  // U-11：校验/失败反馈放弹窗内可见处。此前只走状态栏 toast，
  // 被弹窗遮挡看似点「开始比对」无反应（状态栏规范保留，不恢复浮层）。
  const [formError, setFormError] = useState('')

  useEffect(() => window.api.onJobProgress(p => { if (jobId && p.jobId === jobId) setProgress(p) }), [jobId])
  useEffect(() => { if (!sourceConn) return; void window.api.meta.databases(sourceConn).then(setDbs).catch(e => setFormError(m(e.message))) }, [sourceConn])
  useEffect(() => { if (!targetConn) return; void window.api.meta.databases(targetConn).then(setTargetDbs).catch(e => setFormError(m(e.message))) }, [targetConn])

  const srcType = connections.find(c => c.id === sourceConn)?.type
  const dstType = connections.find(c => c.id === targetConn)?.type
  const presenceOnly = srcType === 'mongodb' || dstType === 'mongodb'

  const doCompare = async () => {
    const invalid = syncSelectionError({ sourceConn, sourceDb, targetConn, targetDb })
    if (invalid) { setFormError(t(invalid === 'same' ? '源与目标不能是同一个库' : '请选择源和目标连接、数据库')); return }
    setFormError('')
    setBusy(true)
    try {
      const r = await window.api.structure.compare({ sourceConnId: sourceConn, sourceDatabase: sourceDb, targetConnId: targetConn, targetDatabase: targetDb })
      setDiff(r)
      // 默认勾选：缺失表 + 有差异表；多余表默认不勾（破坏性）
      setSelected(new Set(r.tables.filter(x => x.status === 'missing' || x.status === 'different').map(x => x.name)))
      setStep(1)
      toast(t('比对完成：{n} 处差异', { n: r.summary.missing + r.summary.extra + r.summary.different }), 'info')
    } catch (e: any) { setFormError(t('比对失败：{msg}', { msg: m(e?.message) })) }
    finally { setBusy(false) }
  }

  const start = async () => {
    if (!selected.size) { setFormError(t('请至少选择一张表')); return }
    setFormError('')
    setBusy(true)
    try {
      const id = await window.api.job.start({
        kind: 'structsync', name: `结构同步 ${sourceDb} → ${targetDb}`,
        sourceConnId: sourceConn, sourceDatabase: sourceDb,
        targetConnId: targetConn, targetDatabase: targetDb,
        options: { tables: [...selected], syncOptions: opts }
      })
      setJobId(id)
      setStep(2)
      const p = await window.api.job.progress(id).catch(() => null)
      if (p) setProgress(p)
      toast(t('任务已启动'), 'info')
    } catch (e: any) { setFormError(m(e?.message)) }
    finally { setBusy(false) }
  }

  const done = !!progress?.done
  const failed = !!progress?.error
  const pct = progress && progress.total ? Math.round(progress.current / progress.total * 100) : 0

  useEffect(() => {
    if (!done || !jobId) return
    void window.api.job.structureResult().then(r => setItems(r?.items || []))
  }, [done, jobId])

  const toggle = (name: string, on: boolean) => setSelected(s => { const n = new Set(s); on ? n.add(name) : n.delete(name); return n })
  const toggleExpand = (name: string) => setExpanded(s => { const n = new Set(s); n.has(name) ? n.delete(name) : n.add(name); return n })

  const pill = (status: TableDiff['status']) => {
    const meta = STATUS_META[status]
    return <span className={`sync-pill ${meta.cls}`}>{lang === 'en' ? meta.en : meta.zh}</span>
  }

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !jobId) onClose() }}>
      <div className="modal wide">
        <div className="modal-head">
          <Icon name="swap" size={17} color="var(--accent-ink)" />
          {t('结构同步')}
          <span style={{ fontSize: 12, color: 'var(--fg-3)', marginLeft: 8 }}>{t('比较并同步数据库结构（表 / 列 / 索引 / 主键）')}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="wizard-steps">
            {[t('选择连接'), t('比对结果'), t('执行')].map((s, i) => <React.Fragment key={s}>
              <div className={`wstep ${i === step ? 'active' : ''} ${i < step ? 'done' : ''}`}><span className="num">{i < step ? '✓' : i + 1}</span>{s}</div>
              {i < 2 && <div className="wstep"><div className="bar" /></div>}
            </React.Fragment>)}
          </div>

          {(formError || (step === 0 && syncSelectionError({ sourceConn, sourceDb, targetConn, targetDb }) === 'same')) &&
            <div className="msg err" role="alert">{formError || t('源与目标不能是同一个库')}</div>}

          {step === 0 && <>
            <div className="sync-two">
              <div>
                <div className="form-section-title">{t('源（结构基准）')}</div>
                <div className="field"><label>{t('连接')}</label>
                  <select className="select" style={{ width: '100%' }} value={sourceConn} onChange={e => { setSourceConn(e.target.value); setSourceDb(''); setFormError('') }}>
                    <option value="">{t('选择连接…')}</option>
                    {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name} ({dbLabel[c.type]})</option>)}
                  </select>
                </div>
                <div className="field"><label>{t('数据库')}</label>
                  <select className="select" style={{ width: '100%' }} value={sourceDb} onChange={e => { setSourceDb(e.target.value); setFormError('') }}>
                    <option value="">{t('选择数据库…')}</option>
                    {dbs.map(db => <option key={db} value={db}>{db}</option>)}
                  </select>
                </div>
              </div>
              <div>
                <div className="form-section-title">{t('目标（被同步方）')}</div>
                <div className="field"><label>{t('连接')}</label>
                  <select className="select" style={{ width: '100%' }} value={targetConn} onChange={e => { setTargetConn(e.target.value); setTargetDb(''); setFormError('') }}>
                    <option value="">{t('选择连接…')}</option>
                    {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name} ({dbLabel[c.type]})</option>)}
                  </select>
                </div>
                <div className="field"><label>{t('数据库')}</label>
                  <select className="select" style={{ width: '100%' }} value={targetDb} onChange={e => { setTargetDb(e.target.value); setFormError('') }}>
                    <option value="">{t('选择数据库…')}</option>
                    {targetDbs.map(db => <option key={db} value={db}>{db}</option>)}
                  </select>
                </div>
              </div>
            </div>

            <div className="form-section-title">{t('同步选项')}</div>
            <div className="sync-opts">
              <label className="checkbox"><input type="checkbox" checked={!!opts.syncIndexes} onChange={e => setOpts(o => ({ ...o, syncIndexes: e.target.checked }))} /> {t('同步索引（新增 / 变更）')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.syncForeignKeys} onChange={e => setOpts(o => ({ ...o, syncForeignKeys: e.target.checked }))} /> {t('同步外键（新增 / 变更）')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.syncPrimaryKey} onChange={e => setOpts(o => ({ ...o, syncPrimaryKey: e.target.checked }))} /> {t('同步主键变更')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.dropExtraForeignKeys} onChange={e => setOpts(o => ({ ...o, dropExtraForeignKeys: e.target.checked }))} /> {t('删除目标多余外键（危险）')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.dropColumns} onChange={e => setOpts(o => ({ ...o, dropColumns: e.target.checked }))} /> {t('删除目标多余列（危险）')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.dropExtraIndexes} onChange={e => setOpts(o => ({ ...o, dropExtraIndexes: e.target.checked }))} /> {t('删除目标多余索引（危险）')}</label>
              <label className="checkbox"><input type="checkbox" checked={!!opts.dropExtraTables} onChange={e => setOpts(o => ({ ...o, dropExtraTables: e.target.checked }))} /> {t('删除目标多余表（危险）')}</label>
            </div>
            <div className="msg warn">{t('同步只作用于目标库；危险项默认关闭。建议先在测试库验证。')}</div>
          </>}

          {step === 1 && diff && <>
            <div className="sync-summary">
              <span>{t('共 {n} 个对象', { n: diff.tables.length })}</span>
              <span className="sync-pill miss">{t('目标缺失 {n}', { n: diff.summary.missing })}</span>
              <span className="sync-pill diff">{t('有差异 {n}', { n: diff.summary.different })}</span>
              <span className="sync-pill extra">{t('目标多出 {n}', { n: diff.summary.extra })}</span>
              <span className="sync-pill same">{t('一致 {n}', { n: diff.summary.same })}</span>
              <div style={{ flex: 1 }} />
              <button className="btn ghost" onClick={() => setSelected(new Set(diff.tables.filter(x => x.status !== 'same').map(x => x.name)))}>{t('全选差异')}</button>
              <button className="btn ghost" onClick={() => setSelected(new Set())}>{t('全不选')}</button>
            </div>
            {presenceOnly && <div className="msg warn">{t('任一端为 MongoDB：仅比对对象是否存在，不比对字段与索引。')}</div>}
            <div className="sync-list">
              {diff.tables.map(tb => {
                const changes = tb.columns.length + tb.indexes.length + (tb.primaryKeyChanged ? 1 : 0)
                return <div className="sync-row" key={tb.name}>
                  <div className="sync-row-head">
                    <input type="checkbox" disabled={tb.status === 'same'} checked={selected.has(tb.name)} onChange={e => toggle(tb.name, e.target.checked)} />
                    <Icon name="table" size={13} />
                    <span className="name" title={tb.name}>{tb.name}</span>
                    {pill(tb.status)}
                    {tb.status === 'same'
                      ? <span className="meta">{t('结构一致')}</span>
                      : <span className="meta" onClick={() => toggleExpand(tb.name)} style={{ cursor: 'pointer' }}>{t('{n} 处变更', { n: changes })} {expanded.has(tb.name) ? '▴' : '▾'}</span>}
                  </div>
                  {expanded.has(tb.name) && <div className="sync-detail">
                    {tb.status === 'missing' && <div className="line">{t('目标缺少该表 → 将执行 CREATE TABLE')}</div>}
                    {tb.status === 'extra' && <div className="line">{opts.dropExtraTables ? t('目标多出该表 → 将执行 DROP TABLE') : t('目标多出该表（未开启删除，将跳过）')}</div>}
                    {tb.primaryKeyChanged && <div className="line">{t('主键：')}{opts.syncPrimaryKey ? `${tb.targetPrimaryKeys.join(', ') || '—'} → ${tb.sourcePrimaryKeys.join(', ') || '—'}` : t('已检测到主键差异（未开启同步）')}</div>}
                    {tb.columns.map(c => <div className="line" key={c.name}>
                      <span className={`chg ${c.change}`}>{c.change === 'added' ? '+' : c.change === 'removed' ? '−' : '~'}</span>
                      <span className="col">{c.name}</span>
                      <span className="desc">{c.details.map(d => m(d)).join(' · ')}</span>
                      {c.change === 'removed' && !opts.dropColumns && <span className="skip">{t('未开启删除，跳过')}</span>}
                    </div>)}
                    {tb.foreignKeys.map(fk => <div className="line" key={"fk-" + fk.name}>
                      <span className={"chg " + fk.change}>{fk.change === 'added' ? '+' : fk.change === 'removed' ? '−' : '~'}</span>
                      <span className="col">{fk.name}</span>
                      <span className="desc">{t('外键')} {fk.details.join(' · ')}</span>
                      {(fk.change === 'removed' || fk.change === 'modified') && !opts.dropExtraForeignKeys && <span className="skip">{t('未开启删除，跳过')}</span>}
                    </div>)}
                    {tb.indexes.map(ix => <div className="line" key={ix.name}>
                      <span className={`chg ${ix.change}`}>{ix.change === 'added' ? '+' : ix.change === 'removed' ? '−' : '~'}</span>
                      <span className="col">{ix.name}</span>
                      <span className="desc">{t('索引')} {ix.details.join(' · ')}</span>
                    </div>)}
                  </div>}
                </div>
              })}
              {diff.tables.length === 0 && <div style={{ padding: 20, textAlign: 'center', color: 'var(--fg-3)' }}>{t('没有可比对的对象')}</div>}
            </div>
          </>}

          {step === 2 && <>
            {!jobId
              ? <div className="msg warn">{t('即将开始执行结构同步，请确认配置无误。')}</div>
              : <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                  {done || failed
                  ? <Icon name={failed ? 'warning' : 'check'} size={16} color={failed ? 'var(--red)' : 'var(--green)'} />
                  : <span className="spinner" style={{ width: 16, height: 16 }} role="status" aria-label={t('执行中')} />}
                  <b>{failed ? t('执行完成（含失败项）') : done ? t('执行完成') : t('正在执行')}</b>
                  <div style={{ flex: 1 }} />
                  {progress && <span style={{ color: 'var(--fg-3)' }}>{m(progress.phase)}</span>}
                </div>
                <div className="progress-bar"><div className="fill" style={{ width: `${done ? 100 : pct}%`, background: failed ? 'var(--red)' : undefined }} /></div>
                <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--fg-2)' }}>{m(progress?.message) || t('正在准备…')}</div>
                {failed && <div className="msg err" style={{ marginTop: 10 }}>{friendly(progress?.error).summary}
              {friendly(progress?.error).known && friendly(progress?.error).detail !== friendly(progress?.error).summary &&
                <div className="msg-detail" title={friendly(progress?.error).detail}>{friendly(progress?.error).detail}</div>}
            </div>}

                {items && <div className="sync-list" style={{ marginTop: 12, maxHeight: 260 }}>
                  {items.map(it => <div className="sync-row" key={it.table}>
                    <div className="sync-row-head">
                      <Icon name={it.ok ? 'check' : 'warning'} size={13} color={it.ok ? 'var(--green)' : 'var(--red)'} />
                      <span className="name">{it.table}</span>
                      <span className="meta">{t('{n} 条语句', { n: it.statements.length })}</span>
                      {!it.ok && <span className="err" title={it.error}>{it.error?.slice(0, 80)}</span>}
                    </div>
                    {it.statements.length > 0 && <pre className="code-preview" style={{ margin: '6px 0 0' }}>{it.statements.join('\n')}</pre>}
                  </div>)}
                </div>}
              </>}
          </>}
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          {step === 1 && <button className="btn" onClick={() => setStep(0)}>{t('上一步')}</button>}
          {step === 1 && <button className="btn primary" onClick={() => void start()} disabled={busy || !selected.size}><Icon name="play" size={13} /> {t('执行同步（{n} 张表）', { n: selected.size })}</button>}
          {step === 0 && <button className="btn primary" onClick={() => void doCompare()} disabled={busy}>{busy ? <span className="spinner" /> : <Icon name="search" size={13} />} {t('开始比对')}</button>}
          {step === 2 && jobId && done && <button className="btn" onClick={() => { setStep(0); setJobId(null); setProgress(null); setItems(null); setDiff(null) }}>{t('重新比对')}</button>}
          <button className="btn" onClick={onClose}>{jobId && !done ? t('后台运行') : t('关闭')}</button>
        </div>
      </div>
    </div>
  )
}
