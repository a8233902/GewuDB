import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SHORTCUT_DEFS, DEFAULT_SHORTCUTS, resolveShortcuts, findConflicts,
  matchCombo, comboToCodeMirror, EDITOR_ONLY_SHORTCUTS
} from '../src/renderer/src/shortcuts'

/**
 * 快捷键定义表（组A #4）：Ctrl+Enter、Ctrl+1…9、编辑器注释/大小写
 * 原为硬编码，现纳入定义表可改绑；默认绑定不变、默认无冲突。
 */

test('shortcuts: id 唯一，硬编码核心命令已纳入定义表', () => {
  const ids = SHORTCUT_DEFS.map(d => d.id)
  assert.equal(new Set(ids).size, ids.length, '快捷键 id 重复')
  assert.equal(DEFAULT_SHORTCUTS.runCurrent, 'Ctrl+Enter')
  assert.equal(DEFAULT_SHORTCUTS.runQuery, 'Ctrl+R')
  assert.equal(DEFAULT_SHORTCUTS.runAll, 'Ctrl+Shift+Enter')
  assert.equal(DEFAULT_SHORTCUTS.toggleComment, 'Ctrl+/')
  assert.equal(DEFAULT_SHORTCUTS.caseUpper, 'Ctrl+Shift+U')
  assert.equal(DEFAULT_SHORTCUTS.caseLower, 'Ctrl+Shift+L')
  for (let i = 1; i <= 9; i++) assert.equal(DEFAULT_SHORTCUTS[`favorite${i}`], `Ctrl+${i}`)
  assert.ok(EDITOR_ONLY_SHORTCUTS.has('toggleComment'))
})

test('shortcuts: 默认绑定无冲突', () => {
  assert.deepEqual(findConflicts(resolveShortcuts()), {})
  assert.deepEqual(findConflicts(resolveShortcuts(null)), {})
})

test('shortcuts: 改绑与解绑生效，空串不被默认值覆盖', () => {
  const map = resolveShortcuts({ runCurrent: 'Ctrl+J', favorite1: '', runQuery: 'Ctrl+R' })
  assert.equal(map.runCurrent, 'Ctrl+J')
  assert.equal(map.favorite1, '')
  assert.equal(map.favorite2, 'Ctrl+2')
})

test('shortcuts: 冲突检测覆盖新命令（收藏绑到 Ctrl+Enter 与执行冲突）', () => {
  const conflicts = findConflicts(resolveShortcuts({ favorite1: 'Ctrl+Enter' }))
  assert.deepEqual(conflicts.favorite1, ['runCurrent'])
  assert.deepEqual(conflicts.runCurrent, ['favorite1'])
})

test('shortcuts: matchCombo 区分 Ctrl+Enter 与 Ctrl+Shift+Enter', () => {
  const ev = (key: string, shift = false) =>
    ({ key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: shift }) as KeyboardEvent
  assert.ok(matchCombo(ev('Enter'), 'Ctrl+Enter'))
  assert.ok(!matchCombo(ev('Enter', true), 'Ctrl+Enter'))
  assert.ok(matchCombo(ev('Enter', true), 'Ctrl+Shift+Enter'))
  assert.ok(matchCombo(ev('1'), 'Ctrl+1'))
  assert.ok(!matchCombo(ev('1'), ''))
})

test('shortcuts: comboToCodeMirror 转换与解绑', () => {
  assert.equal(comboToCodeMirror('Ctrl+Enter'), 'Mod-Enter')
  assert.equal(comboToCodeMirror('Ctrl+Shift+Enter'), 'Mod-Shift-Enter')
  assert.equal(comboToCodeMirror('Ctrl+R'), 'Mod-r')
  assert.equal(comboToCodeMirror('Ctrl+/'), 'Mod-/')
  assert.equal(comboToCodeMirror('Ctrl+Shift+U'), 'Mod-Shift-u')
  assert.equal(comboToCodeMirror('Ctrl+1'), 'Mod-1')
  assert.equal(comboToCodeMirror('F5'), 'F5')
  assert.equal(comboToCodeMirror(''), null)
})
