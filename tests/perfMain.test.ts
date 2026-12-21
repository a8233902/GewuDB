import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TtlCache, deferredJoinSql, isMutatingText, DEEP_OFFSET } from '../src/main/db/perf'
import { BaseAdapter } from '../src/main/db/base'
import type { ConnectionConfig, DbObject, TableMeta, QueryResult, DataPageResult } from '../src/shared/types'

// ——— TtlCache：去重 / TTL / 失效 / 失败不缓存 ———

test('TtlCache: 并发同 key 只加载一次，TTL 内复用', async () => {
  const c = new TtlCache<number>()
  let loads = 0
  const loader = async () => { loads++; await new Promise(r => setTimeout(r, 10)); return loads }
  const [a, b] = await Promise.all([c.get('k', 1000, loader), c.get('k', 1000, loader)])
  assert.equal(a, 1); assert.equal(b, 1); assert.equal(loads, 1)
  assert.equal(await c.get('k', 1000, loader), 1)
  assert.equal(loads, 1)
})

test('TtlCache: 过期重载、失败不缓存、前缀失效', async () => {
  const c = new TtlCache<number>()
  let n = 0
  const loader = async () => ++n
  assert.equal(await c.get('db\0t\0x', 1, loader), 1)
  await new Promise(r => setTimeout(r, 5))
  assert.equal(await c.get('db\0t\0x', 1000, loader), 2)
  c.deletePrefix('db\0t\0')
  assert.equal(await c.get('db\0t\0x', 1000, loader), 3)
  await assert.rejects(c.get('bad', 1000, async () => { throw new Error('x') }))
  assert.equal(await c.get('bad', 1000, loader), 4)
})

test('TtlCache: 加载中被失效的结果不写回缓存', async () => {
  const c = new TtlCache<number>()
  let resolve!: (v: number) => void
  const p = c.get('k', 1000, () => new Promise<number>(r => { resolve = r }))
  c.clear()
  resolve(42)
  assert.equal(await p, 42)
  let loads = 0
  assert.equal(await c.get('k', 1000, async () => ++loads), 1)
})

// ——— 写语句判定（缓存失效） ———

test('isMutatingText: SQL/Redis/Mongo 写判定', () => {
  for (const s of [
    'INSERT INTO t VALUES (1)', 'create table t (id int)', 'WITH x AS (SELECT 1) DELETE FROM t',
    'ALTER TABLE t ADD c int', 'SET foo bar', 'HSET h f v', 'FLUSHDB',
    'db.users.insertOne({})', 'db.users.updateMany({}, {})', '-- note\nDROP TABLE t'
  ]) assert.equal(isMutatingText(s), true, s)
  for (const s of [
    'SELECT * FROM t', 'GET foo', 'HGETALL h', 'SHOW TABLES', 'EXPLAIN SELECT 1',
    'db.users.find({})', 'BEGIN', 'COMMIT'
  ]) assert.equal(isMutatingText(s), false, s)
})

// ——— 深分页延迟关联 ———

test('deferredJoinSql: 浅页/无主键不启用，深页生成子查询只取主键', () => {
  const base = {
    tableRef: '`db`.`t`', pkCols: ['id'], whereSql: ' WHERE `a` = ?',
    sorts: [{ field: 'created', order: 'desc' as const }],
    quote: (s: string) => '`' + s + '`', limit: 100, dialect: 'limit' as const
  }
  assert.equal(deferredJoinSql({ ...base, offset: DEEP_OFFSET - 1 }), null)
  assert.equal(deferredJoinSql({ ...base, offset: DEEP_OFFSET, pkCols: [] }), null)
  const sql = deferredJoinSql({ ...base, offset: 100000 })!
  assert.match(sql, /SELECT t\.\* FROM `db`\.`t` t JOIN \(SELECT `id` FROM `db`\.`t` WHERE `a` = \? ORDER BY `created` DESC, `id` ASC LIMIT 100 OFFSET 100000\) k ON t\.`id` = k\.`id`/)
  // 平局裁决补主键
  assert.match(sql, /ORDER BY t\.`created` DESC, t\.`id` ASC$/)
})

test('deferredJoinSql: MSSQL OFFSET/FETCH 与复合主键', () => {
  const sql = deferredJoinSql({
    tableRef: '"db"."dbo"."t"', pkCols: ['a', 'b'], whereSql: '',
    sorts: [], quote: s => '"' + s + '"', offset: 5000, limit: 50, dialect: 'mssql'
  })!
  assert.match(sql, /SELECT "a", "b" FROM/)
  assert.match(sql, /OFFSET 5000 ROWS FETCH NEXT 50 ROWS ONLY/)
  assert.match(sql, /ON t\."a" = k\."a" AND t\."b" = k\."b"/)
  // 无排序时按主键定序
  assert.match(sql, /ORDER BY "a" ASC, "b" ASC/)
})

// ——— BaseAdapter 缓存包装与失效 ———

class FakeAdapter extends BaseAdapter {
  calls = { objects: 0, meta: 0, props: 0, distinct: 0 }
  async connect(): Promise<void> { /* noop */ }
  async close(): Promise<void> { /* noop */ }
  async listDatabases(): Promise<string[]> { return ['db'] }
  async listObjectsFresh(database: string): Promise<DbObject[]> {
    this.calls.objects++
    return [{ kind: 'table', name: 't', container: database }]
  }
  async tableMetaFresh(_database: string, table: string): Promise<TableMeta> {
    this.calls.meta++
    return { name: table, kind: 'table', columns: [], primaryKeys: ['id'] }
  }
  async queryFresh(): Promise<QueryResult> {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false }
  }
  async pageFresh(): Promise<DataPageResult> {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false, total: 0 }
  }
  async insertFresh() { return { ok: true, message: '' } }
  async updateFresh() { return { ok: true, message: '' } }
  async removeFresh() { return { ok: true, message: '' } }
  async cancel(): Promise<void> { /* noop */ }
  override async distinctValuesFresh(): Promise<string[]> { this.calls.distinct++; return ['a'] }
  override async createObjectFresh(): Promise<void> { /* noop */ }
  countViaCache(loader: () => Promise<number>): Promise<number> {
    return this.cachedCount('db', 't', 'where', loader)
  }
}

const cfg = { id: 'x', name: 'x', type: 'mysql', host: 'h', port: 3306, user: 'u' } as unknown as ConnectionConfig

test('BaseAdapter: 元数据缓存命中且返回副本，DDL 全清、DML 只清表级', async () => {
  const a = new FakeAdapter(cfg)
  const o1 = await a.listObjects('db')
  o1[0].name = 'mutated'
  const o2 = await a.listObjects('db')
  assert.equal(a.calls.objects, 1)
  assert.equal(o2[0].name, 't') // 副本隔离，缓存未被污染

  await a.tableMeta('db', 't'); await a.tableMeta('db', 't')
  assert.equal(a.calls.meta, 1)
  await a.tableProperties('db', 't'); await a.tableProperties('db', 't')
  assert.equal(a.calls.meta, 1) // 属性与 tableMeta 共享缓存

  let counts = 0
  assert.equal(await a.countViaCache(async () => ++counts), 1)
  assert.equal(await a.countViaCache(async () => ++counts), 1)

  // DML：清 meta/计数，不清对象列表
  await a.insert('db', 't', { id: 1 })
  await a.tableMeta('db', 't')
  assert.equal(a.calls.meta, 2)
  assert.equal(await a.countViaCache(async () => ++counts), 2)
  await a.listObjects('db')
  assert.equal(a.calls.objects, 1)

  // 查询窗口写语句：全清
  await a.query('INSERT INTO t VALUES (1)', 'db')
  await a.listObjects('db')
  assert.equal(a.calls.objects, 2)

  // DDL 方法：全清
  await a.createObject('db', 'table', 't2')
  await a.listObjects('db')
  assert.equal(a.calls.objects, 3)

  // 只读查询不清缓存
  await a.query('SELECT 1', 'db')
  await a.listObjects('db')
  assert.equal(a.calls.objects, 3)
})

test('BaseAdapter: distinct 缓存与限流', async () => {
  const a = new FakeAdapter(cfg)
  assert.deepEqual(await a.distinctValues('db', 't', 'c', 99999), ['a'])
  assert.deepEqual(await a.distinctValues('db', 't', 'c', 1000), ['a'])
  assert.equal(a.calls.distinct, 1) // limit 被钳到 1000 后同 key
})

// ——— 备份异步落盘：分片写 + 原子替换 + 取消不留半成品 ———
import { writeBackupFileAsync } from '../src/main/services/backupWrite'
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('writeBackupFileAsync: 大内容完整落盘且无临时残留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gewu-bak-'))
  const target = join(dir, 'a.nb3')
  const body = 'x'.repeat(3 * 1024 * 1024 + 123)
  assert.equal(await writeBackupFileAsync(target, body), true)
  assert.equal(readFileSync(target, 'utf8'), body)
  assert.deepEqual(readdirSync(dir), ['a.nb3'])
})

test('writeBackupFileAsync: 取消时不生成目标文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gewu-bak-'))
  const target = join(dir, 'b.nb3')
  assert.equal(await writeBackupFileAsync(target, 'y'.repeat(2 * 1024 * 1024), () => true), false)
  assert.equal(existsSync(target), false)
  assert.deepEqual(readdirSync(dir), [])
})

test('arrayRowsToObjects: 数组行单遍转换语义不变（NULL/日期/bigint/重复列名）', async () => {
  const { arrayRowsToObjects } = await import('../src/main/db/base')
  const rows = arrayRowsToObjects(
    ['id', 'name', 'created', 'big', 'id'],
    [[1, null, '2026-12-19 12:00:00', 9007199254740993n, 2],
     [3, undefined, null, 4.5, 3]]
  )
  assert.deepEqual(rows[0], { id: 1, id_2: 2, name: null, created: '2026-12-19 12:00:00', big: '9007199254740993' }) // M11 重名列保留两列
  assert.deepEqual(rows[1], { id: 3, id_2: 3, name: null, created: null, big: 4.5 })
})
