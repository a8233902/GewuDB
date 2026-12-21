import { appendFile, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { logsDir } from './paths'
import { redactSensitive } from '../../shared/batchL'

/**
 * 极简运行日志：只落盘、不打扰界面。
 *
 * 吞异常的地方都至少写一条 WARN，设置页可一键打开日志目录。
 * 单文件上限 2MB，超出后滚动成 app.log.1（只留一个滚动副本，避免无限膨胀）。
 * 目录：<数据根目录>/logs（根目录可在「选项 → 存储」里改）。
 *
 * M1：异步批量落盘——日志行先进队列，setImmediate 合并 append，
 * 主进程热路径不再每行同步 stat+append；文件大小用内存计数跟踪。
 */

const MAX_BYTES = 2 * 1024 * 1024

/** 刻意只 import paths 这个叶子模块：store 自己也要写日志，避免循环依赖 */
function logDir(): string {
  return logsDir()
}

export function logFile(): string {
  return join(logDir(), 'app.log')
}

let queue: string[] = []
let flushScheduled = false
let writing = false
let knownSize = -1
let knownFile = ''

function flush(): void {
  flushScheduled = false
  if (writing || !queue.length) return
  const lines = queue
  queue = []
  writing = true
  try {
    const dir = logDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const file = join(dir, 'app.log')
    if (knownFile !== file) {
      knownFile = file
      try { knownSize = existsSync(file) ? statSync(file).size : 0 } catch { knownSize = 0 }
    }
    if (knownSize > MAX_BYTES) {
      try { renameSync(file, join(dir, 'app.log.1')); knownSize = 0 } catch { /* 滚动失败不阻塞写入 */ }
    }
    const text = lines.join('')
    knownSize += Buffer.byteLength(text, 'utf8')
    appendFile(file, text, 'utf8', () => {
      writing = false
      if (queue.length) flush()
    })
  } catch {
    writing = false
    /* 日志本身出错时保持静默，绝不因日志影响主流程 */
  }
}

function write(level: 'INFO' | 'WARN' | 'ERROR', scope: string, detail?: unknown): void {
  try {
    const stamp = new Date().toISOString().replace('T', ' ').replace('Z', '')
    let text = ''
    if (detail instanceof Error) text = `${detail.message}\n  ${(detail.stack || '').split('\n').slice(1, 5).join('\n  ')}`
    else if (detail !== undefined) {
      try { text = typeof detail === 'string' ? detail : JSON.stringify(detail) } catch { text = String(detail) }
    }
    // L7：落盘前脱敏（口令/连接串/令牌），分享日志排障不带出秘密
    queue.push(redactSensitive(`${stamp} [${level}] ${scope}${text ? ' :: ' + text : ''}\n`))
    // 队列上限保护：磁盘异常时不无界堆积
    if (queue.length > 5000) queue.splice(0, queue.length - 5000)
    if (!flushScheduled) {
      flushScheduled = true
      setImmediate(flush)
    }
  } catch { /* 日志本身出错时保持静默 */ }
}

export const log = {
  info: (scope: string, detail?: unknown) => write('INFO', scope, detail),
  warn: (scope: string, detail?: unknown) => write('WARN', scope, detail),
  error: (scope: string, detail?: unknown) => write('ERROR', scope, detail)
}
