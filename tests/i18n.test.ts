import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as ts from 'typescript'
import { DICT, t } from '../src/shared/i18n'
import { SHORTCUT_DEFS, SHORTCUT_GROUPS } from '../src/renderer/src/shortcuts'

/**
 * i18n 防回归（组A #1）：renderer 里所有 t('…') 字面量必须在 DICT 有词条，
 * 否则英文模式回退中文。此前约 40 处引用无词条（版本/翻页/关于我们等）。
 * 用 TS AST 扫描而非正则：t(cond ? '甲' : '乙')、t(x || '默认') 的分支字面量
 * 也是词条 key，而 t('…', { name: '…' }) 参数里的字面量不是，不能误报。
 */

const ROOT = path.join(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

/** 第一参数中作为 key 的字面量：直传、三元分支、||/&& 兜底、括号包裹 */
function keyLiterals(node: ts.Node, out: ts.StringLiteral[]): void {
  if (ts.isStringLiteral(node)) out.push(node)
  else if (ts.isConditionalExpression(node)) {
    keyLiterals(node.whenTrue, out)
    keyLiterals(node.whenFalse, out)
  } else if (ts.isBinaryExpression(node)
    && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
    keyLiterals(node.left, out)
    keyLiterals(node.right, out)
  } else if (ts.isParenthesizedExpression(node)) {
    keyLiterals(node.expression, out)
  }
}

const LABEL_FIELDS = new Set(['label', 'desc', 'title', 'labelKey', 'noun'])

test('i18n: 所有 t()/tPlain() 字面量在 DICT 有词条', () => {
  const missing: string[] = []
  let scanned = 0
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && (node.expression.text === 't' || node.expression.text === 'tPlain')
        && node.arguments.length > 0) {
        const lits: ts.StringLiteral[] = []
        keyLiterals(node.arguments[0], lits)
        for (const lit of lits) {
          scanned++
          if (!(lit.text in DICT)) {
            const line = sf.getLineAndCharacterOfPosition(lit.getStart()).line + 1
            missing.push(`${path.relative(ROOT, file)}:${line} t('${lit.text}')`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  assert.ok(scanned > 1500, `扫描到的 t() 字面量过少（${scanned}），扫描器可能失效`)
  assert.deepEqual(missing, [], `以下 t() 字面量无词条，英文模式会回退中文：\n${missing.join('\n')}`)
})

test('i18n: 定义表 label/desc/title 等间接 key 在 DICT 有词条', () => {
  // 快捷键定义表、菜单/选项数据表、sqlHelp 的 title/tips 等经 t(变量) 翻译，
  // 字面量扫描覆盖不到，单独扫字段名与 tips 数组。
  const missing: string[] = []
  for (const file of walk(path.join(SRC, 'renderer'))) {
    const text = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        const field = node.name.text
        const check = (lit: ts.StringLiteral) => {
          if (/[\u4e00-\u9fff]/.test(lit.text) && !(lit.text in DICT)) {
            const line = sf.getLineAndCharacterOfPosition(lit.getStart()).line + 1
            missing.push(`${path.relative(ROOT, file)}:${line} ${field}: '${lit.text}'`)
          }
        }
        if (LABEL_FIELDS.has(field) && ts.isStringLiteral(node.initializer)) check(node.initializer)
        if (field === 'tips' && ts.isArrayLiteralExpression(node.initializer)) {
          for (const el of node.initializer.elements) if (ts.isStringLiteral(el)) check(el)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  assert.deepEqual(missing, [], `以下间接 key 无词条：\n${missing.join('\n')}`)
})

test('i18n: 快捷键定义表 label/分组有词条', () => {
  for (const d of SHORTCUT_DEFS) assert.ok(d.label in DICT, `快捷键 ${d.id} label「${d.label}」无词条`)
  for (const g of SHORTCUT_GROUPS) assert.ok(g.label in DICT, `快捷键分组「${g.label}」无词条`)
})

test('i18n: DICT 无重复键（并行追加同名条目会静默覆盖）', () => {
  const file = path.join(SRC, 'shared/i18n.ts')
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const seen = new Map<string, number>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'DICT'
      && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.name)) {
          seen.set(prop.name.text, (seen.get(prop.name.text) || 0) + 1)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.ok(seen.size > 1500, `DICT 条目过少（${seen.size}），扫描可能失效`)
  const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k)
  assert.deepEqual(dups, [], `DICT 重复键：${dups.join('、')}`)
})

test('i18n: DICT 每条 zh/en 非空，补齐词条英文不回退中文', () => {
  for (const [k, v] of Object.entries(DICT)) {
    assert.ok(v.zh && v.en, `词条「${k}」zh/en 有空缺`)
  }
  for (const k of ['版本', '翻页', '关于我们', '清除', '选择字段', '关闭对话框', '连接配置', '导出连接配置']) {
    assert.ok(!/[\u4e00-\u9fff]/.test(t('en', k)), `「${k}」英文仍含中文：${t('en', k)}`)
  }
  // SSH 过期文案不得再被引用（词条本身保留兼容，但 UI 已换新文案）
  const conn = fs.readFileSync(path.join(SRC, 'renderer/src/components/ConnectionDialog.tsx'), 'utf8')
  assert.ok(!conn.includes('直连优先'), 'ConnectionDialog 仍有「直连优先」过期提示')
  assert.ok(conn.includes('经 SSH 主机转发'), 'ConnectionDialog 缺 SSH 转发说明')
})
