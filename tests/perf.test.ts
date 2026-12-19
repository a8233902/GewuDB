import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TREE_CAT_CAP, TREE_SEARCH_CAP, TREE_CAT_STEP, treeShownCount,
  columnWindow, keepAliveLimit, lruTouch,
  rankOptions, completionValidFor, completionStillValid, COMPLETION_POOL_LIMIT
} from '../src/shared/perf'

test('treeShownCount: 分类上限 / 搜索更小上限 / 显示更多逐段放开', () => {
  assert.equal(treeShownCount(20000, false, 0), TREE_CAT_CAP)
  assert.equal(treeShownCount(20000, true, 0), TREE_SEARCH_CAP)
  assert.equal(treeShownCount(20000, false, TREE_CAT_STEP), TREE_CAT_CAP + TREE_CAT_STEP)
  assert.equal(treeShownCount(50, false, 0), 50, '总数小于上限时全显')
  assert.equal(treeShownCount(0, false, 0), 0)
  assert.equal(treeShownCount(300, false, 99999), 300, '放开量超过总数时夹到总数')
})

test('treeShownCount: 重命名/选中行在上限外时窗口撑到包含它', () => {
  assert.equal(treeShownCount(20000, false, 0, 5000), 5001)
  assert.equal(treeShownCount(20000, true, 0, 150), 151)
  assert.equal(treeShownCount(20000, false, 0, 10), TREE_CAT_CAP, '已在窗口内不额外撑')
  assert.equal(treeShownCount(20000, false, 0, 99999), TREE_CAT_CAP, '越界下标不撑')
})

test('columnWindow: 宽表只渲染视口附近列，占位宽度守恒', () => {
  // 行号列 44 + 200 列 × 120px
  const offsets = [44]
  for (let i = 0; i < 200; i++) offsets.push(offsets[i] + 120)
  const total = offsets[200]
  const w = columnWindow(offsets, 0, 1200, 600)
  assert.equal(w.start, 0)
  assert.ok(w.end - w.start <= 20, `首屏列数应远小于 200，实际 ${w.end - w.start}`)
  assert.equal(w.leftPad, 0)
  assert.equal(w.leftPad + (offsets[w.end] - offsets[w.start]) + w.rightPad, total - 44, '占位+渲染列宽=总宽')
  // 滚到中间
  const mid = columnWindow(offsets, 12000, 1200, 600)
  assert.ok(offsets[mid.start] <= 12000 && offsets[mid.end] >= 13200, '窗口覆盖视口')
  assert.equal(mid.leftPad + (offsets[mid.end] - offsets[mid.start]) + mid.rightPad, total - 44)
  // 滚到最右：end 夹到列数，右占位为 0
  const tail = columnWindow(offsets, total, 1200, 600)
  assert.equal(tail.end, 200)
  assert.equal(tail.rightPad, 0)
  // 空列 / 单列不崩
  assert.deepEqual(columnWindow([0], 0, 800), { start: 0, end: 0, leftPad: 0, rightPad: 0 })
  const one = columnWindow([0, 300], 0, 800)
  assert.deepEqual(one, { start: 0, end: 1, leftPad: 0, rightPad: 0 })
})

test('keepAliveLimit: 默认 9、可配置、0 不限制、非法回退', () => {
  assert.equal(keepAliveLimit(null), 9)
  assert.equal(keepAliveLimit(''), 9)
  assert.equal(keepAliveLimit('abc'), 9)
  assert.equal(keepAliveLimit('0'), 0, '旧语义：0=不限制')
  assert.equal(keepAliveLimit('8'), 8)
  assert.equal(keepAliveLimit('10'), 10)
  assert.equal(keepAliveLimit('20'), 20, '用户此前显式配的 20 保留')
  assert.equal(keepAliveLimit('999'), 30, '夹到上限防误配爆内存')
})

test('lruTouch: 剪掉已关闭标签、当前标签置尾、按上限截断', () => {
  assert.deepEqual(lruTouch(['a', 'b', 'c'], ['a', 'c', 'd'], 'd', 9), ['a', 'c', 'd'], 'b 已关闭被剪掉不占名额')
  assert.deepEqual(lruTouch(['a', 'b', 'c'], ['a', 'b', 'c'], 'a', 9), ['b', 'c', 'a'], '切回 a 置尾')
  assert.deepEqual(lruTouch(['a', 'b', 'c'], ['a', 'b', 'c', 'd'], 'd', 3), ['b', 'c', 'd'], '超限淘汰最久未用')
  assert.deepEqual(lruTouch(['a', 'b'], ['a', 'b', 'c'], 'c', 0), ['a', 'b', 'c'], '0=不限制')
  assert.deepEqual(lruTouch(['a'], ['a'], null, 9), ['a'])
  assert.deepEqual(lruTouch([], [], null, 9), [])
})

test('rankOptions: 前缀 > 包含 > 注释，组内 boost 降序，截断生效', () => {
  const opts = [
    { label: 'user_order', detail: 'db.user_order', boost: 0 },
    { label: 'order_id', detail: 't [int]', boost: 3 },
    { label: 'orders', detail: 'db.orders', boost: 0 },
    { label: 'zzz', detail: 'order 备注', boost: 9 },
    { label: 'order_name', detail: 't [varchar]', boost: 3 },
    { label: 'nope', detail: 'x', boost: 0 }
  ]
  const r = rankOptions(opts, 'order', 60)
  assert.deepEqual(r.map(o => o.label), ['order_id', 'order_name', 'orders', 'user_order', 'zzz'])
  assert.deepEqual(rankOptions(opts, 'order', 2).map(o => o.label), ['order_id', 'order_name'])
  assert.deepEqual(rankOptions(opts, '', 2).map(o => o.label), ['zzz', 'order_id'], '空输入按 boost')
  assert.deepEqual(rankOptions(opts, '不存在的词', 60), [])
  // 大小写不敏感 + 同一对象重复排名结果一致（小写缓存不串）
  assert.deepEqual(rankOptions(opts, 'ORDER', 60).map(o => o.label), r.map(o => o.label))
})

test('completionValidFor: 标识符字符可本地过滤，注释搜索不给 validFor', () => {
  assert.equal(completionValidFor(''), true)
  assert.equal(completionValidFor('ord'), true)
  assert.equal(completionValidFor('healthy-sh'), true)
  assert.equal(completionValidFor('订单'), false, '中文是按注释搜，CM 本地过滤只看 label 会误杀')
  assert.equal(completionValidFor('a b'), false)
  assert.ok(COMPLETION_POOL_LIMIT >= 500, 'validFor 池子要够大，否则靠后候选敲不出来')
})

test('completionStillValid: 本地过滤撑 2 字符后重查，退格重查', () => {
  assert.equal(completionStillValid('t', 'tb'), true)
  assert.equal(completionStillValid('t', 'tbl'), true)
  assert.equal(completionStillValid('t', 'tbl_'), false, '第 3 个新字符触发重查刷新池子')
  assert.equal(completionStillValid('tbl', 'tb'), false, '退格重查放宽池子')
  assert.equal(completionStillValid('', 'ab'), true)
  assert.equal(completionStillValid('', 'abc'), false)
  assert.equal(completionStillValid('t', 't订'), false)
})
