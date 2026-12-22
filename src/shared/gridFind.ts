/**
 * 网格查找（P3 全扫优化 + 19 巨型文件拆分：从 DataGrid.tsx 抽出，可单测）。
 * 语义与抽分前一致：字段名命中排在前面（row=-1），单元格按行列序。
 * 优化：单元格文本/小写行串只在打开查找时建一次矩阵（rows/columns 变化才重建），
 * 敲键时普通包含查找先按行串预筛、只扫候选行的单元格，不再每键对全部
 * 单元格重算 cellText（对象 JSON.stringify）+ toLowerCase。
 */
export interface GridHit { row: number; col: string }
export interface GridFindMatrix {
  texts: string[][]
  lowerRows: string[]
}

export function buildGridFindMatrix(
  rows: Array<Record<string, unknown>>,
  columns: string[],
  cellText: (v: unknown) => string
): GridFindMatrix {
  const texts = rows.map(r => columns.map(c => cellText(r[c])))
  const lowerRows = texts.map(row => row.join('\u0000').toLowerCase())
  return { texts, lowerRows }
}

const WORD = /[\p{L}\p{N}_]/u
const JOINER = '-/.:@#'
function wordBoundary(raw: string, s: number, e: number): boolean {
  const blocked = (i: number, dir: number): boolean => {
    const ch = raw[i]
    if (ch === undefined) return false
    if (WORD.test(ch)) return true
    if (!JOINER.includes(ch)) return false
    const next = raw[i + dir]
    return next !== undefined && WORD.test(next)
  }
  return !blocked(s - 1, -1) && !blocked(e, 1)
}

export function gridFindHits(
  matrix: GridFindMatrix,
  columns: string[],
  query: string,
  opts: { useRegex?: boolean; wholeWord?: boolean } = {}
): GridHit[] {
  const findQuery = query.trim()
  if (!findQuery) return []
  const { useRegex = false, wholeWord = false } = opts
  const q = findQuery.toLowerCase()
  let re: RegExp | null = null
  let reG: RegExp | null = null
  if (useRegex) {
    // 正则用原始大小写（toLowerCase 会把 \D、[A-Z] 这类语义改掉），忽略大小写交给 i 标志
    try {
      re = new RegExp(findQuery, 'i')
      if (wholeWord) reG = new RegExp(findQuery, 'gi')
    } catch { return [] }
  }
  const match = (raw: string): boolean => {
    if (re) {
      if (!wholeWord) return re.test(raw)
      for (const m of raw.matchAll(reG!)) {
        if (!m[0]) continue
        if (wordBoundary(raw, m.index!, m.index! + m[0].length)) return true
      }
      return false
    }
    if (wholeWord) {
      const low = raw.toLowerCase()
      for (let from = 0; ;) {
        const i = low.indexOf(q, from)
        if (i < 0) return false
        if (wordBoundary(raw, i, i + q.length)) return true
        from = i + 1
      }
    }
    return raw.toLowerCase().includes(q)
  }
  const out: GridHit[] = []
  columns.forEach(c => { if (match(c)) out.push({ row: -1, col: c }) })
  const plain = !re && !wholeWord
  matrix.texts.forEach((rowTexts, ri) => {
    // 普通包含：行串不含查询词整行跳过（跨格拼接用 \0 分隔，不会跨格误命中）
    if (plain && !matrix.lowerRows[ri].includes(q)) return
    rowTexts.forEach((text, ci) => {
      if (match(text)) out.push({ row: ri, col: columns[ci] })
    })
  })
  return out
}
