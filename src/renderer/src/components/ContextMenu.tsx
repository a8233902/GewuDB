import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'

export type ContextMenuItem =
  | { kind: 'sep' }
  | {
      id: string
      label: string
      /** 副标题：区分同名近义入口（UX-24 导出四路） */
      hint?: string
      icon?: string
      shortcut?: string
      danger?: boolean
      checked?: boolean
      disabled?: boolean
      /** 前置颜色圆点（用于「颜色」子菜单） */
      dot?: string
      /** 子菜单项（悬停展开 ▶） */
      children?: ContextMenuItem[]
      onClick?: () => void
    }

type SubState = { items: ContextMenuItem[]; left: number; top: number } | null

/**
 * 通用右键上下文菜单 。
 * 通过 x/y（视口坐标）定位到鼠标位置，自动翻转避免超出窗口边缘。
 * 支持一级子菜单（悬停展开），用于「颜色」等分组。
 */
export function ContextMenu({ x, y, items, onClose, alignRight, anchorRef }: {
  x: number; y: number; items: ContextMenuItem[]; onClose: () => void
  /** 传入锚点右边缘（视口坐标）时，菜单右边缘贴齐该值（用于输入框右侧的下拉按钮） */
  alignRight?: number
  /** 触发菜单的按钮：点它不当作「点外面」（否则 mousedown 先关、click 又开，按钮永远关不掉） */
  anchorRef?: React.RefObject<HTMLElement>
}) {
  const ref = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)
  const sub2Ref = useRef<HTMLDivElement>(null)
  const subCloseTimer = useRef<number | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  // 一级子菜单（如「管理组」）与二级子菜单（如「管理组 → 移动到」）
  const [sub, setSub] = useState<SubState>(null)
  const [sub2, setSub2] = useState<SubState>(null)

  // 延迟关闭子菜单：鼠标从主菜单移向子菜单途中会短暂离开主菜单 DOM，
  // 立即 setSub(null) 会让子菜单闪退。进入相邻菜单时取消关闭。
  const cancelSubClose = () => { if (subCloseTimer.current) { window.clearTimeout(subCloseTimer.current); subCloseTimer.current = null } }
  const scheduleSubClose = () => {
    cancelSubClose()
    subCloseTimer.current = window.setTimeout(() => { setSub(null); setSub2(null); subCloseTimer.current = null }, 180)
  }

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth, h = el.offsetHeight
    const pad = 6
    let left = alignRight != null ? alignRight - w : x
    let top = y
    if (left + w + pad > window.innerWidth) left = Math.max(pad, window.innerWidth - w - pad)
    if (top + h + pad > window.innerHeight) top = Math.max(pad, y - h)
    setPos({ left: Math.max(pad, left), top })
  }, [x, y, alignRight])

  useEffect(() => {
    // 主菜单与子菜单都算「菜单内部」，点击它们不应关闭（否则子菜单项 onClick 永远不触发）
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || subRef.current?.contains(t) || sub2Ref.current?.contains(t)) return
      // 触发按钮自己负责开/关：这里不关，否则 mousedown 关掉、随后的 click 又把它打开
      if (anchorRef?.current?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    // 延迟绑定，避免本次右键的 mouseup 立即关闭
    const t = window.setTimeout(() => document.addEventListener('mousedown', onDown, true), 0)
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(t)
      cancelSubClose()
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [onClose, anchorRef])

  // 悬停带子菜单的项：计算子菜单位置（优先右侧，空间不足翻左侧；垂直方向贴合视口）
  const openSub = (e: React.MouseEvent, children: ContextMenuItem[], level: 1 | 2 = 1) => {
    cancelSubClose()
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const subW = 188
    const subH = children.reduce((n, it) => n + ('kind' in it && it.kind === 'sep' ? 9 : 31), 10)
    let left = rect.right - 2
    if (left + subW + 6 > window.innerWidth) left = Math.max(6, rect.left - subW + 2)
    let top = rect.top - 5
    if (top + subH + 6 > window.innerHeight) top = Math.max(6, window.innerHeight - subH - 6)
    const next = { items: children, left, top }
    if (level === 1) { setSub(next); setSub2(null) }
    else setSub2(next)
  }

  const renderItem = (item: ContextMenuItem, key: React.Key, inSub = false, level: 1 | 2 = 1) => {
    if ('kind' in item && item.kind === 'sep') return <div className="menu-sep" key={key} />
    const it2 = item as Exclude<ContextMenuItem, { kind: 'sep' }>
    const hasSub = !!it2.children?.length
    return (
      <button
        key={key}
        className={`context-item ${it2.danger ? 'danger' : ''} ${it2.disabled ? 'disabled' : ''} ${hasSub ? 'has-sub' : ''} ${it2.hint ? 'has-hint' : ''} ${inSub && it2.checked ? 'checked' : ''}`}
        title={it2.hint ? `${it2.label} — ${it2.hint}` : it2.label}
        disabled={it2.disabled}
        onMouseEnter={e => {
          cancelSubClose()
          // level 表示该项所在层级：主菜单=1（展开一级），一级子菜单=2（展开二级）
          if (hasSub) { openSub(e, it2.children!, level === 1 ? 1 : 2); return }
          // 滑到没有子菜单的项：主菜单里连一级子菜单一起收起（不能等 mouseleave），
          // 子菜单里只收起更深的一层，否则当前子菜单会自己消失、鼠标还在里面
          if (inSub) { setSub2(null); return }
          setSub(null)
          setSub2(null)
        }}
        onClick={() => { if (it2.disabled || hasSub) return; onClose(); it2.onClick?.() }}
      >
        <span className="ci-check">{it2.checked ? <Icon name="check" size={13} /> : null}</span>
        <span className="ci-icon">
          {it2.dot ? <span className="ci-dot" style={{ background: it2.dot }} /> : (it2.icon ? <Icon name={it2.icon} size={14} /> : null)}
        </span>
        <span className="ci-text"><span className="ci-label">{it2.label}</span>{it2.hint && <span className="ci-hint">{it2.hint}</span>}</span>
        {it2.shortcut && <span className="ci-shortcut">{it2.shortcut}</span>}
        {hasSub && <span className="ci-arrow"><Icon name="chevron" size={13} /></span>}
      </button>
    )
  }

  // 必须 Portal 到 body：菜单常挂在工具条等祖先内，祖先若是 container-type 容器
  // （layout containment 成为 fixed 包含块）或 overflow:hidden，菜单会被裁掉/坐标偏移，
  // 表现为按钮点击「没反应」（表数据页导出按钮即此坑）。Portal 后 fixed 以视口为准。
  return createPortal(
    <>
      <div ref={ref} className="context-menu" style={{ left: pos.left, top: pos.top }} onContextMenu={e => e.preventDefault()} onMouseEnter={cancelSubClose} onMouseLeave={scheduleSubClose}>
        {items.map((it, i) => renderItem(it, `m-${i}`))}
      </div>
      {sub && (
        <div ref={subRef} className="context-menu context-submenu" style={{ left: sub.left, top: sub.top }} onContextMenu={e => e.preventDefault()} onMouseEnter={cancelSubClose} onMouseLeave={scheduleSubClose}>
          {sub.items.map((it, i) => renderItem(it, `s-${i}`, true, 2))}
        </div>
      )}
      {sub2 && (
        <div ref={sub2Ref} className="context-menu context-submenu" style={{ left: sub2.left, top: sub2.top }} onContextMenu={e => e.preventDefault()} onMouseEnter={cancelSubClose} onMouseLeave={scheduleSubClose}>
          {sub2.items.map((it, i) => renderItem(it, `s2-${i}`, true, 2))}
        </div>
      )}
    </>,
    document.body
  )
}
