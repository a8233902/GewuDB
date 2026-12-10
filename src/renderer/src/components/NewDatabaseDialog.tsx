import React, { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'

/**
 * 新建数据库（Navicat 风格）：名称 + 字符集 / 排序规则。
 * MySQL / MariaDB 会带上 CREATE DATABASE 的 CHARACTER SET / COLLATE 子句；
 * 其他数据库类型只填名称，并给出明确说明。
 */
export function NewDatabaseDialog({ connId, onClose, onCreated }: {
  connId: string
  onClose: () => void
  onCreated: (message: string, name: string) => void
}) {
  const { t, m } = useI18n()
  const [name, setName] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [charset, setCharset] = useState('')
  const [collation, setCollation] = useState('')
  const [charsets, setCharsets] = useState<string[]>([])
  const [collations, setCollations] = useState<Record<string, string[]>>({})
  const [err, setErr] = useState('')
  const [note, setNote] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let alive = true
    void window.api.object.charsetOptions(connId).then(r => {
      if (!alive) return
      setLoading(false)
      if (!r.ok) { setNote(`${m(r.message)} · ${t('仅支持指定数据库名称')}`); return }
      const all = r.collations || {}
      const cs = r.charset || ''
      setCharsets(r.charsets || [])
      setCollations(all)
      setCharset(cs)
      setCollation(r.collation && (all[cs] || []).includes(r.collation) ? r.collation : (all[cs] || [])[0] || '')
    }).catch((e: any) => {
      if (!alive) return
      setLoading(false)
      setNote(m(e?.message || String(e)))
    })
    inputRef.current?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey, true)
    return () => { alive = false; window.removeEventListener('keydown', onKey, true) }
  }, [connId])

  const create = async () => {
    const db = name.trim()
    if (!db || saving) return
    setSaving(true)
    setErr('')
    try {
      const r = await window.api.object.createDatabase(connId, db, charset || undefined, collation || undefined)
      if (r.ok) onCreated(r.message, db)
      else setErr(m(r.message))
    } catch (e: any) { setErr(m(e?.message || String(e))) }
    finally { setSaving(false) }
  }

  const labelStyle: React.CSSProperties = { fontSize: 12, color: 'var(--fg-2)', margin: '10px 0 4px' }

  return (
    <div className="overlay">
      <div className="modal input-modal" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void create() } }}>
        <div className="modal-head"><Icon name="database" size={17} color="var(--accent)" /> {t('新建数据库')}
          <div className="spacer" /><button className="btn ghost icon" onClick={onClose}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          {!loading && note && <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 8 }}>{note}</div>}
          {err && <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 8 }}>{err}</div>}
          <div style={labelStyle}>{t('输入新数据库名称')}</div>
          <input ref={inputRef} className="input" value={name} onChange={e => setName(e.target.value)} placeholder={t('输入新数据库名称')} />
          {!loading && charsets.length > 0 && <>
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
          <button className="btn primary" disabled={!name.trim() || saving} onClick={() => void create()}>{t('保存')}</button>
          <button className="btn" onClick={onClose}>{t('取消')}</button>
        </div>
      </div>
    </div>
  )
}
