import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pgTriggerTimingEvent } from '../src/main/db/base'

const root = process.cwd()
const read = (p: string) => readFileSync(join(root, p), 'utf8')
function walk(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap(n => {
    const p = join(dir, n)
    return statSync(join(root, p)).isDirectory() ? walk(p) : [p]
  })
}
const renderer = walk('src/renderer/src').filter(p => /\.tsx?$/.test(p)).map(read).join('\n')

test('IPC 契约对账：preload invoke 的每个 channel 在 main 都有 handler，反之亦然', () => {
  const preload = read('src/preload/index.ts')
  const main = read('src/main/index.ts')
  const invoked = new Set([...preload.matchAll(/invoke\('([^']+)'/g)].map(m => m[1]))
  const handled = new Set([...main.matchAll(/handle\('([^']+)'/g)].map(m => m[1]))
  assert.deepEqual([...invoked].filter(c => !handled.has(c)), [], 'preload 调用了 main 没有的 channel')
  assert.deepEqual([...handled].filter(c => !invoked.has(c)), [], 'main 注册了 preload 未暴露的 channel')
})

test('原 11 个无 renderer 调用 IPC：9 个已接通 UI，app.find/endFind 三层删除', () => {
  for (const call of [
    'api.object.maintainTable', 'api.backup.duplicate', 'api.backup.physical', 'api.backup.read',
    'api.backup.tools', 'api.job.cancel', 'api.job.list', 'api.queries.get', 'api.transfer.deleteProfile'
  ]) assert.ok(renderer.includes(call), `renderer 未调用 ${call}`)
  for (const dead of ['app:find', 'app:endFind']) {
    assert.ok(!read('src/preload/index.ts').includes(dead), `preload 仍有 ${dead}`)
    assert.ok(!read('src/main/index.ts').includes(`handle('${dead}'`), `main 仍有 ${dead}`)
    assert.ok(!renderer.includes(dead), `renderer 仍有 ${dead}`)
  }
  assert.ok(!/find\(text: string/.test(read('src/shared/types.ts')), 'types 仍声明 app.find')
})

test('pgTriggerTimingEvent: tgtype 位掩码解码', () => {
  assert.deepEqual(pgTriggerTimingEvent(1 | 2 | 4), { timing: 'BEFORE', event: 'INSERT' })
  assert.deepEqual(pgTriggerTimingEvent(1 | 16 | 8), { timing: 'AFTER', event: 'UPDATE OR DELETE' })
  assert.deepEqual(pgTriggerTimingEvent(64 | 4 | 16 | 8), { timing: 'INSTEAD OF', event: 'INSERT OR UPDATE OR DELETE' })
  assert.deepEqual(pgTriggerTimingEvent(32), { timing: 'AFTER', event: 'TRUNCATE' })
  assert.deepEqual(pgTriggerTimingEvent(0), { timing: 'AFTER', event: '' })
})

test('表属性触发器查询三库齐全且失败降级（try/catch 不拖垮面板）', () => {
  assert.ok(read('src/main/db/mysql.ts').includes('information_schema.TRIGGERS'))
  assert.ok(read('src/main/db/mssql.ts').includes('sys.triggers'))
  assert.ok(read('src/main/db/mssql.ts').includes('sys.objects'), 'MSSQL 视图触发器也要列')
  assert.ok(read('src/main/db/postgres.ts').includes('pg_trigger'))
  for (const f of ['mysql', 'mssql', 'postgres']) {
    const src = read(`src/main/db/${f}.ts`)
    const seg = src.slice(src.indexOf('override async tableProperties'))
    assert.ok(seg.includes('supported.triggers = true'), `${f} 成功时应标记 supported`)
    assert.ok(/catch/.test(seg.slice(0, 4000)), `${f} 触发器查询失败应降级`)
  }
})

test('新建表后表列表自动刷新 + 行右键菜单（问题 11）', () => {
  const panel = read('src/renderer/src/components/ObjectListPanel.tsx')
  assert.ok(panel.includes('onTreeInvalidated'), 'ObjectListPanel 应监听 DDL 广播刷新')
  assert.ok(panel.includes('treeRefreshToken'), 'ObjectListPanel 应跟随 refreshTree')
  assert.ok(panel.includes('onContextMenu'), '表列表行应有右键菜单')
  assert.ok(panel.includes("tone: 'warning'"), '危险操作应走 warning 确认')
})

test('侧边栏搜索补拉备份/查询节点，命中判定含备份名（问题 15d）', () => {
  const sb = read('src/renderer/src/components/Sidebar.tsx')
  assert.ok(sb.includes('dbLeafHit'), '命中判定应含备份/查询叶子')
  assert.ok(/searching[\s\S]{0,2000}loadBackups\(cid, db\)/.test(sb), '搜索时应补拉备份列表')
})

test('SQL Server 默认库大小写规范化（问题 15b）', () => {
  const qe = read('src/renderer/src/components/QueryEditor.tsx')
  assert.ok(qe.includes("type === 'mssql'") && qe.includes('toLowerCase() === cur.toLowerCase()'))
  const sb = read('src/renderer/src/components/Sidebar.tsx')
  assert.ok(sb.includes('database.toLowerCase()'), '侧栏新建查询也应规范化默认库大小写')
})
