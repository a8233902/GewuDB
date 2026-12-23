import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** D-14 回归锁：查询工具栏「连接 / 数据库」选择器整块可点、焦点框只框整块、下拉宽度与盒子一致。 */
const editor = readFileSync(join(process.cwd(), 'src/renderer/src/components/QueryEditor.tsx'), 'utf8')
const css = readFileSync(join(process.cwd(), 'src/renderer/src/styles.css'), 'utf8')

test('D-14 连接 / 数据库选择器：原生 select 透明铺满整块盒子（整块可点 + 下拉宽度=盒子宽度）', () => {
  // 两个 q-target 都有可见值文本 .q-pick-val 与透明铺满的 .q-pick
  assert.equal((editor.match(/<span className="q-pick-val">\{conn\?\.name \|\| t\('（未选择连接）'\)\}<\/span>/g) || []).length, 1)
  assert.equal((editor.match(/<span className="q-pick-val">\{database \|\| t\('（不指定数据库）'\)\}<\/span>/g) || []).length, 1)
  assert.equal((editor.match(/<select className="q-pick"/g) || []).length, 2)
  // select 绝对定位铺满（inset:-1px 覆盖 1px 边框），opacity:0 只作交互层
  const pick = css.slice(css.indexOf('.q-pick {'), css.indexOf('.q-pick option'))
  assert.match(pick, /position: absolute; inset: -1px;/)
  assert.match(pick, /opacity: 0; cursor: pointer;/)
  assert.match(css, /\.q-target \{\s*\n\s*position: relative;/)
  // 可见值文本超长省略
  assert.match(css, /\.q-pick-val \{[\s\S]{0,200}?text-overflow: ellipsis; white-space: nowrap;/)
  // 不能再退回「select 只占文字宽度 + label mousedown 转发 showPicker」的旧方案
  assert.doesNotMatch(editor, /openPick/)
})

test('D-14 焦点框只画在整块 .q-target 上，内层 select 不再叠一圈 focus-visible 双环', () => {
  // 全局 :focus-visible 会给聚焦元素套 box-shadow 双环；select 聚焦时只剩外层 :focus-within 的描边 + 外环
  assert.match(css, /\.q-pick:focus-visible \{ box-shadow: none; \}/)
  assert.match(css, /\.q-target:focus-within \{ border-color: var\(--accent-ink\); box-shadow: 0 0 0 2px color-mix\(in srgb, var\(--ring\) 32%, transparent\); \}/)
})
