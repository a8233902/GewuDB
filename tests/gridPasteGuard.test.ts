import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** D-13 回归锁：网格全局 Ctrl+C / Ctrl+V 不得抢走真实输入框（筛选框等）的原生复制粘贴。 */
const grid = readFileSync(join(process.cwd(), 'src/renderer/src/components/DataGrid.tsx'), 'utf8')
const view = readFileSync(join(process.cwd(), 'src/renderer/src/components/TableDataView.tsx'), 'utf8')

test('D-13 真实输入框（非 .cm-editor）在网格落点下也保留原生复制粘贴', () => {
  // 放行条件：.grid-wrap 内、或目标不是 CodeMirror 编辑器（筛选框/搜索框/对话框输入）、或落点已不是 grid
  const guard = /if \(target\?\.closest\?\.\('input, textarea, \.cm-editor, \[contenteditable="true"\]'\)\s*\n\s*&& \(target\.closest\('\.grid-wrap'\) \|\| !target\.closest\('\.cm-editor'\) \|\| getFocusArea\(\) !== 'grid'\)\) return/g
  assert.equal((grid.match(guard) || []).length, 2, 'Ctrl+C 与 Ctrl+V 两处放行条件都要带上 !target.closest(\'.cm-editor\')')
  // 不能再退回「只要落点是 grid 就抢输入框」的旧写法
  assert.doesNotMatch(grid, /target\.closest\('\.grid-wrap'\) \|\| getFocusArea\(\) !== 'grid'\)\) return/)
})

test('D-13 表格数据视图点击筛选栏/工具条时把落点从 grid 切走（镜像 QueryEditor）', () => {
  assert.match(view, /import \{ setFocusArea \} from '\.\.\/utils\/uiFocus'/)
  assert.match(view, /<div className="query-body tdata" ref=\{rootRef\} onMouseDownCapture=\{\(\) => setFocusArea\('other'\)\}>/)
  // 网格内部仍由 .grid-wrap 的捕获改回 grid（顺序：外层 other → 内层 grid）
  assert.match(grid, /<div className="grid-wrap" onMouseDownCapture=\{\(\) => setFocusArea\('grid'\)\}>/)
})

test('D-13 筛选值框保留原生单值粘贴，多值/多行才由 onPaste 接管', () => {
  // 单行普通文本：onValPaste 不 preventDefault，走浏览器原生粘贴（值由 onChange 回填）
  const fn = view.slice(view.indexOf('const onValPaste'), view.indexOf('const onSugPaste'))
  assert.match(fn, /if \(!multiLine\) \{[\s\S]{0,220}splitFilterList\(t\)\.length <= 1\) return/)
  assert.match(view, /onPaste=\{e => onValPaste\(i, e\)\}/)
  assert.match(view, /onPaste=\{onSugPaste\}/)
})
