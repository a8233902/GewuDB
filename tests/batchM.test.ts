import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  escapeLikeLiteral, likePatternFor, coerceTypedFilterValue, mongoFilterValues,
  normalizeFkAction, assertSingleSqlFragment, dedupeColumnNames, unionColumns,
  wallClockString, isoWithLocalOffset, isTzAwareIso, sqlBooleanLiteral,
  uniqueSheetName, mapLimit, ringPush, pruneMap, stableRowKey, affectedResult
} from '../src/shared/batchM'
import { buildWhere, splitStatements, columnsOf, arrayRowsToObjects, bracketIdent, sanitize } from '../src/main/db/base'
import { packResult } from '../src/shared/resultWire'
import { writeRowsToFileAsync } from '../src/main/services/exporters'
import { parseDelimited } from '../src/main/services/tabular'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const bi = (zh: string) => zh

test('M9 LIKE 转义 + ESCAPE，类型强转，Mongo 变体', () => {
  assert.equal(escapeLikeLiteral('50%_x\\y!z[w'), '50!%!_x\\y!!z![w') // U-05：ESCAPE '!'，反斜杠普通字符
  assert.equal(likePatternFor('contains', '50%_x'), '%50!%!_x%')
  const r = buildWhere([{ field: 'name', op: 'contains', value: '50%_x' }],
    { quote: n => `"${n}"`, ph: () => '?' })
  assert.deepEqual(r.params, ['%50!%!_x%'])
  assert.match(r.sql, /ESCAPE '!'/)
  const typed = buildWhere([{ field: 'id', op: '=', value: '42' }, { field: 'ok', op: '=', value: 'true' }],
    { quote: n => `"${n}"`, ph: i => `$${i + 1}`, columnTypes: { id: 'bigint', ok: 'boolean' } })
  assert.deepEqual(typed.params, [42, true])
  assert.equal(coerceTypedFilterValue('00123', 'varchar(20)'), '00123')
  assert.equal(coerceTypedFilterValue('abc', 'int'), 'abc')
  assert.deepEqual(mongoFilterValues('42'), ['42', 42])
  assert.deepEqual(mongoFilterValues('hello'), ['hello'])
})

test('M8/F-12 外键白名单/单片段校验/方括号标识符', () => {
  assert.equal(normalizeFkAction('cascade'), 'CASCADE')
  assert.equal(normalizeFkAction(''), '')
  assert.throws(() => normalizeFkAction('CASCADE; DROP TABLE t'), /外键动作不合法/)
  assert.equal(normalizeFkAction('RESTRICT', 'mssql'), 'NO ACTION')
  // MSSQL 目录视图返回下划线形式
  assert.equal(normalizeFkAction('NO_ACTION', 'mssql'), 'NO ACTION')
  assert.equal(normalizeFkAction('SET_NULL', 'mssql'), 'SET NULL')
  assert.equal(assertSingleSqlFragment("a = ';' AND b > 1"), "a = ';' AND b > 1")
  assert.throws(() => assertSingleSqlFragment('a=1; DROP TABLE t'))
  assert.throws(() => assertSingleSqlFragment('a=1 -- x'))
  assert.equal(bracketIdent('a]b'), '[a]]b]')
})

test('M10 GO 字符串内不误切、MySQL 转义/#注释', () => {
  const stmts = splitStatements("SELECT 'x\nGO\ny'\nGO\nSELECT 2", 'mssql')
  assert.equal(stmts.length, 2)
  assert.match(stmts[0], /GO/)
  assert.deepEqual(splitStatements("SELECT 'a\\';b'; SELECT 2", 'mysql').length, 2)
  assert.deepEqual(splitStatements('# comment;\n', 'mysql'), [])
  assert.equal(splitStatements('# comment;\nSELECT 1', 'mysql').length, 1)
})

test('M11 重名列/异构列不丢', () => {
  assert.deepEqual(dedupeColumnNames(['a', 'a', 'a_2']), ['a', 'a_2', 'a_2_2'])
  assert.deepEqual(columnsOf([{ a: 1, b: 2 }, { a: 1, c: 3 }]), ['a', 'b', 'c'])
  assert.deepEqual(unionColumns([{ x: 1 }, { y: 2 }]), ['x', 'y'])
  const rows = arrayRowsToObjects(['a', 'a'], [[1, 2]])
  assert.deepEqual(rows, [{ a: 1, a_2: 2 }])
  const packed = packResult({ columns: ['a', 'a'], rows: [{ a: 1, extra: 9 }], rowCount: 1, durationMs: 0 } as any)
  assert.deepEqual(packed.columns, ['a', 'a_2', 'extra'])
  assert.deepEqual(packed.cols[2], [9])
  const parsed = parseDelimited('a,a\n1,2', ',')
  assert.deepEqual(parsed, [{ a: '1', a_2: '2' }])
})

test('M12 日期墙钟/偏移/naive 不误转，瞬时时刻不变', () => {
  const d = new Date(2026, 0, 2, 3, 4, 5)
  assert.equal(wallClockString(d), '2026-01-02 03:04:05')
  const iso = isoWithLocalOffset(d)
  assert.equal(new Date(iso).getTime(), d.getTime())
  assert.ok(iso.startsWith('2026-01-02T03:04:05'))
  assert.equal(sanitize(d), iso)
  assert.equal(isTzAwareIso('2026-01-02T03:04:05'), false)
  assert.equal(isTzAwareIso('2026-01-02T03:04:05+08:00'), true)
  assert.equal(isTzAwareIso('2026-01-02T03:04:05Z'), true)
})

test('M17 布尔方言/sheet 撞名/JSON 二进制/空串', async () => {
  assert.equal(sqlBooleanLiteral(true, 'mssql'), '1')
  assert.equal(sqlBooleanLiteral(false, 'sqlite'), '0')
  assert.equal(sqlBooleanLiteral(true, 'postgres'), 'TRUE')
  const taken = new Set<string>()
  assert.equal(uniqueSheetName('a/b:cdefghijklmnopqrstuvwxyz0123456789', taken).length <= 31, true)
  const first = uniqueSheetName('Sheet', taken)
  const second = uniqueSheetName('Sheet', taken)
  assert.notEqual(first, second)
  const dir = mkdtempSync(join(tmpdir(), 'gewu-m17-'))
  try {
    const bin = { __binary: true, size: 2, data: Buffer.from([0xde, 0xad]).toString('base64') }
    await writeRowsToFileAsync(join(dir, 'x.json'), [{ id: 1, blob: bin, note: '' }], 'json', 't')
    const json = JSON.parse(readFileSync(join(dir, 'x.json'), 'utf8'))
    assert.deepEqual(json[0].blob, bin)
    assert.equal(json[0].note, '')
    await writeRowsToFileAsync(join(dir, 'x.sql'), [{ id: 1, ok: true, note: '' }], 'sql', 't', 'mssql')
    const sql = readFileSync(join(dir, 'x.sql'), 'utf8')
    assert.match(sql, /VALUES \(1, 1, ''\)/)
    assert.ok(!sql.includes('true'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('M3 mapLimit 限并发保序；M6 环形/修剪；M5 稳定行 key；M7 0 行不假成功', async () => {
  let active = 0
  let peak = 0
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async n => {
    active++; peak = Math.max(peak, active)
    await new Promise(r => setTimeout(r, 5))
    active--
    return n * 2
  })
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12])
  assert.ok(peak <= 2)
  const ring: number[] = []
  for (let i = 0; i < 60; i++) ringPush(ring, i, 50)
  assert.equal(ring.length, 50)
  assert.equal(ring[0], 10)
  const map = new Map([[1, 'a'], [2, 'b'], [3, 'c']])
  pruneMap(map, 2)
  assert.deepEqual([...map.keys()], [2, 3])
  assert.equal(stableRowKey({ id: 7 }, ['id'], 99), 'pk:7')
  assert.equal(stableRowKey({ id: null }, ['id'], 3), 'idx:3')
  assert.equal(affectedResult(0, 'update', bi).ok, false)
  assert.equal(affectedResult(0, 'remove', bi).ok, false)
  assert.equal(affectedResult(1, 'update', bi).ok, true)
})

test('M1/M2/M13/M14/M15/M16/M18 源码接线（缓存/原子写/ping TTL/回收/draining/懒加载）', () => {
  const store = src('src/main/services/store.ts')
  assert.match(store, /jsonCache/)
  assert.match(store, /\.bak/)
  assert.match(store, /renameSync\(tmp, file\)/)
  assert.match(store, /fsyncSync/)
  assert.match(store, /credentialDegraded/)
  assert.match(store, /historyTimer/)
  const index = src('src/main/index.ts')
  assert.match(index, /pingFresh/)
  assert.match(index, /MAX_SESSIONS/)
  assert.match(index, /evictIdleSessions/)
  assert.match(index, /drainAndClose/)
  assert.match(index, /app:storeNotice/)
  assert.ok(!index.includes("catch (e) { log.warn('index', e); return [] }"))
  const main = src('src/renderer/src/main.tsx')
  for (const name of ['TableDataView', 'BackupPanel', 'ObjectListPanel', 'HistoryPanel', 'UtilityPanel']) {
    assert.match(main, new RegExp(`const ${name} = React\\.lazy`))
  }
  assert.match(main, /clearTableMeta/)
  assert.match(main, /storeNotice/)
  const base = src('src/main/db/base.ts')
  assert.match(base, /drainAndClose/)
  assert.match(base, /ringPush\(this\.lastSql, sql, 50\)/)
  const log = src('src/main/services/log.ts')
  assert.match(log, /appendFile\(/)
  assert.ok(!log.includes('appendFileSync'))
})
