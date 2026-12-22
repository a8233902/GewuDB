import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Module, { createRequire } from 'node:module'
import type { ConnectionConfig } from '../src/shared/types'

/**
 * P1-2 SQLite 整库副本回归：同一文件多适配器（共享/每标签会话/COUNT）
 * 必须共享同一 sql.js 实例 + 引用计数。
 * 旧实现每适配器一份整库副本：写后其他标签读旧、close 无条件整库
 * 覆盖后关者赢。以下用例钉住：写后读新、缓存同步失效、任意关闭
 * 顺序不丢数据、非最后引用 close 不覆盖文件、最后引用才释放。
 */

// sqlite.ts -> log -> paths -> electron，node 测试里先桩掉 electron 再加载
const fakeUserData = mkdtempSync(join(tmpdir(), 'gewu-sqlite-electron-'))
const moduleAny = Module as any
const origLoad = moduleAny._load
moduleAny._load = function (request: string, ...rest: any[]) {
  if (request === 'electron') return { app: { isPackaged: false, getPath: () => fakeUserData } }
  return origLoad.call(this, request, ...rest)
}
type SqliteModule = typeof import('../src/main/db/sqlite')
const { SqliteAdapter } = createRequire(__filename)('../src/main/db/sqlite') as SqliteModule
type Adapter = InstanceType<typeof SqliteAdapter>

const cfg = (database: string): ConnectionConfig => ({
  id: 'x', name: 'x', type: 'sqlite', host: '', port: 0, user: '', password: '',
  database, color: '', group: '', createdAt: 0
} as ConnectionConfig)

async function withDir(fn: (dir: string, open: (p: string) => Promise<Adapter>) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gewu-sqlite-shared-'))
  const adapters: Adapter[] = []
  const open = async (p: string): Promise<Adapter> => {
    const a = new SqliteAdapter(cfg(p))
    adapters.push(a)
    await a.connect()
    return a
  }
  try {
    await fn(dir, open)
  } finally {
    for (const a of adapters) { try { await a.close() } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true })
  }
}

const count = async (a: Adapter): Promise<number> =>
  Number((await a.query('SELECT COUNT(*) AS n FROM t')).rows[0].n)
const values = async (a: Adapter): Promise<string[]> =>
  (await a.query('SELECT v FROM t ORDER BY id')).rows.map((r: any) => String(r.v))

test('多会话共享同一实例：写后读新，元数据/计数缓存同步失效', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const a = await open(file)
    const b = await open(file)
    // 先把 b 的对象缓存填上旧值，a 建表后 b 必须立刻看到（不能等 TTL）
    assert.deepEqual(await b.listObjects('main'), [])
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    assert.deepEqual((await b.listObjects('main')).map(o => o.name), ['t'])
    // b 的计数缓存先填 0，a 插入后 b 分页总数必须变 1
    assert.equal((await b.page({ database: 'main', table: 't', page: 1, pageSize: 10, filters: {} })).total, 0)
    assert.equal((await a.insert('main', 't', { id: 1, v: 'from-a' })).ok, true)
    assert.deepEqual(await values(b), ['from-a'])
    assert.equal((await b.page({ database: 'main', table: 't', page: 1, pageSize: 10, filters: {} })).total, 1)
    // 反方向同样成立
    assert.equal((await b.insert('main', 't', { id: 2, v: 'from-b' })).ok, true)
    assert.deepEqual(await values(a), ['from-a', 'from-b'])
    // a 的表元数据缓存先填旧结构，b 加列后 a 必须看到新列
    assert.deepEqual((await a.tableMeta('main', 't')).columns.map(c => c.name), ['id', 'v'])
    await b.query('ALTER TABLE t ADD COLUMN w TEXT')
    assert.deepEqual((await a.tableMeta('main', 't')).columns.map(c => c.name), ['id', 'v', 'w'])
  })
})

test('关闭顺序：先关写者/中间者都不丢数据，最后引用才落盘释放', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const a = await open(file)
    const b = await open(file)
    const c = await open(file)
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await a.insert('main', 't', { id: 1, v: 'one' })
    await b.insert('main', 't', { id: 2, v: 'two' })
    await a.close()
    await a.close() // 重复 close 不得重复扣引用（否则关 b 时误判最后引用）
    assert.equal(await a.ping(), false)
    assert.deepEqual(await values(c), ['one', 'two'])
    await b.close()
    // 只剩 c：仍能读写同一实例
    await c.insert('main', 't', { id: 3, v: 'three' })
    assert.equal(await count(c), 3)
    await c.close()
    const d = await open(file)
    assert.deepEqual(await values(d), ['one', 'two', 'three'])
    await d.close()
    // 全部释放后删文件重开应是空库；若引用泄漏会读到内存里的旧库
    rmSync(file)
    const e = await open(file)
    assert.deepEqual(await e.listObjects('main'), [])
  })
})

test('非最后引用 close 不整库覆盖文件（后关者赢回归）', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const a = await open(file)
    const b = await open(file) // b 在 a 写之前打开，旧实现里 b 持有旧副本
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await a.insert('main', 't', { id: 1, v: 'one' })
    await b.close() // 旧实现：b close 把旧副本整库写回，one 消失
    // 直接读文件字节独立验证，不经共享实例
    const initSqlJs = createRequire(__filename)('sql.js')
    const SQL = await initSqlJs()
    const raw = new SQL.Database(readFileSync(file))
    try {
      const r = raw.exec('SELECT v FROM t ORDER BY id')
      assert.deepEqual(r[0].values, [['one']])
    } finally { raw.close() }
    await a.insert('main', 't', { id: 2, v: 'two' })
    await a.close()
    const c = await open(file)
    assert.deepEqual(await values(c), ['one', 'two'])
  })
})

test('路径别名命中同一实例：./ ../ 与符号链接', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const a = await open(file)
    const b = await open(join(dir, 'sub', '..', '.', 'a.db'))
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await a.insert('main', 't', { id: 1, v: 'one' })
    assert.deepEqual(await values(b), ['one'])
    let link: Adapter | null = null
    try {
      symlinkSync(file, join(dir, 'link.db'))
      link = await open(join(dir, 'link.db'))
    } catch { link = null /* 无符号链接权限的平台跳过这一段 */ }
    if (link) {
      assert.deepEqual(await values(link), ['one'])
      await link.insert('main', 't', { id: 2, v: 'two' })
      assert.deepEqual(await values(a), ['one', 'two'])
      await link.close()
    }
    await a.close()
    await b.close()
    const c = await open(file)
    assert.equal(await count(c), link ? 2 : 1)
  })
})

test('并发 connect 同一新文件只打开一份，各写各的互不覆盖', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const [a, b, c] = await Promise.all([open(file), open(file), open(file)])
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await Promise.all([
      a.insert('main', 't', { id: 1, v: 'one' }),
      b.insert('main', 't', { id: 2, v: 'two' }),
      c.insert('main', 't', { id: 3, v: 'three' })
    ])
    assert.equal(await count(a), 3)
    await b.close()
    await a.close()
    await c.close()
    const d = await open(file)
    assert.deepEqual(await values(d), ['one', 'two', 'three'])
  })
})

test('显式事务：事务内写不报错、推迟落盘，ROLLBACK 后其他标签读回旧值', async () => {
  await withDir(async (dir, open) => {
    const file = join(dir, 'a.db')
    const a = await open(file)
    const b = await open(file)
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await a.insert('main', 't', { id: 1, v: 'one' })
    await a.query('BEGIN')
    // export 在事务内报 busy：必须推迟落盘而不是把 INSERT 报成失败
    await a.query("INSERT INTO t (id, v) VALUES (2, 'two')")
    // 共享同一实例：未提交数据对其他标签可见（无事务隔离，钉住现状）
    assert.deepEqual(await values(b), ['one', 'two'])
    await a.query('ROLLBACK')
    assert.deepEqual(await values(b), ['one'])
    // 别的标签开着事务时 insertMany 走 SAVEPOINT，不报错也不误回滚
    await a.query('BEGIN')
    const r = await b.insertMany('main', 't', [{ id: 3, v: 'three' }, { id: 4, v: 'four' }])
    assert.equal(r.ok, true, r.message)
    await a.query('COMMIT')
    assert.deepEqual(await values(a), ['one', 'three', 'four'])
    await a.close()
    await b.close()
    const c = await open(file)
    assert.deepEqual(await values(c), ['one', 'three', 'four'])
  })
})

test('不同文件互不影响；同适配器重复 connect 不重复计数、close 后可重连', async () => {
  await withDir(async (dir, open) => {
    const a = await open(join(dir, 'a.db'))
    const b = await open(join(dir, 'b.db'))
    await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await b.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await a.insert('main', 't', { id: 1, v: 'in-a' })
    await b.insert('main', 't', { id: 1, v: 'in-b' })
    assert.deepEqual(await values(a), ['in-a'])
    assert.deepEqual(await values(b), ['in-b'])
    await a.close()
    assert.deepEqual(await values(b), ['in-b']) // 关 a 不影响 b 的实例

    const file = join(dir, 'c.db')
    const c = await open(file)
    await c.connect() // 重复 connect 同文件：不重复计数
    const d = await open(file)
    await c.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    await c.insert('main', 't', { id: 1, v: 'one' })
    await c.close()
    assert.deepEqual(await values(d), ['one'])
    await d.close()
    // c 已 close 后重连同一适配器：读到落盘数据并可继续写
    await c.connect()
    assert.deepEqual(await values(c), ['one'])
    await c.insert('main', 't', { id: 2, v: 'two' })
    await c.close()
    const e = await open(file)
    assert.deepEqual(await values(e), ['one', 'two'])
  })
})
