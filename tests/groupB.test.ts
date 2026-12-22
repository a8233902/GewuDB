import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeRowsToFile, writeRowsToFileAsync } from '../src/main/services/exporters'
import { parseDelimited, readTableFile, readXml, toTsvText, toXmlText } from '../src/main/services/tabular'
import { effectiveSequenceMin, previewSampleCount } from '../src/shared/generator-meta'
import { restoreConfirmText } from '../src/shared/restore-confirm'
import {
  buildDataDictionaryHtml, buildDataDictionaryMarkdown, dataDictionaryRows
} from '../src/shared/data-dictionary'
import type { TableMeta } from '../src/shared/types'

const dir = mkdtempSync(join(tmpdir(), 'gewudb-groupb-'))
const ROWS = [
  { id: 1, name: '', note: null, txt: 'a,b"c', multi: 'line1\nline2' },
  { id: 2, name: null, note: '', txt: "it's", multi: 'x\ty' }
]

// ——— #2 空串 vs NULL 往返 ———

test('SQL 导出：空串写 \'\'、NULL 写 NULL（不再混同）', () => {
  const p = join(dir, 'a.sql')
  writeRowsToFile(p, ROWS, 'sql', 't', 'mysql')
  const sql = readFileSync(p, 'utf8')
  assert.match(sql, /VALUES \(1, '', NULL,/)
  assert.match(sql, /VALUES \(2, NULL, '', 'it''s',/)
})

test('CSV 往返：空串/NULL/引号/逗号/换行保真，数字列仍为 number', async () => {
  const p = join(dir, 'a.csv')
  await writeRowsToFileAsync(p, ROWS, 'csv', 't')
  const text = readFileSync(p, 'utf8')
  assert.ok(text.includes('1,"",,'), `空串应写成带引号的 "": ${text}`)
  assert.deepEqual(readTableFile(p), ROWS)
})

test('CSV 导入：带引号空串→空串、不带引号空字段→null、00123 保留字符串、日期不转序列号', () => {
  const rows = parseDelimited('a,b,code,d\n"",,00123,2024-01-01\n"x\ny",2,3,2024-01-02', ',', true)
  assert.deepEqual(rows, [
    { a: '', b: null, code: '00123', d: '2024-01-01' },
    { a: 'x\ny', b: 2, code: 3, d: '2024-01-02' }
  ])
})

test('TSV 往返：空串/NULL 区分，制表/换行引号保真不再压空格', () => {
  const text = toTsvText(ROWS)
  const p = join(dir, 'a.tsv')
  writeFileSync(p, text, 'utf8')
  const back = readTableFile(p)
  assert.equal(back[0].name, '')
  assert.equal(back[0].note, null)
  assert.equal(back[0].multi, 'line1\nline2')
  assert.equal(back[1].multi, 'x\ty')
})

test('XML 往返：nil 属性区分 NULL 与空串，首尾空格保留', () => {
  const rows = [{ a: '', b: null, c: ' spaced ' }]
  const xml = toXmlText(rows)
  assert.ok(xml.includes('name="b" nil="true"'))
  assert.deepEqual(readXml(xml), rows)
})

test('JSON / XLSX 往返：空串与 NULL 原生区分', () => {
  const pj = join(dir, 'a.json')
  writeRowsToFile(pj, ROWS, 'json', 't')
  assert.deepEqual(readTableFile(pj), ROWS)
  const px = join(dir, 'a.xlsx')
  writeRowsToFile(px, ROWS, 'xlsx', 't')
  const back = readTableFile(px)
  assert.equal(back[0].name, '')
  assert.equal(back[0].note, null)
  assert.equal(back[1].name, null)
  assert.equal(back[1].note, '')
})

test('Markdown 导出：NULL 显式标注、换行转 <br>、竖线转义', () => {
  const p = join(dir, 'a.md')
  writeRowsToFile(p, [{ a: null, b: '', c: 'x|y\nz' }], 'markdown', 't')
  const md = readFileSync(p, 'utf8')
  assert.ok(md.includes('| NULL |  | x\\|y<br>z |'), md)
})

// ——— #8 数据生成序列最小值 / 预览一致性 ———

test('effectiveSequenceMin：用户最小值 101 生效，不被现有最大值 6 覆盖', () => {
  assert.equal(effectiveSequenceMin(101, 1, 6), 101)
  // 默认起点 1 且已有数据到 6：抬到 7 防撞主键
  assert.equal(effectiveSequenceMin(1, 1, 6), 7)
  assert.equal(effectiveSequenceMin(5, 2, 6), 8)
  // 空表 / 无最大值：沿用用户设定
  assert.equal(effectiveSequenceMin(101, 1, null), 101)
  assert.equal(effectiveSequenceMin(undefined, undefined, 0), 1)
})

test('previewSampleCount：样例不超过实际生成行数', () => {
  assert.equal(previewSampleCount(10), 10)
  assert.equal(previewSampleCount(100), 12)
  assert.equal(previewSampleCount(1), 1)
})

// ——— #9 还原确认文案动态生成 ———

test('restoreConfirmText：只还原 1 表时点名该表，不称全部替换', () => {
  const c = restoreConfirmText({ database: 'db1', picked: ['orders'], overwrite: true })
  assert.equal(c.params.names, 'orders')
  assert.ok(!c.key.includes('全部'))
  assert.ok(c.key.includes('{names}') && c.key.includes('未选中的对象不受影响'))
})

test('restoreConfirmText：多对象报数量与前三名，未开启覆盖用另一文案', () => {
  const c = restoreConfirmText({ database: 'db1', picked: ['a', 'b', 'c', 'd'], overwrite: false })
  assert.equal(c.params.n, 4)
  assert.equal(c.params.names, 'a、b、c')
  assert.ok(c.key.includes('未开启覆盖'))
})

// ——— #7 数据字典 ———

const META: TableMeta[] = [{
  name: 'orders', kind: 'table', comment: '订单表', rowCount: 42,
  primaryKeys: ['id'],
  columns: [
    { name: 'id', type: 'bigint', nullable: false, defaultValue: null, primaryKey: true, autoIncrement: true, comment: '主键', ordinal: 1 },
    { name: 'user_id', type: 'bigint', nullable: false, defaultValue: null, primaryKey: false, autoIncrement: false, comment: '', ordinal: 2 },
    { name: 'remark', type: 'varchar(200)', nullable: true, defaultValue: "''", primaryKey: false, autoIncrement: false, comment: '备注|含竖线', ordinal: 3 }
  ],
  indexes: [{ name: 'idx_user', columns: ['user_id'], unique: false, primary: false }],
  foreignKeys: [{ name: 'fk_user', columns: ['user_id'], refTable: 'users', refColumns: ['id'], onDelete: 'CASCADE' }]
}]

test('数据字典 Markdown：表/列/类型/注释/主键/索引/外键齐全且转义', () => {
  const md = buildDataDictionaryMarkdown({ database: 'shop', connectionName: '本地', tables: META, generatedAt: '2026-12-19' })
  for (const s of ['# 数据字典：shop', '## orders（表）', '订单表', '| id | bigint | 否 |', '备注\\|含竖线', 'idx_user', 'fk_user', 'user_id → users(id) ON DELETE CASCADE']) {
    assert.ok(md.includes(s), `缺少: ${s}`)
  }
})

test('数据字典 HTML：完整文档且内容转义', () => {
  const html = buildDataDictionaryHtml({
    database: 'shop',
    tables: [{ ...META[0], comment: '<script>x</script>' }]
  })
  assert.ok(html.startsWith('<!DOCTYPE html>'))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(!html.includes('<script>x</script>'))
  assert.ok(html.includes('fk_user'))
})

test('数据字典 Excel 行：一行一列，索引/外键汇总', () => {
  const rows = dataDictionaryRows({ database: 'shop', tables: META })
  assert.equal(rows.length, 3)
  assert.equal(rows[0]['表名'], 'orders')
  assert.equal(rows[0]['主键'], '✓')
  assert.ok(String(rows[0]['外键']).includes('fk_user'))
  // 索引只写参与列行：idx_user 在 user_id 行，id 行不重复挂
  assert.ok(String(rows[1]['索引']).includes('idx_user'))
  assert.ok(!String(rows[0]['索引']).includes('idx_user'))
})

test('数据字典空库：不崩且说明无对象', () => {
  assert.ok(buildDataDictionaryMarkdown({ database: 'empty', tables: [] }).includes('没有表/视图/集合'))
  assert.deepEqual(dataDictionaryRows({ database: 'empty', tables: [] }), [])
})
