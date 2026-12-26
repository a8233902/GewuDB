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

test('表属性面板（DDL / 触发器）里选中文本后 Ctrl+C / Ctrl+V 不被网格全局快捷键抢走', () => {
  // Ctrl+C：只要有非折叠文本选区就放行原生复制（不再限定选区必须落在网格内——网格里点过单元格就有 activeCell，
  // 旧写法会把表属性 DDL 里选中的片段换成了网格单元格的值）
  assert.match(grid, /const sel = window\.getSelection\(\)\s*\n\s*if \(sel && !sel\.isCollapsed && sel\.toString\(\)\.trim\(\)\) return/)
  assert.doesNotMatch(grid, /sel\.toString\(\)\.trim\(\) && el\.contains\(sel\.anchorNode\)/)
  // Ctrl+V：选区在网格外（表属性面板里选中的文字）时放行，别把剪贴板内容粘进数据网格
  assert.match(grid, /if \(sel && !sel\.isCollapsed && sel\.anchorNode && !el\.contains\(sel\.anchorNode\)\) return/)
  // 再点回网格时收回网格外的选区，避免随后 Ctrl+C / Ctrl+V 继续被当成面板文本操作
  assert.match(grid, /onMouseDownCapture=\{e => \{[\s\S]{0,320}!\(e\.currentTarget as HTMLElement\)\.contains\(sel\.anchorNode\)\) sel\.removeAllRanges\(\)/)
  // 面板本身不得禁用文本选择（DDL 需要能拖选片段）
  const css = readFileSync(join(process.cwd(), 'src/renderer/src/styles.css'), 'utf8')
  assert.doesNotMatch(css, /\.tprops[^{]*\{[^}]*user-select:\s*none/)
})

test('D-13 表格数据视图点击筛选栏/工具条时把落点从 grid 切走（镜像 QueryEditor）', () => {
  assert.match(view, /import \{ setFocusArea \} from '\.\.\/utils\/uiFocus'/)
  assert.match(view, /<div className="query-body tdata" ref=\{rootRef\} onMouseDownCapture=\{\(\) => setFocusArea\('other'\)\}>/)
  // 网格内部仍由 .grid-wrap 的捕获改回 grid（顺序：外层 other → 内层 grid）
  assert.match(grid, /<div className="grid-wrap" onMouseDownCapture=\{e => \{[\s\S]*?setFocusArea\('grid'\)/)
})

test('D-13 筛选值框保留原生单值粘贴，多值/多行才由 onPaste 接管', () => {
  // 单行普通文本：onValPaste 不 preventDefault，走浏览器原生粘贴（值由 onChange 回填）
  const fn = view.slice(view.indexOf('const onValPaste'), view.indexOf('const onSugPaste'))
  assert.match(fn, /if \(!multiLine\) \{[\s\S]{0,220}splitFilterList\(t\)\.length <= 1\) return/)
  assert.match(view, /onPaste=\{e => onValPaste\(i, e\)\}/)
  assert.match(view, /onPaste=\{onSugPaste\}/)
})

test('筛选值框粘贴/键入后同步已打开的建议值面板（顶部当前值框 + 勾选，点确定不冲掉新值）', () => {
  // 主值框的改动统一经 patchCond：面板开着时把 sugText / sugSel 同步到最新值
  const patchFn = view.slice(view.indexOf('const patchCond ='), view.indexOf('const toggleCond ='))
  assert.match(patchFn, /if \(sug\?\.i === i && patch\.value !== undefined\) \{[\s\S]*?setSugText\(v\)[\s\S]*?setSugSel\(v \? splitFilterList\(v\) : \[\]\)/)
  // 单行粘贴走原生粘贴 → onChange → patchCond 才能触发同步；不能在 onValPaste 里把单行拦成不 preventDefault 之外的写死
  assert.match(view, /onChange=\{e => patchCond\(i, \{ value: e\.target\.value \}\)\}/)
  // 建议值面板顶部值框：单行原生粘贴 / 键入也同步下面列表的勾选
  const sugVal = view.slice(view.indexOf("className=\"flt-sug-val\""), view.indexOf('className="flt-sug-title"'))
  assert.match(sugVal, /onChange=\{e => \{[\s\S]*?setSugText\(v\)[\s\S]*?setSugSel\(v \? splitFilterList\(v\) : \[\]\)/)
  // 粘贴写入 conds 的分支不再各自手写一套面板同步，统一由 patchCond 负责
  const valPasteFn = view.slice(view.indexOf('const onValPaste'), view.indexOf('const onSugPaste'))
  assert.doesNotMatch(valPasteFn, /setSugText|setSugSel/)
})
