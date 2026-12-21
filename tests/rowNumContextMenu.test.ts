import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 行号区右键回归锁：与单元格右键同款菜单、选中该行、多选保留。 */
const grid = readFileSync(join(process.cwd(), 'src/renderer/src/components/DataGrid.tsx'), 'utf8')

test('行号格挂右键处理并阻止冒泡', () => {
  assert.match(grid, /className="rownum"[\s\S]{0,300}onContextMenu=\{e => \{ e\.stopPropagation\(\); handlers\.rowNumContextMenu\(absoluteIndex, e\) \}\}/)
})

test('行号右键复用同款菜单：setMenu 同一状态、首个可见列', () => {
  const fn = grid.slice(grid.indexOf('const openRowNumMenu'), grid.indexOf('Ctrl+C：焦点在网格里'))
  assert.match(fn, /e\.preventDefault\(\)/)
  assert.match(fn, /visibleColumns\[0\]/)
  assert.match(fn, /setMenu\(\{ x: e\.clientX, y: e\.clientY, row, col \}\)/)
  // 同一 menu 状态渲染同一 ContextMenu，不另建菜单
  assert.equal((grid.match(/<ContextMenu x=\{menu\.x\}/g) || []).length, 1)
})

test('行号右键选中该行；已在多选内保留多选', () => {
  const fn = grid.slice(grid.indexOf('const openRowNumMenu'), grid.indexOf('Ctrl+C：焦点在网格里'))
  assert.match(fn, /selectedRows\.length > 1 && selectedRows\.includes\(row\)/)
  assert.match(fn, /clickRowNum\(row, e\)/)
  assert.match(fn, /setSelMode\('row'\)/)
})

test('整行模式设为 NULL 作用整行，单格右键仍只作用一格', () => {
  assert.match(grid, /selMode === 'row' && idxs\.length === 1/)
})

test('行事件转发完整：ref 与 memo 包装都带 rowNumContextMenu', () => {
  assert.match(grid, /rowNumContextMenu: openRowNumMenu/)
  assert.match(grid, /rowNumContextMenu: \(i, e\) => rowHandlersRef\.current!\.rowNumContextMenu\(i, e\)/)
})

test('多选行内右键具体单元格保留多行选中，不收拢为单格', () => {
  const fn = grid.slice(grid.indexOf('const openCellMenu'), grid.indexOf('const openRowNumMenu'))
  // 落在已选行内算选区内，与行号右键一致
  assert.match(fn, /\|\| selectedRows\.includes\(row\)/)
  // 只有选区外才清选中行收拢到一格
  assert.match(fn, /if \(!inside\) \{\s*\n\s*setSelectedRows\(\[\]\)/)
  // 右键前 mousedown 只处理左键，不会先清掉选中行
  assert.match(grid, /cellMouseDown: \(row, col, e\) => \{\s*\n\s*if \(e\.button !== 0\) return/)
})

test('单行选中内右键具体单元格保留整行选中，菜单按整行', () => {
  const fn = grid.slice(grid.indexOf('const openCellMenu'), grid.indexOf('const openRowNumMenu'))
  // selectedRows 长度为 1 也算选区内：判定不能再要求 length > 1
  assert.match(fn, /\|\| selectedRows\.includes\(row\)/)
  assert.doesNotMatch(fn, /selectedRows\.length > 1/)
  // 单行整行选中时 selMode=row：复制整行、设为 NULL 整行
  assert.match(grid, /if \(selMode === 'row' && idxs\.length === 1 && rows\[idxs\[0\]\]\)/)
  assert.match(grid, /if \(idxs\.length > 1 \|\| \(selMode === 'row' && idxs\.length === 1\)\)/)
  // 删除行单行作用于右键行（即选中行），多选作用于全部多选行
  const del = grid.slice(grid.indexOf('const deleteRowsFromMenu'), grid.indexOf('单元格右键：复制'))
  assert.match(del, /selectedRows\.length > 1 && selectedRows\.includes\(menu\.row\)\s*\n\s*\? selectedRowList\(\)\s*\n\s*: \[menu\.row\]/)
})

test('多选保留后复制/设为 NULL 按多选行走', () => {
  // copySelection 多选行优先于单格
  assert.match(grid, /const idxs = selectedRowList\(\)\s*\n\s*if \(idxs\.length > 1\)/)
  // setSelectionNull 多选行整行置 NULL
  assert.match(grid, /if \(idxs\.length > 1 \|\| \(selMode === 'row' && idxs\.length === 1\)\)/)
})

test('右键菜单去掉查看单元格内容，新增删除行（危险色、只读禁用）', () => {
  assert.doesNotMatch(grid, /查看单元格内容/)
  assert.doesNotMatch(grid, /onViewCell/)
  assert.match(grid, /\{ id: 'deleteRow', label: t\('删除行'\), icon: 'trash', danger: true, disabled: !writable, onClick: \(\) => void deleteRowsFromMenu\(\) \}/)
})

test('删除行先危险确认（默认取消），多选作用于多选行', () => {
  const fn = grid.slice(grid.indexOf('const deleteRowsFromMenu'), grid.indexOf('单元格右键：复制'))
  // 多选内右键作用于全部多选行，单行作用于右键行；已标记删除的不重复处理
  assert.match(fn, /selectedRows\.length > 1 && selectedRows\.includes\(menu\.row\)/)
  assert.match(fn, /selectedRowList\(\)/)
  assert.match(fn, /!delRows\.includes\(i\)/)
  // 确认在任何删除动作之前，warning 语气走危险确认（默认焦点/回车=取消）
  assert.match(fn, /confirmOk\(\{ tone: 'warning', message \}\)/)
  assert.ok(fn.indexOf('confirmOk') < fn.indexOf('setDelRows'))
  assert.ok(fn.indexOf('confirmOk') < fn.indexOf('window.api.data.remove'))
  assert.match(fn, /确定删除选中的 \{n\} 行吗？/)
  assert.match(fn, /确定删除这一行吗？/)
})

test('删除行走现有链路：暂存标记待删除、非暂存直删，失败状态栏提示', () => {
  const fn = grid.slice(grid.indexOf('const deleteRowsFromMenu'), grid.indexOf('单元格右键：复制'))
  assert.match(fn, /if \(stageEdits\)/)
  assert.match(fn, /已标记删除 \{n\} 行，点 ✓ 应用/)
  assert.match(fn, /window\.api\.data\.remove\(ctx\.connId, ctx\.database, ctx\.table, key\)/)
  assert.match(fn, /删除完成：成功 \{ok\} 行，失败 \{fail\} 行/)
  // 只读/无上下文直接返回，菜单项同时禁用
  assert.match(fn, /if \(!menu \|\| readOnly \|\| !ctx\) return/)
})
