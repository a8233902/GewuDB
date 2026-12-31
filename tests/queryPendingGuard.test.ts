import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('有暂存修改时点执行先弹确认框（提示放弃修改，沿用翻页/切结果集同一文案）', () => {
  const src = read('src/renderer/src/components/QueryEditor.tsx')
  const start = src.indexOf('const runOnce = async')
  const end = src.indexOf('runRef.current = run', start)
  assert.ok(start > 0 && end > start)
  const body = src.slice(start, end)
  const guard = body.indexOf("confirmDiscardPending(t('重新执行'))")
  const clear = body.indexOf('setPendingCount(0)')
  assert.ok(guard > 0, 'run() 未在重跑前确认丢弃暂存修改')
  assert.ok(clear > guard, '确认必须发生在清空暂存状态之前')
  assert.ok(body.slice(Math.max(0, guard - 80), guard + 80).includes('!seamless'), '仅非无缝重跑需要确认（无缝刷新保留暂存上下文）')
  // 提示内容沿用 confirmDiscardPending：「有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？」
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  assert.ok(grid.includes('有 {n} 处修改尚未应用，{action}会丢弃这些修改，继续吗？'))
})

test('确认框宿主注册表跨 HMR 模块实例共享（热更新后不会退化成静默取消）', () => {
  const src = read('src/renderer/src/components/ConfirmDialog.tsx')
  assert.match(src, /globalThis as any\)\.__gewudbConfirmReg/, '注册表必须挂在 globalThis 上')
  assert.ok(!/^let pushImpl/m.test(src), '不得再用模块级变量保存宿主（HMR 重新执行模块会丢注册）')
  // 注册 effect 不带依赖数组：组件重渲染/快速刷新后都会重新登记
  assert.match(src, /useEffect\(\(\) => \{\s*const impl = [\s\S]*?CONFIRM_REG\.push = impl[\s\S]*?\}\)\n/, '注册 effect 每次渲染都重新登记并做身份校验清理')
})

test('结果网格底栏不显示暂存文字描述（用户要求去掉「已暂存 N 处，点 ✓ 应用」）', () => {
  const src = read('src/renderer/src/components/QueryEditor.tsx')
  assert.ok(!src.includes('ge-pending'), '结果网格底栏不再渲染暂存文字描述')
  assert.ok(!src.includes('已暂存 {n} 处，点 ✓ 应用'), '底栏不再套用暂存文字')
  const css = read('src/renderer/src/styles.css')
  assert.ok(!css.includes('.grid-editbar .ge-pending'))
})
