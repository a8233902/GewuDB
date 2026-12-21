import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  UI_SCALES, normalizeUiScale, clampInfoWidth, shouldAutoCollapseInfo,
  INFO_PANE_MIN, INFO_PANE_MAX, INFO_PANE_DEFAULT,
  validateConnection, connFieldTab, typeAheadIndex
} from '../src/shared/uxLayout'
import { DICT } from '../src/shared/i18n'

/**
 * 第三部分批次5（UX-28 设计表 / 29 入口可发现 / 30 树键盘 / 31 info-pane /
 * 33 遮罩 / 34 新建连接自动连接定位 / 35 校验定位 / 38 过渡阴影缩放 /
 * 40 欢迎页行动优先）回归锁。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const comp = (n: string) => read(`src/renderer/src/components/${n}`)

test('UX-28 设计表按钮接通设计器，禁用时说明原因', () => {
  const panel = comp('ObjectListPanel.tsx')
  // 选中表时设计按钮可用并派发打开设计器（侧栏统一承载 TableDesigner）
  assert.match(panel, /gewudb:open-designer/)
  assert.match(panel, /onClick=\{\(\) => design\(\)\} disabled=\{!picked\}/)
  assert.ok(!/<button[^>]*disabled>\s*<Icon name="edit"[^>]*\/> \{t\('设计表'\)\}/.test(panel.replace(/title=\{[^}]*\}/g, '')) || panel.includes("先在左侧展开连接与数据库并选择分类"))
  // 空状态灰按钮带 title 说明为何禁用
  assert.match(panel, /disabled title=\{t\('先在左侧展开连接与数据库并选择分类'\)\}/)
  const sidebar = comp('Sidebar.tsx')
  assert.match(sidebar, /addEventListener\('gewudb:open-designer'/)
  assert.match(sidebar, /<TableDesigner/)
})

test('UX-29 侧栏不新增选中对象动作条，原有入口保留', () => {
  const sidebar = comp('Sidebar.tsx')
  assert.ok(!sidebar.includes('sel-actions'), '侧栏不应再有选中对象动作条')
  assert.ok(!read('src/renderer/src/styles.css').includes('.sel-actions'), '动作条样式应清理')
  // 对象列表工具条与右键等原有入口保留
  const panel = comp('ObjectListPanel.tsx')
  assert.match(panel, /exportPicked/)
  assert.match(panel, /showProps/)
  assert.match(panel, /gewudb:export-table/)
  assert.match(sidebar, /addEventListener\('gewudb:export-table'/)
})

test('UX-30 对象树键盘：roving tabindex/方向键/Enter/F2/type-ahead/焦点环', () => {
  const sidebar = comp('Sidebar.tsx')
  assert.match(sidebar, /role="tree"/)
  assert.match(sidebar, /onKeyDown=\{onTreeKeyDown\}/)
  assert.match(sidebar, /tabIndex: selKey === key/)
  for (const k of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Enter', 'F2', 'Home', 'End']) {
    assert.ok(sidebar.includes(`case '${k}'`), `缺键盘处理 ${k}`)
  }
  assert.match(sidebar, /typeAheadIndex\(/)
  assert.match(sidebar, /renameActionsRef/)
  // 五类行都挂 rowProps（连接/库/叶子/组/分类）
  assert.ok((sidebar.match(/\{\.\.\.rowProps\(/g) || []).length >= 5)
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.tree-row:focus-visible \{ outline: 2px solid var\(--accent-ink\)/)
  // type-ahead 纯逻辑：环绕、大小写不敏感、无命中 -1
  assert.equal(typeAheadIndex(['users', 'orders', 'UserLog'], 0, 'u'), 2)
  assert.equal(typeAheadIndex(['users', 'orders'], 1, 'u'), 0)
  assert.equal(typeAheadIndex(['users'], 0, 'z'), -1)
  assert.equal(typeAheadIndex([], 0, 'u'), -1)
})

test('UX-31 info-pane 可折叠拖宽记忆、窄窗自动收起、删 880 死代码', () => {
  const main = read('src/renderer/src/main.tsx')
  assert.match(main, /infoShown && <React\.Suspense[^>]*><InfoPane \/>/) // M18 懒加载
  assert.match(main, /shouldAutoCollapseInfo\(winW\)/)
  const util = comp('UtilityPanel.tsx')
  assert.match(util, /info-resizer/)
  assert.match(util, /setInfoOpen\(false\)/)
  assert.ok(!util.includes('常驻显示、不可关闭'))
  const store = read('src/renderer/src/store/useStore.ts')
  assert.match(store, /gewudb\.infoOpen/)
  assert.match(store, /gewudb\.infoWidth/)
  // 选中对象不强行展开（默认通栏）
  assert.match(store, /setInfo: \(_open, infoTarget\) => set\(s => \(\{ infoTarget:/)
  const css = read('src/renderer/src/styles.css')
  assert.ok(!css.includes('880px'), '880 死代码媒体查询应删除')
  assert.ok(!css.includes('常驻，不可关闭'))
  // 纯逻辑
  assert.equal(clampInfoWidth(10), INFO_PANE_MIN)
  assert.equal(clampInfoWidth(9999), INFO_PANE_MAX)
  assert.equal(clampInfoWidth(NaN), INFO_PANE_DEFAULT)
  assert.equal(shouldAutoCollapseInfo(1199), true)
  assert.equal(shouldAutoCollapseInfo(1200), false)
  assert.equal(shouldAutoCollapseInfo(0), false)
})

test('UX-33 遮罩去背景模糊、纯色半透明', () => {
  const css = read('src/renderer/src/styles.css')
  assert.ok(!css.includes('backdrop-filter'), '不应再有 backdrop-filter')
  assert.match(css, /\.overlay \{[^}]*background: rgba\(8, 9, 12, \.55\)/)
})

test('UX-34 新建连接保存后自动连接定位、选类型单击下一步明确', () => {
  const dlg = comp('ConnectionDialog.tsx')
  // 单击卡片直接进表单（不再单击只选中）
  assert.match(dlg, /onClick=\{\(\) => \{ setCfg\(c => \(\{ \.\.\.c, \.\.\.pickType\(c, x\.type\) \}\)\); setStep\('form'\) \}\}/)
  assert.match(dlg, /单击卡片直接进入下一步表单/)
  assert.match(dlg, /onSaved\(saved, isNew\)/)
  const sidebar = comp('Sidebar.tsx')
  assert.match(sidebar, /onSaved=\{\(saved, isNew\)/)
  assert.match(sidebar, /if \(isNew && !useStore\.getState\(\)\.connectedIds\.includes\(saved\.id\)\) await connect\(saved\.id\)/)
  assert.match(sidebar, /setFlashKey\(`conn::\$\{saved\.id\}`\)/)
  assert.match(sidebar, /scrollIntoView\(\{ block: 'center' \}\)/)
})

test('UX-35 校验定位字段标红、星标一致', () => {
  // 纯逻辑：必填口径
  assert.deepEqual(Object.keys(validateConnection({ name: '', type: 'mysql', host: '', port: 0, user: '' })).sort(),
    ['host', 'name', 'port', 'user'])
  assert.deepEqual(validateConnection({ name: 'a', type: 'mysql', host: 'h', port: 3306, user: 'root' }), {})
  // Mongo/Redis 用户名可选
  assert.deepEqual(validateConnection({ name: 'a', type: 'redis', host: 'h', port: 6379, user: '' }), {})
  // SQLite 必填文件
  assert.deepEqual(Object.keys(validateConnection({ name: 'a', type: 'sqlite', database: '' })), ['database'])
  // 隧道启用后必填
  const ssh = validateConnection({ name: 'a', type: 'mysql', host: 'h', port: 1, user: 'u', ssh: { enabled: true, host: '', user: '' } })
  assert.deepEqual(Object.keys(ssh).sort(), ['sshHost', 'sshUser'])
  assert.equal(connFieldTab('sshHost'), 'ssh')
  assert.equal(connFieldTab('httpUrl'), 'http')
  assert.equal(connFieldTab('host'), 'general')
  // 表单接线：标红类、定位聚焦、星标
  const dlg = comp('ConnectionDialog.tsx')
  assert.match(dlg, /validateAndLocate/)
  assert.match(dlg, /data-conn-field=/)
  assert.match(dlg, /aria-invalid/)
  for (const star of ['连接名称 *', '主机 / 地址 *', '端口 *', '用户名 *', 'SQLite 数据库文件 *', '代理地址 *']) {
    assert.ok(dlg.includes(star), `缺星标 ${star}`)
  }
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.input\.invalid \{ border-color: var\(--danger\)/)
})

test('UX-38 过渡 80ms 内、hover 去阴影、缩放 100/125/150', () => {
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /--dur: 80ms/)
  for (const m of css.matchAll(/transition:[^;}]+/g)) {
    for (const d of m[0].matchAll(/(\d+)ms/g)) assert.ok(Number(d[1]) <= 80, `过渡超 80ms: ${m[0]}`)
    for (const d of m[0].matchAll(/\.(\d+)s\b/g)) assert.ok(Number('0.' + d[1]) <= 0.08, `过渡超 80ms: ${m[0]}`)
  }
  assert.ok(!/\.tree-row:hover \{[^}]*box-shadow/.test(css), '树行 hover 不应带阴影')
  assert.ok(!/\.tb-btn:hover \{[^}]*box-shadow/.test(css))
  assert.ok(!/\.tab:hover \{[^}]*box-shadow/.test(css))
  // 缩放档位
  assert.deepEqual([...UI_SCALES], [1, 1.25, 1.5])
  assert.equal(normalizeUiScale(0.9), 1)
  assert.equal(normalizeUiScale(1.1), 1)
  assert.equal(normalizeUiScale(1.25), 1.25)
  assert.equal(normalizeUiScale(1.5), 1.5)
  assert.equal(normalizeUiScale(undefined), 1)
  const opt = comp('OptionsDialog.tsx')
  assert.ok(!opt.includes('value="0.9"') && !opt.includes('value="1.1"'))
  assert.match(opt, /value="1\.5">150%/)
  assert.match(read('src/renderer/src/appearance.ts'), /normalizeUiScale\(s\.uiScale\)/)
})

test('UX-40 欢迎页行动优先、统计卡降级一行小字', () => {
  const welcome = comp('WelcomeScreen.tsx')
  assert.ok(!welcome.includes('wc-stat-num'), '统计大卡应移除')
  assert.match(welcome, /wc-stats-line/)
  // 行动区在统计之前
  assert.ok(welcome.indexOf('快速开始') < welcome.indexOf('wc-stats-line'))
  assert.ok(welcome.indexOf('常用操作') < welcome.indexOf('wc-stats-line'))
  const css = read('src/renderer/src/styles.css')
  assert.ok(!css.includes('.wc-stat {'), '统计卡 CSS 应清理')
  assert.match(css, /\.wc-stats-line \{/)
})

test('批次5 新增文案均有 i18n 词条', () => {
  for (const k of ['属性', '对象树', '先选中一个对象', '主机 / 地址 *', '端口 *', '用户名 *',
    '请填写主机 / 地址', '收起对象信息', '（单击卡片直接进入下一步表单）']) {
    assert.ok(DICT[k]?.en, `缺词条 ${k}`)
  }
})

test('搜索框位于折叠栏内与折叠/收起按钮同行', () => {
  const sidebar = comp('Sidebar.tsx')
  const top = sidebar.indexOf('className="sb-top"')
  const search = sidebar.indexOf('className="sidebar-search"')
  const collapse = sidebar.indexOf("t('折叠全部')", top)
  const hide = sidebar.indexOf("t('收起侧边栏')", top)
  assert.ok(top >= 0 && search > top && search < collapse && collapse < hide, '搜索框应在折叠栏内、折叠按钮之前')
  assert.equal(sidebar.split('id="tree-search-input"').length - 1, 1, '搜索输入框只应出现一次')
  assert.match(sidebar, /setSearchInput\(''\)/, '清除筛选保留')
  const css = read('src/renderer/src/styles.css')
  assert.match(css, /\.sidebar-search \{ flex: 1; min-width: 0;/, '搜索框占满剩余宽度且可收缩')
  assert.ok(!css.includes('.sb-top .spacer'), '折叠栏 spacer 死样式应清理')
})
