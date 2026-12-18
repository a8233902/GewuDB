import { app } from 'electron'
import { spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { open as fsOpen, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { bi } from '../../shared/i18n'
import { compareVersion } from './updater'
import { log } from './log'

/**
 * 应用内更新（NSIS 安装版）：
 * 用户点击「重启并更新」后，以静默方式启动下载好的 NSIS 安装包：
 *   GewuDB-Setup-<版本>.exe /S --updated --force-run
 * - /S：静默安装，不显示安装向导；
 * - --updated：告诉 electron-builder 的安装脚本这是一次升级——跳过向导页、不删除用户数据，
 *   旧版应用还没退出时直接结束它，而不是弹出「请先关闭应用」的确认框；
 * - --force-run：静默安装完成后自动重新启动应用（安装器以普通用户权限通过开始菜单快捷方式拉起）。
 *
 * 安装目录在 Program Files 等受保护位置（per-machine 安装）时普通权限写不进去，
 * 改用 UAC 提权启动安装包（安装器自身也会在静默升级 per-machine 安装时按需提权）；
 * 安装器完成覆盖安装与重启后，本进程直接退出。
 *
 * 安全边界：只接受 Windows + 已打包应用；包体必须是大于 1MB 的 PE（MZ 头）；
 * 开发模式不会启动安装器，只报明确错误。
 */

/** 安装包基础校验：存在、足够大、Windows PE 头；避免把错误页/HTML 当安装包执行 */
async function assertInstaller(path: string): Promise<void> {
  let info
  try { info = await stat(path) } catch { throw new Error(bi('安装包不存在或无法读取', 'Installer is missing or unreadable')) }
  if (!info.isFile() || info.size < 1024 * 1024) {
    throw new Error(bi('安装包体积异常，请重新下载', 'Installer looks invalid; please download again'))
  }
  let fh
  try { fh = await fsOpen(path, 'r') } catch { throw new Error(bi('安装包无法读取', 'Installer cannot be read')) }
  try {
    const head = Buffer.alloc(2)
    await fh.read(head, 0, 2, 0)
    if (head.toString('latin1') !== 'MZ') {
      throw new Error(bi('下载的不是有效的 Windows 程序，已停止安装', 'Downloaded file is not a Windows program; install aborted'))
    }
  } finally { await fh.close() }
}

function powershellProgram(): string {
  const root = (process.env.SystemRoot || 'C:\\Windows').trim()
  const absolute = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(absolute) ? absolute : 'powershell.exe'
}

/** PowerShell 单引号字符串字面量转义 */
function psQuote(s: string): string {
  return "'" + s.replace(/'/g, "''") + "'"
}

/**
 * 用一个短命的 PowerShell 启动器，通过 Start-Process 拉起真正干活的进程。
 * 不能直接 spawn + detached：Windows 上 detached 的 powershell 会立即以 0 退出、脚本不执行
 * （表现为应用退出后什么都没发生）；非 detached 的子进程又会随 Electron 退出被一起结束。
 * 经 Start-Process 拉起的安装器不是本进程的直接子进程，应用退出后仍能继续完成安装与重启。
 * elevate=true 时带 -Verb RunAs 走 UAC 提权（用户取消时启动器以非 0 退出并带回系统错误文案）。
 * resolve true 表示启动器成功执行（Start-Process 已受理）；失败带错误文案。
 */
export function launchViaStartProcess(exe: string, argLine: string, opts?: { elevate?: boolean }): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    const command = `Start-Process -FilePath ${psQuote(exe)}${argLine ? ` -ArgumentList ${psQuote(argLine)}` : ''}${opts?.elevate ? ' -Verb RunAs' : ''} -WindowStyle Hidden`
    const launcher = spawn(powershellProgram(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    const chunks: Buffer[] = []
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const finish = (ok: boolean, error?: string) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ ok, error })
    }
    launcher.stderr?.on('data', (d: Buffer) => { if (chunks.length < 20) chunks.push(Buffer.from(d)) })
    launcher.on('error', err => finish(false, err.message))
    launcher.on('exit', code => {
      if (code === 0) return finish(true)
      // 中文 Windows 的 PowerShell 报错是 GBK 编码，直接按 UTF-8 读会乱码
      let text = ''
      try { text = new TextDecoder('gbk').decode(Buffer.concat(chunks)).trim() } catch { text = Buffer.concat(chunks).toString('utf8').trim() }
      finish(false, text || `exit code ${code}`)
    })
    timer = setTimeout(() => {
      try { launcher.kill() } catch { /* 已退出则忽略 */ }
      finish(false, 'launcher timeout')
    }, 15_000)
  })
}

/** 目标目录是否可直接写入（写一个探针文件再删掉）；Program Files 等受保护目录返回 false */
async function canWriteDir(dir: string): Promise<boolean> {
  const probe = join(dir, `.gewudb-write-probe-${process.pid}`)
  try {
    await writeFile(probe, '')
    await unlink(probe)
    return true
  } catch {
    await unlink(probe).catch(() => {})
    return false
  }
}

/** 读取 exe 的 FileVersion（如 1.0.4.0）；读不到返回空串（不阻塞更新） */
function readExeFileVersion(path: string): Promise<string> {
  return new Promise(resolve => {
    const command = `(Get-Item -LiteralPath ${psQuote(path)}).VersionInfo.FileVersion`
    const ps = spawn(powershellProgram(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const chunks: Buffer[] = []
    let done = false
    let timer: NodeJS.Timeout | null = null
    const finish = (v: string) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(v)
    }
    ps.stdout?.on('data', (d: Buffer) => { if (chunks.length < 10) chunks.push(Buffer.from(d)) })
    ps.on('error', () => finish(''))
    ps.on('exit', () => finish(Buffer.concat(chunks).toString('utf8').trim()))
    timer = setTimeout(() => {
      try { ps.kill() } catch { /* 已退出则忽略 */ }
      finish('')
    }, 10_000)
  })
}

/** 从 FileVersion 文本里提取 x.y.z（electron-builder 写成 1.0.4.0，可能带附加文本） */
function shortVersion(v: string): string {
  const m = String(v || '').match(/\d+\.\d+\.\d+/)
  return m ? m[0] : ''
}

/** 系统 UAC 取消/拒绝的报错文案（中文系统为 GBK 解码后的“取消”，英文系统为 canceled/cancelled） */
/** 流式计算文件 SHA-256（安装包约 100MB，不能整读进内存） */
function sha256OfFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk as Buffer))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

const ELEVATION_DENIED_RE = /取消|canceled|cancelled/i

/** NSIS 静默升级参数：静默安装 + 标记为升级（跳过向导/不删数据/自动结束旧进程）+ 安装完成后自动重启应用 */
const NSIS_UPDATE_ARGS = '/S --updated --force-run'

/**
 * 安装更新包并让应用退出，由 NSIS 安装器完成覆盖安装与重启。
 * 成功时本函数返回后主进程很快 app.exit(0)；失败则抛错（应用继续运行）。
 */
export async function installUpdate(path: string, expectedVersion?: string, expectedSha256?: string): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(bi('应用内更新目前仅支持 Windows', 'In-app update is only supported on Windows'))
  }
  if (!app.isPackaged) {
    throw new Error(bi('开发模式不支持应用内更新，请用打包后的应用测试', 'In-app update requires a packaged build'))
  }

  await assertInstaller(path)

  // 安装前再验一次 SHA-256：下载完成到点击安装之间文件可能被替换（或重启恢复的是旧记录），
  // 只在下载时验不够。清单没配 sha256 时跳过（兼容旧清单），配了就必须一致才执行。
  const expectedHash = (expectedSha256 || '').trim().toLowerCase()
  if (expectedHash) {
    const actualHash = await sha256OfFile(path)
    if (actualHash !== expectedHash) {
      log.error('update:install', `sha256 mismatch: actual=${actualHash} expected=${expectedHash} path=${path}`)
      throw new Error(bi('安装包完整性校验失败（SHA-256 不一致），更新已中止。请重新下载或手动下载安装。', 'Installer integrity check failed (SHA-256 mismatch); update aborted. Please download again.'))
    }
  }

  // 清单版本必须与安装包自身的 FileVersion 对得上：发布时先写了清单、安装包却还是旧版本时，
  // 装完重启仍是旧版、再次检查又提示可更新 → 死循环。这里直接拦下并说明原因。
  const expected = shortVersion(String(expectedVersion || ''))
  if (expected) {
    const actual = shortVersion(await readExeFileVersion(path))
    if (actual && compareVersion(actual, expected) < 0) {
      log.error('update:install', `package version mismatch: exe=${actual} manifest=${expected} path=${path}`)
      throw new Error(bi(
        `下载到的安装包是 v${actual}，与清单声明的 v${expected} 不一致，更新已中止。发布者可能尚未上传新版本安装包，请稍后重试或手动下载。`,
        `The downloaded package is v${actual} but the manifest declares v${expected}; update aborted. The release asset may not be uploaded yet — retry later or download manually.`
      ))
    }
  }

  // 当前安装目录：per-user 默认在 %LOCALAPPDATA%\Programs\GewuDB（可写，免 UAC）；
  // per-machine 在 Program Files（普通权限不可写，需要 UAC 提权启动安装器）。
  const installDir = dirname(process.execPath)
  const elevate = !(await canWriteDir(installDir))
  const launch = await launchViaStartProcess(path, NSIS_UPDATE_ARGS, { elevate })
  if (!launch.ok) {
    log.error('update:install', `failed to start installer: ${launch.error || 'unknown'}`)
    if (elevate && ELEVATION_DENIED_RE.test(launch.error || '')) {
      throw new Error(bi('更新安装目录需要管理员权限，已取消授权，更新未执行。请重试并在系统提示框中选择「是」。', 'Updating this install directory needs administrator rights; authorization was canceled. Retry and choose Yes in the prompt.'))
    }
    throw new Error(bi(`无法启动安装程序：${launch.error || '未知错误'}`, `Failed to start installer: ${launch.error || 'unknown error'}`))
  }

  log.info('update:install', `installer launched: ${path} args="${NSIS_UPDATE_ARGS}" elevate=${elevate}`)
  // 给渲染层一点时间显示「正在安装」，随后退出：安装器（--updated）会等待/结束旧进程，安装完自动重启
  setTimeout(() => app.exit(0), 600)
}
