import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

export type MenuItem =
  | { kind: 'sep' }
  | {
      id: string
      label: string
      /** 副标题：区分同名近义入口（UX-24 导出四路） */
      hint?: string
      shortcut?: string
      disabled?: boolean
      checked?: boolean
      kind?: 'item'
      /** 前置颜色圆点 */
      dot?: string
      /** 子菜单（悬停展开 ▶），支持一层 */
      children?: MenuItem[]
      onClick?: () => void
    }

export type MenuDef = { id: string; label: string; mnemonic: string; items: MenuItem[] }

/**
 * 桌面应用传统菜单栏：文件 / 编辑 / 查看 / 查询 / 格式 / 收藏夹 / 工具 / 窗口 / 帮助
 * - 点击展开，悬停切换，点击外部或 Esc 关闭
 * - Alt+F 等助记符；支持一层子菜单（▶）
 */
export function MenuBar({ menus, onCommand, initialOpen }: { menus: MenuDef[]; onCommand: (id: string) => void; initialOpen?: string | null }) {
  const [open, setOpen] = useState<string | null>(initialOpen || null)
  const [sub, setSub] = useState<{ items: MenuItem[]; left: number; top: number } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)
  const subTimer = useRef<number | null>(null)

  const cancelSub = () => { if (subTimer.current) { window.clearTimeout(subTimer.current); subTimer.current = null } }
  const scheduleSubClose = () => {
    cancelSub()
    subTimer.current = window.setTimeout(() => { setSub(null); subTimer.current = null }, 160)
  }

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || subRef.current?.contains(t)) return
      setOpen(null); setSub(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(null); setSub(null); return }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const hit = menus.find(m => m.mnemonic.toLowerCase() === e.key.toLowerCase())
        if (hit) { e.preventDefault(); setOpen(prev => prev === hit.id ? null : hit.id); setSub(null) }
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
      cancelSub()
    }
  }, [menus])

  // 子菜单超出视口时贴边
  useLayoutEffect(() => {
    if (!sub) return
    const el = subRef.current
    if (!el) return
    const w = el.offsetWidth, h = el.offsetHeight
    let { left, top } = sub
    if (left + w + 6 > window.innerWidth) left = Math.max(6, left - w - 176)
    if (top + h + 6 > window.innerHeight) top = Math.max(6, window.innerHeight - h - 6)
    if (left !== sub.left || top !== sub.top) setSub({ ...sub, left, top })
  }, [sub])

  const openSub = (e: React.MouseEvent, items: MenuItem[]) => {
    cancelSub()
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setSub({ items, left: r.right + 2, top: r.top - 4 })
  }

  const runItem = (it: Extract<MenuItem, { id: string }>) => {
    if (it.disabled) return
    if (it.children?.length) return // 有子菜单的项不执行动作
    setOpen(null); setSub(null)
    if (it.onClick) it.onClick(); else onCommand(it.id)
  }

  const renderItem = (it: MenuItem, key: React.Key, inSub = false) => {
    if (it.kind === 'sep') return <div className="menu-sep" key={key} />
    const hasSub = !!it.children?.length
    return <button key={key}
      className={`menu-item ${hasSub ? 'has-sub' : ''} ${it.hint ? 'has-hint' : ''} ${inSub && it.checked ? 'checked' : ''}`}
      title={it.hint ? `${it.label} — ${it.hint}` : it.label}
      disabled={it.disabled}
      onMouseEnter={e => { cancelSub(); if (hasSub) openSub(e, it.children!); else if (inSub) setSub(s => s) }}
      onClick={e => { if (hasSub) { openSub(e, it.children!); return } runItem(it) }}>
      <span className="mi-check">{it.checked ? <Icon name="check" size={12} /> : ''}</span>
      {it.dot ? <span className="ci-dot" style={{ background: it.dot, marginRight: 6 }} /> : null}
      <span className="mi-text"><span className="mi-label">{it.label}</span>{it.hint && <span className="mi-hint">{it.hint}</span>}</span>
      {it.shortcut && <span className="mi-shortcut">{it.shortcut}</span>}
      {hasSub && <span className="mi-arrow"><Icon name="chevron" size={11} /></span>}
    </button>
  }

  return <div className="menubar" ref={ref}>
    {menus.map(menu => <div className="menu-root" key={menu.id}
      onMouseEnter={() => { if (open && open !== menu.id) { setOpen(menu.id); setSub(null) } }}>
      <button className={`menu-top ${open === menu.id ? 'open' : ''}`}
        onClick={() => { setOpen(prev => prev === menu.id ? null : menu.id); setSub(null) }}>
        {menu.label}
      </button>
      {open === menu.id && <div className="menu-dropdown" onMouseLeave={scheduleSubClose}>
        {menu.items.map((it, i) => renderItem(it, `m-${i}`))}
      </div>}
    </div>)}
    {sub && <div ref={subRef} className="menu-dropdown context-submenu" style={{ position: 'fixed', left: sub.left, top: sub.top, display: 'block' }}
      onMouseEnter={cancelSub} onMouseLeave={scheduleSubClose}>
      {sub.items.map((it, i) => renderItem(it, `s-${i}`, true))}
    </div>}
  </div>
}
