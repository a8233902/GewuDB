/**
 * 去掉整行注释与块注释（保留字符串内容）。
 * W-02：旧实现用正则无差别删 /* *\/，会把字面量里的 'A/*x*\/B' 改成 'AB' 且报成功；
 * 现在按引号状态扫描：单/双/反引号、方括号、PG 美元引号与反斜杠转义内的注释标记原样保留。
 * 放在 shared 便于单测，不依赖主进程 Electron。
 */
export function stripSqlComments(text: string): string {
  let out = ''
  let quote: string | null = null
  let quoteEscapes = false
  let dollarTag: string | null = null
  let lineOnlyWs = true
  let i = 0
  const append = (s: string) => {
    out += s
    for (const ch of s) {
      if (ch === '\n' || ch === '\r') lineOnlyWs = true
      else if (ch !== ' ' && ch !== '\t') lineOnlyWs = false
    }
  }
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (quote) {
      append(ch)
      if (quoteEscapes && ch === '\\' && next !== undefined) { append(next); i += 2; continue }
      if (ch === quote) {
        if (next === quote) { append(next); i += 2; continue }
        quote = null
      }
      i++
      continue
    }
    if (dollarTag) {
      if (text.startsWith(dollarTag, i)) { append(dollarTag); i += dollarTag.length; dollarTag = null; continue }
      append(ch); i++
      continue
    }
    // 块注释：保留其中的换行，避免把前后两行粘在一起
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) break
      const inner = text.slice(i, end + 2)
      const newlines = inner.match(/\r\n|\r|\n/g)
      append(newlines ? newlines.join('') : ' ')
      i = end + 2
      continue
    }
    // 行注释：-- 在任何位置开始；# 与 // 只在行首（前面只有空白）时按注释处理
    if ((ch === '-' && next === '-') || (lineOnlyWs && ((ch === '#' && next !== '{') || (ch === '/' && next === '/')))) {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++
      continue
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(text.slice(i))
      if (m) { dollarTag = m[0]; append(m[0]); i += m[0].length; continue }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      quoteEscapes = ch !== '`'
      append(ch); i++
      continue
    }
    if (ch === '[') { quote = ']'; quoteEscapes = false; append(ch); i++; continue }
    append(ch); i++
  }
  return out
}
