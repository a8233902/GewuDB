/**
 * 危险语句识别（执行前二次确认用，组D 13b）。
 *
 * 判定口径（宁可多问一次，不可漏放）：
 * - DROP …（表/库/视图/索引/列等）、TRUNCATE …
 * - 无 WHERE 的 DELETE / UPDATE（含 WHERE 恒真：1=1 / TRUE / 1）
 * - Redis FLUSHALL / FLUSHDB；Mongo dropDatabase / .drop()
 * 不误报：
 * - 字符串、注释、引号标识符里的关键词（先剥离再判定）
 * - 子查询里的 WHERE 不算外层条件（按括号深度找深度 0 的 WHERE）
 * - EXPLAIN（不带 ANALYZE）只是看计划；CREATE PROCEDURE/FUNCTION/TRIGGER/EVENT
 *   只是建对象，函数体里的 DELETE 此刻并不执行
 */

export type DangerKind = 'drop' | 'truncate' | 'delete-no-where' | 'update-no-where' | 'flush' | 'mongo-drop'

export interface DangerHit {
  kind: DangerKind
  /** 命中的语句原文（截断到 200 字，供确认框预览） */
  statement: string
}

/** 剥离字符串/注释/引号标识符，保留结构字符（括号、分号、逗号）供深度分析 */
function stripLiterals(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
    // 行注释 -- / #（# 仅当行首或前一字符为空白，避免误伤 PG 的 # 运算符场景较少见，安全优先）
    if ((ch === '-' && next === '-') || (ch === '#' && (i === 0 || /\s/.test(sql[i - 1])))) {
      while (i < n && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      out += ' '
      continue
    }
    // 字符串 '…' / "…"（双引号在 MySQL 是字符串、在 PG 是标识符，两种都不该含关键词）
    if (ch === "'" || ch === '"') {
      const q = ch
      i++
      while (i < n) {
        if (sql[i] === '\\' && q === "'") { i += 2; continue }
        if (sql[i] === q) {
          if (sql[i + 1] === q) { i += 2; continue }
          i++
          break
        }
        i++
      }
      out += " '' "
      continue
    }
    // 引号标识符 `…` / […]
    if (ch === '`' || ch === '[') {
      const close = ch === '`' ? '`' : ']'
      i++
      while (i < n && sql[i] !== close) i++
      i = Math.min(n, i + 1)
      out += ' ident '
      continue
    }
    // 美元引号 $$…$$ / $tag$…$tag$（PG 函数体）
    if (ch === '$') {
      const m = /^\$[A-Za-z_][\w]*\$|^\$\$/.exec(sql.slice(i))
      if (m) {
        const tag = m[0]
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? n : end + tag.length
        out += " '' "
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

/** 按分号 / 独占一行的 GO 切语句（已剥离字面量，分号只剩分隔符） */
function splitStripped(stripped: string): string[] {
  return stripped
    .split(/;|^\s*GO\s*$/im)
    .map(s => s.trim())
    .filter(Boolean)
}

/** 找深度 0 处某个关键词的位置（词边界、大小写不敏感），找不到返回 -1 */
function keywordAtDepth0(s: string, word: string, from = 0): number {
  const re = new RegExp(`\\b${word}\\b`, 'gi')
  re.lastIndex = from
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    let depth = 0
    for (let i = 0; i < m.index; i++) {
      if (s[i] === '(') depth++
      else if (s[i] === ')') depth = Math.max(0, depth - 1)
    }
    if (depth === 0) return m.index
  }
  return -1
}

/** WHERE 子句是否恒真（WHERE 1=1 / TRUE / 1，后面可跟 ORDER BY/LIMIT 等） */
function whereIsTautology(s: string, wherePos: number): boolean {
  const rest = s.slice(wherePos + 5).trim()
  return /^(?:1\s*=\s*1|true|1)(?:\s+(?:order|group|limit|offset|returning|for)\b|\s*$)/i.test(rest)
}

function classify(stmt: string): DangerKind | null {
  const s = stmt.trim()
  if (!s) return null
  // Redis / Mongo 命令式写法（无 SQL 动词结构）
  if (/^flush(?:all|db)\b/i.test(s)) return 'flush'
  if (/\bdropDatabase\s*\(/i.test(s) || /\.drop\s*\(/i.test(s)) return 'mongo-drop'
  // EXPLAIN 看计划不执行；EXPLAIN ANALYZE 真执行，继续往下判定
  if (/^explain\b/i.test(s) && !/^explain\s+(?:\([^)]*\)\s*)?analyze\b/i.test(s)) return null
  // 建过程/函数/触发器/事件：此刻只建对象，体内语句不执行
  if (/^create\s+(?:or\s+replace\s+)?(?:definer\s*=\s*\S+\s+)?(?:procedure|function|trigger|event)\b/i.test(s)) return null

  // DROP：句首 DROP，或 ALTER … DROP（删列/删约束同样不可逆）
  if (/^drop\b/i.test(s)) return 'drop'
  if (/^alter\b/i.test(s) && keywordAtDepth0(s, 'drop') >= 0) return 'drop'
  if (/^truncate\b/i.test(s)) return 'truncate'

  // DELETE / UPDATE：可带 WITH … 前缀，动词在深度 0 处找
  for (const verb of ['delete', 'update'] as const) {
    const pos = keywordAtDepth0(s, verb)
    if (pos < 0) continue
    // 动词必须在句首或 WITH 之后（避免把 SELECT … 中的同名列/别名误判；
    // 字面量已剥离，剩下的 delete/update 基本都是动词，但仍要求位置靠前）
    const head = s.slice(0, pos).trim()
    if (head && !/^with\b/i.test(head) && !/^explain\s+(?:\([^)]*\)\s*)?analyze$/i.test(head)) continue
    const wherePos = keywordAtDepth0(s, 'where', pos)
    if (wherePos < 0 || whereIsTautology(s, wherePos)) {
      return verb === 'delete' ? 'delete-no-where' : 'update-no-where'
    }
    return null
  }
  return null
}

/** 扫描整段待执行文本，返回全部危险语句（无危险返回空数组） */
export function findDangerousStatements(sql: string): DangerHit[] {
  const text = String(sql || '')
  if (!text.trim()) return []
  const stripped = stripLiterals(text)
  const stmts = splitStripped(stripped)
  // 原文预览：按同样的分号粗切，与 stripped 段数对齐时用原文，否则用剥离后文本
  const rawParts = text.split(/;|^\s*GO\s*$/im).map(x => x.trim()).filter(Boolean)
  const hits: DangerHit[] = []
  stmts.forEach((stmt, i) => {
    const kind = classify(stmt)
    if (kind) {
      const preview = (rawParts.length === stmts.length ? rawParts[i] : stmt).replace(/\s+/g, ' ')
      hits.push({ kind, statement: preview.length > 200 ? preview.slice(0, 200) + '…' : preview })
    }
  })
  return hits
}
