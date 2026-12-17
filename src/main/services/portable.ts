import { app } from 'electron'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 绿色（免安装）模式。
 *
 * 判定依据（按优先级）：
 * 1. `PORTABLE_EXECUTABLE_DIR` —— electron-builder 的 portable 单文件版运行时注入，
 *    指向用户双击的那个 exe 所在目录。portable 会先把程序解压到 %TEMP% 再启动，
 *    `process.execPath` 指向临时目录，靠它定位会写错地方，所以以这个环境变量为准。
 * 2. exe 同级存在 `data` 目录或 `gewudb.portable` 标记文件 —— 目录版（zip 解压）直接双击即用，
 *    打包时随包附带 `gewudb.portable`，拷到 U 盘/新机器也不丢数据。
 *
 * 但标记文件也会随 `extraFiles` 进到 NSIS 安装目录（C:\Program Files\GewuDB 也有），
 * 那里对普通用户不可写、不能把数据写进去。所以绿色判定必须带「目录可写」这一条：
 * 不可写的程序目录一律按安装版处理，数据回到 %APPDATA%。
 */
export const PORTABLE_FLAG = 'gewudb.portable'

/** 实际写一个探针文件验证目录可写（Windows 上 accessSync 只看只读属性，不看 ACL，不可靠） */
function canWriteDir(dir: string): boolean {
  const probe = join(dir, `.gewudb-write-probe-${process.pid}`)
  try {
    writeFileSync(probe, '')
    try { unlinkSync(probe) } catch { /* 删除失败不影响判定，下次启动仍会覆盖同名探针 */ }
    return true
  } catch {
    return false
  }
}

function detectPortableDir(): string | null {
  const envDir = (process.env.PORTABLE_EXECUTABLE_DIR || '').trim()
  if (envDir) return canWriteDir(envDir) ? envDir : null
  const exeDir = dirname(process.execPath)
  if (existsSync(join(exeDir, PORTABLE_FLAG)) || existsSync(join(exeDir, 'data'))) {
    return canWriteDir(exeDir) ? exeDir : null
  }
  return null
}

let cached: string | null | undefined

export function portableDir(): string | null {
  // 开发模式（electron .）没有意义，也避免把仓库目录当数据目录
  if (!app.isPackaged) return null
  if (cached === undefined) cached = detectPortableDir()
  return cached
}

/**
 * 把 Electron 的 userData（Chromium 缓存、单实例锁、gewudb-paths.json 指针）指到程序目录下。
 *
 * 必须在 `app.requestSingleInstanceLock()` 之前调用：Windows 上单实例锁与 userData 相关，
 * 晚了会变成「锁在旧路径、数据在新路径」的两套状态。
 * 目录不可写（例如被塞进 Program Files）时保持默认，绝不因绿色判定失败而启动不了。
 */
export function applyPortableUserData(): string | null {
  const dir = portableDir()
  if (!dir) return null
  const userData = join(dir, 'userdata')
  try {
    mkdirSync(userData, { recursive: true })
    app.setPath('userData', userData)
    return dir
  } catch {
    return null
  }
}
