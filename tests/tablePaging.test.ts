import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tablePagingView, provenExactTotal } from '../src/shared/tablePaging'

// U-18：实际 10000 行、估算约 10193、500/页，旧逻辑 ceil 生成第 21 空页
test('U-18 估算偏大：零头不生成空末页，满页可探、探空退回并封顶', () => {
  const first = tablePagingView({ total: 10193, totalEstimated: true, page: 1, pageSize: 500, rowCount: 500 })
  assert.equal(first.totalPages, 20)
  assert.equal(first.lastPage, 20)
  assert.equal(first.canLast, true)
  assert.equal(first.canNext, true)
  assert.equal(first.correctionPage, null)

  // 第 20 页满页（实际末页）：总页数仍 20，允许探第 21 页确认零头是否存在
  const p20 = tablePagingView({ total: 10193, totalEstimated: true, page: 20, pageSize: 500, rowCount: 500 })
  assert.equal(p20.totalPages, 20)
  assert.equal(p20.canLast, false)
  assert.equal(p20.canNext, true)

  // 探到第 21 页为空：退回 20，空页不展示
  const empty = tablePagingView({ total: 10193, totalEstimated: true, page: 21, pageSize: 500, rowCount: 0 })
  assert.equal(empty.correctionPage, 20)
  assert.equal(empty.canNext, false)

  // 记住空页边界后回到第 20 页：下一页不再放行，总页数不报 21
  const proven = tablePagingView({
    total: 10193, totalEstimated: true, page: 20, pageSize: 500, rowCount: 500, provenEmptyPage: 21
  })
  assert.equal(proven.totalPages, 20)
  assert.equal(proven.canNext, false)
  assert.equal(proven.canLast, false)
})

test('U-18 估算偏小：零头行靠满页探页到达，不被总页数藏起来', () => {
  // 实际 10250、估算约 10193：第 21 页有 250 行
  const p20 = tablePagingView({ total: 10193, totalEstimated: true, page: 20, pageSize: 500, rowCount: 500 })
  assert.equal(p20.canNext, true)
  const p21 = tablePagingView({ total: 10193, totalEstimated: true, page: 21, pageSize: 500, rowCount: 250 })
  assert.equal(p21.totalPages, 21)
  assert.equal(p21.canNext, false)
  assert.equal(p21.correctionPage, null)
  // 不满页证实真实总数
  assert.equal(provenExactTotal({ total: 10193, totalEstimated: true, page: 21, pageSize: 500, rowCount: 250 }), 10250)
})

test('U-18 估算小表/空表：不满页即真实末页与真实总数', () => {
  const small = tablePagingView({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 300 })
  assert.equal(small.totalPages, 1)
  assert.equal(small.canNext, false)
  assert.equal(provenExactTotal({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 300 }), 300)

  const empty = tablePagingView({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 0 })
  assert.equal(empty.totalPages, 1)
  assert.equal(empty.correctionPage, null)
  assert.equal(provenExactTotal({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 0 }), 0)

  // 估算小于一页但实际满页：可探下一页
  const probe = tablePagingView({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 500 })
  assert.equal(probe.totalPages, 1)
  assert.equal(probe.canNext, true)
  assert.equal(provenExactTotal({ total: 400, totalEstimated: true, page: 1, pageSize: 500, rowCount: 500 }), null)
})

test('U-18 真实总数不受影响：ceil 原逻辑，整除不虚增、空页不退回', () => {
  const v = tablePagingView({ total: 10193, totalEstimated: false, page: 20, pageSize: 500, rowCount: 500 })
  assert.equal(v.totalPages, 21)
  assert.equal(v.lastPage, 21)
  assert.equal(v.canNext, true)
  assert.equal(v.canLast, true)
  const last = tablePagingView({ total: 10193, page: 21, pageSize: 500, rowCount: 193 })
  assert.equal(last.totalPages, 21)
  assert.equal(last.canNext, false)
  const exact = tablePagingView({ total: 10000, page: 20, pageSize: 500, rowCount: 500 })
  assert.equal(exact.totalPages, 20)
  assert.equal(exact.canNext, false)
  const zero = tablePagingView({ total: 0, page: 1, pageSize: 500, rowCount: 0 })
  assert.equal(zero.totalPages, 1)
  assert.equal(zero.canNext, false)
  // 真实总数下空页（如并发删除）不触发估算退回逻辑
  assert.equal(tablePagingView({ total: 10000, page: 21, pageSize: 500, rowCount: 0 }).correctionPage, null)
  assert.equal(provenExactTotal({ total: 10000, page: 20, pageSize: 500, rowCount: 500 }), null)
})

test('U-18 接线：表视图探空退回不展示空页，网格/表单共用同一分页计算', () => {
  const root = join(__dirname, '..', '..')
  const tableView = readFileSync(join(root, 'src/renderer/src/components/TableDataView.tsx'), 'utf8')
  const grid = readFileSync(join(root, 'src/renderer/src/components/DataGrid.tsx'), 'utf8')
  assert.match(tableView, /tablePagingView\(/)
  assert.match(tableView, /correctionPage/)
  assert.match(tableView, /setProvenEmptyPage/)
  assert.match(tableView, /provenEmptyPage=\{provenEmptyPage\}/)
  assert.match(grid, /tablePagingView\(/)
  assert.match(grid, /disabled=\{!paging\?\.canNext\}/)
  assert.match(grid, /disabled=\{!paging\?\.canLast\}/)
  // 旧的估算 ceil 生成空末页写法不再存在于表浏览两处
  assert.doesNotMatch(tableView, /Math\.ceil\(total \/ pageSize\)/)
  assert.doesNotMatch(grid, /Math\.ceil\(total \/ pageSize\)/)
})
