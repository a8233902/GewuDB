import { MongoClient, Db, ObjectId, Long, Binary, Decimal128, type Collection, type Filter, type Document } from 'mongodb'
import { log } from '../services/log'
import { BaseAdapter, makeResult, sortKeys, isPlainBrowse, decodeBinaryValue, type QueryExecOptions } from './base'
import { bi } from '../../shared/i18n'
import { mongoFilterValues } from '../../shared/batchM'
import { parseMongoStatement, parseMongoShellValue, splitMongoStatements, isMongoShellMarker, type MongoStatement } from '../../shared/mongoShell'
import { mongoSampleSize, stableSortKeys } from '../../shared/batchL'
import { buildFilterTree, treeToMongo, splitFilterList } from '../../shared/filters'
import { safePageWindow } from '../../shared/security'
import type {
  DbObject, TableMeta, ColumnMeta, QueryResult, DataQueryOptions, DataPageResult, RowKey,
  ColumnDef, TableDesignPlan, IndexMeta, DbUser, ServerStatusItem, FilterCondition, TableProperties
} from '../../shared/types'

const SYSTEM_DBS = new Set(['admin', 'local', 'config'])

export class MongoAdapter extends BaseAdapter {
  /**
   * 建议值：聚合 $group + $sort + $limit 在服务端截断（原 distinct 命令把
   * 全部不同值拉回客户端再 slice，大表传输量无上限）；maxTimeMS 服务端超时。
   */
  async distinctValuesFresh(database: string, table: string, column: string, limit = 300): Promise<string[]> {
    const n = Math.max(1, Math.min(1000, limit))
    const rows = await this.db(database).collection(table).aggregate([
      { $match: { [column]: { $ne: null } } },
      { $group: { _id: `$${column}` } },
      { $sort: { _id: 1 } },
      { $limit: n }
    ], { maxTimeMS: 3000 }).toArray()
    return rows
      .map(r => r._id)
      .filter(v => v != null)
      .map(v => (typeof v === 'object' ? JSON.stringify(v) : String(v)))
      .filter(v => v !== '')
  }

  /** _id 键集续页状态：顺序翻页时记住上一页末尾 _id，深页不再 skip 全程扫描 */
  private keysetCache = new Map<string, { page: number; pageSize: number; lastId: any }>()
  protected override onMetaInvalidated(): void { this.keysetCache.clear() }

  private client: MongoClient | null = null
  /** client 是否借自 shared 适配器（P2-3：session 标签不复制 MongoClient 池，close 时不关借来的） */
  private clientBorrowed = false
  /** 借用本 client 的 session 标签数；shared 关闭时等借用者释放再真关 */
  private borrowers = 0
  private closePending = false

  private async releaseBorrower(): Promise<void> {
    this.borrowers = Math.max(0, this.borrowers - 1)
    if (this.closePending && this.borrowers === 0 && this.client) {
      const c = this.client
      this.client = null
      this.closePending = false
      try { await c.close() } catch (e) { log.warn('mongodb', e); /* ignore */ }
    }
  }

  /** shared 重建后借用指针跟随新 client，旧 client 等借用释放后关闭 */
  override setMetaPeer(peer: BaseAdapter | null): void {
    const old = this.metaPeer as MongoAdapter | null
    super.setMetaPeer(peer)
    if (this.clientBorrowed && old !== peer) {
      if (old) void old.releaseBorrower()
      const next = peer as MongoAdapter | null
      if (next) next.borrowers++
      this.client = next?.client || null
    }
  }
  private activeCursors = new Set<any>()
  private async drainCursor(cursor: any): Promise<any[]> {
    this.activeCursors.add(cursor)
    try { return await cursor.toArray() } finally { this.activeCursors.delete(cursor) }
  }

  async connect(): Promise<void> {
    // Mongo 操作按 db(name) 逐次选库、无会话状态，session 标签直接
    // 共享 shared 的 MongoClient（池 max 5 恒定），游标取消仍按适配器隔离
    const peer = this.metaPeer as MongoAdapter | null
    if (this.role === 'session' && peer?.client) {
      this.client = peer.client
      this.clientBorrowed = true
      peer.borrowers++
      await this.client.db('admin').command({ ping: 1 })
      return
    }
    const host = this.cfg.host.includes('://') ? this.cfg.host : `mongodb://${this.cfg.host}:${this.cfg.port || 27017}`
    const opts: any = {
      serverSelectionTimeoutMS: 15000,
      maxPoolSize: 5,
      appName: 'GewuDB'
    }
    // MongoDB 版本差异或成员地址不可达时，驱动默认的拓扑探测会一直重试到超时。
    if (!host.startsWith('mongodb+srv://') && !/[?&]replicaSet=/i.test(host) && host.indexOf(',') < 0) {
      opts.directConnection = true
    }
    if (this.cfg.user) {
      // Navicat 的连接文件/导出里密码可能是 URL 编码形式（如 %40 = @），解码后再认证。
      // 只解码真正的 %XX 转义序列；纯文本里的 % 保持原样。
      const pwd = this.cfg.password || ''
      let decoded = pwd
      try { if (/%[0-9a-fA-F]{2}/i.test(pwd)) decoded = decodeURIComponent(pwd) } catch (e) { log.warn('mongodb', e); /* 保留原文 */ }
      opts.auth = { username: this.cfg.user, password: decoded }
      opts.authSource = this.cfg.database || 'admin'
    }
    if (this.cfg.ssl?.enabled) {
      opts.tls = true
      opts.tlsAllowInvalidCertificates = !this.cfg.ssl.rejectUnauthorized
      // CA / 客户端证书：Node 驱动通过文件路径下发
      if (this.cfg.ssl.caPath) opts.tlsCAFile = this.cfg.ssl.caPath
      if (this.cfg.ssl.certPath) opts.tlsCertificateKeyFile = this.cfg.ssl.certPath
    }
    this.client = new MongoClient(host, opts)
    await this.client.connect()
    await this.client.db('admin').command({ ping: 1 })
  }

  async close(): Promise<void> {
    if (this.clientBorrowed) {
      const peer = this.metaPeer as MongoAdapter | null
      this.client = null
      this.clientBorrowed = false
      if (peer) await peer.releaseBorrower()
      return
    }
    if (this.borrowers > 0) { this.closePending = true; return }
    try { await this.client?.close() } catch (e) { log.warn('mongodb', e); /* ignore */ }
    this.client = null
  }

  async ping(): Promise<boolean> {
    if (!this.client) return false
    try { await this.client.db('admin').command({ ping: 1 }); return true } catch (e) { log.warn('mongodb', e); return false }
  }

  private db(name?: string): Db {
    if (!this.client) throw new Error(bi('连接未建立', 'Not connected'))
    return this.client.db(name || this.cfg.database || 'admin')
  }

  async listDatabases(): Promise<string[]> {
    if (!this.client) return []
    const r = await this.client.db().admin().listDatabases()
    return r.databases.map(d => d.name).filter(n => !SYSTEM_DBS.has(n)).sort()
  }

  async listObjectsFresh(database: string): Promise<DbObject[]> {
    // 一次 listCollections 即含 options.viewOn（原同查询发两次，第二次只为判视图）
    const cols = await this.db(database).listCollections({}, { nameOnly: false }).toArray()
    const out: DbObject[] = cols.map(c => ({
      kind: c.options && 'viewOn' in c.options ? 'view' as const : 'collection' as const,
      name: c.name, container: database,
      meta: { type: c.type }
    }))
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  async tableMetaFresh(database: string, collection: string): Promise<TableMeta> {
    const col = this.db(database).collection(collection)
    // L10：行数用 estimatedDocumentCount（元数据，原 countDocuments({}) 大集合全扫）；
    // 列推断采样加大到 200 且走 $sample 随机取样（原自然序前 50，稀疏字段易漏列），
    // $sample 不可用（视图等）回落 find limit；索引与采样并行。
    const count = await col.estimatedDocumentCount().catch(() => undefined)
    const sampleSize = mongoSampleSize(count)
    const [sample, idx] = await Promise.all([
      col.aggregate([{ $sample: { size: sampleSize } }], { maxTimeMS: 10000 }).toArray()
        .catch(e => { log.warn('mongodb', e); return col.find({}).limit(sampleSize).maxTimeMS(10000).toArray() }),
      col.indexes().catch(e => { log.warn('mongodb', e); return [] as any[] })
    ])
    const typeMap = new Map<string, Set<string>>()
    for (const doc of sample) {
      for (const [k, v] of Object.entries(doc)) {
        if (!typeMap.has(k)) typeMap.set(k, new Set())
        const t = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? (v instanceof ObjectId ? 'ObjectId' : (v as any).constructor?.name || 'object') : typeof v
        typeMap.get(k)!.add(t)
      }
    }
    const entries = [...typeMap.entries()].sort(([a], [b]) => (a === '_id' ? -1 : b === '_id' ? 1 : 0))
    const columns: ColumnMeta[] = entries.map(([name, types], i) => ({
      name,
      type: [...types].join(' | '),
      nullable: types.has('null'),
      defaultValue: null,
      primaryKey: name === '_id',
      autoIncrement: false,
      comment: '',
      ordinal: i + 1
    }))
    const indexes = (idx as any[]).map(i => ({ name: i.name || '', columns: Object.keys(i.key || {}), unique: !!i.unique, primary: i.name === '_id_' }))
    return { name: collection, kind: 'collection', columns, primaryKeys: ['_id'], rowCount: count, indexes, foreignKeys: [] }
  }

  /** 表属性：collStats 给行数/大小；无 DDL/外键/触发器概念，面板显示暂不支持 */
  override async tablePropertiesFresh(database: string, table: string): Promise<TableProperties> {
    const [base, s] = await Promise.all([
      super.tablePropertiesFresh(database, table),
      this.db(database).command({ collStats: table }).catch(e => { log.warn('mongodb', e); return null })
    ])
    try {
      if (!s) throw new Error('collStats unavailable')
      if (typeof s.count === 'number') base.rowCount = s.count
      if (typeof s.size === 'number') base.dataSize = s.size
      if (typeof s.totalIndexSize === 'number') base.indexSize = s.totalIndexSize
      if (typeof s.storageSize === 'number') base.totalSize = s.storageSize + (s.totalIndexSize || 0)
      if (typeof s.avgObjSize === 'number') base.avgRowLength = Math.round(s.avgObjSize)
    } catch (e) { log.warn('mongodb', e); /* ignore */ }
    base.supported = { ddl: false, indexes: true, foreignKeys: false, triggers: false }
    return base
  }

  async queryFresh(sql: string, database?: string, opts?: QueryExecOptions): Promise<QueryResult> {
    const t0 = Date.now()
    const statements = splitMongoStatements(sql)
    if (!statements.length) {
      throw new Error(bi('MongoDB 查询请传入 JSON 筛选、聚合管道数组，或 db.集合.方法(...) 形式', 'MongoDB query expects a JSON filter, an aggregation pipeline array, or db.collection.method(...) syntax'))
    }
    if (statements.length === 1) return this.queryOneFresh(statements[0], database, opts, t0)
    // 多语句逐条执行：每条一个结果集 + 一行清单；遇错即停，剩余标未执行，
    // 已执行的结果保留返回（不整段抛错把前面的结果吞掉）
    const batches: NonNullable<QueryResult['batches']> = []
    const resultSets: NonNullable<QueryResult['resultSets']> = []
    let last: QueryResult | null = null
    let error: string | undefined
    for (let i = 0; i < statements.length; i++) {
      const text = statements[i]
      const c0 = Date.now()
      try {
        const r = await this.queryOneFresh(text, database, opts, c0)
        last = r
        resultSets.push({ sql: text, result: r })
        batches.push({ sql: text, ok: true, status: 'ok', rowCount: r.rowCount, affectedRows: r.affectedRows, durationMs: Date.now() - c0 })
      } catch (e: any) {
        const msg = e?.message || String(e)
        batches.push({ sql: text, ok: false, status: 'error', rowCount: 0, durationMs: Date.now() - c0, error: msg })
        for (const rest of statements.slice(i + 1)) {
          batches.push({ sql: rest, ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
        }
        error = bi(`第 ${i + 1} 条语句执行失败：${msg}`, `Statement #${i + 1} failed: ${msg}`)
        break
      }
    }
    const done = batches.filter(b => b.status === 'ok').length
    return {
      columns: last?.columns || [],
      rows: last?.rows || [],
      rowCount: last?.rowCount || 0,
      affectedRows: last?.affectedRows,
      durationMs: Date.now() - t0,
      truncated: resultSets.some(r => r.result.truncated),
      info: error || bi(`已执行 ${done} 条语句`, `${done} statement(s) executed`),
      statements: statements.length,
      executed: batches.filter(b => b.status !== 'skipped').length,
      batches,
      resultSets,
      ...(error ? { error } : {})
    }
  }

  /** 解析标记/Extended JSON → 真 BSON 值（ObjectId/Date/Long/Decimal128/RegExp） */
  private materialize(v: any): any {
    if (Array.isArray(v)) return v.map(x => this.materialize(x))
    if (isMongoShellMarker(v)) {
      switch (v.__mongoType) {
        case 'ObjectId':
          if (!/^[0-9a-fA-F]{24}$/.test(v.value)) throw new Error(bi(`ObjectId 非法: ${v.value}`, `Invalid ObjectId: ${v.value}`))
          return new ObjectId(v.value)
        case 'ISODate': {
          const d = v.value ? new Date(v.value) : new Date()
          if (Number.isNaN(d.getTime())) throw new Error(bi(`ISODate 非法: ${v.value}`, `Invalid ISODate: ${v.value}`))
          return d
        }
        case 'NumberLong': return Long.fromString(v.value)
        case 'NumberInt': {
          const n = Number(v.value)
          if (!Number.isInteger(n)) throw new Error(bi(`NumberInt 非法: ${v.value}`, `Invalid NumberInt: ${v.value}`))
          return n
        }
        case 'NumberDecimal': return Decimal128.fromString(v.value)
        case 'RegExp': return new RegExp(v.value, (v.flags || '').replace('x', ''))
      }
    }
    if (v && typeof v === 'object') {
      const keys = Object.keys(v)
      // Extended JSON 单键形式：{"$oid":…}/{"$date":…}/{"$numberLong":…} 等
      if (keys.length === 1) {
        const k = keys[0]
        if (k === '$oid' && typeof v[k] === 'string') return this.materialize({ __mongoType: 'ObjectId', value: v[k] })
        if (k === '$date') return this.materialize({ __mongoType: 'ISODate', value: typeof v[k] === 'string' ? v[k] : String(v[k]?.$numberLong ?? v[k]) })
        if (k === '$numberLong') return Long.fromString(String(v[k]))
        if (k === '$numberInt') return Number(v[k])
        if (k === '$numberDecimal') return Decimal128.fromString(String(v[k]))
        if (k === '$regularExpression' && v[k] && typeof v[k] === 'object') {
          return new RegExp(String(v[k].pattern ?? ''), String(v[k].options ?? '').replace(/[^imsu]/g, ''))
        }
      }
      const out: Record<string, any> = {}
      for (const [k, val] of Object.entries(v)) out[k] = this.materialize(val)
      return out
    }
    return v
  }

  private async queryOneFresh(text: string, database: string | undefined, opts: QueryExecOptions | undefined, t0: number): Promise<QueryResult> {
    const db = this.db(database)
    let stmt: MongoStatement
    try {
      stmt = parseMongoStatement(text)
    } catch (e: any) {
      log.warn('mongodb', e)
      throw new Error(bi(`无法解析参数 JSON: ${e?.message || e}`, `Cannot parse argument JSON: ${e?.message || e}`))
    }
    if (stmt.bare !== undefined || !stmt.method) {
      throw new Error(bi('请使用 db.集合名.find({...}) 或 db.集合名.aggregate([...]) 形式指定集合', 'Specify the collection with db.collection.find({...}) or db.collection.aggregate([...])'))
    }
    const { collection, method } = stmt
    const argList = stmt.args.map(a => this.materialize(a))
    const arg = argList[0] ?? {}
    if (method === 'dropDatabase') {
      if (stmt.chain.length) throw new Error(bi(`暂不支持链式调用: ${stmt.chain[0].method}`, `Unsupported chained call: ${stmt.chain[0].method}`))
      await db.dropDatabase()
      return makeResult([{ dropped: db.databaseName }], t0, {
        maxRows: this.maxRowsLimit,
        info: bi(`已删除数据库 ${db.databaseName}`, `Database ${db.databaseName} dropped`)
      })
    }
    if (!collection) {
      throw new Error(bi(`暂不支持操作: ${method}`, `Unsupported operation: ${method}`))
    }
    const col = db.collection(collection)
    let docs: any[] = []
    let info = ''
    let affected: number | undefined
    const noChain = () => {
      if (stmt.chain.length) throw new Error(bi(`暂不支持链式调用: ${stmt.chain[0].method}`, `Unsupported chained call: ${stmt.chain[0].method}`))
    }
    switch (method) {
      case 'find': case 'findOne': {
        const cap = this.maxRowsLimit >= Number.MAX_SAFE_INTEGER - 1 ? 0 : this.maxRowsLimit + 1
        const projection = argList[1] && typeof argList[1] === 'object' && !Array.isArray(argList[1]) ? argList[1] : undefined
        let cursor: any = col.find(this.normalizeFilter(arg), projection ? { projection } : undefined)
        let limit = method === 'findOne' ? 1 : cap
        for (const call of stmt.chain) {
          const a0 = this.materialize(call.args[0])
          if (call.method === 'sort') cursor = cursor.sort(a0)
          else if (call.method === 'skip') cursor = cursor.skip(Math.max(0, Math.floor(Number(a0) || 0)))
          else if (call.method === 'limit') {
            const n = Math.max(0, Math.floor(Number(a0) || 0))
            limit = cap ? Math.min(n, cap) : n
          } else throw new Error(bi(`暂不支持链式调用: ${call.method}`, `Unsupported chained call: ${call.method}`))
        }
        if (limit) cursor = cursor.limit(limit)
        const timeoutMs = this.timeoutOf(opts)
        if (timeoutMs) cursor = cursor.maxTimeMS(timeoutMs)
        docs = await this.drainCursor(cursor)
        info = bi(`find: ${docs.length} 个文档`, `find: ${docs.length} document(s)`)
        break
      }
      case 'aggregate': {
        noChain()
        if (!Array.isArray(arg)) throw new Error(bi('aggregate 需要数组管道', 'aggregate requires an array pipeline'))
        const hasWriteStage = arg.some((st: any) => st && typeof st === 'object' && ('$out' in st || '$merge' in st))
        const cap = this.maxRowsLimit >= Number.MAX_SAFE_INTEGER - 1 ? 0 : this.maxRowsLimit + 1
        const pipeline = !hasWriteStage && cap ? [...arg, { $limit: cap }] : arg
        docs = await this.drainCursor(col.aggregate(pipeline, { maxTimeMS: this.timeoutOf(opts) || 60000 }))
        info = bi(`aggregate: ${docs.length} 个文档`, `aggregate: ${docs.length} document(s)`)
        break
      }
      case 'count': case 'countDocuments': {
        noChain()
        const n = await col.countDocuments(this.normalizeFilter(arg), this.timeoutOf(opts) ? { maxTimeMS: this.timeoutOf(opts) } : undefined)
        docs = [{ count: n }]; info = `count: ${n}`
        break
      }
      case 'estimatedDocumentCount': {
        noChain()
        const n = await col.estimatedDocumentCount()
        docs = [{ count: n }]; info = `count: ${n}`
        break
      }
      case 'distinct': {
        noChain()
        // distinct('字段', {筛选}) 或 distinct(['字段', {筛选}])
        const pair = Array.isArray(arg) ? arg : argList
        const key = String(pair[0] || '')
        if (!key) throw new Error(bi('distinct 需要字段名', 'distinct requires a field name'))
        const cap = this.maxRowsLimit >= Number.MAX_SAFE_INTEGER - 1 ? 1000000 : this.maxRowsLimit + 1
        const vals = (await this.drainCursor(col.aggregate([
          { $match: this.normalizeFilter(pair[1] || {}) },
          { $group: { _id: `$${key}` } },
          { $sort: { _id: 1 } },
          { $limit: cap }
        ], { maxTimeMS: this.timeoutOf(opts) || 60000 }))).map((r: any) => r._id)
        docs = vals.map(v => ({ value: v })); info = bi(`distinct ${key}: ${vals.length} 个值`, `distinct ${key}: ${vals.length} value(s)`)
        break
      }
      case 'insertOne': {
        noChain()
        const r = await col.insertOne(arg || {})
        docs = [{ insertedId: String(r.insertedId) }]
        affected = 1
        info = bi(`插入 1 个文档`, `Inserted 1 document`)
        break
      }
      case 'insertMany': {
        noChain()
        const list = Array.isArray(argList[0]) ? argList[0] : []
        if (!list.length) throw new Error(bi('insertMany 需要文档数组', 'insertMany requires an array of documents'))
        const r = await col.insertMany(list, { ordered: argList[1]?.ordered !== false })
        docs = [{ insertedCount: r.insertedCount }]
        affected = r.insertedCount
        info = bi(`插入 ${r.insertedCount} 个文档`, `Inserted ${r.insertedCount} document(s)`)
        break
      }
      case 'updateOne': case 'updateMany': case 'replaceOne': {
        noChain()
        const filter = this.normalizeFilter(argList[0] || {})
        const update = argList[1] || {}
        const upsert = !!argList[2]?.upsert
        if (method === 'replaceOne') {
          const r = await col.replaceOne(filter, update, { upsert })
          docs = [{ matched: r.matchedCount, modified: r.modifiedCount }]
          affected = r.modifiedCount
          info = bi(`替换：匹配 ${r.matchedCount}，修改 ${r.modifiedCount}`, `Replaced: matched ${r.matchedCount}, modified ${r.modifiedCount}`)
        } else {
          const r = method === 'updateOne'
            ? await col.updateOne(filter, update, { upsert })
            : await col.updateMany(filter, update, { upsert })
          docs = [{ matched: r.matchedCount, modified: r.modifiedCount }]
          affected = r.modifiedCount
          info = bi(`更新：匹配 ${r.matchedCount}，修改 ${r.modifiedCount}`, `Updated: matched ${r.matchedCount}, modified ${r.modifiedCount}`)
        }
        break
      }
      case 'deleteOne': case 'deleteMany': {
        noChain()
        const filter = this.normalizeFilter(arg || {})
        const r = method === 'deleteOne' ? await col.deleteOne(filter) : await col.deleteMany(filter)
        docs = [{ deleted: r.deletedCount }]
        affected = r.deletedCount
        info = bi(`删除 ${r.deletedCount} 个文档`, `Deleted ${r.deletedCount} document(s)`)
        break
      }
      case 'drop': {
        noChain()
        await col.drop()
        docs = [{ dropped: collection }]
        info = bi(`已删除集合 ${collection}`, `Collection ${collection} dropped`)
        break
      }
      default: throw new Error(bi(`暂不支持操作: ${method}`, `Unsupported operation: ${method}`))
    }
    return makeResult(docs, t0, { maxRows: this.maxRowsLimit, info, affectedRows: affected })
  }

  async pageFresh(opts: DataQueryOptions): Promise<DataPageResult> {
    const t0 = Date.now()
    const col = this.db(opts.database).collection(opts.table)
    let filter: Filter<Document> = {}
    if (opts.mongoFilter?.trim()) {
      try { filter = this.normalizeFilter(this.materialize(parseMongoShellValue(opts.mongoFilter))) }
      catch (e) { log.warn('mongodb', e); throw new Error(bi('筛选 JSON 格式错误', 'Invalid filter JSON')) }
    } else if (opts.conditions?.length || Object.keys(opts.filters || {}).length) {
      // 筛选面板准则 → Mongo 过滤器；and/or 与括号用 $and / $or 递归表达
      const list: FilterCondition[] = opts.conditions?.length
        ? opts.conditions
        : Object.entries(opts.filters || {}).map(([field, value]) => ({ field, op: 'contains' as const, value }))
      const built = treeToMongo(buildFilterTree(list), (c): any => {
        const v = c.value ?? ''
        const needsValue = c.op !== 'isNull' && c.op !== 'isNotNull'
        if (needsValue && v === '') return null
        switch (c.op) {
          case 'isNull': return { [c.field]: null }
          case 'isNotNull': return { [c.field]: { $ne: null } }
          // L10：contains 未锚定 $regex 大集合全扫不可避免（语义即子串）；已转义防 ReDoS 注入，取页/计数均带 maxTimeMS 上限
          case 'contains': return { [c.field]: { $regex: escapeRegex(v), $options: 'i' } }
          case 'notContains': return { [c.field]: { $not: { $regex: escapeRegex(v), $options: 'i' } } }
          case 'startsWith': return { [c.field]: { $regex: '^' + escapeRegex(v), $options: 'i' } }
          case 'endsWith': return { [c.field]: { $regex: escapeRegex(v) + '$', $options: 'i' } }
          // M9：数值/布尔字段用变体 $in 匹配，字符串字段仍命中自身
          case '=': { const vs = mongoFilterValues(String(v)); return vs.length > 1 ? { [c.field]: { $in: vs } } : { [c.field]: v } }
          case '<>': { const vs = mongoFilterValues(String(v)); return vs.length > 1 ? { [c.field]: { $nin: vs } } : { [c.field]: { $ne: v } } }
          // 多值：逗号/换行分隔，兼容 'a', 'b' 带引号格式（来自建议值多选 / 粘贴），生成 $in 条件
          case 'in': return { [c.field]: { $in: splitFilterList(v).flatMap(x => mongoFilterValues(x)) } }
          case 'notIn': return { [c.field]: { $nin: splitFilterList(v).flatMap(x => mongoFilterValues(x)) } }
          default: return { [c.field]: { [`$${c.op}`]: v } }
        }
      })
      if (built) filter = built
    }
    const plain = isPlainBrowse(opts)
    // L11：无显式排序默认 _id 序（走 _id 索引、翻页稳定）；显式排序补 _id tiebreaker
    const keys = stableSortKeys(sortKeys(opts), ['_id'])
    const { page: pageNo, pageSize, offset } = safePageWindow(opts.page, opts.pageSize)
    // _id 单键排序顺序翻页走键集续页：filter 追加 _id > 上页末尾，skip=0，
    // 深页成本恒为单页（_id 索引定位）；跳页/其它排序保守走 skip（语义不变）。
    const keysetKey = `${opts.database}\0${opts.table}\0${JSON.stringify(filter)}\0${keys.map(k => k.field + k.order).join(',')}`
    const cached = this.keysetCache.get(keysetKey)
    const useKeyset = keys.length === 1 && keys[0].field === '_id' && offset > 0
      && cached && cached.page === pageNo - 1 && cached.pageSize === pageSize
    const findFilter: Filter<Document> = useKeyset
      ? { $and: [filter, { _id: keys[0].order === 'desc' ? { $lt: cached!.lastId } : { $gt: cached!.lastId } }] } as Filter<Document>
      : filter
    let cursor = col.find(findFilter).skip(useKeyset ? 0 : offset).limit(pageSize).maxTimeMS(30000)
    if (keys.length) {
      cursor = cursor.sort(Object.fromEntries(keys.map(k => [k.field, k.order === 'desc' ? -1 : 1]))).allowDiskUse(true)
    }
    // 计数与取页并行；筛选计数 15s 缓存（翻页不再每页 countDocuments 全扫），
    // 裸表用 estimatedDocumentCount（元数据毫秒级）
    const [total, docs] = await Promise.all([
      plain
        ? col.estimatedDocumentCount()
        : this.cachedCount(opts.database, opts.table, JSON.stringify(filter),
            () => col.countDocuments(filter, { maxTimeMS: 30000 })),
      cursor.toArray()
    ])
    if (keys.length === 1 && keys[0].field === '_id' && docs.length) {
      this.keysetCache.set(keysetKey, { page: pageNo, pageSize, lastId: docs[docs.length - 1]._id })
    }
    const res = makeResult(docs, t0, { maxRows: Math.max(this.maxRowsLimit, pageSize) })
    return { ...res, total, totalEstimated: plain }
  }

  async insertFresh(database: string, table: string, row: Record<string, any>) {
    try {
      const r = await this.db(database).collection(table).insertOne(this.toDoc(row))
      return { ok: true, message: bi(`已插入文档 ${r.insertedId}`, `Inserted document ${r.insertedId}`) }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async updateFresh(database: string, table: string, key: RowKey, row: Record<string, any>) {
    const f = this.normalizeFilter(key)
    if (!Object.keys(f).length) return { ok: false, message: bi('缺少定位条件', 'Missing row key') }
    const doc = this.toDoc(row)
    delete doc._id
    if (!Object.keys(doc).length) return { ok: false, message: bi('没有需要修改的字段', 'No fields to update') }
    try {
      const col = this.db(database).collection(table)
      // 网格/表单里的值一律是字符串，直接 $set 会把 number 写成 "20"（类型被改掉）。
      const patch = await this.restoreTypes(col, f, doc)
      const r = await col.updateOne(f, { $set: patch })
      // 匹配 0 条时老实现照样回 ok，界面上就是「改了没反应」。明确报错，让用户知道行定位失效。
      if (!r.matchedCount) {
        return { ok: false, message: bi('未匹配到文档（_id 可能已失效），请刷新后重试', 'No document matched (stale _id?); refresh and retry') }
      }
      return { ok: true, message: bi(`已更新 ${r.modifiedCount} 个文档`, `Updated ${r.modifiedCount} document(s)`) }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  async removeFresh(database: string, table: string, key: RowKey) {
    const f = this.normalizeFilter(key)
    if (!Object.keys(f).length) return { ok: false, message: bi('缺少定位条件', 'Missing row key') }
    try {
      const r = await this.db(database).collection(table).deleteOne(f)
      if (!r.deletedCount) {
        return { ok: false, message: bi('未匹配到文档（_id 可能已失效），请刷新后重试', 'No document matched (stale _id?); refresh and retry') }
      }
      return { ok: true, message: bi(`已删除 ${r.deletedCount} 个文档`, `Deleted ${r.deletedCount} document(s)`) }
    } catch (e: any) { return { ok: false, message: e.message } }
  }

  /**
   * 按现有文档的字段类型还原待写入的值（编辑单元格 → 字符串 → 原类型）。
   * 只在「新值是字符串」时探测，取一条文档做类型参照，读失败就原样写入。
   */
  private async restoreTypes(col: Collection<Document>, filter: Filter<Document>, patch: Record<string, any>): Promise<Record<string, any>> {
    const strKeys = Object.keys(patch).filter(k => typeof patch[k] === 'string')
    if (!strKeys.length) return patch
    let cur: Document | null = null
    try {
      const projection: Document = {}
      for (const k of strKeys) projection[k] = 1
      cur = await col.findOne(filter, { projection })
    } catch (e) { log.warn('mongodb', e); return patch }
    if (!cur) return patch
    const out = { ...patch }
    for (const k of strKeys) {
      const old = cur[k]
      const v = out[k] as string
      if (typeof old === 'number' && v.trim() !== '' && Number.isFinite(Number(v))) out[k] = Number(v)
      else if (typeof old === 'boolean' && (v === 'true' || v === 'false')) out[k] = v === 'true'
      else if (old instanceof ObjectId && /^[0-9a-fA-F]{24}$/.test(v)) out[k] = new ObjectId(v)
      else if (old && typeof old === 'object' && (old as any)._bsontype === 'Long' && /^-?\d+$/.test(v)) out[k] = Long.fromString(v)
    }
    return out
  }

  async cancel(): Promise<void> {
    const cursors = [...this.activeCursors]
    this.activeCursors.clear()
    await Promise.all(cursors.map(async c => { try { await c.close() } catch (e) { log.warn('mongodb', e) } }))
  }

  /** 批量写入：insertMany（真实批量，非逐条） */
  async insertManyFresh(database: string, table: string, rows: Record<string, any>[]) {
    if (!rows.length) return { ok: true, message: bi('没有需要写入的行', 'No rows to write') }
    try {
      const docs = rows.map(r => this.toDoc(r))
      const r = await this.db(database).collection(table).insertMany(docs, { ordered: true })
      return { ok: true, message: bi(`已插入 ${r.insertedCount} 个文档`, `Inserted ${r.insertedCount} document(s)`) }
    } catch (e: any) { return { ok: false, message: e?.message || String(e) } }
  }

  // ——— 集合设计（MongoDB 无固定结构，提供有限支持） ———
  async createTableWithColumnsFresh(database: string, table: string, _columns: ColumnDef[]): Promise<string[]> {
    await this.db(database).createCollection(table)
    return [`db.createCollection("${table}")`]
  }

  async alterTableFresh(_database: string, _table: string, _plan: TableDesignPlan): Promise<string[]> {
    throw new Error(bi('MongoDB 为无模式集合，不支持表结构设计器；请在 JSON 视图中直接编辑文档', 'MongoDB collections are schema-less; use the JSON view to edit documents'))
  }

  async objectDefinition(database: string, kind: string, name: string): Promise<string> {
    const db = this.db(database)
    const info = await db.listCollections({ name }, { nameOnly: false }).toArray()
    const options = (info[0] as any)?.options || {}
    const header = kind === 'view' ? '// MongoDB view' : '// MongoDB collection options'
    return `${header}\n${JSON.stringify(options, null, 2)}`
  }

  // ——— 对象管理（DDL） ———
  async createDatabaseFresh(name: string): Promise<void> {
    // MongoDB 需写入一个集合才会真正建库，创建一个标记集合
    await this.db(name).createCollection('_gewudb_init')
  }
  async dropDatabaseFresh(name: string): Promise<void> {
    await this.db(name).dropDatabase()
  }
  async createObjectFresh(database: string, _kind: string, name: string): Promise<void> {
    await this.db(database).createCollection(name)
  }
  async dropObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind === 'view') {
      await this.db(database).command({ drop: name })
    } else {
      await this.db(database).collection(name).drop()
    }
  }
  async renameObjectFresh(database: string, kind: string, oldName: string, newName: string): Promise<void> {
    if (kind === 'view') throw new Error(bi('不支持重命名视图，请删除后重建', 'Cannot rename a view; drop and recreate it'))
    await this.db(database).collection(oldName).rename(newName)
  }
  async truncateObjectFresh(database: string, kind: string, name: string): Promise<void> {
    if (kind !== 'collection') throw new Error(bi('仅支持清空集合', 'Only collections can be truncated'))
    await this.db(database).collection(name).deleteMany({})
  }

  /** 复制集合：读取全部文档写入新集合；targetDb 支持跨库粘贴 */
  async copyTableFresh(database: string, table: string, newName: string, withData: boolean, targetDb?: string): Promise<string[]> {
    const src = this.db(database)
    const tgt = this.db(targetDb || database)
    await tgt.createCollection(newName)
    if (withData) {
      const cursor = src.collection(table).find({}).batchSize(500)
      let batch: any[] = []
      for await (const doc of cursor) {
        batch.push(doc)
        if (batch.length >= 500) { await tgt.collection(newName).insertMany(batch as any[]); batch = [] }
      }
      if (batch.length) await tgt.collection(newName).insertMany(batch as any[])
    }
    return [`db.${table}.copyTo("${newName}")`]
  }

  /** 把 JSON 中的 {"_id":"xxxx"} 转成 ObjectId，便于按 _id 精确定位 */
  // ——— 索引 / 服务器信息 ———
  async createIndexFresh(database: string, table: string, index: IndexMeta): Promise<string> {
    const spec: Record<string, 1 | -1> = {}
    for (const c of index.columns) spec[c] = 1
    await this.db(database).collection(table).createIndex(spec, { name: index.name, unique: index.unique })
    return `db.${table}.createIndex(${JSON.stringify(spec)}, { name: "${index.name}", unique: ${!!index.unique} })`
  }
  async dropIndexFresh(database: string, table: string, name: string): Promise<string> {
    await this.db(database).collection(table).dropIndex(name)
    return `db.${table}.dropIndex("${name}")`
  }
  async users(): Promise<DbUser[]> {
    try {
      const res: any = await this.client!.db('admin').command({ usersInfo: 1 })
      return (res.users || []).map((u: any) => ({
        name: u.user,
        host: u.db,
        superuser: (u.roles || []).some((r: any) => r.role === 'root' || r.role === 'userAdminAnyDatabase'),
        canLogin: true,
        note: (u.roles || []).map((r: any) => r.role).join(', ')
      }))
    } catch (e: any) {
      return [{ name: '-', note: e?.message || String(e) }]
    }
  }
  async serverStatus(): Promise<ServerStatusItem[]> {
    const out: ServerStatusItem[] = []
    try {
      const s: any = await this.client!.db('admin').command({ serverStatus: 1 })
      const push = (k: string, v: any, group: string) => { if (v !== undefined && v !== null && v !== '') out.push({ key: k, value: String(v), group }) }
      push('host', s.host, 'Server')
      push('version', s.version, 'Server')
      push('uptime_sec', s.uptime, 'Server')
      push('connections.current', s.connections?.current, 'Connections')
      push('connections.available', s.connections?.available, 'Connections')
      push('connections.totalCreated', s.connections?.totalCreated, 'Connections')
      push('opcounters.query', s.opcounters?.query, 'Operations')
      push('opcounters.insert', s.opcounters?.insert, 'Operations')
      push('opcounters.update', s.opcounters?.update, 'Operations')
      push('opcounters.delete', s.opcounters?.delete, 'Operations')
      push('mem.resident_MB', s.mem?.resident, 'Memory')
      push('mem.virtual_MB', s.mem?.virtual, 'Memory')
      push('network.bytesIn', s.network?.bytesIn, 'Network')
      push('network.bytesOut', s.network?.bytesOut, 'Network')
      push('metrics.cursor.open.total', s.metrics?.cursor?.open?.total, 'Metrics')
      const dbStats: any = await this.client!.db('admin').stats().catch(() => null)
      push('storageSize_MB', dbStats ? (dbStats.storageSize / 1024 / 1024).toFixed(1) : undefined, 'Storage')
      push('dataSize_MB', dbStats ? (dbStats.dataSize / 1024 / 1024).toFixed(1) : undefined, 'Storage')
    } catch (e: any) {
      out.push({ key: 'error', value: e?.message || String(e), group: 'Error' })
    }
    return out
  }
  async explain(sqlText: string, database?: string, timeoutMs = 0): Promise<QueryResult> {
    const t0 = Date.now()
    const text = sqlText.trim()
    let stmt: MongoStatement
    try { stmt = parseMongoStatement(splitMongoStatements(text)[0] || text) } catch (e: any) {
      throw new Error(bi(`执行计划失败：${e?.message || e}`, `Explain failed: ${e?.message || e}`))
    }
    if (!stmt.collection || !['find', 'findOne', 'aggregate'].includes(stmt.method)) {
      throw new Error(bi('执行计划仅支持 db.集合.find(...) / .aggregate(...) 形式', 'Explain supports db.collection.find(...) / .aggregate(...) only'))
    }
    const coll = stmt.collection
    const op = stmt.method
    const db = this.db(database)
    try {
      const parsed: any = this.materialize(stmt.args[0] ?? {})
      const cmd: any = op === 'aggregate'
        ? { aggregate: coll, pipeline: Array.isArray(parsed) ? parsed : [], cursor: {}, explain: true }
        : { explain: { find: coll, filter: parsed || {} }, verbosity: 'executionStats' }
      const res: any = await db.command(cmd, timeoutMs ? { maxTimeMS: timeoutMs } as any : undefined)
      return makeResult([{ plan: JSON.stringify(res, null, 2) }], t0, { maxRows: 10 })
    } catch (e: any) {
      throw new Error(bi(`执行计划失败：${e?.message || e}`, `Explain failed: ${e?.message || e}`))
    }
  }

  private normalizeFilter(obj: any): Filter<Document> {
    if (!obj || typeof obj !== 'object') return {}
    const out: any = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k === '_id') {
        // 24 位十六进制串 / ObjectId 实例 → ObjectId；空对象是无法定位的脏键，直接丢掉
        if (typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v)) { out._id = new ObjectId(v); continue }
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          if (typeof (v as any).toHexString === 'function') { out._id = v; continue }
          if (!Object.keys(v).length) continue
          // {_id: {$in: ['24位hex', …]}} 里的字符串同样转 ObjectId
          const conv = (x: any) => typeof x === 'string' && /^[0-9a-fA-F]{24}$/.test(x) ? new ObjectId(x) : x
          const ops: any = {}
          for (const [op, ov] of Object.entries(v)) ops[op] = Array.isArray(ov) ? ov.map(conv) : conv(ov)
          out._id = ops
          continue
        }
        out._id = v
        continue
      }
      if (Array.isArray(v)) {
        // $and/$or 数组内的子筛选同样归一（_id 字符串转 ObjectId）
        out[k] = v.map(x => x && typeof x === 'object' && !Array.isArray(x)
          && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null)
          ? this.normalizeFilter(x) : x)
      } else if (v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) out[k] = this.normalizeFilter(v)
      else out[k] = v
    }
    return out
  }

  private toDoc(row: Record<string, any>): Document {
    const out: any = {}
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined) continue
      if (k === '_id') {
        out._id = typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v) ? new ObjectId(v) : v
      } else {
        const bin = decodeBinaryValue(v)
        out[k] = bin ? new Binary(bin) : v
      }
    }
    return out
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
