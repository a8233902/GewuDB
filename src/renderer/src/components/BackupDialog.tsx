import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import type { BackupOptions, DbObject, JobProgress } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { AsyncButton } from './AsyncButton'

type Tab = 'general' | 'objects' | 'advanced' | 'log'

/** 可备份对象类型 */
const OBJ_TYPES = [
  { kind: 'table', labelKey: '表', icon: 'table', color: 'var(--cyan)' },
  { kind: 'view', labelKey: '视图', icon: 'view', color: 'var(--accent-ink)' },
  { kind: 'function', labelKey: '函数', icon: 'function', color: 'var(--red)' },
  { kind: 'event', labelKey: '事件', icon: 'clock', color: 'var(--green)' },
] as const

type Kind = typeof OBJ_TYPES[number]['kind']

interface KindSel {
  /** 「运行期间的全部 X」 */
  all: boolean
  /** 「自定义」展开 */
  expanded: boolean
  /** 自定义勾选的具体对象名 */
  names: string[]
  /** 可选对象全集 */
  available: string[]
}

/** 下拉按钮「保存 ▾」 */
function SaveSplit({ disabled, onSave, onClear, savedLabel }: {
  disabled?: boolean; onSave: () => void; onClear: () => void; savedLabel: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  return <div className="nbd-split" ref={ref}>
    <button className="nbd-btn" disabled={disabled} onClick={onSave} title={savedLabel}>{t('保存')}</button>
    <button className="nbd-btn nbd-caret" disabled={disabled} onClick={() => setOpen(v => !v)} aria-label="more" aria-haspopup="menu" aria-expanded={open}><Icon name="chevronDown" size={14} strokeWidth={2.4} /></button>
    {open && <div className="nbd-menu">
      <div className="nbd-menu-item" onClick={() => { onSave(); setOpen(false) }}>{t('保存为默认配置')}</div>
      <div className="nbd-menu-item" onClick={() => { onClear(); setOpen(false) }}>{t('清除已保存配置')}</div>
    </div>}
  </div>
}

/**
 * 「新建备份」向导：
 * 常规 / 对象选择 / 高级 / 信息日志 四页；运行中标题显示百分比、底部进度条、
 * [BAK] 前缀信息日志、按钮切换为 暂停 / 停止。
 */
export function BackupDialog({ connId, db, onClose, onDone }: {
  connId: string; db: string; onClose: () => void; onDone: () => void
}) {
  const { t, m, friendly, logLine } = useI18n()
  const { connections, toast, settings } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast, settings: s.settings })))
  const conn = connections.find(c => c.id === connId)
  const [tab, setTab] = useState<Tab>('general')
  const [comment, setComment] = useState('')
  const [sel, setSel] = useState<Record<string, KindSel>>({})
  const [lockAll, setLockAll] = useState(false)
  const [singleTx, setSingleTx] = useState(false)
  const [useFileName, setUseFileName] = useState(false)
  const [fileName, setFileName] = useState('')
  const [jobId, setJobId] = useState<string | null>(null)
  const [progress, setProgress] = useState<JobProgress | null>(null)
  const [running, setRunning] = useState(false)
  useEscClose(onClose, !running, true)
  const [paused, setPaused] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [targetName, setTargetName] = useState('')
  /** 物理备份（原生工具 mysqldump/pg_dump/mongodump/BACKUP）：默认跟随设置 backupPhysical */
  const [physical, setPhysical] = useState(!!settings.backupPhysical)
  const [tools, setTools] = useState<{ mysqldump: boolean; mongodump: boolean; sqlcmd: boolean; pgdump: boolean; paths: Record<string, string> } | null>(null)
  const [serverPath, setServerPath] = useState('')
  // 打开高级页/勾选物理备份时探测本机原生工具（backup.tools），缺失提前提示而不是跑一半失败
  useEffect(() => {
    if ((tab === 'advanced' || physical) && !tools) void window.api.backup.tools().then(setTools).catch(() => {})
  }, [tab, physical, tools])
  const toolFor = () => conn?.type === 'mysql' || conn?.type === 'mariadb' ? ['mysqldump', tools?.mysqldump] as const
    : conn?.type === 'postgres' ? ['pg_dump', tools?.pgdump] as const
    : conn?.type === 'mongodb' ? ['mongodump', tools?.mongodump] as const
    : conn?.type === 'mssql' ? ['sqlcmd', tools?.sqlcmd] as const : null
  const [now, setNow] = useState(Date.now())
  const logRef = useRef<HTMLPreElement>(null)
  const profileKey = `gewudb.backupProfile.${connId}.${db}`

  /**备份文件名就是 yyyyMMddHHmmss，与后端 nextBackupName 保持一致 */
  const timestampName = () => {
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  }
  const [stamp] = useState(timestampName)
  const shownName = useFileName && fileName.trim() ? fileName.trim() : `${stamp}.nb3`

  // 加载各类对象，供「自定义」展开选择
  useEffect(() => {
    void window.api.meta.objects(connId, db).then((objs: DbObject[]) => {
      const s: Record<string, KindSel> = {}
      for (const ot of OBJ_TYPES) {
        const names = objs.filter(o => o.kind === ot.kind || (ot.kind === 'function' && o.kind === 'procedure')).map(o => o.name)
        s[ot.kind] = { all: true, expanded: false, names: [], available: names }
      }
      // 还原上次「保存」的配置
      try {
        const raw = localStorage.getItem(profileKey)
        if (raw) {
          const p = JSON.parse(raw)
          if (typeof p.comment === 'string') setComment(p.comment)
          if (p.types) for (const ot of OBJ_TYPES) {
            const cur = s[ot.kind]
            if (p.types[ot.kind] === false) cur.all = false
          }
          if (p.custom) for (const ot of OBJ_TYPES) {
            const names: string[] = p.custom[ot.kind] || []
            if (names.length) { s[ot.kind].all = false; s[ot.kind].expanded = true; s[ot.kind].names = names.filter(n => s[ot.kind].available.includes(n)) }
          }
          if (p.lockAllTables) setLockAll(true)
          if (p.singleTransaction) setSingleTx(true)
        }
      } catch { /* 忽略损坏的本地配置 */ }
      setSel(s)
    }).catch(() => {
      const s: Record<string, KindSel> = {}
      for (const ot of OBJ_TYPES) s[ot.kind] = { all: true, expanded: false, names: [], available: [] }
      setSel(s)
    })
  }, [connId, db])

  // 订阅作业进度 / 信息日志（推送 + 轮询兜底：极小库可能瞬间完成，推送会错过）
  const doneRef = useRef(false)
  const applyProgress = (p: JobProgress) => {
    setProgress(prev => {
      // 防止轮询用旧快照覆盖更新的推送
      if (prev && prev.logs && p.logs && p.logs.length < prev.logs.length) return prev
      return p
    })
    if (typeof p.paused === 'boolean') setPaused(p.paused)
    if (p.done && !doneRef.current) {
      doneRef.current = true
      setRunning(false)
      onDone()
    }
  }
  const applyRef = useRef(applyProgress)
  applyRef.current = applyProgress

  useEffect(() => window.api.onJobProgress(p => {
    if (!jobId || p.jobId !== jobId) return
    applyRef.current(p)
  }), [jobId])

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

  // 运行中刷新「时间」
  useEffect(() => {
    if (!running) return
    const iv = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(iv)
  }, [running])

  // 日志自动滚到底
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [progress?.logs?.length])

  const objTotal = useMemo(() => {
    let n = 0
    for (const ot of OBJ_TYPES) {
      const st = sel[ot.kind]
      if (!st) continue
      if (st.names.length) n += st.names.length
      else if (st.all) n += st.available.length
    }
    return n
  }, [sel])

  const pct = !progress ? 0
    : progress.done && !progress.error ? 100
      : progress.total > 0 ? Math.min(99, Math.round((progress.current / progress.total) * 100)) : 0

  const elapsed = () => {
    const st = progress?.startedAt
    if (!st) return '-'
    const ms = Math.max(0, now - st)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${p(Math.floor(ms / 60000))}:${p(Math.floor(ms / 1000) % 60)}.${p(Math.floor(ms / 10) % 100)}`
  }

  const selectAll = () => setSel(s => {
    const n = { ...s }
    for (const k in n) n[k] = { ...n[k], all: true, names: [] }
    return n
  })
  const clearAll = () => setSel(s => {
    const n = { ...s }
    for (const k in n) n[k] = { ...n[k], all: false, names: [] }
    return n
  })
  const setAll = (kind: Kind, v: boolean) => setSel(s => ({
    ...s, [kind]: { ...s[kind], all: v, ...(v ? { names: [] } : {}) }
  }))
  const setExpanded = (kind: Kind) => setSel(s => ({ ...s, [kind]: { ...s[kind], expanded: !s[kind].expanded } }))
  const toggleName = (kind: Kind, name: string) => setSel(s => {
    const st = s[kind]
    const names = st.names.includes(name) ? st.names.filter(x => x !== name) : [...st.names, name]
    return { ...s, [kind]: { ...st, names, all: false } }
  })
  const customAll = (kind: Kind, on: boolean) => setSel(s => ({
    ...s, [kind]: { ...s[kind], all: false, names: on ? [...s[kind].available] : [] }
  }))

  const saveProfile = () => {
    try {
      const types: Record<string, boolean> = {}
      const custom: Record<string, string[]> = {}
      for (const ot of OBJ_TYPES) {
        types[ot.kind] = sel[ot.kind]?.all || !!sel[ot.kind]?.names.length
        if (sel[ot.kind]?.names.length) custom[ot.kind] = sel[ot.kind].names
      }
      localStorage.setItem(profileKey, JSON.stringify({
        comment, types, custom, lockAllTables: lockAll, singleTransaction: singleTx
      }))
      toast(t('已保存为默认配置'), 'ok')
    } catch { toast(t('保存配置失败'), 'err') }
  }
  const clearProfile = () => {
    localStorage.removeItem(profileKey)
    toast(t('已清除保存的配置'), 'ok')
  }

  const startBackup = async () => {
    if (physical) {
      setTab('log')
      setRunning(true)
      setStopped(false)
      setPaused(false)
      doneRef.current = false
      setProgress({ jobId: '', kind: 'backup', phase: t('物理备份（原生工具）'), current: 0, total: 1, message: '', logs: [t('[备份] 开始物理备份 {db}', { db })], rows: 0, startedAt: Date.now() })
      setNow(Date.now())
      try {
        const r = await window.api.backup.physical({ connId, db, serverPath: conn?.type === 'mssql' ? serverPath.trim() || undefined : undefined })
        setRunning(false)
        setProgress(p => p ? { ...p, done: true, current: r.ok ? 1 : 0, error: r.ok ? undefined : r.message, message: r.message, logs: [...(p.logs || []), `[${t('备份')}] ${m(r.message)}`, ...(r.filePath ? [`[${t('备份')}] ${r.filePath}`] : [])] } : p)
        if (r.ok) { toast(t('物理备份完成'), 'ok', { important: true }); onDone() } else toast(t('物理备份失败'), 'err')
      } catch (e: any) {
        setRunning(false)
        setProgress(p => p ? { ...p, done: true, error: String(e?.message || e) } : p)
        toast(t('物理备份失败'), 'err')
      }
      return
    }
    setTab('log')
    setRunning(true)
    setStopped(false)
    setPaused(false)
    doneRef.current = false
    setProgress({ jobId: '', kind: 'backup', phase: t('备份中'), current: 0, total: objTotal, message: '', logs: [t('[备份] 开始备份数据库 {db}', { db })], rows: 0, startedAt: Date.now() })
    setNow(Date.now())
    const opts: BackupOptions = {
      connId, db, comment,
      types: {
        table: !!sel.table?.all || !!sel.table?.names.length,
        view: !!sel.view?.all || !!sel.view?.names.length,
        function: !!sel.function?.all || !!sel.function?.names.length,
        event: !!sel.event?.all || !!sel.event?.names.length
      },
      tables: sel.table?.names.length ? sel.table.names : undefined,
      views: sel.view?.names.length ? sel.view.names : undefined,
      functions: sel.function?.names.length ? sel.function.names : undefined,
      events: sel.event?.names.length ? sel.event.names : undefined,
      lockAllTables: lockAll,
      singleTransaction: singleTx,
      fileName: useFileName && fileName.trim() ? fileName.trim() : undefined
    }
    try {
      const r = await window.api.backup.start(opts)
      setJobId(r.jobId)
      setTargetName(r.name)
    } catch (e: any) {
      setRunning(false)
      setProgress(p => p ? { ...p, done: true, error: String(e?.message || e) } : p)
      toast(t('备份失败：{msg}', { msg: String(e?.message || e) }), 'err')
    }
  }

  const doPause = async () => {
    if (!jobId) return
    if (paused) { await window.api.backup.resume(jobId); setPaused(false) }
    else { await window.api.backup.pause(jobId); setPaused(true) }
  }

  const doStop = async () => {
    if (!jobId) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定停止备份吗？未完成的备份文件不会保留。')) }))) return
    setStopped(true)
    await window.api.backup.cancel(jobId)
  }

  const logs = (progress?.logs || []).map(logLine)
  const err = progress?.done && progress.error ? friendly(progress.error).summary : ''
  const errDetail = progress?.done && progress.error && friendly(progress.error).known ? friendly(progress.error).detail : ''

  const tabs: Array<[Tab, string]> = [['general', t('常规')], ['objects', t('对象选择')], ['advanced', t('高级')], ['log', t('信息日志')]]

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget && !running) onClose() }}>
      <div className="modal nbd">
        <div className="modal-head nbd-head">
          <Icon name="backup" size={16} color="var(--accent-ink)" />
          <span className="nbd-title">{(running || progress?.done) ? `${running ? pct : (err ? pct : 100)}% - ` : ''}{t('新建备份')}</span>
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
            <div className="nbd-kv"><span className="k">{t('服务器')}</span><span className="v">{conn?.name || connId}</span></div>
            <div className="nbd-kv"><span className="k">{t('数据库')}</span><span className="v">{db}</span></div>
            <fieldset className="nbd-group">
              <legend>{t('备份文件选项')}</legend>
              <label className="nbd-label">{t('注释')}</label>
              <textarea className="nbd-textarea" value={comment} onChange={e => setComment(e.target.value)} spellCheck={false} />
            </fieldset>
            <div className="nbd-note-row">
              <span className="nbd-note">{t('注意：这将只备份表和数据。不包括查询和报表。')}</span>
              <span className="nbd-file-name" title={shownName}>{shownName}</span>
            </div>
          </>}

          {tab === 'objects' && <>
            <div className="nbd-lead">{t('你可以选择要备份哪个数据库对象。')}</div>
            <fieldset className="nbd-group nbd-group-tree">
              <legend>{t('对象')}:</legend>
              <div className="nbd-tree">
                {OBJ_TYPES.map(ot => {
                  const st = sel[ot.kind]
                  if (!st) return null
                  const cnt = st.names.length
                  return <div key={ot.kind}>
                    {/* 分组行：三角 + 图标 + 「表 (*)」 */}
                    <div className="nbd-trow lv0">
                      <span className={`nbd-caret-icon ${st.expanded ? 'open' : ''}`} onClick={() => setExpanded(ot.kind)}></span>
                      <Icon name={ot.icon} size={14} color={ot.color} />
                      <span className="nbd-tlabel strong">{t(ot.labelKey)} (*)</span>
                    </div>
                    {/* 运行期间的全部 X (*) */}
                    <div className={`nbd-trow lv1 ${st.all ? 'checked' : ''}`} onClick={() => setAll(ot.kind, !st.all)}>
                      <span className="nbd-indent" />
                      <input type="checkbox" checked={st.all} readOnly />
                      <Icon name={ot.icon} size={13} color={ot.color} />
                      <span className="nbd-tlabel">{t('运行期间的全部{name}', { name: t(ot.labelKey) })} (*)</span>
                    </div>
                    {/* 自定义 (n/total) */}
                    <div className="nbd-trow lv2" onClick={() => setExpanded(ot.kind)}>
                      <span className={`nbd-caret-icon ${st.expanded ? 'open' : ''}`}></span>
                      <input type="checkbox" checked={cnt > 0 && cnt === st.available.length && st.available.length > 0}
                        ref={el => { if (el) el.indeterminate = cnt > 0 && cnt < st.available.length }}
                        onChange={e => { e.stopPropagation(); customAll(ot.kind, (e.target as HTMLInputElement).checked) }}
                        onClick={e => e.stopPropagation()} />
                      <Icon name={ot.icon} size={13} color={ot.color} />
                      <span className="nbd-tlabel">{t('自定义')} ({cnt}/{st.available.length})</span>
                    </div>
                    {/* 自定义展开：逐个对象勾选 */}
                    {st.expanded && <div className="nbd-sub">
                      {st.available.length === 0 && <div className="nbd-sub-empty">{t('（无）')}</div>}
                      {st.available.map(n => <div key={n} className={`nbd-trow lv3 ${st.names.includes(n) ? 'checked' : ''}`}
                        onClick={() => toggleName(ot.kind, n)}>
                        <span className="nbd-indent" />
                        <input type="checkbox" checked={st.names.includes(n)} readOnly />
                        <Icon name={ot.icon} size={12} color={ot.color} />
                        <span className="nbd-tlabel mono">{n}</span>
                      </div>)}
                    </div>}
                  </div>
                })}
              </div>
            </fieldset>
            <div className="nbd-obj-btns">
              <button className="nbd-btn" onClick={selectAll}>{t('全选')}</button>
              <button className="nbd-btn" onClick={clearAll}>{t('取消全选')}</button>
            </div>
          </>}

          {tab === 'advanced' && <>
            <label className="nbd-check"><input type="checkbox" checked={lockAll} onChange={e => setLockAll(e.target.checked)} /> {t('锁定全部表')}</label>
            <label className="nbd-check"><input type="checkbox" checked={singleTx} onChange={e => setSingleTx(e.target.checked)} /> {t('使用单一事务（只限 InnoDB）')}</label>
            <label className="nbd-check"><input type="checkbox" checked={useFileName} onChange={e => setUseFileName(e.target.checked)} /> {t('使用指定文件名')}</label>
            <input className="nbd-input" style={{ marginLeft: 22 }} value={fileName} disabled={!useFileName}
              onChange={e => setFileName(e.target.value)} placeholder={t('例如 20261116092958.nb3')} />
            <div className="nbd-hint" style={{ marginLeft: 22 }}>{t('不写扩展名时自动补 .nb3；只有写 .sql 才会导出成纯 SQL 脚本。')}</div>
            <label className="nbd-check"><input type="checkbox" checked={physical} onChange={e => setPhysical(e.target.checked)} /> {t('物理备份（原生工具）')}</label>
            {physical && <>
              <div className="nbd-hint" style={{ marginLeft: 22 }}>
                {toolFor()
                  ? (tools ? (toolFor()![1] ? t('已检测到 {tool}', { tool: toolFor()![0] }) : t('未检测到 {tool}，请安装并加入 PATH，或改回逻辑备份', { tool: toolFor()![0] })) : t('正在检测本机工具…'))
                  : t('该数据库类型不支持物理备份，请改回逻辑备份')}
              </div>
              <div className="nbd-hint" style={{ marginLeft: 22 }}>{t('物理备份文件不能在本工具内直接还原，可用原生工具恢复；逻辑备份（默认）仍可在「还原备份」中使用。')}</div>
              {conn?.type === 'mssql' && <input className="nbd-input" style={{ marginLeft: 22 }} value={serverPath}
                onChange={e => setServerPath(e.target.value)} placeholder={t('服务端可写路径，例如 D:\\backup\\demo.bak')} />}
            </>}
          </>}

          {tab === 'log' && <>
            <div className="nbd-kv"><span className="k">{t('对象')}</span><span className="v">{objTotal}</span></div>
            <div className="nbd-kv"><span className="k">{t('已处理对象')}</span><span className="v">{progress?.current ?? '-'}</span></div>
            <div className="nbd-kv"><span className="k">{t('已处理记录')}</span><span className="v">{progress?.rows != null ? progress.rows.toLocaleString() : '-'}</span></div>
            <div className="nbd-kv"><span className="k">{t('时间')}</span><span className="v">{elapsed()}</span></div>
            <pre className="nbd-log" ref={logRef}>{logs.join('\n')}</pre>
            {err && <div className="nbd-err">{err}{errDetail && errDetail !== err && <div className="msg-detail" title={errDetail}>{errDetail}</div>}</div>}
            <div className="nbd-progress"><div className="nbd-progress-fill" style={{ width: `${pct}%` }} /></div>
          </>}
        </div>

        <div className="nbd-foot">
          <SaveSplit disabled={running} onSave={saveProfile} onClear={clearProfile} savedLabel={t('保存为默认配置')} />
          <div style={{ flex: 1 }} />
          {running ? <>
            <button className="nbd-btn wide" disabled={!jobId} title={!jobId ? t('物理备份不支持暂停/停止，请等待完成') : undefined} onClick={() => void doPause()}>{paused ? t('继续') : t('暂停')}</button>
            <AsyncButton className="nbd-btn wide" busy={stopped} busyLabel={t('停止中')} disabled={!jobId} onClick={() => doStop()}>{t('停止')}</AsyncButton>
          </> : <>
            <AsyncButton className="nbd-btn wide primary" busyLabel={t('启动中…')} onClick={() => startBackup()}>{t('备份')}</AsyncButton>
            <button className="nbd-btn wide" onClick={onClose}>{t('关闭')}</button>
          </>}
        </div>
      </div>
    </div>
  )
}
