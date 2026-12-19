/**
 * sql.js / ssh2 官方包不带 TypeScript 类型声明，这里按本项目实际用到的
 * API 面补最小但真实的类型（而不是 `declare module 'x'` 的 any 兜底），
 * 使 `npm run typecheck` 能清零且后续误用能被编译器拦住。
 * 若将来引入 @types/sql.js / @types/ssh2，删除本文件对应段落即可。
 */

declare module 'sql.js' {
  /** sql.js 单元格值：数字 / 字符串 / 二进制 / NULL */
  export type SqlValue = number | string | Uint8Array | null

  export interface Statement {
    bind(values?: SqlValue[] | Record<string, SqlValue>): boolean
    step(): boolean
    get(params?: SqlValue[] | Record<string, SqlValue>): SqlValue[]
    getAsObject(params?: SqlValue[] | Record<string, SqlValue>): Record<string, SqlValue>
    getColumnNames(): string[]
    reset(): void
    free(): boolean
  }

  export interface Database {
    run(sql: string, params?: SqlValue[]): Database
    exec(sql: string, params?: SqlValue[]): Array<{ columns: string[]; values: SqlValue[][] }>
    prepare(sql: string, params?: SqlValue[]): Statement
    export(): Uint8Array
    getRowsModified(): number
    close(): void
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Buffer | null) => Database
  }

  export interface SqlJsConfig {
    locateFile?: (file: string, scriptDirectory: string) => string
    wasmBinary?: ArrayBuffer
  }

  const initSqlJs: (config?: SqlJsConfig) => Promise<SqlJsStatic>
  export default initSqlJs
}

declare module 'ssh2' {
  import type { Duplex } from 'node:stream'
  import { EventEmitter } from 'node:events'

  export interface ConnectConfig {
    host?: string
    port?: number
    username?: string
    password?: string
    privateKey?: Buffer | string
    passphrase?: string
    readyTimeout?: number
    keepaliveInterval?: number
    keepaliveCountMax?: number
    /** 主机指纹校验（返回 false 拒绝连接）；当前 tunnel.ts 未设置，见测试报告 H7 */
    hostVerifier?: (key: Buffer) => boolean
    algorithms?: Record<string, string[]>
    debug?: (message: string) => void
  }

  /** forwardOut 返回的双工通道流 */
  export interface ClientChannel extends Duplex {
    close(): void
    exit(code: number): void
  }

  export class Client extends EventEmitter {
    connect(config: ConnectConfig): this
    forwardOut(
      srcIP: string,
      srcPort: number,
      dstIP: string,
      dstPort: number,
      callback: (err: Error | undefined, stream: ClientChannel) => void
    ): void
    end(): void
    destroy(): void
  }
}
