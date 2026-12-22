import type { ConnectionConfig, DbType } from '../../shared/types'
import { bi } from '../../shared/i18n'
import { BaseAdapter, type AdapterOptions } from './base'

/**
 * P2-1 驱动懒加载：旧版静态 import 全部适配器，启动即加载
 * mysql2/mssql/mongodb/pg/redis/sql.js/ssh2（560–674ms），
 * 哪怕用户只用一种库。现在按连接类型动态 import 对应适配器模块，
 * 驱动只在首次真正连接该类型时加载；electron-vite 主进程构建
 * externalizeDepsPlugin 把驱动包留作外部 require，动态 import 的
 * 本地模块被 Rollup 拆成独立 chunk 按需加载（构建后核对 out/main）。
 * base（无驱动依赖）仍静态导出，供主进程切分语句等同步使用。
 */
export async function createAdapter(cfg: ConnectionConfig, opts?: AdapterOptions): Promise<BaseAdapter> {
  const type: DbType = cfg.type
  switch (type) {
    case 'mysql':
    case 'mariadb': return new (await import('./mysql')).MysqlAdapter(cfg, opts)
    case 'mssql': return new (await import('./mssql')).MSSqlAdapter(cfg, opts)
    case 'mongodb': return new (await import('./mongodb')).MongoAdapter(cfg, opts)
    case 'postgres': return new (await import('./postgres')).PostgresAdapter(cfg, opts)
    case 'sqlite': return new (await import('./sqlite')).SqliteAdapter(cfg, opts)
    case 'redis': return new (await import('./redis')).RedisAdapter(cfg, opts)
    default: throw new Error(bi(`不支持的数据库类型: ${type}`, `Unsupported database type: ${type}`))
  }
}

export { BaseAdapter }
export type { ConnectionConfig, AdapterOptions }
export type { AdapterRole, CountOptions } from './base'
