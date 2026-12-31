import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { planRowUpdates, gridWidthCacheKey, applyCommitOutcome, nearestCommittedIndex, charMaxLength, batchFillCells, sameCellValue, uuidColumnFit } from '../src/shared/gridEdit'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

test('改主键列：定位用原始主键，同行多格合并一条 UPDATE', () => {
  const source = [{ id: 27, name: 'a' }, { id: 28, name: 'b' }]
  const plans = planRowUpdates(
    [{ row: 0, col: 'id', value: '99' }, { row: 0, col: 'name', value: 'x' }],
    source, ['id']
  )
  assert.equal(plans.length, 1)
  assert.deepEqual(plans[0].key, { id: 27 })
  assert.deepEqual(plans[0].values, { id: '99', name: 'x' })
  assert.equal(plans[0].cells.length, 2)
})

test('新增/删除行不进更新计划', () => {
  const plans = planRowUpdates(
    [{ row: 0, col: 'name', value: 'x' }, { row: 1, col: 'name', value: 'y' }],
    [{ id: 1 }, { id: 2 }], ['id'], new Set([1])
  )
  assert.equal(plans.length, 1)
  assert.deepEqual(plans[0].key, { id: 1 })
})

test('列宽记忆键：同表同列集稳定，换表/换列集不串', () => {
  const ctx = { connId: 'c1', database: 'db', table: 't' }
  assert.equal(gridWidthCacheKey(ctx, 't', ['id', 'name']), gridWidthCacheKey(ctx, 't', ['id', 'name']))
  assert.notEqual(gridWidthCacheKey(ctx, 't', ['id']), gridWidthCacheKey({ ...ctx, table: 'u' }, 'u', ['id']))
  assert.notEqual(gridWidthCacheKey(ctx, 't', ['id']), gridWidthCacheKey(ctx, 't', ['id', 'name']))
})

test('CHAR/VARCHAR 长度上限解析：只认定长/变长字符列', () => {
  assert.equal(charMaxLength('varchar(36)'), 36)
  assert.equal(charMaxLength('VARCHAR( 255 )'), 255)
  assert.equal(charMaxLength('char(1)'), 1)
  assert.equal(charMaxLength('varchar'), null)
  assert.equal(charMaxLength(undefined), null)
  assert.equal(charMaxLength('int(11)'), null)
  assert.equal(charMaxLength('decimal(10,2)'), null)
  assert.equal(charMaxLength("enum('a','b')"), null)
})

test('设置 UUID 值：按列类型判定能存/去连字符/跳过', () => {
  assert.equal(uuidColumnFit('varchar(36)'), 'full')
  assert.equal(uuidColumnFit('char(64)'), 'full')
  assert.equal(uuidColumnFit('text'), 'full')
  assert.equal(uuidColumnFit('varchar(32)'), 'compact')
  assert.equal(uuidColumnFit('char(35)'), 'compact')
  assert.equal(uuidColumnFit('varchar(31)'), 'skip')
  assert.equal(uuidColumnFit('char(1)'), 'skip')
  assert.equal(uuidColumnFit('int'), 'skip')
  assert.equal(uuidColumnFit('INT UNSIGNED'), 'skip')
  assert.equal(uuidColumnFit('bigint(20)'), 'skip')
  assert.equal(uuidColumnFit('decimal(10,2)'), 'skip')
  assert.equal(uuidColumnFit('double'), 'skip')
  assert.equal(uuidColumnFit('bit(1)'), 'skip')
  assert.equal(uuidColumnFit('enum(\'a\',\'b\')'), 'skip')
  assert.equal(uuidColumnFit('varbinary(36)'), 'skip')
  assert.equal(uuidColumnFit('blob'), 'skip')
  assert.equal(uuidColumnFit('varchar(36)', { autoIncrement: true }), 'skip')
  assert.equal(uuidColumnFit('varchar(36)', { objectId: true }), 'skip')
  assert.equal(uuidColumnFit('point'), 'full')
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /id: 'setUuid'[\s\S]{0,220}setSelectionUuid\('v4'\)[\s\S]{0,160}setSelectionUuid\('v1'\)/)
})

test('整列多选后右键列内单元格保留列选区（批量设置才对整列/多列生效）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const start = grid.indexOf('const openCellMenu')
  assert.ok(start > 0)
  const body = grid.slice(start, start + 500)
  assert.match(body, /const inside = selectedCols\.includes\(col\)/)
  const fn = grid.indexOf('const setSelectionUuid')
  assert.ok(fn > 0)
  assert.match(grid.slice(fn, fn + 1400), /uuidColumnFit\(/)
  assert.match(grid, /uuidV1\(\) : uuidV4\(\)/)
})

test('超长值提交前拦截（非严格模式 MySQL 静默截断回原值的根因）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const start = grid.indexOf('function validateCellValue')
  assert.ok(start > 0)
  const body = grid.slice(start, start + 1600)
  assert.match(body, /charMaxLength\(type\)/)
  assert.match(body, /超过列长度上限/)
  const i18n = read('src/shared/i18n.ts')
  assert.ok(i18n.includes("'超过列长度上限'"))
  assert.ok(!i18n.includes('超过列长度上限（{type}'))
})

test('点表头/行号选中后把焦点从 SQL 编辑器收回，键盘输入才会落到网格', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /onMouseDownCapture=\{e => \{[\s\S]*?activeElement as HTMLElement \| null[\s\S]*?ae\.closest\('input, textarea, \.cm-editor, \[contenteditable="true"\]'\)\) ae\.blur\(\)[\s\S]*?setFocusArea\('grid'\)/)
})

test('编辑单元格时点表头/行号/别格先失焦提交：表头/行号 preventDefault 不会自然失焦，否则选新列后输入仍改旧列', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx').replace(/\r\n/g, '\n')
  assert.match(grid, /else if \(ae && ae\.tagName === 'INPUT' && ae\.closest\('\.grid-wrap td\.editing'\)[\s\S]{0,150}?ae\.blur\(\)/)
  assert.match(grid, /!\(e\.target as HTMLElement \| null\)\?\.closest\?\.\('input, textarea'\)/)
})

test('选中单元格后直接打字进入编辑（键入字符替换原值，initial 仍记原值供提交比对）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /const cell = cellEditTarget\(\)\s*\n\s*if \(!cell \|\| delRows\.includes\(cell\.row\)\) return\s*\n\s*e\.preventDefault\(\); e\.stopPropagation\(\)\s*\n\s*beginEdit\(cell\.row, cell\.col, e\.key, stageEdits \? selectionFillCells\(\) : undefined\)/)
  assert.match(grid, /e\.key\.length !== 1/)
  assert.match(grid, /const seeded = seed !== undefined/)
  assert.match(grid, /draftRef\.current = seeded \? seed : init/)
  assert.match(grid, /setEditingDirty\(batch \? true : \(seeded && seed !== init\)\)/)
  assert.match(grid, /editing\?\.row === absoluteIndex \? \(editing\.seed \?\? editing\.initial\)/)
})

test('多格选区键盘填值：选区内所有格一起暂存（批量修改），Esc 取消全部还原', () => {
  // 纯逻辑：去重、跳过已删/越界行、跳过值本来就相同的格
  const rows: Array<Record<string, any>> = [{ a: '1' }, { a: '2' }, { a: null }]
  assert.equal(sameCellValue(null, ''), true)
  assert.equal(sameCellValue(null, null), true)
  assert.equal(sameCellValue(2, '2'), true)
  assert.equal(sameCellValue('2', '3'), false)
  assert.equal(sameCellValue(null, '3'), false)
  const targets = [
    { row: 0, col: 'a' }, { row: 1, col: 'a' }, { row: 1, col: 'a' }, { row: 2, col: 'a' }, { row: 3, col: 'a' }
  ]
  assert.deepEqual(
    batchFillCells(targets, '1', (r, c) => rows[r]?.[c], r => r >= rows.length),
    [{ row: 1, col: 'a' }, { row: 2, col: 'a' }],
    '第0行本来就是1不标暂存；第1行重复只算一次；第3行越界跳过'
  )
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  // 选区收集：只对单元格选区（矩形/离散多选）生效，整行/整列不批量覆盖
  const ss = grid.indexOf('const selectionFillCells')
  assert.ok(ss > 0)
  const body = grid.slice(ss, ss + 1600)
  assert.match(body, /if \(selMode === 'row'\) return undefined/)
  assert.match(body, /if \(selMode === 'col'\) \{\s*\n\s*const cols = selectedCols\.filter\(c => colIndex\.has\(c\)\)\s*\n\s*for \(let row = 0; row < rows\.length; row\+\+\) for \(const col of cols\) push\(row, col\)/)
  assert.match(body, /if \(sparseCells\.size\)/)
  assert.match(body, /else if \(cellRange\)/)
  assert.match(body, /cells\.length > 1 \? cells : undefined/)
  assert.match(body, /ObjectId/)
  // 进入批量编辑：保留选区、草稿实时显示到选区内所有格、标脏确保 ✓ 能带走
  const bs = grid.indexOf('const beginEdit')
  const bb = grid.slice(bs, grid.indexOf('const cellEditTarget', bs))
  assert.match(bb, /const batch = !!fill && fill\.length > 1/)
  assert.match(bb, /setFillText\(batch \? draftRef\.current : null\)/)
  assert.match(bb, /if \(!batch\) \{[\s\S]*?setSelectedRows\(\[\]\)/)
  assert.match(bb, /fill: batch \? fill : undefined/)
  // 提交：批量分支把值暂存到选区内所有需要变的格，并同步本地行
  const cs = grid.indexOf('if (cell.fill && cell.fill.length > 1)')
  assert.ok(cs > 0)
  const cb = grid.slice(cs, grid.indexOf('if (draft === initial) return true', cs))
  assert.match(cb, /batchFillCells\(cell\.fill, value/)
  assert.match(cb, /next\[`\$\{tg\.row\}:\$\{tg\.col\}`\] = \{ row: tg\.row, col: tg\.col, value \}/)
  assert.match(cb, /edits\[tg\.row\]\[tg\.col\] = value/)
  // 点 ✓ 时仍在编辑：flushEditing 同样覆盖选区内所有格
  const fs = grid.indexOf('const flushEditing')
  const fb = grid.slice(fs, grid.indexOf('const applyingRef', fs))
  assert.match(fb, /const batch = !!editing\.fill && editing\.fill\.length > 1/)
  assert.match(fb, /batchFillCells\(editing\.fill!, value/)
  // 编辑结束后清掉预览文本，不留残影
  assert.match(grid, /useEffect\(\(\) => \{ if \(!editing\) setFillText\(null\) \}, \[editing\]\)/)
  // 渲染：选区内的其它格在输入期间显示草稿文本
  assert.match(grid, /const inFill = !!fillCols\?\.has\(c\)/)
  assert.match(grid, /if \(inFill && !isEditing && fillText != null\)/)
  assert.match(grid, /fillText=\{fillCols \? \(fillText \?\? ''\) : null\}/)
  // 锚点编辑格与选区内其它格完全同一外观（同底色、无描边、同内边距），只靠光标标出输入位置
  assert.match(grid, /if \(isEditing && inFill\) cls \+= ' fill-edit'/)
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.dtable td\.editing\.fill-edit \{ background: var\(--grid-cell-sel-bg\); color: var\(--grid-sel-fg\); box-shadow: none; \}/)
  assert.match(css, /\.dtable tbody td\.editing\.fill-edit\.col-selected \{ background: var\(--grid-sel-bg\); \}/)
  assert.match(css, /\.dtable td\.editing\.fill-edit input \{ background: transparent; color: var\(--grid-sel-fg\); caret-color: var\(--grid-sel-fg\); padding: 0 12px; \}/)
})

test('多列/整列/框选/整行选区下直接打字也能进入编辑（落在合理的起始格）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const s = grid.indexOf('const cellEditTarget')
  assert.ok(s > 0)
  const e = grid.indexOf('F2 编辑当前活动单元格', s)
  const body = grid.slice(s, e)
  assert.match(body, /if \(selMode === 'col'\)[\s\S]*?visibleColumns\.find\(c => selectedCols\.includes\(c\)\)[\s\S]*?rows\.findIndex\(\(_, i\) => !delRows\.includes\(i\)\)/, '整列选区：首行首个选中列')
  assert.match(body, /if \(selMode === 'row'\)[\s\S]*?selected \?\?[\s\S]*?visibleColumns\[0\]/, '整行选区：选中行首列')
  assert.match(body, /if \(sparseCells\.size\)[\s\S]*?if \(activeCell\) return activeCell[\s\S]*?return best/, '离散点选：活动格或最左上所选格')
  assert.match(body, /if \(cellAnchor && activeCell\) return cellAnchor/, '矩形框选：编辑锚点而非拖动终点')
  const f2Start = grid.indexOf('F2 编辑当前活动单元格')
  const f2 = grid.slice(f2Start, grid.indexOf('直接打字', f2Start))
  assert.ok(f2.includes('const cell = cellEditTarget()'), 'F2 与打字共用落点解析')
})

test('编辑/暂存阶段不校验不提示，点 ✓ 提交时才统一校验', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const cs = grid.indexOf('const commit = async')
  const ce = grid.indexOf('const tabMove', cs)
  assert.ok(cs > 0 && ce > cs)
  const commitBody = grid.slice(cs, ce)
  const stage = commitBody.indexOf('if (stageEdits)')
  assert.ok(stage > 0, 'commit 应走暂存分支')
  assert.ok(!commitBody.slice(0, stage).includes('validateCellValue'), '回车暂存之前不得校验/提示')
  assert.ok(!commitBody.slice(0, stage).includes('超过列长度上限'))
  const as = grid.indexOf('const applyPendingInner')
  const ae = grid.indexOf('let ok = 0', as)
  assert.ok(as > 0 && ae > as)
  const applyBody = grid.slice(as, ae)
  assert.ok(applyBody.includes('validateCellValue(c.value, columnTypes[c.col], t)'), '点 ✓ 提交时必须校验暂存格')
  assert.ok(applyBody.includes('validateCellValue(v, columnTypes[c], t)'), '点 ✓ 提交时必须校验新增行')
})

test('提交校验失败定位到具体单元格，不整行选中', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const as = grid.indexOf('const applyPendingInner')
  const ae = grid.indexOf('let ok = 0', as)
  const body = grid.slice(as, ae)
  assert.match(body, /locateCell\(c\.row, c\.col\)/, '暂存格校验失败要选中出错的那一格')
  assert.match(body, /locateCell\(idx, c\)/, '新增行校验失败要选中出错的那一格')
  assert.ok(!/setSelected\(/.test(body), '提交校验失败不得整行选中')
  const ls = grid.indexOf('const locateCell')
  assert.ok(ls > 0)
  const loc = grid.slice(ls, ls + 500)
  assert.match(loc, /setSelected\(null\)/)
  assert.match(loc, /setActiveCell\(\{ row, col \}\)/)
  assert.match(loc, /setCellAnchor\(\{ row, col \}\)/)
  assert.match(loc, /scrollHitIntoView\(\{ row, col \}\)/)
})

test('应用失败：定位出错单元格并给出状态栏原因（M-03）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const start = grid.indexOf('const tail = autoSkipped')
  const end = grid.indexOf('// 纯修改/删除', start)
  assert.ok(start > 0 && end > start)
  const body = grid.slice(start, end)
  assert.match(body, /locateCell\(fr, fcol\)/)
  assert.ok(!body.includes('（第 {n} 行 · {c} 列）'), '不拼接行列表述')
  assert.match(body, /const f = firstErr \? friendly\(firstErr\) : null/, '失败必须解析原因')
  assert.match(body, /toast\(`\$\{t\('应用完成：成功 \{ok\} 处，失败 \{fail\} 处'/, '失败必须 toast + 状态栏提示，不能静默回滚')
  assert.ok(!read('src/shared/i18n.ts').includes('（第 {n} 行 · {c} 列）'))
})

test('DataGrid 接线：原始主键定位 + 列宽模块记忆恢复', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /planRowUpdates\(cells, sourceRows, pks/)
  assert.doesNotMatch(grid, /key\[k\] = rows\[/)
  assert.match(grid, /userWidthsCache\.get\(widthCacheKey\)/)
  assert.match(grid, /userWidthsCache\.set\(widthCacheKey, next\)/)
  assert.doesNotMatch(grid, /useEffect\(\(\) => \{ setUserWidths\(\{\}\) \}/)
})

test('新增行编辑中点应用不丢最后字段，校验失败暂存保留，连点互斥', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /effectiveRows\[idx\]\?\.\[c\]/)
  assert.match(grid, /setPending\(next\)/)
  assert.match(grid, /applyingRef\.current/)
  assert.match(grid, /planRowUpdates\(liveCells, sourceRows, pks/)
})

test('提交纯修改原地落位：不需刷新、总数不变、行号不平移', () => {
  const source = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]
  const effective = [{ id: 1, name: 'x' }, source[1]]
  const committed = applyCommitOutcome(effective, source, {})
  assert.equal(committed.needsRefresh, false)
  assert.equal(committed.totalDelta, 0)
  assert.deepEqual(committed.rows, effective)
  assert.equal(committed.indexMap.get(0), 0)
  assert.equal(committed.indexMap.get(1), 1)
})

test('提交删除/新增：删行原地移除平移，新增成功才无缝刷新补生成值', () => {
  const source = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const effective = [...source, { id: null, name: 'new' }]
  const committed = applyCommitOutcome(effective, source, {
    deletedRows: new Set([0]), insertedRows: new Set([3])
  })
  assert.deepEqual(committed.rows.map(r => r.id), [2, 3, null])
  assert.equal(committed.totalDelta, 0)
  assert.equal(committed.needsRefresh, true)
  assert.equal(committed.indexMap.get(0), null)
  assert.equal(committed.indexMap.get(1), 0)
  assert.equal(nearestCommittedIndex(committed.indexMap, 0, committed.rows.length), 0)
  assert.equal(nearestCommittedIndex(committed.indexMap, 3, committed.rows.length), 2)
})

test('提交失败原地回滚：失败格还原、失败新增移除、失败删除保留，不需刷新', () => {
  const source = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]
  const effective = [{ id: 1, name: 'x' }, { id: 2, name: 'y' }, { id: null, name: 'new' }]
  const committed = applyCommitOutcome(effective, source, {
    failedCells: [{ row: 0, col: 'name', value: 'x' }],
    failedInsertRows: new Set([2])
  })
  assert.deepEqual(committed.rows, [{ id: 1, name: 'a' }, { id: 2, name: 'y' }])
  assert.equal(committed.needsRefresh, false)
  assert.equal(committed.totalDelta, 0)
  assert.equal(nearestCommittedIndex(new Map([[0, null]]), 0, 0), null)
})

test('提交不重挂载接线：网格原地回写，表页/查询页无缝刷新保留旧数据', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.match(grid, /applyCommitOutcome\(effectiveRows, sourceRows/)
  assert.match(grid, /committedRowsRef\.current === sourceRows/)
  assert.match(grid, /preserveScrollOnCommit\(committed\.needsRefresh\)/)
  assert.match(grid, /if \(committed\.needsRefresh\) \{\s*\n\s*if \(onSeamlessRefresh\) onSeamlessRefresh\(\)/)
  // 纯修改/删除不再无条件整表重取（旧尾巴已删除）
  assert.doesNotMatch(grid, /toast\(fail[\s\S]{0,400}if \(onRefresh\) onRefresh\(\); else onChanged\?\.\(\)\n  \}/)
  const table = read('src/renderer/src/components/TableDataView.tsx')
  assert.match(table, /onRowsCommitted=\{\(rows, totalDelta\)/)
  assert.match(table, /onSeamlessRefresh=\{\(\) => void load\(undefined, true\)\}/)
  assert.match(table, /if \(!seamless\) \{ setLoading\(true\); setError\(null\) \}/)
  const query = read('src/renderer/src/components/QueryEditor.tsx')
  assert.match(query, /onSeamlessRefresh=\{refreshResultSeamless\}/)
  assert.match(query, /if \(!seamless\) \{ setResult\(null\)/)
  assert.match(query, /if \(seamlessRunRef\.current\) return/)
  assert.match(query, /onRowsCommitted=\{\(rows, totalDelta\)/)
})

test('批量提交暂存修改挂中央浮层：逐条写库推进进度，结束必清、不残留', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx').replace(/\r\n/g, '\n')
  assert.match(grid, /const \[applyProgress, setApplyProgress\] = useState<\{ done: number; total: number \} \| null>\(null\)/)
  // 总数 = 新增行 + 合并后的 UPDATE 计划 + 删除行；校验通过才开始计进度
  assert.match(grid, /const totalSteps = newRows\.length \+ plans\.length \+ delRows\.length/)
  assert.match(grid, /if \(totalSteps > 0\) setApplyProgress\(\{ done: 0, total: totalSteps \}\)/)
  // 每条 await 写库之后推进一格（新增含跳过分支、更新、删除）
  const ins = grid.indexOf('for (const idx of newRows) {', grid.indexOf('const totalSteps = newRows.length'))
  const upd = grid.indexOf('for (const plan of plans) {', ins)
  const del = grid.indexOf('for (const idx of delRows) {', upd)
  assert.ok(ins > 0 && upd > ins && del > upd)
  assert.ok(grid.slice(ins, upd).includes('const res = await window.api.data.insert'), 'insert loop')
  assert.ok(grid.slice(ins, upd).split('tick()').length - 1 >= 2, '新增成功/失败与跳过分支都推进进度')
  assert.ok(grid.slice(upd, del).includes('const res = await window.api.data.update'))
  assert.ok(grid.slice(upd, del).includes('tick()'))
  assert.ok(grid.slice(del).includes('const res = await window.api.data.remove'))
  assert.ok(grid.slice(del, del + 500).includes('tick()'))
  // 浮层挂在 .grid-wrap 内（position:relative），带进度文案、无停止按钮；结束清理进度
  assert.match(grid, /\{applyProgress && \(\s*<BusyOverlay active label=\{t\('正在应用修改 \{done\}\/\{total\}', \{ done: applyProgress\.done, total: applyProgress\.total \}\)\} \/>\s*\)\}/)
  assert.match(grid, /finally \{ applyingRef\.current = false; setApplyProgress\(null\); onApplyingChange\?\.\(false\) \}/)
  const ov = read('src/renderer/src/components/BusyOverlay.tsx')
  assert.match(ov, /label\?: string/)
  assert.match(ov, /label && <span className="busy-label">\{label\}<\/span>/)
  assert.match(read('src/renderer/src/styles.css'), /\.busy-label \{/)
  const i18n = read('src/shared/i18n.ts')
  assert.ok(i18n.includes("'正在应用修改 {done}/{total}'"))
  assert.ok(i18n.includes("'已耗时 {s} 秒'"))
})

test('批量修改进行中点击执行：只提示「数据正在修改中」，不并发跑查询（按钮与快捷键同拦）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx').replace(/\r\n/g, '\n')
  assert.match(grid, /onApplyingChange\?: \(applying: boolean\) => void/)
  // 进入/结束都同步通知外层，避免渲染延迟留出点击空窗
  assert.match(grid, /onApplyingChange\?\.\(true\)\s*\n\s*try \{ await applyPendingInner\(\) \}/)
  const q = read('src/renderer/src/components/QueryEditor.tsx').replace(/\r\n/g, '\n')
  assert.match(q, /const applyingEditsRef = useRef\(false\)/)
  assert.match(q, /const onApplyingChange = useCallback\(\(applying: boolean\) => \{ applyingEditsRef\.current = applying \}, \[\]\)/)
  assert.match(q, /onApplyingChange=\{onApplyingChange\}/)
  // 拦截必须在 runOnce 最前面：快捷键/按钮都走 run，不能先清理装载区或跑 SQL
  const rs = q.indexOf("const runOnce = async (mode: 'auto'")
  assert.ok(rs > 0)
  const rb = q.slice(rs, rs + 900)
  assert.match(rb, /if \(applyingEditsRef\.current\) \{\s*\n\s*const msg = t\('数据正在修改中，请稍候再执行'\)\s*\n\s*useStore\.getState\(\)\.setStatusInfo\(/)
  assert.match(rb, /useStore\.getState\(\)\.toast\(msg, 'info', \{ important: true \}\)/)
  assert.ok(rb.indexOf('applyingEditsRef.current') < rb.indexOf('pickSql()'), '拦截要早于解析/执行 SQL')
  assert.ok(rb.indexOf('applyingEditsRef.current') < rb.indexOf('viewRef.current'), '拦截要早于收起补全等副作用')
  assert.ok(read('src/shared/i18n.ts').includes("'数据正在修改中，请稍候再执行'"))
})
