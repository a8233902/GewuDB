import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findDangerousStatements } from '../src/shared/dangerousSql'
import { shapeRedisReply } from '../src/shared/redisReply'
import { packResult } from '../src/shared/resultWire'

const kinds = (sql: string) => findDangerousStatements(sql).map(h => h.kind)

test('danger: DROP / TRUNCATE / ALTER DROP 命中', () => {
  assert.deepEqual(kinds('DROP TABLE t'), ['drop'])
  assert.deepEqual(kinds('drop database if exists app;'), ['drop'])
  assert.deepEqual(kinds('TRUNCATE TABLE t'), ['truncate'])
  assert.deepEqual(kinds('ALTER TABLE t DROP COLUMN c'), ['drop'])
  assert.deepEqual(kinds('SELECT 1; DROP VIEW v; SELECT 2'), ['drop'])
})

test('danger: 无 WHERE 的 DELETE/UPDATE 命中，带 WHERE 放行', () => {
  assert.deepEqual(kinds('DELETE FROM t'), ['delete-no-where'])
  assert.deepEqual(kinds('DELETE FROM t WHERE id = 1'), [])
  assert.deepEqual(kinds('UPDATE t SET a = 1'), ['update-no-where'])
  assert.deepEqual(kinds('UPDATE t SET a = 1 WHERE id = 2'), [])
  assert.deepEqual(kinds('UPDATE t JOIN u ON t.id = u.id SET t.a = 1 WHERE u.x = 1'), [])
  assert.deepEqual(kinds('DELETE t FROM t JOIN u ON t.id = u.id'), ['delete-no-where'])
})

test('danger: WHERE 恒真仍命中，子查询 WHERE 不算外层条件', () => {
  assert.deepEqual(kinds('DELETE FROM t WHERE 1=1'), ['delete-no-where'])
  assert.deepEqual(kinds('UPDATE t SET a = 1 WHERE TRUE'), ['update-no-where'])
  assert.deepEqual(kinds('UPDATE t SET a = (SELECT MAX(x) FROM u WHERE u.id = t.id)'), ['update-no-where'])
  assert.deepEqual(kinds('DELETE FROM t WHERE id IN (SELECT id FROM u WHERE u.x = 1)'), [])
})

test('danger: CTE 包裹的 DELETE/UPDATE 命中', () => {
  assert.deepEqual(kinds('WITH x AS (SELECT 1) DELETE FROM t'), ['delete-no-where'])
  assert.deepEqual(kinds('WITH x AS (SELECT 1) UPDATE t SET a = 1 WHERE id = 1'), [])
})

test('danger: 字符串/注释/标识符里的关键词不误报', () => {
  assert.deepEqual(kinds("SELECT 'DROP TABLE t'"), [])
  assert.deepEqual(kinds('-- DELETE FROM t\nSELECT 1'), [])
  assert.deepEqual(kinds('/* TRUNCATE TABLE t */ SELECT 1'), [])
  assert.deepEqual(kinds('SELECT `delete`, [update] FROM t'), [])
  assert.deepEqual(kinds("INSERT INTO t (note) VALUES ('x; DROP TABLE t')"), [])
})

test('danger: EXPLAIN 与建过程不误报，EXPLAIN ANALYZE 命中', () => {
  assert.deepEqual(kinds('EXPLAIN DELETE FROM t'), [])
  assert.deepEqual(kinds('EXPLAIN ANALYZE DELETE FROM t'), ['delete-no-where'])
  assert.deepEqual(kinds('CREATE PROCEDURE p() BEGIN DELETE FROM t; END'), [])
})

test('danger: Redis FLUSH / Mongo drop 命中，普通命令放行', () => {
  assert.deepEqual(kinds('FLUSHALL'), ['flush'])
  assert.deepEqual(kinds('flushdb'), ['flush'])
  assert.deepEqual(kinds('GET foo'), [])
  assert.deepEqual(kinds('db.users.drop()'), ['mongo-drop'])
  assert.deepEqual(kinds('db.dropDatabase()'), ['mongo-drop'])
})

test('danger: 多语句逐条命中且预览保留原文', () => {
  const hits = findDangerousStatements('DELETE FROM a; UPDATE b SET x = 1 WHERE id = 1; DROP TABLE c')
  assert.deepEqual(hits.map(h => h.kind), ['delete-no-where', 'drop'])
  assert.equal(hits[0].statement, 'DELETE FROM a')
  assert.equal(hits[1].statement, 'DROP TABLE c')
})

test('redis shape: 标量/对象/数组/SCAN/nil 整形', () => {
  assert.deepEqual(shapeRedisReply('SET', 'OK').rows, [{ result: 'OK' }])
  assert.deepEqual(shapeRedisReply('GET', 'v').rows, [{ result: 'v' }])
  const nil = shapeRedisReply('GET', null)
  assert.deepEqual(nil.rows, [])
  assert.deepEqual(nil.columns, ['value'])
  const hash = shapeRedisReply('HGETALL', { a: '1', b: '2' })
  assert.deepEqual(hash.rows, [{ field: 'a', value: '1' }, { field: 'b', value: '2' }])
  const hashArr = shapeRedisReply('HGETALL', ['a', '1', 'b', '2'])
  assert.deepEqual(hashArr.rows, hash.rows)
  const scan = shapeRedisReply('SCAN', ['0', ['k1', 'k2']])
  assert.deepEqual(scan.rows, [{ index: 0, value: 'k1' }, { index: 1, value: 'k2' }])
  assert.match(scan.info!.zh, /游标 0/)
  const list = shapeRedisReply('LRANGE', ['x', 'y'])
  assert.deepEqual(list.rows, [{ index: 0, value: 'x' }, { index: 1, value: 'y' }])
  assert.equal(shapeRedisReply('DEL', 1).affected, 1)
  assert.equal(shapeRedisReply('EXISTS', 0).affected, undefined)
})

test('redis 多结果集经 resultWire 打包后仍逐条保留（中间结果不丢）', () => {
  const mk = (sql: string, reply: any) => {
    const shape = shapeRedisReply(sql.split(' ')[0], reply)
    return { sql, result: { columns: shape.columns || ['result'], rows: shape.rows, rowCount: shape.rows.length, durationMs: 1, truncated: false } }
  }
  const r: any = {
    columns: ['result'], rows: [{ result: 'OK' }], rowCount: 1, durationMs: 3, truncated: false,
    resultSets: [mk('SET k v', 'OK'), mk('GET k', 'v'), mk('HGETALL h', { f: '1' }), mk('EXISTS k', 1)],
    batches: ['SET k v', 'GET k', 'HGETALL h', 'EXISTS k'].map(sql => ({ sql, ok: true, status: 'ok', rowCount: 1, durationMs: 1 }))
  }
  const packed = packResult(r)
  assert.equal(packed.resultSets.length, 4)
  assert.deepEqual(packed.resultSets[1].result.cols, [['v']])
  assert.deepEqual(packed.resultSets[2].result.cols, [['f'], ['1']])
  assert.equal(packed.batches.length, 4)
})
