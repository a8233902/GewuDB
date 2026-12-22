import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDictionaryRows, buildDataDictionaryMarkdown, buildDataDictionaryHtml } from '../src/shared/data-dictionary'
import { deriveHistoryOutcome, historyStatusOf } from '../src/shared/historyStatus'
import { parseMongoShellValue, parseMongoStatement, splitMongoStatements } from '../src/shared/mongoShell'
import { redisTtlText } from '../src/shared/redisReply'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

test('低5 字典Excel索引只出现在参与列行，MD/HTML独立索引表不重复', () => {
  const table: any = {
    name: 'src', kind: 'table', comment: '', primaryKeys: ['id'],
    columns: [
      { name: 'id', type: 'int', nullable: false, defaultValue: null, primaryKey: true, autoIncrement: true, comment: '', ordinal: 1 },
      { name: 'name', type: 'varchar(50)', nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 2 },
      { name: 'val', type: 'int', nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 3 },
      { name: 'note', type: 'text', nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 4 }
    ],
    indexes: [
      { name: 'PRIMARY', columns: ['id'], unique: true, primary: true },
      { name: 'idx_name_val', columns: ['name', 'val'], unique: false, primary: false }
    ],
    foreignKeys: []
  }
  const rows = dataDictionaryRows({ database: 'db', tables: [table] })
  assert.equal(rows.length, 4)
  assert.equal(rows[0]['索引'], 'PRIMARY(id) 唯一 主键')
  assert.equal(rows[1]['索引'], 'idx_name_val(name, val)')
  assert.equal(rows[2]['索引'], 'idx_name_val(name, val)')
  assert.equal(rows[3]['索引'], '')
  // 非主键列不再重复 PRIMARY
  assert.ok(!rows.slice(1).some(r => String(r['索引']).includes('PRIMARY')))
  // 无列信息时保留整表索引汇总一行
  const empty = dataDictionaryRows({ database: 'db', tables: [{ ...table, columns: [] }] })
  assert.equal(empty.length, 1)
  assert.match(String(empty[0]['索引']), /PRIMARY\(id\)/)
  assert.match(String(empty[0]['索引']), /idx_name_val/)
  // Markdown / HTML：索引独立小节，每索引只出现一次
  const md = buildDataDictionaryMarkdown({ database: 'db', tables: [table] })
  assert.equal(md.split('PRIMARY').length - 1, 1)
  const html = buildDataDictionaryHtml({ database: 'db', tables: [table] })
  assert.equal(html.split('PRIMARY').length - 1, 1)
})

test('低6 历史取消状态：多语句第二条取消/未执行，整体取消不标成功', () => {
  const multi = deriveHistoryOutcome({
    batches: [
      { sql: 'SELECT SLEEP(8)', ok: false, status: 'cancelled' },
      { sql: 'SELECT 2', ok: false, status: 'skipped' }
    ],
    stopped: true
  })
  assert.equal(multi.status, 'cancelled')
  assert.equal(multi.success, false)
  assert.deepEqual(multi.statements?.map(s => s.status), ['cancelled', 'skipped'])

  // 单语句取消（partial/stopped）同口径
  assert.equal(deriveHistoryOutcome({ partial: true }).status, 'cancelled')
  assert.equal(deriveHistoryOutcome({ stopped: true }).success, false)
  // 失败与成功不受影响；取消优先于失败
  assert.equal(deriveHistoryOutcome({ error: 'boom' }).status, 'failed')
  assert.equal(deriveHistoryOutcome({ batches: [{ sql: 'SELECT 1', ok: true, status: 'ok' }] }).status, 'success')
  assert.equal(deriveHistoryOutcome({
    batches: [
      { sql: 'SELECT bad', ok: false, status: 'error', error: 'x' },
      { sql: 'SELECT 2', ok: false, status: 'skipped' }
    ]
  }).status, 'cancelled')
  // 旧记录回退
  assert.equal(historyStatusOf({ success: true }), 'success')
  assert.equal(historyStatusOf({ success: false, error: 'x' }), 'failed')
  assert.equal(historyStatusOf({ success: false, status: 'cancelled' }), 'cancelled')
  // 主进程不再把取消路径写成成功
  const main = src('src/main/index.ts')
  assert.ok(!/writeHistory\(true, (partial|stopped)/.test(main), '取消路径不得 writeHistory(true, …)')
  assert.match(main, /status: 'cancelled'/)
  const panel = src('src/renderer/src/components/HistoryPanel.tsx')
  assert.match(panel, /已取消（被停止）/)
  assert.match(panel, /未执行/)
})

test('低8 Mongo shell解析：无引号键/单引号/构造/链式，严格JSON兼容', () => {
  assert.deepEqual(
    parseMongoShellValue("{name: 'alpha', age: 42, ok: true, tags: ['a', \"b\",], nested: {$gt: 1.5e2}}"),
    { name: 'alpha', age: 42, ok: true, tags: ['a', 'b'], nested: { $gt: 150 } }
  )
  // 严格 JSON 原样
  assert.deepEqual(parseMongoShellValue('{"a": [1, null, "x\\ny"]}'), { a: [1, null, 'x\ny'] })
  // $set 无引号、点号键带引号、注释、尾逗号
  assert.deepEqual(
    parseMongoShellValue("{ $set: { 'a.b': 1 }, /* c */ $inc: {n: -2}, }"),
    { $set: { 'a.b': 1 }, $inc: { n: -2 } }
  )
  const st = parseMongoStatement("db.users.find({name: 'a'}, {name: 1}).sort({age: -1}).limit(10).skip(5);")
  assert.equal(st.collection, 'users')
  assert.equal(st.method, 'find')
  assert.deepEqual(st.args, [{ name: 'a' }, { name: 1 }])
  assert.deepEqual(st.chain.map(c => c.method), ['sort', 'limit', 'skip'])
  // 构造与正则返回标记（适配器转 BSON）
  const withCtor: any = parseMongoShellValue("{_id: ObjectId('507f1f77bcf86cd799439011'), at: ISODate('2026-12-22T00:00:00Z'), n: NumberLong('9007199254740993'), re: /^a+$/i}")
  assert.equal(withCtor._id.__mongoType, 'ObjectId')
  assert.equal(withCtor.at.__mongoType, 'ISODate')
  assert.equal(withCtor.n.__mongoType, 'NumberLong')
  assert.deepEqual([withCtor.re.__mongoType, withCtor.re.value, withCtor.re.flags], ['RegExp', '^a+$', 'i'])
  // getCollection / 方括号集合名
  assert.equal(parseMongoStatement("db.getCollection('my coll').find({})").collection, 'my coll')
  assert.equal(parseMongoStatement("db['my-coll'].find({})").collection, 'my-coll')
  // 多参数
  assert.equal(parseMongoStatement('// 查询用户\ndb.users.find({a: 1})').collection, 'users')
  const up = parseMongoStatement("db.c.updateOne({a: 1}, {$set: {b: 'x'}}, {upsert: true})")
  assert.equal(up.args.length, 3)
})

test('低8 Mongo多语句切分与危险构造拒绝（不eval）', () => {
  assert.deepEqual(
    splitMongoStatements("db.a.insertOne({x: 'a;b'}); db.a.find({x: 1})"),
    ["db.a.insertOne({x: 'a;b'})", 'db.a.find({x: 1})']
  )
  assert.equal(splitMongoStatements('db.a.insertOne({x: 1})\ndb.a.find({x: 1})').length, 2)
  assert.equal(splitMongoStatements('db.a.find({x: /a;b/}); db.a.countDocuments({})').length, 2)
  for (const bad of [
    '{a: process.exit()}',
    '{a: () => 1}',
    '{a: function () { return 1 }}',
    '{a: 1 + 2}',
    '{a: foo.bar}',
    '{a: `x${1}y`}',
    '{"__proto__": {"polluted": true}}',
    '{a: new Foo()}',
    '{a: b}',
    'db.c.find({a: 1}); evil()'
  ]) {
    assert.throws(() => {
      const parts = splitMongoStatements(bad)
      for (const part of parts) parseMongoStatement(part)
    }, Error, bad)
  }
  assert.equal(({} as any).polluted, undefined)
  const mongo = src('src/main/db/mongodb.ts')
  assert.ok(!/\beval\s*\(|new Function/.test(mongo), '不得 eval/Function')
  assert.match(mongo, /splitMongoStatements/)
  assert.match(mongo, /status: 'skipped'/)
})

test('低13 Redis TTL文案与详情接线（所有类型）', () => {
  assert.deepEqual(redisTtlText(3585), { zh: 'TTL 3585 秒', en: 'TTL 3585s' })
  assert.deepEqual(redisTtlText(0), { zh: 'TTL 0 秒', en: 'TTL 0s' })
  assert.deepEqual(redisTtlText(-1), { zh: 'TTL 永不过期', en: 'TTL no expiry' })
  assert.deepEqual(redisTtlText(-2), { zh: '键不存在或已过期', en: 'Key does not exist or has expired' })
  assert.equal(redisTtlText(undefined), null)
  assert.equal(redisTtlText('x'), null)
  const redis = src('src/main/db/redis.ts')
  assert.match(redis, /\['TTL', opts\.table\]/)
  assert.match(redis, /redisTtlText\(ttl\)/)
  const view = src('src/renderer/src/components/TableDataView.tsx')
  assert.match(view, /r\.ttl/)
  assert.match(view, /TTL 永不过期/)
})
