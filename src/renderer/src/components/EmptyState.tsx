import React from 'react'
import { Icon } from './Icon'

/**
 * 空状态三段式（UX-21）：图标 + 一句原因 + 一个下一步动作。
 * action 可省略（确实无事可做时只给原因），但优先给动作：
 * 空表→新建行/导入、无匹配→清除筛选、无连接→新建连接。
 */
export function EmptyState({ icon = 'info', title, hint, actionLabel, onAction, compact, className = '' }: {
  icon?: string
  title: React.ReactNode
  hint?: React.ReactNode
  actionLabel?: React.ReactNode
  onAction?: () => void
  compact?: boolean
  className?: string
}) {
  return (
    <div className={`empty-next ${compact ? 'compact' : ''} ${className}`} role="status">
      <Icon name={icon} size={compact ? 20 : 30} color="var(--fg-3)" />
      <div className="en-title">{title}</div>
      {hint && <div className="en-hint">{hint}</div>}
      {actionLabel && onAction && (
        <button type="button" className="btn en-action" onClick={onAction}>{actionLabel}</button>
      )}
    </div>
  )
}
