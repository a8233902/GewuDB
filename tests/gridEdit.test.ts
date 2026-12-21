import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { planRowUpdates, gridWidthCacheKey, applyCommitOutcome, nearestCommittedIndex } from '../src/shared/gridEdit'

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
