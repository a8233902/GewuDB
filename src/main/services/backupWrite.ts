import { createWriteStream } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'

/** 备份落盘：异步分片写临时文件 + rename 原子替换，失败/取消不留半成品，不阻塞主进程 */
export async function writeBackupFileAsync(target: string, content: string | Buffer, shouldStop?: () => boolean): Promise<boolean> {
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const fh = await open(tmp, 'w')
  try {
    const CHUNK = 1024 * 1024
    for (let off = 0; off < buf.length; off += CHUNK) {
      if (shouldStop?.()) { await fh.close(); await unlink(tmp).catch(() => {}); return false }
      await fh.write(buf, off, Math.min(CHUNK, buf.length - off))
    }
    await fh.sync()
    await fh.close()
    await rename(tmp, target)
    return true
  } catch (e) {
    await fh.close().catch(() => {})
    await unlink(tmp).catch(() => {})
    throw e
  }
}

/**
 * H5 流式备份正文写入器：行先攒到约 1MB 再异步落临时文件，
 * 整库备份不再把全部行/正文留在内存。push 与旧 lines.push 同形，便于逐段迁移。
 */
export class BackupBodyWriter {
  readonly path: string
  bodySize = 0
  private buf: string[] = []
  private bufBytes = 0
  private chain: Promise<void> = Promise.resolve()
  private stream: ReturnType<typeof createWriteStream>
  private lastBlank = false
  private failed: Error | null = null

  constructor(target: string, private eol = '\n', private dedupeBlank = false) {
    this.path = `${target}.body-${process.pid}-${Date.now()}`
    this.stream = createWriteStream(this.path, { encoding: 'utf8' })
    this.stream.once('error', e => { this.failed = e })
  }

  push(...lines: string[]): void {
    for (const line of lines) {
      if (this.dedupeBlank && line === '' && this.lastBlank) continue
      this.lastBlank = line === ''
      const chunk = line + this.eol
      this.buf.push(chunk)
      this.bufBytes += Buffer.byteLength(chunk, 'utf8')
      this.bodySize += Buffer.byteLength(chunk, 'utf8')
      if (this.bufBytes >= 1024 * 1024) this.scheduleFlush()
    }
  }

  private scheduleFlush(): void {
    if (!this.buf.length) return
    const chunk = this.buf.join('')
    this.buf = []
    this.bufBytes = 0
    this.chain = this.chain.then(async () => {
      if (this.failed) throw this.failed
      if (!this.stream.write(chunk)) await new Promise<void>(res => this.stream.once('drain', res))
    })
  }

  async flush(): Promise<void> {
    this.scheduleFlush()
    await this.chain
    if (this.failed) throw this.failed
  }

  async close(): Promise<string> {
    await this.flush()
    await new Promise<void>((res, rej) => this.stream.end((e?: Error | null) => e ? rej(e) : res()))
    if (this.failed) throw this.failed
    return this.path
  }

  async discard(): Promise<void> {
    try { this.stream.destroy() } catch { /* ignore */ }
    await unlink(this.path).catch(() => {})
  }
}

/** 把已写好的正文临时文件原子移动到目标（同目录 rename；跨设备时回落流式复制） */
export async function moveBackupBody(bodyPath: string, target: string, shouldStop?: () => boolean): Promise<boolean> {
  if (shouldStop?.()) { await unlink(bodyPath).catch(() => {}); return false }
  try {
    await rename(bodyPath, target)
    return true
  } catch {
    const { createReadStream } = await import('node:fs')
    const { pipeline } = await import('node:stream/promises')
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
    await pipeline(createReadStream(bodyPath), createWriteStream(tmp))
    await unlink(bodyPath).catch(() => {})
    if (shouldStop?.()) { await unlink(tmp).catch(() => {}); return false }
    await rename(tmp, target)
    return true
  }
}
