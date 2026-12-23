import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * D-05 ~ D-09 回归锁（报告 2026-12-23 修复批次）。
 * 只做源码守卫 + 纯函数断言，不依赖真实数据库。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const main = read('src/main/index.ts')
const types = read('src/shared/types.ts')
const mssql = read('src/main/db/mssql.ts')
const redis = read('src/main/db/redis.ts')
const base = read('src/main/db/base.ts')
const sidebar = read('src/renderer/src/components/Sidebar.tsx')
const editor = read('src/renderer/src/components/QueryEditor.tsx')
const view = read('src/renderer/src/components/TableDataView.tsx')
const grid = read('src/renderer/src/components/DataGrid.tsx')
const utility = read('src/renderer/src/components/UtilityPanel.tsx')
const dict = read('src/shared/data-dictionary.ts')
const css = read('src/renderer/src/styles.css')

test('D-06 query.run 显式传入的 pageSize 与 query.page 同口径校验（非法直接报错，不再静默回落 100）', () => {
  const run = main.slice(main.indexOf("handle('query:run'"), main.indexOf("handle('query:page'"))
  assert.match(run, /const firstPageLimit = pageSize == null\s*\n\s*\? normalizeResultPageSize\(store\.settings\(\)\.pageSize\)\s*\n\s*: Math\.floor\(Number\(pageSize\)\)/)
  assert.match(run, /\(RESULT_PAGE_SIZES as readonly number\[\]\)\.includes\(firstPageLimit\)/)
  assert.match(run, /每页行数不合法（只支持 50\/100\/200\/500\/1000\/5000）/)
  // 旧写法（把显式传参也 normalize 成 100）不得回归
  assert.doesNotMatch(run, /: normalizeResultPageSize\(Math\.floor\(Number\(pageSize\)\)\)/)
})

test('D-07 data.page 对空页显式打标 empty，渲染层优先采信', () => {
  assert.match(types.slice(types.indexOf('export interface DataPageResult'), types.indexOf('export type RowKey')), /empty\?: boolean/)
  const page = main.slice(main.indexOf("handle('data:page'"), main.indexOf("handle('data:insert'"))
  assert.match(page, /if \(r\.rows\.length === 0 && \(clean\.page \|\| 1\) > 1\) r\.empty = true/)
  // 渲染层：r.empty 优先于启发式 tablePagingView
  assert.match(view, /const correction = r\.empty && page > 1/)
  assert.match(view, /r\.totalEstimated \? page - 1 : Math\.max\(1, Math\.min\(page - 1, Math\.ceil\(totalNum \/ Math\.max\(1, pageSize\)\)\)\)/)
})

test('D-08 Redis 键的 tableMeta kind 为 key（不再借用 collection）', () => {
  // redis.ts 的 tableMetaFresh 返回 kind:'key'，且整个适配器不再产出 kind:'collection'
  assert.match(redis, /name: key,\s*\n\s*\/\/ D-08：Redis 键就是键[\s\S]{0,120}?kind: 'key',/)
  assert.doesNotMatch(redis, /kind: 'collection'/)
  assert.match(types, /kind: 'table' \| 'view' \| 'collection' \| 'key'/)
  // 能力矩阵：key 不开放索引/外键（除非本身带了索引）
  assert.match(base, /indexes: \(meta\.kind !== 'collection' && meta\.kind !== 'key'\) \|\| \(meta\.indexes\?\.length \?\? 0\) > 0/)
  assert.match(base, /foreignKeys: meta\.kind === 'table'/)
  // 渲染层各分支兼容 key
  assert.match(grid, /const schemaless = tm\?\.kind === 'collection' \|\| tm\?\.kind === 'key'/)
  assert.match(utility, /const isKey = tm\?\.kind === 'key' \|\| \(connType === 'redis' && tm\?\.kind === 'collection'\)/)
  assert.match(utility, /k === 'key' \? t\('键'\)/)
  assert.match(dict, /kind === 'key' \? '键'/)
})

test('D-09 SQL Server 探库/主池/会话池并行握手，Redis 首连不再多余 ping', () => {
  const connect = mssql.slice(mssql.indexOf('async connect(): Promise<void>'), mssql.indexOf('async close(): Promise<void>'))
  assert.match(connect, /const needProbe = this\.role !== 'session' && targetDb\.toLowerCase\(\) !== 'master'/)
  assert.match(connect, /const poolP = this\.role !== 'session' \? new sql\.ConnectionPool\(cfg\)\.connect\(\) : Promise\.resolve\(null\)/)
  assert.match(connect, /const sessP = new sql\.ConnectionPool\(\{/)
  assert.match(connect, /const probeP = needProbe \? this\.databaseExists\(targetDb\) : Promise\.resolve\(true\)/)
  assert.match(connect, /const \[poolR, sessR, probeR\] = await Promise\.allSettled\(\[poolP, sessP, probeP\]\)/)
  // 探库结论为「库不存在」时仍返回原来的友好错误，并回收已建好的池
  assert.match(connect, /probeR\.status === 'fulfilled' && probeR\.value === false/)
  assert.match(connect, /数据库「\$\{targetDb\}」不存在或无访问权限/)
  assert.match(connect, /if \(this\.role !== 'session'\) this\.pool = poolR\.value/)
  // 旧的串行握手不得回归
  assert.doesNotMatch(connect, /await this\.databaseExists\(targetDb\) === false\)\s*\n\s*throw/)
  // Redis：clientFor 已等到 ready 并做过往返，connect 不再补 ping
  const rconn = redis.slice(redis.indexOf('async connect()'), redis.indexOf('async close()'))
  assert.match(rconn, /await this\.clientFor\(dbIndexOf\(this\.cfg\.database\), 'meta'\)/)
  assert.doesNotMatch(rconn, /await c\.ping\(\)/)
})

test('D-05 分类展开乐观展开 + 骨架行，打开库后台预取对象；新标签预热缩短；连接行阶段提示', () => {
  // toggleCat：先乐观展开再加载；空分类加载完收回；加载中重复点击不收起
  const cat = sidebar.slice(sidebar.indexOf('const toggleCat = async'), sidebar.indexOf('const dblClickDb = async'))
  assert.match(cat, /if \(expandedNow\.has\(catKey\)\) \{\s*\n\s*if \(busyRef\.current\.has\(loadKey\)\) return/)
  assert.match(cat, /\/\/ 先展开 \+ 骨架行，再等对象列表\s*\n\s*useStore\.setState\(s => \(\{ expanded: new Set\(s\.expanded\)\.add\(catKey\) \}\)\)\s*\n\s*const loaded = await withBusy\(loadKey, \(\) => ensureDbObjects\(connId, db\)\)/)
  assert.match(cat, /空分类：加载完仍收起（不显示空壳）/)
  // 并发合并：预取与点分类共用一趟 IPC；被更新 fetch 序号顶掉时仍返回真实列表供判断空分类
  assert.match(sidebar, /const objInflightRef = useRef<Map<string, Promise<DbObject\[\] \| undefined>>>\(new Map\(\)\)/)
  assert.match(sidebar, /if \(!force && inflight\) \{\s*\n\s*const list = await inflight\s*\n\s*return useStore\.getState\(\)\.tree\[k\] \?\? list/)
  assert.match(sidebar, /const objs = useStore\.getState\(\)\.tree\[metaKey\(connId, db\)\] \|\| loaded \|\| \[\]/)
  // 打开库时后台预取
  const open = sidebar.slice(sidebar.indexOf('const toggleDbOpen = async'), sidebar.indexOf('const ensureDbObjects = async'))
  assert.match(open, /window\.setTimeout\(\(\) => \{ void ensureDbObjects\(connId, db\) \}, 0\)/)
  // 骨架行 + 阶段提示
  assert.match(sidebar, /<div className="tree-skel"[\s\S]{0,200}?role="status" aria-label=\{t\('加载中…'\)\}/)
  assert.match(css, /\.tree-skel \{/)
  assert.match(css, /@keyframes skel-shine/)
  assert.match(sidebar, /\{busy\[rootKey\] && <span className="conn-stage"><span className="spin-sm" \/> \{t\('正在连接…'\)\}<\/span>\}/)
  assert.match(css, /\.conn-stage \{/)
  // 新标签会话预热：延迟 400ms → 120ms
  assert.match(editor, /window\.api\.query\.warmSession\(connId, tabId\) \}, 120\)/)
  assert.doesNotMatch(editor, /warmSession\(connId, tabId\) \}, 400\)/)
})
