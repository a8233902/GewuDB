import { existsSync } from 'node:fs'
import { log } from './log'
import { BackupBodyWriter, moveBackupBody } from './backupWrite'
import type {
  JobConfig, JobProgress, ConnectionConfig, DbType, StructureSyncItem, StructureSyncOptions, TableDiff, RestoreOptions,
  SyncOptions, SyncPreview, FieldMapping, BackupTypes, DbObject
} from '../../shared/types'
import type { BaseAdapter } from '../db/base'
import { quoteIdent, bracketIdent, smartSplit } from '../db/base'
import { store } from './store'
import { bi } from '../../shared/i18n'
import { applySequenceStarts, createContext, generateRows, loadForeignRefs, recommendAll } from './generators'
import { compareStructures, foreignKeyStatements, indexStatements, tablePlan } from './structure'
import { stripSqlComments } from './restore'
import { readTableFileAsync, tsvChunks, xmlChunks, assertImportFileSize } from './tabular'
import { streamTextChunks, writeRowBatchesToFile } from './exporters'
import { isNb3Name, readNb3Meta, writeNb3FromBodyFile, streamBackupLines, readBackupBodyStreaming, type Nb3Entry, type Nb3Meta } from './nb3'
import { sqlLiteral as sqlLiteralShared, cellText } from './valueLiteral'
import { binaryText } from '../../shared/security'
import { formatMySqlDdl, mysqlViewCreate, numericVersion, routineCreate, triggerCreate } from './ddlFormat'

type ProgressCb = (p: JobProgress) => void


/** 分批读取整表（每批 5000 行），避免一次性 pageSize=1000万 造成 OOM */
type PageOpts = { database: string; table: string; filters?: any; conditions?: any[]; sort?: any; whereSql?: string }
/** H5：逐页产出，调用方逐批处理，不攒整表。 */
async function* iteratePages(a: BaseAdapter, opts: PageOpts): AsyncGenerator<{ rows: any[]; total: number; columns: string[] }> {
  const PAGE = 5000
  let columns: string[] = []
  let page = 1
  for (;;) {
    const r = await a.page({ ...opts, page, pageSize: PAGE } as any)
    columns = r.columns?.length ? r.columns : columns
    const total = Number(r.total || 0)
    yield { rows: r.rows, total, columns }
    // W-03：total 可能是 information_schema / reltuples 估算值，只用于进度展示；
    // 终止条件只看实际取回行数，避免估算偏小时静默少导数据。
    if (r.rows.length < PAGE) break
    page++
  }
}

const SQL_TYPES: Record<DbType, (s: string) => string> = {
  mysql: s => quoteIdent(s, '`'),
  mariadb: s => quoteIdent(s, '`'),
  mssql: s => bracketIdent(s),
  mongodb: s => s,
  postgres: s => quoteIdent(s, '"'),
  sqlite: s => quoteIdent(s, '"'),
  redis: s => s
}

/** L3：sqlLiteral/cellText 共享实现见 valueLiteral.ts；jobs 版对象值写 JSON 字面量 */
const sqlLiteral = (v: unknown, type: DbType): string => sqlLiteralShared(v, type, { jsonObject: true })

/**
 * 类型感知的值相等判定。
 *
 * 数据传输/同步时源库与目标库返回的值类型未必一致：
 *  - DECIMAL：源 `564.84`、目标 `564.8400`（精度串不同但数值相等）
 *  - 数字列：源是 JS number 9、目标是字符串 '9'
 * 旧代码用 String(a) !== String(b) 比较，把这类等价行全判成「待更新」，
 * 991 行同数据也能报出 991 处变更。这里按列类型归一化后再比较。
 */
function valuesEqual(a: any, b: any, columnType?: string): boolean {
  if (a === b) return true
  const ba = binaryText(a), bb = binaryText(b)
  if (ba || bb) return !!ba && ba === bb
  // NULL / undefined / 空串：数据同步语义里都视为「无值」
  const empty = (v: any) => v === null || v === undefined || v === ''
  if (empty(a) || empty(b)) return empty(a) && empty(b)
  const t = String(columnType || '').toUpperCase()
  // 数值类：DECIMAL(12,2) 的 564.84 与 564.8400 必须相等
  if (/^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|BIT|NUMBER)/.test(t)) {
    const na = Number(a), nb = Number(b)
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb
  }
  // 日期时间类：字符串与 Date、'2026-12-14' 与 '2026-12-14 00:00:00' 按时间戳归一
  if (/^(DATE|DATETIME|TIMESTAMP|TIME|YEAR)/.test(t)) {
    const da = new Date(a as any).getTime(), db = new Date(b as any).getTime()
    if (Number.isFinite(da) && Number.isFinite(db)) return da === db
  }
  return String(a) === String(b)
}

/** 构建 列名→类型 的映射，供 valuesEqual 判定 */
function columnTypeMap(meta: { columns: Array<{ name: string; type: string }> } | null | undefined): Map<string, string> {
  const m = new Map<string, string>()
  for (const c of meta?.columns || []) m.set(c.name, c.type)
  return m
}

/** 推断列类型（导入建表用，P2-2 分块版）：全量扫描语义不变，每 5 万行让出事件循环 */
async function inferTypeAsync(rows: Array<Record<string, any>>, column: string, type: DbType): Promise<string> {
  let seen = false
  let allInt = true
  let allNum = true
  let allDate = true
  let allShort = true
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i][column]
    if (v !== null && v !== undefined && v !== '') {
      seen = true
      if (!(typeof v === 'number' && Number.isInteger(v))) allInt = false
      if (typeof v !== 'number') allNum = false
      if (!(v instanceof Date || /^\d{4}-\d{2}-\d{2}/.test(String(v)))) allDate = false
      if (String(v).length > 255) allShort = false
    }
    if (i > 0 && i % 50000 === 0) await new Promise(r => setImmediate(r))
  }
  if (!seen) return type === 'mssql' ? 'NVARCHAR(255)' : 'VARCHAR(255)'
  if (allInt) return 'BIGINT'
  if (allNum) return 'DECIMAL(18,4)'
  if (allDate) return type === 'mssql' ? 'DATETIME2' : 'DATETIME'
  if (allShort) return type === 'mssql' ? 'NVARCHAR(255)' : 'VARCHAR(255)'
  return 'TEXT'
}

interface RestoreState {
  fkOff: boolean
  tx: boolean
  stopped: boolean
  backups: Map<string, { bak: string; kind: string }>
  defs: Array<{ kind: string; name: string; def: string }>
  adapter: BaseAdapter | null
}

export class JobEngine {
  private jobs = new Map<string, { config: JobConfig; cancelled: boolean; paused: boolean; startedAt: number }>()
  private listeners = new Set<ProgressCb>()
  private logsById = new Map<string, string[]>()
  private backupWriters = new Map<string, BackupBodyWriter>()

  onProgress(cb: ProgressCb): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private emit(p: JobProgress): void {
    for (const l of this.listeners) { try { l(p) } catch (e) { log.warn('jobs', e); /* ignore */ } }
  }

  isCancelled(id: string): boolean { return this.jobs.get(id)?.cancelled ?? false }

  /** 追加一行 信息日志（`[BAK] ...`）并立即推送 */
  private lg(id: string, line: string, extra?: { rows?: number }): void {
    if (this.last.get(id)?.done) return
    const arr = this.logsById.get(id) || []
    arr.push(line)
    // 日志上限 2000 行，防止长作业内存与 IPC 膨胀
    if (arr.length > 2000) arr.splice(0, arr.length - 2000)
    this.logsById.set(id, arr)
    const j = this.jobs.get(id)
    const prev = this.last.get(id)
    const prog: JobProgress = {
      jobId: id,
      kind: j?.config.kind || 'backup',
      phase: prev?.phase || '备份中',
      current: prev?.current || 0,
      total: prev?.total || 0,
      message: prev?.message || '',
      done: false,
      logs: [...arr],
      rows: extra?.rows ?? prev?.rows ?? 0,
      startedAt: j?.startedAt,
      paused: j?.paused
    }
    this.last.set(id, prog)
    this.emit(prog)
  }

  /** 暂停点：作业在表边界处等待，直到继续或停止 */
  private async gate(id: string): Promise<void> {
    let ticks = 0
    while (this.jobs.get(id)?.paused && !this.isCancelled(id)) {
      await new Promise(r => setTimeout(r, 250))
      if (++ticks % 4 === 0) {
        const j = this.jobs.get(id)
        const prev = this.last.get(id)
        if (j && prev) this.emit({ ...prev, paused: true, logs: [...(this.logsById.get(id) || [])], startedAt: j.startedAt })
      }
    }
  }

  /** 立刻把暂停/停止标志推给 UI（作业要等到当前表处理完才真正停下） */
  private flag(id: string, patch: { paused?: boolean; cancelled?: boolean }): void {
    const prev = this.last.get(id)
    if (prev?.done) return
    const j = this.jobs.get(id)
    if (!prev || !j) return
    const prog: JobProgress = { ...prev, ...patch, logs: [...(this.logsById.get(id) || [])], startedAt: j.startedAt }
    this.last.set(id, prog)
    this.emit(prog)
  }

  pause(id: string): boolean {
    const j = this.jobs.get(id)
    if (!j || j.cancelled) return false
    j.paused = true
    this.flag(id, { paused: true })
    return true
  }

  resume(id: string): boolean {
    const j = this.jobs.get(id)
    if (!j) return false
    j.paused = false
    this.lg(id, bi('[备份] 已继续', '[BAK] Resume'))
    this.flag(id, { paused: false })
    return true
  }

  async preflight(cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<{ ok: boolean; message: string; preview?: string[] }> {
    try {
      if (cfg.kind === 'export' || cfg.kind === 'backup') {
        if (!cfg.filePath) return { ok: false, message: bi('请选择保存路径', 'Please choose a save path') }
      }
      if (cfg.kind === 'import') {
        if (!cfg.filePath || !existsSync(cfg.filePath)) return { ok: false, message: bi('源文件不存在', 'Source file does not exist') }
      }
      if (cfg.kind === 'restore') {
        if (!cfg.filePath || !existsSync(cfg.filePath)) return { ok: false, message: bi('备份文件不存在', 'Backup file does not exist') }
        if (!cfg.sourceDatabase) return { ok: false, message: bi('请选择要还原到的数据库', 'Please choose the target database') }
        const a = getAdapter(cfg.sourceConnId)
        if (!a) return { ok: false, message: bi('连接未建立，请先连接', 'Not connected; please connect first') }
        return { ok: true, message: bi('预检通过', 'Preflight passed') }
      }
      if (cfg.kind === 'transfer' || cfg.kind === 'sync' || cfg.kind === 'structsync') {
        if (!cfg.sourceConnId || !cfg.targetConnId) return { ok: false, message: bi('请选择源连接和目标连接', 'Please select source and target connections') }
        if (!cfg.sourceDatabase || !cfg.targetDatabase!) return { ok: false, message: bi('请选择源库和目标库', 'Please select source and target databases') }
        if (cfg.kind === 'structsync') {
          const src = getAdapter(cfg.sourceConnId)
          const dst = getAdapter(cfg.targetConnId)
          if (!src || !dst) return { ok: false, message: bi('源或目标连接未建立，请先连接', 'Source or target connection is not established; please connect first') }
          const tables: string[] = (cfg.options?.tables as string[]) || []
          if (!tables.length) return { ok: false, message: bi('请至少选择一张需要同步的表', 'Please select at least one table to sync') }
          return { ok: true, message: bi(`准备同步 ${tables.length} 张表的结构`, `Ready to sync structure of ${tables.length} table(s)`) }
        }
        if (!cfg.sourceTable) return { ok: false, message: bi('请选择要处理的表', 'Please select a table to process') }
        const src = getAdapter(cfg.sourceConnId)
        const dst = getAdapter(cfg.targetConnId)
        if (!src || !dst) return { ok: false, message: bi('源或目标连接未建立，请先连接', 'Source or target connection is not established; please connect first') }
        const sm = await src.tableMeta(cfg.sourceDatabase, cfg.sourceTable)
        const preview = [bi(`源: ${cfg.sourceTable} (${sm.columns.length} 列, ${sm.primaryKeys.join(',') || '无主键'})`, `Source: ${cfg.sourceTable} (${sm.columns.length} columns, ${sm.primaryKeys.join(',') || 'no primary key'})`)]
        try {
          const tm = await dst.tableMeta(cfg.targetDatabase!, cfg.targetTable || cfg.sourceTable)
          preview.push(bi(`目标: ${cfg.targetTable || cfg.sourceTable} (${tm.columns.length} 列)`, `Target: ${cfg.targetTable || cfg.sourceTable} (${tm.columns.length} columns)`))
          const missing = sm.columns.map(c => c.name).filter(n => !tm.columns.some(c => c.name === n))
          if (missing.length) preview.push(bi(`⚠ 目标缺少列: ${missing.join(', ')}`, `⚠ Target missing columns: ${missing.join(', ')}`))
        } catch (e) { log.warn('jobs', e); preview.push(bi('目标表不存在，将在传输时自动创建', 'Target table does not exist; it will be created during transfer')) }
        return { ok: true, message: bi('预检通过', 'Preflight passed'), preview }
      }
      const a = getAdapter(cfg.sourceConnId)
      if (!a) return { ok: false, message: bi('连接未建立，请先连接', 'Not connected; please connect first') }
      if (cfg.kind === 'query' && !cfg.sql?.trim()) return { ok: false, message: bi('SQL 语句为空', 'SQL statement is empty') }
      return { ok: true, message: bi('预检通过', 'Preflight passed') }
    } catch (e: any) { return { ok: false, message: e.message || String(e) } }
  }

  start(cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): string {
    // M6：已完成作业记录上限 50，淘汰最旧（运行中的不淘汰）
    const finished = [...this.jobs.keys()].filter(k => this.last.get(k)?.done)
    while (finished.length > 50) {
      const old = finished.shift()!
      this.jobs.delete(old); this.logsById.delete(old); this.last.delete(old); this.backupWriters.delete(old)
    }
    const id = `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    this.jobs.set(id, { config: cfg, cancelled: false, paused: false, startedAt: Date.now() })
    this.logsById.set(id, [])
    this.p(id, bi('准备中', 'Preparing'), 0, 1, cfg.name || '')
    // 异步执行，不阻塞 IPC
    void this.dispatch(id, cfg, getAdapter)
    return id
  }

  progress(id: string): JobProgress | null {
    return this.last.get(id) || null
  }

  /** 启动并等待作业结束（供调度器等场景使用） */
  runAndWait(cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<JobProgress> {
    const id = this.start(cfg, getAdapter)
    return new Promise(resolve => {
      const timer = setInterval(() => {
        const p = this.last.get(id)
        if (p?.done) { clearInterval(timer); clearTimeout(guard); resolve(p) }
      }, 250)
      // 兜底：适配器丢失等极端情况导致的悬挂（结束时会清除，避免占用事件循环）
      const guard = setTimeout(() => {
        clearInterval(timer)
        resolve(this.last.get(id) || { jobId: id, kind: cfg.kind, phase: bi('超时', 'Timeout'), current: 0, total: 1, message: '', done: true, error: bi('作业超时未返回', 'Job timed out') })
      }, 12 * 60 * 60 * 1000)
    })
  }

  cancel(id: string): void {
    const j = this.jobs.get(id)
    if (!j || this.last.get(id)?.done) return
    j.cancelled = true
    j.paused = false
    this.flag(id, { cancelled: true, paused: false })
    // 底层 await 若永不返回（死连接/驱动挂起），取消不能变僵尸胶囊：
    // 宽限期后强制终态；dispatch 后续收尾被 p() 的终态守卫挡住，不会复活。
    const timer = setTimeout(() => {
      if (!this.last.get(id)?.done) this.p(id, bi('已停止', 'Stopped'), 0, 1, '', true)
    }, 15000)
    timer.unref?.()
  }

  private last = new Map<string, JobProgress>()

  private p(id: string, phase: string, current: number, total: number, message: string, done = false, error?: string): void {
    const j = this.jobs.get(id)
    const prev = this.last.get(id)
    // 终态只发一次：强制取消终态后，底层晚到的进度/完成不得覆盖或复活作业
    if (prev?.done) return
    const prog: JobProgress = {
      jobId: id, kind: j?.config.kind || 'query', phase, current, total, message, done, error,
      logs: [...(this.logsById.get(id) || [])],
      rows: prev?.rows || 0,
      startedAt: j?.startedAt,
      paused: j?.paused,
      cancelled: j?.cancelled
    }
    this.last.set(id, prog)
    this.emit(prog)
  }

  /** 更新「已处理记录」计数（备份/还原时逐步累加，供信息日志展示） */
  private setRows(id: string, rows: number): void {
    const prev = this.last.get(id)
    if (!prev || prev.done) return
    const j = this.jobs.get(id)
    const prog: JobProgress = { ...prev, rows, logs: [...(this.logsById.get(id) || [])], startedAt: j?.startedAt }
    this.last.set(id, prog)
    this.emit(prog)
  }

  private async dispatch(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    // 作业全程持有源/目标适配器租约：批次之间 inFlight 归零时断连/换适配器
    // 不得把连接关掉（closed state 同根）；租约在终态后才释放。
    const leased = [...new Set([cfg.sourceConnId, cfg.targetConnId].filter(Boolean) as string[])]
      .map(cid => getAdapter(cid)).filter((a): a is BaseAdapter => !!a)
    const run = async (): Promise<void> => { await this.dispatchInner(id, cfg, getAdapter) }
    try {
      let chain = run
      for (const a of [...new Set(leased)].reverse()) {
        const inner = chain
        chain = () => a.withLease(inner)
      }
      await chain()
    } catch (e: any) {
      if (!this.last.get(id)?.done) {
        if (this.isCancelled(id)) this.p(id, bi('已停止', 'Stopped'), 0, 1, '', true)
        else this.p(id, bi('失败', 'Failed'), 0, 1, '', true, e?.message || String(e))
      }
    }
  }

  private async dispatchInner(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    try {
      switch (cfg.kind) {
        case 'import': await this.runImport(id, cfg, getAdapter); break
        case 'export': await this.runExport(id, cfg, getAdapter); break
        case 'backup': await this.runBackup(id, cfg, getAdapter); break
        case 'transfer': await this.runTransfer(id, cfg, getAdapter, false); break
        case 'sync': await this.runTransfer(id, cfg, getAdapter, true); break
        case 'generate': await this.runGenerate(id, cfg, getAdapter); break
        case 'structsync': await this.runStructureSync(id, cfg, getAdapter); break
        case 'restore': await this.runRestore(id, cfg, getAdapter); break
        case 'query': await this.runQuery(id, cfg, getAdapter); break
        default: throw new Error(bi(`未知作业类型: ${cfg.kind}`, `Unknown job type: ${cfg.kind}`))
      }
    } catch (e: any) {
      // 用户取消后底层查询报错不算失败：统一收尾为「已停止」（UX-19）
      if (this.isCancelled(id)) this.p(id, bi('已停止', 'Stopped'), 0, 1, '', true, undefined)
      else this.p(id, bi('失败', 'Failed'), 0, 1, '', true, e?.message || String(e))
    } finally {
      // 终态兜底：任何 run* 提前 return 都必须有明确终态，不留 0% 僵尸
      if (!this.last.get(id)?.done) {
        if (this.isCancelled(id)) this.p(id, bi('已停止', 'Stopped'), 0, 1, '', true)
        else this.p(id, bi('失败', 'Failed'), 0, 1, '', true, bi('作业未正常结束', 'Job did not finish normally'))
      }
      // M6：完成 10 分钟后清理记录/日志，长时间运行不无界增长
      const timer = setTimeout(() => {
        this.jobs.delete(id); this.logsById.delete(id); this.last.delete(id); this.backupWriters.delete(id)
      }, 10 * 60 * 1000)
      timer.unref?.()
    }
  }

  private async runQuery(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    this.p(id, bi('执行查询', 'Executing query'), 0, 1, cfg.sql?.slice(0, 80) || '')
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    const r = await a.query(cfg.sql || '', cfg.sourceDatabase)
    this.p(id, bi('完成', 'Completed'), 1, 1, bi(`返回 ${r.rowCount} 行, 耗时 ${r.durationMs}ms`, `Returned ${r.rowCount} rows in ${r.durationMs}ms`), true)
  }

  private async runImport(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    const conn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const type = (conn?.type || 'mysql') as DbType
    const q = SQL_TYPES[type]
    this.p(id, bi('读取文件', 'Reading file'), 0, 1, cfg.filePath || '')
    assertImportFileSize(cfg.filePath!)
    // P2-2：流式/worker 异步解析，大文件不冻结主进程；取消可中断解析
    const rows: Record<string, any>[] = await readTableFileAsync(cfg.filePath!, {
      isCancelled: () => this.isCancelled(id),
      onRows: n => this.p(id, bi('读取文件', 'Reading file'), 0, 1,
        bi(`已解析 ${n} 行`, `${n} row(s) parsed`))
    })
    if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), 0, 1, '', true); return }
    if (!rows.length) throw new Error(bi('文件中没有数据行', 'No data rows in file'))
    const fileColumns = Object.keys(rows[0])
    // 字段映射：源列 → 目标列（可改名、可跳过、可指定类型）
    const mapping: FieldMapping[] = Array.isArray(cfg.options?.mapping) ? cfg.options!.mapping : []
    const mapOf = new Map(mapping.map(mp => [mp.from, mp]))
    let columns = fileColumns.filter(c => {
      const mp = mapOf.get(c)
      return mp ? (!mp.skip && !!mp.to.trim()) : true
    })
    if (!columns.length) throw new Error(bi('字段映射后没有可导入的列', 'No columns to import after mapping'))
    const targetOf = (src: string) => {
      const mp = mapOf.get(src)
      return mp && mp.to.trim() ? mp.to.trim() : src
    }
    const st = cfg.sourceTable!
    const meta = await a.tableMeta(cfg.sourceDatabase, st).catch(() => null)
    if (!meta || !meta.columns.length) {
      // 目标表不存在 -> 依据数据（映射后的目标列名与类型）推断建表
      if (type === 'mongodb') {
        await a.createObject(cfg.sourceDatabase, 'collection', st)
      } else {
        const defs: string[] = []
        for (const c of columns) {
          const mp = mapOf.get(c)
          const t = mp?.type && mp.type.trim() ? mapType(mp.type, type) : await inferTypeAsync(rows, c, type)
          defs.push(`${q(targetOf(c))} ${t}`)
        }
        const create = type === 'mssql'
          ? `CREATE TABLE ${q(cfg.sourceDatabase)}.dbo.${q(st)} (${defs.join(', ')})`
          : `CREATE TABLE IF NOT EXISTS ${q(cfg.sourceDatabase)}.${q(st)} (${defs.join(', ')})`
        await a.query(create)
      }
      this.p(id, bi('建表', 'Creating table'), 1, 3, bi(`已创建目标表 ${cfg.sourceTable}（${columns.length} 列）`, `Created target table ${cfg.sourceTable} (${columns.length} columns)`))
    } else {
      const mapped = columns.map(targetOf)
      const missing = mapped.filter(m => !meta.columns.some(c => c.name === m))
      if (missing.length) {
        if (!cfg.options?.skipMissingColumns) {
          throw new Error(bi(`目标表缺少列：${missing.join(', ')}（请调整字段映射或在目标表补列）`, `Target table is missing columns: ${missing.join(', ')}`))
        }
        // E-04：跳过缺列——真正把缺列从待写入列中剔除，而不是只抑制报错让 INSERT 仍带缺列
        columns = columns.filter(c => meta.columns.some(mc => mc.name === targetOf(c)))
        this.p(id, bi('检查表结构', 'Checking table structure'), 1, 3,
          bi(`已跳过目标表缺少的列：${missing.join(', ')}`, `Skipped columns missing in target table: ${missing.join(', ')}`))
        if (!columns.length) {
          throw new Error(bi(`目标表缺少全部待导入列：${missing.join(', ')}`, `Target table is missing all mapped columns: ${missing.join(', ')}`))
        }
      }
      this.p(id, bi('检查表结构', 'Checking table structure'), 1, 3, bi(`目标表已存在 (${meta.columns.length} 列)`, `Target table already exists (${meta.columns.length} columns)`))
    }
    const mode = cfg.options?.mode || 'append'
    if (mode === 'overwrite') {
      this.p(id, bi('清空目标表', 'Clearing target table'), 1, 3, st)
      await a.truncateObject(cfg.sourceDatabase, type === 'mongodb' ? 'collection' : 'table', st)
    }
    const batch = 500
    let done = 0
    for (let i = 0; i < rows.length; i += batch) {
      if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), done, rows.length, '', true); return }
      const chunk = rows.slice(i, i + batch)
      const payload = chunk.map(r => {
        const out: Record<string, any> = {}
        for (const c of columns) {
          if (r[c] === null || r[c] === undefined) continue
          out[targetOf(c)] = cellText(r[c])
        }
        return out
      })
      const res = await a.insertMany(cfg.sourceDatabase, st, payload)
      if (!res.ok) throw new Error(res.message)
      done += chunk.length
      this.p(id, bi('导入中', 'Importing'), done, rows.length, bi(`${done} / ${rows.length} 行`, `${done} / ${rows.length} rows`))
    }
    this.p(id, bi('完成', 'Completed'), done, done, bi(`成功导入 ${done} 行`, `Successfully imported ${done} rows`), true)
  }

  private async runExport(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    this.p(id, bi('读取数据', 'Reading data'), 0, 2, `${cfg.sourceDatabase}.${cfg.sourceTable}`)
    const colTypes: Record<string, string> = {}
    let metaColumns: string[] = []
    try {
      const tm = await a.tableMeta(cfg.sourceDatabase, cfg.sourceTable!)
      tm?.columns.forEach(c => { if (c.type) colTypes[c.name] = c.type })
      metaColumns = tm?.columns.map(c => c.name) || []
    } catch { /* 取不到元数据时按文本导出 */ }
    const picked: string[] | undefined = Array.isArray(cfg.options?.columns) && cfg.options!.columns.length ? cfg.options!.columns : undefined
    const renameMap: Record<string, string> = (cfg.options?.rename as Record<string, string>) || {}
    const fmt = String(cfg.format || '').toLowerCase()
    const ext = (cfg.filePath || '').toLowerCase().split('.').pop() || ''
    const kind = ['xlsx', 'csv', 'tsv', 'json', 'xml', 'sql', 'markdown'].includes(fmt) ? fmt : ext === 'md' ? 'markdown' : ext
    const src = store.listConnections().find(c => c.id === cfg.sourceConnId)
    const type = src?.type || 'mysql'
    let exported = 0
    let total = 0
    const self = this
    const adapter = a
    async function* batches(): AsyncGenerator<Array<Record<string, any>>> {
      for await (const batch of iteratePages(adapter, { database: cfg.sourceDatabase, table: cfg.sourceTable!, filters: {} })) {
        if (self.isCancelled(id)) throw new Error(bi('已取消', 'Cancelled'))
        total = batch.total || total
        if (!metaColumns.length) metaColumns = batch.columns
        const rows = batch.rows.map((x: any) => {
          const clean = sanitizeForExport(x)
          if (!picked) return clean
          const out: Record<string, any> = {}
          for (const c of picked) out[renameMap[c] || c] = clean[c]
          return out
        })
        exported += rows.length
        self.p(id, bi('写入文件', 'Writing file'), 1, 2, bi(`已处理 ${exported} 行`, `${exported} row(s) processed`))
        yield rows
      }
    }
    const knownColumns = picked ? picked.map(c => renameMap[c] || c) : metaColumns
    if (kind === 'xml' || kind === 'tsv' || kind === 'txt') {
      // XML/TSV 逐批写：首批带头，后续批次只写行（复用 tabular 分片生成器并剥头）
      let first = true
      const chunks = async function* (): AsyncGenerator<string> {
        for await (const rows of batches()) {
          const gen = kind === 'xml' ? xmlChunks(rows) : tsvChunks(rows)
          let head = true
          for await (const chunk of gen) {
            if (head && !first) {
              // xmlChunks 首片是声明+<rows>，tsvChunks 首片是表头；后续批次跳过
              head = false
              continue
            }
            head = false
            if (kind === 'xml' && chunk === '\n</rows>') continue
            yield chunk
          }
          first = false
        }
        if (kind === 'xml') yield first ? '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n</rows>' : '\n</rows>'
      }
      await streamTextChunks(cfg.filePath!, chunks())
    } else if (kind === 'sql') {
      // 多行 VALUES 逐批写，保持原导出形态；二进制走方言字面量
      const q = SQL_TYPES[type] || ((x: string) => x)
      const table = q(cfg.sourceTable || 'export')
      const chunks = async function* (): AsyncGenerator<string> {
        let cols = knownColumns
        let started = false
        for await (const rows of batches()) {
          if (!rows.length) continue
          if (!cols.length) cols = Object.keys(rows[0] || {})
          yield (started ? ',\n' : `INSERT INTO ${table} (${cols.map(q).join(', ')}) VALUES\n`)
            + rows.map(x => `(${cols.map(cl => sqlLiteral(x[cl], type)).join(', ')})`).join(',\n')
          started = true
        }
        yield started ? ';\n' : ''
      }
      await streamTextChunks(cfg.filePath!, chunks())
    } else {
      await writeRowBatchesToFile(cfg.filePath!, batches(), kind, cfg.sourceTable || 'Sheet1', type, colTypes, knownColumns)
    }
    this.p(id, bi('完成', 'Completed'), 2, 2, bi(`已导出 ${exported || total} 行到 ${cfg.filePath}`, `Exported ${exported || total} rows to ${cfg.filePath}`), true)
  }

  private async runBackup(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    try {
      await this.runBackupInner(id, cfg, getAdapter)
    } finally {
      const w = this.backupWriters.get(id)
      if (w) { this.backupWriters.delete(id); await w.discard() }
    }
  }

  private async runBackupInner(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    const conn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const db = cfg.sourceDatabase
    const backupOpts = (cfg.options || {}) as any
    const types = (backupOpts.types || {}) as BackupTypes
    const isMongo = conn.type === 'mongodb'

    const backupStartedAt = new Date().toISOString()
    // ——— 信息日志
    this.lg(id, bi(`[备份] 开始备份数据库 ${db}`, `[BAK] Backup schema ${db} start`))

    this.lg(id, bi('[备份] 正在读取表', '[BAK] Getting tables'))
    const allObjects = await a.listObjects(db).catch(() => [] as DbObject[])
    const allTables = allObjects.filter(o => o.kind === 'table' || o.kind === 'collection').map(o => o.name)
    this.lg(id, bi('[备份] 正在读取视图', '[BAK] Getting views'))
    const allViews = allObjects.filter(o => o.kind === 'view').map(o => o.name)
    this.lg(id, bi('[备份] 正在读取函数/存储过程', '[BAK] Getting functions'))
    // 函数与存储过程分开转储
    const allRoutines = allObjects
      .filter(o => o.kind === 'function' || o.kind === 'procedure')
      .map(o => ({ name: o.name, kind: o.kind as 'function' | 'procedure' }))
    this.lg(id, bi('[备份] 正在读取事件', '[BAK] Getting events'))
    const allEvents = allObjects.filter(o => o.kind === 'event').map(o => o.name)
    this.lg(id, bi('[备份] 正在读取触发器', '[BAK] Getting triggers'))
    const allTriggers = allObjects
      .filter(o => o.kind === 'trigger')
      .map(o => ({ name: o.name, table: String((o.meta as any)?.table || '') }))

    /** 自定义勾选优先；否则看类型开关（默认全开） */
    const pick = (all: string[], custom?: string[], on?: boolean) => {
      if (custom && custom.length) return all.filter(n => custom.includes(n))
      return on === false ? [] : all
    }

    const tables = cfg.sourceTable ? [cfg.sourceTable] : pick(allTables, backupOpts.tables, types.table)
    const views = cfg.sourceTable || backupOpts.dataOnly ? [] : pick(allViews, backupOpts.views, types.view)
    const routineNames = cfg.sourceTable || backupOpts.dataOnly
      ? []
      : pick(allRoutines.map(r => r.name), backupOpts.functions, types.function)
    const routines = allRoutines.filter(r => routineNames.includes(r.name))
    const events = cfg.sourceTable || backupOpts.dataOnly ? [] : pick(allEvents, backupOpts.events, types.event)
    // 触发器没有独立开关
    const triggers = cfg.sourceTable
      ? allTriggers.filter(t => t.table === cfg.sourceTable)
      : backupOpts.dataOnly || types.table === false ? [] : allTriggers.filter(t => !t.table || tables.includes(t.table))

    const objTotal = tables.length + views.length + routines.length + events.length + triggers.length
    if (!objTotal) throw new Error(bi('没有可备份的对象', 'No objects to back up'))
    let processedObj = 0
    let rowsDone = 0
    let stmtCount = 0
    const entries: Nb3Entry[] = []

    /** 停止时统一收尾：写日志 + 结案 */
    const stopIfNeeded = (): boolean => {
      if (!this.isCancelled(id)) return false
      this.lg(id, bi('[备份] 已被用户停止', '[BAK] Stop by user'))
      this.lg(id, '..................................................')
      this.p(id, bi('已停止', 'Stopped'), processedObj, objTotal, '', true, undefined)
      return true
    }

    // MongoDB：正文为 JSON Lines（SQL 脚本无法还原 MongoDB），外层仍是 .nb3 容器
    if (isMongo) {
      let target = cfg.filePath!
      if (!/\.(json|nb3)$/i.test(target)) target = target.replace(/\.[^.\\/]+$/, '') + '.nb3'
      const out = new BackupBodyWriter(target, '\n')
      this.backupWriters.set(id, out)
      for (const coll of tables) {
        await this.gate(id)
        if (stopIfNeeded()) return
        this.lg(id, bi(`[备份] 开始备份集合 \`${coll}\``, `[BAK] Start to back up collection \`${coll}\``))
        this.lg(id, bi(`[备份] 正在读取集合 \`${coll}\` 的数据`, `[BAK] Get collection data for \`${coll}\``))
        let collTotal = 0
        let markerDone = false
        for await (const batch of iteratePages(a, { database: db, table: coll, filters: {} })) {
          if (stopIfNeeded()) return
          collTotal = batch.total || collTotal
          if (!markerDone) { out.push(JSON.stringify({ _collection: coll, _count: collTotal })); markerDone = true }
          for (const row of batch.rows) out.push(JSON.stringify(row))
          await out.flush()
        }
        if (!markerDone) out.push(JSON.stringify({ _collection: coll, _count: 0 }))
        entries.push({ name: coll, kind: 'collection', rows: collTotal, ddl: false })
        processedObj++
        rowsDone += collTotal
        this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, coll)
        this.setRows(id, rowsDone)
      }
      const mongoBodyPath = await out.close()
      this.backupWriters.delete(id)
      const wroteMongo = isNb3Name(target)
        ? await writeNb3FromBodyFile(target, this.buildNb3Meta(conn, cfg, 'json', entries, 0, out.bodySize, rowsDone, backupStartedAt), mongoBodyPath, stopIfNeeded)
        : await moveBackupBody(mongoBodyPath, target, stopIfNeeded)
      if (!wroteMongo) return
      this.lg(id, bi('[备份] 备份完成', '[BAK] Finished successfully'))
      this.lg(id, '..................................................')
      this.p(id, bi('完成', 'Completed'), objTotal, objTotal, bi(`备份完成: ${tables.length} 个集合 -> ${target}`, `Backup complete: ${tables.length} collection(s) -> ${target}`), true)
      return
    }

    const comment = typeof backupOpts.comment === 'string' ? backupOpts.comment.split('\n__CUSTOM__:')[0] : ''
    const mysqlLike = conn.type === 'mysql' || conn.type === 'mariadb'
    const mssql = conn.type === 'mssql'
    const pg = conn.type === 'postgres'
    /** SQL Server 的标识符用方括号，] 需要写成 ]] */
    const brk = (s: string) => `[${String(s).replaceAll(']', ']]')}]`
    const q = mssql ? brk : SQL_TYPES[conn.type]
    /** 表名可能是 schema.table（非 dbo 时适配器会带前缀），SQL Server 下拆成 [schema].[name] */
    const mssqlObjectName = (t: string) => {
      const parts = String(t).split('.')
      return parts.length > 1 ? `${brk(parts[0])}.${brk(parts.slice(1).join('.'))}` : `${brk('dbo')}.${brk(t)}`
    }

    // ——— 服务端版本 ———
    let serverVersion = ''
    try {
      const verSql = mssql ? 'SELECT SERVERPROPERTY(\'productversion\') AS v'
        : pg ? 'SHOW server_version'
          : conn.type === 'sqlite' ? 'SELECT sqlite_version() AS v'
            : 'SELECT VERSION() AS v'
      const vr = await a.query(verSql, db)
      const row: any = vr.rows?.[0] || {}
      serverVersion = String(row.v ?? row.server_version ?? Object.values(row)[0] ?? '').split(' ')[0].slice(0, 40)
      // MySQL / MariaDB 的版本号转成数字（5.7.44 → 50744）
      if (mysqlLike) serverVersion = numericVersion(serverVersion)
    } catch (e) { log.warn('jobs', e); /* 版本只用于注释，失败不影响转储 */ }

    const typeLabel: Record<string, string> = {
      mysql: 'MySQL', mariadb: 'MariaDB', mssql: 'SQL Server', postgres: 'PostgreSQL',
      postgresql: 'PostgreSQL', sqlite: 'SQLite', mongodb: 'MongoDB', oracle: 'Oracle'
    }
    const tLabel = typeLabel[conn.type] || conn.type
    const d = new Date()
    const p2 = (n: number) => String(n).padStart(2, '0')
    const stamp = `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`

    // ——— 文件头：沿用同一套注释块版式，但品牌是 GewuDB（不再出现第三方产品名） ———
    const eol = process.platform === 'win32' ? '\r\n' : '\n'
    const lines = new BackupBodyWriter(cfg.filePath!, eol, true)
    this.backupWriters.set(id, lines)
    lines.push(
      '/*',
      ' GewuDB Data Transfer',
      '',
      ` Source Server         : ${conn.name}`,
      ` Source Server Type    : ${tLabel}`,
      ` Source Server Version : ${serverVersion || '-'}`,
      ` Source Host           : ${conn.host}:${conn.port}`,
      ` Source Schema         : ${db}`,
      '',
      ` Target Server Type    : ${tLabel}`,
      ` Target Server Version : ${serverVersion || '-'}`,
      ' File Encoding         : 65001',
      '',
      ` Date: ${stamp}`,
      '*/',
      ''
    )
    if (comment.trim()) lines.push(`-- 注释 / Comment: ${comment.trim().replace(/\*\//g, '* /')}`, '')
    if (mysqlLike) {
      lines.push('SET NAMES utf8mb4;', 'SET FOREIGN_KEY_CHECKS = 0;', '')
      if (backupOpts.singleTransaction) lines.push('START TRANSACTION;')
      if (backupOpts.lockAllTables) lines.push(`LOCK TABLES ${tables.map(t => `\`${t.replace(/`/g, '``')}\``).join(', ')} READ;`)
    } else if (conn.type === 'sqlite') {
      lines.push('PRAGMA foreign_keys=OFF;', '')
    } else if (mssql) {
      lines.push(`USE ${q(db)}`, 'GO', '', 'SET ANSI_NULLS ON', 'GO', 'SET QUOTED_IDENTIFIER ON', 'GO', '')
    } else if (pg) {
      lines.push('SET statement_timeout = 0;', 'SET client_encoding = \'UTF8\';', '')
    }

    const structureOnly = !!backupOpts.structureOnly
    const dataOnly = !!backupOpts.dataOnly

    // ——— 表：结构 + 数据（分段注释 / DROP / Records） ———
    const SEP = '-- ----------------------------'
    for (const table of tables) {
      await this.gate(id)
      if (stopIfNeeded()) return
      this.lg(id, bi(`[备份] 开始备份表 \`${table}\``, `[BAK] Start to back up table \`${table}\``))
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, table)
      const meta = await a.tableMeta(db, table)
      if (stopIfNeeded()) return
      let hasDdl = false
      if (!dataOnly) {
        lines.push(SEP, `-- Table structure for ${table}`, SEP)
        let ddl = meta.ddl || ''
        if (!ddl) { try { ddl = await a.objectDefinition(db, 'table', table) } catch (e) { log.warn('jobs', e); /* ignore */ } }
        if (ddl) {
          // MySQL：SHOW CREATE TABLE 是服务端自己的排版
          // 版式做等价改写（显式字符集/排序规则、UNIQUE INDEX、ENGINE = … 等）
          if (mysqlLike) ddl = formatMySqlDdl(ddl, meta.charset, meta.collation)
          if (mssql) {
            // 适配器给的 DDL 带着源库前缀；转储里已 USE 过库，改成 [schema].[name] 才能跨库重放
            const objName = mssqlObjectName(table)
            ddl = ddl
              .replace(/^CREATE\s+TABLE\s+[^(]+\(/i, `CREATE TABLE ${objName} (`)
              // 适配器的 DDL 用双引号包标识符
              .replace(/"([^"]*)"/g, (_m, ident: string) => `[${ident.replaceAll(']', ']]')}]`)
            lines.push(
              `IF EXISTS (SELECT * FROM sys.objects WHERE object_id = OBJECT_ID(N'${table.replace(/'/g, "''")}') AND type in (N'U'))`,
              `DROP TABLE ${objName}`,
              'GO'
            )
          } else {
            lines.push(`DROP TABLE IF EXISTS ${q(table)};`)
          }
          lines.push(`${ddl.replace(/;\s*$/, '')};${mssql ? '\nGO' : ''}`)
          hasDdl = true
          stmtCount++
        }
        lines.push('')
      }
      if (structureOnly) {
        entries.push({ name: table, kind: 'table', rows: 0, ddl: hasDdl })
        processedObj++
        this.setRows(id, rowsDone)
        continue
      }
      this.lg(id, bi(`[备份] 正在读取表 \`${table}\` 的数据`, `[BAK] Get table data for \`${table}\``))
      // 分块读取：有主键时按主键排序分页（OFFSET 分页必须有序，否则会漏行/重复），
      // 这样「暂停 / 停止」在当前块结束后就能响应，不必等整张表读完。
      const pk = meta.primaryKeys && meta.primaryKeys.length ? meta.primaryKeys[0] : ''
      /** INSERT 的目标对象名：SQL Server 用 [schema].[name]，其余用带引号的表名 */
      const target = mssql ? mssqlObjectName(table) : q(table)
      const CHUNK = 5000
      let pageNo = 1
      let tableRows = 0
      let recordsHead = false
      // SQL Server 的 IDENTITY 列不接受显式插值：记录段前后包 SET IDENTITY_INSERT，
      // 少了这两行，导出的脚本回放时每条 INSERT 都报 8101，备份等于废的
      const hasIdentity = !!mssql && (meta.columns || []).some((c: any) => c.autoIncrement)
      const openRecords = () => {
        if (recordsHead) return
        recordsHead = true
        lines.push(SEP, `-- Records of ${table}`, SEP)
        if (mysqlLike) lines.push('BEGIN;')
        if (hasIdentity) lines.push(`SET IDENTITY_INSERT ${target} ON`, 'GO')
      }
      for (;;) {
        const page = await a.page({
          database: db, table, page: pageNo, pageSize: CHUNK, filters: {},
          ...(pk ? { sort: { field: pk, order: 'asc' as const } } : {})
        })
        if (page.rows.length) openRecords()
        for (const row of page.rows) {
          // 写列名，直接按建表顺序给值
          const keys = Object.keys(row)
          const insert = `INSERT INTO ${target} VALUES (${keys.map(k => sqlLiteral(row[k], conn.type)).join(', ')});`
          lines.push(mssql ? `${insert}\nGO` : insert)
          stmtCount++
        }
        tableRows += page.rows.length
        await lines.flush()
        this.setRows(id, rowsDone + tableRows)
        if (page.rows.length < CHUNK) break
        pageNo++
        await this.gate(id)
        if (stopIfNeeded()) return
      }
      if (recordsHead && hasIdentity) lines.push(`SET IDENTITY_INSERT ${target} OFF`, 'GO')
      if (recordsHead && mysqlLike) lines.push('COMMIT;')
      entries.push({ name: table, kind: 'table', rows: tableRows, ddl: hasDdl })
      rowsDone += tableRows
      lines.push('')
      processedObj++
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, bi(`${table}: ${tableRows} 行`, `${table}: ${tableRows} rows`))
      this.setRows(id, rowsDone)
    }

    if (mysqlLike && backupOpts.lockAllTables) lines.push(`UNLOCK TABLES;`, '')
    if (mysqlLike && backupOpts.singleTransaction) lines.push('COMMIT;', '')
    // 注意：SET FOREIGN_KEY_CHECKS = 1 放在**整个脚本最后**（触发器之后），
    // 中途恢复会让后面建视图/函数时的引用校验又活过来

    // ——— 视图：只有定义 ———
    for (const v of views) {
      await this.gate(id)
      if (stopIfNeeded()) return
      this.lg(id, bi(`[备份] 开始备份视图 \`${v}\``, `[BAK] Start to back up view \`${v}\``))
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, v)
      try {
        const def = await a.objectDefinition(db, 'view', v)
        if (def) {
          // 对视图统一是「DROP VIEW IF EXISTS + SHOW CREATE VIEW 原文」，
          // MySQL 建表虽有重排，视图不重排（没有可重排的结构选项），原样输出即对齐。
          const ddl = String(def).trim().replace(/;\s*$/, '')
          lines.push(SEP, `-- View structure for ${v}`, SEP)
          lines.push(`DROP VIEW IF EXISTS ${q(v)};`)
          lines.push(`${mysqlLike ? mysqlViewCreate(ddl) : ddl};${mssql ? '\nGO' : ''}`, '')
          stmtCount += 2
        }
        entries.push({ name: v, kind: 'view', rows: 0, ddl: !!def })
      } catch (e: any) {
        this.lg(id, bi(`[备份] 读取视图 \`${v}\` 失败：${e?.message || e}`, `[BAK] Fail to get view \`${v}\`: ${e?.message || e}`))
      }
      processedObj++
      this.setRows(id, rowsDone)
    }

    // ——— 函数 / 存储过程： 分段为「Function structure」与「Procedure structure」，
    //     且带 DROP ... IF EXISTS，脚本可直接重放 ———
    const dumpRoutine = async (name: string, kind: 'function' | 'procedure') => {
      await this.gate(id)
      if (stopIfNeeded()) return
      this.lg(id, bi(`[备份] 开始备份${kind === 'function' ? '函数' : '存储过程'} \`${name}\``, `[BAK] Start to back up ${kind} \`${name}\``))
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, name)
      try {
        const def = await a.objectDefinition(db, kind, name)
        if (def) {
          const label = kind === 'function' ? 'Function' : 'Procedure'
          const kw = kind === 'function' ? 'FUNCTION' : 'PROCEDURE'
          const body = mysqlLike ? routineCreate(String(def)) : String(def).trim().replace(/;\s*$/, '')
          if (mysqlLike) {
            lines.push(SEP, `-- ${label} structure for ${name}`, SEP,
              `DROP ${kw} IF EXISTS ${q(name)};`, 'delimiter ;;', body, ';;', 'delimiter ;', '')
          } else {
            lines.push(SEP, `-- ${label} structure for ${name}`, SEP, `${body};`, '')
          }
          stmtCount += 2
        }
        entries.push({ name, kind, rows: 0, ddl: !!def })
      } catch (e: any) {
        this.lg(id, bi(`[备份] 读取${kind === 'function' ? '函数' : '存储过程'} \`${name}\` 失败：${e?.message || e}`, `[BAK] Fail to get ${kind} \`${name}\`: ${e?.message || e}`))
      }
      processedObj++
      this.setRows(id, rowsDone)
    }
    for (const r of routines.filter(r => r.kind === 'function')) await dumpRoutine(r.name, 'function')
    for (const r of routines.filter(r => r.kind === 'procedure')) await dumpRoutine(r.name, 'procedure')

    // ——— 事件 ———
    for (const ev of events) {
      await this.gate(id)
      if (stopIfNeeded()) return
      this.lg(id, bi(`[备份] 开始备份事件 \`${ev}\``, `[BAK] Start to back up event \`${ev}\``))
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, ev)
      try {
        const def = await a.objectDefinition(db, 'event', ev)
        if (def) { lines.push(`-- 事件 / Event: ${ev}`, `${String(def).trim().replace(/;\s*$/, '')};`, ''); stmtCount++ }
        entries.push({ name: ev, kind: 'event', rows: 0, ddl: !!def })
      } catch (e: any) {
        this.lg(id, bi(`[备份] 读取事件 \`${ev}\` 失败：${e?.message || e}`, `[BAK] Fail to get event \`${ev}\`: ${e?.message || e}`))
      }
      processedObj++
      this.setRows(id, rowsDone)
    }

    // ——— 触发器：按所属表分段 ———
    for (const tr of triggers) {
      await this.gate(id)
      if (stopIfNeeded()) return
      this.lg(id, bi(`[备份] 开始备份触发器 \`${tr.name}\``, `[BAK] Start to back up trigger \`${tr.name}\``))
      this.p(id, bi('备份中', 'Backing up'), processedObj, objTotal, tr.name)
      try {
        const def = await a.objectDefinition(db, 'trigger', tr.name)
        if (def) {
          const body = mysqlLike ? triggerCreate(String(def)) : String(def).trim().replace(/;\s*$/, '')
          lines.push(SEP, `-- Triggers structure for table ${tr.table || ''}`, SEP,
            `DROP TRIGGER IF EXISTS ${q(tr.name)};`)
          if (mysqlLike) lines.push('delimiter ;;', body, ';;', 'delimiter ;', '')
          else lines.push(`${body};${mssql ? '\nGO' : ''}`, '')
          stmtCount += 2
        }
        entries.push({ name: tr.name, kind: 'trigger', rows: 0, ddl: !!def })
      } catch (e: any) {
        this.lg(id, bi(`[备份] 读取触发器 \`${tr.name}\` 失败：${e?.message || e}`, `[BAK] Fail to get trigger \`${tr.name}\`: ${e?.message || e}`))
      }
      processedObj++
      this.setRows(id, rowsDone)
    }

    // ——— 收尾： SET FOREIGN_KEY_CHECKS = 1 是脚本最后一行 ———
    if (mysqlLike) lines.push('SET FOREIGN_KEY_CHECKS = 1;')
    else if (conn.type === 'sqlite') lines.push('', 'PRAGMA foreign_keys=ON;')

    const bodyPath = await lines.close()
    this.backupWriters.delete(id)
    if (isNb3Name(cfg.filePath!)) {
      if (!await writeNb3FromBodyFile(cfg.filePath!, this.buildNb3Meta(conn, cfg, 'sql', entries, stmtCount, lines.bodySize, rowsDone, backupStartedAt), bodyPath, stopIfNeeded)) return
    } else {
      if (!await moveBackupBody(bodyPath, cfg.filePath!, stopIfNeeded)) return
    }
    this.lg(id, bi('[备份] 备份完成', '[BAK] Finished successfully'))
    this.lg(id, '..................................................')
    this.p(id, bi('完成', 'Completed'), objTotal, objTotal, bi(`备份完成: ${objTotal} 个对象 / ${rowsDone} 行 -> ${cfg.filePath}`, `Backup complete: ${objTotal} object(s) / ${rowsDone} row(s) -> ${cfg.filePath}`), true)
  }

  /** 组装 .nb3 容器的 manifest（列表里不解析正文即可显示注释/对象数/行数） */
  private buildNb3Meta(
    conn: ConnectionConfig, cfg: JobConfig, bodyFormat: 'sql' | 'json',
    entries: Nb3Entry[], statements: number, bodySize: number, rows = 0, startedAt = new Date().toISOString()
  ): Nb3Meta {
    const opts = (cfg.options || {}) as Record<string, any>
    const comment = typeof opts.comment === 'string' ? opts.comment.split('\n__CUSTOM__:')[0].trim() : ''
    return {
      app: 'GewuDB',
      version: 1,
      createdAt: new Date().toISOString(),
      startedAt,
      finishedAt: new Date().toISOString(),
      connType: conn.type,
      connName: conn.name,
      database: cfg.sourceDatabase,
      comment,
      bodyFormat,
      options: {
        objects: opts.objects,
        structureOnly: !!opts.structureOnly,
        dataOnly: !!opts.dataOnly,
        lockAllTables: !!opts.lockAllTables,
        singleTransaction: !!opts.singleTransaction
      },
      entries,
      statements,
      rows,
      bodySize
    }
  }

  private async runTransfer(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null, isSync: boolean): Promise<void> {
    const src = getAdapter(cfg.sourceConnId)
    const dst = getAdapter(cfg.targetConnId!)
    if (!src || !dst) throw new Error(bi('源或目标连接未建立', 'Source or target connection not established'))
    const srcConn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const dstConn = store.listConnections().find(c => c.id === cfg.targetConnId)!
    const targetTable = cfg.targetTable || cfg.sourceTable!
    const syncOptions = (cfg.options?.sync as SyncOptions | undefined) || {}
    const whereSql = syncOptions.where?.trim() || undefined
    const pageOpts = { database: cfg.sourceDatabase, table: cfg.sourceTable!, filters: {}, whereSql }
    this.p(id, bi('读取源数据', 'Reading source data'), 0, 3, `${cfg.sourceDatabase}.${cfg.sourceTable}`)
    const sm = await src.tableMeta(cfg.sourceDatabase, cfg.sourceTable!)
    let tm = await dst.tableMeta(cfg.targetDatabase!, targetTable).catch(() => null)
    this.p(id, bi('准备目标', 'Preparing target'), 1, 3, tm ? bi('目标表已存在', 'Target table already exists') : bi('创建目标表', 'Creating target table'))
    if (!tm || !tm.columns.length) {
      const type = dstConn.type as DbType
      if (type === 'mongodb') {
        await dst.createObject(cfg.targetDatabase!, 'collection', targetTable)
      } else {
        const q = SQL_TYPES[type]
        const defs = sm.columns.map(c => `${q(c.name)} ${mapType(c.type, type)}${c.primaryKey ? ' PRIMARY KEY' : ''}`)
        const create = type === 'mssql'
          ? `CREATE TABLE ${q(cfg.targetDatabase!)}.dbo.${q(targetTable)} (${defs.join(', ')})`
          : `CREATE TABLE IF NOT EXISTS ${q(cfg.targetDatabase!)}.${q(targetTable)} (${defs.join(', ')})`
        await dst.query(create, cfg.targetDatabase!)
      }
      tm = await dst.tableMeta(cfg.targetDatabase!, targetTable)
    }

    let done = 0
    let updated = 0
    const insertBatch = async (rows: any[]): Promise<void> => {
      for (let i = 0; i < rows.length; i += 200) {
        if (this.isCancelled(id)) throw new Error(bi('已取消', 'Cancelled'))
        const chunk = rows.slice(i, i + 200)
        const res = await dst.insertMany(cfg.targetDatabase!, targetTable, chunk)
        if (!res.ok) throw new Error(res.message)
        done += chunk.length
        this.p(id, bi(isSync ? '同步数据' : '传输数据', isSync ? 'Syncing data' : 'Transferring data'), done, Math.max(done, 1), bi(`${done} 行`, `${done} rows`))
      }
    }

    if (!isSync) {
      // H5/H11：逐页传输，二进制原形交给目标适配器解码
      for await (const batch of iteratePages(src, pageOpts)) {
        await insertBatch(batch.rows)
      }
    } else {
      this.p(id, bi('比对差异', 'Comparing differences'), 2, 4, bi('读取目标数据', 'Reading target data'))
      const keys = syncOptions.keys?.length ? syncOptions.keys : (sm.primaryKeys.length ? sm.primaryKeys : sm.columns.slice(0, 1).map(c => c.name))
      const keyOf = (r: any) => keys.map(k => String(r[k])).join('|')
      const targetMap = new Map<string, any>()
      for await (const batch of iteratePages(dst, { database: cfg.targetDatabase!, table: targetTable, filters: {}, whereSql })) {
        for (const r of batch.rows) targetMap.set(keyOf(r), r)
      }
      const cmpCols = (syncOptions.columns?.length ? syncOptions.columns : sm.columns.map(c => c.name)).filter(c => !keys.includes(c))
      const srcTypes = columnTypeMap(sm), dstTypes = columnTypeMap(tm)
      const srcKeys = new Set<string>()
      let pendingInsert: any[] = []
      for await (const batch of iteratePages(src, pageOpts)) {
        for (const r of batch.rows) {
          const k = keyOf(r)
          srcKeys.add(k)
          const t = targetMap.get(k)
          if (!t) { pendingInsert.push(r); continue }
          if (syncOptions.updateExisting) {
            const changes: Record<string, any> = {}
            for (const c of cmpCols) {
              if (!valuesEqual(t[c], r[c], srcTypes.get(c) || dstTypes.get(c))) changes[c] = r[c]
            }
            if (Object.keys(changes).length) {
              if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), updated, updated, '', true); return }
              const key: any = {}
              for (const kk of keys) key[kk] = r[kk]
              const res = await dst.update(cfg.targetDatabase!, targetTable, key, changes)
              if (!res.ok) throw new Error(res.message)
              updated++
            }
          }
        }
        if (pendingInsert.length >= 1000) { await insertBatch(pendingInsert); pendingInsert = [] }
      }
      if (pendingInsert.length) await insertBatch(pendingInsert)
      if (cfg.options?.deleteExtra !== false) {
        for (const [k, r] of targetMap) {
          if (srcKeys.has(k)) continue
          if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), 0, 1, '', true); return }
          const key: any = {}
          for (const kk of keys) key[kk] = r[kk]
          const res = await dst.remove(cfg.targetDatabase!, targetTable, key)
          if (!res.ok) throw new Error(res.message)
        }
      }
    }
    this.p(id, bi('完成', 'Completed'), 4, 4, bi(`${isSync ? '同步' : '传输'}完成: ${done} 行 (${srcConn.type} → ${dstConn.type})`, `${isSync ? 'Sync' : 'Transfer'} complete: ${done} rows (${srcConn.type} → ${dstConn.type})`), true)
  }

  /** 记录历史 (由主进程在任务完成时调用) */

  // ——————————————— 数据生成 ———————————————

  private async runGenerate(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    const conn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const db = cfg.sourceDatabase
    const table = cfg.sourceTable!
    const opts = (cfg.options || {}) as any
    const total: number = Math.max(1, Number(opts.rows) || 100)

    const meta = await a.tableMeta(db, table)
    const configs = Array.isArray(opts.configs) && opts.configs.length
      ? opts.configs
      : recommendAll(meta.columns, conn.type, meta.primaryKeys, meta.foreignKeys)

    const ctx = createContext()
    this.p(id, bi('准备外键数据', 'Loading foreign key values'), 0, total, table)
    await loadForeignRefs(a, db, configs, ctx)

    if (opts.truncate) {
      this.p(id, bi('清空目标表', 'Clearing target table'), 0, total, table)
      await a.truncateObject(db, conn.type === 'mongodb' ? 'collection' : 'table', table)
    } else {
      // 追加模式：序列起点 = max(用户最小值, 现有最大值 + 步长)。
      // 旧逻辑无条件用 MAX+步长覆盖，用户设最小值 101 实际却从 7 开始（预览还显示 101）。
      await applySequenceStarts(a, db, table, configs, conn.type)
    }

    const batchSize = Math.min(2000, Math.max(50, Number(opts.batchSize) || 500))
    let done = 0
    while (done < total) {
      if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), done, total, '', true); return }
      const size = Math.min(batchSize, total - done)
      const chunk = generateRows(size, configs, ctx)
      const res = await a.insertMany(db, table, chunk)
      if (!res.ok) throw new Error(bi(
        `生成数据写入失败：${res.message}（若为外键约束错误，请检查引用表是否有数据、生成配置是否选择了 foreignKey 类型）`,
        `Failed to write generated data: ${res.message} (for FK errors, check that the referenced table has rows and the column uses the foreignKey rule)`
      ))
      done += size
      this.p(id, bi('生成中', 'Generating'), done, total, bi(`${done} / ${total} 行`, `${done} / ${total} rows`))
    }
    this.p(id, bi('完成', 'Completed'), total, total, bi(`已生成 ${total} 行到 ${table}`, `Generated ${total} row(s) into ${table}`), true)
  }

  // ——————————————— 结构同步 ———————————————

  private async runStructureSync(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const src = getAdapter(cfg.sourceConnId)
    const dst = getAdapter(cfg.targetConnId!)
    if (!src || !dst) throw new Error(bi('源或目标连接未建立', 'Source or target connection not established'))
    const srcConn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const dstConn = store.listConnections().find(c => c.id === cfg.targetConnId!)!
    const opts = (cfg.options || {}) as any
    const syncOptions: StructureSyncOptions = opts.syncOptions || {}
    const selected: string[] = Array.isArray(opts.tables) ? opts.tables : []
    const srcDb = cfg.sourceDatabase
    const dstDb = cfg.targetDatabase!

    this.p(id, bi('比对结构', 'Comparing structures'), 0, 1, `${srcDb} → ${dstDb}`)
    const diff = await compareStructures(src, dst, {
      sourceConnId: cfg.sourceConnId, sourceDatabase: srcDb,
      targetConnId: cfg.targetConnId!, targetDatabase: dstDb
    }, srcConn.type, dstConn.type)

    const plan = diff.tables.filter(t => selected.includes(t.name))
    const total = plan.length || 1
    let done = 0
    const items: StructureSyncItem[] = []
    const itemByTable = new Map<string, StructureSyncItem>()
    /** 第二阶段待处理的外键（所有表结构就绪后再加，避免引用不存在的表） */
    const fkQueue: Array<{ table: string; diff: TableDiff }> = []
    /** 待创建视图（依赖基表，需等所有表就绪） */
    const viewQueue: string[] = []

    for (const t of plan) {
      if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), done, total, '', true); return }
      this.p(id, bi('同步中', 'Syncing'), done, total, t.name)
      const statements: string[] = []
      const item: StructureSyncItem = { table: t.name, ok: true, statements }
      try {
        if (t.status === 'missing') {
          if (diff.presenceOnly) {
            await dst.createObject(dstDb, 'collection', t.name)
            statements.push(`create collection ${t.name}`)
          } else if (t.kind === 'view') {
            // 视图依赖基表，延后到第二阶段（所有表就绪后）创建
            viewQueue.push(t.name)
          } else {
            const sm = await src.tableMeta(srcDb, t.name)
            const sql = await dst.createTableWithColumns(dstDb, t.name, sm.columns.map(c => ({
              name: c.name, type: c.type, nullable: c.nullable, defaultValue: c.defaultValue,
              primaryKey: c.primaryKey, autoIncrement: c.autoIncrement, comment: c.comment
            })))
            statements.push(...sql)
            // 新表建索引
            const synth: TableDiff = {
              name: t.name, status: 'different', columns: [],
              indexes: (sm.indexes || []).filter(i => !i.primary).map(ix => ({ name: ix.name, change: 'added' as const, source: ix, details: [] })),
              foreignKeys: (sm.foreignKeys || []).map(fk => ({ name: fk.name, change: 'added' as const, source: fk, details: [] })),
              primaryKeyChanged: false, sourcePrimaryKeys: sm.primaryKeys || [], targetPrimaryKeys: [],
              targetColumnNames: sm.columns.map(c => c.name)
            }
            for (const s of indexStatements(synth, dstDb, dstConn.type, syncOptions)) {
              await dst.query(s, dstDb)
              statements.push(s)
            }
            if (syncOptions.syncForeignKeys) fkQueue.push({ table: t.name, diff: synth })
          }
        } else if (t.status === 'extra') {
          if (syncOptions.dropExtraTables) {
            const kind = dstConn.type === 'mongodb' ? 'collection' : 'table'
            await dst.dropObject(dstDb, kind, t.name)
            statements.push(`DROP ${kind.toUpperCase()} ${t.name}`)
          }
        } else if (t.status === 'different') {
          if (t.kind === 'view') {
            // 视图不做列级 ALTER：记录为需人工处理（可用「查看定义」对比后重建）
            statements.push(bi(`-- 视图定义存在差异，请用「查看定义」对比后重建：${t.name}`, `-- View definition differs; compare and recreate manually: ${t.name}`))
          } else {
            const tblPlan = tablePlan(t, syncOptions)
            if (tblPlan.add.length || tblPlan.modify.length || tblPlan.drop.length || tblPlan.primaryKey) {
              statements.push(...await dst.alterTable(dstDb, t.name, tblPlan))
            }
            for (const s of indexStatements(t, dstDb, dstConn.type, syncOptions)) {
              await dst.query(s, dstDb)
              statements.push(s)
            }
            if (syncOptions.syncForeignKeys && t.foreignKeys.length) fkQueue.push({ table: t.name, diff: t })
          }
        }
      } catch (e: any) {
        item.ok = false
        item.error = e?.message || String(e)
      }
      items.push(item)
      itemByTable.set(t.name, item)
      done++
      this.p(id, bi('同步中', 'Syncing'), done, total, `${t.name} (${done}/${total})`)
    }

    // 第二阶段：外键（列/表都已就绪后再建，避免引用失败）
    // 第二阶段：先建视图（依赖基表），再建外键（依赖表与列）
    for (const viewName of viewQueue) {
      if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), done, total, '', true); return }
      const item = itemByTable.get(viewName)
      if (!item) continue
      try {
        const def = await src.objectDefinition(srcDb, 'view', viewName)
        if (!def) throw new Error(bi('无法读取视图定义', 'Cannot read view definition'))
        await dst.query(def, dstDb)
        item.statements.push(def)
        item.ok = true
        item.error = undefined
      } catch (e: any) {
        item.ok = false
        item.error = e?.message || String(e)
      }
    }

    if (fkQueue.length) {
      this.p(id, bi('同步外键', 'Syncing foreign keys'), total, total, bi(`${fkQueue.length} 张表`, `${fkQueue.length} table(s)`))
      for (const job of fkQueue) {
        if (this.isCancelled(id)) { this.p(id, bi('已取消', 'Cancelled'), done, total, '', true); return }
        const item = itemByTable.get(job.table)!
        for (const s of foreignKeyStatements(job.diff, dstDb, dstConn.type, syncOptions)) {
          try {
            await dst.query(s, dstDb)
            item.statements.push(s)
          } catch (e: any) {
            item.ok = false
            item.error = `${item.error ? item.error + '; ' : ''}${e?.message || String(e)}`
          }
        }
      }
    }

    const failed = items.filter(i => !i.ok)
    const totalStatements = items.reduce((n, i) => n + i.statements.length, 0)
    this.lastStructureResult = { items, executions: totalStatements }
    this.p(
      id, failed.length ? bi('部分失败', 'Partially failed') : bi('完成', 'Completed'), total, total,
      failed.length
        ? bi(`完成 ${items.length - failed.length} 张表，失败 ${failed.length} 张`, `${items.length - failed.length} table(s) done, ${failed.length} failed`)
        : bi(`结构同步完成：${items.length} 张表 / ${totalStatements} 条语句`, `Structure sync done: ${items.length} table(s) / ${totalStatements} statement(s)`),
      true,
      failed.length ? failed.map(f => `${f.table}: ${f.error}`).join('; ') : undefined
    )
  }

  /** 结构同步的执行明细（供 UI 在执行后读取） */
  lastStructureResult: { items: StructureSyncItem[]; executions: number } | null = null

  // ——————————————— 备份还原 ———————————————

  /**
   * 还原备份 —— 结构与信息日志实测复刻：
   *   [Msg] Decompressing backup file...
   *   [Msg] Dropping existing objects for overwrite... / Table dropped: x
   *   [Msg] Creating objects...                      / Table created: x
   *   [Msg] Restoring data...                        / Data restored: x
   *   [Msg] Finished successfully
   * 数据写入按「同表多行 INSERT」合并批量提交。
   */
  /**
   * 还原防丢状态：覆盖/清空前原表先改名备份（不直接删），逐表还原成功才删备份；
   * 失败/停止/跳过时删半成品并把备份改回原名。视图/函数/事件存原定义，失败重建。
   */
  private restoreBackupName(name: string): string {
    const suffix = `__gewu_bak_${Date.now().toString(36)}`
    const room = Math.max(1, 64 - suffix.length - 1)
    return `${name.slice(0, room)}${suffix}`
  }

  private async rollbackRestoreBackups(id: string, cfg: JobConfig, state: RestoreState): Promise<string[]> {
    const a = state.adapter
    const kept: string[] = []
    if (!a) return [...state.backups.values()].map(b => b.bak)
    for (const [name, b] of [...state.backups.entries()].reverse()) {
      try {
        await a.dropObject(cfg.sourceDatabase, b.kind, name).catch(() => { /* 半成品可能不存在 */ })
        await a.renameObject(cfg.sourceDatabase, b.kind, b.bak, name)
        state.backups.delete(name)
        this.lg(id, bi(`[还原] 已恢复原对象：${name}`, `[Msg] Original object restored: ${name}`))
      } catch (e: any) {
        kept.push(b.bak)
        log.warn('jobs', e)
        this.lg(id, bi(`[错误] 原对象 ${name} 的备份保留为 ${b.bak}，请手动改回`, `[ERR] Backup of ${name} kept as ${b.bak}; rename it back manually`))
      }
    }
    for (const d of [...state.defs].reverse()) {
      try {
        await a.dropObject(cfg.sourceDatabase, d.kind, d.name).catch(() => { /* ignore */ })
        await a.query(d.def, cfg.sourceDatabase)
        this.lg(id, bi(`[还原] 已恢复原对象：${d.name}`, `[Msg] Original object restored: ${d.name}`))
      } catch (e) { log.warn('jobs', e) }
    }
    state.defs = []
    return kept
  }

  /** H3：还原无论成功/停止/抛错，都回滚未完成事务并恢复外键检查，不污染共享连接。 */
  private async runRestore(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null): Promise<void> {
    const state: RestoreState = { fkOff: false, tx: false, stopped: false, backups: new Map(), defs: [], adapter: null }
    let primary: any = null
    try {
      await this.runRestoreInner(id, cfg, getAdapter, state)
    } catch (e) {
      primary = e
    }
    if (primary || state.stopped) {
      const kept = await this.rollbackRestoreBackups(id, cfg, state)
      if (kept.length && primary) {
        primary = new Error(bi(
          `${primary?.message || primary}；原表备份保留为 ${kept.join(', ')}，请手动改回`,
          `${primary?.message || primary}; original table backup(s) kept as ${kept.join(', ')}; rename back manually`))
      }
    }
    if (state.tx || state.fkOff) {
      const a = state.adapter || getAdapter(cfg.sourceConnId)
      const conn = store.listConnections().find(c => c.id === cfg.sourceConnId)
      const mysqlLike = conn?.type === 'mysql' || conn?.type === 'mariadb'
      let cleanupError: any = null
      if (a && state.tx) {
        try { await a.query('ROLLBACK', cfg.sourceDatabase) } catch (e) { cleanupError = e }
        state.tx = false
      }
      if (a && state.fkOff) {
        try {
          if (mysqlLike) await a.query('SET FOREIGN_KEY_CHECKS=1', cfg.sourceDatabase)
          if (conn?.type === 'sqlite') await a.query('PRAGMA foreign_keys=ON', cfg.sourceDatabase)
        } catch (e) { cleanupError = cleanupError || e }
        state.fkOff = false
      }
      if (!primary && cleanupError) primary = cleanupError
    }
    if (primary) throw primary
  }

  private async runRestoreInner(id: string, cfg: JobConfig, getAdapter: (id: string) => BaseAdapter | null, state: RestoreState): Promise<void> {
    const a = getAdapter(cfg.sourceConnId)
    if (!a) throw new Error(bi('连接未建立', 'Not connected'))
    state.adapter = a
    const db = cfg.sourceDatabase
    const file = cfg.filePath
    if (!file || !existsSync(file)) throw new Error(bi('备份文件不存在', 'Backup file does not exist'))
    const opts = (cfg.options || {}) as RestoreOptions
    const conn = store.listConnections().find(c => c.id === cfg.sourceConnId)!
    const ext = (file.toLowerCase().split('.').pop() || '') as string
    const meta = readNb3Meta(file)
    const createTables = opts.createTables !== false
    const createRecords = opts.createRecords !== false

    this.p(id, bi('还原中', 'Restoring'), 0, 1, '')
    this.lg(id, bi('[还原] 正在解压备份文件…', '[Msg] Decompressing backup file...'))
    // .nb3 容器在这里解包；旧的 .sql / .json 与外部 gzip 脚本同样能读

    /** 停止：立刻收尾，不留半截数据（已提交的批次保留） */
    const stopIfNeeded = (): boolean => {
      if (!this.isCancelled(id)) return false
      state.stopped = true
      this.lg(id, bi('[还原] 已被用户停止，正在恢复原对象…', '[Msg] Stop by user; restoring original objects...'))
      return true
    }

    // ——— MongoDB：JSON Lines 两遍流式（先收集集合名，再逐批插入，不攒全部文档） ———
    if (ext === 'json' || conn.type === 'mongodb') {
      const namesSet = new Set<string>()
      {
        let current = ''
        for await (const line of streamBackupLines(file)) {
          const t = line.trim()
          if (!t) continue
          let doc: any
          try { doc = JSON.parse(t) } catch (e) { log.warn('jobs', e); continue }
          if (doc && typeof doc === 'object' && '_collection' in doc && '_count' in doc) {
            current = String(doc._collection)
            namesSet.add(current)
            continue
          }
          if (!current) current = db
          namesSet.add(current)
        }
      }
      if (!namesSet.size) throw new Error(bi('文件中没有可还原的数据', 'No restorable data in file'))
      const picked = new Set(opts.objects?.length ? opts.objects : [...namesSet])
      const names = [...namesSet].filter(n => picked.has(n)).sort((x, y) => x.localeCompare(y))
      const objTotal = names.length || 1
      let done = 0
      let objDone = 0
      if (opts.clearFirst || opts.overwriteTables) {
        // 防丢：原集合先改名备份，逐集合还原成功才删备份；失败/停止改回
        this.lg(id, bi('[还原] 正在备份已有对象以覆盖…', '[Msg] Backing up existing objects for overwrite...'))
        a.invalidateMeta()
        const existing = new Set((await a.listObjects(db).catch(() => [] as DbObject[])).map(o => o.name))
        for (const coll of names) {
          if (!existing.has(coll)) continue
          const bak = this.restoreBackupName(coll)
          await a.renameObject(db, 'collection', coll, bak)
          state.backups.set(coll, { bak, kind: 'collection' })
          this.lg(id, bi(`[还原] 原集合已备份为：${bak}`, `[Msg] Original collection backed up as: ${bak}`))
        }
      }
      const completeColl = async (coll: string): Promise<void> => {
        const b = state.backups.get(coll)
        if (!b) return
        try { await a.dropObject(db, 'collection', b.bak); state.backups.delete(coll) } catch (e) { log.warn('jobs', e) }
      }
      this.lg(id, bi('[还原] 正在创建对象…', '[Msg] Creating objects...'))
      for (const coll of names) {
        await a.createObject(db, 'collection', coll).catch(() => { /* 已存在则忽略 */ })
        this.lg(id, bi(`[还原] 已创建对象：${coll}`, `[Msg] Collection created: ${coll}`))
      }
      this.lg(id, bi('[还原] 正在还原数据…', '[Msg] Restoring data...'))
      if (createRecords) {
        let current = ''
        let batch: any[] = []
        const flush = async (): Promise<boolean> => {
          if (!batch.length || !picked.has(current)) { batch = []; return true }
          await this.gate(id)
          if (stopIfNeeded()) return false
          const r = await a.insertMany(db, current, batch)
          if (!r.ok) throw new Error(`${current}: ${r.message}`)
          done += batch.length
          batch = []
          this.setRows(id, done)
          this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, current)
          return true
        }
        const finished = new Set<string>()
        for await (const line of streamBackupLines(file)) {
          const t = line.trim()
          if (!t) continue
          let doc: any
          try { doc = JSON.parse(t) } catch (e) { log.warn('jobs', e); continue }
          if (doc && typeof doc === 'object' && '_collection' in doc && '_count' in doc) {
            if (!await flush()) return
            if (current && picked.has(current) && !finished.has(current)) {
              finished.add(current); objDone++
              await completeColl(current)
              this.lg(id, bi(`[还原] 数据已还原：${current}`, `[Msg] Data restored: ${current}`))
            }
            current = String(doc._collection)
            continue
          }
          if (!current) current = db
          if (!picked.has(current)) continue
          batch.push(doc)
          if (batch.length >= 500 && !await flush()) return
        }
        if (!await flush()) return
        if (current && picked.has(current) && !finished.has(current)) {
          objDone++
          await completeColl(current)
          this.lg(id, bi(`[还原] 数据已还原：${current}`, `[Msg] Data restored: ${current}`))
        }
        // 空集合（只有标记、无文档）也计完成
        for (const coll of names) if (!finished.has(coll) && coll !== current) { objDone++; await completeColl(coll) }
      } else {
        objDone = names.length
        for (const coll of names) await completeColl(coll)
      }
      this.lg(id, bi('[还原] 还原完成', '[Msg] Finished successfully'))
      this.lg(id, '..................................................')
      this.p(id, bi('完成', 'Completed'), objDone, objTotal, bi(`已还原 ${names.length} 个集合 / ${done} 个文档`, `Restored ${names.length} collection(s) / ${done} document(s)`), true)
      return
    }

    // ——— 关系型数据库：SQL 脚本 ———
    const text = await readBackupBodyStreaming(file)
    const statements = smartSplit(stripSqlComments(text))
    if (!statements.length) throw new Error(bi('文件中没有可执行的 SQL 语句', 'No executable SQL statements in file'))

    /** 把脚本按对象归位：建表/建视图/建例程/INSERT/其它会话语句 */
    const plan = planStatements(statements)
    const kindOf = new Map((meta?.entries || []).map(e => [e.name, e.kind]))
    const allTables = plan.tables.map(t => t.name)
    const pick = (names: string[], kind: 'table' | 'view' | 'function' | 'event'): string[] => {
      const filtered = names.filter(n => (kindOf.get(n) || kind) === kind)
      if (opts.objects?.length) return filtered.filter(n => opts.objects!.includes(n))
      const types = opts.types
      if (types && types[kind] === false) return []
      return filtered
    }
    const tables = pick(allTables, 'table').sort((x, y) => x.localeCompare(y))
    const views = pick(plan.views.map(v => v.name), 'view')
    const funcs = pick(plan.routines.map(r => r.name), 'function')
    const events = pick(plan.events.map(e => e.name), 'event')
    const tableSet = new Set(tables)
    const viewSet = new Set(views)
    const funcSet = new Set(funcs)
    const eventSet = new Set(events)

    const objTotal = Math.max(1, tables.length + views.length + funcs.length + events.length)
    let objDone = 0
    /** skipErrors 下真正跳过的对象数：完成提示必须按实际成功数报，不能按计划数虚报 */
    let objSkipped = 0
    let rowsDone = 0
    const totalRows = tables.reduce((n, t) => n + (plan.data.get(t)?.filter(Boolean).length || 0), 0)
      || (meta?.rows || 0)

    const mysqlLike = conn.type === 'mysql' || conn.type === 'mariadb'
    const q = SQL_TYPES[conn.type]
    const execMisc = async (st: string) => {
      try { await a.query(st, db) } catch (e: any) {
        if (!opts.skipErrors) throw e
      }
    }

    /**
     * 外键约束在整个「建表 + 导数据」阶段必须关闭：
     * 备份 DDL 里外键是内联在 CREATE TABLE 的，按备份顺序建表时被引用的表可能还没建，
     * 直接建会报 Cannot add foreign key constraint。先关检查、最后统一打开。
     * 放在覆盖阶段之前开启，覆盖阶段不再重复。
     */
    // 防丢预检：覆盖/清空是破坏性阶段，动手前先验写路径真的通。
    // 旧版 SET FOREIGN_KEY_CHECKS 失败被 skipErrors 吞掉，随后池上删表成功、
    // 会话上建表 closed state 失败，原表就没了。预检不过绝不删表。
    if (opts.clearFirst || opts.overwriteTables || opts.emptyTables) {
      try {
        await a.query('SELECT 1', db)
      } catch (e: any) {
        throw new Error(bi(`还原预检失败，未删除任何对象：${e?.message || e}`, `Restore preflight failed; nothing was dropped: ${e?.message || e}`))
      }
    }
    if (mysqlLike) {
      try { await a.query('SET FOREIGN_KEY_CHECKS=0', db); state.fkOff = true } catch (e: any) {
        if (opts.clearFirst || opts.overwriteTables || opts.emptyTables) {
          throw new Error(bi(`还原预检失败，未删除任何对象：${e?.message || e}`, `Restore preflight failed; nothing was dropped: ${e?.message || e}`))
        }
        if (!opts.skipErrors) throw e
      }
    }
    if (conn.type === 'sqlite') { await execMisc('PRAGMA foreign_keys=OFF'); state.fkOff = true }

    // ——— 1) 覆盖阶段：原对象先改名备份，绝不先删后建（U-08 防丢） ———
    const destructive = !!(opts.clearFirst || opts.overwriteTables || opts.emptyTables)
    /** 逐表还原成功后才删原表备份；失败/跳过的表备份留给回滚 */
    const completeBackup = async (t: string): Promise<void> => {
      const b = state.backups.get(t)
      if (!b) return
      try {
        await a.dropObject(db, b.kind, b.bak)
        state.backups.delete(t)
      } catch (e) { log.warn('jobs', e); this.lg(id, bi(`[还原] 原表备份保留为 ${b.bak}，可手动删除`, `[Msg] Original table backup kept as ${b.bak}; delete manually`)) }
    }
    const completeDef = (kind: string, name: string): void => {
      state.defs = state.defs.filter(d => !(d.kind === kind && d.name === name))
    }
    if (destructive) {
      a.invalidateMeta()
      const existing = new Map((await a.listObjects(db).catch(() => [] as DbObject[])).map(o => [o.name, o.kind]))
      // 被未选中表外键引用的表不能改名备份：改名会把子表 FK 改指备份表，
      // 成功后删备份就断了子表 FK。这类表改走复制备份（原名不变，FK 指向不漂移）。
      const inboundExternal = new Set<string>()
      if (mysqlLike && tables.length) {
        try {
          const inList = tables.map(t => `'${t.replaceAll("'", "''")}'`).join(',')
          const r = await a.query(
            `SELECT DISTINCT TABLE_NAME AS src, REFERENCED_TABLE_NAME AS ref FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = '${db.replaceAll("'", "''")}' AND REFERENCED_TABLE_NAME IN (${inList})`, db)
          for (const row of r.rows || []) {
            if (!tableSet.has(String(row.src))) inboundExternal.add(String(row.ref))
          }
        } catch (e) { log.warn('jobs', e) }
      }
      const backupTable = async (t: string): Promise<void> => {
        if (existing.get(t) !== 'table' || state.backups.has(t)) return
        const bak = this.restoreBackupName(t)
        if (inboundExternal.has(t)) {
          await a.copyTable(db, t, bak, true)
          state.backups.set(t, { bak, kind: 'table' })
          await a.dropObject(db, 'table', t)
        } else {
          await a.renameObject(db, 'table', t, bak)
          state.backups.set(t, { bak, kind: 'table' })
        }
        this.lg(id, bi(`[还原] 原表已备份为：${bak}`, `[Msg] Original table backed up as: ${bak}`))
      }
      if (opts.clearFirst || opts.overwriteTables) {
        this.lg(id, bi('[还原] 正在备份已有对象以覆盖…', '[Msg] Backing up existing objects for overwrite...'))
        for (const t of tables) {
          await this.gate(id)
          if (stopIfNeeded()) return
          // 同名视图占位：存定义后删，失败可重建
          if (existing.get(t) === 'view') {
            const def = await a.objectDefinition(db, 'view', t).catch(() => '')
            if (!def) throw new Error(bi(`无法读取视图 ${t} 的定义，已中止还原，未删除任何对象`, `Cannot read definition of view ${t}; restore aborted, nothing dropped`))
            state.defs.push({ kind: 'view', name: t, def })
            await a.dropObject(db, 'view', t)
          } else {
            await backupTable(t)
          }
        }
        for (const [names, kind] of [[views, 'view'], [funcs, 'function'], [events, 'event']] as const) {
          for (const n of names) {
            if (!existing.has(n)) continue
            const def = await a.objectDefinition(db, kind, n).catch(() => '')
            if (!def) throw new Error(bi(`无法读取 ${n} 的定义，已中止还原`, `Cannot read definition of ${n}; restore aborted`))
            state.defs.push({ kind, name: n, def })
            await a.dropObject(db, kind, n)
            this.lg(id, bi(`[还原] 已备份对象定义：${n}`, `[Msg] Object definition backed up: ${n}`))
          }
        }
      } else if (opts.emptyTables) {
        this.lg(id, bi('[还原] 正在备份并清空已有表…', '[Msg] Backing up and emptying existing tables...'))
        for (const t of tables) {
          await this.gate(id)
          if (stopIfNeeded()) return
          if (existing.get(t) !== 'table') continue
          const def = await a.objectDefinition(db, 'table', t).catch(() => '')
          if (!def) throw new Error(bi(`无法读取表 ${t} 的定义，已中止还原，未清空任何表`, `Cannot read definition of table ${t}; restore aborted, nothing emptied`))
          await backupTable(t)
          // 按原定义重建空表承接数据；失败由外层把备份改回
          await a.query(def, db)
        }
      }
    }

    // ——— 2) 建对象阶段 ———
    this.lg(id, bi('[还原] 正在创建对象…', '[Msg] Creating objects...'))
    /** 实际建成（或已存在）的表：数据阶段只往这些表导入，跳过建表失败的表 */
    const builtTables = new Set<string>()
    if (createTables) {
      if (mysqlLike && opts.useTransaction) { await execMisc('START TRANSACTION'); state.tx = true }
      for (const t of plan.tables) {
        if (!tableSet.has(t.name)) continue
        await this.gate(id)
        if (stopIfNeeded()) return
        let failed = false
        for (const st of t.ddl) {
          try { await a.query(st, db) } catch (e: any) {
            if (!opts.skipErrors) throw new Error(bi(`建表 ${t.name} 失败：${e?.message || e}`, `Failed to create table ${t.name}: ${e?.message || e}`))
            failed = true
            this.lg(id, bi(`[错误] 跳过表 ${t.name}：${e?.message || e}`, `[ERR] Skip table ${t.name}: ${e?.message || e}`))
          }
        }
        if (failed) { objSkipped++; continue }
        builtTables.add(t.name)
        if (!createRecords) await completeBackup(t.name)
        objDone++
        this.lg(id, bi(`[还原] 已创建对象：${t.name}`, `[Msg] Table created: ${t.name}`))
        this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, t.name)
      }
      for (const v of plan.views) {
        if (!viewSet.has(v.name)) continue
        let failed = false
        for (const st of v.ddl) {
          try { await a.query(st, db) } catch (e: any) {
            if (!opts.skipErrors) throw new Error(bi(`建视图 ${v.name} 失败：${e?.message || e}`, `Failed to create view ${v.name}: ${e?.message || e}`))
            failed = true
          }
        }
        if (failed) { objSkipped++; continue }
        completeDef('view', v.name)
        objDone++
        this.lg(id, bi(`[还原] 已创建对象：${v.name}`, `[Msg] View created: ${v.name}`))
        this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, v.name)
      }
      for (const f of plan.routines) {
        if (!funcSet.has(f.name)) continue
        let failed = false
        for (const st of f.ddl) {
          try { await a.query(st, db) } catch (e: any) {
            if (!opts.skipErrors) throw new Error(bi(`建函数 ${f.name} 失败：${e?.message || e}`, `Failed to create function ${f.name}: ${e?.message || e}`))
            failed = true
          }
        }
        if (failed) { objSkipped++; continue }
        completeDef('function', f.name)
        objDone++
        this.lg(id, bi(`[还原] 已创建对象：${f.name}`, `[Msg] Function created: ${f.name}`))
        this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, f.name)
      }
      for (const ev of plan.events) {
        if (!eventSet.has(ev.name)) continue
        let failed = false
        for (const st of ev.ddl) {
          try { await a.query(st, db) } catch (e: any) {
            if (!opts.skipErrors) throw new Error(bi(`建事件 ${ev.name} 失败：${e?.message || e}`, `Failed to create event ${ev.name}: ${e?.message || e}`))
            failed = true
          }
        }
        if (failed) { objSkipped++; continue }
        completeDef('event', ev.name)
        objDone++
        this.lg(id, bi(`[还原] 已创建对象：${ev.name}`, `[Msg] Event created: ${ev.name}`))
        this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, ev.name)
      }
    }

    // ——— 3) 数据阶段：同表多行 INSERT 合并，按批提交（网络往返从 N 次降到 N/500） ———
    this.lg(id, bi('[还原] 正在还原数据…', '[Msg] Restoring data...'))
    if (createRecords) {
      try { await a.query(`USE ${q(db)}`) } catch (e) { log.warn('jobs', e); /* 部分驱动不支持 USE，退回逐批带库名 */ }
      if (mysqlLike && opts.useTransaction) { await execMisc('START TRANSACTION'); state.tx = true }
      for (const t of tables) {
        // createTables 开启时，只往真正建成的表导数据（skipErrors 跳过的表会被忽略）
        if (createTables && !builtTables.has(t)) continue
        await this.gate(id)
        if (stopIfNeeded()) return
        const rows = plan.data.get(t) || []
        let tableFailed = false
        if (rows.length) {
          const batch = opts.extendedInsert === false ? 200 : 500
          for (const group of chunkInsertStatements(rows, batch, 512 * 1024)) {
            await this.gate(id)
            if (stopIfNeeded()) return
            try {
              await a.query(group.sql)
            } catch (e: any) {
              if (!opts.skipErrors) {
                throw new Error(bi(`还原 ${t} 数据失败：${e?.message || e}`, `Failed to restore data of ${t}: ${e?.message || e}`))
              }
              tableFailed = true
              // 跳过失败批次，继续后面的数据；原表备份保留，收尾时恢复原表
            }
            rowsDone += group.rows
            this.setRows(id, rowsDone)
            this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, bi(`${t}: ${rowsDone} / ${totalRows} 条记录`, `${t}: ${rowsDone} / ${totalRows} records`))
          }
        }
        if (tableFailed) objSkipped++
        else await completeBackup(t)
        if (!createTables) objDone++
        this.lg(id, bi(`[还原] 数据已还原：${t}`, `[Msg] Data restored: ${t}`))
        this.p(id, bi('还原中', 'Restoring'), objDone, objTotal, t)
      }
      if (mysqlLike && opts.useTransaction) { await execMisc('COMMIT'); state.tx = false }
    }

    // 跳过/失败对象的原表备份在此恢复；成功对象的备份已逐表删除
    if (state.backups.size || state.defs.length) {
      await this.rollbackRestoreBackups(id, cfg, state)
    }

    // 其它会话/收尾语句（SET FOREIGN_KEY_CHECKS、LOCK TABLES、COMMIT 等）在数据之后补执行，失败不致命。
    // 脚本自带的 USE 一律跳过：备份跨库粘贴后还原到新库时，脚本头部的 USE 仍指向源库，
    // 执行它会把会话切回源库，后续收尾语句就跑错地方（这正是「跨库还原」最容易踩的坑）。
    for (const st of plan.misc) {
      if (/^USE\s/i.test(st)) { this.lg(id, bi(`[还原] 跳过脚本中的 USE：${st}`, `[Msg] Skip USE in script: ${st}`)); continue }
      try { await a.query(st, db) } catch (e) { log.warn('jobs', e); /* 忽略会话类语句失败 */ }
    }

    // 所有表和的数据都就位后，统一恢复外键检查；这一步失败要让用户看见，
    // 因为静默失败会让后续写入绕过约束，比还原本身失败更危险。
    if (state.fkOff) {
      try {
        if (mysqlLike) await a.query('SET FOREIGN_KEY_CHECKS=1', db)
        if (conn.type === 'sqlite') await a.query('PRAGMA foreign_keys=ON', db)
        state.fkOff = false
      } catch (e: any) {
        throw new Error(bi(`恢复外键检查失败：${e?.message || e}`, `Failed to re-enable foreign key checks: ${e?.message || e}`))
      }
    }

    this.lg(id, bi('[还原] 还原完成', '[Msg] Finished successfully'))
    this.lg(id, '..................................................')
    const skipTail = objSkipped ? bi(`，跳过 ${objSkipped} 个对象`, `, ${objSkipped} object(s) skipped`) : ''
    this.p(
      id, objSkipped ? bi('部分完成', 'Partially completed') : bi('完成', 'Completed'), objDone, objTotal,
      bi(`还原完成：${objDone} 个对象 / ${rowsDone} 条记录${skipTail}`,
        `Restore complete: ${objDone} object(s) / ${rowsDone} record(s)${skipTail}`),
      true
    )
  }
}

/** 去掉对象名的引号与库前缀：`db`.`t` / "t" / [t] -> t */
function bareName(raw: string): string {
  const last = raw.trim().split('.').pop() || raw
  return last.replace(/^[`"[]|[`"\]]$/g, '').trim() || last
}

interface RestorePlan {
  tables: Array<{ name: string; ddl: string[] }>
  views: Array<{ name: string; ddl: string[] }>
  routines: Array<{ name: string; ddl: string[] }>
  events: Array<{ name: string; ddl: string[] }>
  /** 每张表的 INSERT 语句（保持脚本顺序） */
  data: Map<string, string[]>
  /** 会话/收尾类语句，数据之后再跑 */
  misc: string[]
}

/**
 * 把还原脚本按对象归位。
 * 只关心「建对象」与「插数据」，DROP / SET / LOCK 等由还原流程自己控制，
 * 避免用户没勾「覆盖现有的表」时脚本里的 DROP 把目标表删掉。
 */
function planStatements(statements: string[]): RestorePlan {
  const plan: RestorePlan = { tables: [], views: [], routines: [], events: [], data: new Map(), misc: [] }
  const tableIdx = new Map<string, { name: string; ddl: string[] }>()
  const viewIdx = new Map<string, { name: string; ddl: string[] }>()
  const routineIdx = new Map<string, { name: string; ddl: string[] }>()
  const eventIdx = new Map<string, { name: string; ddl: string[] }>()

  for (const raw of statements) {
    const st = raw.trim().replace(/;\s*$/, '')
    if (!st) continue
    const head = st.slice(0, 40).toUpperCase()
    if (head.startsWith('DELIMITER')) continue
    // LOCK TABLES 是备份端为一致性加的读锁，还原时执行会把连接卡住，直接丢弃
    if (/^(LOCK\s+TABLES|UNLOCK\s+TABLES)/i.test(st)) continue
    if (/^(SET|PRAGMA|USE|START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|ALTER\s+TABLE\s+\S+\s+AUTO_INCREMENT)/i.test(st)) {
      plan.misc.push(st)
      continue
    }
    // DROP 由还原流程按「覆盖现有的表」决定，脚本里的 DROP 一律不执行
    if (/^DROP\s+(TABLE|VIEW|DATABASE|SCHEMA)/i.test(st)) continue

    let m = /^CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[\]\w$.]+)/i.exec(st)
    if (m) {
      const name = bareName(m[1])
      let e = tableIdx.get(name)
      if (!e) { e = { name, ddl: [] }; tableIdx.set(name, e); plan.tables.push(e) }
      e.ddl.push(st)
      continue
    }
    m = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\S+\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:SQL\s+SECURITY\s+\S+\s+)?VIEW\s+([`"[\]\w$.]+)/i.exec(st)
    if (m) {
      const name = bareName(m[1])
      let e = viewIdx.get(name)
      if (!e) { e = { name, ddl: [] }; viewIdx.set(name, e); plan.views.push(e) }
      e.ddl.push(st)
      continue
    }
    m = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:AGGREGATE\s+)?(FUNCTION|PROCEDURE)\s+([`"[\]\w$.]+)/i.exec(st)
    if (m) {
      const name = bareName(m[2])
      let e = routineIdx.get(name)
      if (!e) { e = { name, ddl: [] }; routineIdx.set(name, e); plan.routines.push(e) }
      e.ddl.push(st)
      continue
    }
    m = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?EVENT\s+([`"[\]\w$.]+)/i.exec(st)
    if (m) {
      const name = bareName(m[1])
      let e = eventIdx.get(name)
      if (!e) { e = { name, ddl: [] }; eventIdx.set(name, e); plan.events.push(e) }
      e.ddl.push(st)
      continue
    }
    m = /^INSERT\s+INTO\s+([`"[\]\w$.]+)/i.exec(st)
    if (m) {
      const name = bareName(m[1])
      const arr = plan.data.get(name)
      if (arr) arr.push(st)
      else plan.data.set(name, [st])
      continue
    }
    plan.misc.push(st)
  }
  return plan
}

/** INSERT 语句拆成「前缀 + 值元组」，用于合并成多行 VALUES */
function splitInsert(st: string): { prefix: string; values: string } | null {
  const s = st.trim().replace(/;\s*$/, '')
  const m = /^([\s\S]+?)\bVALUES\b\s*([\s\S]+)$/i.exec(s)
  if (!m) return null
  return { prefix: m[1].trim().replace(/\s+/g, ' '), values: m[2].trim() }
}

/**
 * 把同一张表的连续 INSERT 合并成多行 VALUES 再发送。
 * 30k 行逐条往返在公网上要几十秒，合并成 500 行一批后只需几十次往返。
 */
export function chunkInsertStatements(
  statements: string[], maxRows: number, maxBytes: number
): Array<{ sql: string; rows: number }> {
  const out: Array<{ sql: string; rows: number }> = []
  let prefix = ''
  let values: string[] = []
  let bytes = 0

  const flush = () => {
    if (!values.length) return
    out.push({ sql: `${prefix} VALUES ${values.join(',')};`, rows: values.length })
    values = []
    bytes = 0
  }

  for (const st of statements) {
    const parts = splitInsert(st)
    if (!parts) {
      flush()
      out.push({ sql: st, rows: 1 })
      continue
    }
    if (prefix && parts.prefix !== prefix) flush()
    prefix = parts.prefix
    const size = Buffer.byteLength(parts.values, 'utf8')
    if (values.length >= maxRows || (bytes + size) > maxBytes) flush()
    values.push(parts.values)
    bytes += size
  }
  flush()
  return out
}

function sanitizeForExport(row: Record<string, any>): Record<string, any> {
  // H11：保留 __binary 原形，导出层按格式写 base64/SQL 二进制字面量，不再只写大小
  return { ...row }
}

/**
 * 跨引擎类型映射：尽量保留源类型的精度/长度，避免传输后再同步时报「结构不同」。
 * 实测问题：decimal(12,2)→decimal(18,4)、varchar(40)→nvarchar(255)、tinyint→bigint，
 * 既丢精度又让下游差异比较误判。这里对常见类型做等比映射，无法表达时才降级。
 */
function mapType(src: string, target: DbType): string {
  const s = src.toUpperCase().trim()
  // 整数：按位宽保留（TINYINT/SMALLINT/MEDIUMINT/INT/BIGINT）
  if (/^\s*TINYINT\b/.test(s)) return 'TINYINT'
  if (/^\s*SMALLINT\b/.test(s)) return 'SMALLINT'
  if (/^\s*MEDIUMINT\b/.test(s)) return target === 'mssql' ? 'INT' : 'MEDIUMINT'
  if (/^\s*BIGINT\b/.test(s)) return 'BIGINT'
  if (/^\s*(INT|INTEGER)\b/.test(s)) return 'INT'
  if (/\bBIT\s*\(\s*1\s*\)/.test(s) || /^BOOLEAN\b/.test(s)) return target === 'mssql' ? 'BIT' : 'TINYINT(1)'
  // 定点/浮点：保留 (precision,scale)，缺省给 (18,4)
  const dec = /^(?:DECIMAL|NUMERIC|DEC|FIXED)\s*\(\s*(\d+)\s*(?:,\s*(\d+))?\s*\)/.exec(s)
  if (dec) {
    const maxP = target === 'mssql' ? 38 : 65
    const p = Math.min(Number(dec[1]) || 18, maxP)
    const scale = Math.min(Number(dec[2] ?? 0), p)
    return `DECIMAL(${p},${scale})`
  }
  if (/^(?:DECIMAL|NUMERIC|DEC|FIXED|DOUBLE|REAL|MONEY)/.test(s)) return 'DECIMAL(18,4)'
  if (/^FLOAT/.test(s)) return 'FLOAT'
  // 日期时间：DATE 与 DATETIME/TIMESTAMP 分开，避免把纯日期扩成带时分秒
  if (/^(?:DATETIME2|TIMESTAMP)/.test(s)) return target === 'mssql' ? 'DATETIME2' : 'DATETIME'
  if (/^DATE\b/.test(s)) return 'DATE'
  if (/^TIME\b/.test(s)) return 'TIME'
  if (/^YEAR\b/.test(s)) return target === 'mssql' ? 'SMALLINT' : 'YEAR'
  // 大文本：各引擎写法不同，统一到可容纳 MAX 的类型
  if (/^(?:LONGTEXT|MEDIUMTEXT|TINYTEXT|TEXT|JSON|CLOB|NVARCHAR\s*\(\s*MAX|VARCHAR\s*\(\s*MAX)/.test(s)) {
    return target === 'mssql' ? 'NVARCHAR(MAX)' : 'LONGTEXT'
  }
  // 字符：保留长度，NVARCHAR 按目标决定 N 前缀（SQL Server 用 NVARCHAR 保中文）
  const chr = /^(?:VAR)?CHAR\s*\(\s*(\d+)\s*\)/.exec(s)
  if (chr) {
    const n = Math.min(Number(chr[1]) || 255, target === 'mssql' ? 4000 : 16383)
    if (/^NCHAR|^NVARCHAR/.test(s)) return `NVARCHAR(${n})`
    if (target === 'mssql') return `NVARCHAR(${n})`
    return `VARCHAR(${n})`
  }
  if (/^CHAR\b/.test(s)) return target === 'mssql' ? 'NCHAR(1)' : 'CHAR(1)'
  // 二进制
  if (/^(?:BLOB|LONGBLOB|MEDIUMBLOB|BINARY|VARBINARY|IMAGE)/.test(s)) return target === 'mssql' ? 'VARBINARY(MAX)' : 'LONGBLOB'
  return target === 'mssql' ? 'NVARCHAR(255)' : 'VARCHAR(255)'
}

/**
 * 数据同步差异预览（只读，不写入任何数据）。
 * 支持：自定义比对键、条件过滤（WHERE）、字段级变更清单。
 */
export async function previewSync(
  src: BaseAdapter, dst: BaseAdapter,
  p: {
    sourceDatabase: string; sourceTable: string
    targetDatabase: string; targetTable?: string
    options?: SyncOptions
  }
): Promise<SyncPreview> {
  const opts = p.options || {}
  const targetTable = p.targetTable || p.sourceTable
  const whereSql = opts.where?.trim() || undefined
  const sm = await src.tableMeta(p.sourceDatabase, p.sourceTable)
  const tm = await dst.tableMeta(p.targetDatabase, targetTable).catch(() => null)
  const keys = opts.keys?.length ? opts.keys : (sm.primaryKeys.length ? sm.primaryKeys : sm.columns.slice(0, 1).map(c => c.name))
  const cmpCols = (opts.columns?.length ? opts.columns : sm.columns.map(c => c.name)).filter(c => !keys.includes(c))
  const keyOf = (r: any) => keys.map(k => String(r[k])).join('|')

  if (!tm || !tm.columns.length) {
    let total = 0
    const samples: any[] = []
    for await (const batch of iteratePages(src, { database: p.sourceDatabase, table: p.sourceTable, filters: {}, whereSql })) {
      total += batch.rows.length
      if (samples.length < 20) samples.push(...batch.rows.slice(0, 20 - samples.length))
    }
    return { keys, columns: cmpCols, total, toInsert: total, toUpdate: 0, toDelete: 0, unchanged: 0, samples: { inserts: samples, updates: [], deletes: [] } }
  }
  const dstMap = new Map<string, any>()
  for await (const batch of iteratePages(dst, { database: p.targetDatabase, table: targetTable, filters: {}, whereSql })) {
    for (const r of batch.rows) dstMap.set(keyOf(r), r)
  }
  const srcKeys = new Set<string>()
  const insertSamples: any[] = []
  const updateSamples: SyncPreview['samples']['updates'] = []
  let total = 0, toInsert = 0, toUpdate = 0, unchanged = 0
  const srcTypes = columnTypeMap(sm), dstTypes = columnTypeMap(tm)
  for await (const batch of iteratePages(src, { database: p.sourceDatabase, table: p.sourceTable, filters: {}, whereSql })) {
    for (const r of batch.rows) {
      total++
      const k = keyOf(r)
      srcKeys.add(k)
      const t = dstMap.get(k)
      if (!t) { toInsert++; if (insertSamples.length < 20) insertSamples.push(r); continue }
      const changes: Array<{ column: string; from: any; to: any }> = []
      for (const c of cmpCols) {
        if (!valuesEqual(t[c], r[c], srcTypes.get(c) || dstTypes.get(c))) changes.push({ column: c, from: t[c], to: r[c] })
      }
      if (changes.length) {
        toUpdate++
        if (updateSamples.length < 20) {
          const key: any = {}
          for (const kk of keys) key[kk] = r[kk]
          updateSamples.push({ key, changes })
        }
      } else unchanged++
    }
  }
  let toDelete = 0
  const deleteSamples: any[] = []
  for (const [k, r] of dstMap) {
    if (srcKeys.has(k)) continue
    toDelete++
    if (deleteSamples.length < 20) deleteSamples.push(r)
  }
  return {
    keys, columns: cmpCols, total, toInsert, toUpdate, toDelete, unchanged,
    samples: { inserts: insertSamples, updates: updateSamples, deletes: deleteSamples }
  }
}
