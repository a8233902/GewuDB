import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'

export interface QueryPickOption {
  value: string
  label: string
  disabled?: boolean
  loading?: boolean
}

/**
 * 查询工具栏目标选择器（连接 / 数据库）。
 * 原生的 <select> 弹层由 Chromium 内部绘制，CSS 改不了滚动条样式，
 * 这里改为自绘 listbox 弹层：宽度与选择器盒子一致，滚动条走全局深色样式。
 */
export function QueryPick({ label, icon, value, options, placeholder, title, onPick }: {
  label: string
  icon: string
  value: string
  options: QueryPickOption[]
  placeholder: string
  title?: string
  onPick: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [pos, setPos] = useState({ left: 0, top: 0, width: 0, above: false })
  const anchorRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const selectedIdx = options.findIndex(o => !o.disabled && o.value === value)
  const picked = selectedIdx >= 0 ? options[selectedIdx] : null
  const display = picked ? picked.label : (value || placeholder)

  const close = (refocus = false) => {
    setOpen(false)
    setActive(-1)
    if (refocus) anchorRef.current?.focus()
  }

  const openMenu = () => {
    const r = anchorRef.current?.getBoundingClientRect()
    if (r) setPos({ left: r.left, top: r.bottom + 2, width: r.width, above: false })
    setActive(selectedIdx)
    setOpen(true)
  }

  const pickAt = (idx: number) => {
    const opt = options[idx]
    if (!opt || opt.disabled) return
    close(true)
    if (opt.value !== value) onPick(opt.value)
  }

  // 测量弹层高度：下方空间不够就翻到盒子上方
  useLayoutEffect(() => {
    if (!open) return
    const a = anchorRef.current
    const m = menuRef.current
    if (!a || !m) return
    const r = a.getBoundingClientRect()
    const h = m.offsetHeight
    const below = window.innerHeight - r.bottom - 8
    const above = r.top - 8
    const flip = !(h <= below || below >= above)
    const top = flip ? Math.max(8, r.top - 2 - h) : r.bottom + 2
    const left = Math.min(r.left, Math.max(8, window.innerWidth - r.width - 8))
    setPos({ left, top, width: r.width, above: flip })
    // 打开时把当前选中项滚到弹层可视区中部（长列表不会停在顶部）
    const selEl = m.querySelector<HTMLElement>('.q-pick-opt.sel')
    if (selEl) {
      const want = selEl.offsetTop - (m.clientHeight - selEl.offsetHeight) / 2
      m.scrollTop = Math.max(0, Math.min(want, m.scrollHeight - m.clientHeight))
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (menuRef.current?.contains(t) || anchorRef.current?.contains(t)) return
      close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close(true)
      }
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return
      close()
    }
    const onResize = () => close()
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  const moveActive = (step: 1 | -1) => {
    if (!options.length) return
    let i = active
    for (let n = 0; n < options.length; n++) {
      i = (i + step + options.length) % options.length
      if (!options[i].disabled) { setActive(i); return }
    }
  }

  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        openMenu()
      }
      return
    }
    const enabled = options.findIndex(o => !o.disabled)
    const lastEnabled = options.map(o => !o.disabled).lastIndexOf(true)
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1) }
    else if (e.key === 'Home') { e.preventDefault(); if (enabled >= 0) setActive(enabled) }
    else if (e.key === 'End') { e.preventDefault(); if (lastEnabled >= 0) setActive(lastEnabled) }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickAt(active) }
    else if (e.key === 'Tab') close()
  }

  return (
    <>
      <div
        ref={anchorRef}
        className={`q-target ${open ? 'open' : ''}`}
        role="combobox"
        tabIndex={0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={title}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onTriggerKey}
      >
        <span className="q-target-label">{label}</span>
        <Icon name={icon} size={12} color="var(--fg-3)" />
        <span className="q-pick-val">{display}</span>
        <span className="q-pick-arrow"><Icon name="chevron" size={11} color="var(--fg-3)" /></span>
      </div>
      {open && createPortal(
        <div ref={menuRef} className={`q-pick-menu ${pos.above ? 'up' : ''}`} role="listbox" aria-label={label}
          style={{ left: pos.left, top: pos.top, width: pos.width }}>
          {options.map((o, i) => (
            <div
              key={`${i}-${o.value}`}
              role="option"
              aria-selected={i === selectedIdx}
              aria-disabled={o.disabled}
              className={`q-pick-opt ${i === selectedIdx ? 'sel' : ''} ${i === active ? 'active' : ''} ${o.disabled ? 'disabled' : ''}`}
              onMouseEnter={() => { if (!o.disabled) setActive(i) }}
              onClick={() => pickAt(i)}
            >
              <span className="qpi-check">
                {o.loading
                  ? <span className="spinner qpi-spin" />
                  : i === selectedIdx ? <Icon name="check" size={13} strokeWidth={2.6} /> : null}
              </span>
              <span className="qpi-label">{o.label}</span>
            </div>
          ))}
        </div>,
        document.body
      )}
    </>
  )
}
