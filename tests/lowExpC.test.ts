import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  stretchColumnWidths, stagedDisplayCount, nextNewRowEditTarget, currentVersionDisplay
} from '../src/shared/lowExpC'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const sum = (w: Record<string, number>, cols: string[]) => cols.reduce((a, c) => a + w[c], 0)

/* —— 3 窄列右侧空白：列宽总和小于容器时铺满 —— */

test('窄列铺满：总和精确等于容器可用宽，按原宽比例分摊', () => {
  const cols = ['id', 'name', 'age']
  const out = stretchColumnWidths(cols, { id: 80, name: 160, age: 80 }, new Set(), 640)
  assert.equal(sum(out, cols), 640)
  assert.deepEqual(out, { id: 160, name: 320, age: 160 })
})

test('窄列铺满：手动列宽保持原样不被破坏，其余列分摊', () => {
  const cols = ['id', 'name', 'age']
  const out = stretchColumnWidths(cols, { id: 100, name: 160, age: 80 }, new Set(['id']), 640)
  assert.equal(out.id, 100)
  assert.equal(sum(out, cols), 640)
  assert.ok(out.name > 160 && out.age > 80)
})

test('窄列铺满：全部手动时末列弹性吸收，其余手动宽不变', () => {
  const cols = ['id', 'name']
  const out = stretchColumnWidths(cols, { id: 100, name: 120 }, new Set(cols), 500)
  assert.deepEqual(out, { id: 100, name: 400 })
})

test('宽表不变：总和≥容器或容器未知时原样返回同一引用（横向滚动不变）', () => {
  const widths = { a: 400, b: 400 }
  assert.equal(stretchColumnWidths(['a', 'b'], widths, new Set(), 640), widths)
  assert.equal(stretchColumnWidths(['a', 'b'], widths, new Set(), 800), widths)
  assert.equal(stretchColumnWidths(['a', 'b'], widths, new Set(), 0), widths)
  assert.equal(stretchColumnWidths([], widths, new Set(), 640), widths)
})

test('DataGrid 接线：展示宽铺满、拖拽起点用展示宽、手动记忆不写铺满宽', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /stretchColumnWidths\(visibleColumns, finalWidths, new Set\(Object\.keys\(userWidths\)\)/)
  assert.match(grid, /widths=\{displayWidths\}/)
  assert.match(grid, /const startW = displayWidths\[col\]/)
  assert.match(grid, /userWidthsCache\.set\(widthCacheKey, next\)/)
  assert.match(grid, /setContainerW\(prev => \(prev === el\.clientWidth/)
})

/* —— 9 补全 Tab 接受 —— */

test('QueryEditor 接线：Tab 接受补全、无补全放行缩进、Enter 行为保持默认', () => {
  const qe = read('src/renderer/src/components/QueryEditor.tsx')
  assert.match(qe, /import \{ acceptCompletion, autocompletion/)
  assert.match(qe, /Prec\.highest\(keymap\.of\(\[\{ key: 'Tab', run: acceptCompletion \}\]\)\)/)
  // 不自绑 Enter / Shift+Tab：Enter 仍走补全默认键位，Shift+Tab 仍反缩进
  assert.doesNotMatch(qe, /key: 'Enter', run: acceptCompletion/)
  assert.doesNotMatch(qe, /key: 'Shift-Tab'/)
})

/* —— 11 新行 Tab 连续下一列 + 暂存计数 —— */

test('新行 Tab：同行连续下一列，Shift+Tab 上一列', () => {
  const cols = ['id', 'name', 'age']
  assert.deepEqual(nextNewRowEditTarget(cols, 'id', 1, [3], 3), { row: 3, col: 'name' })
  assert.deepEqual(nextNewRowEditTarget(cols, 'name', 1, [3], 3), { row: 3, col: 'age' })
  assert.deepEqual(nextNewRowEditTarget(cols, 'age', -1, [3], 3), { row: 3, col: 'name' })
})

test('新行 Tab 边界：末列去下一条新增行首列，没有则退出编辑（null）', () => {
  const cols = ['id', 'name']
  assert.deepEqual(nextNewRowEditTarget(cols, 'name', 1, [3, 5], 3), { row: 5, col: 'id' })
  assert.equal(nextNewRowEditTarget(cols, 'name', 1, [3], 3), null)
  assert.deepEqual(nextNewRowEditTarget(cols, 'id', -1, [3, 5], 5), { row: 3, col: 'name' })
  assert.equal(nextNewRowEditTarget(cols, 'id', -1, [3], 3), null)
  assert.equal(nextNewRowEditTarget(cols, 'nope', 1, [3], 3), null)
})

test('暂存计数：新行编辑中与回车后都是 1 处，不双计', () => {
  const editing = { row: 3, col: 'name' }
  // 编辑中（改过原文、未回车）：新增行已按行计 1
  assert.equal(stagedDisplayCount({ pendingKeys: [], newRows: [3], delRows: [], editing, editingDirty: true }), 1)
  // 回车后：值进本地行，仍是新增行 1 处
  assert.equal(stagedDisplayCount({ pendingKeys: [], newRows: [3], delRows: [], editing: null, editingDirty: false }), 1)
})

test('暂存计数：已有行编辑中 +1、回车进 pending 后仍是同一处；重编已暂存格不双计', () => {
  const editing = { row: 1, col: 'name' }
  assert.equal(stagedDisplayCount({ pendingKeys: [], newRows: [], delRows: [], editing, editingDirty: true }), 1)
  assert.equal(stagedDisplayCount({ pendingKeys: ['1:name'], newRows: [], delRows: [], editing: null, editingDirty: false }), 1)
  assert.equal(stagedDisplayCount({ pendingKeys: ['1:name'], newRows: [], delRows: [], editing, editingDirty: true }), 1)
  // 没改过原文不计数；删除行 + 新增行 + 暂存格各自计
  assert.equal(stagedDisplayCount({ pendingKeys: [], newRows: [], delRows: [], editing, editingDirty: false }), 0)
  assert.equal(stagedDisplayCount({ pendingKeys: ['0:a'], newRows: [3], delRows: [2], editing: null, editingDirty: false }), 3)
})

test('DataGrid 接线：新行 Tab 提交后前进、计数上报统一口径、flush 不双计', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /onTab=\{isNew \? handlers\.tabMove : undefined\}/)
  assert.match(grid, /const target = nextNewRowEditTarget\(visibleColumns, cell\.col, dir, newRows, cell\.row\)/)
  assert.match(grid, /if \(!\(await commit\(\)\)\) return/)
  assert.match(grid, /onPendingCount\?\.\(displayPendingCount\)/)
  assert.doesNotMatch(grid, /pendingCount \+ \(editingDirty \? 1 : 0\)/)
  assert.match(grid, /if \(!isNewRow\(tg\.row\)\) next = \{ \.\.\.next, \[`\$\{tg\.row\}:\$\{tg\.col\}`\]/)
  // 外层底栏不再自己 +editingDirty 双计
  assert.doesNotMatch(read('src/renderer/src/components/QueryEditor.tsx'), /pendingCount \+ \(editDirty \? 1 : 0\)/)
  assert.doesNotMatch(read('src/renderer/src/components/TableDataView.tsx'), /gridPending \+ \(gridEditingDirty/)
})

/* —— 12 更新检查版本闪现 —— */

test('当前版本显示：真实版本优先，未知时空串绝不顶替旧号', () => {
  assert.equal(currentVersionDisplay('1.0.2', '1.0.2'), '1.0.2')
  assert.equal(currentVersionDisplay('', '1.0.2'), '1.0.2') // 检查中/检查失败：主进程真实版本
  assert.equal(currentVersionDisplay(null, undefined), '')
  assert.equal(currentVersionDisplay('  ', ' '), '')
})

test('UpdateDialog 接线：打开即取主进程版本、无写死 1.0.0 顶替', () => {
  const dlg = read('src/renderer/src/components/UpdateDialog.tsx')
  assert.match(dlg, /window\.api\.app\.version\(\)/)
  assert.match(dlg, /currentVersionDisplay\(state\?\.current, appVersion\)/)
  assert.doesNotMatch(dlg, /'1\.0\.0'/)
  assert.doesNotMatch(read('src/renderer/src/components/AboutPanel.tsx'), /'1\.0\.0'/)
  assert.doesNotMatch(read('src/renderer/src/components/UtilityPanel.tsx'), /'1\.0\.0'/)
})
