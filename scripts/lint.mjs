#!/usr/bin/env node
/**
 * L5 零依赖 lint（不给爸爸的 PC 增加 npm install 负担；ESLint 引入需另行评估）。
 *
 * 分级：
 * - error（退出码 1，CI 门禁）：debugger、合并冲突标记、.only 专注测试、
 *   renderer 里的 console.log（调试残留；console.error 保留给错误边界/存储层）、
 *   空 catch 且无注释说明（吞异常必须至少留一句为什么）。
 * - warn（只报告、不拦 CI）：any 存量（按文件汇总 Top 10）、TODO/FIXME、
 *   超 1500 行的巨型文件（L3 拆分候选）。
 * 类型层面的未用变量由 tsconfig noUnusedLocals/noUnusedParameters + typecheck 把关。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// fileURLToPath 而非 URL.pathname：后者在 Windows 下是 "/D:/..."，join 后会拼成 "D:\D:\..."
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
const SCAN = ['src', 'tests', 'scripts']
const errors = []
const warnings = []
const anyByFile = new Map()

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.(ts|tsx|mjs)$/.test(name)) check(p)
  }
}

function check(file) {
  const rel = relative(ROOT, file).replaceAll('\\', '/')
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  if (lines.length > 1500) warnings.push(`${rel}: ${lines.length} 行（巨型文件，L3 拆分候选）`)
  let anyCount = 0
  lines.forEach((line, i) => {
    const at = `${rel}:${i + 1}`
    if (/^\s*debugger\s*;?\s*$/.test(line)) errors.push(`${at} debugger 残留`)
    if (/^(<{7}|={7}|>{7})(\s|$)/.test(line)) errors.push(`${at} 合并冲突标记`)
    if (/\b(test|describe|it)\.only\s*\(/.test(line)) errors.push(`${at} .only 专注测试残留`)
    if (rel.startsWith('src/renderer/') && /console\.log\s*\(/.test(line)) {
      errors.push(`${at} renderer console.log 调试残留（反馈走状态栏/日志文件）`)
    }
    if (/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(line)) {
      errors.push(`${at} 空 catch 无说明（吞异常至少注释原因或写日志）`)
    }
    if (rel !== 'scripts/lint.mjs' && /\/\/.*\b(TODO|FIXME)\b/.test(line)) warnings.push(`${at} ${line.trim().slice(0, 100)}`)
    anyCount += (line.match(/\bany\b/g) || []).length
  })
  if (anyCount > 0 && rel.startsWith('src/')) anyByFile.set(rel, anyCount)
}

for (const d of SCAN) walk(join(ROOT, d))

const anyTotal = [...anyByFile.values()].reduce((a, b) => a + b, 0)
const anyTop = [...anyByFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)

for (const w of warnings) console.log(`warn  ${w}`)
if (anyTotal) {
  console.log(`warn  any 存量共 ${anyTotal} 处（L1 渐进收敛，行数据/驱动边界为主），Top 文件：`)
  for (const [f, n] of anyTop) console.log(`warn    ${f}: ${n}`)
}
for (const e of errors) console.log(`error ${e}`)
console.log(`lint: ${errors.length} error, ${warnings.length} warn（+ any 存量 ${anyTotal}）`)
process.exit(errors.length ? 1 : 0)
