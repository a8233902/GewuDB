import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { BUSY_OVERLAY_DELAY_MS, formatBusyElapsedSeconds, shouldShowBusyOverlay } from '@shared/busyOverlay'

/**
 * 慢加载中央浮层（参考 DBX DataGridBusyOverlay）：
 * 结果区中央半透明遮罩 + 胶囊（spinner + 已耗时 x.xs + 红色「停止执行」）。
 * 短加载不过阈值不显示（不闪）；停止真正取消当前执行/取页（由调用方接线）；
 * active 变 false 立即消失不残留。每个标签各自挂载，天然多标签隔离。
 * 父容器需 position:relative，浮层 absolute inset-0 只盖结果区不盖编辑器/工具栏。
 */
export function BusyOverlay({ active, onCancel, cancelling = false, label }: {
  active: boolean
  /** 停止回调；不传则不显示停止按钮（不可取消的加载只显示耗时胶囊） */
  onCancel?: () => void
  /** 停止中：按钮置灰显示「停止中」，防重复点 */
  cancelling?: boolean
  /** 胶囊里的进度文案（如「正在应用修改 3/30」）；不传则只显示 spinner + 耗时 */
  label?: string
}) {
  const { t } = useI18n()
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedAtRef = useRef(0)

  useEffect(() => {
    if (!active) {
      startedAtRef.current = 0
      setElapsedMs(0)
      return
    }
    // 本次忙碌的起点：active 由 false 变 true 时记一次，
    // 执行→取页等连续忙碌不重置（耗时是这一整段等待）
    if (!startedAtRef.current) startedAtRef.current = Date.now()
    const tick = () => setElapsedMs(Date.now() - startedAtRef.current)
    tick()
    // 100ms 一跳足够一位小数秒显示；DBX 用 rAF，这里省电且不抢渲染
    const timer = window.setInterval(tick, 100)
    return () => window.clearInterval(timer)
  }, [active])

  if (!shouldShowBusyOverlay(active, elapsedMs)) return null
  return (
    <div className="busy-overlay" role="status" aria-live="polite"
      aria-label={label
        ? `${label}，${t('已耗时 {s} 秒', { s: formatBusyElapsedSeconds(elapsedMs) })}`
        : t('加载中，已耗时 {s} 秒', { s: formatBusyElapsedSeconds(elapsedMs) })}>
      <div className="busy-pill">
        <span className="spinner" />
        {label && <span className="busy-label">{label}</span>}
        <span className="busy-elapsed">{formatBusyElapsedSeconds(elapsedMs)}s</span>
        {onCancel && (
          <button type="button" className="busy-stop" disabled={cancelling} onClick={onCancel}>
            {cancelling
              ? <><span className="spinner busy-stop-spinner" />{t('停止中')}</>
              : <><Icon name="stop" size={12} />{t('停止执行')}</>}
          </button>
        )}
      </div>
    </div>
  )
}

export { BUSY_OVERLAY_DELAY_MS }
