import { app } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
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
 * 判不出来就返回 null，一切照旧走 `%APPDATA%`：安装版与开发模式行为完全不变。
 */
export const PORTABLE_FLAG = 'gewudb.portable'

export function portableDir(): string | null {
  // 开发模式（electron .）没有意义，也避免把仓库目录当数据目录
  if (!app.isPackaged) return null
  const envDir = (process.env.PORTABLE_EXECUTABLE_DIR || '').trim()
  if (envDir) return envDir
  const exeDir = dirname(process.execPath)
  if (existsSync(join(exeDir, PORTABLE_FLAG)) || existsSync(join(exeDir, 'data'))) return exeDir
  return null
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
