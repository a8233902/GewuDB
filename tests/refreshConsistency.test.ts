import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LatestOnly, treeDbsToRefresh, syncSelectionError } from '../src/renderer/src/refreshConsistency'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

test('LatestOnly: 同 key 旧趟后到不覆盖新趟，断开作废在途拉取', () => {
  const seq = new LatestOnly()
  const oldFetch = seq.begin('c1::db1')   // DDL 前发起
  const newFetch = seq.begin('c1::db1')   // DDL 后刷新
  assert.equal(seq.isLatest('c1::db1', oldFetch), false, '旧趟结果作废')
  assert.equal(seq.isLatest('c1::db1', newFetch), true)
  const other = seq.begin('c1::db2')
  assert.equal(seq.isLatest('c1::db2', other), true, '不同库互不影响')
  seq.invalidatePrefix('c1::')
  assert.equal(seq.isLatest('c1::db1', newFetch), false, '断开后在途拉取不许写回')
  assert.equal(seq.isLatest('c1::db2', other), false)
})

test('treeDbsToRefresh: 已缓存库必重读（分类收起/搜索过滤也跟上 DDL）', () => {
  const out = treeDbsToRefresh({
    cachedKeys: ['c1::', 'c1::db1', 'c2::db9'],
    openedDbs: ['c1::db2', 'c1::db3'],
    expanded: new Set(['cat::c1::db2::table']),
    connectedIds: ['c1'],
    searching: false
  })
  assert.deepEqual(out, [
    { connId: 'c1', db: 'db1' },  // 已缓存：此前漏刷，树/搜索显旧表
    { connId: 'c1', db: 'db2' }   // 已打开且展开分类
  ], '根层与未连接的连接跳过；未展开未缓存的 db3 不预拉')
})

test('treeDbsToRefresh: 搜索中全部已打开库重读，去重', () => {
  const out = treeDbsToRefresh({
    cachedKeys: ['c1::db1'],
    openedDbs: ['c1::db1', 'c1::db2'],
    expanded: new Set(),
    connectedIds: ['c1'],
    searching: true
  })
  assert.deepEqual(out, [{ connId: 'c1', db: 'db1' }, { connId: 'c1', db: 'db2' }])
})

test('syncSelectionError: 未选全 / 同库拦截 / 正常放行', () => {
  assert.equal(syncSelectionError({ sourceConn: 'a', sourceDb: 'd', targetConn: '', targetDb: '' }), 'missing')
  assert.equal(syncSelectionError({ sourceConn: 'a', sourceDb: 'd', targetConn: 'a', targetDb: 'd' }), 'same')
  assert.equal(syncSelectionError({ sourceConn: 'a', sourceDb: 'd', targetConn: 'a', targetDb: 'e' }), null)
  assert.equal(syncSelectionError({ sourceConn: 'a', sourceDb: 'd', targetConn: 'b', targetDb: 'd' }), null)
})

test('接线: 侧栏刷新覆盖缓存库、表列表写回树缓存、表属性订阅失效、结构同步弹窗内提示', () => {
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.ok(sidebar.includes('treeDbsToRefresh({'), '侧栏 refresh 用统一覆盖集')
  assert.ok(sidebar.includes('treeFetchSeq.isLatest(key, seq)'), '侧栏写 tree 前查序号')
  const objList = read('src/renderer/src/components/ObjectListPanel.tsx')
  assert.ok(objList.includes("useStore.getState().setTree(treeKey, all)"), '表列表新结果同步进树缓存')
  const props = read('src/renderer/src/components/TablePropertiesPanel.tsx')
  assert.ok(props.includes('treeRefreshToken'), '表属性订阅结构失效令牌（U-12）')
  assert.ok(props.includes('loadSeqRef'), '表属性重取有序号保护')
  const sync = read('src/renderer/src/components/StructureSyncDialog.tsx')
  assert.ok(sync.includes('className="msg err" role="alert"'), '校验提示在弹窗内可见（U-11）')
  assert.ok(!sync.includes("toast(t('源与目标不能是同一个库')"), '同库拦截不再只走状态栏')
  assert.ok(!sync.includes("toast(t('请选择源和目标连接、数据库')"), '未选全不再只走状态栏')
})
