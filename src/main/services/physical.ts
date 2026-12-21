import { log } from './log'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tempDir } from './paths'
import { redactSecrets } from '../../shared/security'
import { join, dirname } from 'node:path'
import type { ConnectionConfig } from '../../shared/types'
import { bi } from '../../shared/i18n'

/** 本机原生备份工具探测结果 */
export interface ToolStatus {
  mysqldump: boolean
  mongodump: boolean
  sqlcmd: boolean
  pgdump: boolean
  paths: Record<string, string>
}

function runCapture(cmd: string, args: string[], timeoutMs = 8000): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    let out = ''
    let done = false
    const p = spawn(cmd, args, { windowsHide: true })
    const timer = setTimeout(() => { if (!done) { done = true; try { p.kill() } catch (e) { log.warn('physical', e); /* ignore */ } resolve({ code: -1, out }) } }, timeoutMs)
    p.stdout?.on('data', d => { out += String(d) })
    p.stderr?.on('data', d => { out += String(d) })
    p.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve({ code: -1, out }) } })
    p.on('close', code => { if (!done) { done = true; clearTimeout(timer); resolve({ code: code ?? 0, out }) } })
  })
}

/** 在 PATH 里找可执行文件（Windows 用 where，其它平台用 which） */
async function which(name: string): Promise<string> {
  const isWin = process.platform === 'win32'
  const r = await runCapture(isWin ? 'where' : 'which', [name])
  if (r.code !== 0) return ''
  return r.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || ''
}

/** 探测本机是否装了 mysqldump / mongodump / sqlcmd / pg_dump */
export async function detectTools(): Promise<ToolStatus> {
  const [mysqldump, mongodump, sqlcmd, pgdump] = await Promise.all([
    which('mysqldump'), which('mongodump'), which('sqlcmd'), which('pg_dump')
  ])
  return {
    mysqldump: !!mysqldump, mongodump: !!mongodump, sqlcmd: !!sqlcmd, pgdump: !!pgdump,
    paths: { mysqldump, mongodump, sqlcmd, pgdump }
  }
}

export interface PhysicalResult {
  ok: boolean
  message: string
  filePath?: string
  /** SQL Server BACKUP 是写在服务器上，这里回传服务端路径 */
  serverPath?: boolean
  command?: string
}

function runToFile(cmd: string, args: string[], outFile: string, env: Record<string, string>, timeoutMs = 30 * 60 * 1000): Promise<PhysicalResult> {
  return new Promise(resolve => {
    mkdirSync(dirname(outFile), { recursive: true })
    const p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, ...env } })
    let err = ''
    const timer = setTimeout(() => { try { p.kill() } catch (e) { log.warn('physical', e); /* ignore */ } }, timeoutMs)
    p.stderr?.on('data', d => { err += String(d) })
    p.on('error', e => { clearTimeout(timer); resolve({ ok: false, message: String(e?.message || e) }) })
    p.on('close', code => {
      clearTimeout(timer)
      if (code === 0) {
        const size = existsSync(outFile) ? statSync(outFile).size : 0
        resolve({ ok: true, message: bi(`物理备份完成（${(size / 1024 / 1024).toFixed(2)} MB）`, `Physical backup done (${(size / 1024 / 1024).toFixed(2)} MB)`), filePath: outFile, command: redactSecrets(`${cmd} ${args.join(' ')}`) })
      } else {
        resolve({ ok: false, message: redactSecrets(err || `exit code ${code}`).slice(0, 600), command: redactSecrets(`${cmd} ${args.join(' ')}`) })
      }
    })
  })
}

/**
 * 物理备份：
 * - MySQL/MariaDB：mysqldump（--single-transaction --routines --events --triggers）
 * - PostgreSQL：pg_dump -Fc
 * - MongoDB：mongodump --archive
 * - SQL Server：BACKUP DATABASE ... TO DISK（文件落在服务器侧，需要服务端可写路径）
 */
export async function physicalBackup(cfg: ConnectionConfig, db: string, outFile: string, serverPath?: string): Promise<PhysicalResult> {
  const tools = await detectTools()

  if (cfg.type === 'mysql' || cfg.type === 'mariadb') {
    if (!tools.paths.mysqldump) return { ok: false, message: bi('未找到 mysqldump，请安装 MySQL 客户端并加入 PATH', 'mysqldump not found; install MySQL client tools and add them to PATH') }
    const args = [
      `--host=${cfg.host}`, `--port=${cfg.port || 3306}`, `--user=${cfg.user}`,
      '--single-transaction', '--routines', '--events', '--triggers',
      '--default-character-set=utf8mb4', '--result-file=' + outFile, db
    ]
    return runToFile(tools.paths.mysqldump, args, outFile, { MYSQL_PWD: cfg.password || '' })
  }

  if (cfg.type === 'postgres') {
    if (!tools.paths.pgdump) return { ok: false, message: bi('未找到 pg_dump，请安装 PostgreSQL 客户端并加入 PATH', 'pg_dump not found') }
    const args = ['-h', cfg.host, '-p', String(cfg.port || 5432), '-U', cfg.user, '-Fc', '-f', outFile, db]
    return runToFile(tools.paths.pgdump, args, outFile, { PGPASSWORD: cfg.password || '' })
  }

  if (cfg.type === 'mongodb') {
    if (!tools.paths.mongodump) return { ok: false, message: bi('未找到 mongodump，请安装 MongoDB Database Tools 并加入 PATH', 'mongodump not found') }
    const uri = cfg.host.includes('://')
      ? cfg.host
      : `mongodb://${encodeURIComponent(cfg.user || '')}:${encodeURIComponent(cfg.password || '')}@${cfg.host}:${cfg.port || 27017}`
    // H8：URI（含口令）只进 0600 临时配置文件，不进进程参数；用完即删
    mkdirSync(tempDir(), { recursive: true })
    const cfgFile = join(tempDir(), `mongodump-${randomUUID()}.yaml`)
    writeFileSync(cfgFile, `uri: '${uri.replace(/'/g, "''")}'\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      const args = ['--config', cfgFile, '--db', db, '--archive=' + outFile, '--gzip']
      return await runToFile(tools.paths.mongodump, args, outFile, {})
    } finally {
      try { unlinkSync(cfgFile) } catch { /* ignore */ }
    }
  }

  if (cfg.type === 'mssql') {
    if (!tools.paths.sqlcmd) return { ok: false, message: bi('未找到 sqlcmd，请安装 SQL Server 命令行工具并加入 PATH', 'sqlcmd not found') }
    const target = serverPath?.trim()
    if (!target) return { ok: false, message: bi('SQL Server 物理备份的文件写在服务器上，请填写服务端可写路径（如 D:\\backup\\demo.bak）', 'SQL Server BACKUP writes on the server; provide a server-side writable path') }
    const q = `BACKUP DATABASE [${db.replace(/]/g, ']]')}] TO DISK = N'${target.replace(/'/g, "''")}' WITH INIT, COMPRESSION, CHECKSUM`
    return new Promise(resolve => {
      const p = spawn(tools.paths.sqlcmd, ['-S', cfg.host, '-U', cfg.user, '-d', 'master', '-b', '-Q', q], { windowsHide: true, env: { ...process.env, SQLCMDPASSWORD: cfg.password || '' } })
      let out = ''
      p.stdout?.on('data', d => { out += String(d) })
      p.stderr?.on('data', d => { out += String(d) })
      p.on('error', e => resolve({ ok: false, message: String(e?.message || e) }))
      p.on('close', code => resolve(code === 0
        ? { ok: true, message: bi(`已在服务器生成备份：${target}`, `Backup created on server: ${target}`), filePath: target, serverPath: true, command: `sqlcmd -Q "${q}"` }
        : { ok: false, message: redactSecrets(out).slice(0, 600), command: `sqlcmd -Q "${q}"` }))
    })
  }

  return { ok: false, message: bi('该数据库类型不支持物理备份', 'Physical backup is not supported for this database type') }
}
