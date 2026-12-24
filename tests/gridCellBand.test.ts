import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('单元格块选区：只高亮选中列的格子与行号列，不再整行铺底', () => {
  const css = read('src/renderer/src/styles.css')
  assert.ok(!/tr\.cell-band td(,\s*\n[^{]*)?\s*\{[^}]*background: var\(--grid-cell-band-bg\)/.test(css), '选区行不应整行铺 band 底')
  assert.ok(!/\.dtable tbody tr\.cell-band td \{/.test(css), '选区行不应给所有 td 改前景色')
  assert.match(css, /\.dtable tbody tr\.cell-band td\.rownum \{[^}]*background: var\(--grid-band-rownum-bg\);[^}]*font-weight: 600;[^}]*box-shadow: inset 3px 0 0 var\(--grid-sel-border\);/)
  assert.match(css, /\.dtable td\.cell-selected,\s*\n\.dtable tbody tr\.cell-band td\.cell-selected \{ background: var\(--grid-cell-sel-bg\);/)
})

test('编辑单元格：走单元格选区，不清成整行选中（不整行铺蓝底）', () => {
  const src = read('src/renderer/src/components/DataGrid.tsx')
  const start = src.indexOf('const beginEdit = (row: number, col: string, seed?: string, fill?:')
  assert.ok(start > 0)
  const body = src.slice(start, src.indexOf('setEditing({ row, col, initial: init, seed, fill:', start))
  assert.ok(!body.includes('setSelected(row)'), 'beginEdit 不应 setSelected(row)')
  assert.ok(body.includes('setSelectedRows([])') && body.includes('setSelectedCols([])') && body.includes('setSelected(null)'))
  assert.ok(body.includes("setSelMode('cell')"))
})
