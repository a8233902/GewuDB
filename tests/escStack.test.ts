import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EscStack } from '../src/renderer/src/utils/escStack'

/** Esc 浮层栈（组A 13a）：叠开只关最上层，条件层跳过，运行中拦截。 */

test('escStack: 只关最上层，逐层关闭', () => {
  const stack = new EscStack()
  const closed: string[] = []
  stack.push({ close: () => closed.push('dialog'), enabled: () => true })
  const off = stack.push({ close: () => closed.push('confirm-layer'), enabled: () => true })
  assert.equal(stack.handle(), true)
  assert.deepEqual(closed, ['confirm-layer'])
  off()
  assert.equal(stack.handle(), true)
  assert.deepEqual(closed, ['confirm-layer', 'dialog'])
})

test('escStack: inactive 条件层跳过，关下层', () => {
  const stack = new EscStack()
  const closed: string[] = []
  stack.push({ close: () => closed.push('restore'), enabled: () => true })
  // confirming=false 时确认层条目 inactive，不应挡住还原窗关闭
  stack.push({ close: () => closed.push('confirming'), enabled: () => false })
  assert.equal(stack.handle(), true)
  assert.deepEqual(closed, ['restore'])
})

test('escStack: blocking 运行中拦截，不关下层', () => {
  const stack = new EscStack()
  const closed: string[] = []
  stack.push({ close: () => closed.push('below'), enabled: () => true })
  // 备份运行中：自己不能关，也不许顺手关下面的
  stack.push({ close: () => closed.push('backup'), enabled: () => false, blocking: () => true })
  assert.equal(stack.handle(), false)
  assert.deepEqual(closed, [])
})

test('escStack: 空栈不处理，出栈后不再关闭', () => {
  const stack = new EscStack()
  assert.equal(stack.handle(), false)
  let n = 0
  const off = stack.push({ close: () => n++, enabled: () => true })
  off()
  assert.equal(stack.size, 0)
  assert.equal(stack.handle(), false)
  assert.equal(n, 0)
})
