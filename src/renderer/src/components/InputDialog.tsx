import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'

/**
 * 通用输入弹窗 —— 替代 Electron 不支持的 window.prompt。
 * 支持确定/取消、回车提交、Esc 关闭、自动聚焦并选中文本。
 */
export function InputDialog({ title, message, defaultValue = '', placeholder, password, onConfirm, onClose }: {
  title: string
  message?: string
  defaultValue?: string
  placeholder?: string
  password?: boolean
  onConfirm: (value: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  useEscClose(onClose)
  const [value, setValue] = useState(defaultValue)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = inputRef.current
    if (el) { el.focus(); if (defaultValue && !password) el.select() }
  }, [])

  const confirm = () => {
    if (!value.trim()) return
    onConfirm(password ? value : value.trim())
  }

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal input-modal" onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); confirm() }
      }}>
        <div className="modal-head"><Icon name="edit" size={17} color="var(--accent-ink)" /> {title}
          <div className="spacer" /><button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          {message && <div style={{ fontSize: 12.5, color: 'var(--fg-2)', marginBottom: 8 }}>{message}</div>}
          <input ref={inputRef} className="input" type={password ? 'password' : 'text'} value={value} placeholder={placeholder}
            onChange={e => setValue(e.target.value)} />
        </div>
        <div className="modal-foot">
          {/* 左对齐的底部：主操作在前、取消在后 */}
          <button className="btn primary" disabled={!value.trim()} onClick={confirm}>{t('确定')}</button>
          <button className="btn" onClick={onClose}>{t('取消')}</button>
        </div>
      </div>
    </div>
  )
}
