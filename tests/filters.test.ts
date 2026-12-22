import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  filterDepths, buildFilterTree, treeToSql, splitFilterList, formatFilterList, condToSql, filterValuePreviewLiteral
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
  assert.equal(condToSql(cond('name', 'contains', 'x'), opts(params)), "\"name\" LIKE ? ESCAPE '!'")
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

test('U-05 condToSql: % _ \\ ! [ 按字面转义，ESCAPE \'!\' 各方言同形（MySQL 不再语法错误）', () => {
  // 执行侧：四方言占位符/引用/ILIKE 不同，ESCAPE 与绑定 pattern 必须一致
  const dialects = [
    { quote: (f: string) => '`' + f + '`', ph: () => '?', like: 'LIKE' as const }, // MySQL/MariaDB
    { quote: (f: string) => '[' + f + ']', ph: (i: number) => '@p' + i, like: 'LIKE' as const, text: (c: string) => `CAST(${c} AS NVARCHAR(MAX))` }, // MSSQL
    { quote: (f: string) => '"' + f + '"', ph: (i: number) => '$' + (i + 1), like: 'ILIKE' as const, text: (c: string) => `CAST(${c} AS TEXT)` }, // PostgreSQL
    { quote: (f: string) => '"' + f + '"', ph: () => '?', like: 'LIKE' as const, text: (c: string) => `CAST(${c} AS TEXT)` } // SQLite
  ]
  for (const d of dialects) {
    const params: any[] = []
    const sql = condToSql(cond('name', 'contains', '50%_x\\y!z[w'), {
      quote: d.quote, text: (d as any).text, like: d.like,
      value: (v: any) => { params.push(v); return d.ph(params.length - 1) }
    })
    assert.match(sql, /ESCAPE '!'$/)
    assert.ok(!sql.includes("ESCAPE '\\'"), sql) // 旧形在 MySQL 是未终止字面量
    assert.deepEqual(params, ['%50!%!_x\\y!!z![w%'])
  }
  // startsWith/endsWith/notContains 同一套转义
  const p2: any[] = []
  assert.equal(condToSql(cond('name', 'startsWith', '%'), opts(p2)), "\"name\" LIKE ? ESCAPE '!'")
  assert.deepEqual(p2, ['!%%'])
  const p3: any[] = []
  condToSql(cond('name', 'endsWith', '_'), opts(p3))
  assert.deepEqual(p3, ['%!_'])
  const p4: any[] = []
  assert.match(condToSql(cond('name', 'notContains', '%'), opts(p4)), /NOT LIKE \? ESCAPE '!'/)
  assert.deepEqual(p4, ['%!%%'])
})

test('U-05 预览字面量与执行绑定值一致：MySQL 反斜杠双写，其余方言原样', () => {
  assert.equal(filterValuePreviewLiteral('%!%%', true), "'%!%%'")
  assert.equal(filterValuePreviewLiteral('%a\\b%', true), "'%a\\\\b%'")
  assert.equal(filterValuePreviewLiteral('%a\\b%', false), "'%a\\b%'")
  assert.equal(filterValuePreviewLiteral("O'Brien", true), "'O''Brien'")
  // 预览整句：MySQL 含反斜杠值时字面量双写 + ESCAPE '!'，复制执行与绑定参数等价
  const preview = condToSql(cond('name', 'contains', 'a\\%'), {
    quote: (f: string) => '`' + f + '`',
    value: (v: any) => filterValuePreviewLiteral(v, true)
  })
  assert.equal(preview, "`name` LIKE '%a\\\\!%%' ESCAPE '!'")
})
