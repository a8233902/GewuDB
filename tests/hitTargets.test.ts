import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 第三部分批次2（UX-13 热区 / UX-15 图标语义 / UX-32 拖拽手柄）回归锁。
 * 直接解析 styles.css 与组件源码验算，不写死整段样式：
 * 热区下限、伪元素扩区、图标语义映射、手柄常显+键盘+aria 缺一即红。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const css = read('src/renderer/src/styles.css')
const comp = (n: string) => read(`src/renderer/src/components/${n}`)

/** 收集某个精确选择器的全部规则体（同名选择器可有多处定义） */
const bodies = (sel: string): string[] => {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...css.matchAll(new RegExp(`(^|\\n)${esc} \\{([^}]*)\\}`, 'g'))].map(m => m[2])
}
const bodyHas = (sel: string, needle: string) =>
  bodies(sel).some(b => b.includes(needle))

test('UX-13 --hit 热区变量：默认 28 / compact 26 / comfortable 32', () => {
  assert.match(css, /:root \{[^}]*--hit: 28px;/)
  assert.match(css, /:root\[data-density='compact'\]\s*\{[^}]*--hit: 26px;/)
  assert.match(css, /:root\[data-density='comfortable'\] \{[^}]*--hit: 32px;/)
})

test('UX-13 caret 热区 ≥24：伪元素扩区、布局占位不变（不挤标签）', () => {
  assert.ok(bodyHas('.tree-row .caret', 'width: 16px'), 'caret 布局占位应保持 16px')
  const after = bodies('.tree-row .caret::after').join(' ')
  assert.match(after, /width: 24px/)
  assert.match(after, /height: var\(--row-h\)/)
  assert.match(after, /min-height: 24px/)
  assert.match(bodies('.nbd-caret-icon::after').join(' '), /width: 24px; height: 24px/)
})

test('UX-13 标签关闭 20×20 且选中常显；色点 24', () => {
  const close = bodies('.tab .t-close').join(' ')
  assert.match(close, /width: 20px; height: 20px/)
  const active = bodies('.tab.active .t-close').join(' ')
  const op = Number(active.match(/opacity: ([\d.]+)/)?.[1])
  assert.ok(op >= 0.7, `选中标签关闭钮应常显，opacity=${op}`)
  assert.match(bodies('.accent-dot').join(' '), /width: 24px; height: 24px/)
})

test('UX-13 图标按钮统一 --hit（≥28 / compact ≥26）；底部编辑钮热区至少 30', () => {
  const square = [
    '.tb-btn.icon', '.sb-ibtn', '.sidebar-search .ss-btn',
    '.row-act', '.sc-reset', '.query-toolbar .q-icon', '.flt-mini',
    '.tabbar-add', '.sidebar-search .btn.icon', '.flt-group-add',
    '.hist-head .btn.ghost.icon'
  ]
  for (const sel of square) {
    assert.ok(bodyHas(sel, 'width: var(--hit)') || bodyHas(sel, 'flex: 0 0 var(--hit)'),
      `${sel} 宽应为 var(--hit)`)
    assert.ok(bodyHas(sel, 'height: var(--hit)'), `${sel} 高应为 var(--hit)`)
  }
  // 表数据 rec-nav / 查询 grid-editbar / grid-status / 视图切换：compact 也不低于 30
  for (const sel of ['.grid-editbar button', '.vt-btn']) {
    assert.ok(bodyHas(sel, 'width: max(var(--hit), 30px)'), `${sel} 宽热区应至少 30px`)
    assert.ok(bodyHas(sel, 'height: max(var(--hit), 30px)'), `${sel} 高热区应至少 30px`)
  }
  for (const sel of ['.rec-nav .btn.icon', '.grid-status .btn.icon']) {
    assert.ok(bodyHas(sel, 'min-width: max(var(--hit), 30px)'), `${sel} 宽热区应至少 30px`)
    assert.ok(bodyHas(sel, 'height: max(var(--hit), 30px)'), `${sel} 高热区应至少 30px`)
  }
  for (const sel of ['.rec-nav', '.grid-editbar', '.grid-status']) {
    assert.ok(bodies(sel).some(b => /height: max\(34px, calc\(var\(--hit\) \+ [24]px\)\)/.test(b)),
      `${sel} 栏高应容纳 30px 热区且不乱`)
  }
  // 底部编辑图标统一 17px（✕ 16px）；分页/视图切换 15px 协调略小
  const grid = comp('DataGrid.tsx'), query = comp('QueryEditor.tsx'), tdata = comp('TableDataView.tsx')
  for (const src of [grid, tdata]) {
    assert.match(src, /<Icon name="plus" size=\{17\} \/>/)
    assert.match(src, /<Icon name="minusCircle" size=\{17\} \/>/)
    assert.match(src, /<Icon name="refresh" size=\{17\} \/>/)
    assert.match(src, /<Icon name="check" size=\{17\} strokeWidth=\{3\.2\} \/>/)
    assert.match(src, /<Icon name="close" size=\{16\} strokeWidth=\{3\} \/>/)
    assert.match(src, /<svg width="15" height="15"/)
  }
  assert.match(query, /<Icon name="plus" size=\{17\} strokeWidth=\{3\.2\} \/>/)
  assert.match(query, /<Icon name="minus" size=\{17\} strokeWidth=\{3\.2\} \/>/)
  assert.match(query, /<Icon name="check" size=\{17\} strokeWidth=\{3\.2\} \/>/)
  assert.match(query, /<Icon name="close" size=\{16\} strokeWidth=\{3\} \/>/)
  assert.match(grid, /<Icon name="skipStart" size=\{15\} \/>/)
  assert.match(grid, /<Icon name="skipEnd" size=\{15\} \/>/)
  assert.ok(bodyHas('.btn.icon', 'min-width: var(--hit)'))
  assert.ok(bodyHas('.btn.icon', 'min-height: var(--hit)'))
  // .tb-btn 两处定义高度都必须走 --hit，不许一处漏改回 26
  for (const b of bodies('.tb-btn')) {
    if (b.includes('height:')) assert.ok(b.includes('height: var(--hit)'), `.tb-btn 高度未走 --hit: ${b}`)
  }
  for (const sel of ['.bk-tool', '.qtool', '.query-toolbar .q-act', '.objlist-bar .btn']) {
    assert.ok(bodyHas(sel, 'height: var(--hit)'), `${sel} 高应为 var(--hit)`)
  }
  // 窄宽容器不许再把热区压回 22
  assert.ok(!css.includes('.vt-btn { width: 22px'), '窄宽 vt-btn 热区被压回 22')
  assert.ok(!css.includes('min-width: 22px; width: 22px'), '窄宽 rec-nav 热区被压回 22')
})

test('UX-13 容器装不下的小按钮用伪元素扩到 --hit；复选框 24、开关纵向 --hit', () => {
  for (const sel of ['.sort-mini::after', '.nbd-mini::after', '.bk-filter-clear::after',
    '.rf-btn::after', '.result-bar .rb-act::after', '.update-dl-line .btn.icon::after',
    '.hist-search .hist-q-clear::after']) {
    const b = bodies(sel).join(' ')
    assert.match(b, /width: var\(--hit\); height: var\(--hit\)/, `${sel} 应扩到 --hit 方`)
  }
  assert.match(bodies("input[type='checkbox']::before").join(' '), /width: 24px; height: 24px/)
  assert.match(bodies('.switch::after').join(' '), /height: var\(--hit\)/)
  // 表头排序钮：24 热区 + 常显弱提示（不再 opacity 0 全靠悬停发现）
  const sort = bodies('.th-sortbtn').join(' ')
  assert.match(sort, /min-width: 24px; min-height: 24px/)
  assert.ok(!/opacity: 0[;}]/.test(sort), 'th-sortbtn 不应 opacity 0')
})

test('UX-15 图标语义：还原 history、转储 download、表属性 columns、连接 plug、执行中 spinner', () => {
  const backup = comp('BackupPanel.tsx')
  const sidebar = comp('Sidebar.tsx')
  for (const src of [backup, sidebar]) {
    assert.ok(!/还原备份[^']*', icon: 'sync'/.test(src), '还原备份不应再用 sync')
    assert.ok(!/还原备份[^']*', icon: 'database'/.test(src), '还原备份不应再用 database')
  }
  assert.match(backup, /icon: 'history', onClick: doRestore/)
  assert.match(sidebar, /label: t\('数据同步…'\), icon: 'sync'/, 'sync 只留给数据同步')
  assert.equal((sidebar.match(/label: t\('转储 SQL 文件'\)[^}]*icon: 'download'/g) || []).length, 2)
  assert.ok(!sidebar.includes("label: t('转储 SQL 文件'), icon: 'save'"))
  assert.match(comp('DumpProgressDialog.tsx'), /<Icon name="download" size=\{17\}/)
  assert.match(comp('TableDataView.tsx'), /<Icon name="columns" size=\{13\} \/> \{t\('表属性'\)\}/)
  const welcome = comp('WelcomeScreen.tsx')
  assert.match(welcome, /<Icon name="plug" size=\{15\}/)
  assert.ok(!welcome.includes('plusCircle'), '欢迎页连接行不应再用 plusCircle（易解为新建）')
  for (const f of ['JobWizard.tsx', 'DataGeneratorDialog.tsx', 'StructureSyncDialog.tsx']) {
    const src = comp(f)
    assert.ok(!src.includes(": 'settings'} size={16}"), `${f} 执行中不应再用齿轮`)
    assert.match(src, /className="spinner" style=\{\{ width: 16, height: 16 \}\}/, `${f} 执行中应为 spinner`)
  }
})

test('UX-15 画风统一：彩色圆柱/品牌填充图标已删，集合走线条图标', () => {
  const icon = comp('Icon.tsx')
  for (const dead of ['  dbOpen:', '  dbClosed:', '  mongodb: <', '  mssql: <', '  postgres: <']) {
    assert.ok(!icon.includes(dead), `Icon.tsx 仍有彩色填充图标 ${dead}`)
  }
  assert.match(icon, /plug: </)
  assert.match(comp('UtilityPanel.tsx'), /'leafLine'/)
  assert.match(comp('ObjectListPanel.tsx'), /collection: \{ label: '集合', icon: 'collection'/)
})

test('UX-32 手柄常显分隔线、hover/聚焦加宽', () => {
  for (const sel of ['.sb-resizer::after', '.tprops-resize::after', '.flt-resizer::after']) {
    const b = bodies(sel).join(' ')
    assert.ok(b.includes('background: var(--line-strong)'), `${sel} 分隔线应常显`)
    assert.ok(!b.includes('background: transparent'), `${sel} 分隔线不应透明`)
  }
  assert.ok(css.includes('.sb-resizer:hover::after, .sb-resizer:focus-visible::after'))
  assert.ok(css.includes('.tprops-resize:hover::after, .tprops-resize:focus-visible::after'))
  assert.ok(css.includes('.flt-resizer:hover::after, .flt-resizer:active::after, .flt-resizer:focus-visible::after'))
  assert.ok(css.includes('.q-splitter:hover::after, .q-splitter:focus-visible::after'))
  // hover 加宽到 3px（sb/tprops/flt）与 q-splitter 握把加宽
  assert.match(css, /\.sb-resizer:hover::after[^}]*width: 3px/)
  assert.match(css, /\.tprops-resize:hover::after[^}]*width: 3px/)
  assert.match(css, /\.flt-resizer:hover::after[^}]*height: 3px/)
})

test('UX-32 四处手柄可聚焦、方向键调整、separator aria 齐全', () => {
  const handles: [string, string, string][] = [
    ['src/renderer/src/main.tsx', 'sb-resizer', 'vertical'],
    ['src/renderer/src/components/TablePropertiesPanel.tsx', 'tprops-resize', 'vertical'],
    ['src/renderer/src/components/QueryEditor.tsx', 'q-splitter', 'horizontal'],
    ['src/renderer/src/components/TableDataView.tsx', 'flt-resizer', 'horizontal']
  ]
  for (const [file, cls, orient] of handles) {
    const src = read(file)
    const at = src.indexOf(`className="${cls}"`)
    assert.ok(at >= 0, `${file} 缺 ${cls}`)
    const seg = src.slice(at, at + 2200)
    assert.ok(seg.includes('role="separator"'), `${cls} 缺 role=separator`)
    assert.ok(seg.includes(`aria-orientation="${orient}"`), `${cls} aria-orientation 应为 ${orient}`)
    assert.ok(seg.includes('aria-label='), `${cls} 缺 aria-label`)
    assert.ok(seg.includes('aria-valuemin=') && seg.includes('aria-valuemax=') && seg.includes('aria-valuenow='),
      `${cls} 缺 aria-valuemin/max/now`)
    assert.ok(seg.includes('tabIndex={0}'), `${cls} 不可聚焦`)
    assert.ok(seg.includes('onKeyDown'), `${cls} 缺键盘调整`)
    assert.ok(seg.includes('Home') && seg.includes('End'), `${cls} 缺 Home/End`)
    assert.ok(/Arrow(Left|Right|Up|Down)/.test(seg), `${cls} 缺方向键`)
  }
})

test('表数据视图 应用/取消 图标样式对齐查询结果 grid-editbar（未修改置灰、已修改 amber）', () => {
  const grid = read('src/renderer/src/components/DataGrid.tsx')
  const view = read('src/renderer/src/components/TableDataView.tsx')
  // 勾号不能再写死绿色：未修改时两枚图标都应跟随禁用灰
  assert.equal((grid.match(/<Icon name="check" size=\{17\} strokeWidth=\{3\.2\} \/>/g) || []).length, 2)
  assert.equal((grid.match(/<Icon name="close" size=\{16\} strokeWidth=\{3\} \/>/g) || []).length, 2)
  assert.match(view, /<Icon name="check" size=\{17\} strokeWidth=\{3\.2\} \/>/)
  assert.match(view, /<Icon name="close" size=\{16\} strokeWidth=\{3\} \/>/)
  assert.match(view, /btn ghost icon\$\{formDirtyCols\.length \? ' armed' : ''\}/)
  assert.match(css, /\.grid-editbar button\.ok\.armed,\s*\n\.grid-editbar button\.armed,\s*\n\.btn\.ghost\.icon\.armed \{\s*\n\s*background: transparent;\s*\n\s*color: var\(--amber\);/)
  assert.match(css, /\.btn\.ghost\.icon\.armed svg,\s*\n\.grid-editbar button\.armed svg \{ stroke: currentColor; \}/)
})
