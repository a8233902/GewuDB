import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { neutralizeSpreadsheetFormula } from '../src/shared/security'
import { coerceTypedFilterValue, mongoFilterValues } from '../src/shared/batchM'
import { canonicalPath, insideDir, PathGuard } from '../src/main/services/safePath'
import { buildGridFindMatrix, gridFindHits } from '../src/shared/gridFind'
import { lowerCached } from '../src/shared/perf'

const root = join(__dirname, '..', '..')
const src = (p: string) => readFileSync(join(root, p), 'utf8')

test('14 CSV 公式中和漏前导空白：空格/制表符后公式符一并中和，数值文本不误伤', () => {
  for (const v of [' =cmd', '  +cmd', '\t=cmd', ' -cmd', ' @cmd', '\u000b=cmd']) {
    assert.ok(neutralizeSpreadsheetFormula(v).startsWith("'"), JSON.stringify(v))
  }
  assert.equal(neutralizeSpreadsheetFormula(' -123'), ' -123')
  assert.equal(neutralizeSpreadsheetFormula(' +1.5e3'), ' +1.5e3')
  assert.equal(neutralizeSpreadsheetFormula(' hello'), ' hello')
  assert.equal(neutralizeSpreadsheetFormula('a=b'), 'a=b')
})

test('15 筛选强转不丢 bigint 精度，double Infinity 不生成', () => {
  assert.equal(coerceTypedFilterValue('9007199254740993', 'bigint'), '9007199254740993')
  assert.equal(coerceTypedFilterValue('-9007199254740993', 'bigint(20)'), '-9007199254740993')
  assert.equal(coerceTypedFilterValue('42', 'bigint'), 42)
  assert.equal(coerceTypedFilterValue('1.2300', 'decimal(10,4)'), '1.2300')
  assert.equal(coerceTypedFilterValue('12345678901234567890.5', 'numeric'), '12345678901234567890.5')
  assert.equal(coerceTypedFilterValue('1e999', 'double'), '1e999')
  assert.equal(coerceTypedFilterValue('1.5', 'double'), 1.5)
  assert.deepEqual(mongoFilterValues('9007199254740993'), ['9007199254740993', 9007199254740993n])
  assert.deepEqual(mongoFilterValues('1e999'), ['1e999'])
  assert.deepEqual(mongoFilterValues('42'), ['42', 42])
})

test('16 safePath 符号链接子目录不能带出写入，合法路径不误拦', () => {
  const base = mkdtempSync(join(tmpdir(), 'gewu-safepath-'))
  const data = join(base, 'data')
  const outside = join(base, 'outside')
  mkdirSync(data); mkdirSync(outside); mkdirSync(join(data, 'queries'))
  symlinkSync(outside, join(data, 'link'), 'junction')
  symlinkSync(outside, join(data, 'queries', 'link'), 'junction')
  const guard = new PathGuard(() => data)
  // W-09：数据根内只放行用户数据子目录（queries/backups/sql/temp）
  assert.ok(guard.check(join(data, 'queries', 'a.sql')).endsWith('a.sql'))
  assert.ok(guard.check(join(data, 'backups', 'x.nb3')).endsWith('x.nb3'))
  // 数据根根目录与 config/、logs/ 不再放行（主密钥/连接密文/设置不暴露给渲染层）
  assert.throws(() => guard.check(join(data, 'a.sql')), /禁止访问/)
  assert.throws(() => guard.check(join(data, 'config', '.key.os')), /禁止访问/)
  assert.throws(() => guard.check(join(data, 'config', 'settings.json')), /禁止访问/)
  assert.throws(() => guard.check(join(data, 'logs', 'app.log')), /禁止访问/)
  // 经符号链接子目录写到目录外：字面在内、规范化后在外，必须拒绝
  assert.throws(() => guard.check(join(data, 'link', 'evil.sql')), /禁止访问/)
  assert.throws(() => guard.check(join(data, 'queries', 'link', 'evil.sql')), /禁止访问/)
  assert.equal(insideDir(join(data, 'link', 'x'), data), false)
  // 用户对话框授权过的目录外文件放行（含尚未创建的新文件）
  const picked = join(outside, 'picked.sql')
  guard.grant(picked)
  assert.equal(guard.check(picked), canonicalPath(picked))
  // 授权文件经链接别名访问同一文件也放行
  writeFileSync(join(outside, 'real.sql'), 'x')
  guard.grant(join(outside, 'real.sql'))
  assert.ok(guard.check(join(data, 'link', 'real.sql')).endsWith('real.sql'))
  assert.throws(() => guard.check(''), /无效/)
  assert.throws(() => guard.check(join(base, 'nope.sql')), /禁止访问/)
})

test('17 VM 版本号单一来源（package.json）且为 x.y.z 格式', () => {
  const pkg = JSON.parse(src('package.json'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  // 主进程通过 app.getVersion() 读 package.json，不另存常量：锁住这一点防止版本号分叉
  const main = src('src/main/index.ts')
  assert.ok(main.includes("handle('app:version', () => app.getVersion())"))
})

test('18 P3：网格查找矩阵预筛语义不变、对象树小写缓存、cancelledRuns 只记在跑 run', () => {
  const rows = [
    { id: 1, name: '王兰', url: 'https://x/2025/9/1/' },
    { id: 11, name: '王', url: 'a 1 b' },
    { id: 2, name: 'bob', url: null }
  ]
  const cols = ['id', 'name', 'url']
  const matrix = buildGridFindMatrix(rows, cols, v => (v == null ? '' : String(v)))
  assert.deepEqual(gridFindHits(matrix, cols, '王'), [
    { row: 0, col: 'name' }, { row: 1, col: 'name' }
  ])
  // 全字：搜 1 不命中 URL 日期里的 1，命中独立成词的 1 与 id=1
  assert.deepEqual(gridFindHits(matrix, cols, '1', { wholeWord: true }), [
    { row: 0, col: 'id' }, { row: 1, col: 'url' }
  ])
  assert.deepEqual(gridFindHits(matrix, cols, '^b.b$', { useRegex: true }), [{ row: 2, col: 'name' }])
  assert.deepEqual(gridFindHits(matrix, cols, 'name'), [{ row: -1, col: 'name' }])
  assert.equal(lowerCached('AbC'), 'abc')
  assert.equal(lowerCached('AbC'), 'abc')
  const main = src('src/main/index.ts')
  assert.match(main, /runId && runOwners\.has\(runId\)/)
  assert.match(main, /cancelledRuns\.size > 500/)
  const sqlite = src('src/main/db/sqlite.ts')
  assert.doesNotMatch(sqlite, /LIMIT 50000/)
})

test('19 代码优化：补全懒加载不预取、查找/safePath 已拆出巨型文件', () => {
  const qe = src('src/renderer/src/components/QueryEditor.tsx')
  assert.doesNotMatch(qe, /setTimeout\(\(\) => \{ void getTableIndex\(\) \}/)
  const dg = src('src/renderer/src/components/DataGrid.tsx')
  assert.match(dg, /from '@shared\/gridFind'/)
  assert.doesNotMatch(dg, /const wordBoundary/)
  const main = src('src/main/index.ts')
  assert.match(main, /from '\.\/services\/safePath'/)
  assert.doesNotMatch(main, /const grantedPaths/)
})
