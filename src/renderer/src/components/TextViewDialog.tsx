import React from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { copyToClipboard } from '../utils/clipboard'

/**
 * 只读文本窗口 —— 用于「打印预览」等只需要展示结果的场景。
 * 支持一键复制全部内容。
 */
export function TextViewDialog({ title, text, onClose, openLabel, onOpen }: {
  title: string; text: string; onClose: () => void; openLabel?: string; onOpen?: () => void
}) {
  const { t } = useI18n()
  useEscClose(onClose)
  const { toast } = useStore(useShallow(s => ({ toast: s.toast })))
  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal text-modal" style={{ width: 720, maxWidth: '92vw' }}>
      <div className="modal-head">
        <Icon name="book" size={17} color="var(--accent-ink)" /> {title}
        <div className="spacer" />
        <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
      </div>
      <div className="modal-body">
        <pre className="text-view">{text || t('（无内容）')}</pre>
      </div>
      <div className="modal-foot">
        {onOpen && <button className="btn" onClick={onOpen}><Icon name="play" size={13} /> {openLabel || t('打开')}</button>}
        <button className="btn ghost" onClick={() => void copyToClipboard(text, t('已复制到剪贴板'))}>
          <Icon name="copy" size={13} /> {t('复制全部')}
        </button>
        <div className="spacer" />
        <button className="btn primary" onClick={onClose}>{t('关闭')}</button>
      </div>
    </div>
  </div>
}
