/** 支持的数据库类型 */
export type DbType = 'mysql' | 'mariadb' | 'mssql' | 'mongodb' | 'postgres' | 'sqlite' | 'redis'

/** 连接配置（持久化，密码经 AES-256-GCM 加密后存储） */
export interface ConnectionConfig {
  id: string
  name: string
  type: DbType
  host: string
  port: number
  user: string
  password: string
  /** 默认数据库（MySQL/MSSQL）/ 认证数据库（MongoDB） */
  database: string
  /** 连接颜色，用于导航窗格标记 */
  color: string
  /** 分组名，用于虚拟分组 */
  group: string
  /** SSH 隧道 */
  ssh?: { enabled: boolean; host: string; port: number; user: string; password: string; privateKeyPath?: string; passphrase?: string }
  /** SSL/TLS */
  ssl?: { enabled: boolean; caPath?: string; certPath?: string; keyPath?: string; rejectUnauthorized: boolean }
  /** HTTP 隧道（HTTP CONNECT 代理，适用于只放行 80/443 的网络） */
  http?: { enabled: boolean; url: string; port?: number; user?: string; password?: string }
  createdAt: number
  lastUsedAt?: number
  /** 已存密码无法解密（凭据密钥丢失/损坏），需要用户重新输入密码后保存 */
  credentialLost?: boolean
}

/** 对象树节点 */
export interface DbObject {
  kind: 'database' | 'schema' | 'table' | 'view' | 'collection' | 'key' | 'function' | 'procedure' | 'index' | 'trigger' | 'event' | 'sequence'
  name: string
  /** 所属数据库/模式 */
  container: string
  /** 子对象（懒加载时由前端按需请求） */
  children?: DbObject[]
  meta?: Record<string, any>
}

/** 列元数据 */
export interface ColumnMeta {
  name: string
  type: string
  nullable: boolean
  defaultValue: string | null
  primaryKey: boolean
  autoIncrement: boolean
  comment: string
  ordinal: number
}

/** 索引元数据 */
export interface IndexMeta {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
}

/** 对象依赖（信息窗格「依赖」页） */
export interface ObjectDependency {
  name: string
  /** table/view/trigger/procedure/function */
  kind: string
  detail?: string
}
export interface DependencyInfo {
  /** 依赖本对象的对象（谁引用我） */
  referrers: ObjectDependency[]
  /** 本对象引用的对象（我引用谁） */
  references: ObjectDependency[]
}

/** 检查约束 */
export interface CheckConstraint {
  name: string
  expression: string
  /** 是否由系统生成（MySQL 8 的列级 CHECK 会带此类名字） */
  enforced?: boolean
}

/** 分区信息（MySQL information_schema.PARTITIONS 聚合） */
export interface PartitionInfo {
  name: string
  method: string
  expression?: string
  description?: string
  tableRows?: number
}

/** 外键元数据（用于 ER 图 / 结构同步 / 设计器） */
export interface ForeignKeyMeta {
  name: string
  columns: string[]
  refTable: string
  refColumns: string[]
  onDelete?: string
  onUpdate?: string
}

/** 表/集合结构 */
export interface TableMeta {
  name: string
  /** D-08：Redis 键返回 'key'（不再借用 'collection'），语义与实际对象类型一致 */
  kind: 'table' | 'view' | 'collection' | 'key'
  columns: ColumnMeta[]
  primaryKeys: string[]
  rowCount?: number
  comment?: string
  ddl?: string
  indexes?: IndexMeta[]
  foreignKeys?: ForeignKeyMeta[]
  /** 表默认字符集（MySQL/MariaDB；转储时用于补出显式 CHARACTER SET） */
  charset?: string
  /** 表默认排序规则（MySQL/MariaDB；转储时用于补出显式 COLLATE） */
  collation?: string
  /** 元数据部分读取失败说明（M7：与「确实没有索引/外键」区分，不假装为空） */
  warnings?: string[]
}

/** 触发器元数据（表属性面板） */
export interface TableTriggerMeta {
  name: string
  /** BEFORE / AFTER / INSTEAD OF 等（数据库给什么显示什么） */
  timing?: string
  /** INSERT / UPDATE / DELETE */
  event?: string
  /** 触发器体 / 定义 SQL（可能为空） */
  statement?: string
}

/**
 * 表属性（右侧面板）：表信息 + DDL + 字段 + 索引 + 外键 + 触发器，一次取回。
 * 各数据库能给多少给多少：拿不到的数值字段留空（面板不显示该行），
 * 整个页签不支持时 supported 对应项为 false（面板显示「暂不支持」）。
 */
export interface TableProperties {
  name: string
  database: string
  kind: 'table' | 'view' | 'collection' | 'key'
  comment?: string
  ddl?: string
  columns: ColumnMeta[]
  indexes: IndexMeta[]
  foreignKeys: ForeignKeyMeta[]
  triggers: TableTriggerMeta[]
  /** 估算行数 */
  rowCount?: number
  /** 总大小（字节，数据 + 索引） */
  totalSize?: number
  /** 数据长度（字节） */
  dataSize?: number
  /** 索引长度（字节） */
  indexSize?: number
  engine?: string
  createdAt?: string
  updatedAt?: string
  collation?: string
  charset?: string
  rowFormat?: string
  avgRowLength?: number
  maxDataLength?: number
  autoIncrement?: number
  dataFree?: number
  supported: { ddl: boolean; indexes: boolean; foreignKeys: boolean; triggers: boolean }
}

/** 表设计器中的字段定义 */
export interface ColumnDef {
  name: string
  /** 完整类型串，如 VARCHAR(255) / INT / DECIMAL(18,4) */
  type: string
  nullable: boolean
  defaultValue?: string | null
  primaryKey: boolean
  autoIncrement: boolean
  comment?: string
  /** 修改字段时的原名称（用于重命名） */
  oldName?: string
}

/** 表结构变更计划 */
export interface TableDesignPlan {
  add: ColumnDef[]
  drop: string[]
  modify: ColumnDef[]
  /** 提交后的主键列（用于主键变更）；undefined 表示不变 */
  primaryKey?: string[]
}

/** 查询结果 */
export interface QueryResult {
  columns: string[]
  rows: Record<string, any>[]
  rowCount: number
  /** 命令类语句的受影响行数 */
  affectedRows?: number
  /** 执行耗时（毫秒） */
  durationMs: number
  /**
   * 结果是否被截断：不可分页语句单次取回超过 maxRows 总上限，后续数据未加载。
   * 可分页查询翻页不受总上限卡，「本页之后还有行」看 hasMore，不要混用。
   */
  truncated: boolean
  /** 离散分页探针：本页之后还有行（canGoNext 优先看它） */
  hasMore?: boolean
  /** 本页末尾位置（pageOffset + 本页行数）；未分页时等于 rowCount。不是累计已加载 */
  loadedRows?: number
  /** 是否可服务端离散分页；undefined/false = 单页全量（不可分页语句/多结果集） */
  pageable?: boolean
  /**
   * 真实总行数（原语句结果集大小，已还原原 LIMIT/TOP/OFFSET 语义，不钳 maxRows 上限）。
   * 来源：结果耗尽时 = 本页末尾；未耗尽（hasMore/truncated）时渲染层首屏后
   * 经 query:count 在同一会话串行异步 COUNT 回填（计数中状态栏「共 … 条」），
   * 普通翻页保留该值、耗尽时以本页末尾校正，末页先重新 COUNT。
   * 不可安全计数（锁读/INTO/副作用/Mongo/Redis 等）或 COUNT 失败时为 undefined，
   * 状态栏明示失败、条带可重试，绝不拿已加载行数冒充总数。
   */
  totalRowsExact?: number
  /** 本页在整个结果集中的起始偏移（=(page-1)*pageSize） */
  pageOffset?: number
  /** 本页请求的每页行数（limit） */
  pageLimit?: number
  /** 兼容旧字段：与 pageLimit 相同；旧主进程固定回 1000，渲染层据此识别未重启 */
  fetchSize?: number
  /** 服务端返回的额外信息 */
  info?: string
  /** 本次执行包含的语句数量（多语句执行时 > 1） */
  statements?: number
  /** 多语句里实际执行到的条数（失败/停止时 < statements），用于「已执行 M/N 条」 */
  executed?: number
  /**
   * 各语句的简要结果（多语句执行时用于展示）。
   * status：ok 成功 / error 失败 / cancelled 被「停止」打断 / skipped 停止后未执行。
   * ok 与 status 同步，等价于 status === 'ok'
   */
  batches?: Array<{
    sql: string
    ok: boolean
    rowCount: number
    affectedRows?: number
    durationMs: number
    error?: string
    status?: 'ok' | 'error' | 'cancelled' | 'skipped'
  }>
  /** 多语句执行时，每条产生结果集的语句各存一份（渲染端据此生成「结果 1 / 结果 2 …」页签） */
  resultSets?: Array<{ sql: string; result: QueryResult }>
  /** 用户在查询结束前点了「停止」，这里只有已经取回的部分行*/
  partial?: boolean
  /** 多语句被「停止」打断：后续语句未执行，界面上标灰而不是当报错 */
  stopped?: boolean
  /** 多语句中某条失败时的错误说明（前序语句结果仍保留） */
  error?: string
  /** 列类型（驱动元数据，如 int / decimal / varchar）：结果网格据此右对齐数值、显示表头类型行 */
  columnTypes?: Record<string, string>
}

/** 查询执行过程中的实时进度（主进程 → 渲染进程推送） */
export interface QueryProgress {
  connId: string
  /** 本次执行标识，渲染端用它过滤别的标签页/连接的进度 */
  runId: string
  /** 已取回行数 */
  rows: number
  /** 已执行时间（毫秒） */
  elapsedMs: number
  /** 结果列（首行返回后即可拿到，用于提前铺表头） */
  columns?: string[]
}

/** 查询排队通知（同一查询标签/会话内串行执行，主进程 → 渲染进程推送；不同标签互不排队） */
export interface QueryQueued {
  connId: string
  runId: string
  /** 前面还有几个查询在跑（1 表示前面有 1 个） */
  position: number
}

/**
 * 逐条语句的执行过程。
 * 一条语句会推两次：开始跑时 `begin=true` 带 sql，跑完后带 `batch` 结果。
 */
export interface QueryStmtEvent {
  connId: string
  runId: string
  begin?: boolean
  /** 语句序号（从 0 起） */
  index: number
  /** 本次脚本一共几条语句 */
  total: number
  /** begin 时有值：正在执行的语句 */
  sql?: string
  /** 结束时该条的执行结果 */
  batch?: NonNullable<QueryResult['batches']>[number]
}

/** 查询构建器的筛选条件 */
export interface QueryFilter {
  column: string
  op: '=' | '!=' | '>' | '>=' | '<' | '<=' | 'LIKE' | 'IN' | 'IS NULL' | 'IS NOT NULL'
  value?: string
}

/** 数据网格的筛选运算符 */
export type FilterOp =
  | '=' | '<>' | '>' | '>=' | '<' | '<='
  | 'contains' | 'notContains' | 'startsWith' | 'endsWith'
  /** 在列表 / 不在列表 */
  | 'in' | 'notIn'
  | 'isNull' | 'isNotNull'

/** 一条筛选准则 */
export interface FilterCondition {
  /**
   * 行的种类（缺省为普通准则）：
   *  - 'open'  左括号行，单独占一行，其后的行缩进一级
   *  - 'close' 右括号行，与左括号同缩进
   * 括号行只用到 kind / join / enabled 三个字段。
   */
  kind?: 'cond' | 'open' | 'close'
  field: string
  op: FilterOp
  value?: string
  /** 与下一行之间的连接词（最后一行忽略；右括号行表示括号组与后一行的连接词） */
  join?: 'and' | 'or'
  /** 行首勾选框：取消勾选即临时停用该准则（括号行会连带整组） */
  enabled?: boolean
  /** 渲染层行稳定 id（M5，删/重排中间行时输入状态不串行；主进程校验时剥离） */
  _uid?: number
}

/**
 * 一组筛选准则（筛选面板顶部的「筛选组」标签）：
 * 同一张表可保存多套筛选方案，按标签切换、新建、重命名、删除。
 */
export interface FilterGroup {
  id: string
  name: string
  /** 该组的准则行（含括号行），结构与 FilterCondition[] 一致 */
  conditions: FilterCondition[]
}

/** 一个排序键（字段 + 方向）；多个键按数组顺序决定优先级 */
export interface SortKey {
  field: string
  order: 'asc' | 'desc'
}

/** 表视图偏好（筛选 / 排序 / 页大小），按 连接+库+表 记忆 */
export interface TablePref {
  /** 单值模糊筛选（按字段名） */
  filters?: Record<string, string>
  /** 多准则筛选 */
  conditions?: FilterCondition[]
  /** 单字段排序（旧版本留下的写法，读到时并入 sorts） */
  sort?: SortKey
  /** 多字段排序，按顺序依次比较 */
  sorts?: SortKey[]
  pageSize?: number
  /** 筛选面板高度（用户拖拽后的值，px） */
  filterHeight?: number
}

/** 导入导出配置（可保存复用） */
export interface TransferProfile {
  id: string
  name: string
  kind: 'import' | 'export'
  format: string
  mapping?: FieldMapping[]
  columns?: string[]
  mode?: string
  createdAt: number
}

// ————————————————— 结构同步 —————————————————

/** 列级差异 */
export interface ColumnDiff {
  name: string
  change: 'added' | 'removed' | 'modified'
  source?: ColumnMeta
  target?: ColumnMeta
  /** 人类可读的差异说明，如「类型 VARCHAR(20) → VARCHAR(50)」 */
  details: string[]
}

/** 索引级差异 */
export interface IndexDiff {
  name: string
  change: 'added' | 'removed' | 'modified'
  source?: IndexMeta
  target?: IndexMeta
  details: string[]
}

/** 外键级差异 */
export interface FkDiff {
  name: string
  change: 'added' | 'removed' | 'modified'
  source?: ForeignKeyMeta
  target?: ForeignKeyMeta
  details: string[]
}

export type TableDiffStatus = 'missing' | 'extra' | 'different' | 'same'

export interface TableDiff {
  name: string
  status: TableDiffStatus
  /** 源对象类型（视图与表的同步方式不同） */
  kind?: 'table' | 'view' | 'collection'
  columns: ColumnDiff[]
  indexes: IndexDiff[]
  foreignKeys: FkDiff[]
  primaryKeyChanged: boolean
  sourcePrimaryKeys: string[]
  targetPrimaryKeys: string[]
  /** 目标端已存在的列名（生成索引脚本时用于校验） */
  targetColumnNames: string[]
}

export interface StructureDiffResult {
  source: { connId: string; database: string; type: DbType }
  target: { connId: string; database: string; type: DbType }
  /** 任一端为 MongoDB 时，仅比对对象是否存在（无固定结构） */
  presenceOnly: boolean
  tables: TableDiff[]
  summary: { missing: number; extra: number; different: number; same: number }
}

/** 结构同步可选项 */
export interface StructureSyncOptions {
  /** 目标多余的表 → DROP TABLE */
  dropExtraTables?: boolean
  /** 目标多余的列 → DROP COLUMN */
  dropColumns?: boolean
  /** 同步索引差异（新增/变更） */
  syncIndexes?: boolean
  /** 目标多出的索引 → DROP INDEX */
  dropExtraIndexes?: boolean
  /** 同步外键差异（新增/变更） */
  syncForeignKeys?: boolean
  /** 目标多出的外键 → DROP FOREIGN KEY */
  dropExtraForeignKeys?: boolean
  /** 同步主键变更 */
  syncPrimaryKey?: boolean
}

// ————————————————— 字段映射（导入导出） —————————————————

/** 导入时的字段映射项 */
export interface FieldMapping {
  /** 源文件中的列名 */
  from: string
  /** 目标表中的列名（留空表示跳过） */
  to: string
  /** 目标列类型（仅目标表不存在、需要自动建表时使用） */
  type?: string
  /** 跳过该字段 */
  skip?: boolean
  /** 样例值（UI 展示用） */
  sample?: string
}

/** 导入文件预检结果 */
export interface ImportInspection {
  columns: string[]
  rows: number
  samples: Array<Record<string, any>>
  /** 文件内是否存在与目标表同名的提示 */
  format: string
}

/** 单表同步结果 */
export interface StructureSyncItem {
  table: string
  ok: boolean
  statements: string[]
  error?: string
}

// ————————————————— 数据生成 —————————————————

export type GeneratorType =
  | 'sequence' | 'number' | 'decimal' | 'boolean' | 'constant' | 'null'
  | 'date' | 'datetime' | 'time' | 'year'
  | 'uuid' | 'text' | 'pattern' | 'regex' | 'enum'
  | 'email' | 'username' | 'phone' | 'nameCn' | 'nameEn' | 'gender'
  | 'company' | 'department' | 'job' | 'city' | 'address' | 'country'
  | 'product' | 'category' | 'color' | 'size' | 'weight'
  | 'sku' | 'barcode' | 'price'
  | 'ip' | 'mac' | 'url' | 'hostname' | 'filepath' | 'filename' | 'fileext'
  | 'foreignKey' | 'expression'

/** 单列生成规则 */
export interface GeneratorConfig {
  column: string
  type: GeneratorType
  /** 数值范围 / 序列起始 */
  min?: number
  max?: number
  decimals?: number
  step?: number
  /** 文本 */
  length?: number
  prefix?: string
  suffix?: string
  /** 枚举 / 常量候选（换行分隔） */
  values?: string[]
  /** 日期范围（ISO 字符串） */
  dateFrom?: string
  dateTo?: string
  /** 模式串：# 数字，? 字母，* 任意 */
  pattern?: string
  regex?: string
  /** 外键引用 */
  refTable?: string
  refColumn?: string
  /** 唯一性保证：重复则重新生成（最多重试若干次） */
  unique?: boolean
  /** 表达式生成：可引用同行其它列，如 qty * price */
  expression?: string
}

/** 可保存复用的生成配置 */
export interface GeneratorProfile {
  id: string
  name: string
  dbType: DbType
  table?: string
  configs: GeneratorConfig[]
  createdAt: number
}

/** 数据同步增强选项 */
export interface SyncOptions {
  /** 比对键（默认主键） */
  keys?: string[]
  /** 字段级合并：已存在的行按非键字段执行 UPDATE */
  updateExisting?: boolean
  /** 只同步这些列（留空 = 全部非键列） */
  columns?: string[]
  /** 条件过滤表达式（对源/目标都生效的 WHERE 片段） */
  where?: string
}

/** 同步差异预览 */
export interface SyncPreview {
  keys: string[]
  columns: string[]
  total: number
  toInsert: number
  toUpdate: number
  toDelete: number
  unchanged: number
  samples: {
    inserts: Array<Record<string, any>>
    updates: Array<{ key: Record<string, any>; changes: Array<{ column: string; from: any; to: any }> }>
    deletes: Array<Record<string, any>>
  }
}

/** 数据库用户 / 角色 */
export interface DbUser {
  name: string
  host?: string
  /** 是否角色（无登录权限） */
  isRole?: boolean
  /** 超级用户 / sysadmin */
  superuser?: boolean
  canLogin?: boolean
  note?: string
}

/** 服务器状态指标 */
export interface ServerStatusItem {
  key: string
  value: string
  group?: string
}

/** 生成请求（由渲染层构造，交给作业引擎执行） */
export interface GenerateOptions {
  rows: number
  truncate: boolean
  configs: GeneratorConfig[]
  /** 每批提交行数 */
  batchSize?: number
}

// ————————————————— 备份还原 —————————————————

/** 备份文件预检结果 */
/** 备份文件里的单个对象（还原向导「对象选择」用） */
export interface RestoreObjectEntry {
  name: string
  kind: 'table' | 'collection' | 'view' | 'function' | 'procedure' | 'trigger' | 'event'
  rows: number
}

/** .nb3 容器自带的备份信息 */
export interface RestoreFileInfo {
  version: number
  startedAt?: number
  finishedAt?: number
  connType?: string
  connName?: string
  database?: string
  comment?: string
  entries: RestoreObjectEntry[]
  rows: number
}

export interface RestoreInspection {
  format: 'sql' | 'json' | 'unknown'
  /** 语句数量（SQL）/ 文档数量（JSON Lines） */
  statements: number
  /** 涉及的表 / 集合 */
  tables: string[]
  /** 文件大小（字节） */
  size: number
  /** 是否检测到建表语句（可判断是否为完整备份） */
  hasDdl: boolean
  /** 本工具 .nb3 容器的元信息 */
  file?: RestoreFileInfo
}

/** 还原作业启动参数 */
export interface RestoreStartOptions {
  connId: string
  db: string
  filePath: string
  options: RestoreOptions
}

/** 还原选项 */
export interface RestoreOptions {
  /** 覆盖：先 DROP/清空目标表再写入 */
  clearFirst: boolean
  /** 遇到错误继续执行 */
  skipErrors: boolean
  // ——— 高级 ———
  createTables?: boolean
  createRecords?: boolean
  createTriggers?: boolean
  overwriteTables?: boolean
  overwriteViews?: boolean
  overwriteFunctions?: boolean
  overwriteEvents?: boolean
  lockTables?: boolean
  useTransaction?: boolean
  emptyTables?: boolean
  extendedInsert?: boolean
  /** 对象选择：只还原这些对象（空 = 全部） */
  objects?: string[]
  /** 按类型还原（表 / 视图 / 函数 / 事件） */
  types?: BackupTypes
}

/** 分页/筛选/排序选项 */
export interface DataQueryOptions {
  database: string
  table: string
  page: number
  pageSize: number
  filters: Record<string, string>
  /** 多准则筛选；给出时优先于 filters */
  conditions?: FilterCondition[]
  /** 单字段排序（旧调用方 / 传输任务仍用它） */
  sort?: SortKey
  /** 多字段排序：按数组顺序依次 ORDER BY a, b DESC…（优先于 sort） */
  sorts?: SortKey[]
  /** MongoDB 的 JSON 筛选条件 */
  mongoFilter?: string
  /** 附加的原始 WHERE 条件（数据同步/传输的条件过滤） */
  whereSql?: string
}

/** 数据页结果 */
export interface DataPageResult extends QueryResult {
  total: number
  /** total 来自元数据估算（MySQL TABLE_ROWS / PG reltuples / MSSQL partitions / Mongo estimated）而非 COUNT(*)：
      界面必须标「约」，否则用户会把估算当精确行数对账（组D 15c） */
  totalEstimated?: boolean
  /** D-07：本页没有取到行且请求页号 > 1（估算总数偏大 / 页号越界）。
      后端显式标注，调用方据此退回上一页并记住空页边界，不必再靠 rowCount 启发式猜测 */
  empty?: boolean
  /** Redis 键详情的剩余存活秒数（TTL 原值：-1 无过期、-2 键不存在）；其它类型缺省 */
  ttl?: number
}

/** 主键定位（用于更新/删除行） */
export type RowKey = Record<string, any>

/** 作业类型 */
export type JobKind = 'query' | 'backup' | 'transfer' | 'sync' | 'import' | 'export' | 'generate' | 'structsync' | 'restore'

/** 备份文件条目 */
export interface BackupFile {
  name: string
  size: number
  mtime: number
  ext: string
  path: string
  /** .nb3 容器内的注释 */
  comment?: string
  /** 容器内的对象数 */
  objectCount?: number
  /** 容器内的数据行数 */
  rows?: number
  /** 是否为本工具的 .nb3 容器 */
  container?: boolean
}

/** 备份对象类型开关（「对象选择」页的四类对象） */
export interface BackupTypes {
  table?: boolean
  view?: boolean
  function?: boolean
  event?: boolean
}

/** 新建备份参数 */
export interface BackupOptions {
  connId: string
  db: string
  comment?: string
  objects?: string[]
  lockAllTables?: boolean
  singleTransaction?: boolean
  fileName?: string
  /** 只转储指定表（「转储 SQL 文件」用） */
  table?: string
  /** 由用户在保存对话框里选定的落盘路径（.sql 写纯文本脚本，.nb3 写容器） */
  filePath?: string
  /** 仅结构 / 仅数据（ 转储 SQL 文件的三种模式） */
  structureOnly?: boolean
  dataOnly?: boolean
  /** 勾选了哪些类型（对应「运行期间的全部 X」） */
  types?: BackupTypes
  /** 「自定义」勾选的具体表名；给出时优先于 types.table */
  tables?: string[]
  /** 「自定义」勾选的视图名 */
  views?: string[]
  /** 自定义勾选的函数名 / 事件名 */
  functions?: string[]
  events?: string[]
}

/** 表维护动作 */
export type MaintainOp = 'check' | 'optimize' | 'analyze' | 'repair'

/** 作业进度事件 */
export interface JobProgress {
  jobId: string
  kind: JobKind
  phase: string
  current: number
  total: number
  message: string
  done?: boolean
  error?: string
  /** 信息日志（`[BAK] ...` 逐行累积） */
  logs?: string[]
  /** 已处理记录数（行/文档） */
  rows?: number
  /** 作业开始时间（ms），用于「时间」字段 */
  startedAt?: number
  /** 是否处于暂停状态 */
  paused?: boolean
  /** 是否被用户停止 */
  cancelled?: boolean
}

/** 作业配置 */
export interface JobConfig {
  kind: JobKind
  name: string
  sourceConnId: string
  sourceDatabase: string
  sourceTable?: string
  targetConnId?: string
  targetDatabase?: string
  targetTable?: string
  sql?: string
  /** 备份/导出文件路径 */
  filePath?: string
  format?: 'sql' | 'json' | 'csv' | 'xlsx' | 'xml' | 'tsv' | 'markdown'
  /** 同步键 */
  keys?: string[]
  options?: Record<string, any>
}

/** 查询历史条目 */
export interface HistoryEntry {
  id: string
  connId: string
  connName: string
  sql: string
  at: number
  durationMs: number
  /** 兼容旧筛选/展示：恒等于 status==='success'（旧记录无 status 时即原值） */
  success: boolean
  /** 整体状态：取消不再冒充成功；旧记录缺省，按 success 回退判定 */
  status?: 'success' | 'failed' | 'cancelled'
  /** 逐条语句状态（多语句/Redis 多命令/Mongo 多语句）：取消标 cancelled、未跑标 skipped */
  statements?: Array<{ sql: string; status: 'ok' | 'error' | 'cancelled' | 'skipped'; error?: string }>
  rowCount: number
  error?: string
  /** 执行时选中的库（历史详情里显示「连接 / 库」） */
  database?: string
  /** DML 实际影响的行数（历史详情的「影响行数」） */
  affectedRows?: number
}

/**
 * 已保存的查询（查询是连接/库下的对象，不是临时标签）。
 * 这里用一份索引统一管理，
 * 支持重名
 */
export interface SavedQuery {
  id: string
  /** 查询名 */
  name: string
  connId: string
  /** 所属库；SQLite / 无库连接为空串 */
  database: string
  sql: string
  /** 分组；空 = 直接挂在「查询」分类下 */
  group?: string
  createdAt: number
  updatedAt: number
}

/**
 * 查询分组。
 * 组本身也要独立存一份：允许先建空组，再往里放查询。
 */
export interface QueryGroup {
  connId: string
  database: string
  name: string
  createdAt: number
}

/** 应用设置 */
/** 外观：强调色预设（保留以兼容旧配置；界面已改用「配色主题」） */
export type AccentColor = 'auto' | 'blue' | 'violet' | 'teal' | 'green' | 'amber' | 'rose'
/** 外观：配色主题 */
export type ThemePalette =
  | 'pearl' | 'mist' | 'graphite' | 'cobalt' | 'sage' | 'amber' | 'blush'
  | 'vscode' | 'idea' | 'xcode' | 'jetbrains' | 'cursor' | 'claude'
/** 外观：圆角档位 */
export type RadiusStyle = 'compact' | 'default' | 'large'
/** 外观：界面密度 */
export type DensityStyle = 'compact' | 'default' | 'comfortable'
/** 外观：选中行样式 */
export type SelectStyle = 'soft' | 'solid'

/** 存储位置：可打开的子目录 */
export type StorageKind = 'root' | 'config' | 'queries' | 'logs' | 'backups' | 'sql' | 'temp'

/** 存储位置总览（「选项 → 存储」用） */
export interface StorageInfo {
  root: string
  config: string
  queries: string
  logs: string
  backups: string
  sql: string
  temp: string
  /** 默认根目录（恢复默认用） */
  defaultRoot: string
  /** custom=用户指定，default=默认位置，fallback=指定的目录不可用已退回默认 */
  source: 'custom' | 'default' | 'fallback'
  logFile: string
  sizes: { config: number; queries: number; logs: number; backups: number; sql: number; temp: number }
}

export interface AppSettings {
  /** 主题：dark 深色 / light 浅色 / system 跟随系统 */
  theme: 'dark' | 'light' | 'system'
  /** 界面语言：zh 中文 / en English */
  language: 'zh' | 'en'
  /** 查询结果总上限：只约束不可分页语句单次取回；可分页查询翻页不受此限；0 = 不限制 */
  maxRows: number
  /** maxRows 语义修订号：<2 的旧持久化 1000 迁移到 100000，手动改回后不再迁移 */
  maxRowsRev?: number
  pageSize: number
  /** 查询超时秒数；0/缺省=不限制（兼容长查询），>0 时查询窗口统一超时并取消 */
  queryTimeoutSec?: number
  autoComplete: boolean
  showRowNumbers: boolean
  /**
   * 关闭前提示保存**新建的**查询（「选项 → 常规 → 在关闭前提示保存新建的查询」）。
   * 默认关闭：新建查询只是临时查一下时，关掉不该被打扰；已保存过的查询被改动仍然会提示。
   */
  promptSaveNewQuery?: boolean
  /** 记录 SQL 执行历史（历史日志面板的「保存历史」开关） */
  historyEnabled?: boolean
  /** 关闭主窗口时最小化到系统托盘（调度器继续运行） */
  minimizeToTray: boolean
  /** 计划任务失败时弹出系统通知 */
  notifyOnFailure: boolean
  /** 导出默认格式（导出向导与各导出按钮共用，记住上次选择） */
  exportFormat?: 'xlsx' | 'csv' | 'json' | 'xml' | 'tsv' | 'sql' | 'markdown'
  /** 新建备份默认使用物理备份（原生工具） */
  backupPhysical?: boolean
  // —— 外观（仅影响渲染层，不改变任何业务逻辑） ——
  /** 强调色（旧字段，仅兼容） */
  accent?: AccentColor
  /** 配色主题：决定整套背景与强调色 */
  palette?: ThemePalette
  /** 界面字体（CSS font-family 栈；空 = 系统默认） */
  uiFont?: string
  /** 圆角档位 */
  radius?: RadiusStyle
  /** 界面密度 */
  density?: DensityStyle
  /** 界面缩放：0.9 / 1 / 1.1 / 1.25 */
  uiScale?: number
  /** 字体平滑 */
  fontSmoothing?: boolean
  /** 列表选中样式：柔和填充 / 实心高对比 */
  selectStyle?: SelectStyle
  /** 按连接颜色给标签页着色 */
  colorTabs?: boolean
  /** 界面动效（过渡动画） */
  motion?: boolean
  /** 数据网格斑马纹` */
  gridZebra?: boolean
  // —— SQL 编辑器 ——
  /** 显示行号 */
  editorLineNumbers?: boolean
  /** 使用括号高亮显示 */
  editorBracketMatch?: boolean
  /** 使用语法高亮显示 */
  editorSyntaxHighlight?: boolean
  /** 文件大于该 MB 数时禁用语法高亮 */
  editorSyntaxMaxMB?: number
  /** 使用自动换行 */
  editorWordWrap?: boolean
  /** 制表符宽度（空格数） */
  editorTabSize?: number
  /** 编辑器字体（CSS font-family 栈） */
  editorFontFamily?: string
  /** 编辑器字号（px） */
  editorFontSize?: number
  /** 编辑器语法配色：六色一一对应 */
  editorColors?: {
    normal?: string
    keyword?: string
    string?: string
    number?: string
    comment?: string
    background?: string
  }
  /** 快捷键覆盖项：命令 id → 组合键（空串 = 取消绑定；未列出的走默认值） */
  shortcuts?: Record<string, string>
  // —— 检查更新（更新清单地址内置，用户无需配置） ——
  /** 已忽略的版本号：该版本不再提示有更新 */
  ignoredUpdateVersion?: string
  /** 启动时自动静默检查更新（默认开启） */
  autoCheckUpdate?: boolean
}

/** 检查更新的结果：主进程请求用户提供的接口后比对版本得出 */
export interface UpdateCheckResult {
  /** 当前应用版本 */
  current: string
  /** 接口返回的最新版本（解析失败时为空） */
  latest: string
  /** 是否有新版本（latest > current，且未被忽略） */
  available: boolean
  /** latest 比当前新，但用户点过「忽略此版本」——界面据此说明原因，而不是显示「已是最新版本」 */
  ignored?: boolean
  /** 本次实际取到清单的地址（按 IP 归属地在 Gitee / GitHub 之间选源） */
  source?: string
  /** 更新说明 / 发布说明（接口 notes 字段） */
  notes?: string
  /** 下载页 URL（接口 url / urlCn / urlGlobal 字段，按源选） */
  downloadUrl?: string
  /** 安装包直链（接口 fileCn / fileGlobal / file 字段，按源选；后台下载用） */
  fileUrl?: string
  /** 安装包保存文件名（接口 fileName 字段，缺省时从直链推导） */
  fileName?: string
  /** 备源安装包直链（另一源的 fileCn / fileGlobal）；主源下载失败时自动换此源重试 */
  fileUrlAlt?: string
  /** 发布日期（接口 publishedAt 字段，原样透传） */
  publishedAt?: string
  /** 是否已配置接口地址（地址已内置，恒为 true；保留字段兼容） */
  configured: boolean
  /** 检查失败时的用户可读错误（成功为空） */
  error?: string
}

/** 后台下载状态；进度经 onUpdateDownloadProgress 推送，重开弹窗时用 updateDownloadState 恢复 */
export interface UpdateDownloadState {
  /** idle=未开始 / downloading=进行中 / done=已下载待用户确认 / installing=安装中 / canceled=已取消 / error=失败 */
  status: 'idle' | 'downloading' | 'done' | 'installing' | 'canceled' | 'error'
  version?: string
  /** 下载完成后的本地绝对路径 */
  path?: string
  loaded?: number
  total?: number
  /** 百分比；服务器没给 Content-Length 时为 null（界面显示不确定进度） */
  percent?: number | null
  /** 双语编码的错误文案，渲染层用 m() 解码 */
  error?: string
}

/** 「关于我们」页需要的环境信息 */
export interface SystemInfo {
  version: string
  electron: string
  node: string
  chrome: string
  platform: string
  arch: string
  os: string
  dataDir: string
}

/** IPC API —— 暴露给渲染进程 */
export interface IpcApi {
  // 连接
  connections: {
    list(): Promise<ConnectionConfig[]>
    save(cfg: ConnectionConfig): Promise<ConnectionConfig>
    remove(id: string): Promise<void>
    /** 测试连接：10s 超时（UX-37），testId 供 testCancel 真正取消；失败带分类与原文 */
    test(cfg: ConnectionConfig, testId?: string): Promise<{ ok: boolean; message: string; version?: string; errorKind?: string; detail?: string }>
    testCancel(testId: string): Promise<boolean>
    connect(id: string): Promise<{ ok: boolean; message: string }>
    disconnect(id: string): Promise<void>
    connectedIds(): Promise<string[]>
    /** 导出连接时按需取回真实凭证（常规列表只返回掩码；W-09 主进程确认取消返回 null） */
    secrets(ids: string[]): Promise<ConnectionConfig[] | null>
  }
  // 元数据
  meta: {
    databases(connId: string): Promise<string[]>
    objects(connId: string, database: string): Promise<DbObject[]>
    tableMeta(connId: string, database: string, table: string): Promise<TableMeta>
    /** 表属性面板：表信息 / DDL / 字段 / 索引 / 外键 / 触发器一次取回 */
    tableProperties(connId: string, database: string, table: string): Promise<TableProperties>
    /** 表名 → 所属库（未绑定默认库时，编辑器补字段靠它一次定位，不再扫全部库） */
    locateTable(connId: string, table: string): Promise<string>
    /** 全库表名索引（补全数据源；不支持的类型返回 null，调用方回落到逐库拉取） */
    tableIndex(connId: string): Promise<Array<{ database: string; name: string; kind: string; comment?: string }> | null>
  }
  // 对象管理（DDL）
  object: {
    createDatabase(connId: string, name: string, charset?: string, collation?: string): Promise<{ ok: boolean; message: string; sql?: string }>
    charsetOptions(connId: string): Promise<{ ok: boolean; message: string; charsets?: string[]; collations?: Record<string, string[]>; charset?: string; collation?: string }>
    dropDatabase(connId: string, name: string): Promise<{ ok: boolean; message: string }>
    databaseInfo(connId: string, database: string): Promise<{ ok: boolean; message: string; charset?: string; collation?: string; charsets?: string[]; collations?: Record<string, string[]> }>
    alterDatabase(connId: string, database: string, charset: string, collation: string): Promise<{ ok: boolean; message: string; sql?: string }>
    createObject(connId: string, database: string, kind: string, name: string): Promise<{ ok: boolean; message: string }>
    dropObject(connId: string, database: string, kind: string, name: string): Promise<{ ok: boolean; message: string }>
    renameObject(connId: string, database: string, kind: string, oldName: string, newName: string): Promise<{ ok: boolean; message: string }>
    truncateObject(connId: string, database: string, kind: string, name: string): Promise<{ ok: boolean; message: string }>
    /** 按字段定义新建表（表设计器） */
    createTable(connId: string, database: string, table: string, columns: ColumnDef[]): Promise<{ ok: boolean; message: string; sql?: string[] }>
    /** 按差异计划修改表结构（表设计器） */
    alterTable(connId: string, database: string, table: string, plan: TableDesignPlan): Promise<{ ok: boolean; message: string; sql?: string[] }>
    /** 读取视图/存储过程/函数/触发器定义 */
    definition(connId: string, database: string, kind: string, name: string): Promise<{ ok: boolean; message: string; ddl?: string }>
    /** 索引 / 外键维护 */
    createIndex(connId: string, database: string, table: string, index: IndexMeta): Promise<{ ok: boolean; message: string; sql?: string }>
    dropIndex(connId: string, database: string, table: string, name: string): Promise<{ ok: boolean; message: string; sql?: string }>
    addForeignKey(connId: string, database: string, table: string, fk: ForeignKeyMeta): Promise<{ ok: boolean; message: string; sql?: string }>
    dropForeignKey(connId: string, database: string, table: string, name: string): Promise<{ ok: boolean; message: string; sql?: string }>
    /** 检查约束 */
    checks(connId: string, database: string, table: string): Promise<{ ok: boolean; message?: string; list?: CheckConstraint[] }>
    addCheck(connId: string, database: string, table: string, name: string, expression: string): Promise<{ ok: boolean; message: string; sql?: string }>
    dropCheck(connId: string, database: string, table: string, name: string): Promise<{ ok: boolean; message: string; sql?: string }>
    /** 分区 */
    partitions(connId: string, database: string, table: string): Promise<{ ok: boolean; message?: string; list?: PartitionInfo[]; ddl?: string }>
    setPartition(connId: string, database: string, table: string, sql: string): Promise<{ ok: boolean; message: string; sql?: string }>
    /** 依赖关系 */
    dependencies(connId: string, database: string, table: string): Promise<{ ok: boolean; message?: string; deps?: DependencyInfo }>
    /** 复制表（结构 + 可选数据）；targetDb 用于粘贴到同连接的另一数据库 */
    copyTable(connId: string, database: string, table: string, newName: string, withData: boolean, targetDb?: string): Promise<{ ok: boolean; message: string; sql?: string }>
    /** 表维护：检查 / 优化 / 分析 / 修复 */
    maintainTable(connId: string, database: string, table: string, op: MaintainOp): Promise<{ ok: boolean; message: string; sql?: string[]; lines: string[] }>
  }
  // 服务器信息（监控 / 权限 / 执行计划）
  server: {
    users(connId: string): Promise<DbUser[]>
    status(connId: string): Promise<ServerStatusItem[]>
  }
  // 查询
  query: {
    /** tabId 作为会话标识：同一连接的每个查询标签用独立物理会话，事务/临时表互不干扰 */
    /** continueOnError: 多语句脚本遇错时继续执行后续语句（默认遇错即停） */
    run(connId: string, sql: string, database?: string, runId?: string, tabId?: string, continueOnError?: boolean, pageSize?: number): Promise<QueryResult>
    /**
     * 服务端离散分页取一页：offset=(page-1)*pageSize、limit=pageSize，
     * 返回行替换当前页显示。只接受单条可分页 SELECT；多语句/锁读/INTO
     * 等不可分页语句主进程直接报错，绝不重跑原语句冒充翻页。
     */
    page(connId: string, sql: string, database: string | undefined, offset: number, tabId?: string, limit?: number): Promise<QueryResult>
    /** 真实总行数 COUNT（末页/计算总数）：失败返回 total=null + 原因，界面明示不静默 */
    count(connId: string, sql: string, database: string | undefined, tabId?: string): Promise<{ total: number | null; error?: string }>
    cancel(connId: string, runId?: string, tabId?: string): Promise<void>
    history(limit?: number): Promise<HistoryEntry[]>
    clearHistory(): Promise<void>
    /** 关闭标签时释放它占用的独立会话 */
    closeSession(connId: string, tabId: string): Promise<void>
    /**
     * 预热标签会话：标签拿到连接后提前建好物理连接，
     * 首次点「执行」不必再等建连（冷启动约 1.5s）。失败静默，由执行时的正常流程报错。
     */
    warmSession(connId: string, tabId: string): Promise<boolean>
    /** 执行计划（各数据库方言自动适配） */
    explain(connId: string, sql: string, database?: string, tabId?: string): Promise<QueryResult>
    /** 执行中的实时进度（行数 / 耗时），返回取消订阅函数 */
    onProgress(cb: (p: QueryProgress) => void): () => void
    /** 排在别的查询后面时的排队通知，返回取消订阅函数 */
    onQueued(cb: (p: QueryQueued) => void): () => void
    /** 逐条语句的执行过程（开始 / 完成各推一次），返回取消订阅函数 */
    onStmt(cb: (p: QueryStmtEvent) => void): () => void
  }
  // 已保存的查询（左侧树「查询」分类下的对象）
  queries: {
    /** 某个连接/库下的查询列表（不含 SQL 正文时可传 false 减少传输） */
    list(connId: string, database: string): Promise<SavedQuery[]>
    get(id: string): Promise<SavedQuery | null>
    /**
     * 保存查询：带 id 表示覆盖已有查询，不带 id 表示新建（另存为）。
     * 名字不与同库已有查询去重 ——  允许同名，靠 id 区分。
     */
    save(input: { id?: string; name: string; connId: string; database: string; sql: string; group?: string }): Promise<SavedQuery>
    rename(id: string, name: string): Promise<SavedQuery>
    /** 复制查询：自动生成「名称 - 副本」 */
    duplicate(id: string): Promise<SavedQuery>
    remove(id: string): Promise<void>
    /** 该连接 + 库下的查询组 */
    groups(connId: string, database: string): Promise<QueryGroup[]>
    /** 新建组：不传名字则用默认名「New Group」，重名自动加序号 */
    newGroup(connId: string, database: string, name?: string): Promise<QueryGroup>
    /** 组改名：组内查询的 group 字段一并迁移 */
    renameGroup(connId: string, database: string, from: string, name: string): Promise<QueryGroup>
    /** 删除组：「删除组」会连组内查询一起删，返回被删掉的查询 id（便于关闭标签） */
    removeGroup(connId: string, database: string, name: string, withQueries?: boolean): Promise<string[]>
    /** 把查询移进某个组；group 为空表示从组中排除 */
    moveToGroup(id: string, group?: string): Promise<SavedQuery>
    /** 在系统资源管理器里选中这条查询对应的 .sql 文件 */
    reveal(id: string): Promise<boolean>
    /** 打开某连接 + 库的查询目录（查询文件就是该目录下的 .sql） */
    openFolder(connId: string, database: string): Promise<boolean>
    /** 查询被改动后通知侧栏刷新（渲染层用事件即可，这里保留给主进程内部调用） */
  }
  // 数据编辑
  data: {
    page(connId: string, opts: DataQueryOptions): Promise<DataPageResult>
    insert(connId: string, database: string, table: string, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
    update(connId: string, database: string, table: string, key: RowKey, row: Record<string, any>): Promise<{ ok: boolean; message: string }>
    remove(connId: string, database: string, table: string, key: RowKey): Promise<{ ok: boolean; message: string }>
    /** 筛选面板「建议值」下拉：取某列的去重值 */
    distinct(connId: string, database: string, table: string, column: string): Promise<string[]>
  }
  // 导入导出 / 备份还原 / 传输同步
  job: {    runPreflight(cfg: JobConfig): Promise<{ ok: boolean; message: string; preview?: string[] }>
    start(cfg: JobConfig): Promise<string>
    progress(jobId: string): Promise<JobProgress | null>
    cancel(jobId: string): Promise<void>
    list(): Promise<Array<{ id: string; kind: JobKind; name: string; at: number; success: boolean; message: string; filePath?: string }>>
    /** 结构同步任务的执行明细 */
    structureResult(): Promise<{ items: StructureSyncItem[]; executions: number } | null>
  }
  // 结构同步（比对为同步调用，执行走 job.start）
  structure: {
    compare(payload: {
      sourceConnId: string
      sourceDatabase: string
      targetConnId: string
      targetDatabase: string
      tables?: string[]
    }): Promise<StructureDiffResult>
  }
  // 数据生成
  generator: {
    /** 按字段名/类型推荐生成规则 */
    recommend(connId: string, database: string, table: string): Promise<GeneratorConfig[]>
    /** 预览若干行 */
    preview(connId: string, database: string, table: string, configs: GeneratorConfig[], rows: number, truncate?: boolean): Promise<{ columns: string[]; rows: Array<Record<string, any>> }>
    /** 保存的生成配置 */
    profiles(): Promise<GeneratorProfile[]>
    saveProfile(p: GeneratorProfile): Promise<GeneratorProfile>
    deleteProfile(id: string): Promise<void>
  }
  // 数据同步增强：差异预览
  sync: {
    preview(payload: {
      sourceConnId: string; sourceDatabase: string; sourceTable: string
      targetConnId: string; targetDatabase: string; targetTable?: string
      options?: SyncOptions
    }): Promise<SyncPreview>
  }
  // 文件
  file: {
    savePath(defaultName: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>
    openPath(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null>
    /** 把结果集写入文件（由主进程写盘，避免渲染层无 fs 权限）。dialect 决定 INSERT 脚本的标识符引号；columnTypes 用于 Excel 把日期/时间列写成日期单元格 */
    writeData(path: string, rows: Array<Record<string, any>>, format: 'csv' | 'json' | 'xlsx' | 'sql' | 'markdown', tableName?: string, dialect?: string, columnTypes?: Record<string, string>): Promise<{ ok: boolean; message: string }>
    /** 直接写出文本文件（SVG / Mermaid / 脚本等） */
    writeText(path: string, content: string): Promise<{ ok: boolean; message: string }>
    /** 读取文本文件（连接导入：.ncx / .json），自动按 BOM 识别 UTF-16 */
    readText(path: string): Promise<string | null>
  }
  // 系统剪贴板：网格粘贴读纯文本；走主进程 Electron clipboard，不受页面焦点/权限影响
  clipboard: {
    readText(): Promise<string>
    writeText(text: string): Promise<void>
  }
  // 备份还原
  restore: {
    /** 预检备份文件：格式、语句数、涉及的表/集合 */
    inspect(filePath: string): Promise<RestoreInspection>
    /** 启动还原作业（立刻返回 jobId，进度/日志通过 onJobProgress 推送） */
    start(opts: RestoreStartOptions): Promise<{ jobId: string; name: string }>
    pause(jobId: string): Promise<boolean>
    resume(jobId: string): Promise<boolean>
    cancel(jobId: string): Promise<boolean>
  }
  // 备份库
  backup: {
    list(connId: string, db: string): Promise<BackupFile[]>
    create(opts: BackupOptions): Promise<{ done: boolean; error?: string; name: string; filePath: string }>
    /** 启动备份作业并立刻返回 jobId，进度/日志通过 onJobProgress 推送 */
    start(opts: BackupOptions): Promise<{ jobId: string; name: string; filePath: string }>
    /** 暂停 / 继续 / 停止正在运行的备份作业 */
    pause(jobId: string): Promise<boolean>
    resume(jobId: string): Promise<boolean>
    cancel(jobId: string): Promise<boolean>
    read(connId: string, db: string, name: string): Promise<string>
    delete(connId: string, db: string, name: string): Promise<boolean>
    /** 重命名备份（返回新文件名） */
    rename(connId: string, db: string, name: string, newName: string): Promise<string>
    /** 复制备份（返回新文件名） */
    duplicate(connId: string, db: string, name: string): Promise<string>
    /** 跨库/跨连接粘贴备份 */
    paste(srcConnId: string, srcDb: string, name: string, dstConnId: string, dstDb: string): Promise<string>
    /** 从任意备份文件提取 SQL（弹出选择 / 保存对话框） */
    extractAny(): Promise<{ ok: boolean; cancelled?: boolean; path?: string }>
    /** 打开备份目录；带 name 时在资源管理器中选中该文件 */
    reveal(connId: string, db: string, name?: string): Promise<string>
    saveExtracted(connId: string, db: string, name: string, format?: 'sql' | 'json'): Promise<{ ok: boolean; path?: string }>
    tools(): Promise<{ mysqldump: boolean; mongodump: boolean; sqlcmd: boolean; pgdump: boolean; paths: Record<string, string> }>
    physical(opts: { connId: string; db: string; filePath?: string; serverPath?: string }): Promise<{ ok: boolean; message: string; filePath?: string; serverPath?: boolean; command?: string }>
  }
  // 导入字段映射
mapping: {
    /** 读取导入文件的表头、行数与样例，用于字段映射向导 */
    inspect(filePath: string): Promise<ImportInspection>
  }
  /** 导入导出配置复用 */
  transfer: {
    profiles(): Promise<TransferProfile[]>
    saveProfile(p: TransferProfile): Promise<TransferProfile>
    deleteProfile(id: string): Promise<void>
  }
  /** 表视图偏好（筛选 / 排序 / 页大小） */
  prefs: {
    get(key: string): Promise<TablePref | null>
    set(key: string, p: TablePref): Promise<void>
  }
  // 设置与信息
  app: {
    settings(): Promise<AppSettings>
    /** 配置恢复/凭据降级等一次性提示（状态栏展示，不弹窗） */
    storeNotice(): Promise<string[]>
    saveSettings(s: AppSettings): Promise<void>
    version(): Promise<string>
    /** 请求内置更新清单并比对版本 */
    checkUpdate(): Promise<UpdateCheckResult>
    /** 后台下载安装包；进度经 onUpdateDownloadProgress 推送，完成 resolve 本地路径 */
    downloadUpdate(url: string, version: string, fileName?: string, altUrl?: string): Promise<string>
    /** 取消正在进行的更新包下载 */
    cancelUpdateDownload(): Promise<void>
    /** 查询当前下载状态（重开弹窗时恢复进度 / 完成态） */
    updateDownloadState(): Promise<UpdateDownloadState>
    /** 用户点击「重启并更新」后安装已下载的安装包；成功后应用退出，由助手进程替换并重启。version 为清单声明的最新版本，用于校验安装包没拿错 */
    installUpdate(path: string, version?: string): Promise<void>
    /** 应用与运行环境信息（关于我们页） */
    systemInfo(): Promise<SystemInfo>
    openExternal(url: string): Promise<void>
    dataDir(): Promise<string>
    /** 打开运行日志所在目录，返回 app.log 的完整路径 */
    openLogDir(): Promise<string>
    /** 存储位置总览：根目录 + 各子目录 + 占用大小 */
    storage(): Promise<StorageInfo>
    /** 选择新的数据根目录（取消返回 null） */
    chooseDataRoot(): Promise<string | null>
    /** 应用新的根目录；copy=true 时先把现有数据复制过去。生效需重启 */
    applyDataRoot(dir: string | null, copy: boolean): Promise<{ ok: boolean; message: string; copied: number; failed: number }>
    /** 在资源管理器里打开某个子目录 */
    openStorageDir(kind: StorageKind): Promise<string>
    /** 重启应用（数据目录变更后使用） */
    /** 保存数据目录后重启进程；spawn 失败时返回 ok:false（此时应用不会退出） */
    relaunch(): Promise<{ ok: boolean; message?: string }>
    /** 页面内查找由渲染层自绘高亮实现（整页 findInPage 会误涂侧栏/状态栏），不设 IPC */
    quit(): Promise<void>
    /** 未保存检查通过后真正退出（放行主进程的 before-quit） */
    quitNow(): Promise<void>
    /** 用户在退出询问里点了「取消」，应用继续运行 */
    cancelQuit(): Promise<void>
    /** 订阅「即将退出」：渲染层借此询问未保存的查询，返回取消订阅函数 */
    onAboutToQuit(cb: () => void): () => void
    reload(): Promise<void>
    /** 读取窗口当前是否始终置顶 */
    isAlwaysOnTop(): Promise<boolean>
    /** 设置窗口是否始终置顶，返回系统实际状态 */
    setAlwaysOnTop(flag: boolean): Promise<boolean>
  }
  // 自绘标题栏窗口控制
  win: {
    minimize(): Promise<void>
    /** 切换最大化，返回切换后是否处于最大化 */
    toggleMaximize(): Promise<boolean>
    /** 当前是否最大化（标题栏按钮图标在「最大化／向下还原」间切换） */
    isMaximized(): Promise<boolean>
    close(): Promise<void>
  }
  // 作业进度推送
  onJobProgress(cb: (p: JobProgress) => void): () => void
  /** 更新包下载进度 / 状态推送，返回取消订阅函数 */
  onUpdateDownloadProgress(cb: (s: UpdateDownloadState) => void): () => void
  /** DDL 成功后主进程广播的对象树失效通知，渲染层据此刷新侧栏，返回取消订阅函数 */
  onTreeInvalidated(cb: (scope?: { connId?: string; db?: string } | null) => void): () => void
}
