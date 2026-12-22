import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BaseAdapter } from '../src/main/db/base'
import type { ConnectionConfig, DbObject, TableMeta, QueryResult, DataPageResult } from '../src/shared/types'

/**
 * 六类作业 closed state 同根回归（U-06~U-10/U-13）：
 * 1) 作业批次之间 inFlight 归零时，drainAndClose 不得关连接（租约）；
 * 2) DDL 包装走 track，busyCount 真实反映在途；
 * 3) MySQL 会话连接保活/验活/死亡重建/重放会话状态（静态钉住，防回退）；
 * 4) 还原覆盖先改名备份、逐表成功才删备份、失败回滚（静态钉住）；
 * 5) 作业终态兜底与取消强制终态，不留 0% 僵尸（静态钉住）。
 */

class FakeAdapter extends BaseAdapter {
  closed = false
  order: string[] = []
  async connect(): Promise<void> { /* noop */ }
  async close(): Promise<void> { this.closed = true; this.order.push('close') }
  async listDatabases(): Promise<string[]> { return ['db'] }
  async listObjectsFresh(database: string): Promise<DbObject[]> {
    return [{ kind: 'table', name: 't', container: database }]
  }
  async tableMetaFresh(_database: string, table: string): Promise<TableMeta> {
    return { name: table, kind: 'table', columns: [], primaryKeys: ['id'] }
  }
  async queryFresh(): Promise<QueryResult> {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false }
  }
  async pageFresh(): Promise<DataPageResult> {
    return { columns: [], rows: [], rowCount: 0, durationMs: 0, truncated: false, total: 0 }
  }
  async insertFresh() { return { ok: true, message: '' } }
  async updateFresh() { return { ok: true, message: '' } }
  async removeFresh() { return { ok: true, message: '' } }
  async cancel(): Promise<void> { /* noop */ }
  override async dropObjectFresh(): Promise<void> {
    this.order.push(`drop:busy=${this.busyCount}`)
    await new Promise(r => setTimeout(r, 20))
  }
}

const cfg = { id: 'x', name: 'x', type: 'mysql', host: 'h', port: 3306, user: 'u' } as unknown as ConnectionConfig
const src = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')

test('作业租约：批次间 inFlight 归零时 drainAndClose 不关连接，租约释放后才关', async () => {
  const a = new FakeAdapter(cfg)
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const job = a.withLease(async () => {
    await a.insertMany('db', 't', [{ id: 1 }])
    a.order.push('batch1-done')
    await gate // 批次之间：inFlight=0，只有租约
    a.order.push('batch2')
    await a.insertMany('db', 't', [{ id: 2 }])
    a.order.push('job-done')
  })
  await new Promise(r => setTimeout(r, 30))
  const drain = a.drainAndClose(50)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(a.closed, false, '租约持有期间不得关闭连接')
  release()
  await job
  await drain
  assert.equal(a.closed, true)
  assert.deepEqual(a.order, ['batch1-done', 'batch2', 'job-done', 'close'])
})

test('DDL 包装走 track：dropObject 在途 busyCount>0', async () => {
  const a = new FakeAdapter(cfg)
  await a.dropObject('db', 'table', 't')
  assert.deepEqual(a.order, ['drop:busy=1'])
})

test('MySQL 会话连接：保活、验活重建、重放 USE/外键开关、事务死亡不续跑', () => {
  const mysql = src('src/main/db/mysql.ts')
  assert.match(mysql, /enableKeepAlive: true,\s*\n\s*keepAliveInitialDelay/)
  assert.match(mysql, /adoptSession/)
  assert.match(mysql, /sessionAlive\(this\.conn\)/)
  assert.match(mysql, /SET FOREIGN_KEY_CHECKS=0'\)/)
  assert.match(mysql, /未提交的事务已被回滚/)
  assert.match(mysql, /isClosedState\(e\)/)
})

test('作业租约与终态：dispatch 持租约、终态兜底、取消强制终态、终态只发一次', () => {
  const jobs = src('src/main/services/jobs.ts')
  assert.match(jobs, /withLease\(inner\)/)
  assert.match(jobs, /终态兜底/)
  assert.match(jobs, /强制终态/)
  assert.match(jobs, /if \(prev\?\.done\) return/)
})

test('还原防丢：预检不过不删、原表改名备份、逐表成功删备份、失败回滚改回', () => {
  const jobs = src('src/main/services/jobs.ts')
  assert.match(jobs, /还原预检失败，未删除任何对象/)
  assert.match(jobs, /restoreBackupName/)
  assert.match(jobs, /renameObject\(db, 'table', t, bak\)/)
  assert.match(jobs, /completeBackup\(t\)/)
  assert.match(jobs, /rollbackRestoreBackups/)
  assert.doesNotMatch(jobs, /已删除对象：\$\{t\}/)
})
