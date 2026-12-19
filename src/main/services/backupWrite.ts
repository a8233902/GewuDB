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
