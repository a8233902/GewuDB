/**
 * SQL Server 无时区时间值的显示/回写辅助（M-02）。
 *
 * tedious 默认 useUTC=true：datetime2 列里的 10:00:00 会被构造成「10:00 UTC」的 Date，
 * 再用本地时区格式化就变成 18:00+08:00（差 8 小时），回写时又因带偏移无法解析。
 * 这里用 UTC 分量还原数据库墙钟值；datetimeoffset 保留瞬时时刻，走原有 ISO+偏移逻辑。
 */
export const NAIVE_TEMPORAL_RE = /^(datetime2?|smalldatetime|date|time)$/i

function pad2(n: number): string { return String(n).padStart(2, '0') }
function pad3(n: number): string { return String(n).padStart(3, '0') }

/** 用 UTC 分量还原墙钟值（datetime2 10:00 显示 10:00，不再变成 18:00+08:00） */
export function formatNaiveTemporal(d: Date, type: string): string {
  const y = d.getUTCFullYear(), mo = pad2(d.getUTCMonth() + 1), da = pad2(d.getUTCDate())
  const hh = pad2(d.getUTCHours()), mi = pad2(d.getUTCMinutes()), ss = pad2(d.getUTCSeconds())
  const ms = d.getUTCMilliseconds()
  const t = String(type || '').toLowerCase()
  if (t === 'date') return `${y}-${mo}-${da}`
  if (t === 'time') return `${hh}:${mi}:${ss}${ms ? '.' + pad3(ms) : ''}`
  return `${y}-${mo}-${da} ${hh}:${mi}:${ss}${ms ? '.' + pad3(ms) : ''}`
}

/** 把无时区时间列里的 Date 转成墙钟字符串；不修改原数组/原行，无变化时原样返回 */
export function normalizeNaiveTemporalRows(rows: any[], columnTypes?: Record<string, string>): any[] {
  if (!Array.isArray(rows) || !rows.length || !columnTypes) return rows
  const cols = Object.keys(columnTypes).filter(c => NAIVE_TEMPORAL_RE.test(columnTypes[c]))
  if (!cols.length) return rows
  let changed = false
  const out = rows.map(r => {
    if (!r || typeof r !== 'object') return r
    let copy: any = null
    for (const c of cols) {
      const v = r[c]
      if (v instanceof Date && !Number.isNaN(v.getTime())) {
        if (!copy) copy = { ...r }
        copy[c] = formatNaiveTemporal(v, columnTypes[c])
        changed = true
      }
    }
    return copy || r
  })
  return changed ? out : rows
}
