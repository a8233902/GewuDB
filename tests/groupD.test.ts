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

test('U-04 redis shape: returnBuffers 的 Buffer/Uint8Array 回复不展开成字节行', () => {
  const buf = (v: string) => Buffer.from(v, 'utf8')
  // string：GET alpha 曾显示 field/value 字节码 97/108/112/104/97 五行
  assert.deepEqual(shapeRedisReply('GET', buf('alpha')).rows, [{ result: 'alpha' }])
  assert.deepEqual(shapeRedisReply('GET', new Uint8Array(buf('alpha'))).rows, [{ result: 'alpha' }])
  assert.deepEqual(shapeRedisReply('SET', buf('OK')).rows, [{ result: 'OK' }])
  assert.deepEqual(shapeRedisReply('TYPE', buf('hash')).rows, [{ result: 'hash' }])
  assert.deepEqual(shapeRedisReply('GET', buf('')).rows, [{ result: '' }])
  // hash：RESP2 扁平 Buffer 数组 / 对象 / RESP3 Map，三种形态同形
  const hashRows = [{ field: 'f1', value: 'v1' }, { field: 'f2', value: 'v2' }]
  assert.deepEqual(shapeRedisReply('HGETALL', [buf('f1'), buf('v1'), buf('f2'), buf('v2')]).rows, hashRows)
  assert.deepEqual(shapeRedisReply('HGETALL', { f1: buf('v1'), f2: buf('v2') }).rows, hashRows)
  assert.deepEqual(shapeRedisReply('HGETALL', new Map<any, any>([[buf('f1'), buf('v1')], ['f2', 'v2']])).rows, hashRows)
  assert.deepEqual(shapeRedisReply('HGETALL', []).columns, ['field', 'value'])
  // list/set：Buffer 元素曾变无列字符串行（网格 0 条）
  assert.deepEqual(shapeRedisReply('LRANGE', [buf('a'), buf('b')]).rows,
    [{ index: 0, value: 'a' }, { index: 1, value: 'b' }])
  assert.deepEqual(shapeRedisReply('SMEMBERS', [buf('m1'), buf('m2')]).rows,
    [{ index: 0, value: 'm1' }, { index: 1, value: 'm2' }])
  assert.deepEqual(shapeRedisReply('SMEMBERS', new Set<any>([buf('m1')])).rows, [{ index: 0, value: 'm1' }])
  assert.deepEqual(shapeRedisReply('LRANGE', []).columns, ['index', 'value'])
  // zset：无分数 index/value；WITHSCORES 扁平配对与 RESP3 对数组都 member/score
  assert.deepEqual(shapeRedisReply('ZRANGE', [buf('m1'), buf('m2')], ['z', '0', '-1']).rows,
    [{ index: 0, value: 'm1' }, { index: 1, value: 'm2' }])
  const scored = [{ member: 'm1', score: 1.5 }, { member: 'm2', score: 2 }]
  assert.deepEqual(shapeRedisReply('ZRANGE', [buf('m1'), buf('1.5'), buf('m2'), buf('2')],
    ['z', '0', '-1', 'WITHSCORES']).rows, scored)
  assert.deepEqual(shapeRedisReply('ZREVRANGE', [[buf('m1'), buf('1.5')], [buf('m2'), 2]],
    ['z', '0', '-1', 'withscores']).rows, scored)
  // 标量整数：TTL/EXISTS 单行 result，不算 affected
  assert.deepEqual(shapeRedisReply('TTL', 3600).rows, [{ result: 3600 }])
  assert.deepEqual(shapeRedisReply('EXISTS', 1).rows, [{ result: 1 }])
  assert.equal(shapeRedisReply('EXISTS', 1).affected, undefined)
  assert.deepEqual(shapeRedisReply('DEL', 5).rows, [{ result: 5 }])
  assert.equal(shapeRedisReply('DEL', 5).affected, 5)
  // SCAN 游标/键都是 Buffer
  const scan = shapeRedisReply('SCAN', [buf('0'), [buf('k1'), buf('k2')]])
  assert.deepEqual(scan.rows, [{ index: 0, value: 'k1' }, { index: 1, value: 'k2' }])
  assert.match(scan.info!.zh, /游标 0/)
  // 非 UTF-8 二进制值保真为 __binary，不展开字节
  const bin = shapeRedisReply('GET', Buffer.from([0xff, 0x00, 0x01]))
  assert.equal(bin.rows.length, 1)
  assert.equal((bin.rows[0].result as any).__binary, true)
  const binList = shapeRedisReply('LRANGE', [Buffer.from([0xff])])
  assert.equal((binList.rows[0].value as any).__binary, true)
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
