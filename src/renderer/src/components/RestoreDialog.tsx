import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon, dbGlyph, dbLabel } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { BackupFile, JobProgress, RestoreInspection, RestoreOptions } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { restoreConfirmText } from '@shared/restore-confirm'
import { EmptyState } from './EmptyState'
import { AsyncButton } from './AsyncButton'

type Tab = 'general' | 'objects' | 'advanced' | 'log'
type ObjKind = 'table' | 'view' | 'function' | 'event'

/** 还原向导「对象选择」的四类对象 */
const OBJ_TYPES: Array<{ kind: ObjKind; label: string; icon: string; color: string }> = [
  { kind: 'table', label: '表', icon: 'table', color: 'var(--cyan)' },
  { kind: 'view', label: '视图', icon: 'view', color: 'var(--accent-ink)' },
  { kind: 'function', label: '函数', icon: 'function', color: 'var(--red)' },
  { kind: 'event', label: '事件', icon: 'clock', color: 'var(--green)' }
]

const pad = (n: number) => String(n).padStart(2, '0')
const fmtSize = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n || 0} B`
const fmtDate = (ms: number) => {
  if (!ms) return '-'
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const fmtTime = (ms?: number) => {
  if (!ms) return '-'
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * 「还原备份」向导：
 * 常规 / 对象选择 / 高级 / 信息日志 四页；常规页展示备份文件信息，
 * 运行中标题显示百分比、底部绿色进度条、[Msg] 信息日志，按钮切换为 暂停 / 停止。
 */
export function RestoreDialog({ initialConn, initialDb, initialFile, onClose }: {
  initialConn?: string; initialDb?: string; initialFile?: string; onClose: () => void
}) {
  const { t, friendly, logLine } = useI18n()
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const [tab, setTab] = useState<Tab>('general')
  const [connId, setConnId] = useState(initialConn || '')
  const [database, setDatabase] = useState(initialDb || '')
  const [dbs, setDbs] = useState<string[]>([])
  const [filePath, setFilePath] = useState(initialFile || '')
  const [info, setInfo] = useState<RestoreInspection | null>(null)
  const [inspectErr, setInspectErr] = useState('')
  /** 该连接 + 库下已有的备份文件（常规页左侧列表，免去每次手动浏览） */
  const [backups, setBackups] = useState<BackupFile[]>([])
  const [bkBusy, setBkBusy] = useState(false)

  // 对象选择：每类「已勾选」与「全部可选」
  const [picked, setPicked] = useState<Record<ObjKind, string[]>>({ table: [], view: [], function: [], event: [] })
  const [fileAvail, setFileAvail] = useState<Record<ObjKind, string[]>>({ table: [], view: [], function: [], event: [] })
  /** 对象行数（叶子节点显示「表名 (N 行)」） */
  const [fileRows, setFileRows] = useState<Record<string, number>>({})
  const [expanded, setExpanded] = useState<Record<ObjKind, boolean>>({ table: false, view: false, function: false, event: false })

  // 高级
  const [skipErrors, setSkipErrors] = useState(true)
  const [createTables, setCreateTables] = useState(true)
  const [createTriggers, setCreateTriggers] = useState(true)
  const [overwriteTables, setOverwriteTables] = useState(true)
  const [createRecords, setCreateRecords] = useState(true)
  const [lockTables, setLockTables] = useState(true)
  const [useTransaction, setUseTransaction] = useState(true)
  const [emptyTables, setEmptyTables] = useState(false)
  const [extendedInsert, setExtendedInsert] = useState(false)
  const [overwriteViews, setOverwriteViews] = useState(true)
  const [overwriteFunctions, setOverwriteFunctions] = useState(true)
  const [overwriteEvents, setOverwriteEvents] = useState(true)

  const [confirming, setConfirming] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [progress, setProgress] = useState<JobProgress | null>(null)
  const [running, setRunning] = useState(false)
  useEscClose(onClose, !running, true)
  useEscClose(() => setConfirming(false), confirming)
  const [paused, setPaused] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [now, setNow] = useState(Date.now())
  const logRef = useRef<HTMLPreElement>(null)
  const doneRef = useRef(false)

  const conn = connections.find(c => c.id === connId)
  const isMongo = conn?.type === 'mongodb' || info?.format === 'json'

  useEffect(() => {
    if (!connId) { setDbs([]); return }
    void window.api.meta.databases(connId).then(setDbs).catch(() => setDbs([]))
  }, [connId])

  // 预检备份文件（拿到既有对象/行数/时间/注释）
  const inspect = async (p: string) => {
    setInspectErr('')
    try {
      const r = await window.api.restore.inspect(p)
      setInfo(r)
      const entries = r.file?.entries || []
      const next: Record<ObjKind, string[]> = { table: [], view: [], function: [], event: [] }
      const all: Record<ObjKind, string[]> = { table: [], view: [], function: [], event: [] }
      const rowsMap: Record<string, number> = {}
      if (entries.length) {
        for (const e of entries) {
          // 还原向导保持 四类分组：集合/触发器归到表，存储过程归到函数
          const kind: ObjKind = e.kind === 'collection' || e.kind === 'trigger' ? 'table'
            : e.kind === 'procedure' ? 'function' : e.kind
          if (kind in all) all[kind].push(e.name)
          rowsMap[e.name] = e.rows || 0
        }
      } else {
        // 纯 .sql：只按语句里出现的表名给出清单
        for (const n of r.tables) all.table.push(n)
      }
      for (const k of OBJ_TYPES) next[k.kind] = [...all[k.kind]]
      setPicked(next)
      setFileAvail(all)
      setFileRows(rowsMap)
    } catch (e: any) {
      setInfo(null)
      setInspectErr(String(e?.message || e))
    }
  }

  useEffect(() => { if (initialFile) void inspect(initialFile) }, [initialFile])

  // 选了连接与库后，把该库的备份列表读出来列在常规页左侧
  useEffect(() => {
    if (!connId || !database) { setBackups([]); return }
    let alive = true
    setBkBusy(true)
    window.api.backup.list(connId, database)
      .then((r: BackupFile[]) => {
        if (!alive) return
        const list = Array.isArray(r) ? r : []
        setBackups(list)
        // 没有预选文件时自动读第一个，省掉「先点一下」的多余动作
        if (!filePath && list[0]) { setFilePath(list[0].path); void inspect(list[0].path) }
      })
      .catch(() => { if (alive) setBackups([]) })
      .finally(() => { if (alive) setBkBusy(false) })
    return () => { alive = false }
  }, [connId, database])

  const pickFile = async () => {
    const p = await window.api.file.openPath([{ name: t('备份文件'), extensions: ['nb3', 'sql', 'json', 'txt'] }])
    if (!p) return
    setFilePath(p)
    await inspect(p)
  }

  const applyProgress = (p: JobProgress) => {
    setProgress(prev => (prev && prev.logs && p.logs && p.logs.length < prev.logs.length ? prev : p))
    if (typeof p.paused === 'boolean') setPaused(p.paused)
    if (p.done) {
      setRunning(false)
      if (!doneRef.current) doneRef.current = true
    }
  }
  const applyRef = useRef(applyProgress)
  applyRef.current = applyProgress

  useEffect(() => window.api.onJobProgress(p => {
    if (!jobId || p.jobId !== jobId) return
    applyRef.current(p)
  }), [jobId])

  // 轮询兜底：极小库可能瞬间跑完，推送会错过
  useEffect(() => {
    if (!jobId || !running) return
    let alive = true
    const timer = setInterval(async () => {
      if (!alive) return
      try {
        const p = await window.api.job.progress(jobId)
        if (p && alive) applyRef.current(p)
      } catch { /* ignore */ }
    }, 400)
    return () => { alive = false; clearInterval(timer) }
  }, [jobId, running])

  useEffect(() => {
    if (!running) return
    const iv = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(iv)
  }, [running])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [progress?.logs?.length])

  const objTotal = useMemo(() => OBJ_TYPES.reduce((n, k) => n + picked[k.kind].length, 0), [picked])
  const recordTotal = useMemo(() => {
    const entries = info?.file?.entries || []
    if (!entries.length) return info?.statements || 0
    let n = 0
    for (const k of OBJ_TYPES) {
      const set = new Set(picked[k.kind])
      for (const e of entries) if (set.has(e.name) && (e.kind === 'table' || e.kind === 'collection')) n += e.rows || 0
    }
    return n
  }, [picked, info])

  const rowsDone = progress?.rows || 0
  const pct = !progress ? 0
    : progress.done && !progress.error ? 100
      : recordTotal > 0 ? Math.min(99, Math.floor((rowsDone / recordTotal) * 100))
        : progress.total > 0 ? Math.min(99, Math.floor((progress.current / progress.total) * 100)) : 0

  const elapsed = () => {
    const st = progress?.startedAt
    if (!st) return '-'
    const ms = Math.max(0, now - st)
    return `${pad(Math.floor(ms / 60000))}:${pad(Math.floor(ms / 1000) % 60)}.${pad(Math.floor(ms / 10) % 100)}`
  }

  const toggleKind = (kind: ObjKind) => {
    const all = fileAvail[kind]
    const cur = picked[kind]
    setPicked(p => ({ ...p, [kind]: cur.length === all.length ? [] : [...all] }))
  }
  const toggleOne = (kind: ObjKind, name: string) => setPicked(p => ({
    ...p,
    [kind]: p[kind].includes(name) ? p[kind].filter(x => x !== name) : [...p[kind], name]
  }))
  const selectAll = () => setPicked({ table: [...fileAvail.table], view: [...fileAvail.view], function: [...fileAvail.function], event: [...fileAvail.event] })
  const clearAll = () => setPicked({ table: [], view: [], function: [], event: [] })

  const options = (): RestoreOptions => ({
    clearFirst: overwriteTables,
    skipErrors,
    createTables,
    createRecords,
    createTriggers,
    overwriteTables,
    overwriteViews,
    overwriteFunctions,
    overwriteEvents,
    lockTables,
    useTransaction,
    emptyTables,
    extendedInsert,
    objects: objTotal && objTotal < Object.values(fileAvail).reduce((n, a) => n + a.length, 0) ? Object.values(picked).flat() : undefined,
    types: {
      table: picked.table.length > 0,
      view: picked.view.length > 0,
      function: picked.function.length > 0,
      event: picked.event.length > 0
    }
  })

  const beforeStart = () => {
    if (!connId) { toast(t('请选择连接'), 'err'); return }
    if (!database) { toast(t('请选择要还原到的数据库'), 'err'); return }
    if (!filePath) { toast(t('请选择备份文件'), 'err'); return }
    if (!info) { toast(t('请先选择一个可读取的备份文件'), 'err'); return }
    if (!objTotal) { toast(t('请至少选择一个对象'), 'err'); return }
    setConfirming(true)
  }

  const start = async () => {
    setConfirming(false)
    setTab('log')
    setRunning(true)
    setStopped(false)
    setPaused(false)
    doneRef.current = false
    setNow(Date.now())
    setProgress({
      jobId: '', kind: 'restore', phase: t('还原中'), current: 0, total: objTotal, message: '',
      logs: [t('[还原] 正在解压备份文件…')], rows: 0, startedAt: Date.now()
    })
    try {
      const r = await window.api.restore.start({ connId, db: database, filePath, options: options() })
      setJobId(r.jobId)
    } catch (e: any) {
      setRunning(false)
      setProgress(p => p ? { ...p, done: true, error: String(e?.message || e) } : p)
      toast(t('还原失败：{msg}', { msg: String(e?.message || e) }), 'err')
    }
  }

  const doPause = async () => {
    if (!jobId) return
    if (paused) { await window.api.restore.resume(jobId); setPaused(false) }
    else { await window.api.restore.pause(jobId); setPaused(true) }
  }

  const doStop = async () => {
    if (!jobId) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定停止还原吗？已还原的数据不会回滚。')) }))) return
    setStopped(true)
    await window.api.restore.cancel(jobId)
  }

  const logs = (progress?.logs || []).map(logLine)
  const err = progress?.done && progress.error ? friendly(progress.error).summary : ''
  const errDetail = progress?.done && progress.error && friendly(progress.error).known ? friendly(progress.error).detail : ''
  const isNb3 = !!info?.file
  const tabs: Array<[Tab, string]> = [['general', t('常规')], ['objects', t('对象选择')], ['advanced', t('高级')], ['log', t('信息日志')]]
  const title = (running || progress?.done) ? `${pct}% - ${t('还原备份')}` : t('还原备份')

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !running) onClose() }}>
      <div className="modal nbd">
        <div className="modal-head nbd-head">
          <Icon name="refresh" size={16} color="var(--accent-ink)" />
          <span className="nbd-title">{title}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} disabled={running} title={t('关闭')}><Icon name="close" /></button>
        </div>

        <div className="nbd-tabs">
          {tabs.map(([k, label]) => (
            <button key={k} className={`nbd-tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>{label}</button>
          ))}
          <div className="nbd-tabs-fill" />
        </div>

        <div className="nbd-body">
          {tab === 'general' && <>
            <div className="nbd-kv">
              <span className="k">{t('服务器')}</span>
              {connId
                ? <span className="v">{conn?.name || connId}</span>
                : <select className="nbd-select" value={connId} onChange={e => { setConnId(e.target.value); setDatabase('') }}>
                  <option value="">{t('选择连接…')}</option>
                  {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name} ({dbLabel[c.type]})</option>)}
                </select>}
            </div>
            <div className="nbd-kv">
              <span className="k">{t('数据库')}</span>
              {initialDb
                ? <span className="v">{database}</span>
                : <select className="nbd-select" value={database} onChange={e => setDatabase(e.target.value)}>
                  <option value="">{t('选择数据库…')}</option>
                  {dbs.map(d => <option key={d} value={d}>{d}</option>)}
                </select>}
            </div>

            <div className="nbd-split">
              {/* 左：该库已有的备份列表 */}
              <div className="nbd-split-left">
                <div className="nbd-split-head">
                  <span>{t('备份列表')}</span>
                  <button className="nbd-mini" onClick={() => void pickFile()} title={t('浏览其它备份文件…')}>
                    <Icon name="folder" size={12} />
                  </button>
                </div>
                <div className="nbd-file-list">
                  {bkBusy && <div className="nbd-sub-empty">{t('加载中…')}</div>}
                  {!bkBusy && backups.length === 0 && (
                    <EmptyState compact icon="backup"
                      title={database ? t('暂无备份') : t('请先选择连接和数据库')}
                      hint={database ? t('该数据库还没有备份，可浏览其它备份文件还原') : t('选择后这里会列出该库的备份')}
                      actionLabel={database ? t('浏览其它备份文件…') : undefined}
                      onAction={database ? () => void pickFile() : undefined} />
                  )}
                  {backups.map(b => <div key={b.name}
                    className={`nbd-file-item ${filePath === b.path ? 'active' : ''}`}
                    onClick={() => { setFilePath(b.path); void inspect(b.path) }}
                    title={b.path}>
                    <Icon name="backup" size={12} color={filePath === b.path ? 'var(--accent-ink)' : 'var(--fg-3)'} />
                    <span className="nbd-fi-main">
                      <span className="nbd-fi-name" title={b.path}>{b.name}</span>
                      <span className="nbd-fi-meta">{fmtSize(b.size)} · {fmtDate(b.mtime)}</span>
                    </span>
                  </div>)}
                </div>
                <div className="nbd-file-cur" title={filePath}>{filePath || t('（未选择）')}</div>
              </div>

              {/* 右：选中备份的详细信息 */}
              <div className="nbd-split-right">
            <fieldset className="nbd-group nbd-group-fill">
              <legend>{t('备份文件信息')}</legend>
              <div className="nbd-kv"><span className="k">{t('备份版本')}</span><span className="v">{isNb3 ? `1.0` : '-'}</span></div>
              <div className="nbd-kv"><span className="k">{t('开始时间')}</span><span className="v">{fmtTime(info?.file?.startedAt)}</span></div>
              <div className="nbd-kv"><span className="k">{t('结束时间')}</span><span className="v">{fmtTime(info?.file?.finishedAt)}</span></div>
              <div className="nbd-kv"><span className="k">{t('数据库类型')}</span><span className="v">{(info?.file?.connType || conn?.type || '-').toUpperCase()}</span></div>
              <div className="nbd-kv"><span className="k">{t('数据库')}</span><span className="v">{info?.file?.database || database || '-'}</span></div>
              <div className="nbd-kv"><span className="k">{t('注释')}</span><span className="v" /></div>
              <textarea className="nbd-textarea nbd-readonly" readOnly value={info?.file?.comment || ''} spellCheck={false} />
            </fieldset>
              </div>
            </div>

            <div className="nbd-note-row">
              <span className="nbd-note">{t('注意：要还原备份，你必须具有 Create、Drop 和 Insert 的权限。')}</span>
            </div>
            {inspectErr && <div className="nbd-err">{friendly(inspectErr).summary}{friendly(inspectErr).known && <div className="msg-detail" title={friendly(inspectErr).detail}>{friendly(inspectErr).detail}</div>}</div>}
            {isMongo && <div className="nbd-hint">{t('MongoDB 备份为 JSON Lines 格式，可直接还原到同名集合。')}</div>}
          </>}

          {tab === 'objects' && <>
            <div className="nbd-lead">{t('你可以选择要还原哪个数据库对象。')}</div>
            <fieldset className="nbd-group nbd-group-tree">
              <legend>{t('数据库对象')}</legend>
              <div className="nbd-tree tall">
                {OBJ_TYPES.map(ot => {
                  const all = fileAvail[ot.kind]
                  const cur = picked[ot.kind]
                  const checked = all.length > 0 && cur.length === all.length
                  return <div key={ot.kind}>
                    <div className="nbd-trow lv0">
                      {/* 该类型没有对象时不显示小三角（实测 视图/函数/事件 (0/0) 无三角） */}
                      <span className={`nbd-caret-icon ${all.length ? (expanded[ot.kind] ? 'open' : '') : 'leaf'}`}
                        onClick={() => { if (all.length) setExpanded(e => ({ ...e, [ot.kind]: !e[ot.kind] })) }}></span>
                      <input type="checkbox" checked={checked}
                        ref={el => { if (el) el.indeterminate = cur.length > 0 && cur.length < all.length }}
                        onChange={() => toggleKind(ot.kind)} />
                      <Icon name={ot.icon} size={14} color={ot.color} />
                      <span className="nbd-tlabel strong">{t(ot.label)} ({cur.length}/{all.length})</span>
                    </div>
                    {expanded[ot.kind] && all.map(n => <div key={n} className={`nbd-trow lv1 ${cur.includes(n) ? 'checked' : ''}`}
                      onClick={() => toggleOne(ot.kind, n)}>
                      <span className="nbd-indent" />
                      <input type="checkbox" checked={cur.includes(n)} readOnly />
                      <Icon name={ot.icon} size={13} color={ot.color} />
                      <span className="nbd-tlabel mono">{objLabel(n, ot.kind, fileRows[n])}</span>
                    </div>)}
                    {expanded[ot.kind] && !all.length && <div className="nbd-sub-empty">{t('（无）')}</div>}
                  </div>
                })}
              </div>
            </fieldset>
            <div className="nbd-obj-btns">
              <button className="nbd-btn" onClick={selectAll}>{t('全选')}</button>
              <button className="nbd-btn" onClick={clearAll}>{t('取消全选')}</button>
            </div>
          </>}

          {tab === 'advanced' && <div className="nbd-checks">
            <label className="nbd-check"><input type="checkbox" checked={skipErrors} onChange={e => setSkipErrors(e.target.checked)} /> {t('遇到错误时继续')}</label>
            <label className="nbd-check"><input type="checkbox" checked={createTables} onChange={e => setCreateTables(e.target.checked)} /> {t('创建表')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={createTriggers} onChange={e => setCreateTriggers(e.target.checked)} /> {t('创建触发器')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={overwriteTables} onChange={e => setOverwriteTables(e.target.checked)} /> {t('覆盖现有的表')}</label>
            <label className="nbd-check"><input type="checkbox" checked={createRecords} onChange={e => setCreateRecords(e.target.checked)} /> {t('创建记录')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={lockTables} onChange={e => setLockTables(e.target.checked)} /> {t('锁定表以便写入')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={useTransaction} onChange={e => setUseTransaction(e.target.checked)} /> {t('使用事务')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={emptyTables} onChange={e => setEmptyTables(e.target.checked)} /> {t('清空表')}</label>
            <label className="nbd-check sub"><input type="checkbox" checked={extendedInsert} onChange={e => setExtendedInsert(e.target.checked)} /> {t('使用扩展插入语句')}</label>
            <label className="nbd-check"><input type="checkbox" checked={overwriteViews} onChange={e => setOverwriteViews(e.target.checked)} /> {t('覆盖现有的视图')}</label>
            <label className="nbd-check"><input type="checkbox" checked={overwriteFunctions} onChange={e => setOverwriteFunctions(e.target.checked)} /> {t('覆盖现有的函数')}</label>
            <label className="nbd-check"><input type="checkbox" checked={overwriteEvents} onChange={e => setOverwriteEvents(e.target.checked)} /> {t('覆盖现有的事件')}</label>
          </div>}

          {tab === 'log' && <>
            <div className="nbd-kv"><span className="k">{t('对象')}</span><span className="v">{objTotal}</span></div>
            <div className="nbd-kv"><span className="k">{t('记录')}</span><span className="v">{recordTotal.toLocaleString()}</span></div>
            <div className="nbd-kv"><span className="k">{t('已处理对象')}</span><span className="v">{progress ? progress.current : '-'}</span></div>
            <div className="nbd-kv"><span className="k">{t('已处理记录')}</span><span className="v">{rowsDone ? rowsDone.toLocaleString() : '-'}</span></div>
            <div className="nbd-kv"><span className="k">{t('时间')}</span><span className="v">{elapsed()}</span></div>
            <pre className="nbd-log tall" ref={logRef}>{logs.join('\n')}</pre>
            {err && <div className="nbd-err">{err}{errDetail && errDetail !== err && <div className="msg-detail" title={errDetail}>{errDetail}</div>}</div>}
            <div className="nbd-progress"><div className="nbd-progress-fill" style={{ width: `${pct}%`, background: err ? '#a33' : undefined }} /></div>
          </>}
        </div>

        <div className="nbd-foot">
          <div style={{ flex: 1 }} />
          {running ? <>
            <button className="nbd-btn wide" onClick={() => void doPause()}>{paused ? t('继续') : t('暂停')}</button>
            <AsyncButton className="nbd-btn wide" busy={stopped} busyLabel={t('停止中')} onClick={() => doStop()}>{t('停止')}</AsyncButton>
          </> : <>
            <AsyncButton className="nbd-btn wide primary" busyLabel={t('启动中…')} disabled={!info} onClick={() => beforeStart()}>{t('还原')}</AsyncButton>
            <button className="nbd-btn wide" onClick={onClose}>{t('关闭')}</button>
          </>}
        </div>
      </div>

      {confirming && <div className="overlay nbd-confirm-layer" onMouseDown={e => { if (e.target === e.currentTarget) setConfirming(false) }}>
        <div className="nbd-confirm">
          <div className="nbd-confirm-body">
            <span className="nbd-confirm-icon"><Icon name="warning" size={16} color="#4a9eff" /></span>
            <span>{(() => {
              // 文案按实际勾选对象生成：只还原 1 张表时不得称「全部替换」
              const c = restoreConfirmText({
                database,
                picked: OBJ_TYPES.flatMap(k => picked[k.kind]),
                overwrite: (picked.table.length > 0 && overwriteTables)
                  || (picked.view.length > 0 && overwriteViews)
                  || (picked.function.length > 0 && overwriteFunctions)
                  || (picked.event.length > 0 && overwriteEvents)
              })
              return t(c.key, c.params)
            })()}</span>
          </div>
          <div className="nbd-confirm-foot">
            <button className="nbd-btn wide" onClick={() => void start()}>{t('确定')}</button>
            <button className="nbd-btn wide" onClick={() => setConfirming(false)}>{t('取消')}</button>
          </div>
        </div>
      </div>}
    </div>
  )
}

/** 叶子节点文字：显示「表名 (行数 行)」 */
function objLabel(name: string, kind: ObjKind, rows?: number): string {
  if (kind !== 'table' || rows === undefined) return name
  return `${name} (${rows.toLocaleString()} 行)`
}
