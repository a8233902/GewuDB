import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('低1 对象树高亮跟随激活页签（查询不高亮另一张表）', () => {
  const sidebar = src('src/renderer/src/components/Sidebar.tsx')
  // 只订阅派生字符串：编辑 SQL 不触发整树跟随
  assert.match(sidebar, /const activeTabSyncKey = useStore\(s => \{/)
  assert.match(sidebar, /\}, \[activeTabSyncKey\]\)/)
  // 表页签高亮对应对象（kind 按树缓存解析，视图/集合/键不误判为 table）
  assert.match(sidebar, /select\(`obj::\$\{connId\}::\$\{db\}::\$\{objKind \|\| 'table'\}::\$\{table\}`, table\)/)
  // 对象列表页签高亮分类；备份页签高亮备份文件/分类
  assert.match(sidebar, /select\(`cat::\$\{connId\}::\$\{db\}::\$\{category \|\| 'table'\}`/)
  assert.match(sidebar, /select\(`bak::\$\{connId\}::\$\{db\}::\$\{file\}`, bkBase\(file\)\)/)
  // 查询页签：已保存高亮查询节点，未保存高亮其库/连接，不残留另一张表的高亮
  assert.match(sidebar, /select\(`qry::\$\{connId\}::\$\{db\}::\$\{queryId\}`, title \|\| queryId\)/)
  assert.match(sidebar, /if \(db\) \{ select\(`db::\$\{connId\}::\$\{db\}`, db\); return \}/)
  assert.match(sidebar, /select\(`conn::\$\{connId\}`, connName\)/)
})

test('低2 表属性面板初始 clamp 不挤压网格、页签不裁剪，拖拽仍无最大宽度', () => {
  const panel = src('src/renderer/src/components/TablePropertiesPanel.tsx')
  // 打开时按容器比例 clamp：至多半个容器且网格至少留 420，保底 300
  assert.match(panel, /const limit = Math\.max\(300, Math\.min\(Math\.floor\(containerW \* 0\.5\), containerW - 420\)\)/)
  // clamp 只改本次显示：挂载 effect 内不写回记忆宽度
  const mount = panel.slice(panel.indexOf('useLayoutEffect'), panel.indexOf('const startResize'))
  assert.ok(!mount.includes("localStorage.setItem('gewudb:tablePropsWidth'"))
  // 窗口变窄兜底：面板不宽于容器-200，内层不把页签推出隐藏区
  assert.match(panel, /new ResizeObserver/)
  assert.match(panel, /const limit = Math\.max\(300, containerW - 200\)/)
  // 拖拽/键盘仍无人为最大宽度（仅网格 200 兜底），可主动拉宽于初始 clamp
  assert.match(panel, /const maxW = Math\.max\(300, containerW - 200\)/)
  // 点页签滚入可见区
  assert.match(panel, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/)
  const css = src('src/renderer/src/styles.css')
  // 页签不收缩 + 页签栏横向滚动，末尾「触发器」不被裁剪
  assert.match(css, /\.tprops-tabs \{[^}]*overflow-x: auto/)
  assert.match(css, /\.tprops-tab \{\n  \/\* 不收缩[\s\S]*?flex: 1 0 auto; min-width: max-content;/)
  // 长表名标题可省略，不把编辑/关闭按钮挤出面板
  assert.match(css, /\.tprops-title \{ flex: 0 1 auto; min-width: 0;/)
})

test('低4 设计器索引页不重叠不裁剪', () => {
  const designer = src('src/renderer/src/components/TableDesigner.tsx')
  const seg = designer.slice(designer.indexOf("t('新建索引')"), designer.indexOf("{tab === 'fks' && table"))
  assert.match(seg, /className="row designer-index-row"/)
  assert.match(seg, /designer-index-check/)
  assert.match(seg, /designer-index-action/)
  // 旧的 flex:0（基准宽 0）已移除
  assert.ok(!seg.includes('flex: 0'))
  const css = src('src/renderer/src/styles.css')
  assert.match(css, /\.designer-index-row \{ flex-wrap: wrap; \}/)
  assert.match(css, /\.designer-index-row > \.field \{ flex: 1 1 170px; min-width: 0; \}/)
  assert.match(css, /\.designer-index-row > \.designer-index-check,\n\.designer-index-row > \.designer-index-action \{ flex: 0 0 auto; \}/)
  assert.match(css, /\.designer-index-check \.checkbox \{ white-space: nowrap; \}/)
})

test('低7 Redis/Mongo 库节点与列表列按类型呈现，无占位列', () => {
  const sidebar = src('src/renderer/src/components/Sidebar.tsx')
  // 双击库按连接类型选默认分类，不再一律通用表列表
  assert.match(sidebar, /const defCat = connType === 'redis' \? 'key' : connType === 'mongodb' \? 'collection' : 'table'/)
  assert.ok(!sidebar.includes("openCategory(connId, db, 'table', t('表'))"))
  const panel = src('src/renderer/src/components/ObjectListPanel.tsx')
  // 键/集合隐藏表大小/注释/修改日期列，显示类型（键另有 TTL，有数据才显示）
  assert.match(panel, /const showTableCols = !isKey && !isCollection && !isMongoView/)
  assert.match(panel, /const showTtl = isKey && \(objs \|\| \[\]\)\.some\(o => o\.meta\?\.ttl !== undefined/)
  assert.match(panel, /\{showTableCols && <span className="ol-size">\{t\('表大小'\)\}<\/span>\}/)
  assert.match(panel, /\{showType && <span className="ol-type">\{t\('类型'\)\}<\/span>\}/)
  assert.match(panel, /\{showTtl && <span className="ol-ttl">TTL<\/span>\}/)
  assert.match(panel, /\{showTableCols && <span className="ol-mtime">\{t\('修改日期'\)\}<\/span>\}/)
  // 键行不再以「—」占位表大小
  assert.ok(!panel.includes("isRoutine || isKey ? '—'"))
  // TTL 格式化：无过期 ∞、已不存在留空
  assert.match(panel, /if \(n < 0\) return '∞'/)
  const redis = src('src/main/db/redis.ts')
  // 键列表 pipeline 同取 TYPE + TTL，取不到不带 ttl（UI 整列隐藏）
  assert.match(redis, /c\.sendCommand\(\['TTL', k\]\)/)
  assert.match(redis, /meta: \{ type: types\[j\], ttl: ttls\[j\] \}/)
  const css = src('src/renderer/src/styles.css')
  assert.match(css, /\.ol-type \{/)
  assert.match(css, /\.ol-ttl \{/)
})

test('低10 连接配色离线仍可见', () => {
  const sidebar = src('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /\$\{c\.color \? 'has-color' : ''\}/)
  const css = src('src/renderer/src/styles.css')
  // 离线名称保留色相（深/浅主题各一份），选中态仍走 sel 前景色
  assert.match(css, /\.conn-row\.disconnected\.has-color:not\(\.sel\) \.label \{\n  color: oklch\(from var\(--conn-color, var\(--fg\)\) max\(l, 0\.78\) min\(c, 0\.11\) h\);/)
  assert.match(css, /:root\[data-theme='light'\] \.conn-row\.disconnected\.has-color:not\(\.sel\) \.label \{\n  color: oklch\(from var\(--conn-color, var\(--fg\)\) min\(l, 0\.42\) min\(c, 0\.11\) h\);/)
  // 离线色条保留颜色、仅降透明度
  assert.match(css, /\.conn-row\.disconnected\.has-color:not\(\.sel\)::before \{[\s\S]*?opacity: \.65;/)
})
