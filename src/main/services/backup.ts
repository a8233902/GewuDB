import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { backupRoot } from './paths'
import { bi } from '../../shared/i18n'
import { NB3_EXT, isNb3Name, readNb3Meta, readBackupBody } from './nb3'

/**
 * Navicat 风格备份库：备份文件存放在应用数据目录下，按 连接/数据库 分子目录。
 * 目录：<数据根目录>/backups/<connId>/<db>/<timestamp>.nb3（根目录可在「选项 → 存储」里改）
 *
 * .nb3 是本工具的单文件容器（魔数 + manifest + gzip 正文），与 Navicat 的
 * 备份文件形态一致：一个文件、内部压缩、自带注释与对象清单。
 * .sql / .json 纯文本备份同样可读、可还原、可提取。
 */
const safe = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '_'

export interface BackupFile {
  name: string        // 文件名，如 20261116092958.nb3
  size: number        // 字节
  mtime: number       // 修改时间 ms
  ext: string
  path: string        // 完整文件路径
  /** nb3 容器内的注释（旧格式为空） */
  comment?: string
  /** 容器内的对象数（旧格式为空） */
  objectCount?: number
  /** 容器内的数据行数 */
  rows?: number
  /** 是否为本工具的 nb3 容器 */
  container?: boolean
}

function backupDir(connId: string, db: string): string {
  const dir = join(backupRoot(), safe(connId), safe(db))
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 生成 Navicat 风格时间戳文件名 yyyyMMddHHmmss */
export function nextBackupName(ext = NB3_EXT): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`
}

/** 列出某库的全部备份文件（按时间倒序） */
export function listBackups(connId: string, db: string): BackupFile[] {
  const dir = backupDir(connId, db)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => /\.(nb3|sql|json)$/i.test(f))
    .map(f => {
      const full = join(dir, f)
      const st = statSync(full)
      const item: BackupFile = { name: f, size: st.size, mtime: st.mtimeMs, ext: extnameOf(f), path: full }
      if (isNb3Name(f)) {
        const meta = readNb3Meta(full)
        if (meta) {
          item.container = true
          item.comment = meta.comment || ''
          item.objectCount = meta.entries?.length || 0
          item.rows = meta.rows || 0
        }
      }
      return item
    })
    .sort((a, b) => b.mtime - a.mtime)
}

function extnameOf(f: string): string {
  const i = f.lastIndexOf('.')
  return i > 0 ? f.slice(i + 1).toLowerCase() : ''
}

/** 计算某个备份的目标完整路径（供 jobs 写入） */
export function backupPath(connId: string, db: string, name: string): string {
  return join(backupDir(connId, db), basename(name))
}

/** 读取备份正文（.nb3 解容器，.sql/.json 直读） */
export function readBackup(connId: string, db: string, name: string): string {
  const p = backupPath(connId, db, name)
  if (!existsSync(p)) throw new Error(bi('备份文件不存在', 'Backup file not found'))
  return readBackupBody(p)
}

/** 删除备份文件 */
export function deleteBackup(connId: string, db: string, name: string): void {
  const p = backupPath(connId, db, name)
  if (existsSync(p)) unlinkSync(p)
}

/** 重命名备份（可省略扩展名，沿用原扩展名；与 Navicat 的「重命名」一致） */
export function renameBackup(connId: string, db: string, oldName: string, newName: string): string {
  const from = backupPath(connId, db, oldName)
  if (!existsSync(from)) throw new Error(bi('备份文件不存在', 'Backup file not found'))
  const ext = extnameOf(oldName)
  const base = basename(newName).replace(/\.(nb3|sql|json)$/i, '').trim()
  if (!base) throw new Error(bi('名称不能为空', 'Name cannot be empty'))
  if (/[\\/:*?"<>|]/.test(base)) throw new Error(bi('名称不能包含 \\ / : * ? " < > |', 'Name cannot contain \\ / : * ? " < > |'))
  const target = `${base}.${ext}`
  const to = backupPath(connId, db, target)
  if (to !== from && existsSync(to)) throw new Error(bi('同名备份已存在', 'A backup with that name already exists'))
  if (to !== from) renameSync(from, to)
  return target
}

/** 复制备份（<名>_copy，重名自动加序号；对应 Navicat 右键「复制」） */
export function duplicateBackup(connId: string, db: string, name: string): string {
  const from = backupPath(connId, db, name)
  if (!existsSync(from)) throw new Error(bi('备份文件不存在', 'Backup file not found'))
  const ext = extnameOf(name)
  const base = ext ? basename(name).slice(0, -(ext.length + 1)) : basename(name)
  let target = `${base}_copy${ext ? '.' + ext : ''}`
  let i = 2
  while (existsSync(backupPath(connId, db, target))) target = `${base}_copy${i++}${ext ? '.' + ext : ''}`
  copyFileSync(from, backupPath(connId, db, target))
  return target
}

/**
 * 跨库 / 跨连接粘贴备份 —— 对应 Navicat 备份窗口的「复制 → 粘贴」。
 * 备份文件本就按 <连接>/<库> 分目录存放，粘贴即把源文件复制到目标库目录，
 * 目标库的备份列表立刻能看到并可还原。同名时按 _copy / _copy2 避让，
 * 同库粘贴也不会覆盖源文件。
 */
export function copyBackupTo(
  srcConnId: string, srcDb: string, name: string,
  dstConnId: string, dstDb: string
): string {
  const from = backupPath(srcConnId, srcDb, name)
  if (!existsSync(from)) throw new Error(bi('备份文件不存在', 'Backup file not found'))
  const ext = extnameOf(name)
  const base = ext ? basename(name).slice(0, -(ext.length + 1)) : basename(name)
  let target = basename(name)
  let i = 2
  while (existsSync(backupPath(dstConnId, dstDb, target))) {
    target = `${base}_copy${i === 2 ? '' : i}${ext ? '.' + ext : ''}`
    i++
  }
  copyFileSync(from, backupPath(dstConnId, dstDb, target))
  return target
}

/** 打开备份所在文件夹 */
export function revealBackupDir(connId: string, db: string): string {
  return backupDir(connId, db)
}

/** 写备份文件（纯文本，非容器；保留给「转储 SQL 文件」等场景） */
export function writeBackup(connId: string, db: string, name: string, content: string): string {
  const p = backupPath(connId, db, name)
  writeFileSync(p, content, 'utf8')
  return p
}
