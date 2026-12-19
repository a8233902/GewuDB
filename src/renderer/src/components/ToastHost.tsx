import React from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'

/**
 * 右下角 toast 浮层 —— 与状态栏解耦的主反馈通道（UX-16）。
 * 状态栏被隐藏时提示仍可见；最多堆叠 3 条，错误停留 12s（store 控制），
 * 可手动关闭，错误可一键复制原文。
 * 独立细粒度订阅，toast 变化不连带整棵 App 重渲染。
 */
export function ToastHost() {
  const { t } = useI18n()
  const toasts = useStore(s => s.toasts)
  const dismissToast = useStore(s => s.dismissToast)

  return (
    <div className="toast-stack">
      {toasts.map(x => (
        <div key={x.id} className={`toast-card ${x.kind}`}
          role={x.kind === 'err' ? 'alert' : 'status'}
          aria-live={x.kind === 'err' ? 'assertive' : 'polite'}>
          <span className="toast-icon">
            <Icon name={x.kind === 'ok' ? 'check' : x.kind === 'err' ? 'close' : 'info'} size={13} />
          </span>
          <span className="toast-text" title={x.text}>{x.text}</span>
          {x.kind === 'err' && (
            <button className="toast-act" title={t('复制')} aria-label={t('复制')}
              onClick={() => { void navigator.clipboard?.writeText(x.text).catch(() => {}) }}>
              <Icon name="copy" size={12} />
            </button>
          )}
          <button className="toast-act" title={t('关闭')} aria-label={t('关闭')}
            onClick={() => dismissToast(x.id)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  )
}
