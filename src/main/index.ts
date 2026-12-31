import os from 'node:os'
import { app, BrowserWindow, ipcMain, dialog, shell, nativeImage, Menu, Tray, Notification, protocol, session, clipboard } from 'electron'
import { log, logFile } from './services/log'
import { join, extname, isAbsolute } from 'node:path'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createAdapter, type BaseAdapter, type AdapterRole } from './db'
import { store, dataDir, takeStoreNotices } from './services/store'
import { storagePaths, ensureStorage, checkDir, copyDataTo, setDataRoot, dirSize, logsDir, sqlDir } from './services/paths'
import { JobEngine, previewSync } from './services/jobs'
import { openTunnel, tunnelTarget, rewriteMongoUri, type Tunnel } from './services/tunnel'
import { openHttpTunnel, type HttpTunnel } from './services/httpTunnel'
import { writeRowsToFileAsync, type ExportFormat } from './services/exporters'
import { splitStatements, quoteIdent } from './db/base'
import { compareStructures } from './services/structure'
import { applySequenceStarts, createContext, generateRows, loadForeignRefs, recommendAll } from './services/generators'
import { inspectBackup } from './services/restore'
import { readBackupBody } from './services/nb3'
import { listBackups, backupPath, readBackup, deleteBackup, revealBackupDir, nextBackupName, dedupeBackupName, renameBackup, duplicateBackup, copyBackupTo } from './services/backup'
import { detectTools, physicalBackup } from './services/physical'
import { inspectTableFileAsync } from './services/tabular'
import { sqlLiteral } from './services/valueLiteral'
import type {
  ConnectionConfig, QueryResult, HistoryEntry, AppSettings, DataQueryOptions, JobConfig,
  ColumnDef, TableDesignPlan, GeneratorConfig, GeneratorProfile,
  IndexMeta, ForeignKeyMeta, SyncOptions, TransferProfile, TablePref, BackupOptions, RestoreStartOptions
} from '../shared/types'
import { bi, tr } from '../shared/i18n'
import { classifyConnectionError, connectionTestSummary, TEST_CONNECTION_TIMEOUT_MS } from '../shared/friendlyError'
import { packResult } from '../shared/resultWire'
import { clampMaxRowsSetting, MAX_ROWS_REV, countNeedsSession, type PagingDialect } from '../shared/queryPaging'
import { normalizeResultPageSize, RESULT_PAGE_SIZES } from '../shared/resultPaging'
import { validateDataPageOptions, normalizeQueryTimeoutSec, queryTimeoutMs } from '../shared/security'
import { deriveHistoryOutcome, type HistoryOutcome } from '../shared/historyStatus'
import { checkUpdate } from './services/updater'
import { startUpdateDownload, cancelUpdateDownload, downloadState, isDownloadedFile } from './services/downloader'
import { installUpdate } from './services/installer'
import { PathGuard, insideDir } from './services/safePath'

/**
 * IPC 出口的列式打包：QueryResult 过 IPC 前把 rows 拍平成列数组（见 shared/resultWire.ts），
 * 渲染层用 adoptResult 还原成带惰性 rows 的 QueryResult。返回非结果对象时原样透传。
 */
const packOut = (fn: (...a: any[]) => Promise<any>) => async (...a: any[]): Promise<any> => packResult(await fn(...a))

/**
 * 渲染层用自定义协议加载：`gewudb://app/index.html`。
 *
 * 为什么不用 file://：Chromium 禁止在 file:// 下执行 ES module，渲染层直接白屏。
 * 为什么不用 127.0.0.1 随机端口：origin 带端口号，每次启动都不同
 * （这版 http://127.0.0.1:59087、下次 :61823），而 localStorage 按 origin 隔离，
 * 于是侧栏宽度、编辑区比例、结果分页、收藏、最近查询每次启动全部读不到，
 * 等于这些偏好从来没有被保存过。scheme 固定后 origin 恒为 gewudb://app。
 *
 * 特权注册必须在 app ready 之前完成：
 * standard 让它拥有正常的 origin 与相对路径解析，secure 让它算安全上下文
 * （剪贴板、crypto.subtle、service worker 都需要）。
 */
const RENDERER_SCHEME = 'gewudb'
const RENDERER_ORIGIN = `${RENDERER_SCHEME}://app`
protocol.registerSchemesAsPrivileged([{
  scheme: RENDERER_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}])

// 与 NSIS 安装包创建的快捷方式（AppUserModelID = build.appId）保持一致：
// 任务栏固定、通知归属、单实例窗口都靠它认出同一个应用。
app.setAppUserModelId('com.gewudb.app')

/**
 * 关掉 Chromium 的 Win11 Fluent 滚动条（含覆盖式）。
 *
 * 症状：结果网格、对象树、弹窗里所有滚动区域都看不到常驻滚动条 ——
 * 内容明明超出了一屏（`.grid-scroll` 的 scrollHeight 26034 / clientHeight 480），
 * 但 `offsetWidth - clientWidth === 0`，即滚动条根本不占位。
 * 原因：Win11 自带「自动隐藏滚动条」，Chromium 124 在 GPU 合成下走
 * FluentOverlayScrollbar：滚动条变成悬停才浮出来的一条，而且**忽略 ::-webkit-scrollbar**
 * （styles.css 里那套 10px 主题滚动条因此从来没生效过）。
 * 关掉这三个特性后回落到经典滚动条，CSS 才生效、滚动条常驻。
 *
 * 只需在浏览器进程设：Chromium 构建子进程命令行时会把 FeatureList 里禁用的特性
 * 一并转发给渲染进程（实测渲染进程拿到的就是排好序的合集，含 Electron 自己的三项）。
 */
app.commandLine.appendSwitch('disable-features', 'FluentScrollbar,FluentOverlayScrollbar,OverlayScrollbar')

const adapters = new Map<string, BaseAdapter>()
const tunnels = new Map<string, Tunnel | HttpTunnel>()
/**
 * 查询标签专属会话：key = `${connId}::${tabId}`。
 * 元数据/对象管理继续用共享的 `adapters`，只有「查询窗口执行 SQL」走独立物理连接，
 * 这样标签 A 的 BEGIN/ROLLBACK/USE/#temp/@变量 不会串到标签 B（W10-4）。
 */
const sessionAdapters = new Map<string, BaseAdapter>()
/**
 * COUNT 在途登记（P2-4）：自动 COUNT 保留现有规则（爸爸决定不加开关），
 * 普通 SELECT 在共享元数据池上逐请求借连接并行数，不占查询会话队列，
 * 也不再每连接一条 COUNT 适配器让多标签串行/串库/停一个杀全部。
 * 每标签一个生成号：新 COUNT/新执行/停止/关标签都递增生成号并只取消
 * 该标签这一次 COUNT，晚到的旧结果按生成号丢弃。
 * 依赖会话上下文的语句仍回落标签会话串行（见 query:count）。
 */
interface CountInflight { gen: number; cancel: (() => Promise<void> | void) | null; abort: () => void }
const countInflight = new Map<string, CountInflight>()
const countGen = new Map<string, number>()
/** 递增标签 COUNT 生成号并取消其在途 COUNT（只杀这一次，不动其它标签） */
function supersedeCount(key: string): number {
  const gen = (countGen.get(key) || 0) + 1
  countGen.set(key, gen)
  const inflight = countInflight.get(key)
  if (inflight) {
    countInflight.delete(key)
    inflight.abort() // handler 立即以「已取消」返回，不等池队列/驱动收尾
    if (inflight.cancel) void Promise.resolve(inflight.cancel()).catch((e: any) => log.warn('index', e))
  }
  return gen
}
/**
 * 标签会话状态跟踪：事务内未提交数据 / 临时表 / 会话变量只在这条物理
 * 连接上可见，命中时 COUNT 必须回落同会话串行。由 query:run 的语句更新。
 */
const sessionState = new Map<string, { inTx: boolean; sessionBound: boolean }>()
function noteSessionStatements(key: string, statements: string[]): void {
  if (!key) return
  const st = sessionState.get(key) || { inTx: false, sessionBound: false }
  for (const raw of statements) {
    const t = raw.replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)+/, '')
    if (/^(BEGIN|START\s+TRANSACTION)\b/i.test(t)) st.inTx = true
    else if (/^(COMMIT|ROLLBACK|END)\b/i.test(t)) st.inTx = false
    if (/^CREATE\s+(TEMP|TEMPORARY)\b/i.test(t) || /\bINTO\s+#/i.test(t)
      || /^SET\s+@/i.test(t) || /^SET\s+SESSION\b/i.test(t) || /:=/.test(t)) st.sessionBound = true
  }
  sessionState.set(key, st)
}
function pagingDialectOf(type: string): PagingDialect | null {
  return type === 'mysql' || type === 'mariadb' ? 'mysql'
    : type === 'postgres' ? 'postgres'
    : type === 'sqlite' ? 'sqlite'
    : type === 'mssql' ? 'mssql' : null
}
const sessionConnecting = new Map<string, Promise<BaseAdapter>>()
/** runId → 该次查询所属连接与标签，保证「停止」只取消对应标签的那一次执行 */
const runOwners = new Map<string, { connId: string; tabId?: string }>()
/**
 * 每个「查询会话」上正在执行 + 排队的查询数。
 *
 * 注意：W10-4 之后每个查询标签有自己的物理连接，所以排队范围不能再按 connId 算，
 * 否则两个标签并行执行时，后发的那个会被错误提示「排队中」（实际两边都在跑）。
 * 有 tabId 时以 `connId::tabId` 为界；旧调用没有 tabId 才退回按 connId 统计。
 */
const sessionInflight = new Map<string, number>()
/**
 * 已被用户点「停止」的 runId。
 * 多语句脚本是一条一条发的：adapter.cancel() 只能打断当前这条，
 * 循环必须自己看这个标记，否则「停止」之后剩下的语句还会继续执行（DELETE 类脚本尤其危险）。
 */
const cancelledRuns = new Set<string>()
const runScope = (connId: string, tabId?: string): string => tabId ? `${connId}::${tabId}` : connId
const jobs = new JobEngine()
/** 进行中的「测试连接」（UX-37）：testId → 取消入口，点取消真正关适配器/隧道 */
const pendingTests = new Map<string, () => void>()

/** 托盘图标（内置 32x32 PNG，避免额外二进制资源） */
const TRAY_ICON_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAB/ElEQVR42u2XzUrDQBSFs+hubLVTq9gfmrZYaysWjRu1WvAHIii4KChY30B8AleuBPEVpODGN8jCreCygi/grgvBvoAwcoZMSJobqCCJQgNnM9/NvWcmd8KMprkexvUY43qHcd1iXB8wrotf0sDOidwxjXoY16uM671fLBok1KhSxfshFFfqOybsZe+FWNy9EjHN/i4iInU0uzk8IG+cic2LZ7F1+eLIOH8UE9NlyavmtYdBGANDDGLdDLmQkzBgaVS344WjO+FTptGW/PD2y8cwBoYY6l3kpHaHRi0NXFNJciunklMMAkMMxZCTqjU2QBpAE1HfOFVsSr539e7jGANDDNUjyDmyAXQymgmzUVLFocnMsodBGFMcsW6GXGoHjWQgTJEGZouromKYorJ24KjU2BVxexb5xaaHQRgDQwxiPdwwZc6RDRSWWr4CEM/WJKcYBIYYiiHn2MD/MRB5E0a+DVmqKJKZmlxOpcTMvMMxSzeD4q4fTaK2IZI7bUdTrWPB0j/4EWUX1v3f0TAdE74ltj+RKl56/RClt0+P5m7uw2lCzHi4OJR7eBobCDTgO5IV6ttkATSmNDC0RVWPgKHhSANdK/BI5juU8mxdmsBKKKExsTvUf8LNIGefp8uy4TBjR11LJPdPAg+lkR/Lo72YRH41+xOX0yiv598lNeBNis3wAQAAAABJRU5ErkJggg=='
let tray: Tray | null = null
let mainWindow: BrowserWindow | null = null
let isQuitting = false
/**
 * 退出前的未保存检查流程：
 * - `quitAsked`：已经请渲染层问过一次，正等用户回答，别重复弹
 * - `quitConfirmed`：用户已确认（或本就没有未保存内容），下一次 before-quit 直接放行
 * 渲染层不可用（窗口已销毁 / 加载失败）时不拦，否则应用会永远退不掉。
 */
let quitAsked = false
let quitConfirmed = false

/** 系统通知（失败告警） */
function notify(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return
    new Notification({ title, body, silent: false }).show()
  } catch (e) { log.warn('index', e); /* ignore */ }
  if (tray) tray.setToolTip(`GewuDB\n${title}\n${body}`)
}

/** 记录作业历史到内存（供 UI 展示） */
const jobHistory: Array<{ id: string; kind: any; name: string; at: number; success: boolean; message: string; filePath?: string }> = []
jobs.onProgress(p => {
  // 实时推送进度到渲染进程
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('job:progress', p)
  }
  if (p.done) {
    jobHistory.unshift({ id: p.jobId, kind: p.kind, name: p.phase, at: Date.now(), success: !p.error, message: p.error || p.message })
    if (jobHistory.length > 100) jobHistory.pop()
  }
})

function getAdapter(connId: string): BaseAdapter | null {
  return adapters.get(connId) || null
}

// ---------- 安全：文件白名单（实现抽到 services/safePath.ts，L3 符号链接规范化）----------
const pathGuard = new PathGuard(() => dataDir())
const grantPath = (p: string): string => pathGuard.grant(p)
/** 只接受「用户选取过的文件」或「应用数据目录内的文件」，拒绝任意绝对路径 */
const safePath = (filePath: string): string => pathGuard.check(filePath)

/** IPC 来源校验：只接受本应用渲染进程 */
function ownSender(e: Electron.IpcMainInvokeEvent): boolean {
  try {
    const url = e.senderFrame?.url || ''
    if (url.startsWith(`${RENDERER_ORIGIN}/`) || url === RENDERER_ORIGIN) return true
    // 开发模式只放行 Vite 的确切 origin；生产包不再接受 localhost/about:blank
    const dev = process.env.ELECTRON_RENDERER_URL
    if (dev) {
      const origin = new URL(dev).origin
      return url === origin || url.startsWith(`${origin}/`)
    }
    return false
  } catch (e) { log.warn('index', e); return false }
}
/** H10：查询窗口统一超时（0=不限制，兼容长查询）；内部作业/元数据不走这里。 */
function currentQueryTimeoutMs(): number {
  return queryTimeoutMs(store.settings().queryTimeoutSec)
}
function requireOwn(e: Electron.IpcMainInvokeEvent): void {
  if (!ownSender(e)) throw new Error('拒绝来源不明的调用')
}

/**
 * 统一注册入口：所有 IPC 一律先校验来源，避免逐个 handler 漏加。
 * 与 ipcMain.handle 签名一致，注册处无需改动。
 */
/**
 * 用户级错误：内容和显示保持一致（Message 就是给用户看的），
 * 但带一个标记，让 IPC 包装器知道「这不是应用故障，不必落整段堆栈」。
 */
function userError(msg: string): Error & { userFacing?: boolean } {
  const e = new Error(msg) as Error & { userFacing?: boolean }
  e.userFacing = true
  return e
}

/**
 * IPC 参数结构校验（P2-1）：渲染层传错结构时（如 alterTable 用 changes 而非
 * {add,drop,modify}）底层会抛 `plan.drop is not iterable` 这类原始 JS 错误，
 * 直接弹给用户既看不懂又像程序崩溃。这里在统一入口把 TypeError 包装成中文提示。
 * 只拦 TypeError（结构不对的典型症状）；数据库返回的 Error 原样保留。
 */
function guardArgTypeError(channel: string, err: any): any {
  if (!(err instanceof TypeError)) return err
  log.warn(`ipc:${channel}`, `参数结构错误: ${err.message}`)
  return userError(bi(`传给程序的参数结构不正确（${err.message}），请检查后重试`, `Invalid argument structure (${err.message}). Check and retry`))
}

/** 会改变对象结构的 channel：成功后广播 tree:invalidated 让渲染层刷新侧栏（P2-2） */
const DDL_CHANNEL = /^(object:(createDatabase|dropDatabase|alterDatabase|createObject|dropObject|renameObject|truncateObject|createTable|alterTable|createIndex|dropIndex|addForeignKey|dropForeignKey|addCheck|dropCheck)|query:run)$/
/**
 * 单纯读操作/失败不算结构变更：只在这些返回 ok 时刷新，避免误刷。
 * 事件带上受影响的连接/库（scope），渲染层就能只刷新那一个库，
 * 不再每次 DDL 全量重拉所有连接和库（连接多时重命名后要等好几秒才更新）。
 */
function notifyTreeInvalidated(e: Electron.IpcMainInvokeEvent, channel: string, result: any, args: any[]): void {
  if (!DDL_CHANNEL.test(channel)) return
  if (result && typeof result === 'object' && 'ok' in result && result.ok === false) return
  // query:run 只有真正跑了 DDL 语句才刷新，避免每次 SELECT 都重读整棵树
  if (channel === 'query:run') {
    const stmts: string[] = (result?.batches || []).map((b: any) => b?.sql || '')
    if (!stmts.some(s => /^\s*(create|alter|drop|truncate|rename)\b/i.test(s))) return
  }
  let connId: string | undefined
  let db: string | undefined
  if (channel === 'query:run') {
    connId = typeof args[0] === 'string' ? args[0] : undefined
    db = typeof args[2] === 'string' ? args[2] : ''
  } else {
    connId = typeof args[0] === 'string' ? args[0] : undefined
    // 库级 DDL（建库/删库/改库）没有父库：db 置空，渲染层据此刷新该连接的库列表
    db = /^object:(create|drop|alter)Database$/.test(channel)
      ? ''
      : (typeof args[1] === 'string' ? args[1] : '')
  }
  try { if (!e.sender.isDestroyed()) e.sender.send('tree:invalidated', { connId, db }) } catch (e) { log.warn('index', e) }
}

function handle(channel: string, listener: (e: Electron.IpcMainInvokeEvent, ...args: any[]) => any): void {
  ipcMain.handle(channel, async (e, ...args) => {
    requireOwn(e)
    try {
      const result = await listener(e, ...args)
      notifyTreeInvalidated(e, channel, result, args)
      return result
    } catch (err: any) {
      // 统一记录：handler 抛错写入日志，避免界面闪一下就无从排查
      // 用户级错误（SQL 写错这类）只记一行，避免正常使用时日志被堆栈刷满
      const wrapped = guardArgTypeError(channel, err)
      if (wrapped?.userFacing) log.warn(`ipc:${channel}`, tr('zh', wrapped.message))
      else log.error(`ipc:${channel}`, err)
      throw wrapped
    }
  })
}

/** 校验值是否为非空数组，不是则返回 userError（用于 IPC 入口的结构化参数） */
function requireArray(value: any, label: string): any[] {
  if (!Array.isArray(value)) throw userError(bi(`参数「${label}」必须是数组`, `Argument "${label}" must be an array`))
  return value
}

/** 作业写文件同样只允许「用户选过的路径」或「应用数据目录」 */
function guardJobPath(cfg: JobConfig): JobConfig {
  if (!cfg?.filePath) return cfg
  return { ...cfg, filePath: safePath(cfg.filePath) }
}

/**
 * 解析出真正可连的配置（SSH / HTTP 隧道改写）。
 * 隧道按 tunnelKey 复用：同一连接的多个查询标签各建一条物理会话，但共用一条隧道，
 * 不能让后建的会话把前一条隧道 close 掉（W10-4 会话隔离）。
 */
async function effectiveConfig(cfg: ConnectionConfig, tunnelKey?: string): Promise<ConnectionConfig> {
  const viaTunnel = (localPort: number): ConnectionConfig =>
    cfg.type === 'mongodb' && cfg.host.includes('://')
      ? { ...cfg, host: rewriteMongoUri(cfg.host, '127.0.0.1', localPort), port: localPort }
      : { ...cfg, host: '127.0.0.1', port: localPort }
  // 优先 SSH；未开 SSH 时走 HTTP 隧道（两者都是本机端口转发，适配器无感）
  const cfgTunnel = cfg.ssh?.enabled && cfg.ssh.host ? cfg.ssh : (cfg.http?.enabled && cfg.http.url ? cfg.http : null)
  if (!cfgTunnel) return cfg
  const existing = tunnelKey ? tunnels.get(tunnelKey) : undefined
  if (existing) return viaTunnel(existing.localPort)
  const target = tunnelTarget(cfg)
  const tunnel = cfg.ssh?.enabled && cfg.ssh.host
    ? await openTunnel(cfg.ssh, target.host, target.port)
    : await openHttpTunnel(cfg.http!, target.host, target.port)
  if (tunnelKey) tunnels.set(tunnelKey, tunnel)
  return viaTunnel(tunnel.localPort)
}

/**
 * 按连接配置构造适配器（含 SSH 隧道改写与设置下发）。
 * role=shared 每连接一条持有元数据池；role=session 每标签一条只持会话
 * 连接、借 shared 的池（P2-3）；测试连接 standalone 行为不变。
 * 驱动模块在 createAdapter 内按类型动态 import（P2-1 懒加载）。
 */
async function buildAdapter(
  cfg: ConnectionConfig, tunnelKey?: string, role: AdapterRole = 'standalone', metaPeer?: BaseAdapter
): Promise<BaseAdapter> {
  const a = await createAdapter(await effectiveConfig(cfg, tunnelKey), { role, metaPeer })
  a.setMaxRows(store.settings().maxRows)
  return a
}

function closeTunnel(connId: string): void {
  const t = tunnels.get(connId)
  if (t) { t.close(); tunnels.delete(connId) }
}

/**
 * M2：ping 存活缓存 15s。旧版每次 IPC 先 ping、会话双 ping，
 * 高延迟链路每次点击多 1-2 个 RTT；15s 内刚确认存活的适配器直接复用，
 * 真断连时下一次真实查询会报错并在下个 ensure 时重建。
 */
const pingOkAt = new WeakMap<BaseAdapter, number>()
async function pingFresh(a: BaseAdapter): Promise<boolean> {
  const at = pingOkAt.get(a) || 0
  if (Date.now() - at < 15000) return true
  const ok = await a.ping().catch(() => false)
  if (ok) pingOkAt.set(a, Date.now())
  return ok
}
function markPingOk(a: BaseAdapter): void { pingOkAt.set(a, Date.now()) }

/**
 * M13/P2-3：会话上限与空闲回收。每标签一条会话物理连接（隔离必需），
 * 元数据池每连接恒定一份不随标签放大；会话总数硬上限 MAX_SESSIONS，
 * 超限先淘汰最久未用的空闲会话（事务中/会话绑定/忙碌的不淘汰），
 * 实在无可淘汰时拒绝新建并明示，连接数有界不打满服务端。
 */
const MAX_SESSIONS = 64
const SESSION_IDLE_MS = 10 * 60 * 1000
const sessionLastUsed = new Map<string, number>()
function touchSession(key: string): void { sessionLastUsed.set(key, Date.now()) }
function evictSession(key: string, a: BaseAdapter): void {
  sessionAdapters.delete(key)
  sessionLastUsed.delete(key)
  sessionState.delete(key)
  supersedeCount(key)
  countGen.delete(key)
  void a.drainAndClose(3000).catch((e: any) => log.warn('index', e))
}
function evictIdleSessions(exceptKey?: string, limit = MAX_SESSIONS): void {
  const now = Date.now()
  const eligible = [...sessionAdapters.entries()]
    .filter(([key, a]) => {
      if (key === exceptKey) return false
      const st = sessionState.get(key)
      return !st?.inTx && !st?.sessionBound && a.busyCount === 0
    })
    .sort((x, y) => (sessionLastUsed.get(x[0]) || 0) - (sessionLastUsed.get(y[0]) || 0))
  for (const [key, a] of eligible) {
    const idle = now - (sessionLastUsed.get(key) || 0)
    if (idle > SESSION_IDLE_MS || sessionAdapters.size + sessionConnecting.size > limit) {
      evictSession(key, a)
    }
  }
}
const sessionSweeper = setInterval(() => evictIdleSessions(), 60000)
sessionSweeper.unref?.()

/** 正在建立连接的 in-flight Promise，避免并发 IPC 各自建连、互相关闭隧道 */
const connecting = new Map<string, Promise<BaseAdapter>>()
async function ensureConnected(connId: string): Promise<BaseAdapter> {
  const inflight = connecting.get(connId)
  if (inflight) return inflight
  const task = (async () => {
    const existing = adapters.get(connId)
    if (existing && !existing.isDraining && await pingFresh(existing)) return existing
    if (existing) {
      // M14：旧适配器 draining 后台关闭，在途工作不被半路掐断；隧道有会话在用时不关
      adapters.delete(connId)
      void existing.drainAndClose().catch((e: any) => log.warn('index', e))
      const prefix = `${connId}::`
      if (![...sessionAdapters.keys()].some(k => k.startsWith(prefix))) closeTunnel(connId)
    }
    const cfg = store.listConnections().find(c => c.id === connId)
    if (!cfg) throw new Error(bi('连接不存在', 'Connection not found'))
    if (cfg.credentialLost) throw new Error(bi('该连接已保存的密码无法解密（本机凭据密钥已更换或丢失），请打开「编辑连接」重新输入密码并保存后再连接', 'The saved password for this connection can no longer be decrypted (the local credential key changed). Open "Edit Connection", re-enter the password and save.'))
    const a = await buildAdapter(cfg, connId, 'shared')
    try {
      await a.connect()
    } catch (e) {
      closeTunnel(connId)
      throw e
    }
    adapters.set(connId, a)
    // shared 重建后，存量标签会话的元数据借用指向新池（会话连接不动）
    const prefix = `${connId}::`
    for (const [key, s] of sessionAdapters) if (key.startsWith(prefix)) s.setMetaPeer(a)
    markPingOk(a)
    return a
  })()
  connecting.set(connId, task)
  try { return await task } finally { connecting.delete(connId) }
}

/**
 * 取某个查询标签的专属会话（W10-4）。
 * 先确保连接本身可用并建好隧道，再为该标签单独建一条物理连接；
 * 隧道按 connId 复用，不会为每个标签各开一条。
 */
async function ensureSession(connId: string, tabId: string): Promise<BaseAdapter> {
  const shared = await ensureConnected(connId)
  const key = `${connId}::${tabId}`
  // M14：inflight 优先双重检查，并发首查不重复建会话泄漏连接
  const inflight = sessionConnecting.get(key)
  if (inflight) return inflight
  const live = sessionAdapters.get(key)
  if (live && !live.isDraining && await pingFresh(live)) { touchSession(key); return live }
  if (live) { sessionAdapters.delete(key); void live.drainAndClose().catch((e: any) => log.warn('index', e)) }
  evictIdleSessions(key, MAX_SESSIONS - 1) // 为新会话腾位：淘汰最久未用空闲会话
  if (sessionAdapters.size + sessionConnecting.size >= MAX_SESSIONS) {
    throw new Error(bi(
      `查询会话已达上限（${MAX_SESSIONS}），请关闭不用的查询标签后再试`,
      `Too many query sessions (${MAX_SESSIONS}); close unused query tabs and retry`))
  }
  const cfg = store.listConnections().find(c => c.id === connId)
  if (!cfg) throw new Error(bi('连接不存在', 'Connection not found'))
  const task = (async () => {
    const a = await buildAdapter(cfg, connId, 'session', shared)
    await a.connect()
    sessionAdapters.set(key, a)
    markPingOk(a)
    touchSession(key)
    return a
  })()
  sessionConnecting.set(key, task)
  try { return await task } finally { sessionConnecting.delete(key) }
}

/** 标签关闭时释放它的专属会话 */
function closeSession(connId: string, tabId: string): void {
  const key = `${connId}::${tabId}`
  sessionState.delete(key)
  supersedeCount(key)
  countGen.delete(key)
  const a = sessionAdapters.get(key)
  if (!a) return
  sessionAdapters.delete(key)
  sessionLastUsed.delete(key)
  void a.drainAndClose().catch((e: any) => log.warn('index', e))
}

/** 连接断开/删除时释放该连接下所有标签会话 */
function closeSessionsOfConn(connId: string): Promise<void> {
  const drains: Array<Promise<void>> = []
  const prefix = `${connId}::`
  for (const key of [...sessionState.keys()]) if (key.startsWith(prefix)) sessionState.delete(key)
  for (const key of [...countInflight.keys()]) if (key.startsWith(prefix)) supersedeCount(key)
  for (const key of [...countGen.keys()]) if (key.startsWith(prefix)) countGen.delete(key)
  for (const [key, a] of sessionAdapters) {
    if (!key.startsWith(prefix)) continue
    sessionAdapters.delete(key)
    sessionLastUsed.delete(key)
    drains.push(a.drainAndClose().catch((e: any) => log.warn('index', e)))
  }
  return Promise.all(drains).then(() => undefined)
}

/** 设置变更时把新的 maxRows 下发给所有已建立的适配器 */
function applySettingsToAdapters(s: AppSettings): void {
  for (const a of adapters.values()) a.setMaxRows(s.maxRows)
  for (const a of sessionAdapters.values()) a.setMaxRows(s.maxRows)
}

function registerIpc(): void {
  // ---------- 连接 ----------
  // 渲染层只能拿到脱敏副本；主进程内部（connect / query / job）仍用解密后的完整配置
  handle('connections:list', e => { requireOwn(e); return store.listConnectionsRedacted() })
  handle('connections:save', (e, cfg: ConnectionConfig) => { requireOwn(e); return store.saveConnection(cfg) })
  handle('connections:remove', (_e, id: string) => {
    const a = adapters.get(id)
    if (a) { adapters.delete(id); void a.drainAndClose().catch((e: any) => log.warn('index', e)) }
    void closeSessionsOfConn(id).then(() => closeTunnel(id))
    // 查询目录按「连接名」建，必须先按还存在的连接算出目录名再删连接，否则算出来的是连接 id
    store.removeQueriesOfConn(id)
    store.removeConnection(id)
  })
  handle('connections:test', async (e, cfg: ConnectionConfig, testId?: string) => {
    requireOwn(e)
    // M13：测试连接并发上限，连点不堆积半开连接/隧道
    if (pendingTests.size >= 4) {
      return { ok: false, errorKind: 'busy', message: bi('已有多个测试连接进行中，请稍后再试', 'Too many connection tests in progress; try again shortly') }
    }
    let a: BaseAdapter | null = null
    const testKey = '__test__' + randomUUID()
    const id = testId || testKey
    // 编辑已有连接时渲染层只拿到掩码，这里还原为真实口令再测试
    cfg = store.resolveSecrets(cfg)
    if (cfg.credentialLost) {
      return {
        ok: false, errorKind: 'auth',
        message: bi('已保存的密码无法解密（本机凭据密钥已更换或丢失），请重新输入密码后再测试', 'The saved password can no longer be decrypted (the local credential key changed). Enter the password again.')
      }
    }
    type TestResult = { ok: boolean; message: string; version?: string; errorKind?: string; detail?: string }
    // UX-37：10 秒超时（旧 3 秒在慢网络/云库上误报），可取消，
    // 失败区分超时/拒绝/认证/解析/TLS，一句结论 + 原文 detail。
    let cancelled = false
    let resolveCancel!: (r: TestResult) => void
    const cancelPromise = new Promise<TestResult>(resolve => { resolveCancel = resolve })
    pendingTests.set(id, () => {
      cancelled = true
      // 真正取消：关适配器与隧道，打断正在进行的 connect，而不是只放弃等待
      void a?.close().catch(() => {})
      closeTunnel(testKey)
      resolveCancel({ ok: false, errorKind: 'cancelled', message: bi('已取消测试连接', 'Connection test cancelled') })
    })
    const work = (async (): Promise<TestResult> => {
      try {
        a = await buildAdapter(cfg, testKey)
        if (cancelled) return { ok: false, errorKind: 'cancelled', message: bi('已取消测试连接', 'Connection test cancelled') }
        await a.connect()
        const dbs = await a.listDatabases()
        const ver = await a.query('SELECT VERSION() AS v').catch(() => null)
        const version = ver?.rows?.[0]?.v ? String(ver.rows[0].v) : undefined
        return { ok: true, message: bi(`连接成功，发现 ${dbs.length} 个数据库`, `Connected, ${dbs.length} database(s) found`), version }
      } catch (err: any) {
        if (cancelled) return { ok: false, errorKind: 'cancelled', message: bi('已取消测试连接', 'Connection test cancelled') }
        const raw = err?.message || String(err)
        return {
          ok: false,
          errorKind: classifyConnectionError(raw),
          message: bi(connectionTestSummary(raw, 'zh'), connectionTestSummary(raw, 'en')),
          detail: raw
        }
      } finally {
        pendingTests.delete(id)
        try { await a?.close() } catch (e) { log.warn('index', e); /* ignore */ }
        closeTunnel(testKey)
      }
    })()
    const timeout = new Promise<TestResult>(resolve => {
      const timer = setTimeout(() => {
        // 超时也要释放底层连接，避免悬挂的 connect 继续占隧道
        void a?.close().catch(() => {})
        closeTunnel(testKey)
        resolve({
          ok: false, errorKind: 'timeout',
          message: bi(connectionTestSummary('ETIMEDOUT', 'zh'), connectionTestSummary('ETIMEDOUT', 'en'))
        })
      }, TEST_CONNECTION_TIMEOUT_MS)
      void work.then(() => clearTimeout(timer))
      void cancelPromise.then(() => clearTimeout(timer))
    })
    return Promise.race([work, timeout, cancelPromise])
  })
  handle('connections:testCancel', (e, testId: string) => {
    requireOwn(e)
    const cancel = pendingTests.get(testId)
    if (!cancel) return false
    cancel()
    return true
  })
  handle('connections:connect', async (_e, id: string) => {
    try { await ensureConnected(id); return { ok: true, message: bi('已连接', 'Connected') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('connections:disconnect', async (_e, id: string) => {
    // M14：先摘除映射拒绝新工作，在途完成后再关适配器与隧道
    const a = adapters.get(id)
    if (a) adapters.delete(id)
    await Promise.all([
      a ? a.drainAndClose().catch((e: any) => log.warn('index', e)) : Promise.resolve(),
      closeSessionsOfConn(id)
    ])
    closeTunnel(id)
  })
  handle('connections:connectedIds', () => [...adapters.keys()])
  // 导出连接：仅在用户显式导出时给真实凭证（列表接口只给掩码）
  // W-09：主进程二次确认后才发放明文凭证；取消返回 null（渲染层据此中止导出）
  handle('connections:secrets', async (e, ids: string[]) => {
    requireOwn(e)
    const want = new Set((Array.isArray(ids) ? ids : []).filter(x => typeof x === 'string'))
    const list = store.listConnections().filter(c => want.has(c.id))
    if (!list.length) return []
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      title: bi('导出连接凭证', 'Export connection credentials'),
      message: bi(`即将导出 ${list.length} 个连接的明文凭证（含密码）`,
        `About to export plaintext credentials for ${list.length} connection(s), including passwords`),
      detail: bi('导出文件将包含可直接登录数据库的密码与 SSH 口令，请妥善保管；仅在确认是你本人操作时继续。',
        'The export file will contain database passwords and SSH credentials that can log in directly. Keep it safe and continue only if this is your own action.'),
      buttons: [bi('继续导出', 'Continue export'), bi('取消', 'Cancel')],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response !== 0) return null
    return list
  })

  // ---------- 元数据 ----------
  handle('meta:databases', async (_e, id: string) => (await ensureConnected(id)).listDatabases())
  handle('meta:objects', async (_e, id: string, database: string) => (await ensureConnected(id)).listObjects(database))
  handle('meta:tableMeta', async (_e, id: string, database: string, table: string) => (await ensureConnected(id)).tableMeta(database, table))
  handle('meta:tableProperties', async (_e, id: string, database: string, table: string) => (await ensureConnected(id)).tableProperties(database, table))
  // 表名 → 库名（未绑定默认库时补全字段用，一条系统表查询替代扫描全部库）
  handle('meta:locateTable', async (_e, id: string, table: string) => (await ensureConnected(id)).locateTable(table))
  // 全库表名索引（编辑器补全的数据源，一次查询替代逐库拉对象）
  handle('meta:tableIndex', async (_e, id: string) => (await ensureConnected(id)).tableIndex())

  // ---------- 对象管理（DDL，供右键菜单使用） ----------
  handle('object:createDatabase', async (_e, id: string, name: string, charset?: string, collation?: string) => {
    try {
      const conn = store.listConnections().find(c => c.id === id)
      // 「新建数据库」的字符集 / 排序规则：仅 MySQL 系支持，作为 CREATE DATABASE 子句带上。
      const canSetCharset = conn?.type === 'mysql' || conn?.type === 'mariadb'
      if (canSetCharset && (charset || collation)) {
        if (!/^[A-Za-z0-9_]+$/.test(charset || '') || !/^[A-Za-z0-9_]+$/.test(collation || ''))
          return { ok: false, message: bi('字符集或排序规则格式不合法', 'Invalid charset or collation') }
        const sql = `CREATE DATABASE ${quoteIdent(name, '`')} CHARACTER SET ${charset} COLLATE ${collation}`
        await (await ensureConnected(id)).query(sql)
        return { ok: true, message: bi('已新建数据库', 'Database created'), sql }
      }
      await (await ensureConnected(id)).createDatabase(name)
      return { ok: true, message: bi('已新建数据库', 'Database created') }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  /** 新建数据库的字符集 / 排序规则候选项（「新建数据库」对话框） */
  handle('object:charsetOptions', async (_e, id: string) => {
    try {
      const conn = store.listConnections().find(c => c.id === id)
      if (conn?.type !== 'mysql' && conn?.type !== 'mariadb')
        return { ok: false, message: bi('当前数据库类型不支持指定字符集', 'Charset is not supported for this database type') }
      const ad = await ensureConnected(id)
      const [cs, co, dv] = await Promise.all([
        ad.query('SHOW CHARACTER SET'),
        ad.query('SHOW COLLATION'),
        ad.query("SHOW VARIABLES WHERE Variable_name IN ('character_set_server','collation_server')")
      ])
      const vars: Record<string, string> = {}
      for (const r of dv.rows) vars[String((r as any).Variable_name)] = String((r as any).Value || '')
      const charsets = cs.rows.map((r: any) => String(r.Charset)).filter(Boolean)
      const collations: Record<string, string[]> = {}
      for (const r of co.rows) {
        const k = String((r as any).Charset || '')
        if (!k) continue
        ;(collations[k] ||= []).push(String((r as any).Collation))
      }
      const charset = vars.character_set_server || 'utf8mb4'
      const collation = vars.collation_server && (collations[charset] || []).includes(vars.collation_server)
        ? vars.collation_server : (collations[charset] || [])[0] || ''
      return { ok: true, message: bi('已读取字符集列表', 'Charsets loaded'), charsets, collations, charset, collation }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:dropDatabase', async (_e, id: string, name: string) => {
    try { await (await ensureConnected(id)).dropDatabase(name); return { ok: true, message: bi('已删除数据库', 'Database dropped') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  /** 编辑数据库：读取当前字符集/排序规则及候选项（对齐 「编辑数据库」属性页） */
  handle('object:databaseInfo', async (_e, id: string, database: string) => {
    try {
      const conn = store.listConnections().find(c => c.id === id)
      if (conn?.type !== 'mysql' && conn?.type !== 'mariadb')
        return { ok: false, message: bi('当前数据库类型不支持编辑数据库属性', 'Editing database properties is not supported for this database type') }
      const ad = await ensureConnected(id)
      // F-15/W-07：原实现只把单引号翻倍，反斜杠可逃逸（MySQL 默认 NO_BACKSLASH_ESCAPES=OFF）；
      // 改为按 MySQL 方言转义字面量（同时处理反斜杠与单引号），不再手写拼接。
      const info = await ad.query(
        `SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ${sqlLiteral(String(database ?? ''), 'mysql')}`
      )
      const cs = await ad.query('SHOW CHARACTER SET')
      const co = await ad.query('SHOW COLLATION')
      const charsets = cs.rows.map((r: any) => String(r.Charset)).filter(Boolean)
      const collations: Record<string, string[]> = {}
      for (const r of co.rows) {
        const k = String((r as any).Charset || '')
        if (!k) continue
        ;(collations[k] ||= []).push(String((r as any).Collation))
      }
      const row: any = info.rows[0] || {}
      return {
        ok: true, message: bi('已读取数据库属性', 'Database properties loaded'),
        charset: String(row.charset || ''), collation: String(row.collation || ''), charsets, collations
      }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:alterDatabase', async (_e, id: string, database: string, charset: string, collation: string) => {
    if (!/^[A-Za-z0-9_]+$/.test(charset) || !/^[A-Za-z0-9_]+$/.test(collation))
      return { ok: false, message: bi('字符集或排序规则格式不合法', 'Invalid charset or collation') }
    try {
      const conn = store.listConnections().find(c => c.id === id)
      if (conn?.type !== 'mysql' && conn?.type !== 'mariadb')
        return { ok: false, message: bi('当前数据库类型不支持编辑数据库属性', 'Editing database properties is not supported for this database type') }
      const sql = `ALTER DATABASE ${quoteIdent(database, '`')} CHARACTER SET ${charset} COLLATE ${collation}`
      await (await ensureConnected(id)).query(sql)
      return { ok: true, message: bi('已修改数据库属性', 'Database properties updated'), sql }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:createObject', async (_e, id: string, database: string, kind: string, name: string) => {
    try { await (await ensureConnected(id)).createObject(database, kind, name); return { ok: true, message: bi('已新建对象', 'Object created') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:dropObject', async (_e, id: string, database: string, kind: string, name: string) => {
    try { await (await ensureConnected(id)).dropObject(database, kind, name); return { ok: true, message: bi('已删除对象', 'Object dropped') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:renameObject', async (_e, id: string, database: string, kind: string, oldName: string, newName: string) => {
    try { await (await ensureConnected(id)).renameObject(database, kind, oldName, newName); return { ok: true, message: bi('已重命名', 'Renamed') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:truncateObject', async (_e, id: string, database: string, kind: string, name: string) => {
    try { await (await ensureConnected(id)).truncateObject(database, kind, name); return { ok: true, message: bi('已清空数据', 'Data truncated') } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  // —— 表设计器 ——
  handle('object:createTable', async (_e, id: string, database: string, table: string, columns: ColumnDef[]) => {
    try {
      const a = await ensureConnected(id)
      const sql = await a.createTableWithColumns(database, table, columns)
      return { ok: true, message: bi('已创建数据表', 'Table created'), sql }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:alterTable', async (_e, id: string, database: string, table: string, plan: TableDesignPlan) => {
    try {
      if (!plan || typeof plan !== 'object' || !('add' in plan || 'drop' in plan || 'modify' in plan))
        throw userError(bi('表结构变更计划无效：应为包含 add/drop/modify 的对象', 'Invalid table design plan: expected an object with add/drop/modify'))
      requireArray((plan as any).add ?? [], 'add')
      requireArray((plan as any).drop ?? [], 'drop')
      requireArray((plan as any).modify ?? [], 'modify')
      const a = await ensureConnected(id)
      const sql = await a.alterTable(database, table, plan)
      return { ok: true, message: sql.length ? bi(`已执行 ${sql.length} 条结构变更`, `${sql.length} structure change(s) applied`) : bi('表结构无变化', 'No structure changes'), sql }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:definition', async (_e, id: string, database: string, kind: string, name: string) => {
    try {
      const ddl = await (await ensureConnected(id)).objectDefinition(database, kind, name)
      return { ok: true, message: bi('已读取定义', 'Definition loaded'), ddl }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  // ---------- 结构同步 ----------
  handle('structure:compare', async (_e, payload: {
    sourceConnId: string; sourceDatabase: string; targetConnId: string; targetDatabase: string; tables?: string[]
  }) => {
    const srcCfg = store.listConnections().find(c => c.id === payload.sourceConnId)
    const dstCfg = store.listConnections().find(c => c.id === payload.targetConnId)
    if (!srcCfg || !dstCfg) return { ok: false, message: bi('连接已被删除，请重新选择', 'Connection was removed; please select again') }
    const src = await ensureConnected(payload.sourceConnId)
    const dst = await ensureConnected(payload.targetConnId)
    return compareStructures(src, dst, payload, srcCfg.type, dstCfg.type)
  })

  // ---------- 数据生成 ----------
  handle('generator:recommend', async (_e, id: string, database: string, table: string) => {
    const cfg = store.listConnections().find(c => c.id === id)
    if (!cfg) return []
    const a = await ensureConnected(id)
    const meta = await a.tableMeta(database, table)
    return recommendAll(meta.columns, cfg.type, meta.primaryKeys, meta.foreignKeys)
  })
  handle('generator:preview', async (_e, id: string, database: string, table: string, configs: GeneratorConfig[], rows: number, truncate?: boolean) => {
    const a = await ensureConnected(id)
    const ctx = createContext()
    const cfgs = configs || []
    await loadForeignRefs(a, database, cfgs, ctx)
    // 与实际生成（jobs.runGenerate）同一套序列起点校准：预览样例的序列值
    // 必须与实际写入一致，不能预览 101-112、实际却写 7-16。清空模式不校准。
    if (!truncate) {
      const cfg = store.listConnections().find(c => c.id === id)
      if (cfg) await applySequenceStarts(a, database, table, cfgs, cfg.type)
    }
    const count = Math.min(50, Math.max(1, Number(rows) || 10))
    const data = generateRows(count, cfgs, ctx)
    return { columns: Object.keys(data[0] || {}), rows: data }
  })

  // ---------- 查询 ----------
  handle('query:run', packOut(async (e, id: string, sql: string, database?: string, runId?: string, tabId?: string, continueOnError?: boolean, pageSize?: number) => {
    requireOwn(e)
    // W-12：入口严格校验参数类型，不再静默强转或抛裸 TypeError
    if (typeof id !== 'string' || !id) throw userError(bi('参数「连接 ID」必须是字符串', 'Argument "connection id" must be a string'))
    if (typeof sql !== 'string') throw userError(bi('参数「SQL」必须是字符串', 'Argument "sql" must be a string'))
    if (database != null && typeof database !== 'string') throw userError(bi('参数「数据库」必须是字符串', 'Argument "database" must be a string'))
    if (runId != null && typeof runId !== 'string') throw userError(bi('参数「runId」必须是字符串', 'Argument "runId" must be a string'))
    if (tabId != null && typeof tabId !== 'string') throw userError(bi('参数「tabId」必须是字符串', 'Argument "tabId" must be a string'))
    if (continueOnError != null && typeof continueOnError !== 'boolean') throw userError(bi('参数「遇错继续」必须是布尔值', 'Argument "continueOnError" must be a boolean'))
    if (pageSize != null && (typeof pageSize !== 'number' || !Number.isInteger(pageSize))) {
      throw userError(bi('每页行数不合法（只支持 50/100/200/500/1000/5000）', 'Invalid page size (only 50/100/200/500/1000/5000 are supported)'))
    }
    const cfg = store.listConnections().find(c => c.id === id)
    const started = Date.now()
    // 新执行取代该标签旧 COUNT：生成号递增 + 只取消那一次（P2-4）
    if (tabId) supersedeCount(`${id}::${tabId}`)
    if (runId) runOwners.set(runId, { connId: id, tabId })
    // 排队提示：只在同一个查询会话内判断。不同标签各自有独立会话，不应互相报「排队中」。
    const scope = runScope(id, tabId)
    const ahead = sessionInflight.get(scope) || 0
    sessionInflight.set(scope, ahead + 1)
    if (ahead > 0) {
      try {
        if (!e.sender.isDestroyed()) e.sender.send('query:queued', { connId: id, runId: runId || '', position: ahead })
      } catch (e) { log.warn('index', e); /* 窗口已关闭 */ }
    }
    const writeHistory = (ok: boolean, rowCount: number, durationMs: number, error?: string, affectedRows?: number, outcome?: HistoryOutcome) => {
      // 「保存历史」关掉后不再落盘
      if (store.settings().historyEnabled === false) return
      // 取消不再写 success=true：status/statements 记真实状态，
      // success 恒为 status==='success' 兼容旧筛选
      const status = outcome?.status ?? (ok ? 'success' : 'failed')
      store.addHistory({
        id: randomUUID(), connId: id, connName: cfg?.name || id, sql, at: Date.now(),
        durationMs, success: status === 'success', status,
        ...(outcome?.statements?.length ? { statements: outcome.statements } : {}),
        rowCount, error, database, affectedRows
      } as HistoryEntry)
    }
    /** 由结果（逐条清单/停止标记/错误）汇总历史状态，单条取消与多语句取消同一口径 */
    const outcomeOf = (r: QueryResult) => deriveHistoryOutcome({
      batches: r.batches, stopped: r.stopped, partial: r.partial, error: r.error
    })
    // 实时进度：边取行边推给渲染端（运行时间 / 已取行数），停止时主进程仍会返回半截结果
    const onProgress = (p: { rows: number; elapsedMs: number; columns: string[] }) => {
      try {
        if (!e.sender.isDestroyed()) e.sender.send('query:progress', { connId: id, runId: runId || '', ...p })
      } catch (e) { log.warn('index', e); /* 窗口已关闭 */ }
    }
    /**
     * 逐条语句的执行过程（「信息」页是边跑边追加的）。
     * 脚本一跑几十条时，只等最后那次汇总返回会让用户以为卡死 —— 每开始一条、
     * 每完成一条各推一次，渲染端实时往「信息」表里加行。
     */
    const sendStmt = (payload: Record<string, unknown>) => {
      try {
        if (!e.sender.isDestroyed()) e.sender.send('query:stmt', { connId: id, runId: runId || '', ...payload })
      } catch (err) { log.warn('index', err); /* 窗口已关闭 */ }
    }
    /**
     * 有流式实现的适配器走流式（MySQL/MariaDB），其余回落到一次性查询。
     * db 显式传入：多语句脚本里只有第一条带工具栏库，后续不再 `USE`，
     * 否则脚本自己的 `USE mysql;` 会被工具栏库覆盖，后面的语句跑错库。
     */
    // 离散分页第一页大小：渲染层每页行数（=配置 settings.pageSize）；
    // 不传时取配置值（配置选项 50/200 等原样接受，不再打回 1000）。
    // D-06：显式传入的 pageSize 与 query:page 同一口径——只接受 50/100/200/500/1000/5000，
    // 非法值直接报错，不再静默回落 100（两处校验口径不一致，调用方拿不到反馈）。
    const firstPageLimit = pageSize == null
      ? normalizeResultPageSize(store.settings().pageSize)
      : pageSize
    if (!(RESULT_PAGE_SIZES as readonly number[]).includes(firstPageLimit)) {
      throw userError(bi('每页行数不合法（只支持 50/100/200/500/1000/5000）', 'Invalid page size (only 50/100/200/500/1000/5000)'))
    }
    const timeoutMs = currentQueryTimeoutMs()
    const runOne = async (adapter: any, text: string, db?: string, paged = false): Promise<QueryResult> => {
      const opts = paged
        ? { paged: true, offset: 0, limit: firstPageLimit, timeoutMs, capRows: true, continueOnError: !!continueOnError }
        : { timeoutMs, capRows: true, continueOnError: !!continueOnError }
      if (typeof adapter.queryStream === 'function') {
        // MySQL 流式路径不经 BaseAdapter.query 的超时竞速，这里补一层并取消会话查询
        const run = adapter.queryStream(text, db, onProgress, opts)
        if (!timeoutMs) return run
        let timer: NodeJS.Timeout | undefined
        try {
          return await Promise.race([
            run,
            new Promise<never>((_res, rej) => {
              timer = setTimeout(() => {
                try { adapter.cancel?.() } catch { /* ignore */ }
                rej(new Error(bi(`查询超时（${Math.round(timeoutMs / 1000)} 秒），已取消`, `Query timed out after ${Math.round(timeoutMs / 1000)}s and was cancelled`)))
              }, timeoutMs)
            })
          ])
        } finally { if (timer) clearTimeout(timer) }
      }
      return adapter.query(text, db, opts)
    }
    try {
      // 每个查询标签用独立物理会话：BEGIN/ROLLBACK/USE/#temp/@变量 互不干扰（W10-4）
      const a = tabId ? await ensureSession(id, tabId) : await ensureConnected(id)
      // 多语句：按引号感知切分后顺序执行（粘贴脚本、备份还原脚本常用）
      if (cfg?.type === 'mongodb') {
        const result = await a.query(sql, database, { timeoutMs, capRows: true })
        writeHistory(!result.error && !result.stopped, result.rowCount, result.durationMs, result.error, result.affectedRows, outcomeOf(result))
        return result
      }
      // 按方言切分：MySQL 认 DELIMITER（存储过程/触发器）、SQL Server 认独占一行的 GO；
      // 纯注释语句会被剔除（ 否则 `-- 说明` 这种脚本会报 Query was empty）
      const statements = splitStatements(sql, cfg?.type)
      if (tabId) noteSessionStatements(`${id}::${tabId}`, statements)
      if (!statements.length) {
        const empty: QueryResult = {
          columns: [], rows: [], rowCount: 0, affectedRows: 0, durationMs: Date.now() - started,
          truncated: false, info: bi('没有可执行的语句', 'Nothing to execute'),
          statements: 0, batches: [], resultSets: []
        }
        return empty
      }
      if (statements.length <= 1) {
        // 用切分后的文本执行：脚本里可能带 DELIMITER / GO 这类客户端指令，原样发过去会报错
        sendStmt({ begin: true, index: 0, total: 1, sql: statements[0] ?? sql })
        // 单条语句走服务端离散分页：可分页 SELECT 首次只取第一页（limit=每页行数），
        // 翻页经 query:page 按 offset/limit 取目标页替换显示；不可分页语句单页取回。
        // 多语句不分页取页：后续语句可能已改变会话状态，重跑前面的 SELECT 会取错数据。
        const result = await runOne(a, statements[0] ?? sql, database, true)
        // 真实总行数不在这里同步 COUNT：结果先返回渲染层显示首屏，
        // 渲染层随后经 query:count 异步 COUNT（普通 SELECT 独立连接并行）
        // 回填 totalRowsExact / 总页数，计数中状态栏显示「共 … 条」。
        // 同步 COUNT 会让大表/复杂查询的首屏被一次慢 COUNT 挡住；
        // 依赖 USE/#temp/@变量/事务上下文的语句由 query:count 回落同会话串行。
        const singleOutcome = outcomeOf(result)
        if (!singleOutcome.statements && singleOutcome.status !== 'success') {
          singleOutcome.statements = [{
            sql: statements[0] ?? sql,
            status: singleOutcome.status === 'cancelled' ? 'cancelled' : 'error',
            ...(result.error ? { error: result.error } : {})
          }]
        }
        writeHistory(singleOutcome.success, result.rowCount, result.durationMs, result.error, result.affectedRows, singleOutcome)
        // 单条语句也带一行清单：对单条 DELETE/UPDATE/INSERT 同样在「信息」页签
        // 记一行 `Affected rows: N`，DDL 记 `OK`。默认停在哪个页签由渲染进程按有无结果集决定
        const one = {
          sql: statements[0] ?? sql,
          ok: singleOutcome.status === 'success',
          status: (singleOutcome.status === 'cancelled' ? 'cancelled' : singleOutcome.status === 'failed' ? 'error' : 'ok') as 'ok' | 'error' | 'cancelled',
          rowCount: result.rowCount,
          affectedRows: result.affectedRows,
          durationMs: result.durationMs ?? (Date.now() - started)
        }
        // Redis 多命令在适配器内逐条执行并自带 batches/resultSets（组D 15a）：
        // 保留它逐条的清单，不要压成一行把中间结果藏掉
        if (result.batches && (result.batches.length > 1 || result.error)) {
          for (let i = 0; i < result.batches.length; i++) sendStmt({ index: i, total: result.batches.length, batch: result.batches[i] })
          return result
        }
        sendStmt({ index: 0, total: 1, batch: one })
        return {
          ...result,
          statements: 1,
          executed: 1,
          batches: [one]
        }
      }
      const batches: NonNullable<QueryResult['batches']> = []
      const resultSets: NonNullable<QueryResult['resultSets']> = []
      let last: QueryResult | null = null
      let affected = 0
      /** 已真正执行的条数（成功 + 失败），用于「已执行 M/N 条语句」 */
      let executed = 0
      /** 遇错继续模式下累计失败条数与首条错误，用于结束摘要（失败语句不会被补成 skipped） */
      let failedCount = 0
      // F-03：保存未编码的首条失败原文，最后只做一次 bi()；
      // 旧实现先 bi() 再塞进外层 bi()，渲染层只解一层，界面残留 \u0001DBI18N\u0001 乱码
      let firstFail: { no: number; msg: string } | null = null
      const aborted = () => !!runId && cancelledRuns.has(runId)
      /** 停止后剩下的语句补一行「未执行」，用户才知道脚本没跑完 */
      const markSkipped = (from: number) => {
        for (let i = from; i < statements.length; i++) {
          batches.push({ sql: statements[i], ok: false, status: 'skipped', rowCount: 0, durationMs: 0 })
        }
      }
      /** 记一条语句结果：既进最终结果，也立刻推给渲染端让「信息」表逐条长出来 */
      const pushBatch = (b: NonNullable<QueryResult['batches']>[number]) => {
        batches.push(b)
        sendStmt({ index: batches.length - 1, total: statements.length, batch: b })
      }
      /** 同一条语句的结果被就地改过（例如「停止」把 ok 改成 cancelled）后重推一次 */
      const resendBatch = (index: number) => {
        sendStmt({ index, total: statements.length, batch: batches[index] })
      }
      /** 汇总成一次执行结果：耗时/受影响行数按整段累计，不再被最后一个结果集覆盖 */
      const sumUp = (opts: { stopped?: boolean; error?: string; failed?: number }): QueryResult => {
        const base: QueryResult = last
          ? { ...last }
          : { columns: [], rows: [], rowCount: 0, affectedRows: 0, durationMs: 0, truncated: false }
        const done = batches.filter(b => b.status !== 'skipped').length
        const dur = Date.now() - started
        const skipped = opts.failed ?? batches.filter(b => b.status === 'skipped').length
        const info = opts.stopped
          ? bi(`已停止：已执行 ${done}/${statements.length} 条语句`, `Stopped: ${done}/${statements.length} statement(s) executed`)
          : skipped > 0
            ? bi(`已执行 ${done}/${statements.length} 条语句，跳过 ${skipped} 条`, `${done}/${statements.length} statement(s) executed, ${skipped} skipped`)
            : done < statements.length
              ? bi(`已执行 ${done}/${statements.length} 条语句`, `${done}/${statements.length} statement(s) executed`)
              : bi(`已执行 ${done} 条语句`, `${done} statement(s) executed`)
        return {
          ...base,
          affectedRows: affected,
          durationMs: dur,
          statements: statements.length,
          executed: done,
          batches,
          resultSets,
          info,
          ...(opts.stopped ? { stopped: true, partial: true } : {}),
          ...(opts.error ? { error: opts.error } : {})
        }
      }
      let stoppedAtTop = false
      for (let i = 0; i < statements.length; i++) {
        // 用户点了「停止」：当前语句已被 adapter 收尾，后面的不再发往服务器
        if (aborted()) { markSkipped(i); stoppedAtTop = true; break }
        const st = statements[i]
        const t0 = Date.now()
        // 先告诉渲染端「正在跑这一条」，界面上就能看到逐条推进，而不是一直空着
        sendStmt({ begin: true, index: i, total: statements.length, sql: st })
        try {
          // 只有第一条带上工具栏选中的库；之后沿用会话当前库，脚本里的 USE 才生效
          const r = await runOne(a, st, i === 0 ? database : undefined)
          executed++
          affected += r.affectedRows || 0
          // 每条产生结果集的语句单独留一份
          if (r.columns.length || r.rows.length) { last = r; resultSets.push({ sql: st, result: r }) }
          // affectedRows 与 rowCount 分开记：DML 只有受影响行数，SELECT 只有结果行数
          pushBatch({
            sql: st, ok: true, status: 'ok',
            rowCount: r.rowCount, affectedRows: r.affectedRows, durationMs: Date.now() - t0
          })
          // 这一条是被「停止」打断后返回的半截结果：标成已取消，后面的语句不再执行
          if (r.partial) {
            batches[batches.length - 1].status = 'cancelled'
            batches[batches.length - 1].ok = false
            resendBatch(batches.length - 1)
            markSkipped(i + 1)
            const partial = sumUp({ stopped: true })
            writeHistory(false, partial.rowCount, partial.durationMs, undefined, partial.affectedRows, outcomeOf(partial))
            return partial
          }
          if (aborted()) { markSkipped(i + 1); const stopped = sumUp({ stopped: true }); writeHistory(false, stopped.rowCount, stopped.durationMs, undefined, stopped.affectedRows, outcomeOf(stopped)); return stopped }
        } catch (err: any) {
          const msg = err?.message || String(err)
          // 停止导致连接断开（SQL Server / PG / Mongo 会直接断连）：这一条记「已取消」，
          // 不能当成 SQL 报错标红，剩下的语句也要补成「未执行」
          if (aborted() || /connection.*(closed|lost)|closed state|aborted|ER_QUERY_INTERRUPTED|Operation cancelled|已取消/i.test(msg)) {
            pushBatch({ sql: st, ok: false, status: 'cancelled', rowCount: 0, durationMs: Date.now() - t0 })
            markSkipped(i + 1)
            const stopped = sumUp({ stopped: true })
            writeHistory(false, stopped.rowCount, stopped.durationMs, undefined, stopped.affectedRows, outcomeOf(stopped))
            return stopped
          }
          pushBatch({ sql: st, ok: false, status: 'error', rowCount: 0, durationMs: Date.now() - t0, error: msg })
          // 「遇错继续」：记下这条失败，不中断循环，也不把后面的语句补成 skipped
          if (continueOnError) {
            failedCount++
            if (!firstFail) firstFail = { no: i + 1, msg }
            continue
          }
          // 默认遇错即停：前 N-1 条已经提交，保留「部分成功」并把错误随结果返回；
          // 剩下的语句补成「未执行」行，用户一眼能看出脚本停在第几条、后面还有几条没跑
          markSkipped(i + 1)
          const partial = sumUp({ error: bi(`第 ${i + 1} 条语句执行失败：${msg}`, `Statement #${i + 1} failed: ${msg}`) })
          writeHistory(false, partial.rowCount, partial.durationMs, partial.error, partial.affectedRows, outcomeOf(partial))
          return partial
        }
      }
      // 遇错继续模式：有失败就汇总成一条红条（信息表里仍有逐条错误），但结果/后续语句照常返回
      const result = sumUp(stoppedAtTop
        ? { stopped: true }
        : failedCount && firstFail
          ? {
              failed: failedCount,
              error: bi(
                `第 ${firstFail.no} 条语句执行失败：${firstFail.msg}；共 ${failedCount} 条失败已跳过`,
                `Statement #${firstFail.no} failed: ${firstFail.msg}; ${failedCount} statement(s) failed and skipped`
              )
            }
          : {})
      const finalOutcome = outcomeOf(result)
      writeHistory(finalOutcome.success, result.rowCount, result.durationMs, result.error, result.affectedRows, finalOutcome)
      return result
    } catch (err: any) {
      let msg = err?.message || String(err)
      // 停止导致连接断开（非流式适配器）：不是 SQL 错误，按「已停止」返回
      if (runId && cancelledRuns.has(runId)) {
        writeHistory(false, 0, Date.now() - started, undefined, 0, { success: false, status: 'cancelled' })
        return {
          columns: [], rows: [], rowCount: 0, affectedRows: 0, durationMs: Date.now() - started,
          truncated: false, stopped: true, partial: true,
          info: bi('已停止：已执行 0 条语句', 'Stopped: 0 statement(s) executed'),
          statements: 0, executed: 0, batches: [], resultSets: []
        } as QueryResult
      }
      // MySQL/MariaDB 的原始报错信息不够可操作，换成带指引的提示
      if (/no database selected/i.test(msg)) {
        msg = bi('未选择数据库：请在查询窗口左上角选择「连接」和「数据库」后再执行', 'No database selected: choose a Connection and Database at the top-left of the query window, then run again')
        writeHistory(false, 0, Date.now() - started, msg, 0)
        throw userError(msg)
      }
      // 带上错误码（MySQL 1064 / SQL Server 102 / PostgreSQL 42601…）
      const code = err?.errno ?? err?.number ?? (typeof err?.code === 'string' && /^\d{5}$|^[0-9A-Z]{5}$/.test(err.code) ? err.code : null)
      if (code != null && !msg.startsWith(String(code))) msg = `${code} - ${msg}`
      writeHistory(false, 0, Date.now() - started, msg, 0)
      // 用户级错误（SQL 语法错、对象不存在…）：界面和历史里都已经展示过，
      // 标记一下，让 IPC 包装器只记一行 WARN 而不是整段堆栈把日志刷满
      throw userError(msg)
    } finally {
      if (runId) { runOwners.delete(runId); cancelledRuns.delete(runId) }
      const left = (sessionInflight.get(scope) || 1) - 1
      if (left > 0) sessionInflight.set(scope, left)
      else sessionInflight.delete(scope)
    }
  }))
  // 只取消 runId 对应的那一次查询（同连接多标签不再互相打断）
  handle('query:cancel', async (e, id: string, runId?: string, tabId?: string) => {
    requireOwn(e)
    const owner = runId ? runOwners.get(runId) : null
    if (runId && owner && owner.connId !== id) return
    // 打上「已停止」标记：多语句循环下一步会看到它，不再把剩余语句发往服务器。
    // P3：只给在跑的 run 打标记——已结束/不存在的 runId 打了永远没人删（finally 已过），
    // 长期运行会小泄漏；再加 500 上限淘汰最旧兜底。
    if (runId && runOwners.has(runId)) {
      cancelledRuns.add(runId)
      while (cancelledRuns.size > 500) {
        const first = cancelledRuns.values().next()
        if (first.done) break
        cancelledRuns.delete(first.value)
      }
    }
    // 优先取消该标签的专属会话（无 runId 的强制停止也要命中标签会话）；
    // 老调用既没 runId 也没 tabId 时才回落到共享适配器
    const sid = tabId || owner?.tabId || ''
    const key = sid ? `${id}::${sid}` : ''
    const target = (key && sessionAdapters.get(key)) || getAdapter(id)
    await target?.cancel()
    // 该标签在途 COUNT 一并取消并递增生成号：停止后旧 COUNT 不串话、
    // 晚到结果被丢弃；其它标签的 COUNT 不受影响（P2-4）
    if (key) supersedeCount(key)
  })
  /**
   * 服务端离散分页取一页：offset=(page-1)*limit、limit=每页行数，
   * 返回行替换当前页。只接受单条语句且适配器判定可分页；多语句/锁读/
   * INTO 等直接报错，绝不重跑原语句冒充翻页。走标签专属会话，
   * USE/#temp/@变量上下文与首次一致。limit 不传回落配置 pageSize。
   */
  handle('query:page', packOut(async (e, id: string, sql: string, database?: string, offset?: number, tabId?: string, limit?: number) => {
    requireOwn(e)
    const cfg = store.listConnections().find(c => c.id === id)
    if (!cfg) throw userError(bi('连接不存在', 'Connection not found'))
    const off = Math.floor(Number(offset))
    if (!Number.isFinite(off) || off < 0 || off > 100000000) {
      throw userError(bi('分页偏移不合法', 'Invalid page offset'))
    }
    const lim = limit == null
      ? normalizeResultPageSize(store.settings().pageSize)
      : Math.floor(Number(limit))
    if (!(RESULT_PAGE_SIZES as readonly number[]).includes(lim)) {
      throw userError(bi('每页行数不合法（只支持 50/100/200/500/1000/5000）', 'Invalid page size (only 50/100/200/500/1000/5000)'))
    }
    const statements = splitStatements(String(sql || ''), cfg.type)
    if (statements.length !== 1) {
      throw userError(bi('该语句不支持分页取页（多语句/锁读/INTO 等只能单页取回）',
        'This statement does not support paged fetching (multi-statement/locking/INTO results are fetched as a single page)'))
    }
    const a = tabId ? await ensureSession(id, tabId) : await ensureConnected(id)
    try {
      return await a.queryPage(statements[0], database || undefined, off, lim, currentQueryTimeoutMs())
    } catch (err: any) {
      throw userError(err?.message || String(err))
    }
  }))
  /**
   * 真实总行数 COUNT（自动 COUNT / 末页先 COUNT 再跳 / 「计算总数」按钮）。
   * 爸爸决定 COUNT 不加开关、按现有规则自动数；普通 SELECT 走共享
   * 元数据池逐请求借连接与翻页并行（P2-4：多标签并行、库上下文随借
   * 随设不串库、取消只杀这一次），不占查询会话队列。依赖会话上下文
   * （未选库靠 USE 解析、@变量/#temp/临时表/会话变量、事务内未提交
   * 数据）回落标签会话串行。每标签生成号：新 COUNT/新执行/停止都会
   * 取代旧 COUNT，旧结果晚到也丢弃。失败返回 total=null + 原因明示。
   */
  handle('query:count', async (e, id: string, sql: string, database?: string, tabId?: string) => {
    requireOwn(e)
    const cfg = store.listConnections().find(c => c.id === id)
    if (!cfg) throw userError(bi('连接不存在', 'Connection not found'))
    const statements = splitStatements(String(sql || ''), cfg.type)
    if (statements.length !== 1) {
      return { total: null, error: bi('该语句不可安全计算总数（多语句），总页数未知', 'This statement cannot be counted safely (multi-statement); total pages unknown') }
    }
    const dialect = pagingDialectOf(cfg.type)
    const key = tabId ? `${id}::${tabId}` : ''
    const st = key ? sessionState.get(key) : undefined
    // SQLite 是本地文件，COUNT 必须同会话（共享实例语义不变）
    const needsSession = !dialect || dialect === 'sqlite' || !tabId || !!st?.inTx || !!st?.sessionBound
      || countNeedsSession(statements[0], dialect, !!database)
    // 取代该标签上一次 COUNT：递增生成号 + 只取消那一次
    const gen = key ? supersedeCount(key) : 0
    const stale = (): boolean => !!key && countGen.get(key) !== gen
    const cancelledResult = { total: null, error: bi('计算总数已取消', 'Row count cancelled') }
    // abort 竞速：停止/新执行/新 COUNT 取代时 handler 立即返回已取消，
    // 底层请求由驱动单请求取消收尾，晚到结果按生成号丢弃
    let abort!: () => void
    const aborted = new Promise<typeof cancelledResult>(resolve => { abort = () => resolve(cancelledResult) })
    const inflight: CountInflight = { gen, cancel: null, abort }
    if (key) countInflight.set(key, inflight)
    try {
      const work = (async () => {
        if (needsSession) {
          const a = tabId ? await ensureSession(id, tabId) : await ensureConnected(id)
          if (stale()) return cancelledResult
          return a.countQueryRowsDetailed(statements[0], database || undefined, currentQueryTimeoutMs(), { lane: 'session' })
        }
        const a = await ensureConnected(id)
        if (stale()) return cancelledResult
        return a.countQueryRowsDetailed(statements[0], database || undefined, currentQueryTimeoutMs(), {
          lane: 'meta',
          registerCancel: cancel => { inflight.cancel = cancel }
        })
      })()
      work.catch(() => { /* abort 后底层晚到错误已无接收方，生成号丢弃 */ })
      const r = await Promise.race([work, aborted])
      return stale() ? cancelledResult : r
    } finally {
      if (key && countInflight.get(key) === inflight) countInflight.delete(key)
    }
  })
  // 标签关闭时释放它的专属会话（W10-4）
  handle('query:closeSession', (e, id: string, tabId: string) => {
    requireOwn(e)
    closeSession(id, tabId)
  })
  /**
   * 预热标签会话：标签拿到连接后先建好物理连接，
   * 首次执行少了 ~1.5s 建连等待。连不上就静默失败，让用户点「执行」时看到真正的报错。
   */
  handle('query:warmSession', async (e, id: string, tabId: string) => {
    requireOwn(e)
    if (!id || !tabId) return false
    try { await ensureSession(id, tabId); return true } catch { return false }
  })
  handle('query:history', (e, limit?: number) => { requireOwn(e); return store.history(limit ?? 300) })
  handle('query:clearHistory', e => { requireOwn(e); store.clearHistory() })

  // ---------- 已保存的查询 ----------
  handle('queries:list', (e, id: string, db: string) => { requireOwn(e); return store.queries(id, db) })
  handle('queries:get', (e, id: string) => { requireOwn(e); return store.getQuery(id) })
  handle('queries:save', (e, input: Parameters<typeof store.saveQuery>[0]) => { requireOwn(e); return store.saveQuery(input) })
  handle('queries:rename', (e, id: string, name: string) => { requireOwn(e); return store.renameQuery(id, name) })
  handle('queries:duplicate', (e, id: string) => { requireOwn(e); return store.duplicateQuery(id) })
  handle('queries:remove', (e, id: string) => { requireOwn(e); store.removeQuery(id) })
  handle('queries:groups', (e, id: string, db: string) => { requireOwn(e); return store.queryGroups(id, db) })
  handle('queries:newGroup', (e, id: string, db: string, name?: string) => { requireOwn(e); return store.newQueryGroup(id, db, name) })
  handle('queries:renameGroup', (e, id: string, db: string, from: string, name: string) => {
    requireOwn(e); return store.renameQueryGroup(id, db, from, name)
  })
  handle('queries:removeGroup', (e, id: string, db: string, name: string, withQueries?: boolean) => {
    requireOwn(e); return store.removeQueryGroup(id, db, name, !!withQueries)
  })
  handle('queries:moveToGroup', (e, id: string, group?: string) => { requireOwn(e); return store.moveQueryToGroup(id, group) })
  // 查询就是一个 .sql 文件：右键「打开所在的文件夹」直接在资源管理器里选中它
  handle('queries:reveal', (e, id: string) => { requireOwn(e); return store.revealQuery(id) })
  handle('queries:openFolder', (e, id: string, db: string) => { requireOwn(e); return store.openQueryFolder(id, db) })

  // ---------- 数据编辑 ----------
  handle('data:page', async (e, id: string, opts: DataQueryOptions) => {
    requireOwn(e)
    let clean: DataQueryOptions
    try { clean = validateDataPageOptions(opts) } catch (err: any) { throw userError(err?.message || String(err)) }
    const r = await (await ensureConnected(id)).page(clean)
    // D-07：请求页 > 1 却一行都没取到 = 空页（估算总数偏大或页号越界）。
    // 后端显式打标，API 语义自洽；渲染层据此退回上一页并记住空页边界（不再依赖启发式）
    if (r.rows.length === 0 && (clean.page || 1) > 1) r.empty = true
    return packResult(r)
  })
  handle('data:insert', async (_e, id: string, db: string, table: string, row: any) => (await ensureConnected(id)).insert(db, table, row))
  handle('data:update', async (_e, id: string, db: string, table: string, key: any, row: any) => (await ensureConnected(id)).update(db, table, key, row))
  handle('data:remove', async (_e, id: string, db: string, table: string, key: any) => (await ensureConnected(id)).remove(db, table, key))
  // 筛选面板「建议值」：某列的去重值（点值框弹出的候选列表）
  handle('data:distinct', async (_e, id: string, db: string, table: string, column: string) => (await ensureConnected(id)).distinctValues(db, table, column))
  // ---------- 作业 ----------
  handle('job:preflight', async (_e, cfg: JobConfig) => jobs.preflight(guardJobPath(cfg), getAdapter))
  handle('job:start', (_e, cfg: JobConfig) => jobs.start(guardJobPath(cfg), getAdapter))
  handle('job:progress', (_e, id: string) => jobs.progress(id))
  handle('job:cancel', (_e, id: string) => jobs.cancel(id))
  handle('job:list', () => jobHistory)
  handle('job:structureResult', () => jobs.lastStructureResult)

  // ---------- 导入字段映射 ----------
  handle('mapping:inspect', async (e, filePath: string) => {
    requireOwn(e)
    // P2-2：流式/worker 异步预检，大文件不冻结、不攒全表
    const info = await inspectTableFileAsync(safePath(filePath))
    return {
      columns: info.columns,
      rows: info.rows,
      format: info.format,
      samples: info.samples.map((r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? null : (typeof v === 'object' ? JSON.stringify(v) : String(v).slice(0, 40))])))
    }
  })

  // ---------- 导入导出配置 / 表视图偏好 ----------
  handle('transfer:profiles', () => store.transferProfiles())
  handle('transfer:saveProfile', (_e, p: TransferProfile) => { store.saveTransferProfile(p); return p })
  handle('transfer:deleteProfile', (_e, id: string) => { store.removeTransferProfile(id) })
  handle('prefs:get', (_e, key: string) => store.tablePref(key))
  handle('prefs:set', (_e, key: string, p: TablePref) => { store.setTablePref(key, p) })
  handle('file:writeText', async (e, filePath: string, content: string) => {
    requireOwn(e)
    try {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(safePath(filePath), content, 'utf8')
      return { ok: true, message: bi(`已写入 ${filePath}`, `Written to ${filePath}`) }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })

  // ---------- 备份还原 ----------
  handle('restore:inspect', async (e, filePath: string) => {
    requireOwn(e)
    try { return inspectBackup(safePath(filePath)) }
    catch (err: any) {
      if (String(err?.message) === 'FILE_NOT_FOUND') throw new Error(bi('文件不存在', 'File not found'))
      throw new Error(bi(`无法读取备份文件：${err?.message || err}`, `Cannot read backup file: ${err?.message || err}`))
    }
  })

  handle('restore:start', async (e, opts: RestoreStartOptions) => {
    requireOwn(e)
    if (!getAdapter(opts.connId)) throw new Error(bi('连接未建立，请先连接', 'Not connected; please connect first'))
    const checked = safePath(opts.filePath)
    const jobId = jobs.start({
      kind: 'restore',
      name: `${opts.db} · ${checked.split(/[\\/]/).pop()}`,
      sourceConnId: opts.connId,
      sourceDatabase: opts.db,
      filePath: checked,
      options: opts.options
    }, getAdapter)
    return { jobId, name: opts.filePath.split(/[\\/]/).pop() || '' }
  })
  handle('restore:pause', (_e, jobId: string) => jobs.pause(jobId))
  handle('restore:resume', (_e, jobId: string) => jobs.resume(jobId))
  handle('restore:cancel', (_e, jobId: string) => { jobs.cancel(jobId); return true })

  // ---------- 备份库 ----------
  /** 把向导里的选择原样带进作业配置（对象类型 / 自定义对象名 / 高级选项） */
  const backupJobConfig = (opts: BackupOptions, filePath: string): JobConfig => ({
    kind: 'backup',
    name: `${opts.db} · ${filePath.split(/[\\/]/).pop()}`,
    sourceConnId: opts.connId,
    sourceDatabase: opts.db,
    sourceTable: opts.table,
    filePath,
    options: {
      comment: opts.comment || '',
      objects: opts.objects || ['table', 'view', 'function', 'event'],
      types: opts.types || { table: true, view: true, function: true, event: true },
      tables: opts.tables,
      views: opts.views,
      functions: opts.functions,
      events: opts.events,
      lockAllTables: !!opts.lockAllTables,
      singleTransaction: !!opts.singleTransaction,
      structureOnly: !!opts.structureOnly,
      dataOnly: !!opts.dataOnly
    }
  })

  handle('backup:list', (_e, connId: string, db: string) => listBackups(connId, db))

  handle('backup:tools', () => detectTools())
  handle('backup:physical', async (e, opts: { connId: string; db: string; filePath?: string; serverPath?: string }) => {
    requireOwn(e)
    const conn = store.listConnections().find(c => c.id === opts.connId)
    if (!conn) return { ok: false, message: bi('连接不存在', 'Connection not found') }
    const ext = conn.type === 'mongodb' ? 'archive' : conn.type === 'mssql' ? 'bak' : conn.type === 'postgres' ? 'dump' : 'sql'
    // 只允许备份目录（应用数据目录内）或用户显式选择过的路径
    const file = opts.filePath?.trim() ? safePath(opts.filePath) : backupPath(opts.connId, opts.db, dedupeBackupName(opts.connId, opts.db, nextBackupName(ext)))
    return physicalBackup(conn, opts.db, file, opts.serverPath)
  })

  handle('backup:create', async (_e, opts: BackupOptions) => {
    const conn = store.listConnections().find(c => c.id === opts.connId)
    if (!conn) throw new Error(bi('连接不存在', 'Connection not found'))
    // 「转储 SQL 文件」由用户显式选了落盘路径：写到那里（.sql 为纯文本脚本，.nb3 为容器）
    if (opts.filePath?.trim()) {
      const picked = safePath(opts.filePath)
      const result = await jobs.runAndWait(guardJobPath(backupJobConfig(opts, picked)), getAdapter)
      return { ...result, name: picked.split(/[\\/]/).pop(), filePath: picked }
    }
    // 备份产物是单个 .nb3 文件（容器内含结构/数据/注释），这里保持一致
    const stamp = nextBackupName('nb3')
    let name = opts.fileName?.trim() || (opts.table ? `${opts.table}_${stamp.split('.')[0]}.nb3` : stamp)
    if (!/\.[a-z0-9]+$/i.test(name)) name = `${name}.nb3`
    name = dedupeBackupName(opts.connId, opts.db, name) // L8：重名避让，不静默覆盖已有备份
    const filePath = backupPath(opts.connId, opts.db, name)
    const result = await jobs.runAndWait(backupJobConfig(opts, filePath), getAdapter)
    return { ...result, name, filePath }
  })

  /** 向导：立即返回 jobId，进度与 [BAK] 日志通过 job:progress 推送 */
  handle('backup:start', async (_e, opts: BackupOptions) => {
    const conn = store.listConnections().find(c => c.id === opts.connId)
    if (!conn) throw new Error(bi('连接不存在', 'Connection not found'))
    if (!getAdapter(opts.connId)) throw new Error(bi('连接未建立，请先连接', 'Not connected; please connect first'))
    // 转储 SQL 文件走这里拿 jobId（UX-19）：用户选定的落盘路径原样使用，停止按钮才能真正取消
    if (opts.filePath?.trim()) {
      const picked = safePath(opts.filePath)
      const jobId = jobs.start(guardJobPath(backupJobConfig(opts, picked)), getAdapter)
      return { jobId, name: picked.split(/[\\/]/).pop() || '', filePath: picked }
    }
    const stamp = nextBackupName('nb3')
    let name = opts.fileName?.trim() || (opts.table ? `${opts.table}_${stamp.split('.')[0]}.nb3` : stamp)
    if (!/\.[a-z0-9]+$/i.test(name)) name = `${name}.nb3`
    name = dedupeBackupName(opts.connId, opts.db, name) // L8：重名避让，不静默覆盖已有备份
    const filePath = backupPath(opts.connId, opts.db, name)
    const jobId = jobs.start(backupJobConfig(opts, filePath), getAdapter)
    return { jobId, name, filePath }
  })

  handle('backup:pause', (_e, jobId: string) => jobs.pause(jobId))
  handle('backup:resume', (_e, jobId: string) => jobs.resume(jobId))
  handle('backup:cancel', (_e, jobId: string) => { jobs.cancel(jobId); return true })

  handle('backup:read', (_e, connId: string, db: string, name: string) => readBackup(connId, db, name))
  handle('backup:delete', (_e, connId: string, db: string, name: string) => { deleteBackup(connId, db, name); return true })
  handle('backup:rename', (_e, connId: string, db: string, name: string, newName: string) => renameBackup(connId, db, name, newName))
  handle('backup:duplicate', (_e, connId: string, db: string, name: string) => duplicateBackup(connId, db, name))
  // 备份窗口的「复制 → 粘贴」：把备份文件复制到另一个数据库（可跨连接）
  handle('backup:paste', (_e, srcConnId: string, srcDb: string, name: string, dstConnId: string, dstDb: string) =>
    copyBackupTo(srcConnId, srcDb, name, dstConnId, dstDb))
  // 从备份文件提取 SQL…」：选一个备份文件，导成 .sql（不要求在备份目录内）
  handle('backup:extractAny', async () => {
    const picked = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow()!, {
      title: bi('选择备份文件', 'Select Backup File'),
      properties: ['openFile'],
      filters: [
        { name: bi('备份文件', 'Backup Files'), extensions: ['nb3', 'sql', 'json'] },
        { name: bi('所有文件', 'All Files'), extensions: ['*'] }
      ]
    })
    if (picked.canceled || !picked.filePaths.length) return { ok: false, cancelled: true }
    const src = picked.filePaths[0]
    const isJson = /\.(json|jsonl)$/i.test(src)
    const base = src.replace(/^.*[\\/]/, '').replace(/\.(nb3|sql|json|jsonl)$/i, '')
    const out = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow()!, {
      title: bi('提取 SQL 文件', 'Extract SQL File'),
      defaultPath: join(sqlDir(), isJson ? `${base}.json` : `${base}.sql`),
      filters: isJson
        ? [{ name: 'JSON Lines', extensions: ['json', 'jsonl'] }]
        : [{ name: 'SQL', extensions: ['sql'] }]
    })
    if (out.canceled || !out.filePath) return { ok: false, cancelled: true }
    const { writeFileSync } = await import('node:fs')
    writeFileSync(out.filePath, readBackupBody(src), 'utf8')
    return { ok: true, path: out.filePath }
  })
  // 「打开所在的文件夹...」：带文件名时在资源管理器里选中该备份，否则只打开目录
  handle('backup:reveal', (_e, connId: string, db: string, name?: string) => {
    const dir = revealBackupDir(connId, db)
    if (name) {
      const p = backupPath(connId, db, name)
      if (existsSync(p)) { shell.showItemInFolder(p); return dir }
    }
    void shell.openPath(dir)
    return dir
  })
  handle('backup:saveExtracted', async (_e, connId: string, db: string, name: string, format?: 'sql' | 'json') => {
    const content = readBackup(connId, db, name)
    const isJson = format ? format === 'json' : /\.json$/i.test(name)
    const base = name.replace(/\.(nb3|sql|json)$/i, '')
    const r = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow()!, {
      title: bi('提取 SQL 文件', 'Extract SQL File'),
      defaultPath: join(sqlDir(), isJson ? `${base}.json` : `${base}.sql`),
      filters: isJson
        ? [{ name: 'JSON Lines', extensions: ['json', 'jsonl'] }, { name: bi('所有文件', 'All Files'), extensions: ['*'] }]
        : [{ name: 'SQL', extensions: ['sql'] }, { name: bi('所有文件', 'All Files'), extensions: ['*'] }]
    })
    if (r.canceled || !r.filePath) return { ok: false }
    const { writeFileSync } = await import('node:fs')
    writeFileSync(r.filePath, content, 'utf8')
    return { ok: true, path: r.filePath }
  })

  // ---------- 服务器信息 / 索引外键 / 执行计划 ----------
  handle('object:createIndex', async (_e, id: string, db: string, table: string, index: IndexMeta) => {
    try { const sql = await (await ensureConnected(id)).createIndex(db, table, index); return { ok: true, message: bi('索引已创建', 'Index created'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:dropIndex', async (_e, id: string, db: string, table: string, name: string) => {
    try { const sql = await (await ensureConnected(id)).dropIndex(db, table, name); return { ok: true, message: bi('索引已删除', 'Index dropped'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:addForeignKey', async (_e, id: string, db: string, table: string, fk: ForeignKeyMeta) => {
    try { const sql = await (await ensureConnected(id)).addForeignKey(db, table, fk); return { ok: true, message: bi('外键已创建', 'Foreign key created'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:dropForeignKey', async (_e, id: string, db: string, table: string, name: string) => {
    try { const sql = await (await ensureConnected(id)).dropForeignKey(db, table, name); return { ok: true, message: bi('外键已删除', 'Foreign key dropped'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  // ---------- 检查约束 / 分区 ----------
  handle('object:checks', async (_e, id: string, db: string, table: string) => {
    try { return { ok: true, list: await (await ensureConnected(id)).listChecks(db, table) } }
    catch (err: any) { return { ok: false, message: err?.message || String(err), list: [] } }
  })
  handle('object:addCheck', async (_e, id: string, db: string, table: string, name: string, expr: string) => {
    try { const sql = await (await ensureConnected(id)).addCheck(db, table, name, expr); return { ok: true, message: bi('检查约束已创建', 'Check constraint created'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:dropCheck', async (_e, id: string, db: string, table: string, name: string) => {
    try { const sql = await (await ensureConnected(id)).dropCheck(db, table, name); return { ok: true, message: bi('检查约束已删除', 'Check constraint dropped'), sql } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  handle('object:partitions', async (_e, id: string, db: string, table: string) => {
    try { return { ok: true, list: await (await ensureConnected(id)).listPartitions(db, table) } }
    catch (err: any) { return { ok: false, message: err?.message || String(err), list: [] } }
  })
  handle('object:setPartition', async (_e, id: string, db: string, table: string, sql: string) => {
    try { const out = await (await ensureConnected(id)).setPartition(db, table, sql); return { ok: true, message: bi('分区已更新', 'Partition updated'), sql: out } }
    catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })

  handle('object:dependencies', async (_e, id: string, db: string, table: string) => {
    try { return { ok: true, deps: await (await ensureConnected(id)).dependencies(db, table) } }
    catch (err: any) { return { ok: false, message: err?.message || String(err), deps: { referrers: [], references: [] } } }
  })

  // 复制表（右键「复制表」/ 树里 Ctrl+C + Ctrl+V）：结构 + 数据，可跨库（同一连接内）
  handle('object:copyTable', async (_e, id: string, db: string, table: string, newName: string, withData: boolean, targetDb?: string) => {
    try {
      const sql = await (await ensureConnected(id)).copyTable(db, table, newName, withData, targetDb)
      const where = targetDb && targetDb !== db ? `${targetDb}.` : ''
      return { ok: true, message: bi(`表已复制为 ${where}${newName}`, `Table copied to ${where}${newName}`), sql }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })
  // 表右键「维护」：检查/优化/分析/修复
  handle('object:maintainTable', async (_e, id: string, db: string, table: string, op: string) => {
    try {
      const r = await (await ensureConnected(id)).maintainTable(db, table, op)
      const label = { check: '检查', optimize: '优化', analyze: '分析', repair: '修复' }[op] || '维护'
      return { ok: true, message: bi(`表${label}完成`, `Table ${op} completed`), sql: r.sql, lines: r.lines }
    } catch (err: any) { return { ok: false, message: err?.message || String(err), lines: [] } }
  })
  // M7：失败抛错由界面明示，不再回 [] 假装「没有用户/无状态」
  handle('server:users', async (_e, id: string) => (await ensureConnected(id)).users())
  handle('server:status', async (_e, id: string) => (await ensureConnected(id)).serverStatus())
  handle('query:explain', async (_e, id: string, sqlText: string, database?: string, tabId?: string) => {
    const a = tabId ? await ensureSession(id, tabId) : await ensureConnected(id)
    return packResult(await a.explain(sqlText, database, currentQueryTimeoutMs()))
  })

  // ---------- 数据生成配置 / 同步预览 ----------
  handle('generator:profiles', () => store.generatorProfiles())
  handle('generator:saveProfile', (_e, p: GeneratorProfile) => { store.saveGeneratorProfile(p); return p })
  handle('generator:deleteProfile', (_e, id: string) => { store.removeGeneratorProfile(id) })
  handle('sync:preview', async (_e, payload: {
    sourceConnId: string; sourceDatabase: string; sourceTable: string
    targetConnId: string; targetDatabase: string; targetTable?: string; options?: SyncOptions
  }) => {
    const src = await ensureConnected(payload.sourceConnId)
    const dst = await ensureConnected(payload.targetConnId)
    return previewSync(src, dst, payload)
  })

  // ---------- 文件 ----------
  handle('file:readText', async (e, filePath: string) => {
    requireOwn(e)
    try {
      const { readFileSync } = await import('node:fs')
      const buf = readFileSync(safePath(filePath))
      // 导出的 .ncx 可能是 UTF-16 LE，按 BOM 判断编码
      if (buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le')
      if (buf[0] === 0xfe && buf[1] === 0xff) {
        const swapped = Buffer.from(buf.slice(2))
        swapped.swap16()
        return swapped.toString('utf16le')
      }
      return buf.toString('utf8').replace(/^\uFEFF/, '')
    } catch (err: any) {
      // 路径未授权 / 文件不存在都明确报错，避免静默失败
      const msg = err?.message || String(err)
      if (msg.includes('禁止访问')) throw err
      return null
    }
  })
  handle('file:savePath', async (e, defaultName: string, filters?: any[]) => {
    requireOwn(e)
    const r = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow()!, {
      // 默认落到 <数据根目录>/sql，用户仍可改到任意位置
      title: bi('选择保存位置', 'Choose save location'), defaultPath: isAbsolute(defaultName) ? defaultName : join(sqlDir(), defaultName),
      filters: filters?.length ? filters : [{ name: bi('所有文件', 'All Files'), extensions: ['*'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    })
    return r.canceled || !r.filePath ? null : grantPath(r.filePath)
  })
  handle('file:openPath', async (e, filters?: any[]) => {
    requireOwn(e)
    const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow()!, {
      title: bi('选择文件', 'Choose file'),
      filters: filters?.length ? filters : [{ name: bi('所有文件', 'All Files'), extensions: ['*'] }],
      properties: ['openFile']
    })
    return r.canceled || !r.filePaths.length ? null : grantPath(r.filePaths[0])
  })
  handle('file:writeData', async (e, filePath: string, rows: any[], format: ExportFormat, tableName?: string, dialect?: string, columnTypes?: Record<string, string>) => {
    requireOwn(e)
    try {
      await writeRowsToFileAsync(safePath(filePath), rows || [], format, tableName || 'result', dialect, columnTypes)
      return { ok: true, message: bi(`已写入 ${(rows || []).length} 行到 ${filePath}`, `${(rows || []).length} row(s) written to ${filePath}`) }
    } catch (err: any) { return { ok: false, message: err?.message || String(err) } }
  })

  // ---------- 应用 ----------
  handle('app:settings', () => store.settings())
  handle('app:storeNotice', () => takeStoreNotices())
  handle('app:saveSettings', (e, s: AppSettings) => {
    requireOwn(e)
    // 白名单校验并 clamp 数值，避免篡改设置导致 OOM / 配置污染
    const clean: AppSettings = { ...s }
    // 0 = 不限制（设置里「不限制（谨慎）」），上限与选项面板的 500,000 对齐；
    // 之前用 `Number(n) || 5000` 会把 0 当成非法值悄悄改回 5000，选「不限制」实际不生效
    if (clean.maxRows != null) {
      clean.maxRows = clampMaxRowsSetting(clean.maxRows)
      // 保存即确认当前值：手动改回 1000 后 rev=2，启动迁移不再把它改回 100000
      clean.maxRowsRev = MAX_ROWS_REV
    }
    if (clean.pageSize != null) clean.pageSize = Math.min(10000, Math.max(1, Math.floor(Number(clean.pageSize) || 100)))
    if (clean.queryTimeoutSec != null) clean.queryTimeoutSec = normalizeQueryTimeoutSec(clean.queryTimeoutSec)
    store.saveSettings(clean)
    applySettingsToAdapters(store.settings())
  })
  handle('app:version', () => app.getVersion())
  /** 检查更新：请求内置更新清单（地址写死在 services/updater.ts），比对版本 */
  handle('app:checkUpdate', async () => {
    const s = store.settings()
    const r = await checkUpdate(app.getVersion(), s.ignoredUpdateVersion)
    // 静默检查失败不会弹界面，日志是唯一能查清「为什么没提示」的线索；source 用来确认走的哪个源
    log.info('update:check', `current=${r.current} latest=${r.latest || '-'} available=${r.available}${r.source ? ` source=${r.source}` : ''}${r.error ? ` error=${r.error}` : ''}`)
    return r
  })
  /** 后台下载更新包：进度经 update:download-progress 广播，关掉弹窗也继续；完成返回本地路径 */
  handle('update:download', async (_e, url: string, version: string, fileName?: string, altUrl?: string) => {
    const p = await startUpdateDownload(url, version, fileName, typeof altUrl === 'string' ? altUrl : undefined)
    log.info('update:download', `done path=${p}`)
    return p
  })
  handle('update:cancelDownload', () => { cancelUpdateDownload() })
  handle('update:downloadState', () => downloadState())
  /** 用户点击「重启并更新」后安装：校验路径来自下载服务，随后应用退出、助手替换并重启 */
  handle('update:install', async (_e, p: string, version?: string) => {
    if (!isDownloadedFile(p)) throw new Error('无效的安装包路径')
    await installUpdate(p, typeof version === 'string' ? version : undefined)
  })
  /** 关于我们：版本 + 运行环境信息 */
  handle('app:systemInfo', () => ({
    version: app.getVersion(),
    electron: process.versions.electron || '',
    node: process.versions.node || '',
    chrome: process.versions.chrome || '',
    platform: process.platform,
    arch: process.arch,
    os: `${os.type()} ${os.release()}`,
    dataDir: dataDir()
  }))
  // 只放行 http/https，防止 file:// / cmd: 等协议拉起本地程序
  handle('app:openExternal', async (e, url: string) => {
    requireOwn(e)
    let u: URL
    try { u = new URL(url) } catch (e) { log.warn('index', e); throw new Error('无效的链接') }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅允许打开 http/https 链接')
    if (u.username || u.password) throw new Error('链接不应包含用户名或密码')
    await shell.openExternal(u.href)
  })
  handle('app:dataDir', () => dataDir())
  // 网格粘贴读系统剪贴板：走 Electron clipboard 同步读，绕开 navigator.clipboard
  // 需要页面聚焦/权限限制导致粘贴静默失效的问题
  handle('clipboard:readText', () => clipboard.readText())
  // 复制到系统剪贴板：同样走主进程 Electron clipboard，避免页面未聚焦时 writeText reject
  handle('clipboard:writeText', (_e, text: string) => { clipboard.writeText(typeof text === 'string' ? text : '') })
  // 打开日志目录 / 直接看 app.log（设置页「查看运行日志」）
  handle('app:openLogDir', () => {
    void shell.openPath(logsDir())
    return logFile()
  })
  /* —— 存储位置（日志 / 备份 / 导出 SQL / 配置统一放一个可指定根目录） —— */
  handle('app:storage', () => {
    const p = storagePaths()
    const sizeOf = (d: string) => { try { return dirSize(d) } catch { return 0 } }
    return {
      ...p,
      logFile: logFile(),
      sizes: {
        config: sizeOf(p.config),
        queries: sizeOf(p.queries),
        logs: sizeOf(p.logs),
        backups: sizeOf(p.backups),
        sql: sizeOf(p.sql),
        temp: sizeOf(p.temp)
      }
    }
  })
  handle('app:chooseDataRoot', async () => {
    const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow()!, {
      title: bi('选择数据目录', 'Choose Data Folder'),
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled ? null : (r.filePaths[0] || null)
  })
  /**
   * 应用新的根目录：校验 → 可选把现有数据复制过去 → 写指针。
   * 真正生效要重启（配置、密钥、备份索引都在启动时按根目录解析）。
   */
  handle('app:applyDataRoot', (_e, dir: string | null, copy: boolean) => {
    if (dir) {
      const chk = checkDir(dir)
      if (!chk.ok) return { ok: false, message: chk.message, copied: 0, failed: 0 }
    }
    let copied = 0, failed = 0
    if (dir && copy) {
      const r = copyDataTo(dir)
      copied = r.copied; failed = r.failed
    }
    const res = setDataRoot(dir)
    if (!res.ok) return { ok: false, message: res.message, copied, failed }
    ensureStorage()
    log.info('storage', `数据目录改为 ${dir || '(默认)'}，复制 ${copied} 个条目，失败 ${failed}`)
    return { ok: true, message: '', copied, failed }
  })
  handle('app:openStorageDir', (_e, kind: 'root' | 'config' | 'queries' | 'logs' | 'backups' | 'sql' | 'temp') => {
    const p = storagePaths()
    const map = { root: p.root, config: p.config, queries: p.queries, logs: p.logs, backups: p.backups, sql: p.sql, temp: p.temp }
    const dir = map[kind] || p.root
    void shell.openPath(dir)
    return dir
  })
  /** 有些改动（数据目录）必须重启进程才算数：用它做「应用并重启」。
   *
   *  不用 app.relaunch()：实测在 `electron .` 这种启动方式下它压根不 spawn 新进程
   *  （新实例的 "DevTools listening" 都没出现，日志里只有旧进程），用户点完看到的是
   *  「应用直接消失」。这里自己 spawn：带上 --relaunch 让新实例跳过单实例锁（此刻锁还
   *  握在旧进程手里，正常启动会被 `if (!singleLock) app.quit()` 静默吞掉），
   *  等它起来之后再 exit，避免两个窗口同时抢锁。
   *  重启走 exit 而不过 before-quit，所以未保存内容由渲染层在调用前确认。 */
  handle('app:relaunch', () => {
    log.info('storage', '重启应用（数据目录变更）')
    try {
      const env = { ...process.env }
      // ELECTRON_RUN_AS_NODE 存在（哪怕为空串）会让新进程以纯 Node 模式跑，起不来窗口
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(process.execPath, [...process.argv.slice(1), '--relaunch'], {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
        env
      })
      child.unref()
    } catch (e: any) {
      log.error('relaunch', e)
      return { ok: false, message: e?.message || String(e) }
    }
    setTimeout(() => { isQuitting = true; app.exit(0) }, 900)
    return { ok: true }
  })
  // app:find/endFind 已删除：查找由渲染层自绘高亮承担，Chromium 整页查找会误涂侧栏/状态栏
  handle('app:quit', () => app.quit())
  /** 渲染层处理完未保存查询、确认可以退出 → 放行 before-quit 并真正退出 */
  handle('app:quitNow', () => {
    quitConfirmed = true
    isQuitting = true
    app.quit()
  })
  /** 渲染层在某个询问里点了「取消」→ 复位标记，应用继续运行 */
  handle('app:cancelQuit', () => { quitAsked = false })
  handle('app:reload', () => BrowserWindow.getFocusedWindow()?.webContents.reload())
  /** 读取窗口真实置顶状态（渲染层启动时同步 UI，避免与系统不一致）。
   *  窗口按 **IPC 来源** 取：用「焦点窗口」在窗口失焦时（菜单项、快捷键、非激活状态下的调用）
   *  会回落到 `getAllWindows()[0]`，多窗口时可能读写的不是发起方那个窗口。 */
  handle('app:isAlwaysOnTop', e => {
    const win = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    return win?.isAlwaysOnTop() ?? false
  })
  /** 设置置顶并回传系统实际状态：渲染层据此点亮/熄灭按钮，不做「乐观假设」 */
  handle('app:setAlwaysOnTop', (e, flag: boolean) => {
    const win = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    if (!win) return false
    win.setAlwaysOnTop(!!flag)
    return win.isAlwaysOnTop()
  })
  // 自绘标题栏的窗口控制（frame:false 后由渲染层提供按钮）
  handle('win:minimize', () => BrowserWindow.getFocusedWindow()?.minimize())
  handle('win:toggleMaximize', () => {
    const w = BrowserWindow.getFocusedWindow()
    if (!w) return false
    if (w.isMaximized()) w.unmaximize(); else w.maximize()
    return w.isMaximized()
  })
  handle('win:isMaximized', () => BrowserWindow.getFocusedWindow()?.isMaximized() ?? false)
  handle('win:close', () => BrowserWindow.getFocusedWindow()?.close())
}

/**
 * 渲染层静态资源协议：把 `gewudb://app/<路径>` 映射到 out/renderer 下的文件。
 * 与原先的回环 HTTP 服务器等价（同样只服务打包产物、同样防目录穿越），
 * 唯一区别是 origin 固定，localStorage 能跨启动保留。
 */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf'
}

function registerRendererProtocol(rootDir: string): void {
  protocol.handle(RENDERER_SCHEME, async req => {
    try {
      const pathname = decodeURIComponent(new URL(req.url).pathname)
      const rel = pathname.replace(/^\/+/, '') || 'index.html'
      // 防目录穿越：用相对路径判断，避免 root-evil 前缀绕过
      const full = join(rootDir, rel)
      if (!insideDir(full, rootDir)) {
        return new Response('Forbidden', { status: 403 })
      }
      const buf = await readFile(full)
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': MIME[extname(full).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          // H1 CSP：脚本只许自身；内联样式为 React 现有用法；图片/iframe 保留单元格预览的 http(s) 能力
          'Content-Security-Policy': [
            "default-src 'self' gewudb:",
            "script-src 'self' gewudb:",
            "style-src 'self' gewudb: 'unsafe-inline'",
            "img-src 'self' gewudb: data: blob: http: https:",
            "font-src 'self' gewudb: data:",
            "connect-src 'self' gewudb:",
            "frame-src http: https:",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'"
          ].join('; ')
        }
      })
    } catch (e) {
      log.warn('index', e)
      return new Response('Not Found', { status: 404 })
    }
  })
}

function createWindow(): void {
  const iconPath = join(__dirname, '../../build/icon.ico')
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    frame: false,
    title: 'GewuDB',
    icon: existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false
    },
    // 直接显示：隐藏窗口等 ready-to-show 时，Windows 下常被当成后台窗口降频，
    // 实测首屏文字要 6s 才出来（用户看到的就是「点了图标半天没反应」）。
    // 底色用深灰，先出窗口再出内容也不会闪白。
    show: true,
    backgroundColor: '#131416'
  })
  // H1 导航拦截：主窗口只能停留在渲染层 origin；外链走系统浏览器（http/https 白名单）
  const devOrigin = process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL).origin : ''
  const allowedNav = (url: string): boolean =>
    url.startsWith(`${RENDERER_ORIGIN}/`) || url === RENDERER_ORIGIN || (!!devOrigin && (url === devOrigin || url.startsWith(`${devOrigin}/`)))
  const openExternalSafe = (url: string): void => {
    try {
      const u = new URL(url)
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) void shell.openExternal(u.href)
    } catch { /* 非法链接直接丢弃 */ }
  }
  win.webContents.on('will-navigate', (e, url) => {
    if (!allowedNav(url)) { e.preventDefault(); openExternalSafe(url) }
  })
  win.webContents.on('will-redirect', (e, url) => {
    if (!allowedNav(url)) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-attach-webview', e => { e.preventDefault() })
  // 权限默认拒绝；只给自身页面剪贴板读写（复制/粘贴是现有功能）
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    const url = wc.getURL()
    const own = allowedNav(url)
    cb(own && (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write'))
  })
  // 兜底：万一首帧仍有延迟，确保窗口拿到焦点后立刻重绘
  win.once('ready-to-show', () => { if (!win.isVisible()) win.show() })
  mainWindow = win

  // 关闭窗口 → 最小化到托盘；真正退出走托盘菜单或 app.quit()
  win.on('close', e => {
    if (isQuitting) return
    if (store.settings().minimizeToTray) {
      e.preventDefault()
      win.hide()
      notify(bi('GewuDB 已最小化到托盘', 'GewuDB minimized to tray'), bi('双击托盘图标可恢复窗口', 'Double-click the tray icon to restore the window'))
      return
    }
    // 没开托盘常驻：关窗即退出，同样先让渲染层问一遍未保存的查询
    if (quitConfirmed) return
    e.preventDefault()
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    if (!quitAsked) { quitAsked = true; win.webContents.send('app:about-to-quit') }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    // 走自定义协议而不是 file://（ES module 限制）或随机端口（origin 会变，D-20）
    win.loadURL(`${RENDERER_ORIGIN}/index.html`).catch(e => {
      log.error('index', e)
      void dialog.showMessageBox({ type: 'error', message: bi('渲染层加载失败', 'Failed to load renderer'), detail: String(e) })
    })
  }
}

/** 系统托盘：显示窗口 / 退出 */
function createTray(): void {
  if (tray) return
  try {
    const icon = nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_ICON_B64}`)
    tray = new Tray(icon)
    tray.setToolTip('GewuDB')
    const show = () => { if (mainWindow) { mainWindow.show(); mainWindow.focus() } }
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示窗口', click: show },
      { type: 'separator' },
      { label: '退出', click: () => { isQuitting = true; app.quit() } }
    ]))
    tray.on('click', () => { if (mainWindow?.isVisible()) mainWindow.hide(); else show() })
    tray.on('double-click', show)
  } catch (e) { log.warn('index', e); /* 无托盘环境（部分 Linux 桌面）时忽略 */ }
}

/**
 * 单实例：同一时间只允许一个应用实例。
 * 再次双击图标时不再开新窗口，而是还原并聚焦已有窗口。
 *
 * 例外：由「应用并重启」自己 spawn 出来的实例带 --relaunch，它启动时旧进程还握着锁
 * （旧进程要等新窗口起来才 exit），照常检查只会立刻自杀，所以直接放行。
 */
const isRelaunchRun = process.argv.includes('--relaunch')
const singleLock = isRelaunchRun ? true : app.requestSingleInstanceLock()

// 主进程里逃逸出来的异常至少要在 app.log 里留痕
process.on('uncaughtException', err => { log.error('uncaughtException', err) })
process.on('unhandledRejection', reason => { log.error('unhandledRejection', reason) })

if (!singleLock) {
  // 已有实例在运行：立即退出，不再创建窗口
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  })

  // 存储布局：建好 config/logs/backups/sql/temp。
  // 必须早于 store / log 的第一次读写（它们按这套布局取路径）
  ensureStorage()

  app.whenReady().then(() => {
    // 隐藏 Electron 原生菜单（File/Edit/View/Window/Help），只保留应用内自绘菜单
    Menu.setApplicationMenu(null)
    // 协议处理器要在创建窗口之前就绪，否则首次加载会 404
    registerRendererProtocol(join(__dirname, '../renderer'))
    registerIpc()
    createWindow()
    createTray()
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
  })
}

app.on('before-quit', e => {
  if (quitConfirmed) { isQuitting = true; return }
  // 窗口已经没了（渲染层无从询问）→ 不拦，否则应用永远退不掉
  const win = mainWindow
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { isQuitting = true; return }
  e.preventDefault()
  if (quitAsked) return
  quitAsked = true
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send('app:about-to-quit')
})

app.on('window-all-closed', () => {
  // 开启托盘常驻时不退出应用（窗口只是隐藏）
  if (store.settings().minimizeToTray && !isQuitting) return
  for (const a of adapters.values()) void a.close()
  adapters.clear()
  for (const a of sessionAdapters.values()) void a.close()
  sessionAdapters.clear()
  for (const t of tunnels.values()) t.close()
  tunnels.clear()
  if (process.platform !== 'darwin') app.quit()
})
