import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  friendlyError, friendlyToastText, classifyConnectionError,
  connectionTestSummary, localizeBackupLog, TEST_CONNECTION_TIMEOUT_MS
} from '../src/shared/friendlyError'

/**
 * 第三部分批次3（UX-18 错误中文化 / 19 转储取消与任务回访 / 20 忙碌态 /
 * 21 空状态 / 22 copy-toast 统一 / 37 测试连接超时）回归锁。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const comp = (n: string) => read(`src/renderer/src/components/${n}`)

test('UX-18 friendlyError：驱动英文映射中文一句，原文保留在 detail', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['connect ECONNREFUSED 127.0.0.1:3306', 'refused', /连不上数据库服务/],
    ["Access denied for user 'root'@'%' (using password: YES)", 'auth', /认证失败/],
    ["1146 - Table 'db.t' doesn't exist", 'no-table', /表\/对象不存在/],
    ['ER_DUP_ENTRY: Duplicate entry \'1\' for key PRIMARY', 'duplicate', /唯一约束/],
    ['getaddrinfo ENOTFOUND db.example.com', 'dns', /主机名解析失败/],
    ['ETIMEDOUT', 'timeout', /超时/],
    ['ENOSPC: no space left on device', 'disk', /磁盘空间不足/],
    ['self-signed certificate in certificate chain', 'tls', /证书/]
  ]
  for (const [raw, kind, re] of cases) {
    const f = friendlyError(raw, 'zh')
    assert.equal(f.kind, kind, raw)
    assert.match(f.summary, re, raw)
    assert.equal(f.detail, raw, '原文必须保留供复制/详情')
    assert.ok(f.known)
    // 英文界面给英文结论
    assert.doesNotMatch(friendlyError(raw, 'en').summary, /[\u4e00-\u9fff]/, raw)
  }
  // IPC 前缀清洗
  assert.equal(friendlyError("Error invoking remote method 'x': ECONNREFUSED", 'zh').kind, 'refused')
  // 未知/中文业务提示原样保留，不硬编
  const zh = friendlyError('请填写连接名称', 'zh')
  assert.equal(zh.known, false)
  assert.equal(zh.summary, '请填写连接名称')
})

test('UX-18 toast 收敛：业务前缀保留，驱动原文换结论进 detail', () => {
  const f = friendlyToastText('备份失败：connect ECONNREFUSED 127.0.0.1:3306', 'zh')
  assert.match(f.text, /^备份失败：连不上数据库服务/)
  assert.match(f.detail || '', /ECONNREFUSED/)
  const plain = friendlyToastText('请先选择数据库', 'zh')
  assert.equal(plain.text, '请先选择数据库')
  assert.equal(plain.detail, undefined)
  // store 中央收敛：原文进 detail，状态栏 title 悬停可见，不弹浮层
  const store = read('src/renderer/src/store/useStore.ts')
  assert.match(store, /friendlyToastText\(decoded, lang\)/)
  assert.match(store, /detail\?: string/)
  assert.doesNotMatch(store, /ToastHost|toasts/)
  assert.match(read('src/renderer/src/main.tsx'), /notice\.detail \?/)
})

test('UX-18 备份/还原日志中文化，英文界面保留英文', () => {
  assert.equal(localizeBackupLog('[BAK] Backup schema demo start', 'zh'), '[备份] 开始备份数据库 demo')
  assert.equal(localizeBackupLog('[BAK] Getting tables', 'zh'), '[备份] 正在读取表')
  assert.equal(localizeBackupLog('[BAK] Start to back up table `orders`', 'zh'), '[备份] 开始备份表 `orders`')
  assert.equal(localizeBackupLog('[Msg] Restoring data...', 'zh'), '[还原] 正在还原数据…')
  assert.equal(localizeBackupLog('[BAK] Getting tables', 'en'), '[BAK] Getting tables')
  // 主进程新日志走 bi() 双语，渲染层按语言解码
  const jobs = read('src/main/services/jobs.ts')
  assert.match(jobs, /bi\(`\[备份\] 开始备份数据库/)
  assert.doesNotMatch(jobs, /this\.lg\(id, '\[BAK\] /)
  assert.doesNotMatch(jobs, /this\.lg\(id, '\[Msg\] /)
  assert.match(comp('BackupDialog.tsx'), /map\(logLine\)/)
  assert.match(comp('RestoreDialog.tsx'), /map\(logLine\)/)
})

test('UX-37 测试连接 10s 可取消，区分超时/拒绝/认证', () => {
  assert.equal(TEST_CONNECTION_TIMEOUT_MS, 10_000)
  assert.equal(classifyConnectionError('ETIMEDOUT'), 'timeout')
  assert.equal(classifyConnectionError('connect ECONNREFUSED'), 'refused')
  assert.equal(classifyConnectionError('Access denied for user'), 'auth')
  assert.equal(classifyConnectionError('getaddrinfo ENOTFOUND x'), 'dns')
  assert.match(connectionTestSummary('ETIMEDOUT', 'zh'), /连接超时（10 秒）/)
  assert.match(connectionTestSummary('ECONNREFUSED', 'zh'), /连接被拒绝/)
  assert.match(connectionTestSummary('Access denied', 'zh'), /认证失败/)
  const main = read('src/main/index.ts')
  assert.match(main, /TEST_CONNECTION_TIMEOUT_MS/)
  assert.match(main, /connections:testCancel/)
  assert.match(main, /pendingTests/)
  assert.doesNotMatch(main, /连接超时（3 秒）/)
  const dlg = comp('ConnectionDialog.tsx')
  assert.match(dlg, /testCancel\(testId\)/)
  assert.doesNotMatch(dlg, /3000/)
})

test('UX-19 转储停止真正取消 + 后台胶囊回访', () => {
  const dump = comp('DumpProgressDialog.tsx')
  assert.match(dump, /onStop/)
  assert.match(dump, /onBackground/)
  assert.match(dump, /后台运行/)
  const sidebar = comp('Sidebar.tsx')
  // 转储走 backup.start 拿 jobId，停止调 backup.cancel
  assert.match(sidebar, /window\.api\.backup\.start\(\{/)
  assert.match(sidebar, /window\.api\.backup\.cancel\(dumpJobId\)/)
  assert.match(sidebar, /upsertBackgroundJob/)
  const main = read('src/main/index.ts')
  assert.match(main, /转储 SQL 文件走这里拿 jobId/)
  const wizard = comp('JobWizard.tsx')
  assert.match(wizard, /initialJobId/)
  assert.match(wizard, /runInBackground/)
  const app = read('src/renderer/src/main.tsx')
  assert.match(app, /JobCapsules/)
  assert.match(app, /job-capsule/)
  assert.match(app, /updateBackgroundJobProgress/)
  const store = read('src/renderer/src/store/useStore.ts')
  assert.match(store, /backgroundJobs/)
  assert.match(store, /requestJobReopen/)
})

test('UX-20 AsyncButton 统一忙碌态并防重复', () => {
  const btn = comp('AsyncButton.tsx')
  assert.match(btn, /aria-busy/)
  assert.match(btn, /className="spinner"/)
  assert.match(btn, /runningRef/)
  for (const [file, label] of [
    ['ConnectionDialog.tsx', '保存中…'],
    ['TableDesigner.tsx', '保存中…'],
    ['ObjectListPanel.tsx', '删除中…'],
    ['BackupPanel.tsx', '删除中…'],
    ['SaveQueryDialog.tsx', '保存中…'],
    ['JobWizard.tsx', '启动中…']
  ] as const) {
    assert.match(comp(file), /AsyncButton/, file)
    assert.ok(comp(file).includes(label), `${file} 应有忙碌文案 ${label}`)
  }
  // 导出忙碌：按钮 spinner + 导出中 + 防重复守卫
  assert.match(comp('ExportFormatMenu.tsx'), /导出中…/)
  assert.match(comp('QueryEditor.tsx'), /exporting/)
})

test('UX-21 空状态三段式：图标+原因+动作，「无」改暂无{对象}', () => {
  const empty = comp('EmptyState.tsx')
  assert.match(empty, /en-title/)
  assert.match(empty, /en-hint/)
  assert.match(empty, /en-action/)
  for (const f of ['DocTreeView.tsx', 'HistoryPanel.tsx', 'ObjectListPanel.tsx',
    'WelcomeScreen.tsx', 'BackupPanel.tsx', 'RestoreDialog.tsx', 'MonitorDialog.tsx',
    'TableDesigner.tsx', 'TableDataView.tsx', 'TablePropertiesPanel.tsx', 'Sidebar.tsx']) {
    assert.match(comp(f), /EmptyState/, f)
  }
  assert.match(comp('TablePropertiesPanel.tsx'), /暂无\{对象\}/)
  assert.doesNotMatch(comp('TablePropertiesPanel.tsx'), />\{t\('无'\)\}</)
  assert.match(comp('HistoryPanel.tsx'), /清除筛选/)
  // 按用户要求：DataGrid 空结果不再渲染「暂无数据」占位块
  assert.doesNotMatch(comp('DataGrid.tsx'), /EmptyState/)
})

test('UX-22 copy-toast 无独立大卡，复制反馈走状态栏一行', () => {
  const all = [
    read('src/renderer/src/main.tsx'),
    read('src/renderer/src/store/useStore.ts'),
    read('src/renderer/src/styles.css'),
    comp('DataGrid.tsx')
  ].join('\n')
  assert.doesNotMatch(all, /copy-toast|copyToast|flashCopyToast/)
  assert.match(comp('DataGrid.tsx'), /copyToClipboard\(text, label \|\| t\('已添加到剪贴板'\)\)/)
  assert.match(read('src/renderer/src/utils/clipboard.ts'), /toast\(okLabel/)
})
