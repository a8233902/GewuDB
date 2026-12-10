import { log } from './log'
import { Client, type ConnectConfig } from 'ssh2'
import { createServer } from 'node:net'
import { readFileSync } from 'node:fs'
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
export async function openTunnel(ssh: SshCfg, targetHost: string, targetPort: number): Promise<Tunnel> {
  const client = new Client()
  const config: ConnectConfig = {
    host: ssh.host,
    port: ssh.port || 22,
    username: ssh.user,
    readyTimeout: 20000,
    keepaliveInterval: 15000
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
    client.once('error', (e: any) => reject(new Error(bi(`SSH 连接失败：${e?.message || e}`, `SSH connection failed: ${e?.message || e}`))))
    try { client.connect(config) } catch (e: any) { reject(e) }
  })

  const server = createServer(socket => {
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err: Error | undefined, stream) => {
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
