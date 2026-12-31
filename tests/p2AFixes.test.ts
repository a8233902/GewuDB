import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stableSortKeys, stableOrderBySql } from '../src/shared/batchL'
import { packResult } from '../src/shared/resultWire'
import { arrayRowsToObjects, makeResult, safeColumnType, safeDefault } from '../src/main/db/base'
import { neutralizeSpreadsheetFormula } from '../src/shared/security'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('F-13 无主键表分页用 fallback 全列做 tiebreaker', () => {
  assert.equal(stableOrderBySql([], [], s => `\`${s}\``), '')
  assert.equal(
    stableOrderBySql([], [], s => `\`${s}\``, ['a', 'b']),
    ' ORDER BY `a` ASC, `b` ASC'
  )
  // 显式排序 + fallback：已排序的列不重复补
  assert.equal(
    stableOrderBySql([{ field: 'name', order: 'desc' }], [], s => `"${s}"`, ['name', 'id']),
    ' ORDER BY "name" DESC, "id" ASC'
  )
  // 有主键时主键优先，fallback 不参与
  const keys = stableSortKeys([], ['pk'], ['a', 'b'])
  assert.deepEqual(keys, [{ field: 'pk', order: 'asc' }])
})

test('F-14 重复列名：arrayRowsToObjects + makeResult + packResult 不再生成幽灵列', () => {
  const rows = arrayRowsToObjects(['dup', 'dup'], [[1, 2]])
  assert.deepEqual(Object.keys(rows[0]), ['dup', 'dup_2'])
  const res = makeResult(rows, Date.now(), { columns: ['dup', 'dup'], sanitized: true })
  assert.deepEqual(res.columns, ['dup', 'dup_2'])
  const packed: any = packResult(res)
  assert.deepEqual(packed.columns, ['dup', 'dup_2'])
  assert.deepEqual(packed.cols, [[1], [2]])
})

test('X-01 MySQL 删除检测 ON DELETE CASCADE 并在提示里报告连带子行数', () => {
  const s = src('src/main/db/mysql.ts')
  assert.ok(s.includes("DELETE_RULE = 'CASCADE'"), '需按 REFERENTIAL_CONSTRAINTS 识别级联外键')
  assert.ok(s.includes('cascadeChildCounts'), '需统计将被级联删除的子行数')
  assert.ok(s.includes('级联删除子记录'), '删除提示需说明级联子行数')
})

test('M-04 字段类型白名单：支持 MAX/下划线/多词类型，拒绝注入', () => {
  for (const t of ['NVARCHAR(MAX)', 'VARBINARY(MAX)', 'sql_variant', 'DOUBLE PRECISION', 'DECIMAL(18,4)', 'timestamp with time zone', "enum('a','b')", 'int(11) unsigned']) {
    assert.equal(safeColumnType(t), t)
  }
  for (const bad of ['INT; DROP TABLE x', 'int NULL, evil int', 'varchar(10) --', 'int/*x*/', "int DEFAULT 'x'"]) {
    assert.throws(() => safeColumnType(bad), /字段类型不合法|Invalid column type/, bad)
  }
})

test('M-05 默认值白名单：支持常见函数/带括号默认值，拒绝分号与注释', () => {
  assert.equal(safeDefault('SYSDATETIME()'), 'SYSDATETIME()')
  assert.equal(safeDefault('GETDATE()'), 'GETDATE()')
  assert.equal(safeDefault('NEWID()'), 'NEWID()')
  assert.equal(safeDefault("N'x'"), "N'x'")
  assert.equal(safeDefault('((0))'), '0')
  assert.equal(safeDefault('(getdate())'), 'getdate()')
  assert.equal(safeDefault("'a;b'"), "'a;b'")
  assert.equal(safeDefault('CURRENT_TIMESTAMP(6)'), 'CURRENT_TIMESTAMP(6)')
  assert.throws(() => safeDefault('0; DROP TABLE x'), /默认值不合法|Invalid default value/)
  assert.throws(() => safeDefault("'x' --"), /默认值不合法|Invalid default value/)
})

test('M-06/M-07/M-08 SQL Server 改表：事务、默认约束处理、modify 白名单与默认值', () => {
  const s = src('src/main/db/mssql.ts')
  assert.ok(s.includes('new sql.Transaction(pool)'), 'M-06 需在事务中执行整批 DDL')
  assert.ok(s.includes('await tx.rollback()'), 'M-06 失败需回滚')
  assert.ok(s.includes('sys.default_constraints'), 'M-07 需查询默认值约束')
  assert.ok(s.includes('DROP CONSTRAINT ${q(df)}'), 'M-07 改/删列前需先删除默认约束')
  assert.ok(s.includes('safeColumnType(c.type'), 'M-08 modify 需走 safeColumnType 白名单')
  assert.ok(s.includes('DEFAULT ${def} FOR ${q(c.name)}'), 'M-08 modify 需支持修改默认值')
})

test('R-01/R-02/R-04 Redis：元数据长度不因 MULTI 整体失败、分页不被 maxRows 截断、continueOnError 生效', () => {
  const s = src('src/main/db/redis.ts')
  assert.ok(s.includes('Promise.allSettled(['), 'R-01 长度命令需各自 settle，不因类型不符整批失败')
  assert.ok(!s.includes("multi.addCommand(['TYPE', key])"), 'R-01 不再用 MULTI 混发类型不符的长度命令')
  assert.ok(s.includes('maxRows: Math.max(this.maxRowsLimit, pageSize)'), 'R-02 分页结果不被 maxRows 截断')
  assert.ok(s.includes('if (continueOnError) continue'), 'R-04 串行命令遇错继续需尊重 continueOnError')
  assert.ok(src('src/main/index.ts').includes('continueOnError: !!continueOnError'), 'R-04 需把 continueOnError 传入适配器')
})

test('E-03 公式中和不误伤 JSON 文本与数值', () => {
  const json = '{"a":1,"b":"+1","c":"=cmd"}'
  assert.equal(neutralizeSpreadsheetFormula(json), json)
  assert.equal(neutralizeSpreadsheetFormula('[1,2,3]'), '[1,2,3]')
  assert.equal(neutralizeSpreadsheetFormula('+1'), '+1')
  assert.equal(neutralizeSpreadsheetFormula('=cmd|calc'), "'=cmd|calc")
  assert.equal(neutralizeSpreadsheetFormula(' =cmd'), "' =cmd")
})

test('E-04 导入 skipMissingColumns 真正剔除缺列', () => {
  const s = src('src/main/services/jobs.ts')
  assert.ok(s.includes('columns = columns.filter(c => meta.columns.some(mc => mc.name === targetOf(c)))'), '缺列需从待写入列中剔除')
  assert.ok(s.includes('已跳过目标表缺少的列'), '跳过缺列需在进度日志中说明')
})
