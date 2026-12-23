import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DICT } from '../src/shared/i18n'

/**
 * 第三部分批次4（UX-23 字号 / 24 术语 / 25 省略号与确认句式 /
 * 26 快捷键与混排 / 27 长名 title / 39 双击手势）回归锁。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const comp = (n: string) => read(`src/renderer/src/components/${n}`)
const rendererAll = () => {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(join(process.cwd(), d), { withFileTypes: true })) {
      const p = `${d}/${e.name}`
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name)) out.push(read(p))
    }
  }
  walk('src/renderer/src')
  return out.join('\n')
}

test('UX-23 字号收敛四档：12/12.5/13.5/16+，11 及以下清零（D-04）', () => {
  const css = read('src/renderer/src/styles.css')
  const sizes = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map(m => Number(m[1]))
  assert.ok(sizes.length > 300)
  for (const v of sizes) {
    assert.ok(v === 12 || v === 12.5 || v === 13.5 || v >= 16, `字号 ${v}px 不在四档内`)
  }
  assert.ok(!sizes.some(v => v < 12), '11px 及以下必须清零（最小档 12px，D-04）')
  // 正文基准 12.5；网格/状态栏随档微调但行高变量不变，不破坏布局
  assert.match(css, /body \{[^}]*font-size: 12\.5px/)
  assert.match(css, /\.dtable \{[^}]*font-size: 13\.5px/)
  assert.match(css, /\.statusbar \{[^}]*font-size: 12\.5px/)
  assert.match(css, /--grid-row-h: 26px/)
  assert.match(css, /\.tree-row \{[^}]*font-size: 13\.5px/)
  // 内联 fontSize 同样收敛（22 为标题档）
  for (const m of rendererAll().matchAll(/fontSize: ([\d.]+)/g)) {
    const v = Number(m[1])
    assert.ok(v === 12 || v === 12.5 || v === 13.5 || v >= 16, `内联字号 ${v} 不在四档内`)
  }
  // 编辑器默认字号进强调档
  assert.match(read('src/renderer/src/appearance.ts'), /NAVICAT_EDITOR_FONT_SIZE = 13\.5/)
})

test('UX-24 术语统一：执行/选项/命令行/从文件还原备份/下一步', () => {
  const all = rendererAll() + read('src/shared/restore-confirm.ts')
  for (const bad of ['运行 SQL', '运行函数', '运行查询', '命令列', '还原备份从', '提取 SQL 从',
    "t('运行')", "t('设置')", '显示剖析和状态']) {
    assert.ok(!all.includes(bad), `旧术语残留：${bad}`)
  }
  const main = read('src/renderer/src/main.tsx')
  assert.match(main, /id: 'query\.run', label: t\('执行'\)/)
  assert.match(main, /aria-label=\{t\('选项'\)\}/)
  assert.match(main, /t\('命令行界面…'\)/)
  assert.equal(DICT['选项'].zh, '选项')
  assert.equal(DICT['选项…'].zh, '选项…')
  const sidebar = comp('Sidebar.tsx')
  assert.match(sidebar, /t\('从文件还原备份…'\)/)
  assert.match(sidebar, /t\('执行 SQL 文件…'\)/)
  // 向导前进键统一「下一步」；暂停/恢复的「继续」是另一语义，保留
  assert.ok(!comp('JobWizard.tsx').includes("t('继续')"))
  assert.match(comp('JobWizard.tsx'), /\{t\('下一步'\)\}/)
  assert.match(comp('BackupDialog.tsx'), /paused \? t\('继续'\) : t\('暂停'\)/)
})

test('UX-24 导出四路副标题区分（结果集/整表向导/转储/备份）', () => {
  const main = read('src/renderer/src/main.tsx')
  assert.match(main, /label: t\('导出结果'\), hint: t\('当前结果集导出到文件'\)/)
  assert.match(main, /label: t\('导出向导…'\), hint: t\('整表或多表导出到文件'\)/)
  assert.match(main, /label: t\('备份数据库…'\), hint: t\('生成可还原的备份文件'\)/)
  assert.match(main, /label: t\('还原备份…'\), hint: t\('从备份文件还原到数据库'\)/)
  const sidebar = comp('Sidebar.tsx')
  // 按用户要求：右键菜单「转储 SQL 文件」不再带副标题描述
  assert.ok(!sidebar.includes("hint: t('结构与数据导出为 SQL 脚本')"))
  // 按用户要求：侧栏右键菜单不再带「整表或多表导出到文件」副标题
  assert.ok(!sidebar.includes("hint: t('整表或多表导出到文件')"))
  assert.match(comp('DataGrid.tsx'), /id: 'export', label: t\('导出为'\), icon: 'download'/)
  assert.ok(!comp('DataGrid.tsx').includes("hint: t('当前结果集导出到文件')"))
  // 菜单组件真的渲染 hint（主菜单 + 右键菜单）
  assert.match(comp('MenuBar.tsx'), /mi-hint/)
  assert.match(comp('ContextMenu.tsx'), /ci-hint/)
  // D-04：提示字号从 11px 提到 12px（11px 全站清理）
  assert.match(read('src/renderer/src/styles.css'), /\.mi-hint, \.context-item \.ci-hint \{ font-size: 12px/)
})

test('UX-25 菜单省略号约定 + 确认文案模板', () => {
  const main = read('src/renderer/src/main.tsx')
  for (const label of ['备份数据库…', '还原备份…', '导入向导…', '导出向导…',
    '使用文档…', '键盘快捷键…', '检查更新…', '关于 GewuDB…', '清除收藏夹…']) {
    assert.ok(main.includes(`t('${label}')`), `工具/帮助菜单缺省略号：${label}`)
  }
  const all = rendererAll()
  assert.ok(!all.includes('你确定'), '确认文案不得用「你确定」句式')
  assert.ok(!/t\('确认(删除|清空)/.test(all), '确认文案统一「确定{动词}「对象」吗？{后果}」')
  for (const key of ['确定删除备份「{name}」吗？此操作不可撤销。',
    '确定删除数据库「{name}」吗？此操作不可撤销。',
    '确定清空表「{name}」的全部记录吗？此操作不可撤销。',
    '确定停止备份吗？未完成的备份文件不会保留。',
    '确定清除收藏夹吗？收藏的查询将被永久删除。']) {
    assert.ok(DICT[key], `确认词条缺失：${key}`)
    assert.ok(all.includes(key), `确认文案未被使用：${key}`)
  }
  // 清除收藏夹先确认再清除
  assert.match(main, /fav\.clear.*confirmOk/)
})

test('UX-26 快捷键格式 Ctrl+R 式、单位行、英文无中文标点', () => {
  const util = comp('UtilityPanel.tsx')
  assert.ok(!/Ctrl \+|Alt \+/.test(util), '快捷键不得带空格：Ctrl + N')
  assert.match(util, /'Ctrl\+Enter'/)
  assert.match(util, /'Alt\+F/)
  const all = rendererAll()
  assert.ok(!all.includes('(Ctrl+'), 'title 快捷键统一全角括号（Ctrl+R）')
  assert.match(comp('QueryEditor.tsx'), /执行（Ctrl\+R \/ Ctrl\+Enter）/)
  // 单位统一「行」：每页行数，不再记录数/数据页大小
  assert.ok(!all.includes('每页记录数') && !all.includes('数据页大小'))
  assert.match(read('src/renderer/src/main.tsx'), /title=\{t\('每页行数'\)\}/)
  // 英文词条无中文标点残留
  for (const [k, v] of Object.entries(DICT)) {
    assert.ok(!/[：、，。；？！「」“”]/.test(v.en), `英文标点残留：${k} -> ${v.en}`)
  }
})

test('UX-27 长名 ellipsis 强制 title 全文', () => {
  const main = read('src/renderer/src/main.tsx')
  assert.match(main, /className="t-label" title=\{tabTip\}/)
  assert.match(main, /className="sb-sql" title=\{statusInfo\.sql/)
  assert.match(main, /className="job-capsule-title" title=\{j\.title\}/)
  assert.match(comp('TablePropertiesPanel.tsx'), /className="tprops-title" title=/)
  assert.match(comp('ObjectListPanel.tsx'), /className="ol-name" title=\{o\.name\}/)
  assert.match(comp('ObjectListPanel.tsx'), /className="ol-comment" title=/)
  assert.match(comp('WelcomeScreen.tsx'), /className="wc-conn-name" title=\{c\.name\}/)
  assert.match(comp('BackupPanel.tsx'), /className="backup-name" title=\{f\.path\}/)
  assert.match(comp('RestoreDialog.tsx'), /className="nbd-fi-name" title=\{b\.path\}/)
  assert.match(comp('AboutPanel.tsx'), /className="about-repo-url" title=\{r\.url\}/)
  // 菜单项截断时 title 给全文（含副标题）
  assert.match(comp('MenuBar.tsx'), /title=\{it\.hint \?/)
  assert.match(comp('ContextMenu.tsx'), /title=\{it2\.hint \?/)
})

test('UX-39 双击手势提示 + 单击语义一致（连接/库/表行）', () => {
  const sidebar = comp('Sidebar.tsx')
  assert.doesNotMatch(sidebar, /tree-gesture-hint/)
  assert.doesNotMatch(sidebar, /此处导入\/导出的是连接配置/)
  assert.ok(!DICT['此处导入/导出的是连接配置；数据导入导出请用「工具」菜单的导入向导/导出向导。'])
  assert.match(sidebar, /单击选中 · 双击打开 · 右键更多操作/)
  assert.match(sidebar, /单击选中 · 双击连接 · 右键更多操作/)
  assert.match(sidebar, /单击选中 · 双击打开数据库 · 右键更多操作/)
  assert.match(sidebar, /单击选中 · 双击展开\/收起 · 右键更多操作/)
  assert.match(comp('WelcomeScreen.tsx'), /单击只选中，双击打开连接\/库\/表/)
  assert.match(comp('ConnectionDialog.tsx'), /单击卡片直接进入下一步表单/)
  assert.match(comp('ObjectListPanel.tsx'), /单击选中 · 双击打开 · 右键更多操作/)
  // i18n 双语同步：手势/术语新词条中英齐全且英文无中文
  for (const key of ['单击选中 · 双击打开 · 右键更多操作', '从文件还原备份…',
    '当前结果集导出到文件', '整表或多表导出到文件', '命令行界面…', '执行查询']) {
    assert.ok(DICT[key]?.zh && DICT[key]?.en, `词条缺失：${key}`)
    assert.ok(!/[一-鿿]/.test(DICT[key].en), `英文未译：${key}`)
  }
})

test('连接配置移到顶部原新建连接位置，新建连接合并进菜单', () => {
  const main = read('src/renderer/src/main.tsx')
  const menu = comp('ConnectionConfigMenu.tsx')
  const sidebar = comp('Sidebar.tsx')
  // 顶部栏原新建连接按钮位置改为连接配置下拉
  assert.match(main, /<ConnectionConfigMenu onNewConnection=\{newConnection\} \/>/)
  assert.doesNotMatch(main, /title=\{t\('新建连接（Ctrl\+Shift\+N）'\)\}/)
  // 菜单内含新建连接 + 导入/导出连接配置
  assert.match(menu, /onClick=\{\(\) => \{ setMenu\(null\); onNewConnection\(\) \}\}/)
  assert.match(menu, /导入连接（Navicat NCX）/)
  assert.match(menu, /导入连接（GewuDB 配置）/)
  assert.match(menu, /导出连接配置/)
  // 侧栏第二行不再重复连接配置入口
  assert.doesNotMatch(sidebar, /sb-transfer|transferMenu/)
  // 快捷键与欢迎页入口不受影响
  assert.match(main, /file\.newConnection.*Ctrl\+Shift\+N/)
  assert.match(main, /onNewConnection=\{newConnection\}/)
})

test('备份完成刷新对象树 + 备份文件可 Ctrl+C / Ctrl+V 跨库复制', () => {
  const main = read('src/renderer/src/main.tsx')
  const sidebar = comp('Sidebar.tsx')
  // 备份对话框完成回调要通知对象树刷新「备份」分类（此前只刷新了备份标签页）
  assert.match(main, /gewudb:backup-changed', \{ detail: \{ connId: backupNew\.conn, db: backupNew\.db \} \}/)
  // 备份文件 Ctrl+C 写入备份剪贴板、Ctrl+V 粘到目标库备份目录
  assert.match(sidebar, /selKey\.startsWith\('bak::'\)/)
  assert.match(sidebar, /setBackupClipboard\(\{ connId, db, name, connName \}\)/)
  assert.match(sidebar, /window\.api\.backup\.paste\(c\.connId, c\.db, c\.name, connId, db\)/)
  assert.match(sidebar, /pasteBkRef\.current\(bp\[1\], targetDb\)/)
})
