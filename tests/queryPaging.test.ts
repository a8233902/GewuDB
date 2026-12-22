import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  QUERY_PAGE_SIZE, DEFAULT_MAX_ROWS, planQueryPage, finalizePagedResult,
  adoptDiscretePage, migrateMaxRows, clampMaxRowsSetting,
  planQueryCount, clampQueryCount
} from '../src/shared/queryPaging'
import type { QueryResult } from '../src/shared/types'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: from + i }))
const result = (n: number, from = 0): QueryResult => ({
  columns: ['id'], rows: rows(n, from), rowCount: n, durationMs: 1, truncated: false
})

test('分页改写：无 LIMIT 首次加载 1000+探针，续取 OFFSET 已加载数', () => {
  const p0 = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 0)!
  assert.equal(p0.sql, 'SELECT * FROM t ORDER BY id LIMIT 1001 OFFSET 0')
  assert.equal(p0.keep, QUERY_PAGE_SIZE)
  assert.equal(p0.fetch, 1001)
  assert.equal(p0.originalLimit, null)
  const p1 = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 1000)!
  assert.equal(p1.sql, 'SELECT * FROM t ORDER BY id LIMIT 1001 OFFSET 1000')
  const p2 = planQueryPage('SELECT * FROM t', 'postgres', 2000)!
  assert.equal(p2.sql, 'SELECT * FROM t LIMIT 1001 OFFSET 2000')
  const p3 = planQueryPage('SELECT * FROM t;', 'sqlite', 0)!
  assert.equal(p3.sql, 'SELECT * FROM t LIMIT 1001 OFFSET 0')
})

test('分页改写：已有 LIMIT 收紧并保留原 OFFSET，耗尽后不再计划', () => {
  const p = planQueryPage('SELECT * FROM t LIMIT 50000 OFFSET 100', 'mysql', 1000)!
  assert.equal(p.sql, 'SELECT * FROM t LIMIT 1001 OFFSET 1100')
  assert.equal(p.originalLimit, 50000)
  assert.equal(p.originalOffset, 100)
  // 原 LIMIT 只剩 500 行：fetch 钳到 500，不再探针
  const tail = planQueryPage('SELECT * FROM t LIMIT 1500', 'mysql', 1000)!
  assert.equal(tail.sql, 'SELECT * FROM t LIMIT 500 OFFSET 1000')
  assert.equal(tail.fetch, 500)
  // 原 LIMIT 已耗尽 / 小于一批：不计划或一批取完
  assert.equal(planQueryPage('SELECT * FROM t LIMIT 1000', 'mysql', 1000), null)
  const small = planQueryPage('SELECT * FROM t LIMIT 10', 'mysql', 0)!
  assert.equal(small.sql, 'SELECT * FROM t LIMIT 10 OFFSET 0')
  assert.equal(small.fetch, 10)
})

test('分页改写：逗号式 LIMIT offset,count（MySQL/SQLite）', () => {
  const p = planQueryPage('SELECT * FROM t LIMIT 200, 50000', 'mysql', 1000)!
  assert.equal(p.sql, 'SELECT * FROM t LIMIT 1001 OFFSET 1200')
  assert.equal(p.originalOffset, 200)
  assert.equal(p.originalLimit, 50000)
  const q = planQueryPage('SELECT * FROM t LIMIT 0, 300', 'sqlite', 0)!
  assert.equal(q.sql, 'SELECT * FROM t LIMIT 300 OFFSET 0')
  // PG 不支持逗号式：回落保留原报错
  assert.equal(planQueryPage('SELECT * FROM t LIMIT 0, 300', 'postgres', 0), null)
})

test('分页改写：LIMIT ALL / LIMIT -1 / OFFSET / FETCH（PG、SQLite）', () => {
  assert.equal(planQueryPage('SELECT * FROM t LIMIT ALL OFFSET 5', 'postgres', 1000)!.sql,
    'SELECT * FROM t LIMIT 1001 OFFSET 1005')
  assert.equal(planQueryPage('SELECT * FROM t LIMIT -1 OFFSET 5', 'sqlite', 0)!.sql,
    'SELECT * FROM t LIMIT 1001 OFFSET 5')
  assert.equal(planQueryPage('SELECT * FROM t OFFSET 5', 'postgres', 1000)!.sql,
    'SELECT * FROM t LIMIT 1001 OFFSET 1005')
  const f = planQueryPage('SELECT * FROM t ORDER BY id OFFSET 5 ROWS FETCH NEXT 50000 ROWS ONLY', 'postgres', 1000)!
  assert.equal(f.sql, 'SELECT * FROM t ORDER BY id LIMIT 1001 OFFSET 1005')
  assert.equal(f.originalLimit, 50000)
  // MySQL 无 LIMIT ALL / 无 LIMIT 的 OFFSET：回落
  assert.equal(planQueryPage('SELECT * FROM t LIMIT ALL', 'mysql', 0), null)
  assert.equal(planQueryPage('SELECT * FROM t OFFSET 5', 'mysql', 0), null)
})

test('分页改写：子查询 LIMIT 不误伤、字符串/注释里的关键字不误判、尾注释不吞 LIMIT', () => {
  const p = planQueryPage("SELECT * FROM (SELECT * FROM t LIMIT 5) x WHERE x.name = 'limit 9; for update'", 'mysql', 0)!
  assert.ok(p.sql.endsWith('LIMIT 1001 OFFSET 0'), p.sql)
  const c = planQueryPage('SELECT * FROM t -- 取全部\n', 'mysql', 0)!
  assert.equal(c.sql, 'SELECT * FROM t LIMIT 1001 OFFSET 0')
  const w = planQueryPage('WITH a AS (SELECT * FROM t) SELECT * FROM a', 'postgres', 1000)!
  assert.equal(w.sql, 'WITH a AS (SELECT * FROM t) SELECT * FROM a LIMIT 1001 OFFSET 1000')
  const u = planQueryPage('SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id', 'mysql', 0)!
  assert.ok(u.sql.endsWith('ORDER BY id LIMIT 1001 OFFSET 0'), u.sql)
})

test('分页改写：不可分页语句回落（锁读/INTO/多语句/写CTE/变量/副作用/非字面量LIMIT）', () => {
  const bad: Array<[string, any]> = [
    ['SELECT * FROM t FOR UPDATE', 'mysql'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'mysql'],
    ['SELECT * FROM t INTO OUTFILE "/tmp/x"', 'mysql'],
    ['SELECT * INTO t2 FROM t', 'postgres'],
    ['SELECT * FROM t; SELECT * FROM u', 'mysql'],
    ['WITH x AS (INSERT INTO t VALUES (1) RETURNING id) SELECT * FROM x', 'postgres'],
    ['WITH x AS (DELETE FROM t RETURNING id) SELECT * FROM x', 'postgres'],
    ['INSERT INTO t VALUES (1) RETURNING id', 'postgres'],
    ['SELECT @a := id FROM t', 'mysql'],
    ['SELECT nextval(\'s\')', 'postgres'],
    ['SELECT * FROM t LIMIT ?', 'mysql'],
    ['SELECT * FROM t LIMIT 10 + 5', 'mysql'],
    ['SHOW TABLES', 'mysql'],
    ['CALL p()', 'mysql'],
    ['UPDATE t SET a = 1', 'mysql'],
    ["SELECT * FROM t WHERE name = '未闭合", 'mysql']
  ]
  for (const [sql, d] of bad) assert.equal(planQueryPage(sql, d, 0), null, sql)
})

test('分页改写：SQL Server OFFSET/FETCH、TOP 摘除、DISTINCT/UNION 无排序回落', () => {
  const p = planQueryPage('SELECT * FROM t ORDER BY id', 'mssql', 1000)!
  assert.equal(p.sql, 'SELECT * FROM t ORDER BY id OFFSET 1000 ROWS FETCH NEXT 1001 ROWS ONLY')
  const noOrder = planQueryPage('SELECT * FROM t', 'mssql', 0)!
  assert.equal(noOrder.sql, 'SELECT * FROM t ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 1001 ROWS ONLY')
  const top = planQueryPage('SELECT TOP 50000 * FROM t ORDER BY id', 'mssql', 1000)!
  assert.equal(top.sql, 'SELECT   * FROM t ORDER BY id OFFSET 1000 ROWS FETCH NEXT 1001 ROWS ONLY')
  assert.equal(top.originalLimit, 50000)
  const topParen = planQueryPage('SELECT TOP (300) * FROM t', 'mssql', 0)!
  assert.equal(topParen.fetch, 300)
  const off = planQueryPage('SELECT * FROM t ORDER BY id OFFSET 100 ROWS FETCH NEXT 50000 ROWS ONLY', 'mssql', 1000)!
  assert.equal(off.sql, 'SELECT * FROM t ORDER BY id OFFSET 1100 ROWS FETCH NEXT 1001 ROWS ONLY')
  assert.equal(planQueryPage('SELECT TOP 10 PERCENT * FROM t', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT TOP 10 WITH TIES * FROM t ORDER BY id', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT DISTINCT a FROM t', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT id FROM a UNION SELECT id FROM b', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT * INTO t2 FROM t', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT * FROM t WITH (UPDLOCK)', 'mssql', 0), null)
  assert.equal(planQueryPage('SELECT * FROM t ORDER BY id OPTION (MAXDOP 1)', 'mssql', 0), null)
})

test('分页不受总上限卡：maxRows=1000、每页500，第3页 offset=1000 及更后页照常取（爸爸实测回归）', () => {
  // 爸爸配置：maxRows=1000、pageSize=500；第2页 offset=500 正常，第3页 offset=1000 曾报错
  for (const d of ['mysql', 'postgres', 'sqlite', 'mssql'] as const) {
    const p3 = planQueryPage('SELECT * FROM t ORDER BY id', d, 1000, 500, 1000)!
    assert.ok(p3, d)
    assert.equal(p3.keep, 500, d)
    assert.equal(p3.fetch, 501, d)
    assert.equal(p3.capLimited, false, d)
    // 远超总上限的页同样可取
    const far = planQueryPage('SELECT * FROM t ORDER BY id', d, 99500, 1000, 1000)!
    assert.equal(far.keep, 1000, d)
    assert.equal(far.capLimited, false, d)
  }
  const p3 = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 1000, 500, 1000)!
  assert.equal(p3.sql, 'SELECT * FROM t ORDER BY id LIMIT 501 OFFSET 1000')
  const third = finalizePagedResult(result(501, 1000), p3, 1000)
  assert.equal(third.rowCount, 500)
  assert.equal(third.hasMore, true)
  assert.equal(third.truncated, false)
  // 不可分页语句仍返回 null（错误文案只说不支持分页，不再混总上限）
  assert.equal(planQueryPage('SELECT * FROM t FOR UPDATE', 'mysql', 1000, 500, 1000), null)
  assert.ok(!read('src/main/db/base.ts').includes('不支持分页取页，或已达到'))
  assert.ok(!read('src/main/db/mysql.ts').includes('不支持分页取页，或已达到'))
})

test('hasMore 判定：探针行存在→还有更多；无探针→耗尽且总数精确；超总上限仍 hasMore', () => {
  const plan = planQueryPage('SELECT * FROM t', 'mysql', 0)!
  const more = finalizePagedResult(result(1001), plan, 0)
  assert.equal(more.rowCount, 1000)
  assert.equal(more.hasMore, true)
  assert.equal(more.truncated, false)
  assert.equal(more.loadedRows, 1000)
  assert.equal(more.totalRowsExact, undefined)

  const plan2 = planQueryPage('SELECT * FROM t', 'mysql', 1000)!
  const done = finalizePagedResult(result(537, 1000), plan2, 1000)
  assert.equal(done.hasMore, false)
  assert.equal(done.truncated, false)
  assert.equal(done.loadedRows, 1537)
  assert.equal(done.totalRowsExact, 1537)

  // 恰好整批且无探针（总数正好 2000）：耗尽，不误报还有更多
  const exact = finalizePagedResult(result(1000, 1000), plan2, 1000)
  assert.equal(exact.hasMore, false)
  assert.equal(exact.totalRowsExact, 2000)

  // 超总上限取页：探针判 hasMore 而非 truncated（总上限不卡翻页）
  const capPlan = planQueryPage('SELECT * FROM t', 'mysql', 99500, 1000, 100000)!
  const capped = finalizePagedResult(result(1001, 99500), capPlan, 99500)
  assert.equal(capped.rowCount, 1000)
  assert.equal(capped.hasMore, true)
  assert.equal(capped.truncated, false)
  assert.equal(capped.loadedRows, 100500)
  assert.equal(capped.totalRowsExact, undefined)
})

test('离散取页：目标页替换显示不追加，offset/limit 决定行段', () => {
  const plan = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 0, 1000)!
  const first = finalizePagedResult(result(1001), plan, 0)
  assert.equal(first.pageOffset, 0)
  assert.equal(first.pageLimit, 1000)
  assert.equal(first.pageable, true)
  // 第 3 页：offset=2000、limit=1000，返回行替换第一页而不是追加
  const plan3 = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 2000, 1000)!
  assert.equal(plan3.sql, 'SELECT * FROM t ORDER BY id LIMIT 1001 OFFSET 2000')
  const third = finalizePagedResult(result(500, 2000), plan3, 2000)
  const out = adoptDiscretePage(first, third, 2000, 1000)
  assert.equal(out.ok, true)
  assert.equal(out.result.rows.length, 500)
  assert.equal(out.result.rows[0].id, 2000)
  assert.equal(out.result.pageOffset, 2000)
  assert.equal(out.result.hasMore, false)
  assert.equal(out.result.totalRowsExact, 2500)
  // 每页 100：offset=(3-1)*100=200、limit=100
  const plan100 = planQueryPage('SELECT * FROM t ORDER BY id', 'mysql', 200, 100)!
  assert.equal(plan100.sql, 'SELECT * FROM t ORDER BY id LIMIT 101 OFFSET 200')
  assert.equal(plan100.pageSize, 100)
  const page100 = finalizePagedResult(result(101, 200), plan100, 200)
  const out100 = adoptDiscretePage(first, page100, 200, 100)
  assert.equal(out100.ok, true)
  assert.equal(out100.result.rows.length, 100)
  assert.equal(out100.result.rows[0].id, 200)
  assert.equal(out100.result.hasMore, true)
})

test('离散取页失败不假跳：空页/短页（旧主进程）/offset 不一致都拒绝保留当前页', () => {
  const plan = planQueryPage('SELECT * FROM t', 'mysql', 0, 1000)!
  const first = { ...finalizePagedResult(result(1001), plan, 0), totalRowsExact: 2500 }
  // 跳到不存在的第 99 页：空页拒绝，当前页数据原样保留
  const emptyPlan = planQueryPage('SELECT * FROM t', 'mysql', 98000, 1000)!
  const empty = finalizePagedResult(result(0), emptyPlan, 98000)
  const outEmpty = adoptDiscretePage(first, empty, 98000, 1000)
  assert.equal(outEmpty.ok, false)
  assert.equal(outEmpty.reason, 'empty')
  assert.equal(outEmpty.result, first)
  // 旧主进程忽略 limit=5000 只回 1000 且称 hasMore：拒绝，否则下一页跳行
  const stale = { ...finalizePagedResult(result(1001), plan, 0), pageOffset: 5000, fetchSize: 1000, pageLimit: undefined }
  const outStale = adoptDiscretePage(first, stale as any, 5000, 5000)
  assert.equal(outStale.ok, false)
  assert.equal(outStale.reason, 'short')
  assert.equal(outStale.staleMain, true)
  assert.equal(outStale.result, first)
  // 旧主进程 limit=100 回 1000 行：只显示前 100，多出证明还有下一页并标 staleMain 明示
  const over = { ...finalizePagedResult(result(1001), plan, 0), pageOffset: 100 }
  const outOver = adoptDiscretePage(first, over, 100, 100)
  assert.equal(outOver.ok, true)
  assert.equal(outOver.staleMain, true)
  assert.equal(outOver.result.rows.length, 100)
  assert.equal(outOver.result.hasMore, true)
  // offset 不一致拒绝
  const wrong = { ...finalizePagedResult(result(501, 2000), planQueryPage('SELECT * FROM t', 'mysql', 2000, 1000)!, 2000) }
  const outWrong = adoptDiscretePage(first, wrong, 1000, 1000)
  assert.equal(outWrong.ok, false)
  assert.equal(outWrong.reason, 'offset')
  // 被取消的半截页（首页/尾页取页中被取代误杀）绝不能采纳假跳
  const partial = { ...wrong, rows: wrong.rows.slice(0, 3), rowCount: 3, partial: true, pageOffset: 1000 }
  const outPartial = adoptDiscretePage(first, partial as any, 1000, 1000)
  assert.equal(outPartial.ok, false)
  assert.equal(outPartial.reason, 'partial')
  assert.equal(outPartial.result, first)
  const outPartialEmpty = adoptDiscretePage(first, { ...partial, rows: [], rowCount: 0, pageOffset: 0 } as any, 0, 1000)
  assert.equal(outPartialEmpty.ok, false)
  assert.equal(outPartialEmpty.reason, 'partial')
})

test('COUNT 计划：普通/ORDER BY 剥离后 wrap，DISTINCT/UNION/GROUP BY 内层原样计数', () => {
  const plain = planQueryCount('SELECT * FROM t', 'mysql')!
  assert.equal(plain.sql, 'SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM t\n) __gewu_cnt')
  assert.equal(plain.originalLimit, null)
  assert.equal(plain.originalOffset, 0)
  assert.equal(clampQueryCount(12345, plain), 12345)

  const ordered = planQueryCount('SELECT * FROM t ORDER BY id DESC', 'mysql')!
  assert.equal(ordered.sql, 'SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM t\n) __gewu_cnt')
  // DISTINCT / GROUP BY：wrap 后数的是去重/分组后的行数
  assert.equal(planQueryCount('SELECT DISTINCT a FROM t ORDER BY a', 'postgres')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT DISTINCT a FROM t\n) __gewu_cnt')
  assert.equal(planQueryCount('SELECT a, COUNT(*) c FROM t GROUP BY a HAVING COUNT(*) > 1 ORDER BY a', 'mysql')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT a, COUNT(*) c FROM t GROUP BY a HAVING COUNT(*) > 1\n) __gewu_cnt')
  // UNION：顶层 ORDER BY 剥掉，集合运算内层保留
  assert.equal(planQueryCount('SELECT id FROM a UNION ALL SELECT id FROM b ORDER BY id', 'mysql')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT id FROM a UNION ALL SELECT id FROM b\n) __gewu_cnt')
  // 子查询里的 ORDER BY/LIMIT 不误剥；字符串里的关键字不误判
  const sub = planQueryCount("SELECT * FROM (SELECT * FROM t ORDER BY id LIMIT 5) x WHERE x.name = 'order by limit 9' ORDER BY x.id", 'mysql')!
  assert.equal(sub.sql,
    "SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM (SELECT * FROM t ORDER BY id LIMIT 5) x WHERE x.name = 'order by limit 9'\n) __gewu_cnt")
  // ORDER BY 前的行注释不能吞掉 wrap 的右括号（补换行收尾）
  assert.ok(planQueryCount('SELECT * FROM t -- 说明\nORDER BY id', 'mysql')!.sql.includes('-- 说明\n) __gewu_cnt'))
  // CTE 前缀留在 wrap 外层（MSSQL 的 WITH 不能进派生表）
  for (const d of ['mysql', 'postgres', 'mssql'] as const) {
    assert.equal(planQueryCount('WITH a AS (SELECT * FROM t) SELECT * FROM a ORDER BY id', d)!.sql,
      'WITH a AS (SELECT * FROM t) SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM a\n) __gewu_cnt', d)
  }
})

test('COUNT 计划：原 LIMIT/OFFSET/逗号式/FETCH 语义由 clamp 还原', () => {
  const lim = planQueryCount('SELECT * FROM t ORDER BY id LIMIT 50000 OFFSET 100', 'mysql')!
  assert.equal(lim.sql, 'SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM t\n) __gewu_cnt')
  assert.equal(lim.originalLimit, 50000)
  assert.equal(lim.originalOffset, 100)
  assert.equal(clampQueryCount(60000, lim), 50000) // 上限钳制
  assert.equal(clampQueryCount(30000, lim), 29900) // 减偏移
  assert.equal(clampQueryCount(50, lim), 0) // 偏移已超过总数

  const comma = planQueryCount('SELECT * FROM t LIMIT 200, 50000', 'mysql')!
  assert.equal(comma.originalOffset, 200)
  assert.equal(comma.originalLimit, 50000)
  assert.equal(clampQueryCount(1000, comma), 800)
  assert.equal(planQueryCount('SELECT * FROM t LIMIT 0, 300', 'postgres'), null)

  const offOnly = planQueryCount('SELECT * FROM t ORDER BY id OFFSET 100', 'postgres')!
  assert.equal(offOnly.originalOffset, 100)
  assert.equal(offOnly.originalLimit, null)
  assert.equal(clampQueryCount(250, offOnly), 150)

  const fetch = planQueryCount('SELECT * FROM t ORDER BY id OFFSET 5 ROWS FETCH NEXT 50000 ROWS ONLY', 'postgres')!
  assert.equal(fetch.originalOffset, 5)
  assert.equal(fetch.originalLimit, 50000)
  assert.equal(planQueryCount('SELECT * FROM t LIMIT ALL OFFSET 5', 'postgres')!.originalOffset, 5)
  assert.equal(planQueryCount('SELECT * FROM t LIMIT -1 OFFSET 5', 'sqlite')!.originalLimit, null)
  assert.equal(planQueryCount('SELECT * FROM t LIMIT ALL', 'mysql'), null)
  assert.equal(planQueryCount('SELECT * FROM t OFFSET 5', 'mysql'), null)
})

test('COUNT 计划：SQL Server TOP 摘除、ORDER BY 必剥、OFFSET/FETCH、DISTINCT/UNION 无排序可计数', () => {
  const top = planQueryCount('SELECT TOP 50000 * FROM t ORDER BY id', 'mssql')!
  assert.equal(top.sql, 'SELECT COUNT(*) AS __gewu_total FROM (SELECT   * FROM t\n) __gewu_cnt')
  assert.equal(top.originalLimit, 50000)
  assert.equal(clampQueryCount(80000, top), 50000)
  const topParen = planQueryCount('SELECT TOP (300) * FROM t', 'mssql')!
  assert.equal(topParen.originalLimit, 300)
  const distinctTop = planQueryCount('SELECT DISTINCT TOP 10 a FROM t', 'mssql')!
  assert.ok(distinctTop.sql.includes('SELECT DISTINCT'), distinctTop.sql)
  assert.equal(distinctTop.originalLimit, 10)

  const off = planQueryCount('SELECT * FROM t ORDER BY id OFFSET 100 ROWS FETCH NEXT 50000 ROWS ONLY', 'mssql')!
  assert.equal(off.sql, 'SELECT COUNT(*) AS __gewu_total FROM (SELECT * FROM t\n) __gewu_cnt')
  assert.equal(off.originalOffset, 100)
  assert.equal(off.originalLimit, 50000)
  assert.equal(clampQueryCount(1000, off), 900)

  // 分页续取对 DISTINCT/UNION 无排序要回落，但 wrap COUNT 不需要排序：照常计数
  assert.equal(planQueryPage('SELECT DISTINCT a FROM t', 'mssql', 0), null)
  assert.equal(planQueryCount('SELECT DISTINCT a FROM t', 'mssql')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT DISTINCT a FROM t\n) __gewu_cnt')
  assert.equal(planQueryCount('SELECT id FROM a UNION SELECT id FROM b', 'mssql')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT id FROM a UNION SELECT id FROM b\n) __gewu_cnt')
  assert.equal(planQueryCount('SELECT id FROM a UNION SELECT id FROM b ORDER BY id', 'mssql')!.sql,
    'SELECT COUNT(*) AS __gewu_total FROM (SELECT id FROM a UNION SELECT id FROM b\n) __gewu_cnt')
})

test('COUNT 计划：不可安全计数回落 null（与分页同等保守）', () => {
  const bad: Array<[string, any]> = [
    ['SELECT * FROM t FOR UPDATE', 'mysql'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'mysql'],
    ['SELECT * INTO t2 FROM t', 'postgres'],
    ['SELECT * FROM t; SELECT * FROM u', 'mysql'],
    ['WITH x AS (INSERT INTO t VALUES (1) RETURNING id) SELECT * FROM x', 'postgres'],
    ['SELECT @a := id FROM t', 'mysql'],
    ['SELECT nextval(\'s\')', 'postgres'],
    ['SELECT * FROM t LIMIT ?', 'mysql'],
    ['SELECT * FROM t LIMIT 10 + 5', 'mysql'],
    ['SHOW TABLES', 'mysql'],
    ['UPDATE t SET a = 1', 'mysql'],
    ['SELECT TOP 10 PERCENT * FROM t', 'mssql'],
    ['SELECT TOP 10 WITH TIES * FROM t ORDER BY id', 'mssql'],
    ['SELECT TOP 10 id FROM a UNION SELECT id FROM b', 'mssql'],
    ['SELECT * FROM t WITH (UPDLOCK)', 'mssql'],
    ['SELECT * FROM t ORDER BY id OPTION (MAXDOP 1)', 'mssql'],
    ['SELECT * INTO t2 FROM t', 'mssql']
  ]
  for (const [sql, d] of bad) assert.equal(planQueryCount(sql, d), null, sql)
})

test('离散取页保留总数：翻页无 count 不丢已知总数，耗尽以本页末尾校正，截断保留', () => {
  const plan = planQueryPage('SELECT * FROM t', 'mysql', 0, 1000)!
  const first = { ...finalizePagedResult(result(1001), plan, 0), totalRowsExact: 2500 }
  const plan2 = planQueryPage('SELECT * FROM t', 'mysql', 1000, 1000)!
  const second = finalizePagedResult(result(1001, 1000), plan2, 1000)
  assert.equal(second.totalRowsExact, undefined)
  const out = adoptDiscretePage(first, second, 1000, 1000)
  assert.equal(out.ok, true)
  assert.equal(out.result.rows.length, 1000)
  assert.equal(out.result.rows[0].id, 1000)
  assert.equal(out.result.totalRowsExact, 2500)
  assert.ok(String(out.result.info).includes('共 2,500 条'), String(out.result.info))
  // 耗尽：COUNT 说 2500、末页实际到 2003（期间删行），以实际为准
  const plan3 = planQueryPage('SELECT * FROM t', 'mysql', 2000, 1000)!
  const last = finalizePagedResult(result(3, 2000), plan3, 2000)
  const all = adoptDiscretePage(out.result, last, 2000, 1000)
  assert.equal(all.result.hasMore, false)
  assert.equal(all.result.totalRowsExact, 2003)
  // 超总上限页：不 truncated，已知总数保留
  const capPlan = planQueryPage('SELECT * FROM t', 'mysql', 99500, 1000, 100000)!
  const capped = finalizePagedResult(result(1001, 99500), capPlan, 99500)
  const cappedOut = adoptDiscretePage({ ...first, totalRowsExact: 150000 }, capped, 99500, 1000)
  assert.equal(cappedOut.result.truncated, false)
  assert.equal(cappedOut.result.hasMore, true)
  assert.equal(cappedOut.result.totalRowsExact, 150000)
  // 已知总数小于本页末尾+探针（数据在涨）：抬到下限
  const stale = adoptDiscretePage({ ...first, totalRowsExact: 1500 }, second, 1000, 1000)
  assert.equal(stale.result.totalRowsExact, 2001)
  // 契约：真实总数异步 COUNT 回填（首屏不被同步 COUNT 挡住）+ 独立
  // query:count，失败带原因不静默；query:run 内不再同步 COUNT
  assert.ok(read('src/main/db/base.ts').includes('countQueryRowsDetailed'))
  assert.ok(read('src/main/index.ts').includes('a.countQueryRowsDetailed'))
  assert.ok(read('src/main/index.ts').includes("handle('query:count'"))
  assert.ok(!read('src/main/index.ts').includes('await a.countQueryRows('))
})

test('maxRows 迁移：旧 1000+rev<2 → 100000/rev2；手动改回后不再迁移；非法回落默认', () => {
  assert.deepEqual(migrateMaxRows({ maxRows: 1000 }),
    { maxRows: DEFAULT_MAX_ROWS, maxRowsRev: 2, migrated: true })
  assert.deepEqual(migrateMaxRows({ maxRows: 1000, maxRowsRev: 1 }),
    { maxRows: DEFAULT_MAX_ROWS, maxRowsRev: 2, migrated: true })
  assert.deepEqual(migrateMaxRows({ maxRows: 1000, maxRowsRev: 2 }),
    { maxRows: 1000, maxRowsRev: 2, migrated: false })
  assert.equal(migrateMaxRows({ maxRows: 5000 }).maxRows, 5000)
  assert.equal(migrateMaxRows({ maxRows: 0 }).maxRows, 0)
  assert.equal(migrateMaxRows({}).maxRows, DEFAULT_MAX_ROWS)
  assert.equal(migrateMaxRows({ maxRows: 'x' as any }).maxRows, DEFAULT_MAX_ROWS)
  assert.equal(clampMaxRowsSetting(0), 0)
  assert.equal(clampMaxRowsSetting(999999), 500000)
  assert.equal(clampMaxRowsSetting('x'), DEFAULT_MAX_ROWS)
})

test('契约：query:page offset+limit 三层齐全，离散模型无累计 append，末页先 COUNT', () => {
  assert.ok(read('src/shared/types.ts').includes('page(connId: string, sql: string'))
  assert.ok(read('src/shared/types.ts').includes('count(connId: string, sql: string'))
  assert.ok(read('src/preload/index.ts').includes("invoke('query:page'"))
  assert.ok(read('src/preload/index.ts').includes("invoke('query:count'"))
  assert.ok(read('src/main/index.ts').includes("handle('query:page'"))
  assert.ok(read('src/main/index.ts').includes("handle('query:count'"))
  assert.ok(read('src/main/services/store.ts').includes('migrateMaxRows'))
  assert.ok(read('src/renderer/src/store/useStore.ts').includes('maxRows: 100000'))
  assert.ok(!read('src/main/db/base.ts').includes('maxRowsLimit = 5000'))
  const qe = read('src/renderer/src/components/QueryEditor.tsx')
  assert.ok(qe.includes('api.query.page'))
  assert.ok(qe.includes('api.query.count'))
  assert.ok(qe.includes('adoptDiscretePage'))
  assert.ok(qe.includes('pageOffsetOf(target, size)'))
  assert.ok(!qe.includes('appendQueryPage'))
  assert.ok(!qe.includes('loadMoreChunk'))
  assert.ok(qe.includes('计算总数'))
  assert.ok(qe.includes('未重启 dev'))
  // 底部排版还原：网格下方无分页栏整行，分页控件回到底部状态栏
  // 旧位置（recordPos + 分页下拉 + rf-nav 图标导航 + 页码），
  // main 经 gewudb:query-nav dispatch，QueryEditor 监听执行
  const main = read('src/renderer/src/main.tsx')
  assert.ok(!qe.includes('q-paging-bar'))
  assert.ok(!qe.includes('PageJumpInput'))
  assert.ok(main.includes('gewudb:query-nav'))
  assert.ok(qe.includes('gewudb:query-nav'))
  const sb = main.slice(main.indexOf('sb-query'))
  const sbOrder = ['sb-ro', 'sb-time', 'sb-pos', 'sb-size', 'rf-nav', 'name="skipStart"', 'name="chevronLeft"', 'rf-page', 'name="chevron"', 'name="skipEnd"']
  for (let i = 1; i < sbOrder.length; i++) {
    assert.ok(sb.indexOf(sbOrder[i - 1]) >= 0 && sb.indexOf(sbOrder[i - 1]) < sb.indexOf(sbOrder[i]),
      `状态栏顺序 ${sbOrder[i - 1]} 应在 ${sbOrder[i]} 前`)
  }
  // 分页图标方向：首页 |◀（竖线在左、三角朝左）、上一页 ◀、
  // 下一页 ▶、尾页 ▶|（三角朝右、竖线在右），定义不得对调
  const icon = read('src/renderer/src/components/Icon.tsx')
  assert.ok(icon.includes('skipStart: <><path d="M6 5.5v13"/><path d="M8.5 12L17 6.2v11.6L8.5 12z"/></>'),
    'skipStart 应为 |◀')
  assert.ok(icon.includes('skipEnd: <><path d="M18 5.5v13"/><path d="M15.5 12L7 6.2v11.6L15.5 12z"/></>'),
    'skipEnd 应为 ▶|')
  assert.ok(icon.includes('chevronLeft: <path d="M15 6l-6 6 6 6"/>'), '上一页应朝左')
  assert.ok(icon.includes('chevron: <path d="M9 6l6 6-6 6"/>'), '下一页应朝右')
  for (const op of ["op: 'first'", "op: 'prev'", "op: 'next'", "op: 'last'", "op: 'size'"]) {
    assert.ok(main.includes(op), `状态栏缺 dispatch ${op}`)
  }
  const css = read('src/renderer/src/styles.css')
  for (const cls of ['.rf-nav', '.rf-btn', '.rf-page', '.sb-pos', '.sb-size']) {
    assert.ok(css.includes(cls), `样式缺 ${cls}`)
  }
  assert.ok(!css.includes('.q-paging-bar'))
  // StatusInfo 发布分页字段，recordPos 真实总数/计数中/失败明示
  const store = read('src/renderer/src/store/useStore.ts')
  for (const f of ['page?: number', 'pageSize?: number', 'pageCount?: number', 'pageBusy?: boolean']) {
    assert.ok(store.includes(f), `StatusInfo 缺 ${f}`)
  }
  assert.ok(qe.includes('(共 {n} 条)'))
  assert.ok(!qe.includes('第 {a} - {b} 条'))
  assert.ok(qe.includes('(共 … 条)'))
  assert.ok(qe.includes('计算总数失败'))
  assert.ok(qe.includes('重新计算总数'))
  // 每页条数：settings.pageSize 只是新窗口默认值，初值读它；
  // 窗口内下拉只改本窗口、绝不写回配置；设置改默认值不影响已打开窗口
  // （启动载入只采纳一次）；localStorage 旧值不再决定；主进程接受配置选项
  assert.ok(qe.includes('normalizeResultPageSize(useStore.getState().settings.pageSize)'))
  assert.ok(qe.includes('configuredPageSize'))
  assert.ok(!qe.includes('persistPageSize'), '下拉改条数不得写回设置')
  assert.ok(qe.includes('pageSizeManualRef'))
  assert.ok(qe.includes('pageSizeDefaultAdoptedRef'))
  assert.ok(qe.includes('settingsLoaded'))
  const storeSrc = read('src/renderer/src/store/useStore.ts')
  assert.ok(storeSrc.includes('settingsLoaded: boolean'))
  assert.ok(storeSrc.includes('markSettingsLoaded'))
  const mainSrc = read('src/renderer/src/main.tsx')
  assert.ok(mainSrc.includes('markSettingsLoaded()'))
  assert.ok(!qe.includes('gewudb.resultPageSize'))
  // 首页/尾页点击必须生效：导航按钮不被 pageBusy 禁用（取页中点击取代
  // 在途深分页取页），图标 15px；尾页总数已知不重复 COUNT，COUNT 在途等回填
  assert.ok(main.includes('size={15}'), '分页图标应放大到 15px')
  assert.ok(!main.includes('pageBusy || !statusInfo.canPrev'), '首页/上一页不得被 busy 禁用')
  assert.ok(!main.includes('pageBusy || !statusInfo.canLast'), '末页不得被 busy 禁用')
  assert.ok(qe.includes('supersedeFetch'), '取页中点击导航应取代在途取页')
  // 取代必须等取消落地+队列排空再发新取页，fire-and-forget 会误杀新页
  assert.ok(qe.includes('await supersedeFetch()'), 'supersedeFetch 必须被 await')
  assert.ok(!qe.includes('void window.api.query.cancel(set?.connId'), '取消不得 fire-and-forget')
  const mysqlSrc = read('src/main/db/mysql.ts')
  assert.ok(mysqlSrc.includes('streamCancelled'), 'MySQL 取消标记应为流级')
  assert.ok(mysqlSrc.includes('if (this.cancelHook === hook)'), '旧流 settle 不得清新流钩子')
  assert.ok(qe.includes('let total = paging.totalRowsExact'), '尾页总数已知应直接跳不重复 COUNT')
  assert.ok(qe.includes('setFetchingPage(target)'), '取页条带应即时明示目标页')
  assert.ok(!qe.includes('resolveResultPageSize'))
  const options = read('src/renderer/src/components/OptionsDialog.tsx')
  for (const n of [50, 100, 200, 500, 1000, 5000]) {
    assert.ok(options.includes(`value={${n}}`), `配置数据页大小缺选项 ${n}`)
  }
  const mainProc = read('src/main/index.ts')
  assert.ok(mainProc.includes('normalizeResultPageSize(store.settings().pageSize)'))
  assert.ok(mainProc.includes('50/100/200/500/1000/5000'))
  // 自动 COUNT：执行后触发、会话串行队列、失败标 failed 可重试
  assert.ok(qe.includes('needsAutoCount'))
  assert.ok(qe.includes('enqueueSession'))
  assert.ok(qe.includes("countPhase: 'failed'"))
  // 四个 SQL 方言都接了离散分页 limit，Mongo/Redis 不冒充取页
  for (const f of ['mysql', 'postgres', 'sqlite', 'mssql']) {
    const src = read(`src/main/db/${f}.ts`)
    assert.ok(src.includes('pagingDialect'), f)
    assert.ok(src.includes('opts.limit'), f)
  }
})

test('COUNT 并行判定：普通 SELECT 独立连接，依赖会话上下文回落串行', async () => {
  const { countNeedsSession } = await import('../src/shared/queryPaging')
  // 普通 SELECT + 已选库：不依赖会话，可独立连接并行
  assert.equal(countNeedsSession('SELECT * FROM t WHERE a = 1', 'mysql', true), false)
  assert.equal(countNeedsSession('SELECT * FROM db.t ORDER BY id', 'mysql', true), false)
  // 未选库靠 USE 解析：回落会话
  assert.equal(countNeedsSession('SELECT * FROM t', 'mysql', false), true)
  // 用户变量 / 会话函数 / 临时表：回落会话
  assert.equal(countNeedsSession('SELECT * FROM t WHERE a = @x', 'mysql', true), true)
  assert.equal(countNeedsSession('SELECT LAST_INSERT_ID()', 'mysql', true), true)
  assert.equal(countNeedsSession('SELECT * FROM #tmp', 'mssql', true), true)
  assert.equal(countNeedsSession('SELECT * FROM pg_temp.t', 'postgres', true), true)
  assert.equal(countNeedsSession('SELECT * FROM temp.t', 'sqlite', true), true)
  // 字符串里的 @ 不误判
  assert.equal(countNeedsSession("SELECT * FROM t WHERE email = 'a@b.c'", 'mysql', true), false)
})

test('深分页延迟关联：单表有主键走内层扫主键，无主键/浅页/复杂语句回落直查', async () => {
  const { planDeepQueryPage, parseSimpleTableSelect } = await import('../src/shared/queryPaging')
  const deep = planDeepQueryPage(
    'SELECT * FROM `db`.`t` WHERE a > 1 ORDER BY created_at DESC', 'mysql', 7841000, 500, ['id'])!
  assert.ok(deep.sql.includes('JOIN (SELECT `t`.`id` AS `id` FROM `db`.`t` WHERE a > 1'), deep.sql)
  assert.ok(deep.sql.includes('ORDER BY `t`.`created_at` DESC, `t`.`id` ASC LIMIT 501 OFFSET 7841000'), deep.sql)
  assert.ok(deep.sql.startsWith('SELECT `t`.* FROM `db`.`t` JOIN'), deep.sql)
  assert.equal(deep.fetch, 501)
  // 无 ORDER BY 按主键定序；别名与显式列清单
  const aliased = planDeepQueryPage('SELECT o.id, o.name FROM orders o', 'mysql', 10000, 500, ['id'])!
  assert.ok(aliased.sql.includes('SELECT `o`.`id`, `o`.`name` FROM orders o JOIN'), aliased.sql)
  assert.ok(aliased.sql.includes('ORDER BY `o`.`id` ASC LIMIT 501 OFFSET 10000'), aliased.sql)
  // MSSQL OFFSET/FETCH 版
  const ms = planDeepQueryPage('SELECT * FROM dbo.t ORDER BY id', 'mssql', 10000, 500, ['id'])!
  assert.ok(ms.sql.includes('OFFSET 10000 ROWS FETCH NEXT 501 ROWS ONLY'), ms.sql)
  // 回落：浅页 / 无主键 / JOIN / GROUP BY / DISTINCT / 表达式列 / 子查询 WHERE
  assert.equal(planDeepQueryPage('SELECT * FROM t', 'mysql', 4999, 500, ['id']), null)
  assert.equal(planDeepQueryPage('SELECT * FROM t', 'mysql', 10000, 500, []), null)
  assert.equal(planDeepQueryPage('SELECT * FROM t JOIN u ON t.id = u.id', 'mysql', 10000, 500, ['id']), null)
  assert.equal(planDeepQueryPage('SELECT a, COUNT(*) FROM t GROUP BY a', 'mysql', 10000, 500, ['id']), null)
  assert.equal(planDeepQueryPage('SELECT DISTINCT a FROM t', 'mysql', 10000, 500, ['id']), null)
  assert.equal(planDeepQueryPage('SELECT a + 1 FROM t', 'mysql', 10000, 500, ['id']), null)
  assert.equal(planDeepQueryPage('SELECT * FROM t WHERE id IN (SELECT id FROM u)', 'mysql', 10000, 500, ['id']), null)
  assert.equal(parseSimpleTableSelect('SELECT * FROM t ORDER BY RAND()', 'mysql'), null)
})

test('契约：COUNT 共享池借连接并行、翻页队列分离、取页批量化', () => {
  const mainProc = read('src/main/index.ts')
  // P2-4：旧每连接一条 COUNT 适配器让多标签串行/串库，已改为共享元数据池逐请求借连接
  assert.ok(!mainProc.includes('ensureCountAdapter'), '不得恢复每连接 COUNT 适配器')
  assert.ok(mainProc.includes("lane: 'meta'"), 'COUNT 应走共享池 meta 通道借连接')
  assert.ok(mainProc.includes('supersedeCount'), 'COUNT 应有每标签生成号取代/取消')
  assert.ok(mainProc.includes('countNeedsSession'), '依赖会话的 COUNT 应回落串行')
  assert.ok(mainProc.includes('countInflight'), '停止应一并取消独立 COUNT')
  assert.ok(mainProc.includes('noteSessionStatements'), '事务/临时表状态应被跟踪')
  const qe = read('src/renderer/src/components/QueryEditor.tsx')
  assert.ok(qe.includes('enqueueCount'), 'COUNT 与翻页队列应分离')
  assert.ok(qe.includes('const pagingBusy = fetchingMore'), '计数中不得禁用分页控件')
  const mysqlSrc = read('src/main/db/mysql.ts')
  assert.ok(mysqlSrc.includes('rowsAsArray: true'), 'MySQL 取页应走数组行批量通道')
  assert.ok(mysqlSrc.includes('arrayRowsToObjects'), '数组行应单遍转对象+清洗')
  assert.ok(mysqlSrc.includes('planPageAsync'), 'MySQL 深分页应走延迟关联计划')
})
