import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** D-12 回归锁：行号列 / 表头按住拖动连选多行多列 + 点 `#` 全选。 */
const grid = readFileSync(join(process.cwd(), 'src/renderer/src/components/DataGrid.tsx'), 'utf8')

test('D-12 行号列按下即定锚并进入拖动连选（不再只靠 onClick）', () => {
  assert.match(grid, /onMouseDown=\{e => \{ e\.stopPropagation\(\); handlers\.rowNumMouseDown\(absoluteIndex, e\) \}\}/)
  // 行号格不能再挂 onClick 选行，否则松手后的 click 会把拖出来的多选收拢成一行
  assert.doesNotMatch(grid, /className="rownum"[\s\S]{0,400}onClick=\{e => \{ e\.stopPropagation\(\); handlers\.clickRowNum/)
  assert.match(grid, /const rowNumMouseDown = \(i: number, e: React\.MouseEvent\) => \{[\s\S]{0,600}dragRow\.current = /)
  // Ctrl/Cmd 加选不进入拖动
  assert.match(grid, /clickRowNum\(i, e\)\s*\n\s*if \(e\.ctrlKey \|\| e\.metaKey\) return/)
})

test('D-12 表头按下即定锚并进入横向拖动连选，列宽手柄/排序按钮不抢事件', () => {
  assert.match(grid, /onMouseDown=\{e => \{ hideColTip\(\); headerMouseDown\(c, e\) \}\}/)
  assert.doesNotMatch(grid, /onClick=\{e => clickHeader\(c, e\)\}/)
  assert.match(grid, /const headerMouseDown = \(c: string, e: React\.MouseEvent\) => \{[\s\S]{0,600}dragCol\.current = /)
  assert.match(grid, /closest\?\.\('\.col-resizer, \.th-sortbtn'\)/)
})

test('D-12 拖动扩展走 window mousemove + elementFromPoint，支持拖进数据区与自动滚动', () => {
  // 行：按指针下的 tr[data-row] 扩展整段（拖进数据区也算行）；列：按 th[data-col] 扩展
  assert.match(grid, /el\.closest\('tr\[data-row\]'\)/)
  assert.match(grid, /const next = rangeOf\(dragRow\.current, r\)/)
  assert.match(grid, /el\.closest\('th\[data-col\]'\)/)
  assert.match(grid, /const next = cols\.slice\(Math\.min\(ia, ib\), Math\.max\(ia, ib\) \+ 1\)/)
  // 贴边自动滚动（行上下 / 列左右）
  assert.match(grid, /sc\.scrollTop = Math\.max\(0, sc\.scrollTop - Math\.min\(48/)
  assert.match(grid, /sc\.scrollTop \+= Math\.min\(48/)
  assert.match(grid, /sc\.scrollLeft = Math\.max\(0, sc\.scrollLeft - Math\.min\(64/)
  assert.match(grid, /sc\.scrollLeft \+= Math\.min\(64/)
  // 松手 / 失焦复位，别把 grid-selecting 留在 body 上
  assert.match(grid, /window\.addEventListener\('mouseup', onUp\)/)
  assert.match(grid, /window\.addEventListener\('blur', onUp\)/)
  assert.match(grid, /document\.body\.classList\.remove\('grid-selecting'\)/)
})

test('D-12 点 `#` 表头全选所有行，再点取消', () => {
  assert.match(grid, /<th className="rownum" style=\{\{ minWidth: 44 \}\} title=\{t\('点击全选所有行，再点取消'\)\} onClick=\{toggleAllRows\}>#<\/th>/)
  const fn = grid.slice(grid.indexOf('const toggleAllRows'), grid.indexOf('const clickHeader'))
  assert.match(fn, /if \(selectedRows\.length >= rows\.length\) \{ setSelectedRows\(\[\]\); setSelected\(null\) \}/)
  assert.match(fn, /setSelectedRows\(rows\.map\(\(_, i\) => i\)\)/)
  assert.match(fn, /setSelMode\('row'\)/)
})
