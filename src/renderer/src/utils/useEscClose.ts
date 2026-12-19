import { useEffect, useRef } from 'react'
import { useStore } from '../store/useStore'
import { resolveShortcuts, matchCombo } from '../shortcuts'
import { EscStack } from './escStack'

/**
 * 弹窗统一 Esc 关闭（组A 13a）。
 *
 * 此前各弹窗各自为政：新建连接、数据生成等根本没监听 Esc，
 * 与快捷键表「Esc 关闭对话框」不一致；有的只在焦点落在弹窗内时才生效。
 * 现在统一走这里：
 * - 键位来自快捷键定义表 closeDialog（默认 Esc，可改绑/解绑）；
 * - 捕获阶段监听，焦点在输入框/select 里也生效；
 * - 栈式管理，叠开时只关最上层（见 escStack.ts）；
 * - 确认框（.cfm-overlay）、右键菜单（.context-menu）、快捷键录入态
 *   （.sc-chip.rec）打开时让行，它们自己处理 Esc，避免一键关两层。
 */

const stack = new EscStack()
let listening = false

function onKey(e: KeyboardEvent) {
  if (document.querySelector('.cfm-overlay, .context-menu, .sc-chip.rec')) return
  const combo = resolveShortcuts(useStore.getState().settings.shortcuts).closeDialog
  if (!combo || !matchCombo(e, combo)) return
  if (stack.handle()) {
    e.preventDefault()
    e.stopPropagation()
  }
}

function ensureListener() {
  if (listening) return
  listening = true
  window.addEventListener('keydown', onKey, true)
}

/** 弹窗挂载期间注册关闭键。enabled=false 时 Esc 不关；blockWhenDisabled=true 时连下层也不关（运行中）。 */
export function useEscClose(onClose: () => void, enabled = true, blockWhenDisabled = false): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const blockRef = useRef(blockWhenDisabled)
  blockRef.current = blockWhenDisabled
  useEffect(() => {
    ensureListener()
    return stack.push({
      close: () => closeRef.current(),
      enabled: () => enabledRef.current,
      blocking: () => !enabledRef.current && blockRef.current
    })
  }, [])
}
