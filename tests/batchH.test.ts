import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  validateDataPageOptions, safePageWindow, neutralizeSpreadsheetFormula, redactSecrets,
  redactConnectionForExport, normalizeQueryTimeoutSec, queryTimeoutMs, assertImportShape,
  IMPORT_LIMITS, sshHostKeyDecision, mssqlTlsOptions, defaultSslForNewConnection,
  encryptExportText, decryptExportText
} from '../src/shared/security'
import { binaryValue, decodeBinaryValue, binarySqlLiteral } from '../src/main/db/base'
import { csvCell, writeRowBatchesToFile } from '../src/main/services/exporters'
import { tsvCell, readXml } from '../src/main/services/tabular'
import { redisBytesValue, sanitizeRedisReply } from '../src/shared/redisReply'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

test('H6 data:page 白名单拒绝注入/负数/超限/未知键，放行作业 5000', () => {
  const ok = validateDataPageOptions({ database: 'd', table: 't', page: 2, pageSize: 5000, filters: {} })
  assert.equal(ok.pageSize, 5000)
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 1, pageSize: '1; DROP TABLE t' }))
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 1, pageSize: -1 }))
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 1, pageSize: 5001 }))
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 0, pageSize: 100 }))
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 1, pageSize: 100, evil: 1 }))
  assert.throws(() => validateDataPageOptions({ database: 'd', table: 't', page: 1, pageSize: 100, sorts: [{ field: 'x', order: 'desc;--' }] }))
  assert.deepEqual(safePageWindow('x' as any, 999999), { page: 1, pageSize: 5000, offset: 0 })
})

test('H9 CSV/TSV 公式注入中和，数值文本不误伤', () => {
  for (const v of ['=2+5', '@SUM(A1)', '-cmd', '+cmd', '\t=1', '\r=1']) {
    assert.ok(neutralizeSpreadsheetFormula(v).startsWith("'"), v)
    assert.ok(csvCell(v).includes("'"), v)
    assert.ok(tsvCell(v).includes("'"), v)
  }
  assert.equal(neutralizeSpreadsheetFormula('-123'), '-123')
  assert.equal(neutralizeSpreadsheetFormula('+1.5e3'), '+1.5e3')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(''), '""')
})

test('H8 脱敏：历史 SQL、连接串、命令回显、连接导出', () => {
  const s = redactSecrets("CREATE USER 'u'@'%' IDENTIFIED BY 's3cret'; mongodb://u:p%40ss@h/db sqlcmd -P hunter2 password=abc")
  assert.ok(!s.includes('s3cret') && !s.includes('p%40ss') && !s.includes('hunter2') && !s.includes('abc'), s)
  const c: any = { id: '1', name: 'n', type: 'mysql', host: 'h', port: 3306, user: 'u', password: 'pw', database: '', createdAt: 1, ssh: { enabled: true, host: 's', port: 22, user: 'x', password: 'sp', passphrase: 'pp' }, http: { enabled: true, url: 'http://x', user: 'u', password: 'hp' } }
  const r = redactConnectionForExport(c)
  assert.equal(r.password, '')
  assert.equal(r.ssh?.password, '')
  assert.equal(r.ssh?.passphrase, '')
  assert.equal(r.http?.password, '')
})

test('H8 加密导出往返，错口令拒绝', async () => {
  const payload = await encryptExportText('{"connections":[]}', 'correct horse')
  assert.equal(await decryptExportText(payload, 'correct horse'), '{"connections":[]}')
  await assert.rejects(decryptExportText(payload, 'wrong'))
  assert.ok(!JSON.stringify(payload).includes('connections'))
})

test('H11 大 BLOB 全量 base64 往返，残缺二进制拒绝写 NULL', () => {
  const buf = Buffer.alloc(200000, 7)
  const v = binaryValue(buf)
  assert.equal(v.size, 200000)
  assert.ok(v.data.length > 200000)
  assert.deepEqual(decodeBinaryValue(v), buf)
  assert.throws(() => decodeBinaryValue({ __binary: true, size: 10, data: null }))
  assert.equal(binarySqlLiteral(binaryValue(Buffer.from([0xde, 0xad])), 'mysql'), "X'dead'")
  assert.equal(binarySqlLiteral(binaryValue(Buffer.from([0xde, 0xad])), 'postgres'), "'\\xdead'")
  assert.equal(binarySqlLiteral(binaryValue(Buffer.from([0xde, 0xad])), 'mssql'), '0xdead')
})

test('H11 Redis 非 UTF-8 值转二进制，文本不误转', () => {
  assert.equal(redisBytesValue(new TextEncoder().encode('hello')), 'hello')
  const bin = redisBytesValue(new Uint8Array([0xff, 0x00, 0xfe]))
  assert.equal(bin.__binary, true)
  assert.deepEqual(Buffer.from(bin.data, 'base64'), Buffer.from([0xff, 0x00, 0xfe]))
  const shaped = sanitizeRedisReply([new TextEncoder().encode('k'), new Uint8Array([0xff])])
  assert.equal(shaped[0], 'k')
  assert.equal(shaped[1].__binary, true)
})

test('H7 SSH TOFU 与 MSSQL TLS 存量兼容/新建默认', () => {
  assert.equal(sshHostKeyDecision(undefined, 'SHA256:a'), 'record')
  assert.equal(sshHostKeyDecision('SHA256:a', 'SHA256:a'), 'accept')
  assert.equal(sshHostKeyDecision('SHA256:a', 'SHA256:b'), 'reject')
  assert.deepEqual(mssqlTlsOptions({ ssl: undefined }), { encrypt: false, trustServerCertificate: true })
  assert.deepEqual(mssqlTlsOptions({ ssl: { enabled: false, rejectUnauthorized: true } }), { encrypt: false, trustServerCertificate: false })
  assert.deepEqual(defaultSslForNewConnection('mssql'), { enabled: true, rejectUnauthorized: true })
  assert.deepEqual(defaultSslForNewConnection('mysql'), { enabled: false, rejectUnauthorized: true })
})

test('H10 超时归一化：0 不限制，正数钳制', () => {
  assert.equal(normalizeQueryTimeoutSec(0), 0)
  assert.equal(normalizeQueryTimeoutSec(-5), 0)
  assert.equal(normalizeQueryTimeoutSec('x'), 0)
  assert.equal(queryTimeoutMs(60), 60000)
  assert.equal(normalizeQueryTimeoutSec(999999), 86400)
})

test('H5/H9 导入上限与 XML 实体拒绝', () => {
  assert.throws(() => assertImportShape(Array.from({ length: IMPORT_LIMITS.rows + 1 }, () => ({ a: 1 }))))
  const wide: Record<string, any> = {}
  for (let i = 0; i <= IMPORT_LIMITS.columns; i++) wide[`c${i}`] = 1
  assert.throws(() => assertImportShape([wide]))
  assert.throws(() => readXml('<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "y">]><rows><row><a>&x;</a></row></rows>'))
})

test('H5 导出按批流式：CSV 公式中和 + 二进制 base64，SQL 二进制字面量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gewudb-h-'))
  try {
    async function* batches() {
      yield [{ a: '=2+5', b: binaryValue(Buffer.from([1, 2, 3])) }]
      yield [{ a: 'ok', b: null }]
    }
    const csv = join(dir, 'x.csv')
    assert.equal(await writeRowBatchesToFile(csv, batches(), 'csv', 't', 'mysql', undefined, ['a', 'b']), 2)
    const text = readFileSync(csv, 'utf8')
    assert.ok(text.includes("'=2+5"), text)
    assert.ok(text.includes('base64:AQID'), text)
    const sql = join(dir, 'x.sql')
    await writeRowBatchesToFile(sql, batches(), 'sql', 't', 'mysql', undefined, ['a', 'b'])
    assert.ok(readFileSync(sql, 'utf8').includes("X'010203'"))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('H1 sandbox/CSP/导航/preload 白名单静态防回归', () => {
  const main = src('src/main/index.ts')
  assert.ok(main.includes('sandbox: true'))
  assert.ok(main.includes('Content-Security-Policy'))
  assert.ok(main.includes("object-src 'none'"))
  assert.ok(main.includes('will-navigate') && main.includes('setWindowOpenHandler') && main.includes('will-attach-webview'))
  assert.ok(!main.includes("url === 'about:blank'"))
  const preload = src('src/preload/index.ts')
  assert.ok(preload.includes('ALLOWED_CHANNELS') && preload.includes('ALLOWED_EVENTS'))
  assert.ok(!preload.includes("require('node:"))
})

test('H3 还原清理与 H8 物理备份口令静态防回归', () => {
  const jobs = src('src/main/services/jobs.ts')
  assert.ok(jobs.includes('runRestoreInner') && jobs.includes("'ROLLBACK'") && jobs.includes('state.fkOff'))
  assert.ok(!jobs.includes('__binary) clean[k] = null'))
  const physical = src('src/main/services/physical.ts')
  assert.ok(physical.includes('SQLCMDPASSWORD'))
  assert.ok(!physical.includes("'-P', cfg.password"))
  assert.ok(!physical.includes("'--uri', uri"))
  assert.ok(physical.includes('redactSecrets'))
})

test('H4/H5/H10 适配器限行、作业流式、超时接线静态防回归', () => {
  for (const f of ['mysql', 'postgres', 'mssql', 'mongodb', 'sqlite', 'redis']) {
    assert.ok(src(`src/main/db/${f}.ts`).includes('safePageWindow'), f)
  }
  const jobs = src('src/main/services/jobs.ts')
  assert.ok(jobs.includes('iteratePages') && jobs.includes('BackupBodyWriter') && jobs.includes('streamBackupLines'))
  const main = src('src/main/index.ts')
  assert.ok(main.includes('validateDataPageOptions') && main.includes('currentQueryTimeoutMs'))
  const pkg = JSON.parse(src('package.json'))
  assert.ok(String(pkg.dependencies.xlsx).includes('0.20.3'), pkg.dependencies.xlsx)
})
