import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  backupStampName, dedupeFileName, parseRedisDbIndex, redisScanTruncated,
  redactSensitive, isGeoCacheFresh, GEO_CACHE_TTL_MS,
  versionFromFileName, effectiveManifestVersion,
  stableSortKeys, stableOrderBySql, mongoSampleSize, MONGO_SAMPLE_MAX
} from '../src/shared/batchL'
import { safePathSegment } from '../src/shared/security'
import { sqlLiteral, cellText, cellTextForWidth } from '../src/main/services/valueLiteral'
import { deferredJoinSql, DEEP_OFFSET } from '../src/main/db/perf'

const root = join(__dirname, '..', '..')
const src = (p: string) => readFileSync(join(root, p), 'utf8')

test('L8 backupStampName 毫秒级 + dedupeFileName 重名避让', () => {
  const d = new Date(2026, 11, 21, 8, 52, 32, 7)
  assert.equal(backupStampName('nb3', d), '20261221085232007.nb3')
  const taken = new Set(['a.nb3', 'a_2.nb3'])
  assert.equal(dedupeFileName('a.nb3', n => taken.has(n)), 'a_3.nb3')
  assert.equal(dedupeFileName('b.nb3', n => taken.has(n)), 'b.nb3')
  assert.equal(dedupeFileName('noext', n => n === 'noext'), 'noext_2')
})

test('L8/L3 safePathSegment 纯点名回落、非法字符与截断', () => {
  assert.equal(safePathSegment('..'), '_')
  assert.equal(safePathSegment('.'), '_')
  assert.equal(safePathSegment(''), '_')
  assert.equal(safePathSegment('a/b\\c:d'), 'a_b_c_d')
  assert.equal(safePathSegment('.hidden'), '.hidden')
  assert.equal(safePathSegment('  ..name..  ', { fallback: 'Query', stripEdgeDots: true }), 'name')
  assert.equal(safePathSegment('x'.repeat(100)).length, 80)
})

test('L9 parseRedisDbIndex 严格解析', () => {
  assert.equal(parseRedisDbIndex('db3'), 3)
  assert.equal(parseRedisDbIndex('3'), 3)
  assert.equal(parseRedisDbIndex(' DB12 '), 12)
  assert.equal(parseRedisDbIndex('db3x'), 0)
  assert.equal(parseRedisDbIndex('x3'), 0)
  assert.equal(parseRedisDbIndex('-1'), 0)
  assert.equal(parseRedisDbIndex(''), 0)
  assert.equal(parseRedisDbIndex(undefined), 0)
  assert.equal(redisScanTruncated(500, 500, false), true)
  assert.equal(redisScanTruncated(500, 500, true), false)
  assert.equal(redisScanTruncated(499, 500, false), false)
})

test('L7/W-08 redactSensitive 与 redactSecrets 合并为同一份脱敏器，覆盖口令/连接串/令牌', () => {
  assert.equal(
    redactSensitive('connect mysql://root:s3cret@db.internal:3306/app failed'),
    'connect mysql://root:******@db.internal:3306/app failed')
  assert.match(redactSensitive('{"password":"hunter2","host":"h1"}'), /"password":\*\*\*\*\*\*/)
  assert.match(redactSensitive('password=hunter2 host=h1'), /password=\*\*\*\*\*\* host=h1/)
  assert.match(redactSensitive('Authorization: Bearer abc.def'), /Bearer \*\*\*\*\*\*/)
  assert.doesNotMatch(redactSensitive('SELECT * FROM users WHERE id=1'), /\*\*\*/)
  const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'
  assert.equal(redactSensitive(pem), '***PRIVATE KEY***')
  // W-08 新增覆盖：sshpass / Redis 空用户名 URL / AUTH / SET PASSWORD
  assert.doesNotMatch(redactSensitive('sshpass -p wbhunter2 ssh x'), /wbhunter2/)
  assert.match(redactSensitive('sshpass -p wbhunter2 ssh x'), /sshpass -p \*{6} ssh x/)
  assert.equal(redactSensitive('redis://:wbhunter2@127.0.0.1:6379'), 'redis://:******@127.0.0.1:6379')
  assert.doesNotMatch(redactSensitive('AUTH wbhunter2'), /wbhunter2/)
  assert.doesNotMatch(redactSensitive("SET PASSWORD = 'wbhunter2'"), /wbhunter2/)
  assert.doesNotMatch(redactSensitive("SET PASSWORD FOR 'u'@'h' = 'wbhunter2'"), /wbhunter2/)
})

test('L6 地理缓存 24h + 清单版本取较大者', () => {
  const now = 1_700_000_000_000
  assert.equal(isGeoCacheFresh(now - GEO_CACHE_TTL_MS + 1, now), true)
  assert.equal(isGeoCacheFresh(now - GEO_CACHE_TTL_MS, now), false)
  assert.equal(isGeoCacheFresh(0, now), false)
  assert.equal(versionFromFileName('GewuDB-Setup-1.0.3.exe'), '1.0.3')
  assert.equal(versionFromFileName('setup.exe'), '')
  const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
  assert.equal(effectiveManifestVersion('1.0.0', 'GewuDB-Setup-1.0.3.exe', cmp), '1.0.3')
  assert.equal(effectiveManifestVersion('1.0.4', 'GewuDB-Setup-1.0.3.exe', cmp), '1.0.4')
  assert.equal(effectiveManifestVersion('1.0.0', 'setup.exe', cmp), '1.0.0')
})

test('L6 update/latest.json version 与 fileName 一致（beat tag 未动，待爸爸仓库改名）', () => {
  const d = JSON.parse(src('update/latest.json'))
  assert.equal(d.version, versionFromFileName(d.fileName))
})

test('L11 stableSortKeys/stableOrderBySql 主键定序与 tiebreaker', () => {
  assert.deepEqual(stableSortKeys([], ['id']), [{ field: 'id', order: 'asc' }])
  assert.deepEqual(
    stableSortKeys([{ field: 'name', order: 'desc' }], ['id']),
    [{ field: 'name', order: 'desc' }, { field: 'id', order: 'asc' }])
  assert.deepEqual(
    stableSortKeys([{ field: 'id', order: 'desc' }], ['id']),
    [{ field: 'id', order: 'desc' }])
  assert.equal(stableOrderBySql([], [], s => `"${s}"`), '')
  assert.equal(stableOrderBySql([], ['a', 'b'], s => `\`${s}\``), ' ORDER BY `a` ASC, `b` ASC')
})

test('L11 deferredJoinSql 内层选页也补主键 tiebreaker', () => {
  const sql = deferredJoinSql({
    tableRef: '`t`', pkCols: ['id'], whereSql: '',
    sorts: [{ field: 'name', order: 'asc' }],
    quote: c => `\`${c}\``, offset: DEEP_OFFSET, limit: 100, dialect: 'limit'
  })!
  assert.match(sql, /ORDER BY `name` ASC, `id` ASC LIMIT/)
  assert.match(sql, /ORDER BY t\.`name` ASC, t\.`id` ASC$/)
})

test('L10 mongoSampleSize 上限与小集合全采', () => {
  assert.equal(mongoSampleSize(undefined), MONGO_SAMPLE_MAX)
  assert.equal(mongoSampleSize(0), MONGO_SAMPLE_MAX)
  assert.equal(mongoSampleSize(30), 30)
  assert.equal(mongoSampleSize(100000), MONGO_SAMPLE_MAX)
})

test('L3 valueLiteral 共享实现与反斜杠转义（W-01）', () => {
  assert.equal(sqlLiteral(null), 'NULL')
  assert.equal(sqlLiteral(true, 'mssql'), '1')
  assert.equal(sqlLiteral("a'b"), "'a''b'")
  // E-02：对象统一写 JSON 文本，不再 [object Object]
  assert.equal(sqlLiteral({ a: 1 }, 'mysql', { jsonObject: true }), '\'{"a":1}\'')
  assert.equal(sqlLiteral({ a: 1 }, 'mysql'), '\'{"a":1}\'')
  // W-01/E-01：MySQL 反斜杠必须转义（\t 不变成 TAB、\\ 不塌缩、结尾 \ 不吞收尾引号）
  assert.equal(sqlLiteral('C:\\path\\to\\file', 'mysql'), "'C:\\\\path\\\\to\\\\file'")
  assert.equal(sqlLiteral('ends with backslash\\', 'mysql'), "'ends with backslash\\\\'")
  assert.equal(sqlLiteral('a\\\\b', 'mysql'), "'a\\\\\\\\b'")
  assert.equal(sqlLiteral('C:\\path', 'mssql'), "'C:\\path'")
  assert.equal(sqlLiteral('C:\\path', 'postgres'), "E'C:\\\\path'")
  assert.equal(sqlLiteral('C:\\path', 'sqlite'), "'C:\\path'")
  assert.equal(cellText({ a: 1 }), '{"a":1}')
  assert.equal(cellText(null), '')
  assert.equal(cellTextForWidth('x'.repeat(300)).length, 200)
  assert.equal(cellTextForWidth({ a: 1 }), '[object Object]')
})

test('L1/L2/L5 配置与死代码清理落位', () => {
  for (const cfg of ['tsconfig.web.json', 'tsconfig.node.json']) {
    const d = JSON.parse(src(cfg))
    assert.equal(d.compilerOptions.noUnusedLocals, true, cfg)
    assert.equal(d.compilerOptions.noUnusedParameters, true, cfg)
  }
  const pkg = JSON.parse(src('package.json'))
  assert.equal(pkg.scripts.lint, 'node scripts/lint.mjs')
  // 版本号单一来源是 package.json（主进程 app.getVersion() 直接取它）；这里只锁格式，不再写死具体版本
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version 应为 x.y.z 语义化版本')
  const all = ['src/main/db/base.ts', 'src/main/services/backup.ts', 'src/main/services/nb3.ts',
    'src/main/services/store.ts', 'src/main/services/jobs.ts', 'src/main/db/redis.ts']
    .map(src).join('\n')
  for (const dead of ['drainSql', 'export function writeBackup(', 'nb3Size', 'getConnectionRedacted', 'recordHistory', 'RedisRowKey']) {
    assert.ok(!all.includes(dead), `死代码 ${dead} 应已删除`)
  }
})

test('L6/L7/L8/L9/L10 接线：缓存/脱敏/列表容错/截断标记/$sample', () => {
  assert.match(src('src/main/services/updater.ts'), /update-geo\.json/)
  assert.match(src('src/main/services/updater.ts'), /effectiveManifestVersion/)
  assert.match(src('src/main/services/log.ts'), /redactSecrets\(/)
  assert.match(src('src/main/services/backup.ts'), /backupDir\(connId, db, false\)/)
  assert.match(src('src/main/index.ts'), /dedupeBackupName\(opts\.connId, opts\.db, name\)/)
  assert.match(src('src/main/db/redis.ts'), /meta\.truncated = true/)
  assert.match(src('src/main/db/mongodb.ts'), /\$sample/)
  assert.match(src('docs/electron-upgrade-assessment.md'), /只评估不升级/)
})
