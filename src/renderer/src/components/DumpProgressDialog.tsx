import React from 'react'
import type { JobProgress } from '@shared/types'
import { Icon } from './Icon'
import { useI18n } from '../i18n'

/**
 * 转储 SQL 文件的轻量进度窗（对齐 Navicat：进度条 + 当前对象 + 行数 / 时间，
 * 但不提供「暂停 / 停止」——那是数据传输引擎的窗口，不是转储）。
 */
export function DumpProgressDialog({ info, progress }: {
  info: { name: string; db: string; target: string }
  progress: JobProgress | null
}) {
  const { t, m } = useI18n()
  const pct = progress?.total ? Math.round((progress.current / progress.total) * 100) : 0
  const secs = progress?.startedAt ? Math.max(0, Math.floor((Date.now() - progress.startedAt) / 1000)) : 0
  const time = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
  return (
    <div className="overlay">
      <div className="modal" style={{ width: 520, maxWidth: '92vw' }}>
        <div className="modal-head"><Icon name="save" size={17} color="var(--accent)" /> {t('转储 SQL 文件')}</div>
        <div className="modal-body">
          <div style={{ fontSize: 12, lineHeight: 1.9, color: 'var(--fg-2)', marginBottom: 12 }}>
            <div>{t('服务器')}：{info.name}</div>
            <div>{t('数据库')}：{info.db}</div>
            <div>{t('转储到')}：{info.target}</div>
          </div>
          <div className="progress-bar"><div className="fill" style={{ width: `${pct}%` }} /></div>
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--fg-3)' }}>
            {progress ? `${pct}% · ${m(progress.phase)}` : t('正在准备…')}
          </div>
          {progress?.message && <div style={{ marginTop: 4, fontSize: 12, color: 'var(--fg-2)' }}>{m(progress.message)}</div>}
          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--fg-3)' }}>
            {t('已处理')}：{progress?.current ?? 0} / {progress?.total ?? 0}
            {progress?.rows ? ` · ${t('数据行数')}：${progress.rows.toLocaleString()}` : ''}
            {progress?.startedAt ? ` · ${t('时间')}：${time}` : ''}
          </div>
        </div>
      </div>
    </div>
  )
}
