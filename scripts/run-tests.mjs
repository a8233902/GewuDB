/**
 * W-10：跨 Node 20/22 的测试入口。
 * `node --test "*.test.js"` 的 glob 展开在 Node 21+ 才有；目录参数在 Node 22 又不再自动展开。
 * 这里由脚本显式收集编译后的用例文件并交给 `node --test`，不依赖 shell/Node 版本的 glob 行为。
 */
import { readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testsDir = join(root, '.tmp-test', 'tests')
if (!existsSync(testsDir)) {
  console.error(`[test] 未找到编译产物目录：${testsDir}（先运行 tsc -p tsconfig.test.json）`)
  process.exit(1)
}
const files = readdirSync(testsDir)
  .filter(f => /\.test\.js$/.test(f))
  .sort()
  .map(f => join(testsDir, f))
if (!files.length) {
  console.error(`[test] ${testsDir} 下没有 *.test.js`)
  process.exit(1)
}
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', cwd: root })
process.exit(r.status ?? 1)
