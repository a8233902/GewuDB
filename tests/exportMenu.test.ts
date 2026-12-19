import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const read = (p: string) => readFileSync(join(root, p), 'utf8')

// 回归：表数据页「导出」点击没反应。
// 根因：导出格式菜单（ContextMenu, position:fixed）渲染在 .tdata-bar 内部，
// 而 .tdata-bar 是 container-type:inline-size 容器（layout containment 成为 fixed
// 包含块）且 overflow-y:hidden，菜单被裁在 34px 工具条内看不见。
// 修复：ContextMenu 一律 Portal 到 document.body，fixed 以视口为准。
test('ContextMenu 必须 Portal 到 document.body，避免被容器/overflow 祖先裁掉', () => {
  const src = read('src/renderer/src/components/ContextMenu.tsx')
  assert.ok(src.includes("from 'react-dom'"), 'ContextMenu 应从 react-dom 导入 createPortal')
  assert.ok(/createPortal\(/.test(src), 'ContextMenu 应使用 createPortal')
  assert.ok(src.includes('document.body'), 'ContextMenu 应 Portal 到 document.body')
})

test('导出按钮在表数据工具条内、菜单走 ContextMenu（筛选开/关均可达）', () => {
  const view = read('src/renderer/src/components/TableDataView.tsx')
  assert.ok(view.includes('<ExportFormatButton className="tb-btn"'), '表数据页应有导出按钮')
  const menu = read('src/renderer/src/components/ExportFormatMenu.tsx')
  assert.ok(menu.includes('<ContextMenu'), '导出格式选择应走 ContextMenu（已 Portal）')
  assert.ok(menu.includes('anchorRef={btnRef}'), '菜单应以按钮为锚点，点按钮可开/关')
  // 工具条容器前提仍在（窄宽隐藏次要信息靠它），故 Portal 不可移除
  const css = read('src/renderer/src/styles.css')
  assert.ok(css.includes('.tdata-bar { container-type: inline-size') || /\.tdata-bar[^{]*\{[^}]*container-type/.test(css) || css.includes('.rec-nav, .tdata-bar, .tdata-filterbar, .grid-status { container-type: inline-size; }'),
    'tdata-bar 容器前提变化时需重新评估菜单定位')
})

// 回归：导出按钮下拉箭头看不到。旧版是 8px 文字三角「▾」+ fg-3 弱灰，
// 深色主题下几乎融进背景。下拉箭头一律用 SVG chevronDown 图标（≥14px、
// 加粗线宽），颜色跟随按钮文字；筛选/排序/导出同类按钮一致。
test('下拉箭头用 SVG 图标且清晰可见，不用 8px 弱灰文字三角', () => {
  for (const p of [
    'src/renderer/src/components/ExportFormatMenu.tsx',
    'src/renderer/src/components/TableDataView.tsx',
    'src/renderer/src/components/BackupDialog.tsx',
    'src/renderer/src/components/TableDesigner.tsx'
  ]) {
    const src = read(p)
    assert.ok(src.includes('name="chevronDown"'), `${p} 下拉箭头应为 chevronDown 图标`)
    assert.ok(!src.includes('className="tb-dd">▾'), `${p} 不应再用文字三角作下拉箭头`)
  }
  const menu = read('src/renderer/src/components/ExportFormatMenu.tsx')
  assert.ok(/chevronDown" size=\{1[4-9]\}/.test(menu), '导出箭头图标至少 14px')
  assert.ok(menu.includes('aria-expanded'), '导出按钮应有展开状态')
  const css = read('src/renderer/src/styles.css')
  assert.ok(!/\.tb-dd \{[^}]*font-size: 8px/.test(css), '.tb-dd 不应是 8px 文字')
  assert.ok(!/\.tb-dd \{[^}]*color: var\(--fg-3\)/.test(css), '.tb-dd 不应是 fg-3 弱灰')
})
