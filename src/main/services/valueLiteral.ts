import { binarySqlLiteral } from '../db/base'
import { binaryText } from '../../shared/security'
import { sqlBooleanLiteral, wallClockString, isoWithLocalOffset } from '../../shared/batchM'

/**
 * L3 共享抽取：原 exporters.ts 与 jobs.ts 各写一份 sqlLiteral / cellText，
 * 差异只有两处，参数化保留、行为不变：
 * - sqlLiteral 的对象值：jobs（备份/同步生成 INSERT）写 JSON 字面量；
 *   exporters（结果导出）走 String(v)。由 opts.jsonObject 区分。
 * - cellText：jobs 版二进制转 base64 文本、对象转 JSON（导入导出往返）；
 *   exporters 版只供 Excel 列宽估算，截断 200 字、不做二进制/JSON 展开。
 */

/** 把 JS 值序列化为各数据库可执行的 SQL 字面量 */
export function sqlLiteral(v: unknown, dialect?: string, _opts?: { jsonObject?: boolean }): string {
  const bin = binarySqlLiteral(v, dialect)
  if (bin) return bin
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'boolean') return sqlBooleanLiteral(v, dialect) // M17 MSSQL/SQLite 1/0
  if (typeof v === 'number') return String(v)
  if (v instanceof Date) {
    const d = String(dialect || '').toLowerCase()
    // 带时区方言保留偏移保瞬时时刻；naive 方言写本地墙钟不偏移（M12）
    return `'${d === 'postgres' || d === 'postgresql' || d === 'mssql' || d === 'sqlserver' ? isoWithLocalOffset(v) : wallClockString(v)}'`
  }
  // W-01/E-01：MySQL/MariaDB 默认把反斜杠当转义符，只翻倍单引号会把 \t、\\、结尾 \ 改写或截断；
  // PG 用 E'...' 显式转义；MSSQL/SQLite 不认反斜杠转义，保持 '' 翻倍即可。
  if (typeof v === 'object') return quoteSqlText(JSON.stringify(v), dialect)
  return quoteSqlText(String(v), dialect)
}

/** 按方言把普通文本包成安全的 SQL 字符串字面量（引号 + 反斜杠） */
export function quoteSqlText(text: string, dialect?: string): string {
  const d = String(dialect || '').toLowerCase()
  if (d === 'postgres' || d === 'postgresql') {
    return `E'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
  }
  if (d === 'mysql' || d === 'mariadb' || d === '') {
    return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
  }
  return `'${text.replace(/'/g, "''")}'`
}

/** CSV/XLSX 字段值归一化（jobs 版：二进制 base64、对象 JSON，可往返） */
export function cellText(v: unknown): string {
  const bin = binaryText(v)
  if (bin) return bin
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return wallClockString(v)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 列宽估算用文本（exporters 版：截断 200 字，不展开二进制/对象） */
export function cellTextForWidth(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return wallClockString(v) // M12 本地墙钟，不再 UTC 偏移
  const s = String(v)
  return s.length > 200 ? s.slice(0, 200) : s
}
