/**
 * 文件路径白名单（L3 符号链接 + 19 巨型文件拆分：从 main/index.ts 抽出，可单测）。
 * 只接受「用户通过文件对话框显式授权过的文件」或「应用数据目录内的文件」。
 *
 * L3：目标文件尚未创建时不能只看字面路径——数据目录里预植一个指向目录外的
 * 符号链接子目录，字面路径在目录内、实际写入却被带到目录外。规范化时对
 * 「最近的已存在祖先」做 realpath，再拼回不存在的尾巴，链接在哪一层都现形。
 */
import { realpathSync } from 'node:fs'
import { resolve as resolvePath, relative, isAbsolute, sep, dirname, basename, join } from 'node:path'

/** 规范化路径：已存在部分 realpath（解符号链接/junction），不存在的尾巴原样拼回 */
export function canonicalPath(p: string): string {
  let cur = resolvePath(p)
  const tail: string[] = []
  for (;;) {
    try {
      const real = resolvePath(realpathSync(cur))
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolvePath(p)
      tail.push(basename(cur))
      cur = parent
    }
  }
}

export function insideDir(target: string, dir: string): boolean {
  const rel = relative(canonicalPath(dir), canonicalPath(target))
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

const GRANTED_MAX = 500

/**
 * W-09：数据根内允许渲染层经 file:* IPC 读写的子目录。
 * config/（主密钥、连接密文、设置）与 logs/ 不在白名单内——数据根不再整体信任。
 */
export const DATA_ROOT_ALLOWED_DIRS = ['queries', 'backups', 'sql', 'temp'] as const

export class PathGuard {
  private granted = new Set<string>()
  constructor(
    private dataDirOf: () => string,
    private allowedSubdirs: readonly string[] = DATA_ROOT_ALLOWED_DIRS
  ) {}

  /** 用户在文件对话框里选过的文件：记规范化路径，授权上限淘汰最旧 */
  grant(p: string): string {
    this.granted.add(canonicalPath(p))
    while (this.granted.size > GRANTED_MAX) {
      const first = this.granted.values().next()
      if (first.done) break
      this.granted.delete(first.value)
    }
    return p
  }

  /** 校验并返回规范化绝对路径；未授权抛错（文案与拆分前一致） */
  check(filePath: string): string {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('无效的文件路径')
    const abs = canonicalPath(filePath)
    if (this.granted.has(abs)) return abs
    const root = this.dataDirOf()
    if (insideDir(abs, root)) {
      // W-09：数据根内只放行用户数据子目录；config/（主密钥/连接密文/设置）等显式拒绝
      const rel = relative(canonicalPath(root), abs)
      const top = rel.split(/[\\/]/)[0]
      if ((this.allowedSubdirs as readonly string[]).includes(top)) return abs
    }
    throw new Error('禁止访问未授权的文件路径')
  }
}
