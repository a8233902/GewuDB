import { log } from './log'
import { existsSync, statSync } from 'node:fs'
import { smartSplit } from '../db/base'
import type { RestoreInspection } from '../../shared/types'
import { isForeignNb3, isNb3Name, readBackupBody, readNb3Meta, NB3_FOREIGN_HINT } from './nb3'

const toMs = (s?: string): number | undefined => {
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : undefined
}

/** 去掉整行注释与块注释（保留字符串内容） */
export function stripSqlComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter(line => {
      const s = line.trim()
      return !(s.startsWith('--') || s.startsWith('//') || s.startsWith('#'))
    })
    .join('\n')
}

/** 从语句中提取涉及的表名（CREATE TABLE / INSERT INTO / DROP TABLE） */
export function detectTables(statements: string[]): string[] {
  const names = new Set<string>()
  const patterns = [
    /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[]?[\w$.]+[`"\]]?)/gi,
    /\bINSERT\s+INTO\s+([`"[]?[\w$.]+[`"\]]?)/gi,
    /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([`"[]?[\w$.]+[`"\]]?)/gi
  ]
  for (const st of statements) {
    for (const re of patterns) {
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(st))) {
        const raw = m[1].replace(/[`"[\]]/g, '')
        const name = raw.includes('.') ? raw.split('.').pop()! : raw
        if (name) names.add(name)
      }
    }
  }
  return [...names]
}

/** 预检备份文件：判断格式、语句数、涉及对象 */
export function inspectBackup(filePath: string): RestoreInspection {
  if (!existsSync(filePath)) throw new Error('FILE_NOT_FOUND')
  const size = statSync(filePath).size
  const ext = (filePath.toLowerCase().split('.').pop() || '') as string

  // 本工具的 .nb3 容器：只读 manifest 即可给出语句数/对象，不必解压整包
  if (isNb3Name(filePath)) {
    if (isForeignNb3(filePath)) throw new Error(NB3_FOREIGN_HINT)
    const meta = readNb3Meta(filePath)
    if (meta) {
      const mtime = statSync(filePath).mtimeMs
      const finishedAt = toMs(meta.finishedAt) || toMs(meta.createdAt) || mtime
      const startedAt = toMs(meta.startedAt) || (meta.createdAt ? toMs(meta.createdAt) : undefined)
      return {
        format: meta.bodyFormat === 'json' ? 'json' : 'sql',
        statements: meta.statements || 0,
        tables: (meta.entries || []).map(e => e.name),
        size,
        hasDdl: (meta.entries || []).some(e => e.ddl),
        file: {
          version: meta.version || 1,
          startedAt,
          finishedAt,
          connType: meta.connType,
          connName: meta.connName,
          database: meta.database,
          comment: meta.comment || '',
          rows: meta.rows || 0,
          entries: (meta.entries || []).map(e => ({ name: e.name, kind: e.kind, rows: e.rows || 0 }))
        }
      }
    }
  }

  const text = readBackupBody(filePath)

  if (ext === 'json' || (ext === 'nb3' && text.trimStart().startsWith('{'))) {
    const collections = new Set<string>()
    let docs = 0
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try {
        const doc = JSON.parse(s)
        if (doc && typeof doc === 'object' && '_collection' in doc) { collections.add(String(doc._collection)); continue }
        docs++
      } catch (e) { log.warn('restore', e); /* 跳过坏行 */ }
    }
    return { format: 'json', statements: docs, tables: [...collections], size, hasDdl: false }
  }

  if (ext === 'sql' || ext === 'nb3') {
    const statements = smartSplit(stripSqlComments(text))
    return {
      format: 'sql',
      statements: statements.length,
      tables: detectTables(statements),
      size,
      hasDdl: statements.some(s => /^\s*CREATE\s+TABLE/i.test(s))
    }
  }

  return { format: 'unknown', statements: 0, tables: [], size, hasDdl: false }
}