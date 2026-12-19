import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 所有 toast 不弹窗回归锁（爸爸要求）：
 * 成功/信息/错误/重要警告/危险结果都不弹右下角浮层，只进状态栏一行；
 * 错误停留 12s、重要提示 8s，错误原文进 detail 供状态栏 title 悬停查看。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const comp = (n: string) => read(`src/renderer/src/components/${n}`)

test('store 中央收口：所有类别只写 notice 状态栏一行，无浮层队列', () => {
  const store = read('src/renderer/src/store/useStore.ts')
  assert.match(store, /opts\?: \{ detail\?: string; important\?: boolean \}/)
  assert.match(store, /return \{ notice: entry \}/)
  assert.doesNotMatch(store, /toasts|dismissToast|ToastHost|popup/)
  // 停留：错误 12s、重要提示 8s、成功状态栏 3s、普通信息 4s
  assert.match(store, /kind === 'err' \? 12000 : opts\?\.important \? 8000 : kind === 'ok' \? 3000 : 4000/)
})

test('ToastHost 浮层已删除：组件文件、挂载点、样式均无残留', () => {
  assert.equal(existsSync(join(process.cwd(), 'src/renderer/src/components/ToastHost.tsx')), false)
  const main = read('src/renderer/src/main.tsx')
  assert.doesNotMatch(main, /ToastHost/)
  assert.doesNotMatch(read('src/renderer/src/styles.css'), /toast-stack|toast-card|toast-in/)
  // 状态栏两处 notice 都带 detail title，错误原文悬停可见
  assert.equal((main.match(/notice\.detail \?/g) || []).length >= 1, true)
  assert.match(main, /notice\?\.detail \?/)
})

test('重要警告/危险结果只延长状态栏停留，不再带 popup', () => {
  assert.match(comp('ObjectListPanel.tsx'), /toast\(t\('已清空数据'\), 'ok', \{ important: true \}\)/)
  assert.match(comp('ConnectionConfigMenu.tsx'), /含密码，请妥善保管.*\{ important: true \}/)
  assert.match(comp('QueryEditor.tsx'), /不是全量结果.*\{ important: true \}/)
  for (const f of ['Sidebar.tsx', 'BackupDialog.tsx', 'BackupPanel.tsx', 'DataGrid.tsx',
    'HistoryPanel.tsx', 'ObjectListPanel.tsx', 'OptionsDialog.tsx', 'QueryEditor.tsx',
    'ConnectionConfigMenu.tsx']) {
    assert.doesNotMatch(comp(f), /popup: true/, f)
  }
})
