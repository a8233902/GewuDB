import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { AsyncButton } from './AsyncButton'

/**
 * 「保存为」对话框：
 * 查询名 / 保存位置（只读，显示「连接/模式」）/ 连接 / 模式（数据库）/ OK / Cancel。
 * 用于首次保存新查询，以及 Ctrl+Shift+S 另存为。
 */
export function SaveQueryDialog({ defaultName, connId, database, onConfirm, onClose }: {
  defaultName: string
  connId: string
  database: string
  onConfirm: (v: { name: string; connId: string; database: string }) => void | Promise<void>
  onClose: () => void
}) {
  const { t } = useI18n()
  useEscClose(onClose)
  const connections = useStore(s => s.connections)
  const [name, setName] = useState(defaultName)
  const [conn, setConn] = useState(connId || connections[0]?.id || '')
  const [db, setDb] = useState(database)
  const [dbs, setDbs] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const connObj = connections.find(c => c.id === conn)
  const connName = connObj?.name || ''

  useEffect(() => {
    const el = inputRef.current
    if (el) { el.focus(); el.select() }
  }, [])

  // 连接变了就重新取库列表；下拉只列该连接下的库
  useEffect(() => {
    if (!conn) { setDbs([]); return }
    let cancelled = false
    setLoading(true)
    void window.api.meta.databases(conn)
      .then(list => {
        if (cancelled) return
        setDbs(list)
        // 当前模式不在新连接的库里 → 落到第一个库（SQLite 这类无库连接保持空）
        setDb(prev => (prev && list.includes(prev) ? prev : (list[0] || '')))
      })
      .catch(() => { if (!cancelled) setDbs([]) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [conn])

  // 保存位置文案：连接名/模式
  const location = useMemo(() => [connName, db].filter(Boolean).join('/'), [connName, db])

  const confirm = async () => {
    const n = name.trim()
    if (!n || !conn) return
    await onConfirm({ name: n, connId: conn, database: db })
  }

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal saveq-modal" onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); void confirm() }
      }}>
        <div className="modal-head"><Icon name="save" size={16} color="var(--accent-ink)" /> {t('保存为')}
          <div className="spacer" /><button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" size={13} /></button>
        </div>
        <div className="modal-body saveq-body">
          <label className="saveq-row">
            <span className="saveq-label">{t('查询名')}:</span>
            <input ref={inputRef} className="input" value={name} onChange={e => setName(e.target.value)} />
          </label>
          <div className="saveq-row">
            <span className="saveq-label">{t('保存位置')}:</span>
            <span className="saveq-path" title={location}>{location || '—'}</span>
          </div>
          <label className="saveq-row">
            <span className="saveq-label">{t('连接')}:</span>
            <select className="input saveq-pick" value={conn} onChange={e => setConn(e.target.value)}>
              {connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          {/* SQLite / Redis 这类没有「模式」概念 */}
          <label className="saveq-row">
            <span className="saveq-label">{t('模式')}:</span>
            <select className="input saveq-pick" value={db} onChange={e => setDb(e.target.value)} disabled={loading || !dbs.length}>
              {!dbs.length && <option value="">{loading ? t('加载中…') : '—'}</option>}
              {dbs.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        </div>
        <div className="modal-foot saveq-foot">
          <AsyncButton className="btn primary" icon="save" disabled={!name.trim() || !conn} busyLabel={t('保存中…')} onClick={() => confirm()}>{t('确定')}</AsyncButton>
          <button className="btn" onClick={onClose}>{t('取消')}</button>
        </div>
      </div>
    </div>
  )
}
