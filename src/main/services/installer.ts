import { app } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open as fsOpen, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { bi } from '../../shared/i18n'
import { portableDir } from './portable'
import { log } from './log'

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
 * PowerShell 助手：等父进程退出 → 备份 → 替换 → 重启 → 清理。
 * 每步写 helper.log（留在 staging，失败时可查）；失败一律回滚并尽量拉起旧 exe，
 * 不会让用户点了「重启并更新」后只剩一个关掉的应用。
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
$Log = Join-Path -Path $StagingDir -ChildPath 'helper.log'
function Write-Log {
  param([string]$Msg)
  Add-Content -LiteralPath $Log -Value ("{0} {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $Msg) -ErrorAction SilentlyContinue
}
Write-Log "helper started; parent=$ParentProcessId target=$TargetExe"

try { Wait-Process -Id $ParentProcessId -Timeout 120 -ErrorAction SilentlyContinue } catch {}
Write-Log 'parent process exited or wait timed out'

function Restore-Backup {
  if (-not (Test-Path -LiteralPath $TargetExe) -and (Test-Path -LiteralPath $BackupExe)) {
    try { Copy-Item -LiteralPath $BackupExe -Destination $TargetExe -Force; Write-Log 'restored backup' } catch { Write-Log ("restore failed: " + $_.Exception.Message) }
  }
}

$installed = $false
for ($attempt = 0; $attempt -lt 300; $attempt++) {
  try {
    if (Test-Path -LiteralPath $TargetExe) {
      if (Test-Path -LiteralPath $BackupExe) { Remove-Item -LiteralPath $BackupExe -Force }
      Move-Item -LiteralPath $TargetExe -Destination $BackupExe -Force
    }
    if (-not (Test-Path -LiteralPath $BackupExe)) { throw 'Could not back up the running executable.' }
    Move-Item -LiteralPath $SourceExe -Destination $TargetExe -Force
    $installed = $true
    Write-Log ("replaced exe on attempt " + $attempt)
    break
  } catch {
    if ($attempt % 10 -eq 0) { Write-Log ("attempt " + $attempt + " failed: " + $_.Exception.Message) }
    Restore-Backup
    Start-Sleep -Milliseconds 500
  }
}

if (-not $installed) {
  Write-Log 'install failed after retries; restarting old exe'
  Restore-Backup
  try { Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe) } catch { Write-Log ("restart old exe failed: " + $_.Exception.Message) }
  exit 2
}

try {
  Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe)
  Write-Log 'restarted new exe'
} catch {
  Write-Log ("restart failed: " + $_.Exception.Message)
  try {
    if (Test-Path -LiteralPath $TargetExe) { Remove-Item -LiteralPath $TargetExe -Force }
    if (Test-Path -LiteralPath $BackupExe) { Move-Item -LiteralPath $BackupExe -Destination $TargetExe -Force }
    Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe)
    Write-Log 'rolled back and restarted old exe'
  } catch { Write-Log ("rollback failed: " + $_.Exception.Message) }
  exit 1
}
Remove-Item -LiteralPath $BackupExe -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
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

/** 按 Windows 命令行规则给单个参数加引号，含空格的路径不会被拆开 */
function quoteWinArg(s: string): string {
  if (s && !/[\s"]/.test(s)) return s
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
}

/** PowerShell 单引号字符串字面量转义 */
function psQuote(s: string): string {
  return "'" + s.replace(/'/g, "''") + "'"
}

async function waitFor(check: () => boolean, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise(r => setTimeout(r, intervalMs))
  }
  return check()
}

/**
 * 用一个短命的 PowerShell 启动器，通过 Start-Process 拉起真正干活的进程。
 * 不能直接 spawn + detached：Windows 上 detached 的 powershell 会立即以 0 退出、脚本不执行
 * （表现为应用退出后什么都没发生）；非 detached 的子进程又会随 Electron 退出被一起结束。
 * 经 Start-Process 拉起的进程不是本进程的直接子进程，应用退出后仍能继续完成替换与重启。
 * resolve true 表示启动器成功执行（Start-Process 已受理）；失败带错误文案。
 */
export function launchViaStartProcess(exe: string, argLine: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    const command = `Start-Process -FilePath ${psQuote(exe)}${argLine ? ` -ArgumentList ${psQuote(argLine)}` : ''} -WindowStyle Hidden`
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
    const launch = await launchViaStartProcess(path, '/S')
    if (!launch.ok) {
      log.error('update:install', `failed to start installer: ${launch.error || 'unknown'}`)
      throw new Error(bi(`无法启动安装程序：${launch.error || '未知错误'}`, `Failed to start installer: ${launch.error || 'unknown error'}`))
    }
    log.info('update:install', `installer launched: ${path}`)
    setTimeout(() => app.exit(0), 800)
    return
  }

  const dir = dirname(target.exePath)
  const id = `${process.pid}-${Date.now()}`
  const staging = join(dir, `.gewudb-update-${id}`)
  const stagedExe = join(staging, 'GewuDB.exe.new')
  const script = join(staging, 'apply-update.ps1')
  const backup = join(dir, `.GewuDB-${id}.old.exe`)
  const helperLog = join(staging, 'helper.log')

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

  const helperArgs = [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', script,
    '-ParentProcessId', String(process.pid),
    '-SourceExe', stagedExe,
    '-TargetExe', target.exePath,
    '-BackupExe', backup,
    '-StagingDir', staging
  ].map(quoteWinArg).join(' ')

  const launch = await launchViaStartProcess(powershellProgram(), helperArgs)
  if (!launch.ok) {
    log.error('update:install', `helper launcher failed: ${launch.error || 'unknown'}`)
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw new Error(bi(`无法启动更新助手：${launch.error || '未知错误'}`, `Failed to start update helper: ${launch.error || 'unknown error'}`))
  }
  log.info('update:install', `helper launched target=${target.exePath} staging=${staging}`)

  // 等助手真正跑起来（写出 helper.log，随后进入等待本进程退出）再退出自身：
  // 否则助手启动失败时应用白关一次、更新却没发生；app.exit 不走 before-quit，避免保存对话框卡住助手。
  const ready = await waitFor(() => existsSync(helperLog), 15_000, 150)
  if (!ready) {
    log.error('update:install', `helper did not start within 15s; abort update (staging=${staging})`)
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw new Error(bi('更新助手启动超时，请重试或手动下载安装包', 'Update helper did not start in time. Retry or download the installer manually.'))
  }
  log.info('update:install', 'helper ready; exiting app for helper to replace exe')
  setTimeout(() => app.exit(0), 300)
}
