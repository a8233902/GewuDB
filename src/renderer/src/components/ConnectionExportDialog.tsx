import { useMemo, useState } from 'react'
import { Icon, DbTypeIcon, dbLabel } from './Icon'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { ConnectionConfig } from '@shared/types'

/**
 * 导出前的连接选择：
 * 先勾选要导出的连接，再选保存位置；默认全选，可按分组/名称搜索。
 */
export function ConnectionExportDialog({ connections, onClose, onConfirm }: {
  connections: ConnectionConfig[]
  onClose: () => void
  onConfirm: (ids: string[], exportPassword: string) => void
}) {
  const { t } = useI18n()
  useEscClose(onClose)
  const [q, setQ] = useState('')
  const [picked, setPicked] = useState<string[]>(() => connections.map(c => c.id))
  const [exportPassword, setExportPassword] = useState('')

  const list = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return connections.filter(c => !kw
      || c.name.toLowerCase().includes(kw)
      || (c.group || '').toLowerCase().includes(kw)
      || (c.host || '').toLowerCase().includes(kw))
  }, [connections, q])

  const allPicked = list.length > 0 && list.every(c => picked.includes(c.id))
  const toggle = (id: string) => setPicked(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id])
  const toggleAll = () => {
    if (allPicked) setPicked(p => p.filter(id => !list.some(c => c.id === id)))
    else setPicked(p => [...new Set([...p, ...list.map(c => c.id)])])
  }

  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal picker-modal">
      <div className="modal-head">
        <Icon name="upload" size={16} color="var(--accent-ink)" /> {t('导出连接配置')}
        <div className="spacer" />
        <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
      </div>
      <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div className="picker-search">
          <Icon name="search" size={13} color="var(--fg-3)" />
          <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('搜索连接、分组或主机…')} />
        </div>

        <div className="picker-head">
          <label className="picker-check">
            <input type="checkbox" checked={allPicked} onChange={toggleAll} />
            <span>{t('全选')}</span>
          </label>
          <div className="spacer" />
          <span className="picker-count">{t('已选 {n} / {m}', { n: picked.length, m: connections.length })}</span>
        </div>

        <div className="picker-list">
          {list.length === 0 && <div className="picker-empty">{t('没有匹配的连接')}</div>}
          {list.map(c => {
            const on = picked.includes(c.id)
            return <div key={c.id} className={`picker-row ${on ? 'on' : ''}`} onClick={() => toggle(c.id)}>
              <input type="checkbox" checked={on} onChange={() => toggle(c.id)} onClick={e => e.stopPropagation()} />
              <span className="picker-color" style={{ background: c.color || 'var(--line-strong)' }} />
              <DbTypeIcon type={c.type} size={17} connected={false} />
              <span className="picker-name" title={c.name}>{c.name}</span>
              {c.group && <span className="picker-group">{c.group}</span>}
              <span className="picker-host" title={`${c.host}:${c.port}`}>{dbLabel[c.type] || c.type} · {c.host}:{c.port}</span>
            </div>
          })}
        </div>

        <div className="field" style={{ marginTop: 10 }}>
          <label>{t('导出密码（留空则不含连接密码）')}</label>
          <input className="input" type="password" value={exportPassword} onChange={e => setExportPassword(e.target.value)} autoComplete="new-password" />
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn primary" disabled={!picked.length} onClick={() => onConfirm(picked, exportPassword)}>
          <Icon name="upload" size={13} /> {t('导出 {n} 个连接', { n: picked.length })}
        </button>
        <button className="btn" onClick={onClose}>{t('取消')}</button>
      </div>
    </div>
  </div>
}
