import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterDepths, buildFilterTree, treeToSql, splitFilterList, formatFilterList, condToSql
} from '../src/shared/filters'
import type { FilterCondition } from '../src/shared/types'

const cond = (field: string, op: FilterCondition['op'], value?: string, join?: 'and' | 'or'): FilterCondition =>
  ({ field, op, value, join })

const opts = (params: any[]) => ({
  quote: (f: string) => `"${f}"`,
  value: (v: any) => { params.push(v); return '?' }
})

test('filterDepths: 括号行与子行同层缩进', () => {
  const rows: FilterCondition[] = [
    cond('a', '=', '1'),
    { kind: 'open', field: '', op: '=', join: 'and' },
    cond('b', '=', '2', 'or'),
    cond('c', '=', '3'),
    { kind: 'close', field: '', op: '=' },
    cond('d', '=', '4')
  ]
  assert.deepEqual(filterDepths(rows), [0, 0, 1, 1, 0, 0])
  assert.deepEqual(filterDepths([]), [])
})

test('treeToSql: a AND (b OR c) 括号分组与参数顺序', () => {
  const rows: FilterCondition[] = [
    cond('a', '=', '1'),
    { kind: 'open', field: '', op: '=', join: 'and' },
    cond('b', '=', '2', 'or'),
    cond('c', '=', '3'),
    { kind: 'close', field: '', op: '=' }
  ]
  const params: any[] = []
  const sql = treeToSql(buildFilterTree(rows), opts(params))
  assert.equal(sql, '"a" = ? AND ("b" = ? OR "c" = ?)')
  assert.deepEqual(params, ['1', '2', '3'])
})

test('condToSql: 非法运算符整行丢弃（防注入白名单）', () => {
  const params: any[] = []
  assert.equal(condToSql(cond('a', '; DROP TABLE t' as any, '1'), opts(params)), '')
  assert.deepEqual(params, [])
})

test('condToSql: contains/isNull/in', () => {
  const params: any[] = []
  assert.equal(condToSql(cond('name', 'contains', 'x'), opts(params)), "\"name\" LIKE ? ESCAPE '\\'")
  assert.deepEqual(params, ['%x%'])
  assert.equal(condToSql(cond('name', 'isNull'), opts([])), '"name" IS NULL')
  const p2: any[] = []
  assert.equal(condToSql(cond('id', 'in', '1, 2,3'), opts(p2)), '"id" IN (?, ?, ?)')
  assert.deepEqual(p2, ['1', '2', '3'])
})

test('splitFilterList: 引号内逗号不拆、双写引号转义、O\'Brien 原样', () => {
  assert.deepEqual(splitFilterList("'north,east', south"), ['north,east', 'south'])
  assert.deepEqual(splitFilterList("'O''Brien', x"), ["O'Brien", 'x'])
  assert.deepEqual(splitFilterList("O'Brien, y"), ["O'Brien", 'y'])
  assert.deepEqual(splitFilterList(''), [])
  assert.deepEqual(splitFilterList('a\nb,,c'), ['a', 'b', 'c'])
})

test('formatFilterList: 单引号包裹并转义', () => {
  assert.equal(formatFilterList(['a', "O'Brien", '']), "'a', 'O''Brien'")
})
