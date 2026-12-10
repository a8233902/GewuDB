import { log } from './log'
import { createServer, type Socket } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { ConnectionConfig } from '../../shared/types'
import { bi } from '../../shared/i18n'

export interface HttpTunnel {
  localPort: number
  close(): void
}

type HttpCfg = NonNullable<ConnectionConfig['http']>

/**
 * HTTP 隧道（HTTP CONNECT 代理）。
 *
 * 很多企业网络只放行 80/443，数据库端口被封。这里在本机开一个随机端口，
 * 每来一个连接就用 HTTP CONNECT 向代理申请到「目标库 host:port」的原始 TCP 通道，
 * 之后双向 pipe。适配器只需要连 127.0.0.1:localPort，与 SSH 隧道同一套改写逻辑。
 */
export async function openHttpTunnel(cfg: HttpCfg, targetHost: string, targetPort: number): Promise<HttpTunnel> {
  const raw = (cfg.url || '').trim()
  if (!raw) throw new Error(bi('请填写 HTTP 代理地址', 'HTTP proxy URL is required'))
  const withProto = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  let u: URL
  try { u = new URL(withProto) } catch (e) { log.warn('httpTunnel', e); throw new Error(bi(`HTTP 代理地址无效：${raw}`, `Invalid HTTP proxy URL: ${raw}`)) }

  const isHttps = u.protocol === 'https:'
  const proxyPort = Number(u.port || (isHttps ? 443 : 80))
  const authUser = cfg.user || decodeURIComponent(u.username || '')
  const authPass = cfg.password || decodeURIComponent(u.password || '')
  const auth = authUser ? 'Basic ' + Buffer.from(`${authUser}:${authPass}`).toString('base64') : undefined
  const doRequest = isHttps ? httpsRequest : httpRequest

  const sockets = new Set<Socket>()
  const server = createServer(client => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => { /* 客户端断开 */ })

    const req = doRequest({
      host: u.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { Host: `${targetHost}:${targetPort}`, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
      timeout: 20000
    })

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        client.end()
        return
      }
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => { /* 隧道断开 */ })
      client.pipe(socket)
      socket.pipe(client)
    })
    req.on('timeout', () => { req.destroy(new Error(bi('HTTP 代理连接超时', 'HTTP proxy timed out'))) })
    req.on('error', () => { try { client.destroy() } catch (e) { log.warn('httpTunnel', e); /* ignore */ } })
    req.end()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error(bi('HTTP 隧道启动失败', 'Failed to start HTTP tunnel'))

  return {
    localPort: addr.port,
    close() {
      for (const s of sockets) { try { s.destroy() } catch (e) { log.warn('httpTunnel', e); /* ignore */ } }
      sockets.clear()
      try { server.close() } catch (e) { log.warn('httpTunnel', e); /* ignore */ }
    }
  }
}
