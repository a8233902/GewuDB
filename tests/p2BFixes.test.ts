import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from '../src/shared/security'
import { redactSensitive } from '../src/shared/batchL'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('W-08 唯一脱敏器：sshpass / Redis URL / AUTH / SET PASSWORD 全部遮盖且不误伤普通 SQL', () => {
  const cases: Array<[string, string]> = [
    ['sshpass -p wbhunter2 ssh x', 'wbhunter2'],
    ['sshpass -p "wbhunter2" ssh x', 'wbhunter2'],
    ["sshpass -p'wbhunter2' ssh x", 'wbhunter2'],
    ['redis://:wbhunter2@127.0.0.1:6379', 'wbhunter2'],
    ['AUTH wbhunter2', 'wbhunter2'],
    ['AUTH default wbhunter2', 'wbhunter2'],
    ["SET PASSWORD = 'wbhunter2'", 'wbhunter2'],
    ["SET PASSWORD FOR 'u'@'h' = 'wbhunter2'", 'wbhunter2'],
    ["CREATE USER 'u'@'%' IDENTIFIED BY 'wbhunter2'", 'wbhunter2'],
    ['mongodb://u:wbhunter2@h/db', 'wbhunter2'],
    ['password=wbhunter2', 'wbhunter2']
  ]
  for (const [input, secret] of cases) {
    const out = redactSecrets(input)
    assert.ok(!out.includes(secret), `未遮盖：${input} → ${out}`)
    assert.ok(out.includes('******'), `缺少遮罩：${input} → ${out}`)
  }
  // 日志与历史共用同一份实现
  assert.equal(redactSensitive('redis://:wbhunter2@h'), redactSecrets('redis://:wbhunter2@h'))
  assert.equal(redactSensitive('SELECT * FROM users WHERE id=1'), 'SELECT * FROM users WHERE id=1')
  assert.ok(src('src/main/services/log.ts').includes('redactSecrets('))
  assert.ok(src('src/main/services/store.ts').includes('redactSecrets('))
  // batchL 不再保留第二套正则实现
  assert.ok(!src('src/shared/batchL.ts').includes('.replace(/-----BEGIN'))
})

test('W-09 数据根白名单：放行用户数据子目录，拒绝 config/ 与主密钥；凭证导出需主进程确认', () => {
  const s = src('src/main/services/safePath.ts')
  assert.ok(s.includes("DATA_ROOT_ALLOWED_DIRS = ['queries', 'backups', 'sql', 'temp']"))
  assert.ok(s.includes('config/'), '注释/逻辑需明确排除 config/')
  const idx = src('src/main/index.ts')
  assert.ok(idx.includes('dialog.showMessageBox(win, opts)'), 'connections:secrets 需主进程二次确认')
  assert.ok(idx.includes('if (r.response !== 0) return null'))
  const menu = src('src/renderer/src/components/ConnectionConfigMenu.tsx')
  assert.ok(menu.includes('if (!secrets)'), '渲染层需处理取消导出')
})

test('W-10 npm test 不依赖 Node 21+ 的 glob 展开', () => {
  const pkg = JSON.parse(src('package.json'))
  assert.equal(pkg.scripts.test, 'tsc -p tsconfig.test.json && node scripts/run-tests.mjs')
  assert.ok(!pkg.scripts.test.includes('*.test.js'))
  assert.ok(pkg.engines.node.includes('20'))
  const runner = src('scripts/run-tests.mjs')
  assert.ok(runner.includes("readdirSync(testsDir)"), '由脚本显式收集用例文件，兼容 Node 20/22')
  assert.ok(runner.includes("/\\.test\\.js$/"))
})

test('W-12 query.run 入口校验参数类型', () => {
  const s = src('src/main/index.ts')
  assert.ok(s.includes("typeof sql !== 'string'"), 'sql 必须是字符串')
  assert.ok(s.includes("typeof pageSize !== 'number' || !Number.isInteger(pageSize)"), 'pageSize 必须是整数')
  assert.ok(s.includes("typeof continueOnError !== 'boolean'"), 'continueOnError 必须是布尔值')
  assert.ok(s.includes("typeof database !== 'string'"), 'database 必须是字符串')
})
