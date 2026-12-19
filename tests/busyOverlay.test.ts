import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BUSY_OVERLAY_DELAY_MS, formatBusyElapsedSeconds, shouldShowBusyOverlay } from '../src/shared/busyOverlay'

test('慢加载浮层：短加载不闪，过 300ms 阈值才显示，结束立即消失', () => {
  assert.equal(BUSY_OVERLAY_DELAY_MS, 300)
  assert.equal(shouldShowBusyOverlay(true, 0), false)
  assert.equal(shouldShowBusyOverlay(true, 299), false)
  assert.equal(shouldShowBusyOverlay(true, 300), true)
  assert.equal(shouldShowBusyOverlay(true, 800), true)
  assert.equal(shouldShowBusyOverlay(false, 5000), false)
  assert.equal(shouldShowBusyOverlay(true, NaN), false)
})

test('已耗时一位小数秒，与底部完成耗时格式一致', () => {
  assert.equal(formatBusyElapsedSeconds(800), '0.8')
  assert.equal(formatBusyElapsedSeconds(0), '0.0')
  assert.equal(formatBusyElapsedSeconds(12345), '12.3')
  assert.equal(formatBusyElapsedSeconds(-5), '0.0')
  assert.equal(formatBusyElapsedSeconds(NaN), '0.0')
})

test('浮层接线：查询执行/取页与表数据取数都挂中央浮层，停止真正取消，条带不重复', () => {
  const q = readFileSync('src/renderer/src/components/QueryEditor.tsx', 'utf8')
  assert.match(q, /<BusyOverlay active=\{running \|\| fetchingMore\} onCancel=\{cancelBusy\}/)
  assert.match(q, /window\.api\.query\.cancel\(set\?\.connId \|\| connId, undefined, tabId\)/)
  // 取页中条带已移除（浮层替代），失败条带保留
  assert.doesNotMatch(q, /正在取第 \{p\} 页/)
  assert.match(q, /fetchError/)
  const td = readFileSync('src/renderer/src/components/TableDataView.tsx', 'utf8')
  assert.match(td, /<BusyOverlay active=\{loading\} onCancel=\{cancelLoad\} \/>/)
  const ov = readFileSync('src/renderer/src/components/BusyOverlay.tsx', 'utf8')
  assert.match(ov, /busy-pill/)
  assert.match(ov, /停止执行/)
  const css = readFileSync('src/renderer/src/styles.css', 'utf8')
  assert.match(css, /\.busy-overlay \{[^}]*position: absolute; inset: 0/)
  assert.match(css, /\.result-body \{[^}]*position: relative/)
})
