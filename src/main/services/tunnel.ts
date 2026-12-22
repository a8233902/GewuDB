import { log } from './log'
import type { ConnectConfig } from 'ssh2' // P2-1：类型静态、ssh2 本体在 openTunnel 内动态 import，启动不加载
import { createServer } from 'node:net'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { configDir } from './paths'
import { sshHostKeyDecision } from '../../shared/security'
import type { ConnectionConfig } from '../../shared/types'
import { bi } from '../../shared/i18n'

export interface Tunnel {
  /** 本地监听端口，数据库客户端连它就等于连到远端目标 */
  localPort: number
  close(): void
}

type SshCfg = NonNullable<ConnectionConfig['ssh']>

/**
 * 建立 SSH 本地端口转发（等价于 ssh -L）。
 * 仅监听 127.0.0.1 的随机端口，隧道关闭后立即释放。
 */
function knownHostsFile(): string { return join(configDir(), 'ssh-known-hosts.json') }
function readKnownHosts(): Record<string, string> {
  try {
    const v = JSON.parse(readFileSync(knownHostsFile(), 'utf8'))
    return v && typeof v === 'object' ? v : {}
  } catch { return {} }
}
function recordKnownHost(key: string, fingerprint: string): void {
  const all = readKnownHosts()
  all[key] = fingerprint
  mkdirSync(configDir(), { recursive: true })
  const tmp = `${knownHostsFile()}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
  renameSync(tmp, knownHostsFile())
}

export async function openTunnel(ssh: SshCfg, targetHost: string, targetPort: number): Promise<Tunnel> {
  const ssh2: any = await import('ssh2')
  const Client = ssh2.Client || ssh2.default?.Client
  const client = new Client()
  let hostKeyError = ''
  const config: ConnectConfig = {
    host: ssh.host,
    port: ssh.port || 22,
    username: ssh.user,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
    // H7 SSH 主机指纹 TOFU：首次记录，后续不一致硬失败（防中间人）
    hostVerifier: (key: Buffer) => {
      const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
      const id = `${ssh.host}:${ssh.port || 22}`
      const stored = readKnownHosts()[id]
      const decision = sshHostKeyDecision(stored, fingerprint)
      if (decision === 'reject') {
        hostKeyError = bi(
          `SSH 主机指纹已变化，已拒绝连接。期望 ${stored}，实际 ${fingerprint}。若服务器确实重装，请删除配置目录 ssh-known-hosts.json 中该主机记录后重试`,
          `SSH host key changed; connection refused. Expected ${stored}, got ${fingerprint}. If the server was rebuilt, remove its entry from ssh-known-hosts.json and retry`
        )
        return false
      }
      if (decision === 'record') {
        try { recordKnownHost(id, fingerprint) } catch (e) { log.warn('tunnel', e) }
      }
      return true
    }
  }
  if (ssh.privateKeyPath) {
    try {
      config.privateKey = readFileSync(ssh.privateKeyPath)
    } catch (e: any) {
      throw new Error(bi(`无法读取私钥文件：${e?.message || e}`, `Cannot read private key file: ${e?.message || e}`))
    }
    if (ssh.passphrase) config.passphrase = ssh.passphrase
  } else {
    config.password = ssh.password
  }

  await new Promise<void>((resolve, reject) => {
    client.once('ready', () => resolve())
    client.once('error', (e: any) => reject(new Error(hostKeyError || bi(`SSH 连接失败：${e?.message || e}`, `SSH connection failed: ${e?.message || e}`))))
    try { client.connect(config) } catch (e: any) { reject(e) }
  })

  const server = createServer(socket => {
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err: Error | undefined, stream: any) => {
      if (err) { socket.destroy(); return }
      socket.on('error', () => stream.close())
      stream.on('error', () => socket.destroy())
      socket.pipe(stream).pipe(socket)
      socket.on('close', () => stream.close())
      stream.on('close', () => socket.destroy())
    })
  })

  const localPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })

  return {
    localPort,
    close: () => {
      try { server.close() } catch (e) { log.warn('tunnel', e); /* ignore */ }
      try { client.end() } catch (e) { log.warn('tunnel', e); /* ignore */ }
    }
  }
}

/** 把 mongodb:// 连接串里的主机端口替换为隧道入口 */
export function rewriteMongoUri(uri: string, host: string, port: number): string {
  try {
    const u = new URL(uri)
    u.host = `${host}:${port}`
    return u.toString()
  } catch (e) { log.warn('tunnel', e);
    return `mongodb://${host}:${port}`
  }
}

/** 计算隧道应转发到的目标主机与端口 */
export function tunnelTarget(cfg: ConnectionConfig): { host: string; port: number } {
  const defaultPort: Record<string, number> = { mysql: 3306, mariadb: 3306, mssql: 1433, mongodb: 27017 }
  if (cfg.type === 'mongodb' && cfg.host.includes('://')) {
    try {
      const u = new URL(cfg.host)
      return { host: u.hostname, port: Number(u.port || cfg.port || 27017) }
    } catch (e) { log.warn('tunnel', e); /* 落到默认端口 */ }
  }
  return { host: cfg.host, port: cfg.port || defaultPort[cfg.type] || 3306 }
}
