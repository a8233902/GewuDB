import { app } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open as fsOpen, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { bi } from '../../shared/i18n'
import { portableDir } from './portable'

/**
 * 更新包安装（用户点击「重启并更新」后触发，参考 dbx 的 portable 自替换助手）：
 * - portable 单文件：electron-builder 把用户双击的 exe 路径放进 PORTABLE_EXECUTABLE_FILE，
 *   程序体解压在 %TEMP%，所以必须替换“那个 exe”，不能替换 process.execPath；
 * - 绿色目录版：exe 同级带 gewudb.portable 标记，直接替换 process.execPath；
 * - NSIS 安装包：静默安装 /S，由安装器接管退出与重启；
 * - 替换脚本在各 exe 同目录运行，等本进程退出 → 备份 → 替换 → 重启 → 清理，失败回滚。
 *
 * 安全边界：只接受 Windows + 已打包应用；包体必须是大于 1MB 的 PE（MZ 头）；
 * 开发模式不会替换 electron.exe，只报明确错误。
 */

/**
 * PowerShell 助手：先自删脚本，再等父进程退出；每步失败都回滚旧 exe。
 * 参数全部走 -File 传参，不拼进脚本文本。
 */
const HELPER_SCRIPT = String.raw`param(
  [Parameter(Mandatory = $true)][int]$ParentProcessId,
  [Parameter(Mandatory = $true)][string]$SourceExe,
  [Parameter(Mandatory = $true)][string]$TargetExe,
  [Parameter(Mandatory = $true)][string]$BackupExe,
  [Parameter(Mandatory = $true)][string]$StagingDir
)
$ErrorActionPreference = 'Stop'
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
try { Wait-Process -Id $ParentProcessId -Timeout 120 -ErrorAction SilentlyContinue } catch {}

function Restore-Backup {
  if (-not (Test-Path -LiteralPath $TargetExe) -and (Test-Path -LiteralPath $BackupExe)) {
    try { Copy-Item -LiteralPath $BackupExe -Destination $TargetExe -Force } catch {}
  }
}

$installed = $false
for ($attempt = 0; $attempt -lt 120; $attempt++) {
  try {
    if (Test-Path -LiteralPath $TargetExe) {
      if (Test-Path -LiteralPath $BackupExe) { Remove-Item -LiteralPath $BackupExe -Force }
      Move-Item -LiteralPath $TargetExe -Destination $BackupExe -Force
    }
    if (-not (Test-Path -LiteralPath $BackupExe)) { throw 'Could not back up the running executable.' }
    Move-Item -LiteralPath $SourceExe -Destination $TargetExe -Force
    $installed = $true
    break
  } catch {
    Restore-Backup
    Start-Sleep -Milliseconds 500
  }
}
if (-not $installed) { Restore-Backup; exit 1 }

try {
  Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe)
} catch {
  try {
    if (Test-Path -LiteralPath $TargetExe) { Remove-Item -LiteralPath $TargetExe -Force }
    if (Test-Path -LiteralPath $BackupExe) { Move-Item -LiteralPath $BackupExe -Destination $TargetExe -Force }
    Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe)
  } catch {}
  exit 1
}
Remove-Item -LiteralPath $BackupExe -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
exit 0
`

/** 本次安装要替换的 exe 与安装方式；开发模式返回 null */
export function installTarget(): { exePath: string; portable: boolean } | null {
  if (!app.isPackaged) return null
  // portable 单文件：用户实际双击的 exe 在 PORTABLE_EXECUTABLE_FILE，process.execPath 是 %TEMP% 解压副本
  const file = (process.env.PORTABLE_EXECUTABLE_FILE || '').trim()
  if (file) return { exePath: file, portable: true }
  if (portableDir()) return { exePath: process.execPath, portable: true }
  return { exePath: process.execPath, portable: false }
}

/** 安装包基础校验：存在、足够大、Windows PE 头；避免把错误页/HTML 当安装包替换掉 */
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

/**
 * 安装更新包并让应用退出，由助手进程完成替换与重启。
 * 成功时本函数返回后主进程立即 app.exit(0)；失败则抛错（应用继续运行）。
 */
export async function installUpdate(path: string): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(bi('应用内更新目前仅支持 Windows', 'In-app update is only supported on Windows'))
  }
  const target = installTarget()
  if (!target) {
    throw new Error(bi('开发模式不支持应用内更新，请用打包后的应用测试', 'In-app update requires a packaged build'))
  }

  await assertInstaller(path)

  // NSIS 安装包：交给安装器静默安装；安装器完成后自行重启应用
  if (!target.portable && /setup|installer/i.test(basename(path))) {
    const installer = spawn(path, ['/S'], { windowsHide: true, detached: true, stdio: 'ignore' })
    installer.unref()
    setTimeout(() => app.exit(0), 300)
    return
  }

  const dir = dirname(target.exePath)
  const id = `${process.pid}-${Date.now()}`
  const staging = join(dir, `.gewudb-update-${id}`)
  const stagedExe = join(staging, 'GewuDB.exe.new')
  const script = join(staging, 'apply-update.ps1')
  const backup = join(dir, `.GewuDB-${id}.old.exe`)

  try {
    await mkdir(staging, { recursive: true })
    // 先复制到目标同盘：PowerShell 的 Move-Item 跨卷不可靠
    await copyFile(path, stagedExe)
    await writeFile(script, HELPER_SCRIPT, 'utf8')
    // 写权限探测：Program Files 等目录不可写时提前报错，不要等到助手静默失败
    const probe = join(dir, `.gewudb-update-${id}.probe`)
    await writeFile(probe, '')
    await unlink(probe)
  } catch (e: any) {
    throw new Error(bi(`无法写入程序目录，更新取消：${e?.message || e}`, `Cannot write next to the executable; update aborted: ${e?.message || e}`))
  }

  const child = spawn(powershellProgram(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-ParentProcessId', String(process.pid),
    '-SourceExe', stagedExe,
    '-TargetExe', target.exePath,
    '-BackupExe', backup,
    '-StagingDir', staging
  ], { windowsHide: true, detached: true, stdio: 'ignore' })
  child.unref()

  // 给助手一点时间进入等待状态，再退出自身；app.exit 不走 before-quit，避免保存对话框卡住助手
  setTimeout(() => app.exit(0), 300)
}
