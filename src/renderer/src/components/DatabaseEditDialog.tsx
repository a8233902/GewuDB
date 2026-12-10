import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'

/**
 * 编辑数据库（Navicat 风格属性页）：读取当前字符集 / 排序规则，
 * 用下拉选择后执行 ALTER DATABASE。仅 MySQL / MariaDB 支持修改。
 */
export function DatabaseEditDialog({ connId, db, onClose, onSaved }: {
  connId: string
  db: string
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const { t, m } = useI18n()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [charset, setCharset] = useState('')
  const [collation, setCollation] = useState('')
  const [charsets, setCharsets] = useState<string[]>([])
  const [collations, setCollations] = useState<Record<string, string[]>>({})
  const [err, setErr] = useState('')

  useEffect(() => {
    let alive = true
    void window.api.object.databaseInfo(connId, db).then(r => {
      if (!alive) return
      setLoading(false)
      if (!r.ok) { setErr(m(r.message)); return }
      const cs = r.charset || ''
      const co = r.collation || ''
      const all = r.collations || {}
      setCharsets(r.charsets || [])
      setCollations(all)
      setCharset(cs)
      setCollation(co && (all[cs] || []).includes(co) ? co : (all[cs] || [])[0] || '')
    }).catch((e: any) => {
      if (!alive) return
      setLoading(false)
      setErr(m(e?.message || String(e)))
    })
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey, true)
    return () => { alive = false; window.removeEventListener('keydown', onKey, true) }
  }, [connId, db])

  const save = async () => {
    if (!charset || !collation || saving) return
    setSaving(true)
    try {
      const r = await window.api.object.alterDatabase(connId, db, charset, collation)
      if (r.ok) onSaved(r.message)
      else setErr(m(r.message))
    } catch (e: any) { setErr(m(e?.message || String(e))) }
    finally { setSaving(false) }
  }

  const labelStyle: React.CSSProperties = { fontSize: 12, color: 'var(--fg-2)', margin: '10px 0 4px' }

  return (
    <div className="overlay">
      <div className="modal input-modal">
        <div className="modal-head"><Icon name="database" size={17} color="var(--accent)" /> {t('数据库属性')} · {db}
          <div className="spacer" /><button className="btn ghost icon" onClick={onClose}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          {loading ? <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>{t('正在读取…')}</div>
            : err ? <div style={{ fontSize: 12, color: 'var(--red)' }}>{err}</div>
              : <>
                <div style={labelStyle}>{t('字符集')}</div>
                <select className="input" value={charset} onChange={e => {
                  const cs = e.target.value
                  setCharset(cs)
                  setCollation((collations[cs] || [])[0] || '')
                }}>
                  {charsets.map(cs => <option key={cs} value={cs}>{cs}</option>)}
                </select>
                <div style={labelStyle}>{t('排序规则')}</div>
                <select className="input" value={collation} onChange={e => setCollation(e.target.value)}>
                  {(collations[charset] || []).map(cs => <option key={cs} value={cs}>{cs}</option>)}
                </select>
              </>}
        </div>
        <div className="modal-foot">
          <button className="btn primary" disabled={loading || !!err || saving || !charset || !collation}
            onClick={() => void save()}>{t('保存')}</button>
          <button className="btn" onClick={onClose}>{t('取消')}</button>
        </div>
      </div>
    </div>
  )
}
