import React, { useEffect, useRef, useState } from 'react'
import { Icon, dbLabel, dbGlyph } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { JobConfig, JobProgress, DbObject, SyncPreview, FieldMapping, ImportInspection } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { exportExt, rememberExportFormat, type AnyExportFormat } from './ExportFormatMenu'
import { AsyncButton } from './AsyncButton'
import { EmptyState } from './EmptyState'

export type WizardKind = 'import' | 'export' | 'backup' | 'transfer' | 'sync' | 'structsync' | 'datagen' | 'restore'

export function JobWizard({ kind, initialConn, initialDb, initialTable, initialJobId, onClose }: {
  kind: WizardKind; initialConn?: string; initialDb?: string; initialTable?: string
  /** 从状态栏胶囊回访后台任务时传入：直接回到执行步看进度（UX-19） */
  initialJobId?: string; onClose: () => void
}) {
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const { t, m, friendly } = useI18n()
  const closeWizardRef = useRef(onClose)
  useEscClose(() => closeWizardRef.current())
  const titles: Record<WizardKind, string> = { import: t('导入数据'), export: t('导出数据'), backup: t('备份数据库'), transfer: t('数据传输'), sync: t('数据同步'), structsync: t('结构同步'), datagen: t('数据生成'), restore: t('还原备份') }
  const steps = kind === 'backup' ? [t('选择范围'), t('设置文件'), t('执行')] : [t('选择对象'), t('配置选项'), t('执行')]

  const [step, setStep] = useState(initialJobId ? 2 : 0)
  const [sourceConn, setSourceConn] = useState(initialConn || '')
  const [sourceDb, setSourceDb] = useState(initialDb || '')
  const [sourceTable, setSourceTable] = useState(initialTable || '')
  const [dbs, setDbs] = useState<string[]>([])
  const [objects, setObjects] = useState<DbObject[]>([])
  const [targetConn, setTargetConn] = useState('')
  const [targetDb, setTargetDb] = useState('')
  const [targetDbs, setTargetDbs] = useState<string[]>([])
  const [targetTable, setTargetTable] = useState('')
  const [filePath, setFilePath] = useState('')
  const [format, setFormat] = useState<AnyExportFormat>((useStore.getState().settings.exportFormat as AnyExportFormat) || 'xlsx')
  const [mode, setMode] = useState('append')
  const [preflight, setPreflight] = useState<{ ok: boolean; message: string; preview?: string[] } | null>(null)
  const [syncKeys, setSyncKeys] = useState('')
  const [syncWhere, setSyncWhere] = useState('')
  const [updateExisting, setUpdateExisting] = useState(false)
  const [deleteExtra, setDeleteExtra] = useState(true)
  const [syncCols, setSyncCols] = useState('')
  const [preview, setPreview] = useState<SyncPreview | null>(null)
  const [mapping, setMapping] = useState<FieldMapping[]>([])
  const [mapInfo, setMapInfo] = useState<ImportInspection | null>(null)
  const [exportCols, setExportCols] = useState<string[] | null>(null)
  const [tableCols, setTableCols] = useState<string[]>([])
  const [profiles, setProfiles] = useState<any[]>([])
  const [profileName, setProfileName] = useState('')
  const [jobId, setJobId] = useState<string | null>(initialJobId || null)
  const [progress, setProgress] = useState<JobProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [selectedProfile, setSelectedProfile] = useState('')
  const [jobHistory, setJobHistory] = useState<Array<{ id: string; kind: string; name: string; at: number; success: boolean; message: string }>>([])
  const loadHistory = () => { void window.api.job.list().then(setJobHistory).catch(() => {}) }
  useEffect(loadHistory, [])

  useEffect(() => { void window.api.transfer.profiles().then(setProfiles) }, [])

  useEffect(() => window.api.onJobProgress(p => { if (jobId && p.jobId === jobId) { setProgress(p); if (p.done) loadHistory() } }), [jobId])
  // 回访后台任务：先拉一次当前进度（推送可能已错过完成事件）
  useEffect(() => {
    if (!initialJobId) return
    void window.api.job.progress(initialJobId).then(p => { if (p) setProgress(p) }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialJobId])

  useEffect(() => {
    if (!sourceConn) return
    void window.api.meta.databases(sourceConn).then(setDbs).catch(e => toast(m(e.message), 'err'))
  }, [sourceConn])
  useEffect(() => {
    if (!sourceConn || !sourceDb) { setObjects([]); return }
    void window.api.meta.objects(sourceConn, sourceDb).then(setObjects).catch(e => toast(m(e.message), 'err'))
  }, [sourceConn, sourceDb])
  useEffect(() => {
    if (!targetConn) return
    void window.api.meta.databases(targetConn).then(setTargetDbs).catch(e => toast(m(e.message), 'err'))
  }, [targetConn])

  // 导入：读取文件表头与样例，生成默认字段映射
  const loadMapping = async (p: string) => {
    try {
      const info = await window.api.mapping.inspect(p)
      setMapInfo(info)
      setMapping(info.columns.map(c => ({ from: c, to: c, type: '', skip: false, sample: info.samples[0]?.[c] == null ? '' : String(info.samples[0][c]) })))
    } catch (e: any) { toast(t('读取文件失败：{msg}', { msg: m(e?.message) }), 'err') }
  }

  // 导出：读取表字段用于列选择
  useEffect(() => {
    if (kind !== 'export' || !sourceConn || !sourceDb || !sourceTable) { setTableCols([]); setExportCols(null); return }
    void window.api.meta.tableMeta(sourceConn, sourceDb, sourceTable)
      .then(meta => { setTableCols(meta.columns.map(c => c.name)); setExportCols(meta.columns.map(c => c.name)) })
      .catch(() => { setTableCols([]); setExportCols(null) })
  }, [kind, sourceConn, sourceDb, sourceTable])

  const tables = objects.filter(o => o.kind === 'table' || o.kind === 'collection' || o.kind === 'view')

  const buildConfig = (): JobConfig => {
    const syncOpts = {
      keys: syncKeys.split(',').map(s => s.trim()).filter(Boolean),
      columns: syncCols.split(',').map(s => s.trim()).filter(Boolean),
      where: syncWhere.trim() || undefined,
      updateExisting
    }
    return {
      kind: (kind === 'structsync' ? 'structsync' : kind === 'datagen' ? 'generate' : kind) as JobConfig['kind'],
      name: `${titles[kind]} ${sourceTable || sourceDb}`, sourceConnId: sourceConn, sourceDatabase: sourceDb,
      sourceTable: kind === 'backup' && !sourceTable ? undefined : sourceTable,
      targetConnId: (kind === 'transfer' || kind === 'sync') ? targetConn : undefined,
      targetDatabase: (kind === 'transfer' || kind === 'sync') ? (targetDb || sourceDb) : undefined,
      targetTable: (kind === 'transfer' || kind === 'sync') ? (targetTable || sourceTable) : undefined,
      filePath, format,
      options: {
        mode,
        sync: (kind === 'sync' ? syncOpts : undefined),
        deleteExtra,
        mapping: kind === 'import' && mapping.length ? mapping : undefined,
        columns: kind === 'export' && exportCols && exportCols.length !== tableCols.length ? exportCols : undefined
      }
    }
  }

  /** 同步差异预览（只读） */
  const doPreview = async () => {
    if (kind !== 'sync') return
    setBusy(true)
    try {
      const r = await window.api.sync.preview({
        sourceConnId: sourceConn, sourceDatabase: sourceDb, sourceTable,
        targetConnId: targetConn, targetDatabase: targetDb || sourceDb, targetTable: targetTable || sourceTable,
        options: { keys: syncKeys.split(',').map(s => s.trim()).filter(Boolean), where: syncWhere.trim() || undefined, columns: syncCols.split(',').map(s => s.trim()).filter(Boolean), updateExisting }
      })
      setPreview(r)
    } catch (e: any) { toast(t('预览失败：{msg}', { msg: m(e?.message) }), 'err') }
    finally { setBusy(false) }
  }

  const doPreflight = async () => {
    setBusy(true)
    try { setPreflight(await window.api.job.runPreflight(buildConfig())) }
    catch (e: any) { setPreflight({ ok: false, message: m(e.message) }) }
    finally { setBusy(false) }
  }

  const next = async () => {
    if (step === 0) {
      if (!sourceConn || !sourceDb) { toast(t('请选择源连接和数据库'), 'err'); return }
      if (kind !== 'backup' && !sourceTable) { toast(t('请选择表/集合'), 'err'); return }
      if ((kind === 'transfer' || kind === 'sync') && !targetConn) { toast(t('请选择目标连接'), 'err'); return }
      await doPreflight()
    }
    if (step === 1 && (kind === 'import' || kind === 'export' || kind === 'backup')) {
      if (!filePath) { toast(t('请选择文件路径'), 'err'); return }
    }
    if (step === 2) { await start() }
    setStep(s => Math.min(s + 1, 2))
  }

  const start = async () => {
    setBusy(true)
    try {
      const id = await window.api.job.start(buildConfig()); setJobId(id); toast(t('任务已启动'), 'info')
      // 立即失败的终态推送可能在 jobId 落地前被订阅过滤丢弃，主动拉一次补齐，防卡 0%
      const p = await window.api.job.progress(id).catch(() => null)
      if (p) { setProgress(p); if (p.done) loadHistory() }
    }
    catch (e: any) { toast(m(e.message), 'err') }
    finally { setBusy(false) }
  }

  /** 取消正在运行的作业（job.cancel）：已写入的数据不回滚，先确认 */
  const cancelJob = async () => {
    if (!jobId) return
    if (!(await confirmOk({ tone: 'warning', message: t('确定要取消正在运行的任务吗？已写入的数据不会回滚。') }))) return
    try { await window.api.job.cancel(jobId); toast(t('已请求取消任务'), 'info') }
    catch (e: any) { toast(m(e.message), 'err') }
  }

  /** 后台运行（UX-19）：登记状态栏胶囊后关窗，点击胶囊重开本向导执行步 */
  const runInBackground = () => {
    if (!jobId) return
    const prevTitle = useStore.getState().backgroundJobs.find(j => j.jobId === jobId)?.title
    useStore.getState().upsertBackgroundJob({
      jobId, source: 'wizard', wizardKind: kind,
      title: prevTitle || `${titles[kind]} · ${sourceTable || sourceDb || ''}`.trim(),
      progress
    })
    toast(t('任务已在后台运行，点击状态栏任务可查看进度'), 'info')
    onClose()
  }
  const closeWizard = () => {
    // 已结束的后台任务关闭即清胶囊；运行中点关闭等同后台运行，不丢任务
    if (jobId && progress?.done) useStore.getState().dismissBackgroundJob(jobId)
    else if (jobId && !progress?.done) { runInBackground(); return }
    onClose()
  }
  closeWizardRef.current = closeWizard

  const done = progress?.done
  const failed = !!progress?.error
  const pct = progress && progress.total ? Math.round(progress.current / progress.total * 100) : 0

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !jobId) onClose() }}>
      <div className="modal wide">
        <div className="modal-head">
          <Icon name={kind === 'import' ? 'upload' : kind === 'export' || kind === 'backup' ? 'download' : 'swap'} size={17} color="var(--accent-ink)" />
          {titles[kind]}
          <div className="spacer" />
          <button className="btn ghost icon" onClick={closeWizard} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="wizard-steps">
            {steps.map((s, i) => <React.Fragment key={s}>
              <div className={`wstep ${i === step ? 'active' : ''} ${i < step ? 'done' : ''}`}>
                <span className="num">{i < step ? '✓' : i + 1}</span>{s}
              </div>
              {i < steps.length - 1 && <div className="wstep"><div className="bar" /></div>}
            </React.Fragment>)}
          </div>

          {step === 0 && <>
            <div className="form-section-title">{t('源 / 备份对象')}</div>
            <div className="row">
              <div className="field"><label>{t('连接')}</label>
                <select className="select" style={{ width: '100%' }} value={sourceConn} onChange={e => { setSourceConn(e.target.value); setSourceDb(''); setSourceTable('') }}>
                  <option value="">{t('选择连接…')}</option>
                  {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name} ({dbLabel[c.type]})</option>)}
                </select>
              </div>
              <div className="field"><label>{t('数据库')}</label>
                <select className="select" style={{ width: '100%' }} value={sourceDb} onChange={e => { setSourceDb(e.target.value); setSourceTable('') }}>
                  <option value="">{t('选择数据库…')}</option>
                  {dbs.map(db => <option key={db} value={db}>{db}</option>)}
                </select>
              </div>
            </div>
            {kind !== 'backup' && <div className="field"><label>{t('表 / 集合')}</label>
              <div className="select-list">
                {tables.map(t => <div key={t.name} className={`item ${sourceTable === t.name ? 'active' : ''}`} onClick={() => setSourceTable(t.name)}>
                  <Icon name={t.kind === 'collection' ? 'collection' : 'table'} size={13} /> {t.name}
                  <div className="spacer" />
                  <span style={{ color: 'var(--fg-3)', fontSize: 11 }}>{t.kind}</span>
                </div>)}
                {tables.length === 0 && <EmptyState compact icon="table"
                  title={sourceDb ? t('该数据库暂无表/集合') : t('请先选择数据库')}
                  hint={sourceDb ? t('换一个数据库，或先在该库新建表') : t('选择连接与数据库后，这里会列出可处理的表')} />}
              </div>
            </div>}

            {(kind === 'transfer' || kind === 'sync') && <>
              <div className="form-section-title">{t('目标')}</div>
              <div className="row">
                <div className="field"><label>{t('目标连接')}</label>
                  <select className="select" style={{ width: '100%' }} value={targetConn} onChange={e => { setTargetConn(e.target.value); setTargetDb(''); setTargetTable('') }}>
                    <option value="">{t('选择连接…')}</option>
                    {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name}</option>)}
                  </select>
                </div>
                <div className="field"><label>{t('目标数据库')}</label>
                  <select className="select" style={{ width: '100%' }} value={targetDb} onChange={e => setTargetDb(e.target.value)}>
                    <option value="">{t('（同源数据库）')}</option>
                    {targetDbs.map(db => <option key={db} value={db}>{db}</option>)}
                  </select>
                </div>
              </div>
              <div className="field"><label>{t('目标表名（留空则同名，不存在时自动创建）')}</label><input className="input" value={targetTable} onChange={e => setTargetTable(e.target.value)} placeholder={sourceTable || t('同名')} /></div>
            </>}
            {preflight && <div className={`msg ${preflight.ok ? 'ok' : 'err'}`}>
              {preflight.ok ? '✓' : '✗'} {m(preflight.message)}
              {preflight.preview?.map((p, i) => <div key={i} style={{ fontSize: 11, marginTop: 3 }}>{m(p)}</div>)}
            </div>}
          </>}

          {step === 1 && <>
            {(kind === 'import' || kind === 'export' || kind === 'backup') && <>
              <div className="field"><label>{kind === 'import' ? t('源文件') : t('保存路径')}</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input className="input" style={{ flex: 1 }} value={filePath} readOnly title={kind === 'import' ? t('路径只读，请点「浏览…」选择文件') : t('路径只读，请点「浏览…」选择保存位置')} placeholder={kind === 'import' ? t('路径只读，请点「浏览…」选择文件') : t('路径只读，请点「浏览…」选择保存位置')} />
                  <button className="btn" onClick={async () => {
                    const filters = kind === 'import'
                      ? [{ name: t('数据文件'), extensions: ['xlsx', 'xls', 'csv', 'json', 'xml', 'tsv'] }]
                      : kind === 'backup'
                        ? [{ name: t('SQL 脚本'), extensions: ['sql'] }]
                        : [{ name: t('数据文件'), extensions: ['xlsx', 'csv', 'json', 'xml', 'tsv', 'sql', 'md'] }]
                    const p = kind === 'import'
                      ? await window.api.file.openPath(filters)
                      : await window.api.file.savePath(`${kind === 'backup' ? sourceDb : sourceTable}.${kind === 'backup' ? 'sql' : exportExt(format)}`, filters)
                    if (p) { setFilePath(p); const ext = p.split('.').pop()?.toLowerCase(); const f = ext === 'md' ? 'markdown' : ext; if (f && ['xlsx', 'csv', 'json', 'xml', 'tsv', 'sql', 'markdown'].includes(f)) { setFormat(f as AnyExportFormat); if (kind === 'export') rememberExportFormat(f as AnyExportFormat) } if (kind === 'import') await loadMapping(p) }
                  }}>{t('浏览…')}</button>
                </div>
                <div className="hint-line">{kind === 'import' ? t('路径只读，请点「浏览…」选择文件') : t('路径只读，请点「浏览…」选择保存位置')}</div>
              </div>
            </>}
            {kind === 'import' && mapInfo && <>
              <div className="form-section-title">{t('字段映射（源文件 → 目标表）')}</div>
              <div className="map-grid">
                <div className="map-head"><span>{t('源字段')}</span><span>{t('目标字段')}</span><span>{t('目标类型（自动建表时）')}</span><span>{t('跳过')}</span><span>{t('样例')}</span></div>
                {mapping.map((mp, i) => <div className="map-row" key={mp.from}>
                  <span className="map-from" title={mp.from}>{mp.from}</span>
                  <input className="input" value={mp.to} placeholder={mp.from} onChange={e => setMapping(list => list.map((x, idx) => idx === i ? { ...x, to: e.target.value } : x))} />
                  <input className="input" value={mp.type || ''} placeholder={t('自动推断')} onChange={e => setMapping(list => list.map((x, idx) => idx === i ? { ...x, type: e.target.value } : x))} />
                  <input type="checkbox" checked={!!mp.skip} onChange={e => setMapping(list => list.map((x, idx) => idx === i ? { ...x, skip: e.target.checked } : x))} />
                  <span className="map-sample" title={mp.sample}>{mp.sample || '—'}</span>
                </div>)}
              </div>
              <div className="hint-line">{t('文件共 {n} 行 · {c} 列。目标字段可改名、可勾选「跳过」；目标表不存在时会按「目标字段 + 目标类型」自动建表。', { n: mapInfo.rows, c: mapInfo.columns.length })}</div>
            </>}
            {kind === 'import' && <div className="field" style={{ marginTop: 8 }}><label>{t('导入模式')}</label>
              <select className="select" value={mode} onChange={e => setMode(e.target.value)}>
                <option value="append">{t('追加（保留现有数据）')}</option>
                <option value="overwrite">{t('覆盖（先清空目标表）')}</option>
              </select>
              <span className="hint">{t('支持 Excel(.xlsx/.xls)、CSV、JSON、XML、TSV；首行须为字段名。目标表不存在时自动按数据推断建表。')}</span>
            </div>}
            {kind === 'export' && <div className="field"><label>{t('导出格式')}</label>
              <select className="select" value={format} onChange={e => { const f = e.target.value as AnyExportFormat; setFormat(f); rememberExportFormat(f) }}>
                <option value="xlsx">{t('Excel 工作簿 (.xlsx)')}</option><option value="csv">CSV (.csv)</option><option value="json">JSON (.json)</option><option value="xml">XML (.xml)</option><option value="tsv">TSV (.tsv)</option><option value="sql">{t('SQL 插入语句 (.sql)')}</option><option value="markdown">Markdown (.md)</option>
              </select>
            </div>}
            {kind === 'export' && tableCols.length > 0 && <>
              <div className="form-section-title" style={{ display: 'flex', alignItems: 'center' }}>
                {t('导出列（{n} / {total}）', { n: exportCols?.length ?? tableCols.length, total: tableCols.length })}
                <div style={{ flex: 1 }} />
                <button className="btn ghost" style={{ fontSize: 11 }} onClick={() => setExportCols([...tableCols])}>{t('全选')}</button>
                <button className="btn ghost" style={{ fontSize: 11 }} onClick={() => setExportCols([])}>{t('全不选')}</button>
              </div>
              <div className="col-picker">
                {tableCols.map(c => {
                  const on = (exportCols || []).includes(c)
                  return <label key={c} className={`col-chip ${on ? 'on' : ''}`}>
                    <input type="checkbox" checked={on} onChange={e => setExportCols(list => {
                      const base = list || []
                      return e.target.checked ? [...base, c] : base.filter(x => x !== c)
                    })} />
                    {c}
                  </label>
                })}
              </div>
              {(exportCols?.length ?? 1) === 0 && <div className="msg warn">{t('至少选择一列')}</div>}
            </>}
            {kind === 'backup' && <div className="msg ok">
              <b>{t('备份范围：')}</b>{sourceTable || t('数据库 {db} 的全部表', { db: sourceDb })}<br />
              {t('生成可执行的 INSERT 语句脚本（含建表 DDL），可用"还原"功能或任意 SQL 客户端恢复。')}
            </div>}
            {(kind === 'transfer' || kind === 'sync') && <div className="msg ok">
              <b>{sourceDb}.{sourceTable}</b> → <b>{targetDb || sourceDb}.{targetTable || sourceTable}</b><br />
              {kind === 'sync' ? t('同步将比对主键：源端新增的行写入目标，目标多余的行删除。') : t('传输将把源表全量数据写入目标表（目标表不存在时自动创建）。')}
            </div>}

            {kind === 'sync' && <>
              <div className="form-section-title">{t('同步高级选项')}</div>
              <div className="row">
                <div className="field"><label>{t('比对键（逗号分隔，默认主键）')}</label>
                  <input className="input" value={syncKeys} onChange={e => setSyncKeys(e.target.value)} placeholder={t('例如：id,tenant_id')} />
                </div>
                <div className="field"><label>{t('条件过滤 WHERE（可选）')}</label>
                  <input className="input" style={{ fontFamily: 'var(--mono)' }} value={syncWhere} onChange={e => setSyncWhere(e.target.value)} placeholder="updated_at >= '2024-01-01'" />
                </div>
              </div>
              <div className="row">
                <div className="field"><label>{t('参与比对的列（留空=全部非键列）')}</label>
                  <input className="input" value={syncCols} onChange={e => setSyncCols(e.target.value)} placeholder={t('例如：name,price')} />
                </div>
                <div className="field" style={{ flex: 0, display: 'flex', alignItems: 'flex-end', gap: 14, paddingBottom: 6 }}>
                  <label className="checkbox"><input type="checkbox" checked={updateExisting} onChange={e => setUpdateExisting(e.target.checked)} /> {t('字段级合并（更新已存在行）')}</label>
                  <label className="checkbox"><input type="checkbox" checked={deleteExtra} onChange={e => setDeleteExtra(e.target.checked)} /> {t('删除目标多余行')}</label>
                </div>
              </div>
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <button className="btn" onClick={() => void doPreview()} disabled={busy}>{busy ? <span className="spinner" /> : <Icon name="search" size={13} />} {t('预览差异')}</button>
                <span className="hint">{t('预览只读取数据，不写入任何内容。')}</span>
              </div>

              {preview && <div className="sync-preview">
                <div className="sync-summary">
                  <span>{t('源行数 {n}', { n: preview.total })}</span>
                  <span className="sync-pill miss">{t('待插入 {n}', { n: preview.toInsert })}</span>
                  <span className="sync-pill diff">{t('待更新 {n}', { n: preview.toUpdate })}</span>
                  <span className="sync-pill extra">{t('待删除 {n}', { n: preview.toDelete })}</span>
                  <span className="sync-pill same">{t('一致 {n}', { n: preview.unchanged })}</span>
                  <span className="hint">{t('比对键：{k}', { k: preview.keys.join(', ') })}</span>
                </div>
                {preview.samples.updates.length > 0 && <div className="sync-list" style={{ maxHeight: 150 }}>
                  {preview.samples.updates.map((u, i) => <div className="sync-row-head" key={i}>
                    <Icon name="edit" size={12} color="var(--amber)" />
                    <span className="name">{Object.entries(u.key).map(([k, v]) => `${k}=${v}`).join(', ')}</span>
                    <span className="meta">{u.changes.map(c => `${c.column}: ${String(c.from ?? 'NULL')} → ${String(c.to ?? 'NULL')}`).join(' · ')}</span>
                  </div>)}
                </div>}
                {preview.samples.inserts.length > 0 && <div className="hint-line">{t('待插入样例：{n} 条（执行时按批写入）', { n: preview.samples.inserts.length })}</div>}
                {preview.toUpdate > 0 && !updateExisting && <div className="msg warn" style={{ marginTop: 8 }}>{t('检测到 {n} 行字段差异，但未开启「字段级合并」，执行时不会更新这些行。', { n: preview.toUpdate })}</div>}
              </div>}
            </>}
          </>}

          {(kind === 'import' || kind === 'export') && <div className="gen-profiles" style={{ marginTop: 12 }}>
            <span className="hint">{t('配置复用')}</span>
            <input className="input" placeholder={t('配置名称，例如：订单导入模板')} value={profileName} onChange={e => setProfileName(e.target.value)} />
            <button className="btn" onClick={async () => {
              if (!profileName.trim()) { toast(t('请填写配置名称'), 'err'); return }
              await window.api.transfer.saveProfile({
                id: 'tp-' + Date.now(), name: profileName.trim(), kind: kind as any, format,
                mapping: kind === 'import' ? mapping : undefined,
                columns: kind === 'export' ? (exportCols || undefined) : undefined,
                mode, createdAt: Date.now()
              })
              setProfiles(await window.api.transfer.profiles())
              setProfileName('')
              toast(t('配置已保存'), 'ok')
            }}>{t('保存当前配置')}</button>
            <select className="select" value={selectedProfile} onChange={e => {
              setSelectedProfile(e.target.value)
              const p = profiles.find(x => x.id === e.target.value)
              if (!p) return
              setFormat(p.format)
              if (p.mode) setMode(p.mode)
              if (p.mapping) setMapping(p.mapping)
              if (p.columns) setExportCols(p.columns)
              toast(t('已套用配置：{name}', { name: p.name }), 'ok')
            }}>
              <option value="">{t('套用已保存配置…')}</option>
              {profiles.filter(x => x.kind === kind).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <button className="btn" disabled={!selectedProfile} onClick={async () => {
              const p = profiles.find(x => x.id === selectedProfile)
              if (!p) return
              if (!(await confirmOk({ tone: 'warning', message: t('确定要删除配置「{n}」吗？', { n: p.name }) }))) return
              await window.api.transfer.deleteProfile(p.id)
              setProfiles(await window.api.transfer.profiles())
              setSelectedProfile('')
              toast(t('配置已删除'), 'ok')
            }}>{t('删除配置')}</button>
          </div>}

          {step === 2 && <>
            {!jobId && <div className="msg warn">{t('即将开始执行，请确认配置无误。点击"开始执行"后不可撤销。')}</div>}
            {jobId && <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                {done || failed
                  ? <Icon name={failed ? 'warning' : 'check'} size={16} color={failed ? 'var(--red)' : 'var(--green)'} />
                  : <span className="spinner" style={{ width: 16, height: 16 }} role="status" aria-label={t('执行中')} />}
                <b>{failed ? t('执行失败') : done ? t('执行完成') : t('正在执行')}</b>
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
            </div>}
            {jobHistory.length > 0 && <div style={{ marginTop: 14 }}>
              <div className="form-section-title">{t('最近任务')}</div>
              {jobHistory.slice(0, 8).map(h => <div key={h.id} className="hint-line" style={{ display: 'flex', gap: 8 }}>
                <span>{h.success ? '✓' : '✗'}</span><span>{m(h.name)}</span>
                <span style={{ color: 'var(--fg-3)' }}>{new Date(h.at).toLocaleString()}</span>
                <span style={{ color: 'var(--fg-3)' }}>{m(h.message)}</span>
              </div>)}
            </div>}
          </>}
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          {step > 0 && !jobId && <button className="btn" onClick={() => setStep(s => s - 1)}>{t('上一步')}</button>}
          {step < 2 && <button className="btn primary" onClick={() => void next()} disabled={busy}>{busy ? <span className="spinner" /> : null}{t('下一步')}</button>}
          {step === 2 && !jobId && <AsyncButton className="btn primary" icon="play" busy={busy} busyLabel={t('启动中…')} onClick={start}>{t('开始执行')}</AsyncButton>}
          {step === 2 && jobId && !done && <AsyncButton icon="stop" busyLabel={t('取消中…')} onClick={cancelJob}>{t('取消任务')}</AsyncButton>}
          <button className="btn" onClick={jobId && !done ? runInBackground : closeWizard}>{jobId && !done ? t('后台运行') : t('关闭')}</button>
        </div>
      </div>
    </div>
  )
}
