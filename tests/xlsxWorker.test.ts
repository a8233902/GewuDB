import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeRowsToFileAsync, unpackAsarPath } from '../src/main/services/exporters'
import { readTableFile } from '../src/main/services/tabular'

const dir = mkdtempSync(join(tmpdir(), 'gewudb-xlsx-worker-'))

// P1-1：worker 内调用未定义的 unionColumns，≥5000 行必失败后静默回落
// 主进程同步写卡死。5001 行走 worker 路径，必须真正写出且内容正确。
test('P1-1 xlsx worker ≥5000 行真正可用：异构列并集/公式中和/日期单元格', async () => {
  const rows: Array<Record<string, any>> = []
  for (let i = 1; i <= 5001; i++) rows.push({ id: i, name: `n${i}`, created: '2026-12-22 08:30:00' })
  rows[0].name = '=SUM(A1:A2)'
  // 后出现字段只在最后一行：表头必须是列名并集，不能丢列/错位
  rows[5000].extra = 'tail-value'
  const p = join(dir, 'big.xlsx')
  await writeRowsToFileAsync(p, rows, 'xlsx', 'big_table', 'mysql', { created: 'datetime' })
  assert.ok(existsSync(p))
  const back = readTableFile(p)
  assert.equal(back.length, 5001)
  assert.equal(back[0].id, 1)
  assert.equal(back[0].name, "'=SUM(A1:A2)")
  assert.equal(back[5000].id, 5001)
  assert.equal(back[5000].extra, 'tail-value')
  // 日期列写成 Excel 日期单元格，读回是日期而非原文本
  assert.notEqual(String(back[0].created), '2026-12-22 08:30:00')
})

test('P1-1 xlsx worker 失败直接抛错，不静默回落主进程同步写', async () => {
  const rows = Array.from({ length: 5001 }, (_, i) => ({ id: i + 1 }))
  const bad = join(dir, 'no-such-dir', 'big.xlsx')
  await assert.rejects(() => writeRowsToFileAsync(bad, rows, 'xlsx', 't'))
  assert.equal(existsSync(bad), false)
  // 源码层确认：worker 路径不再有 catch 回落
  const root = join(__dirname, '..', '..')
  const src = readFileSync(join(root, 'src/main/services/exporters.ts'), 'utf8')
  assert.doesNotMatch(src, /catch \{ \/\* worker 不可用/)
  assert.match(src, /const unionColumns = rs =>/)
})

test('P1-1 打包路径：asar 内 xlsx 路径换成解包路径，开发路径不变', () => {
  const win = 'C:\\Program Files\\GewuDB\\resources\\app.asar\\node_modules\\xlsx\\xlsx.js'
  assert.equal(
    unpackAsarPath(win, () => true),
    'C:\\Program Files\\GewuDB\\resources\\app.asar.unpacked\\node_modules\\xlsx\\xlsx.js'
  )
  // 解包文件不存在时不乱换（保持原路径，失败会明示而不是指向不存在的文件）
  assert.equal(unpackAsarPath(win, () => false), win)
  const dev = '/home/dev/GewuDB/node_modules/xlsx/xlsx.js'
  assert.equal(unpackAsarPath(dev, () => true), dev)
  const posix = '/opt/GewuDB/resources/app.asar/node_modules/xlsx/xlsx.js'
  assert.equal(
    unpackAsarPath(posix, () => true),
    '/opt/GewuDB/resources/app.asar.unpacked/node_modules/xlsx/xlsx.js'
  )
  // package.json 必须把 worker 需要的 xlsx 文件解包出 asar
  const root = join(__dirname, '..', '..')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const unpack: string[] = pkg.build?.asarUnpack || []
  assert.ok(unpack.includes('node_modules/xlsx/xlsx.js'), JSON.stringify(unpack))
  assert.ok(unpack.includes('node_modules/xlsx/dist/cpexcel.js'), JSON.stringify(unpack))
})

test('P1-1 xlsx 小表分片路径异构列不丢（<5000 行）', async () => {
  const p = join(dir, 'small.xlsx')
  await writeRowsToFileAsync(p, [{ id: 1 }, { id: 2, extra: 'x' }], 'xlsx', 't')
  const back = readTableFile(p)
  assert.equal(back.length, 2)
  assert.equal(back[1].extra, 'x')
})
