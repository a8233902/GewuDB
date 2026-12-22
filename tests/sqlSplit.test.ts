import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  smartSplit, splitStatements, hasExecutableSql, quoteIdent, buildWhere, sanitize, makeResult
} from '../src/main/db/base'
import { likePatternFor } from '../src/shared/batchM'

test('smartSplit: 引号/注释/美元引号内的分号不切', () => {
  assert.deepEqual(smartSplit("SELECT ';'; SELECT 2"), ["SELECT ';'", 'SELECT 2'])
  assert.deepEqual(smartSplit('SELECT 1 -- ;\n; SELECT 2'), ['SELECT 1 -- ;', 'SELECT 2'])
  assert.deepEqual(smartSplit('SELECT /* ; */ 1; SELECT 2'), ['SELECT /* ; */ 1', 'SELECT 2'])
  assert.deepEqual(
    smartSplit('CREATE FUNCTION f() RETURNS void AS $$ BEGIN RAISE NOTICE \';\'; END $$ LANGUAGE plpgsql; SELECT 1'),
    ["CREATE FUNCTION f() RETURNS void AS $$ BEGIN RAISE NOTICE ';'; END $$ LANGUAGE plpgsql", 'SELECT 1']
  )
  assert.deepEqual(smartSplit(''), [])
  assert.deepEqual(smartSplit('SELECT 1'), ['SELECT 1'])
})

test('splitStatements: MySQL DELIMITER 与复合对象不切碎', () => {
  const proc = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;'
  assert.deepEqual(splitStatements(proc, 'mysql'), [
    'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
    'SELECT 3'
  ])
  const bare = 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END'
  assert.deepEqual(splitStatements(bare, 'mysql'), [bare])
})

test('splitStatements: SQL Server GO 批分隔、纯注释剔除', () => {
  assert.deepEqual(splitStatements('SELECT 1\nGO\nSELECT 2; SELECT 3', 'mssql'), ['SELECT 1', 'SELECT 2', 'SELECT 3'])
  assert.deepEqual(splitStatements('-- 只有注释\n; /* 块 */', 'postgres'), [])
})

test('hasExecutableSql', () => {
  assert.equal(hasExecutableSql('-- 说明'), false)
  assert.equal(hasExecutableSql("SELECT '--x'"), true)
  assert.equal(hasExecutableSql('   '), false)
})

test('quoteIdent: 内部引号双写转义', () => {
  assert.equal(quoteIdent('a"b'), '"a""b"')
  assert.equal(quoteIdent('a`b', '`'), '`a``b`')
})

test('buildWhere: 参数化占位符与 legacy contains', () => {
  const d = { quote: (n: string) => `\`${n}\``, ph: (_i: number) => '?' }
  const r = buildWhere([{ field: 'id', op: '=', value: '7' }], d)
  assert.equal(r.sql, '`id` = ?')
  assert.deepEqual(r.params, ['7'])
  const legacy = buildWhere(undefined, d, { name: 'x' })
  assert.equal(legacy.sql, "`name` LIKE ? ESCAPE '!'") // U-05：MySQL 下 ESCAPE '\\' 是语法错误
  assert.deepEqual(legacy.params, ['%x%'])
  const pg = buildWhere(
    [{ field: 'a', op: '=', value: '1' }, { field: 'b', op: '=', value: '2' }],
    { quote: (n: string) => `"${n}"`, ph: (i: number) => `$${i + 1}` }
  )
  assert.equal(pg.sql, '"a" = $1 AND "b" = $2')
})

test('sanitize: bigint/Date/Buffer/嵌套转 JSON 安全值', () => {
  assert.equal(sanitize(10n), '10')
  assert.equal(sanitize(null), null)
  assert.match(sanitize(new Date('2026-01-01T00:00:00Z')), /^2026-01-01T\d{2}:00:00[+-]\d{2}:\d{2}$/) // M12 本地墙钟+偏移，瞬时时刻不变
  assert.deepEqual(sanitize({ a: 1n, b: [2n] }), { a: '1', b: ['2'] })
})

test('makeResult: maxRows 截断与列名', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i }))
  const r = makeResult(rows, Date.now(), { maxRows: 3 })
  assert.equal(r.rowCount, 3)
  assert.equal(r.truncated, true)
  assert.deepEqual(r.columns, ['id'])
})

test('likePatternFor contains（L2：原 base.likePattern 死代码已删，统一走 batchM）', () => {
  assert.equal(likePatternFor('contains', 'abc'), '%abc%')
  assert.equal(likePatternFor('contains', '%a%'), '%!%a!%%') // M9/U-05 通配符按字面转义（ESCAPE '!'）
  assert.equal(likePatternFor('contains', ''), '%%')
})
