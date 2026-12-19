import React, { useEffect, useState } from 'react'
import type { JobProgress } from '@shared/types'
import { Icon } from './Icon'
import { AsyncButton } from './AsyncButton'
import { useI18n } from '../i18n'

/**
 * 转储 SQL 文件的进度窗（UX-19）：进度条 + 当前对象 + 行数/时间，
 * 运行中可「停止」（真正取消作业）或「后台运行」（关窗后状态栏胶囊回访）；
 * 结束（完成/失败/已停止）后显示结论与「关闭」。
 */
export function DumpProgressDialog({ info, progress, stopping, onStop, onBackground, onClose }: {
  info: { name: string; db: string; target: string }
  progress: JobProgress | null
  stopping?: boolean
  onStop?: () => void | Promise<void>
  onBackground?: () => void
  onClose?: () => void
}) {
  const { t, m, friendly } = useI18n()
  const [, setTick] = useState(0)
  const done = !!progress?.done
  // 运行中每秒刷新已用时间（此前只在进度推送时才动，挂死时看不出）
  useEffect(() => {
    if (done) return
    const iv = setInterval(() => setTick(v => v + 1), 1000)
    return () => clearInterval(iv)
  }, [done])
  const pct = progress?.total ? Math.min(100, Math.round((progress.current / progress.total) * 100)) : done ? 100 : 0
  const secs = progress?.startedAt ? Math.max(0, Math.floor((Date.now() - progress.startedAt) / 1000)) : 0
  const time = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
  const err = progress?.error ? friendly(progress.error) : null
  return (
    <div className="overlay">
      <div className="modal" style={{ width: 520, maxWidth: '92vw' }} role="dialog" aria-label={t('转储 SQL 文件')}>
        <div className="modal-head"><Icon name="download" size={17} color="var(--accent-ink)" /> {t('转储 SQL 文件')}</div>
        <div className="modal-body">
          <div style={{ fontSize: 12.5, lineHeight: 1.9, color: 'var(--fg-2)', marginBottom: 12 }}>
            <div>{t('服务器')}：{info.name}</div>
            <div>{t('数据库')}：{info.db}</div>
            <div title={info.target}>{t('转储到')}：{info.target}</div>
          </div>
          <div className="progress-bar"><div className="fill" style={{ width: `${pct}%`, background: err ? 'var(--red)' : undefined }} /></div>
          <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--fg-3)' }}>
            {progress ? `${pct}% · ${m(progress.phase)}` : t('正在准备…')}
            {stopping && !done ? ` · ${t('停止中')}` : ''}
          </div>
          {progress?.message && <div style={{ marginTop: 4, fontSize: 12.5, color: 'var(--fg-2)' }}>{m(progress.message)}</div>}
          {err && <div className="msg err" style={{ marginTop: 10 }}>{err.summary}
            {err.known && err.detail !== err.summary && <div className="msg-detail" title={err.detail}>{err.detail}</div>}
          </div>}
          <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--fg-3)' }}>
            {t('已处理')}：{progress?.current ?? 0} / {progress?.total ?? 0}
            {progress?.rows ? ` · ${t('数据行数')}：${progress.rows.toLocaleString()}` : ''}
            {progress?.startedAt ? ` · ${t('时间')}：${time}` : ''}
          </div>
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          {!done && onBackground && <button className="btn" onClick={onBackground}>{t('后台运行')}</button>}
          {!done && onStop && (
            <AsyncButton icon="stop" busy={stopping} busyLabel={t('停止中')} onClick={onStop}>{t('停止')}</AsyncButton>
          )}
          {done && onClose && <button className="btn primary" onClick={onClose}>{t('关闭')}</button>}
        </div>
      </div>
    </div>
  )
}
