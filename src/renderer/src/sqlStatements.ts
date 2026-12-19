/** 按引号感知切分语句，并保留每段在原文本中的偏移（用于「执行当前语句」/当前语句框） */
export type SqlStatement = { text: string; from: number; to: number }

export function splitStatements(text: string): SqlStatement[] {
  const out: SqlStatement[] = []
  let start = 0
  let quote: string | null = null
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) {
      if (ch === '\n' || ch === '\r') lineComment = false
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { i++; blockComment = false }
      continue
    }
    if (quote) {
      // MySQL 反斜杠转义：\' 不是字符串结束（与主进程 smartSplit 一致），
      // 否则转义引号后的分号会被当成语句分隔符。反引号/方括号标识符不认反斜杠。
      if (ch === '\\' && quote !== '`' && quote !== ']' && next !== undefined) { i++; continue }
      if (ch === quote) { if (next === quote) i++; else quote = null }
      continue
    }
    // 注释内的分号不是分隔符：-- a;b / /* a;b */ 不能把当前语句判定切碎。
    // # 不在这里当注释：渲染层不知道方言，PG 里 # 是运算符、MyBatis 里是 #{} 占位。
    if (ch === '-' && next === '-') { lineComment = true; i++; continue }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
    } else if (ch === '[') {
      quote = ']'
    } else if (ch === ';') {
      pushSegment(out, text, start, i, true)
      start = i + 1
    }
  }
  pushSegment(out, text, start, text.length, false)
  return out
}

/** 记录一段语句：首尾空白去掉，但保留终止分号（光标停在分号后仍能框住/执行当前语句） */
function pushSegment(out: SqlStatement[], text: string, from: number, to: number, withSemi: boolean) {
  const raw = text.slice(from, to)
  if (!raw.trim()) return
  const lead = raw.length - raw.trimStart().length
  const end = withSemi ? to + 1 : to - (raw.length - raw.trimEnd().length)
  out.push({ text: text.slice(from + lead, end), from: from + lead, to: end })
}

/** 光标所在语句（落在两条语句之间的空白/分号后时归属**前一条**） */
export function statementAt(text: string, pos: number): SqlStatement | null {
  let last: SqlStatement | null = null
  for (const s of splitStatements(text)) {
    if (pos >= s.from && pos <= s.to) return s
    // 光标在两条语句之间（空行、缩进、分号后）：归前一条。
    // 归前一条，避免「当前语句框」跳到下一条。
    if (pos < s.from) return last ?? s
    last = s
  }
  // 光标停在最后一条语句之后：仍归属该语句（真实键盘输入常见）
  return last
}
