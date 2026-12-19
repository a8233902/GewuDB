/**
 * Top12 第 1 / 2 / 11 项回归测试（无测试框架，用 esbuild 打包源码后在 Node 里直跑）。
 *
 *   node scripts/regression-top12.mjs
 *
 * 覆盖：
 *  1. 查询分组名路径穿越：rename/remove 传 ../../.. 不得删/改根目录之外的目录；
 *  2. SQLite INSERT...RETURNING / WITH...INSERT / WITH...UPDATE...RETURNING 必须落盘
 *     （不关连接、另开实例读同一文件验证）；
 * 11. SQL 切分反斜杠转义（main 按方言 + renderer）、美化保留 MyBatis #{} 与动态标签、
 *     preload 转发 backup.reveal 的 name 与 saveExtracted 的 format。
 *
 * electron 与 paths 用 stub 替换：分组目录落在临时目录，绝不碰真实数据根。
 */
import { build } from 'esbuild'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'gewudb-top12-'))
process.env.GEWUDB_TEST_ROOT = tmp

let pass = 0
let fail = 0
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`) }
  else { fail++; console.log(`FAIL  ${name} ${extra}`) }
}
function eq(name, got, want) {
  check(name, JSON.stringify(got) === JSON.stringify(want), `\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`)
}

const entry = join(tmp, 'entry.ts')
writeFileSync(entry, `
export { smartSplit, splitStatements, hasExecutableSql } from ${JSON.stringify(join(root, 'src/main/db/base.ts'))}
export { SqliteAdapter, isMutatingSqliteSql } from ${JSON.stringify(join(root, 'src/main/db/sqlite.ts'))}
export * as queryFiles from ${JSON.stringify(join(root, 'src/main/services/queryFiles.ts'))}
export { beautifySql } from ${JSON.stringify(join(root, 'src/renderer/src/sqlFormat.ts'))}
export { splitStatements as uiSplit } from ${JSON.stringify(join(root, 'src/renderer/src/sqlStatements.ts'))}
`)

const stubPlugin = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onResolve({ filter: /\/paths$/ }, () => ({ path: 'paths', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, args => {
      if (args.path === 'electron') {
        return { contents: 'export const shell = { showItemInFolder() {}, async openPath() { return "" } }', loader: 'js' }
      }
      return {
        contents: `
          import { join } from 'node:path'
          const base = () => process.env.GEWUDB_TEST_ROOT
          export const configDir = () => join(base(), 'config')
          export const queriesDir = () => join(base(), 'queries')
          export const logsDir = () => join(base(), 'logs')
        `,
        loader: 'js'
      }
    })
  }
}

const outfile = join(tmp, 'bundle.mjs')
await build({
  entryPoints: [entry], bundle: true, platform: 'node', format: 'esm',
  outfile, plugins: [stubPlugin], logLevel: 'silent',
  // sql.js 是 WASM 包，保持外部依赖，从仓库 node_modules 解析
  external: ['sql.js']
})
// bundle 在临时目录，sql.js 要能解析：把 node_modules 链接过去（Windows 用 junction 语义由 fs 处理）
try {
  const { symlinkSync } = await import('node:fs')
  symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'junction')
} catch { /* 已存在或平台不支持时，靠 NODE_PATH 兜底 */ }

const M = await import(pathToFileURL(outfile).href)

// ---------------------------------------------------------------- 1. 分组路径穿越
console.log('[1] 查询分组路径穿越')
{
  const qf = M.queryFiles
  mkdirSync(join(tmp, 'config'), { recursive: true })
  writeFileSync(join(tmp, 'config', 'connections.json'), JSON.stringify([{ id: 'c1', name: 'conn' }]))
  const g = qf.newQueryGroup('c1', 'db', '正常组')
  eq('新建组名', g.name, '正常组')
  qf.saveQuery({ name: 'q1', connId: 'c1', database: 'db', sql: 'SELECT 1', group: '正常组' })

  // 根目录之外的哨兵目录：穿越删除/改名绝不能碰它
  const sentinel = join(tmp, 'sentinel')
  mkdirSync(sentinel, { recursive: true })
  writeFileSync(join(sentinel, 'keep.txt'), 'keep')

  for (const evil of ['../../sentinel', '..\\..\\sentinel', '../../../sentinel', '/sentinel', '..', '.']) {
    qf.removeQueryGroup('c1', 'db', evil, true)
    check(`removeQueryGroup(${JSON.stringify(evil)}) 不删哨兵`, existsSync(join(sentinel, 'keep.txt')))
    let threw = false
    try { qf.renameQueryGroup('c1', 'db', evil, 'x') } catch { threw = true }
    check(`renameQueryGroup(${JSON.stringify(evil)}) 不改哨兵`, threw && existsSync(join(sentinel, 'keep.txt')))
  }
  check('正常组仍在', qf.listGroups('c1', 'db').some(x => x.name === '正常组'))

  const renamed = qf.renameQueryGroup('c1', 'db', '正常组', 'a/b\\c:d')
  eq('改名走 safeName', renamed.name, 'a_b_c_d')
  const removed = qf.removeQueryGroup('c1', 'db', 'a_b_c_d', true)
  eq('删组返回组内查询', removed.length, 1)
  check('组已删除', !qf.listGroups('c1', 'db').some(x => x.name === 'a_b_c_d'))

  // removeQuery 只删 .sql 文件
  const keep = join(tmp, 'queries', 'conn', 'db', 'keep.txt')
  mkdirSync(dirname(keep), { recursive: true })
  writeFileSync(keep, 'keep')
  qf.removeQuery('conn/db/keep.txt')
  check('removeQuery 不删非 .sql 文件', existsSync(keep))
  qf.removeQuery('../../sentinel/keep.txt')
  check('removeQuery 穿越不删哨兵', existsSync(join(sentinel, 'keep.txt')))
}

// ---------------------------------------------------------------- 2. SQLite 落盘
console.log('[2] SQLite RETURNING / WITH...INSERT 落盘')
{
  eq('isMutating: WITH...INSERT', M.isMutatingSqliteSql('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x'), true)
  eq('isMutating: WITH...SELECT', M.isMutatingSqliteSql('WITH x AS (SELECT 1) SELECT * FROM x'), false)
  eq('isMutating: 注释打头 INSERT', M.isMutatingSqliteSql('/* c */ INSERT INTO t VALUES (1)'), true)
  eq('isMutating: EXPLAIN INSERT', M.isMutatingSqliteSql('EXPLAIN INSERT INTO t VALUES (1)'), false)
  eq('isMutating: SELECT 含 insert 字面量', M.isMutatingSqliteSql("SELECT 'insert'"), false)

  const file = join(tmp, 'test.db')
  const cfg = { id: 's1', name: 's', type: 'sqlite', host: '', port: 0, user: '', password: '', database: file }
  const a = new M.SqliteAdapter(cfg)
  await a.connect()
  await a.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  await a.query("INSERT INTO t (v) VALUES ('plain')")
  const r1 = await a.query("INSERT INTO t (v) VALUES ('returning') RETURNING id")
  eq('RETURNING 返回行', r1.rows.length, 1)
  await a.query("WITH x AS (SELECT 'cte' AS v) INSERT INTO t (v) SELECT v FROM x")
  await a.query("WITH x AS (SELECT 'cte2' AS v) INSERT INTO t (v) SELECT v FROM x RETURNING id")
  await a.query("UPDATE t SET v = 'upd' WHERE v = 'plain' RETURNING id")
  await a.query("-- 注释\nINSERT INTO t (v) VALUES ('comment-head')")

  // 不关 a，直接另开实例读同一文件：只有真落盘的行才看得到
  const b = new M.SqliteAdapter(cfg)
  await b.connect()
  const rows = (await b.query('SELECT v FROM t ORDER BY id')).rows.map(r => r.v)
  eq('另开实例读到全部行', rows, ['upd', 'returning', 'cte', 'cte2', 'comment-head'])
  await b.close()
  await a.close()
}

// ---------------------------------------------------------------- 11. 切分 / 美化 / preload
console.log('[11] SQL 切分反斜杠转义')
{
  eq('mysql 反斜杠转义不误切',
    M.splitStatements("SELECT 'a\\';b'; SELECT 2", 'mysql'),
    ["SELECT 'a\\';b'", 'SELECT 2'])
  eq('mysql 双引号转义不误切',
    M.splitStatements('SELECT "a\\";b"; SELECT 2', 'mysql'),
    ['SELECT "a\\";b"', 'SELECT 2'])
  eq('mysql 末尾双反斜杠后引号正常结束',
    M.splitStatements("SELECT 'a\\\\'; SELECT 2", 'mysql'),
    ["SELECT 'a\\\\'", 'SELECT 2'])
  eq('postgres 普通串反斜杠是字面字符',
    M.splitStatements("SELECT 'a\\'; SELECT 2", 'postgres'),
    ["SELECT 'a\\'", 'SELECT 2'])
  eq("postgres E'' 串反斜杠转义",
    M.splitStatements("SELECT E'a\\';b'; SELECT 2", 'postgres'),
    ["SELECT E'a\\';b'", 'SELECT 2'])
  eq('mysql # 注释内分号不切、纯注释剔除',
    M.splitStatements('# comment;\nSELECT 1; # tail\n', 'mysql'),
    ['# comment;\nSELECT 1'])
  eq('mysql #{} 占位不当注释',
    M.splitStatements('SELECT * FROM t WHERE id = #{id}; SELECT 2', 'mysql'),
    ['SELECT * FROM t WHERE id = #{id}', 'SELECT 2'])
  eq('DELIMITER 内反斜杠转义',
    M.splitStatements("DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 'a\\';b'; END$$\nDELIMITER ;\nSELECT 2", 'mysql').length,
    2)
  eq('ui 切分反斜杠转义',
    M.uiSplit("SELECT 'a\\';b'; SELECT 2").map(s => s.text),
    ["SELECT 'a\\';b';", 'SELECT 2'])
  eq('ui 切分注释内分号不切',
    M.uiSplit('SELECT 1 -- a;b\n; SELECT 2').length, 2)
  eq('ui 切分块注释内分号不切',
    M.uiSplit('SELECT /* a;b */ 1; SELECT 2').length, 2)
}

console.log('[11] 美化保留 MyBatis 占位与动态标签')
{
  const sql = "select * from t where id = #{memberId} and name = #{name,jdbcType=VARCHAR} and x = ${col}"
  const out = M.beautifySql(sql)
  check('#{} 原样保留', out.includes('#{memberId}') && out.includes('#{name,jdbcType=VARCHAR}'), out)
  check('${} 原样保留', out.includes('${col}'), out)
  check('不出现 # { 破坏形态', !out.includes('# {'), out)
  eq('美化幂等', M.beautifySql(out), out)

  const mapper = 'select * from t <where> <if test="name != null and name != \'\'"> and name = #{name} </if> </where> order by id'
  const mout = M.beautifySql(mapper)
  check('<where> 不大写', mout.includes('<where>') && !mout.includes('<WHERE>'), mout)
  check('<if test=...> 原样保留', mout.includes('<if test="name != null and name != \'\'">'), mout)
  check('标签内 #{} 保留', mout.includes('#{name}'), mout)
  eq('mapper 美化幂等', M.beautifySql(mout), mout)

  const fe = M.beautifySql("select * from t where id in <foreach collection='ids' item='id' open='(' separator=',' close=')'>#{id}</foreach>")
  check('<foreach> 标签与 #{id} 保留', fe.includes("<foreach collection='ids'") && fe.includes('#{id}') && fe.includes('</foreach>'), fe)

  const cmp = M.beautifySql('select * from t where a<b and b>0 and c > d')
  check('普通比较 < > 不受标签规则影响', cmp.includes('a < b') && cmp.includes('b > 0') && cmp.includes('c > d'), cmp)
}

console.log('[11] preload 参数转发')
{
  const preload = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  check('backup.reveal 转发 name', /reveal:\s*\(connId, db, name\)\s*=>\s*invoke\('backup:reveal', connId, db, name\)/.test(preload))
  check('backup.saveExtracted 转发 format', /saveExtracted:\s*\(connId, db, name, format\)\s*=>\s*invoke\('backup:saveExtracted', connId, db, name, format\)/.test(preload))
}

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
