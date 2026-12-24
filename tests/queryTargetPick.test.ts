import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('查询工具栏选择器：固定宽度，不随选中内容变化', () => {
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.q-target \{[^}]*position: relative;[^}]*cursor: pointer;/)
  assert.match(css, /\.q-target \{[^}]*flex: 0 0 230px; width: 230px;/)
  assert.match(css, /\.q-pick-val \{[^}]*flex: 1 1 auto;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/)
})

test('查询工具栏选择器：自绘 listbox 弹层（宽度=盒子宽度，滚动条走深色样式）', () => {
  const editor = read('src/renderer/src/components/QueryEditor.tsx')
  assert.equal((editor.match(/<QueryPick/g) || []).length, 2)
  assert.ok(!editor.includes('className="q-pick"'))
  const pick = read('src/renderer/src/components/QueryPick.tsx')
  assert.match(pick, /role="listbox"/)
  assert.match(pick, /createPortal\(/)
  assert.match(pick, /width: r\.width/)
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.q-pick-menu \{[^}]*position: fixed;[^}]*overflow-y: auto;/)
  assert.match(css, /\.q-pick-menu::-webkit-scrollbar \{ width: 10px; \}/)
  assert.match(css, /\.q-pick-menu::-webkit-scrollbar-thumb \{[^}]*background: color-mix\(in srgb, var\(--fg\) 42%, transparent\);/)
})

test('查询工具栏选择器：打开时滚动到当前选中项，选中项配色与网格选中行一致', () => {
  const pick = read('src/renderer/src/components/QueryPick.tsx')
  assert.match(pick, /querySelector<HTMLElement>\('\.q-pick-opt\.sel'\)/)
  assert.match(pick, /m\.scrollTop = Math\.max\(0, Math\.min\(want, m\.scrollHeight - m\.clientHeight\)\)/)
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.q-pick-opt\.sel \{[^}]*background: var\(--grid-sel-bg\);[^}]*color: var\(--grid-sel-fg\);[^}]*box-shadow: inset 3px 0 0 var\(--grid-sel-border\);/)
  assert.match(css, /\.q-pick-opt\.sel \.qpi-check \{ color: var\(--grid-sel-fg\); \}/)
})

test('查询工具栏选择器：展开时箭头转朝下，弹层画卷式展开动画', () => {
  const pick = read('src/renderer/src/components/QueryPick.tsx')
  assert.match(pick, /className="q-pick-arrow"/)
  assert.match(pick, /className=\{`q-pick-menu \$\{pos\.above \? 'up' : ''\}`\}/)
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.q-target\.open \.q-pick-arrow \{ transform: rotate\(90deg\); \}/)
  assert.match(css, /\.q-pick-menu \{[^}]*animation: qPickInDown 340ms var\(--ease\);/)
  assert.match(css, /@keyframes qPickInDown \{ from \{ clip-path: inset\(0 0 100% 0\); opacity: \.2; \} 25% \{ opacity: 1; \} to \{ clip-path: inset\(0 0 0 0\); opacity: 1; \} \}/)
  assert.match(css, /@keyframes qPickInUp \{ from \{ clip-path: inset\(100% 0 0 0\); opacity: \.2; \} 25% \{ opacity: 1; \} to \{ clip-path: inset\(0 0 0 0\); opacity: 1; \} \}/)
  assert.ok(!/qPickInDown \{[^}]*scaleY/.test(css), '不应再用 scaleY 压扁，改为裁剪区展开')
})

test('查询工具栏选择器：焦点框只画在整块盒子上', () => {
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.q-target:focus-visible, \.q-target:focus-within \{[^}]*border-color: var\(--accent-ink\);[^}]*box-shadow: 0 0 0 2px color-mix/)
})
