import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripSqlComments } from '../src/shared/sqlComments'
import { validateMysqlRow } from '../src/main/db/mysqlValidate'
import { normalizeNaiveTemporalRows, formatNaiveTemporal } from '../src/shared/mssqlTemporal'
import { sqlLiteral } from '../src/main/services/valueLiteral'
import { smartSplit } from '../src/main/db/base'
import { readTableFile, readTableFileAsync, inspectTableFileAsync, tsvCell, toXmlText } from '../src/main/services/tabular'
import { writeRowsToFileAsync } from '../src/main/services/exporters'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const col = (name: string, type: string) => ({ name, type, nullable: true, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 0 })

test('W-02 stripSqlComments 引号感知：字面量内的 /* */ 与 # 行保留，真实注释仍剥离', () => {
  const sql = [
    'CREATE TABLE t (id INT, v TEXT);',
    "INSERT INTO t VALUES (1, 'A/*x*/B');",
    "INSERT INTO t VALUES (2, 'line1",
    "#notcomment');",
    '-- real line comment',
    '/* real block comment */',
    "INSERT INTO t VALUES (3, 'keep');"
  ].join('\n')
  const stripped = stripSqlComments(sql)
  assert.ok(stripped.includes("'A/*x*/B'"), '字面量里的 /*x*/ 必须保留')
  assert.ok(stripped.includes('#notcomment'), '多行字面量续行的 # 必须保留')
  assert.ok(!stripped.includes('real line comment'))
  assert.ok(!stripped.includes('real block comment'))
  const stmts = smartSplit(stripped)
  assert.equal(stmts.length, 4)
  assert.ok(stmts[1].includes("'A/*x*/B'"))
  assert.ok(stmts[2].includes('#notcomment'))
})

test('W-01/E-01 SQL 字面量：反斜杠/尾反斜杠/引号按方言转义', () => {
  assert.equal(sqlLiteral('C:\\path\\to\\file', 'mysql'), "'C:\\\\path\\\\to\\\\file'")
  assert.equal(sqlLiteral('ends with backslash\\', 'mysql'), "'ends with backslash\\\\'")
  assert.equal(sqlLiteral("quote's", 'mysql'), "'quote''s'")
  assert.equal(sqlLiteral('A/*x*/B', 'mysql'), "'A/*x*/B'")
  assert.equal(sqlLiteral('a\\b', 'mssql'), "'a\\b'")
  assert.equal(sqlLiteral('a\\b', 'postgres'), "E'a\\\\b'")
  assert.equal(sqlLiteral('a\\b', 'sqlite'), "'a\\b'")
  assert.equal(sqlLiteral({ a: 1 }, 'mysql'), '\'{"a":1}\'')
})

test('F-15/W-07 反斜杠注入串被转义成普通字面量', () => {
  const lit = sqlLiteral("qa_20261226\\' OR 1=1 -- ", 'mysql')
  assert.equal(lit, "'qa_20261226\\\\'' OR 1=1 -- '")
  assert.ok(!/\\\\'/.test(lit.replace(/''/g, '')), '不应留下可逃逸的 \\\' 序列')
})

test('W-03 iteratePages 不再按估算 total 提前终止', () => {
  const jobs = src('src/main/services/jobs.ts')
  assert.ok(!jobs.includes('seen >= total'), '不得用估算 total 作为终止条件')
  assert.match(jobs, /if \(r\.rows\.length < PAGE\) break/)
})

test('F-01 MySQL 写入前客户端校验：长度/范围/日期/精度/枚举/JSON', () => {
  const cols: any[] = [
    col('v', 'varchar(50)'), col('t', 'text'), col('n', 'tinyint'), col('d', 'date'),
    col('m', 'decimal(10,4)'), col('e', "enum('a','b')"), col('j', 'json'), col('dt', 'datetime')
  ]
  assert.match(validateMysqlRow({ v: 'x'.repeat(200) }, cols) || '', /50/)
  assert.match(validateMysqlRow({ t: 'x'.repeat(70000) }, cols) || '', /65535/)
  assert.match(validateMysqlRow({ n: 999 }, cols) || '', /127/)
  assert.match(validateMysqlRow({ n: -129 }, cols) || '', /128/)
  assert.match(validateMysqlRow({ d: '2026-02-30' }, cols) || '', /日期无效/)
  assert.match(validateMysqlRow({ d: '2026-02-28' }, cols) || '', /^$/)
  assert.match(validateMysqlRow({ m: 'abc' }, cols) || '', /数字/)
  assert.match(validateMysqlRow({ m: '1234567.789' }, cols) || '', /整数位/)
  assert.match(validateMysqlRow({ m: '1.23456' }, cols) || '', /小数位/)
  assert.match(validateMysqlRow({ e: 'z' }, cols) || '', /ENUM/)
  assert.match(validateMysqlRow({ j: '{bad' }, cols) || '', /JSON/)
  assert.match(validateMysqlRow({ dt: '2026-02-30 10:00:00' }, cols) || '', /日期时间无效/)
  // 合法值全部通过
  assert.equal(validateMysqlRow({ v: '中文', t: 'x'.repeat(1000), n: 127, d: '2026-02-28', m: '12.3456', e: 'b', j: '{"a":1}', dt: '2026-12-31 23:59:59' }, cols), null)
  assert.equal(validateMysqlRow({ j: { a: 1 } }, cols), null)
  assert.equal(validateMysqlRow({ d: '0000-00-00' }, cols), null)
})

test('F-02/F-07 源码落位：norm 序列化对象、primary 索引走 ADD PRIMARY KEY', () => {
  const mysql = src('src/main/db/mysql.ts')
  assert.match(mysql, /typeof v === 'object'[\s\S]{0,120}JSON\.stringify\(v\)/, 'norm() 必须把对象 JSON.stringify')
  assert.match(mysql, /index\.primary[\s\S]{0,200}ADD PRIMARY KEY/)
})

test('F-12 非法外键动作报错（含 MSSQL 下划线形式归一化）', async () => {
  const { normalizeFkAction } = await import('../src/shared/batchM')
  assert.throws(() => normalizeFkAction('CASCADEX'), /外键动作不合法/)
  assert.equal(normalizeFkAction('NO_ACTION', 'mssql'), 'NO ACTION')
  assert.equal(normalizeFkAction('SET_NULL', 'mssql'), 'SET NULL')
})

test('M-02 datetime2 显示按墙钟 UTC 分量，datetimeoffset 保持瞬时 Date', () => {
  const d = new Date(Date.UTC(2026, 0, 1, 10, 0, 0, 123))
  const rows = normalizeNaiveTemporalRows(
    [{ dt: d, dt2: d, dto: d, date: d, time: d }],
    { dt: 'datetime2', dt2: 'datetime', dto: 'datetimeoffset', date: 'date', time: 'time' }
  )
  assert.equal(rows[0].dt, '2026-01-01 10:00:00.123')
  assert.equal(rows[0].dt2, '2026-01-01 10:00:00.123')
  assert.equal(rows[0].date, '2026-01-01')
  assert.equal(rows[0].time, '10:00:00.123')
  assert.equal(rows[0].dto, d, 'datetimeoffset 不做墙钟改写')
  assert.equal(formatNaiveTemporal(new Date(Date.UTC(2026, 11, 31)), 'date'), '2026-12-31')
  const mssql = src('src/main/db/mssql.ts')
  assert.match(mssql, /isTzAwareIso\(v\)\) return sql\.DateTimeOffset/, 'infer 必须与 norm 的 Date 转换一致')
})

test('M-01 渲染层不再退回第一列定位行；SQL Server API 层有主键闸', () => {
  const grid = src('src/renderer/src/components/DataGrid.tsx')
  assert.ok(!grid.includes('columns.slice(0, 1)'), 'DataGrid 不得用第一列当定位键')
  assert.ok(!grid.includes('baseColumns.slice(0, 1)'), 'DataGrid 不得用第一列当定位键')
  assert.match(grid, /const requirePk = \(\): string\[\] \| null/)
  const mssql = src('src/main/db/mssql.ts')
  assert.match(mssql, /private async keyGuard\(/)
  assert.match(mssql, /该表没有主键，无法安全定位行/)
})

test('W-04 查询执行有同步重入守卫（双击 Ctrl+Enter 不发第二条 SQL）', () => {
  const q = src('src/renderer/src/components/QueryEditor.tsx')
  assert.match(q, /const runBusyRef = useRef\(false\)/)
  assert.match(q, /if \(runBusyRef\.current\) return/)
  assert.match(q, /runBusyRef\.current = true/)
  assert.match(q, /try \{ await runOnce\(mode, override, opts\) \} finally \{ runBusyRef\.current = false \}/)
})

test('E-05 CSV/TSV 导入自动识别 GBK/GB18030（同步与流式路径）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gewudb-p1-'))
  try {
    const p = join(dir, 'gbk.csv')
    // 表头 id,name；第 1 行 测试（B2E2 CAD4）；第 2 行 中文（D6D0 CEC4）
    writeFileSync(p, Buffer.concat([
      Buffer.from('id,name\n1,'), Buffer.from([0xb2, 0xe2, 0xca, 0xd4]),
      Buffer.from('\n2,'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n')
    ]))
    const syncRows = readTableFile(p)
    assert.deepEqual(syncRows, [{ id: 1, name: '测试' }, { id: 2, name: '中文' }])
    const asyncRows = await readTableFileAsync(p)
    assert.deepEqual(asyncRows, [{ id: 1, name: '测试' }, { id: 2, name: '中文' }])
    const info = await inspectTableFileAsync(p)
    assert.deepEqual(info.columns, ['id', 'name'])
    assert.equal(info.samples[0].name, '测试')

    const tsv = join(dir, 'gbk.tsv')
    writeFileSync(tsv, Buffer.concat([
      Buffer.from('id\tname\n1\t'), Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), Buffer.from('\n')
    ]))
    assert.deepEqual(readTableFile(tsv), [{ id: '1', name: '测试' }])
    assert.deepEqual(await readTableFileAsync(tsv), [{ id: '1', name: '测试' }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('E-02 JSON 列在 TSV/XML/JSON 导出中不再写成 [object Object]', async () => {
  // TSV 字段含引号时整体加引号并双写（RFC 风格），解析回来仍是 JSON 文本
  assert.equal(tsvCell({ a: 1 }), '"{""a"":1}"')
  const xml = toXmlText([{ id: 1, j: { a: 1 } }])
  assert.ok(!xml.includes('[object Object]'))
  assert.ok(xml.includes('{&quot;a&quot;:1}'))
  const dir = mkdtempSync(join(tmpdir(), 'gewudb-p1-'))
  try {
    const jp = join(dir, 'x.json')
    await writeRowsToFileAsync(jp, [{ id: 1, j: { a: 1 } }], 'json', 't')
    const parsed = JSON.parse(readFileSync(jp, 'utf8'))
    assert.deepEqual(parsed[0].j, { a: 1 }, 'JSON 导出应保留对象结构')
    const cp = join(dir, 'x.csv')
    await writeRowsToFileAsync(cp, [{ id: 1, j: { a: 1 } }], 'csv', 't')
    assert.ok(readFileSync(cp, 'utf8').includes('"{""a"":1}"'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
