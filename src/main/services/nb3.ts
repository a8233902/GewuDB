import { log } from './log'
import { existsSync, openSync, readSync, closeSync, createReadStream, createWriteStream } from 'node:fs'
import { rename, unlink } from 'node:fs/promises'
import { createGzip, createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { gzipSync, gunzipSync } from 'node:zlib'

/**
 * .nb3 备份容器（单文件备份）
 *
 * 备份文件是 .nb3：单个文件、内部压缩、自带元信息，列表里能直接显示
 * 备份名/时间/大小/注释，还原时无需再让用户去找 .sql 文件。真实的 .nb3 是
 * 私有二进制容器，这里实现同样「单文件 + 压缩 + 自描述」的容器：
 *
 *   [0..4)   magic  'NB3\0'
 *   [4..8)   uint32LE  manifest 字节长度
 *   [8..)    manifest JSON (utf8)
 *   其后      gzip 压缩的正文（SQL 脚本 / MongoDB JSON Lines）
 *
 * 读取时先看魔数，非本格式给出明确提示，而不是把
 * 二进制当 SQL 执行。
 */

const MAGIC = Buffer.from([0x4e, 0x42, 0x33, 0x00]) // "NB3\0"
const HEAD_LEN = 8

export type Nb3BodyFormat = 'sql' | 'json'

export interface Nb3Entry {
  /** 表 / 集合名 */
  name: string
  kind: 'table' | 'collection' | 'view' | 'function' | 'procedure' | 'trigger' | 'event'
  /** 该对象的数据行数（仅结构时为 0） */
  rows: number
  /** 是否写了建表语句 */
  ddl: boolean
}

export interface Nb3Meta {
  app: string
  /** 容器版本 */
  version: number
  createdAt: string
  /** 备份开始 / 结束时间 */
  startedAt?: string
  finishedAt?: string
  connType: string
  connName: string
  database: string
  comment?: string
  bodyFormat: Nb3BodyFormat
  /** 备份时的选项，便于还原时提示 */
  options?: Record<string, any>
  entries: Nb3Entry[]
  /** SQL 语句数（SQL 正文）/ 文档数（JSON 正文） */
  statements: number
  rows: number
  /** 压缩前正文字节数 */
  bodySize: number
}

export const NB3_EXT = 'nb3'

/** 文件名是否为 nb3（大小写不敏感） */
export function isNb3Name(name: string): boolean {
  return /\.nb3$/i.test(name)
}

/** 构造 .nb3 完整文件内容 */
export function packNb3(meta: Nb3Meta, body: string): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8')
  const full: Nb3Meta = { ...meta, bodySize: bodyBuf.length }
  // manifest 用紧凑 JSON，长度前缀固定 4 字节
  const manifest = Buffer.from(JSON.stringify(full), 'utf8')
  const head = Buffer.alloc(HEAD_LEN)
  MAGIC.copy(head, 0)
  head.writeUInt32LE(manifest.length, 4)
  return Buffer.concat([head, manifest, gzipSync(bodyBuf, { level: 6 })])
}

/** 读文件头判断是否本工具的 .nb3 容器 */
export function sniffNb3(filePath: string): boolean {
  if (!existsSync(filePath)) return false
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(4)
    const n = readSync(fd, buf, 0, 4, 0)
    return n === 4 && buf.equals(MAGIC)
  } finally { closeSync(fd) }
}

/** 只读 manifest（列表里显示注释/对象数时不必解压正文） */
export function readNb3Meta(filePath: string): Nb3Meta | null {
  if (!sniffNb3(filePath)) return null
  const fd = openSync(filePath, 'r')
  try {
    const h = Buffer.alloc(HEAD_LEN)
    readSync(fd, h, 0, HEAD_LEN, 0)
    const len = h.readUInt32LE(4)
    // 防御：manifest 超过 8MB 视为损坏
    if (!len || len > 8 * 1024 * 1024) return null
    const mb = Buffer.alloc(len)
    readSync(fd, mb, 0, len, HEAD_LEN)
    return JSON.parse(mb.toString('utf8')) as Nb3Meta
  } catch (e) { log.warn('nb3', e);
    return null
  } finally { closeSync(fd) }
}

/** 解出正文（SQL / JSON Lines） */
export function readNb3Body(filePath: string): string {
  const buf = readFileBuffer(filePath)
  if (buf.length < HEAD_LEN || !buf.slice(0, 4).equals(MAGIC)) {
    throw new Error('NOT_NB3')
  }
  const len = buf.readUInt32LE(4)
  const start = HEAD_LEN + len
  if (buf.length <= start) return ''
  return gunzipSync(buf.slice(start)).toString('utf8')
}

/** 读取任意备份文件正文：.nb3 走容器，其它按文本读（兼容旧的 .sql/.json 备份与外部脚本） */
export function readBackupBody(filePath: string): string {
  if (!existsSync(filePath)) throw new Error('FILE_NOT_FOUND')
  if (sniffNb3(filePath)) return readNb3Body(filePath)
  const buf = readFileBuffer(filePath)
  // 也许是 gzip 过的 SQL（mysqldump 常见），尝试解压，失败则按纯文本
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try { return gunzipSync(buf).toString('utf8') } catch (e) { log.warn('nb3', e); /* 落到纯文本 */ }
  }
  return buf.toString('utf8')
}

/** 判断文件是否是（魔数不是 NB3\0，但扩展名是 .nb3） */
export function isForeignNb3(filePath: string): boolean {
  if (!isNb3Name(filePath)) return false
  return !sniffNb3(filePath)
}

export const NB3_FOREIGN_HINT =
  '这是 其他工具 生成的 .nb3（私有二进制容器），GewuDB 无法直接解包。\n' +
  '请先在 其他工具 里右键备份 →「提取 SQL」，再用导出的 .sql 还原；或在新版本中直接用 GewuDB 生成的 .nb3。'

/** H5：正文已流式写到临时文件时，再流式 gzip 打包成 .nb3（manifest 仍精确含 bodySize）。 */
export async function writeNb3FromBodyFile(
  target: string, meta: Nb3Meta, bodyPath: string, shouldStop?: () => boolean
): Promise<boolean> {
  const manifest = Buffer.from(JSON.stringify(meta), 'utf8')
  const head = Buffer.alloc(HEAD_LEN)
  MAGIC.copy(head, 0)
  head.writeUInt32LE(manifest.length, 4)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  try {
    if (shouldStop?.()) { await unlink(bodyPath).catch(() => {}); return false }
    const out = createWriteStream(tmp)
    out.write(head)
    out.write(manifest)
    await pipeline(createReadStream(bodyPath), createGzip({ level: 6 }), out)
    await unlink(bodyPath).catch(() => {})
    if (shouldStop?.()) { await unlink(tmp).catch(() => {}); return false }
    await rename(tmp, target)
    return true
  } catch (e) {
    await unlink(tmp).catch(() => {})
    await unlink(bodyPath).catch(() => {})
    throw e
  }
}

/** H5：流式读备份正文（.nb3 / gzip / 纯文本），按行产出，避免整文件+解压副本常驻。 */
export async function* streamBackupLines(filePath: string): AsyncGenerator<string> {
  if (!existsSync(filePath)) throw new Error('FILE_NOT_FOUND')
  let input: NodeJS.ReadableStream
  if (sniffNb3(filePath)) {
    const metaLen = (() => {
      const fd = openSync(filePath, 'r')
      try { const h = Buffer.alloc(HEAD_LEN); readSync(fd, h, 0, HEAD_LEN, 0); return h.readUInt32LE(4) } finally { closeSync(fd) }
    })()
    input = createReadStream(filePath, { start: HEAD_LEN + metaLen }).pipe(createGunzip())
  } else {
    const fd = openSync(filePath, 'r')
    const magic = Buffer.alloc(2)
    try { readSync(fd, magic, 0, 2, 0) } finally { closeSync(fd) }
    input = magic[0] === 0x1f && magic[1] === 0x8b
      ? createReadStream(filePath).pipe(createGunzip())
      : createReadStream(filePath)
  }
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of input as AsyncIterable<Buffer>) {
    pending += decoder.decode(chunk, { stream: true })
    let idx: number
    while ((idx = pending.indexOf('\n')) >= 0) {
      yield pending.slice(0, idx).replace(/\r$/, '')
      pending = pending.slice(idx + 1)
    }
    // 单行异常巨大时不无限攒：按块产出，调用方 JSON.parse 会自然失败并跳过
    if (pending.length > 16 * 1024 * 1024) { yield pending; pending = '' }
  }
  pending += decoder.decode()
  if (pending) yield pending.replace(/\r$/, '')
}

/** 流式读正文并拼回字符串（仅供确实需要整段计划的 SQL 还原；解压本身不再同步阻塞）。 */
export async function readBackupBodyStreaming(filePath: string): Promise<string> {
  const parts: string[] = []
  for await (const line of streamBackupLines(filePath)) parts.push(line)
  return parts.join('\n')
}

function readFileBuffer(filePath: string): Buffer {
  // 避免把 fs 全量 import 到顶部，保持与其它服务一致的写法
  const { readFileSync } = require('node:fs') as typeof import('node:fs')
  return readFileSync(filePath)
}

