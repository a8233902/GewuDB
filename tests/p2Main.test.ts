import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BaseAdapter } from '../src/main/db/base'
import Module, { createRequire } from 'node:module'

// 适配器 -> log -> paths -> electron，node 测试里先桩掉 electron 再加载（同 sqliteShared）
const fakeUserData = mkdtempSync(join(tmpdir(), 'gewu-p2-electron-'))
const moduleAny = Module as any
const origLoad = moduleAny._load
moduleAny._load = function (request: string, ...rest: any[]) {
  if (request === 'electron') return { app: { isPackaged: false, getPath: () => fakeUserData } }
  return origLoad.call(this, request, ...rest)
}
const req = createRequire(__filename)
const { createAdapter } = req('../src/main/db/index') as typeof import('../src/main/db/index')
const { MysqlAdapter } = req('../src/main/db/mysql') as typeof import('../src/main/db/mysql')
const { MSSqlAdapter } = req('../src/main/db/mssql') as typeof import('../src/main/db/mssql')
const { PostgresAdapter } = req('../src/main/db/postgres') as typeof import('../src/main/db/postgres')
const { MongoAdapter } = req('../src/main/db/mongodb') as typeof import('../src/main/db/mongodb')
const { RedisAdapter } = req('../src/main/db/redis') as typeof import('../src/main/db/redis')
import {
  DelimitedParser, parseDelimited, readTableFile, readTableFileAsync, inspectTableFileAsync
} from '../src/main/services/tabular'
import type { ConnectionConfig, DataPageResult, QueryResult, TableMeta } from '../src/shared/types'

const dir = mkdtempSync(join(tmpdir(), 'gewudb-p2-'))
const read = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8')
const cfgOf = (type: string): ConnectionConfig => ({
  id: 'x', name: 'x', type, host: '127.0.0.1', port: 3306, user: 'u'
} as unknown as ConnectionConfig)

// ——— P2-1 驱动懒加载 ———

test('P2-1: db/index 无静态适配器 import，按类型动态 import；tunnel ssh2 懒加载', () => {
  const src = read('src/main/db/index.ts')
  assert.ok(!/^import .* from '\.\/(mysql|mssql|mongodb|postgres|redis|sqlite)'/m.test(src), '不得静态 import 适配器')
  for (const m of ['mysql', 'mssql', 'mongodb', 'postgres', 'redis', 'sqlite']) {
    assert.ok(src.includes(`await import('./${m}')`), `缺动态 import ${m}`)
  }
  assert.ok(src.includes('export async function createAdapter'))
  const tunnel = read('src/main/services/tunnel.ts')
  assert.ok(!/^import \{ Client/m.test(tunnel), 'ssh2 不得静态值 import')
  assert.ok(tunnel.includes("await import('ssh2')"))
  const tabular = read('src/main/services/tabular.ts')
  assert.ok(!/^import .*fast-xml-parser/m.test(tabular), 'fast-xml-parser 不得静态 import')
  assert.ok(read('electron.vite.config.ts').includes('inlineDynamicImports: false'),
    '构建必须拆 chunk，禁止把动态 import 内联回主包')
})

test('P2-1: createAdapter 异步构造且角色透传，未知类型拒绝', async () => {
  const a = await createAdapter(cfgOf('sqlite'), { role: 'session' })
  assert.ok(a instanceof BaseAdapter)
  assert.equal(a.role, 'session')
  const b = await createAdapter(cfgOf('mysql'), { role: 'shared' })
  assert.equal(b.role, 'shared')
  await assert.rejects(createAdapter(cfgOf('oracle' as any)), /不支持的数据库类型/)
})

// ——— P2-2 导入异步解析 ———

test('P2-2: DelimitedParser 逐字分块与整段解析逐字等价（引号/CRLF/BOM/空串NULL）', () => {
  const text = '\uFEFFa,b,code,note\r\n"",,00123,"x\r\ny""z"\r\n1,2.5,3,\n"multi\nline",,,""\r\n\r\n'
  const whole = parseDelimited(text, ',', true)
  const parser = new DelimitedParser(',', true)
  const chunked: any[] = []
  for (const ch of text) chunked.push(...parser.feed(ch))
  chunked.push(...parser.finish())
  assert.deepEqual(chunked, whole)
  assert.deepEqual(whole[0], { a: '', b: null, code: '00123', note: 'x\r\ny"z' })
  assert.deepEqual(whole[1], { a: 1, b: 2.5, code: 3, note: null })
  assert.equal(whole[2].note, '')
  // TSV 不做数字强制
  const tsv = new DelimitedParser('\t')
  const rows = [...tsv.feed('a\tb\n1\t""\n'), ...tsv.finish()]
  assert.deepEqual(rows, [{ a: '1', b: '' }])
})

test('P2-2: 行数上限在解析中途判定', () => {
  const parser = new DelimitedParser(',', true)
  parser.feed('a\n')
  parser.rowCount = 1000000
  assert.throws(() => parser.feed('1\n'), /导入行数超过上限 1000000/)
})

test('P2-2: CSV 流式异步读取与同步等价，预检只计数取样，可取消', async () => {
  const lines = ['id,name,note']
  for (let i = 0; i < 20000; i++) lines.push(`${i},"n,${i}",${i % 3 === 0 ? '""' : ''}`)
  const p = join(dir, 'big.csv')
  writeFileSync(p, lines.join('\n'), 'utf8')
  const rows = await readTableFileAsync(p)
  assert.equal(rows.length, 20000)
  assert.deepEqual(rows[0], { id: 0, name: 'n,0', note: '' })
  assert.deepEqual(rows[1], { id: 1, name: 'n,1', note: null })
  const info = await inspectTableFileAsync(p)
  assert.deepEqual(info.columns, ['id', 'name', 'note'])
  assert.equal(info.rows, 20000)
  assert.equal(info.samples.length, 5)
  await assert.rejects(readTableFileAsync(p, { isCancelled: () => true }), /已取消/)
})

test('P2-2: JSON/XML/XLSX 走 worker 解析与同步语义一致（空串/NULL 不回退）', async () => {
  const rows = [{ id: 1, name: '', note: null }, { id: 2, name: null, note: 'x' }]
  const pj = join(dir, 'a.json')
  writeFileSync(pj, JSON.stringify(rows), 'utf8')
  assert.deepEqual(await readTableFileAsync(pj, { workerMinBytes: 0 }), rows)
  const infoJ = await inspectTableFileAsync(pj, { workerMinBytes: 0 })
  assert.equal(infoJ.rows, 2)
  assert.deepEqual(infoJ.columns, ['id', 'name', 'note'])

  const px = join(dir, 'a.xml')
  writeFileSync(px, '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n'
    + '  <row><col name="id">1</col><col name="name"></col><col name="note" nil="true"></col></row>\n'
    + '  <row><col name="id">2</col><col name="name" nil="true"></col><col name="note">x</col></row>\n</rows>', 'utf8')
  const xmlRows = await readTableFileAsync(px, { workerMinBytes: 0 })
  assert.deepEqual(xmlRows, readTableFile(px))
  assert.equal(xmlRows[0].name, '')
  assert.equal(xmlRows[0].note, null)

  const XLSX = require('xlsx')
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Sheet1')
  const pe = join(dir, 'a.xlsx')
  XLSX.writeFile(wb, pe)
  const xRows = await readTableFileAsync(pe, { workerMinBytes: 0 })
  assert.equal(xRows.length, 2)
  assert.equal(xRows[0].name, '')
  assert.equal(xRows[0].note, null)
  assert.equal(xRows[1].name, null)
  const infoX = await inspectTableFileAsync(pe, { workerMinBytes: 0 })
  assert.equal(infoX.rows, 2)
})

test('P2-2: 作业与字段映射走异步解析，不再同步整文件解析', () => {
  assert.ok(read('src/main/services/jobs.ts').includes('await readTableFileAsync'))
  assert.ok(!read('src/main/services/jobs.ts').includes('readTableFile(cfg'))
  assert.ok(read('src/main/index.ts').includes('await inspectTableFileAsync'))
})

// ——— P2-3 连接池共享 ———

test('P2-3: session 角色借 shared 元数据池，close 不关借来的池', async () => {
  const sharedMysql = new MysqlAdapter(cfgOf('mysql'), { role: 'shared' })
  const fakePool = { ended: false, end: async () => { fakePool.ended = true } }
  ;(sharedMysql as any).pool = fakePool
  const sessMysql = new MysqlAdapter(cfgOf('mysql'), { role: 'session', metaPeer: sharedMysql })
  assert.equal((sessMysql as any).pool, null, 'session 不自建元数据池')
  assert.equal((sessMysql as any).metaPool(), fakePool)
  await sessMysql.close()
  assert.equal(fakePool.ended, false, '关标签不得关共享池')

  const sharedMs = new MSSqlAdapter(cfgOf('mssql'), { role: 'shared' })
  ;(sharedMs as any).pool = fakePool
  const sessMs = new MSSqlAdapter(cfgOf('mssql'), { role: 'session', metaPeer: sharedMs })
  assert.equal((sessMs as any).metaPool(), fakePool)

  const sharedPg = new PostgresAdapter(cfgOf('postgres'), { role: 'shared' })
  ;(sharedPg as any).pool = fakePool
  const sessPg = new PostgresAdapter(cfgOf('postgres'), { role: 'session', metaPeer: sharedPg })
  assert.equal((sessPg as any).metaPool(), fakePool)
  // PG session 池 max 1 固定物理连接（源码守卫）
  assert.ok(read('src/main/db/postgres.ts').includes("max: this.role === 'session' ? 1 : 4"))
  assert.ok(read('src/main/db/mysql.ts').includes("if (this.role !== 'session')"))
  assert.ok(read('src/main/db/mssql.ts').includes("if (this.role !== 'session') this.pool"))
})

test('P2-3: Mongo session 借 client 不误关；Redis meta 借 shared、query 独立', async () => {
  const sharedMongo = new MongoAdapter(cfgOf('mongodb'), { role: 'shared' })
  let closed = false
  ;(sharedMongo as any).client = { close: async () => { closed = true } }
  const sessMongo = new MongoAdapter(cfgOf('mongodb'), { role: 'session', metaPeer: sharedMongo })
  ;(sessMongo as any).client = (sharedMongo as any).client
  ;(sessMongo as any).clientBorrowed = true
  await sessMongo.close()
  assert.equal(closed, false)

  const sharedRedis = new RedisAdapter(cfgOf('redis'), { role: 'shared' })
  const fakeClient = { ping: async () => 'PONG' }
  ;(sharedRedis as any).baseOpts = {}
  ;(sharedRedis as any).clients.set('meta:0', { client: fakeClient, id: 1, lastUsed: Date.now(), busy: false })
  const sessRedis = new RedisAdapter(cfgOf('redis'), { role: 'session', metaPeer: sharedRedis })
  ;(sessRedis as any).baseOpts = {}
  assert.equal(await (sessRedis as any).clientFor(0, 'meta'), fakeClient)
  assert.equal((sessRedis as any).clients.size, 0, 'session 不复制 meta 连接')
})

test('P2-3: 主进程会话硬上限与角色接线', () => {
  const src = read('src/main/index.ts')
  assert.ok(src.includes("buildAdapter(cfg, connId, 'shared')"))
  assert.ok(src.includes("buildAdapter(cfg, connId, 'session', shared)"))
  assert.ok(src.includes('sessionAdapters.size + sessionConnecting.size >= MAX_SESSIONS'))
  assert.ok(src.includes('查询会话已达上限'))
})

// ——— P2-4 COUNT 并行/串库/取消 ———

class CountFake extends BaseAdapter {
  protected override pagingDialect = 'mysql' as const
  active = 0
  maxActive = 0
  cancels: string[] = []
  async connect(): Promise<void> { /* noop */ }
  async close(): Promise<void> { /* noop */ }
  async listDatabases(): Promise<string[]> { return [] }
  async listObjectsFresh(): Promise<any[]> { return [] }
  async tableMetaFresh(_d: string, table: string): Promise<TableMeta> {
    return { name: table, kind: 'table', columns: [], primaryKeys: [] }
  }
  async queryFresh(): Promise<QueryResult> {
    return { columns: ['c'], rows: [{ c: 7 }], rowCount: 1, durationMs: 0, truncated: false }
  }
  async pageFresh(): Promise<DataPageResult> {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false, total: 0 }
  }
  async insertFresh() { return { ok: true, message: '' } }
  async updateFresh() { return { ok: true, message: '' } }
  async removeFresh() { return { ok: true, message: '' } }
  async cancel(): Promise<void> { /* noop */ }
  protected override async countQueryFresh(
    _sql: string, database: string | undefined, _timeoutMs: number,
    registerCancel?: (cancel: () => void) => void
  ): Promise<any> {
    registerCancel?.(() => { this.cancels.push(database || '') })
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    await new Promise(r => setTimeout(r, 30))
    this.active--
    return database === 'db_a' ? 11 : 22
  }
}

test('P2-4: meta 通道 COUNT 多标签并行、带各自库上下文、单请求取消注册', async () => {
  const a = new CountFake(cfgOf('mysql'), { role: 'shared' })
  const cancelFns: Array<() => void> = []
  const [ra, rb] = await Promise.all([
    a.countQueryRowsDetailed('SELECT * FROM t', 'db_a', 0,
      { lane: 'meta', registerCancel: c => cancelFns.push(c as () => void) }),
    a.countQueryRowsDetailed('SELECT * FROM t', 'db_b', 0,
      { lane: 'meta', registerCancel: c => cancelFns.push(c as () => void) })
  ])
  assert.equal(ra.total, 11)
  assert.equal(rb.total, 22)
  assert.equal(a.maxActive, 2, '两标签 COUNT 必须并行而非串行')
  cancelFns[0]()
  assert.deepEqual(a.cancels, ['db_a'], '取消只命中注册的那一次')
  // session 通道保持旧语义走会话 query
  const rs = await a.countQueryRowsDetailed('SELECT * FROM t', 'db_a', 0, { lane: 'session' })
  assert.equal(rs.total, 7)
})

test('P2-4: 主进程无 COUNT 适配器，生成号取代/丢弃旧结果，驱动借池带库上下文', () => {
  const src = read('src/main/index.ts')
  assert.ok(!src.includes('countAdapters'), '不得恢复每连接 COUNT 适配器')
  assert.ok(!src.includes('ensureCountAdapter'))
  assert.ok(src.includes('function supersedeCount'))
  assert.ok(src.includes("lane: 'meta'"))
  assert.ok(src.includes('stale() ? cancelledResult : r'), '旧生成号结果必须丢弃')
  // 新执行与停止都取代旧 COUNT
  assert.ok((src.match(/supersedeCount\(/g) || []).length >= 4)
  // 三驱动 meta COUNT 都在借出的连接上设库上下文
  assert.ok(read('src/main/db/mysql.ts').includes('countQueryFresh'))
  assert.ok(read('src/main/db/mysql.ts').includes('KILL QUERY'))
  assert.ok(read('src/main/db/mssql.ts').includes('req.cancel()'))
  assert.ok(read('src/main/db/postgres.ts').includes('pg_cancel_backend'))
})
