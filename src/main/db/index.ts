import type { ConnectionConfig, DbType } from '../../shared/types'
import { bi } from '../../shared/i18n'
import { BaseAdapter } from './base'
import { MysqlAdapter } from './mysql'
import { MSSqlAdapter } from './mssql'
import { MongoAdapter } from './mongodb'
import { PostgresAdapter } from './postgres'
import { RedisAdapter } from './redis'
import { SqliteAdapter } from './sqlite'

export function createAdapter(cfg: ConnectionConfig): BaseAdapter {
  const type: DbType = cfg.type
  switch (type) {
    case 'mysql':
    case 'mariadb': return new MysqlAdapter(cfg)
    case 'mssql': return new MSSqlAdapter(cfg)
    case 'mongodb': return new MongoAdapter(cfg)
    case 'postgres': return new PostgresAdapter(cfg)
    case 'sqlite': return new SqliteAdapter(cfg)
    case 'redis': return new RedisAdapter(cfg)
    default: throw new Error(bi(`不支持的数据库类型: ${type}`, `Unsupported database type: ${type}`))
  }
}

export { BaseAdapter }
export type { ConnectionConfig }
