import { test } from 'node:test'
import assert from 'node:assert/strict'
import { packResult, columnarRowCount } from '../src/shared/resultWire'

test('packResult: 行对象拍平为列式 cols', () => {
  const r: any = {
    columns: ['id', 'name'],
    rows: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }],
    rowCount: 2, durationMs: 1, truncated: false
  }
  const packed = packResult(r)
  assert.equal(packed.columnar, true)
  assert.deepEqual(packed.cols, [[1, 2], ['a', 'b']])
  assert.equal(packed.rows, undefined)
  assert.equal(columnarRowCount(packed), 2)
})

test('packResult: 非结果对象透明、空行不打包 cols', () => {
  assert.equal(packResult(null as any), null)
  const plain: any = { ok: true }
  assert.equal(packResult(plain), plain)
  const empty: any = { columns: ['id'], rows: [], rowCount: 0, durationMs: 0, truncated: false }
  const packed = packResult(empty)
  assert.equal(packed.cols, undefined)
  assert.equal(columnarRowCount(packed), 0)
})

test('packResult: 多结果集递归打包', () => {
  const r: any = {
    columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false,
    resultSets: [{ sql: 'SELECT 1', result: { columns: ['x'], rows: [{ x: 9 }], rowCount: 1, durationMs: 0, truncated: false } }]
  }
  const packed = packResult(r)
  assert.deepEqual(packed.resultSets[0].result.cols, [[9]])
})
