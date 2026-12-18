import { app } from 'electron'
import { accessSync, constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * 旧绿色版数据接管必须在**模块加载期**生效，而不是等 index.ts 里调用：
 * store.ts 顶层就把 `cfgFile('connections.json')` 之类的绝对路径存进了常量，
 * 那些常量在 import 阶段求值，早于 index.ts 的任何语句。
 * paths 是所有存储路径的唯一入口，在这里把旧数据搬好最保险。
 */
adoptLegacyGreenData()

/**
 * 统一存储位置（用户可指定）。
 *
 * 所有落盘文件都在一个「数据根目录」下，按用途分子目录：
 *
 *   <root>/config/   连接、设置、偏好、生成器/传输方案、密钥
 *   <root>/queries/  <连接名>/<库名>/<查询名>.sql —— 每条查询就是一个真实的 .sql 文件
 *   <root>/logs/     app.log / app.log.1
 *   <root>/backups/  <connId>/<db>/<时间戳>.nb3 等备份文件
 *   <root>/sql/      导出/转储 SQL 的默认目录
 *   <root>/temp/     导入向导、还原等中间产物
 *
 * 默认根目录为 `%APPDATA%/GewuDB/gewudb`。
 * 用户改了根目录后，指针写到 `<userData>/gewudb-paths.json`——
 * 指针必须留在固定位置，否则下次启动就不知道数据在哪了。
 *
 * 约束：本模块是叶子模块，不能 import store / log（它们反过来要依赖这里的路径），
 * 出错只能 console/静默，绝不抛异常打断启动。
 */

export interface StoragePaths {
  root: string
  config: string
  queries: string
  logs: string
  backups: string
  sql: string
  temp: string
  /** 默认根目录（用于「恢复默认」按钮展示） */
  defaultRoot: string
  /** 根目录来源：custom=用户指定；default=默认；fallback=指定的目录不可用，已退回默认 */
  source: 'custom' | 'default' | 'fallback'
}

/** 指针文件固定放在 userData 下，不跟随根目录移动 */
function pointerFile(): string {
  return join(app.getPath('userData'), 'gewudb-paths.json')
}

function defaultRoot(): string {
  return join(app.getPath('userData'), 'gewudb')
}

/**
 * 旧绿色版（免安装版）数据的一次性接管（仅打包后的 NSIS 安装版首次启动时生效）：
 * 旧绿色版把数据写在程序目录旁的 `data\`，自定义数据目录指针写在 `userdata\gewudb-paths.json`。
 * 如果 NSIS 安装目录正好是旧绿色版目录（或安装包就放在旧绿色版目录里，见 build/installer.nsh），
 * 而标准数据目录 `%APPDATA%\GewuDB\gewudb` 里还没有连接配置，就把旧数据搬到标准位置：
 * 老用户装完新版直接能看到原来的连接、查询与备份；同时把数据搬离安装目录，后续覆盖升级不会误删。
 * 已有数据目录指针（用户主动设置过存储位置）或已有连接配置时不动任何东西。
 * 失败只记控制台，绝不打断启动。
 */
function adoptLegacyGreenData(): void {
  if (!app.isPackaged) return
  try {
    const userData = app.getPath('userData')
    const pointer = join(userData, 'gewudb-paths.json')
    if (existsSync(pointer)) return
    const exeDir = dirname(process.execPath)

    // 旧绿色版的自定义数据目录指针：<程序目录>\userdata\gewudb-paths.json
    const legacyPointer = join(exeDir, 'userdata', 'gewudb-paths.json')
    if (existsSync(legacyPointer)) {
      try {
        const raw = JSON.parse(readFileSync(legacyPointer, 'utf8')) as { root?: string }
        const root = typeof raw?.root === 'string' ? raw.root.trim() : ''
        if (root && isAbsolute(root) && usable(root)) {
          mkdirSync(userData, { recursive: true })
          writeFileSync(pointer, JSON.stringify({ root: resolve(root) }, null, 2), 'utf8')
          return
        }
      } catch { /* 指针损坏：继续尝试接管 data 目录 */ }
    }

    const legacyData = join(exeDir, 'data')
    if (!existsSync(join(legacyData, 'config'))) return
    const target = join(userData, 'gewudb')
    if (existsSync(join(target, 'config', 'connections.json'))) return
    mkdirSync(userData, { recursive: true })

    // 标准目录还不存在或为空：优先直接改名（同盘瞬时完成，并把数据搬离安装目录）
    let moved = false
    try {
      if (!existsSync(target)) {
        renameSync(legacyData, target)
        moved = true
      } else if (readdirSync(target).length === 0) {
        rmdirSync(target)
        renameSync(legacyData, target)
        moved = true
      }
    } catch { /* 跨盘 / 被占用：退回复制合并 */ }
    if (!moved) cpSync(legacyData, target, { recursive: true, force: false, errorOnExist: false })
  } catch (e) {
    console.error('[storage] adopt legacy portable data failed', e)
  }
}

function readPointer(): string | null {
  try {
    const f = pointerFile()
    if (!existsSync(f)) return null
    const raw = JSON.parse(readFileSync(f, 'utf8')) as { root?: string }
    const p = typeof raw.root === 'string' ? raw.root.trim() : ''
    return p && isAbsolute(p) ? p : null
  } catch { return null }
}

/** 目录能建、能写才算可用（换了台机器、盘符不在了都算不可用） */
function usable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
    return true
  } catch { return false }
}

let cached: StoragePaths | null = null

export function storagePaths(): StoragePaths {
  if (cached) return cached
  const custom = readPointer()
  const fallback = defaultRoot()
  if (custom && usable(custom)) {
    cached = pack(resolve(custom), fallback, 'custom')
  } else if (custom) {
    // 用户指定的目录没了（换机/拔盘）：退回默认，界面上会标出来
    cached = pack(fallback, fallback, usable(fallback) ? 'fallback' : 'fallback')
  } else {
    usable(fallback)
    cached = pack(fallback, fallback, 'default')
  }
  return cached
}

function pack(root: string, def: string, source: StoragePaths['source']): StoragePaths {
  return {
    root,
    config: join(root, 'config'),
    queries: join(root, 'queries'),
    logs: join(root, 'logs'),
    backups: join(root, 'backups'),
    sql: join(root, 'sql'),
    temp: join(root, 'temp'),
    defaultRoot: def,
    source
  }
}

export function dataRoot(): string { return storagePaths().root }
export function configDir(): string { return storagePaths().config }
/** 已保存查询的根目录：每个查询是一个 .sql 文件，结构 <连接名>/<库名>/<查询名>.sql */
export function queriesDir(): string { return storagePaths().queries }
export function logsDir(): string { return storagePaths().logs }
export function backupRoot(): string { return storagePaths().backups }
export function sqlDir(): string { return storagePaths().sql }
export function tempDir(): string { return storagePaths().temp }

/** 建好五个子目录；失败只记控制台，不阻塞启动 */
export function ensureStorage(): void {
  for (const d of [configDir(), queriesDir(), logsDir(), backupRoot(), sqlDir(), tempDir()]) {
    try { mkdirSync(d, { recursive: true }) } catch (e) { console.error('[storage] mkdir failed', d, e) }
  }
}

/** 目标目录是否可写（换目录时先试一下，别等重启后才发现不能用） */
export function checkDir(dir: string): { ok: boolean; message: string } {
  const p = dir.trim()
  if (!p) return { ok: false, message: '目录不能为空' }
  if (!isAbsolute(p)) return { ok: false, message: '请使用绝对路径，如 D:\\GewuDB\\data' }
  if (p.length < 4 || /^[A-Za-z]:[\\/]?$/.test(p)) return { ok: false, message: '不要直接选盘符根目录，请选一个子目录' }
  if (!usable(p)) return { ok: false, message: '目录无法创建或不可写，请换一个位置' }
  return { ok: true, message: '' }
}

/**
 * 把当前数据搬到新根目录：config / backups / sql / logs 整棵复制（已存在的文件不覆盖）。
 * temp 不搬（本来就是中间产物）。
 */
export function copyDataTo(newRoot: string): { copied: number; failed: number } {
  const cur = storagePaths()
  let copied = 0, failed = 0
  for (const [from, to] of [
    [cur.config, join(newRoot, 'config')],
    [cur.queries, join(newRoot, 'queries')],
    [cur.backups, join(newRoot, 'backups')],
    [cur.sql, join(newRoot, 'sql')],
    [cur.logs, join(newRoot, 'logs')]
  ] as const) {
    if (!existsSync(from)) continue
    try {
      mkdirSync(to, { recursive: true })
      for (const entry of readdirSync(from)) {
        const dst = join(to, entry)
        if (existsSync(dst)) continue // 目标已有同名文件：保留目标，别覆盖用户在新目录里的东西
        try { cpSync(join(from, entry), dst, { recursive: true }); copied++ } catch { failed++ }
      }
    } catch { failed++ }
  }
  return { copied, failed }
}

/** 写指针；dir 为空表示恢复默认。返回是否成功（写不进去就不改，避免下次启动找不到数据） */
export function setDataRoot(dir: string | null): { ok: boolean; message: string } {
  try {
    const f = pointerFile()
    if (!dir) {
      if (existsSync(f)) writeFileSync(f, JSON.stringify({ root: '' }, null, 2), 'utf8')
      cached = null
      return { ok: true, message: '' }
    }
    const abs = resolve(dir)
    const chk = checkDir(abs)
    if (!chk.ok) return chk
    writeFileSync(f, JSON.stringify({ root: abs }, null, 2), 'utf8')
    cached = null
    return { ok: true, message: '' }
  } catch (e: any) {
    return { ok: false, message: e?.message || String(e) }
  }
}

/** 目录大小（界面上显示「当前占用」，字节）；超大目录只算两层，够用就行 */
export function dirSize(dir: string): number {
  let total = 0
  const walk = (d: string, depth: number) => {
    let entries: string[] = []
    try { entries = readdirSync(d) } catch { return }
    for (const name of entries) {
      const full = join(d, name)
      try {
        const st = statSync(full)
        if (st.isDirectory()) { if (depth < 3) walk(full, depth + 1) } else total += st.size
      } catch { /* 忽略单个文件错误 */ }
    }
  }
  walk(dir, 0)
  return total
}
