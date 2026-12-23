import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 两级标签栏（上：连接 → 下：该连接下的窗口）回归锁。
 * 直接解析 main.tsx / useStore.ts / styles.css 验算：
 * - 连接组由 tabs 派生（不新增 store 字段），只显示有打开窗口的连接，空 connId 归「未关联」；
 * - 查询切换连接只改 tab.connId，标签随之自动移动到新连接组；
 * - 连接标签按连接配置颜色展示（色条 / 名称 / 激活态填充描边底条，深浅主题明度钳制）；
 * - 关闭标签优先回同组相邻窗口；「关闭其它」只关当前连接组。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const css = read('src/renderer/src/styles.css')
const main = read('src/renderer/src/main.tsx')
const store = read('src/renderer/src/store/useStore.ts')

const bodies = (sel: string): string[] => {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...css.matchAll(new RegExp(`(^|\\n)${esc} \\{([^}]*)\\}`, 'g'))].map(m => m[2])
}
const cssHas = (sel: string, needle: string) => bodies(sel).some(b => b.includes(needle))

test('连接组由 tabs 派生（不新增 store 字段），空 connId 归「未关联」', () => {
  assert.ok(!/connGroups|activeConnKey/.test(store), '连接组是派生 UI，不应写进 store')
  const seg = main.slice(main.indexOf('const connGroups'), main.indexOf('const groupTabs'))
  assert.ok(seg.includes("const k = tb.connId || ''"), '按 tab.connId 分组（空串 = 未关联）')
  assert.ok(seg.includes("t('未关联')"), '无连接标签归入未关联组')
  assert.ok(seg.includes('c?.color'), '组上带连接配置颜色')
  assert.ok(seg.includes('count: 1') && seg.includes('count++'), '组上累计窗口数量')
  assert.ok(main.includes("const activeConnKey = activeTabObj ? (activeTabObj.connId || '') : ''"), '激活组跟随当前窗口 connId')
  assert.ok(main.includes("const groupTabs = tabs.filter(x => (x.connId || '') === activeConnKey)"), '第二行只取当前连接组')
})

test('两级标签栏：上连接（图标/颜色/数量/切组记忆），下窗口', () => {
  const ci = main.indexOf('className="conn-tabs"')
  const ti = main.indexOf('className="tabs"')
  assert.ok(ci > 0 && ti > ci, '连接标签栏应渲染在窗口标签栏之上')
  const connSeg = main.slice(ci, ti)
  assert.ok(connSeg.includes('connGroups.map'), '连接标签来自派生连接组')
  assert.ok(connSeg.includes("isActive ? 'active' : ''"), '激活态类名')
  assert.ok(connSeg.includes("g.color ? 'has-color' : ''"), '有连接色时加 has-color')
  assert.ok(connSeg.includes("'--conn-color': g.color"), '连接色通过 --conn-color 注入')
  assert.ok(connSeg.includes('<DbTypeIcon type={g.type} size={15} connected />'), '连接标签用连接类型品牌图标')
  assert.ok(connSeg.includes('ct-name') && connSeg.includes('ct-count'), '连接名称 + 数量徽标')
  assert.ok(connSeg.includes('switchConnGroup(g.key)'), '点连接标签切组')
  const tabSeg = main.slice(ti, ti + 400)
  assert.ok(tabSeg.includes('groupTabs.map'), '第二行只渲染当前连接组的窗口')
  assert.ok(main.includes('lastTabByConnRef.current[key]'), '切组时回到该组上次停留的窗口')
})

test('查询切换连接自动移动：switchConn 只改 connId，「关闭其它」只关当前连接组', () => {
  const qe = read('src/renderer/src/components/QueryEditor.tsx')
  assert.ok(qe.includes('updateTab(tabId, {\n      connId: nextId,') || /updateTab\(tabId, \{\s*connId: nextId/.test(qe),
    '切换连接应只更新 tab.connId（分组随派生自动迁移）')
  // 分组完全读 tab.connId，没有需要手工同步的副本
  assert.ok(!main.includes('connTabsRef.current?.append'), '不应手工搬动连接标签 DOM')
  const closeOthers = main.slice(main.indexOf("id: 'closeOthers'"), main.indexOf("id: 'closeAll'"))
  assert.ok(closeOthers.includes('groupTabs.length < 2'), '「关闭其它」只在组内还有其它窗口时可用')
  assert.ok(closeOthers.includes("(x.connId || '') !== (tb.connId || '')"), '「关闭其它」保留其它连接组的窗口')
})

test('关闭标签优先回同连接组相邻窗口；setTabs 只清已不存在标签的状态', () => {
  const closeSeg = store.slice(store.indexOf('closeTab: id => set(s => {'), store.indexOf('closeTabsOf: connId => set(s => {'))
  assert.ok(closeSeg.includes("const sameConn = (t: Tab) => (t.connId || '') === (cur.connId || '')"), '同组判定按 connId')
  assert.ok(closeSeg.includes('afterSame || beforeSame'), '回退优先同组右侧、其次同组左侧')
  const setTabsSeg = store.slice(store.indexOf('setTabs: (tabs, activeTab) => set(s => {'), store.indexOf('settingsLoaded: false'))
  assert.ok(setTabsSeg.includes('const alive = new Set(uniq.map(t => t.id))'), '只保留仍在的标签状态')
  assert.ok(setTabsSeg.includes('.filter(([k]) => alive.has(k))'), '「关闭其它」后其它连接组的标签状态不丢')
  assert.ok(!setTabsSeg.includes('statusByTab: {}'), 'setTabs 不应整表清空 statusByTab')
})

test('连接标签按连接色展示：左侧色条、名称钳制、激活淡填充+描边+底部色条', () => {
  assert.ok(cssHas('.conn-tabs', 'height: 34px'), '连接标签栏高 34px')
  const bar = bodies('.conn-tab.has-color::before').join(' ')
  assert.ok(bar.includes('background: var(--conn-color)'), '左侧色条用连接色')
  assert.ok(cssHas('.conn-tab.has-color:not(.active) .ct-name', 'oklch(from var(--conn-color) max(l, 0.78)'), '深色主题名称取连接色并钳制明度')
  assert.ok(css.includes(":root[data-theme='light'] .conn-tab.has-color:not(.active) .ct-name { color: oklch(from var(--conn-color) min(l, 0.42)"), '浅色主题名称钳制到可读明度')
  const act = bodies('.conn-tab.active').join(' ')
  assert.ok(act.includes('color-mix(in srgb, var(--conn-color, var(--accent)) 14%, var(--panel))'), '激活底 = 连接色 14% 混面板底')
  assert.ok(act.includes('border-color: color-mix(in srgb, var(--conn-color, var(--accent)) 48%, transparent)'), '激活描边 = 连接色 48%')
  assert.ok(act.includes('inset 0 -2px 0 var(--conn-color, var(--accent))'), '激活底部 2px 连接色条')
  assert.ok(bodies('.conn-tab.active .ct-count').join(' ').includes('color-mix(in srgb, var(--conn-color, var(--accent)) 26%'), '激活数量徽标取连接色')
})

test('新增文案词条齐全', () => {
  const i18n = read('src/shared/i18n.ts')
  assert.ok(i18n.includes("'未关联': { zh: '未关联', en: 'Unassigned' }"))
  assert.ok(i18n.includes("'{name} · {n} 个窗口'"))
})
