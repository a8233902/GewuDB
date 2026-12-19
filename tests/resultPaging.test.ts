import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  RESULT_PAGE_SIZES, DEFAULT_RESULT_PAGE_SIZE,
  normalizeResultPageSize, discretePagingView, clampDiscretePage,
  pageOffsetOf, pageCountOf, lastPageOf, pageAfterPageSizeChange,
  needsAutoCount, pagingRange, pagingBarDisabled
} from '../src/shared/resultPaging'

test('每页行数按配置：选项 50/100/200/500/1000/5000 与配置一致，默认 100，配置值不被改写', () => {
  assert.deepEqual([...RESULT_PAGE_SIZES], [50, 100, 200, 500, 1000, 5000])
  assert.equal(DEFAULT_RESULT_PAGE_SIZE, 100)
  // 配置选项原样接受（含此前会被打回 1000 的 50/200）
  for (const n of [50, 100, 200, 500, 1000, 5000]) assert.equal(normalizeResultPageSize(n), n)
  // 非法/旧「全部」0 回落配置默认 100，不再由 localStorage 决定
  assert.equal(normalizeResultPageSize(0), 100)
  assert.equal(normalizeResultPageSize(123), 100)
  assert.equal(normalizeResultPageSize(NaN), 100)
  // 配置 50/200 时 offset/总页数按配置值算
  assert.equal(pageOffsetOf(3, 50), 100)
  assert.equal(pageCountOf(250, 200), 2)
  const v = discretePagingView({ page: 2, pageSize: 50, pageRowCount: 50, hasMore: true, totalRowsExact: 120, pageable: true })
  assert.equal(v.pageSize, 50)
  assert.equal(v.pageCount, 3)
  assert.equal(v.pageStart, 50)
})

test('离散 offset：offset=(page-1)*pageSize，与累计已加载无关', () => {
  assert.equal(pageOffsetOf(1, 1000), 0)
  assert.equal(pageOffsetOf(2, 1000), 1000)
  assert.equal(pageOffsetOf(3, 500), 1000)
  assert.equal(pageOffsetOf(5, 100), 400)
  assert.equal(pageOffsetOf(0, 1000), 0)
})

test('总数已知：总页数/当前页以 exact 为准，行号跨页连续', () => {
  const v = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 2500, pageable: true })
  assert.equal(v.pageCount, 3)
  assert.equal(v.pageCountKnown, true)
  assert.equal(v.totalRowsExact, 2500)
  assert.equal(v.pageStart, 0)
  assert.equal(v.canNext, true)
  assert.equal(v.canPrev, false)
  assert.equal(v.canLast, true)
  const last = discretePagingView({ page: 3, pageSize: 1000, pageRowCount: 500, hasMore: false, totalRowsExact: 2500, pageable: true })
  assert.equal(last.pageStart, 2000)
  assert.equal(last.canNext, false)
  assert.equal(last.canLast, false)
  assert.equal(last.canPrev, true)
  // 整除不虚增一页；空结果 1 页共 0 条
  assert.equal(pageCountOf(2000, 1000), 2)
  const empty = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 0, hasMore: false, pageable: true })
  assert.equal(empty.pageCount, 1)
  assert.equal(empty.totalRowsExact, 0)
  assert.equal(empty.canNext, false)
})

test('总数未知：pageCount undefined 不冒充，至少 N 条，hasMore 决定下一页', () => {
  const v = discretePagingView({ page: 2, pageSize: 1000, pageRowCount: 1000, hasMore: true, pageable: true })
  assert.equal(v.pageCount, undefined)
  assert.equal(v.pageCountKnown, false)
  assert.equal(v.totalRowsExact, undefined)
  assert.equal(v.atLeastRows, 2001)
  assert.equal(v.canNext, true)
  assert.equal(v.canLast, true)
  // 本页耗尽（无 hasMore）→ 本页末尾即真实总数
  const done = discretePagingView({ page: 2, pageSize: 1000, pageRowCount: 537, hasMore: false, pageable: true })
  assert.equal(done.totalRowsExact, 1537)
  assert.equal(done.pageCount, 2)
  assert.equal(done.canNext, false)
  // 截断且总数未知：不可翻、末页不可达
  const capped = discretePagingView({ page: 100, pageSize: 1000, pageRowCount: 1000, hasMore: false, truncated: true, pageable: true })
  assert.equal(capped.pageCount, undefined)
  assert.equal(capped.canNext, false)
  assert.equal(capped.canLast, false)
})

test('canGoNext 顺序：hasMore 优先，其次 exact，其次满页启发', () => {
  // hasMore=false 即使满页也不可翻（恰好整页耗尽）
  assert.equal(discretePagingView({ page: 2, pageSize: 1000, pageRowCount: 1000, hasMore: false, pageable: true }).canNext, false)
  // hasMore=true 即使旧 exact 偏小也可翻（exact 被探针抬升）
  const grown = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 1000, pageable: true })
  assert.equal(grown.canNext, true)
  assert.equal(grown.totalRowsExact, 1001)
  assert.equal(grown.pageCount, 2)
  // 无 hasMore：exact 决定
  assert.equal(discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, totalRowsExact: 2500, pageable: true }).canNext, true)
  assert.equal(discretePagingView({ page: 3, pageSize: 1000, pageRowCount: 500, totalRowsExact: 2500, pageable: true }).canNext, false)
  // 无 hasMore 无 exact：满页启发（本页不满且未耗尽标记缺失时靠 exact 推定已在上面覆盖；
  // 这里用 truncated 阻断推定验证启发分支不可翻）
  assert.equal(discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, truncated: true, pageable: true }).canNext, false)
})

test('不可分页语句单页：1 页、不可翻、总数为本页行数', () => {
  const v = discretePagingView({ page: 5, pageSize: 1000, pageRowCount: 3000, pageable: false })
  assert.equal(v.curPage, 1)
  assert.equal(v.pageCount, 1)
  assert.equal(v.pageStart, 0)
  assert.equal(v.canNext, false)
  assert.equal(v.canPrev, false)
  assert.equal(v.canLast, false)
  assert.equal(v.totalRowsExact, 3000)
})

test('跳页钳制 / 末页 COUNT / 改页大小回第一页', () => {
  const known = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 2500, pageable: true })
  assert.equal(clampDiscretePage(99, known), 3)
  assert.equal(clampDiscretePage(0, known), 1)
  assert.equal(clampDiscretePage(-5, known), 1)
  const unknown = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, pageable: true })
  assert.equal(clampDiscretePage(5, unknown), 5)
  assert.equal(lastPageOf(2500, 1000), 3)
  assert.equal(lastPageOf(0, 1000), 1)
  assert.equal(lastPageOf(10001, 5000), 3)
  assert.equal(pageAfterPageSizeChange(), 1)
})

test('状态栏分页规格：总页数=ceil(M/每页)，区间跨页连续，空结果 0-0', () => {
  assert.equal(pageCountOf(2500, 1000), 3)
  assert.equal(pageCountOf(2000, 1000), 2)
  assert.equal(pageCountOf(1, 5000), 1)
  assert.equal(pageCountOf(0, 1000), 1)
  const p2 = discretePagingView({ page: 2, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 2500, pageable: true })
  assert.deepEqual(pagingRange(p2, 1000), { a: 1001, b: 2000 })
  const last = discretePagingView({ page: 3, pageSize: 1000, pageRowCount: 500, hasMore: false, totalRowsExact: 2500, pageable: true })
  assert.deepEqual(pagingRange(last, 500), { a: 2001, b: 2500 })
  const empty = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 0, hasMore: false, pageable: true })
  assert.deepEqual(pagingRange(empty, 0), { a: 0, b: 0 })
  const single = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 42, pageable: false })
  assert.deepEqual(pagingRange(single, 42), { a: 1, b: 42 })
  assert.equal(single.pageCount, 1)
  assert.equal(single.totalRowsExact, 42)
})

test('状态栏翻页禁用态：首页/上一页第1页禁用，下一页/末页末页禁用，加载中全禁用，单页全禁用', () => {
  const first = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 2500, pageable: true })
  assert.deepEqual(pagingBarDisabled(first, false), { first: true, prev: true, next: false, last: false })
  const mid = discretePagingView({ page: 2, pageSize: 1000, pageRowCount: 1000, hasMore: true, totalRowsExact: 2500, pageable: true })
  assert.deepEqual(pagingBarDisabled(mid, false), { first: false, prev: false, next: false, last: false })
  const last = discretePagingView({ page: 3, pageSize: 1000, pageRowCount: 500, hasMore: false, totalRowsExact: 2500, pageable: true })
  assert.deepEqual(pagingBarDisabled(last, false), { first: false, prev: false, next: true, last: true })
  assert.deepEqual(pagingBarDisabled(mid, true), { first: true, prev: true, next: true, last: true })
  const single = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 42, pageable: false })
  assert.deepEqual(pagingBarDisabled(single, false), { first: true, prev: true, next: true, last: true })
  // 总数未知（自动 COUNT 中/失败）：下一页/末页仍可达（末页先 COUNT 再跳）
  const unknown = discretePagingView({ page: 1, pageSize: 1000, pageRowCount: 1000, hasMore: true, pageable: true })
  assert.deepEqual(pagingBarDisabled(unknown, false), { first: true, prev: true, next: false, last: false })
})

test('自动 COUNT 触发：可分页且总数未知才数；耗尽/单页/停止/部分/出错不数', () => {
  const base = { page: 1, pageSize: 1000, pageRowCount: 1000, pageable: true }
  assert.equal(needsAutoCount({ ...base, hasMore: true }), true)
  assert.equal(needsAutoCount({ ...base, hasMore: true, truncated: true }), true)
  assert.equal(needsAutoCount({ ...base, hasMore: false }), false)
  assert.equal(needsAutoCount({ ...base, hasMore: true, totalRowsExact: 2500 }), false)
  assert.equal(needsAutoCount({ ...base, hasMore: true, pageable: false }), false)
  assert.equal(needsAutoCount({ ...base, hasMore: true, stopped: true }), false)
  assert.equal(needsAutoCount({ ...base, hasMore: true, partial: true }), false)
  assert.equal(needsAutoCount({ ...base, hasMore: true, error: 'boom' }), false)
  assert.equal(needsAutoCount({ page: 1, pageSize: 1000, pageRowCount: 0, hasMore: false, pageable: true }), false)
})
