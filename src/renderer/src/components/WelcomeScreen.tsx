import React, { useEffect, useState } from 'react'
import { Icon, DbTypeIcon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import type { ConnectionConfig, HistoryEntry } from '@shared/types'

/**
 * 启动首页：
 * 统计卡 → 快速开始 + 常用操作 → 历史查询 → 版本信息。
 *
 * 启动时不再默认铺一个空的「对象」标签，没有打开任何标签时主区域就是这里；
 * 左侧点分类/表时才创建「对象」标签（先看到工作台，再进入具体对象）。
 */

const TYPE_LABEL: Record<string, string> = {
  mysql: 'MySQL', mariadb: 'MariaDB', mssql: 'SQL Server',
  postgres: 'PostgreSQL', mongodb: 'MongoDB', sqlite: 'SQLite'
}

/** 历史 SQL 压成一行做标题（去掉注释与多余空白） */
function sqlTitle(sql: string): string {
  const one = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*--.*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return one.length > 92 ? one.slice(0, 92) + '…' : one || '（空 SQL）'
}

function fmtTime(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function WelcomeScreen({
  onNewConnection, onNewQuery, onOpenConnection, onOpenHistory, onOpenSettings, onOpenSql
}: {
  onNewConnection: () => void
  onNewQuery: () => void
  onOpenConnection: (c: ConnectionConfig) => void
  onOpenHistory: () => void
  onOpenSettings: () => void
  onOpenSql: (h: HistoryEntry) => void
}) {
  const { t } = useI18n()
  const { connections, connectedIds } = useStore(useShallow(s => ({ connections: s.connections, connectedIds: s.connectedIds })))
  const [history, setHistory] = useState<HistoryEntry[] | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const h = await window.api.query.history(5)
        if (alive) setHistory(Array.isArray(h) ? h : [])
      } catch {
        if (alive) setHistory([])
      }
    })()
    return () => { alive = false }
  }, [])

  const recent = [...connections]
    .sort((a, b) => (b.lastUsedAt || b.createdAt) - (a.lastUsedAt || a.createdAt))
    .slice(0, 5)
  const types = new Set(connections.map(c => c.type)).size
  const connName = (id: string) => connections.find(c => c.id === id)?.name || ''

  return <div className="welcome">
    <div className="wc-inner">
      <div className="wc-stats">
        <div className="wc-stat">
          <div className="wc-stat-label"><Icon name="database" size={13} /> {t('连接')}</div>
          <div className="wc-stat-num">{connections.length}</div>
        </div>
        <div className="wc-stat">
          <div className="wc-stat-label"><Icon name="shield" size={13} /> {t('已连接')}</div>
          <div className="wc-stat-num">{connectedIds.length}</div>
        </div>
        <div className="wc-stat">
          <div className="wc-stat-label"><Icon name="sparkles" size={13} /> {t('数据库类型')}</div>
          <div className="wc-stat-num">{types}</div>
        </div>
      </div>

      <div className="wc-grid">
        <section className="wc-card">
          <div className="wc-card-head">{t('快速开始')}</div>
          {recent.length > 0
            ? <div className="wc-list">
              {recent.map(c => <button key={c.id} type="button" className="wc-conn" onClick={() => onOpenConnection(c)}
                title={t('连接到 {name}', { name: c.name })}>
                <DbTypeIcon type={c.type} size={17} connected={connectedIds.includes(c.id)} />
                <span className="wc-color" style={{ backgroundColor: c.color || 'var(--fg-3)' }} />
                <span className="wc-conn-text">
                  <span className="wc-conn-name">{c.name}</span>
                  <span className="wc-conn-sub">{TYPE_LABEL[c.type] || c.type}{c.host ? ` · ${c.host}${c.port ? ':' + c.port : ''}` : ''}</span>
                </span>
                <Icon name="plusCircle" size={15} color="var(--fg-3)" />
              </button>)}
            </div>
            : <div className="wc-empty">{t('还没有连接，先新建一个吧。')}</div>}
        </section>

        <section className="wc-card">
          <div className="wc-card-head">{t('常用操作')}</div>
          <div className="wc-actions">
            <button type="button" className="wc-action" onClick={onNewConnection}><Icon name="plus" size={14} /> {t('新建连接')}</button>
            <button type="button" className="wc-action" onClick={onNewQuery} disabled={!connections.length}><Icon name="query" size={14} /> {t('新建查询')}</button>
            <button type="button" className="wc-action" onClick={onOpenHistory}><Icon name="history" size={14} /> {t('历史日志')}</button>
            <button type="button" className="wc-action" onClick={onOpenSettings}><Icon name="settings" size={14} /> {t('选项')}</button>
            <div className="wc-tip"><Icon name="search" size={12} /> {t('也可以在左侧展开连接，右键数据库或表查看更多操作。')}</div>
          </div>
        </section>
      </div>

      <section className="wc-card">
        <div className="wc-card-head"><Icon name="history" size={14} /> {t('查询历史')}</div>
        {history && history.length > 0
          ? <div className="wc-list">
            {history.map(h => <button key={h.id} type="button" className="wc-hist" onClick={() => onOpenSql(h)} title={h.sql}>
              <Icon name="history" size={14} color="var(--fg-3)" />
              <span className="wc-conn-text">
                <span className="wc-conn-name">{sqlTitle(h.sql)}</span>
                <span className="wc-conn-sub">{h.connName || connName(h.connId)} · {fmtTime(h.at)}{h.error ? ' · ' + t('失败') : ''}</span>
              </span>
              <span className="wc-hist-time">{h.durationMs != null ? `${h.durationMs} ms` : ''}</span>
            </button>)}
          </div>
          : <div className="wc-empty">{history === null ? t('加载中…') : t('暂无 SQL 记录')}</div>}
      </section>
    </div>
  </div>
}
