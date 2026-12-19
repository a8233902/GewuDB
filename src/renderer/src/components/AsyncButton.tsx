import React, { useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'

/**
 * 统一忙碌态按钮（UX-20）：busy → spinner + 忙碌文案 + 禁用 + aria-busy，
 * 且内部防重复——onClick 返回 Promise 时自动进入忙碌态，慢网络下连点
 * 也只执行一次（不依赖调用方自己维护 busy 状态）。
 * 调用方已有 busy 状态时传 busy/busyLabel 即可，行为一致。
 */
export function AsyncButton({
  busy, busyLabel, icon, iconSize = 13, iconColor, className = 'btn', disabled,
  onClick, children, title, style, type = 'button'
}: {
  busy?: boolean
  /** 忙碌时文案，如「保存中…」；缺省用「处理中…」 */
  busyLabel?: React.ReactNode
  icon?: string
  iconSize?: number
  iconColor?: string
  className?: string
  disabled?: boolean
  onClick?: (e: React.MouseEvent) => void | Promise<unknown>
  children: React.ReactNode
  title?: string
  style?: React.CSSProperties
  type?: 'button' | 'submit'
}) {
  const { t } = useI18n()
  const [innerBusy, setInnerBusy] = useState(false)
  const runningRef = useRef(false)
  const isBusy = !!busy || innerBusy

  const handle = async (e: React.MouseEvent) => {
    if (isBusy || runningRef.current || disabled) return
    const r = onClick?.(e)
    if (r && typeof (r as Promise<unknown>).then === 'function') {
      runningRef.current = true
      setInnerBusy(true)
      try { await r } catch { /* 错误由调用方提示，这里只收忙碌态 */ }
      finally { runningRef.current = false; setInnerBusy(false) }
    }
  }

  return (
    <button type={type} className={`${className}${isBusy ? ' is-busy' : ''}`}
      disabled={disabled || isBusy} aria-busy={isBusy || undefined}
      title={title} style={style} onClick={e => void handle(e)}>
      {isBusy
        ? <><span className="spinner" aria-hidden /> {busyLabel ?? t('处理中…')}</>
        : <>{icon && <Icon name={icon} size={iconSize} color={iconColor} />} {children}</>}
    </button>
  )
}
