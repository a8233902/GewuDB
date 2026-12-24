import React, { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'

/**
 * 应用内确认框 —— 替代系统 window.confirm。
 *
 * 版式对齐 确认提示：
 *   标题栏「确认」+ 关闭按钮
 *   正文：蓝色圆形问号 + 提示文案
 *   底部按钮：左对齐（保存 / 不保存 / 取消 这类三选项）
 * 颜色全部走主题变量，深浅色主题都能跟随，不再是系统灰白弹窗。
 */
export type ConfirmButton = {
  id: string
  label: string
  variant?: 'primary' | 'danger' | 'danger-solid'
  /** 回车默认触发的按钮 */
  enter?: boolean
}

export type ConfirmOptions = {
  title?: string
  message: React.ReactNode
  /** 补充说明（灰色小字，例如 SQL 预览、影响条数） */
  detail?: React.ReactNode
  /** 图标：question 蓝色问号（默认）/ warning 橙色感叹号 */
  tone?: 'question' | 'warning'
  buttons?: ConfirmButton[]
  /** 点遮罩 / Esc / 右上角关闭 返回的按钮 id，默认 'cancel' */
  cancelId?: string
}

type Entry = { opts: ConfirmOptions; resolve: (id: string) => void }

/**
 * 宿主注册表挂 globalThis 上而不是模块变量：
 * dev 下 HMR 重新执行本模块时，模块变量会重新初始化为 null，
 * 但已挂载的 ConfirmHost 的 effect 不会重跑，确认框就再也弹不出来，
 * confirmOk 一律按「取消」返回 → 调用方静默 return，表现就是点按钮毫无反应。
 * 全局注册表各模块实例共享，热更新后依然能弹框。
 */
const CONFIRM_REG: { push: ((e: Entry) => void) | null } =
  ((globalThis as any).__gewudbConfirmReg ??= { push: null })

/** 弹出应用内确认框，resolve 为被点击按钮的 id（取消类按钮返回 cancelId） */
export function confirmAction(opts: ConfirmOptions | string): Promise<string> {
  const o: ConfirmOptions = typeof opts === 'string' ? { message: opts } : opts
  return new Promise<string>(resolve => {
    if (CONFIRM_REG.push) CONFIRM_REG.push({ opts: o, resolve })
    else resolve(o.cancelId || 'cancel')
  })
}

/** 便捷判断：确认返回 true */
export async function confirmOk(opts: ConfirmOptions | string): Promise<boolean> {
  const id = await confirmAction(opts)
  return id === 'ok'
}

export function ConfirmHost() {
  const { t } = useI18n()
  const [queue, setQueue] = useState<Entry[]>([])
  const enterRef = useRef<HTMLButtonElement>(null)
  const cur = queue[0]
  const curRef = useRef(cur)
  curRef.current = cur

  const o = cur?.opts
  // 危险确认（warning 语气或带 danger 按钮）：确定按钮红色实心，
  // 默认焦点与回车都落在「取消」上——弹窗出现时正敲回车/打字也不会误删。
  // 非危险确认（保存更改等）保持原样：主按钮默认聚焦、回车触发。
  const danger = o?.tone === 'warning' || !!o?.buttons?.some(b => b.variant === 'danger' || b.variant === 'danger-solid')
  const rawButtons: ConfirmButton[] = o?.buttons && o.buttons.length
    ? o.buttons
    : danger
      ? [
        { id: 'ok', label: t('确定'), variant: 'danger-solid' },
        { id: 'cancel', label: t('取消') }
      ]
      : [
        { id: 'ok', label: t('确定'), variant: 'primary', enter: true },
        { id: 'cancel', label: t('取消') }
      ]
  const buttons: ConfirmButton[] = danger
    ? rawButtons.map(b => (b.variant === 'primary' ? { ...b, variant: 'danger-solid' as const } : b))
    : rawButtons
  const cancelId = o?.cancelId || (buttons.some(b => b.id === 'cancel') ? 'cancel' : buttons[buttons.length - 1].id)
  const cancelBtn = buttons.find(b => b.id === cancelId) || buttons[buttons.length - 1]
  const enterCandidate = buttons.find(b => b.enter) || buttons[0]
  // 回车永不触发危险按钮：危险确认回车 = 取消（即使调用方标了 enter）
  const enterBtn = danger || enterCandidate.variant === 'danger' || enterCandidate.variant === 'danger-solid'
    ? cancelBtn
    : enterCandidate

  const done = (id: string) => {
    const c = curRef.current
    if (!c) return
    setQueue(q => q.slice(1))
    c.resolve(id)
  }

  useEffect(() => {
    const impl = (e: Entry) => setQueue(q => [...q, e])
    CONFIRM_REG.push = impl
    return () => { if (CONFIRM_REG.push === impl) CONFIRM_REG.push = null }
  })

  useEffect(() => {
    // 每个确认框出现时把焦点交给回车默认按钮（危险确认即「取消」）
    if (!cur) return
    const id = window.setTimeout(() => enterRef.current?.focus(), 30)
    return () => window.clearTimeout(id)
  }, [cur])

  // 确认框是模态的：期间拦掉全局快捷键（Ctrl+W / Ctrl+S 等），Enter / Esc 就地处理
  useEffect(() => {
    if (!cur) return
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(enterBtn.id); return }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(cancelId); return }
      e.stopPropagation()
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  }, [cur, enterBtn.id, cancelId])

  if (!cur || !o) return null

  return (
    <div className="overlay cfm-overlay" onMouseDown={e => { if (e.target === e.currentTarget) done(cancelId) }}>
      <div className="modal cfm-modal" role={danger ? 'alertdialog' : 'dialog'} aria-modal="true">
        <div className="modal-head">
          <span className="cfm-head-title">{o.title || t('确认')}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={() => done(cancelId)} title={t('关闭')} aria-label={t('关闭')}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="cfm-body">
          <span className={`cfm-icon${o.tone === 'warning' ? ' warn' : ''}`}>{o.tone === 'warning' ? '!' : '?'}</span>
          <div className="cfm-text">
            <div className="cfm-msg">{o.message}</div>
            {o.detail && <div className="cfm-detail">{o.detail}</div>}
          </div>
        </div>
        <div className="cfm-foot">
          {buttons.map(b => (
            <button key={b.id} className={`btn${b.variant ? ' ' + b.variant : ''}`}
              ref={b.id === enterBtn.id ? enterRef : undefined}
              onClick={() => done(b.id)}>
              {b.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
