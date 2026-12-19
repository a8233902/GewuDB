import { shell } from 'electron'
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { bi } from '../../shared/i18n'
import type { QueryGroup, SavedQuery } from '../../shared/types'
import { configDir, queriesDir } from './paths'
import { log } from './log'

/**
 * 已保存的查询：**一条查询就是一个真实的 .sql 文件**，
 * 树上看到的就是磁盘上的目录结构，右键「打开所在的文件夹」能直接定位到文件。
 *
 *   <数据根>/queries/<连接名>/<库名>/<查询名>.sql
 *   <数据根>/queries/<连接名>/<库名>/<组名>/<查询名>.sql     ← 组就是子目录
 *
 * 元数据全部从文件系统推导，不再维护索引 JSON：
 *   查询名 = 文件名（去 .sql）、组 = 目录名、创建时间 = birthtime、修改时间 = mtime。
 * 好处是文件可以被外部编辑器直接改、可以用 Git 管、可以整个目录拷走。
 * id 即「相对 queries 根目录的路径」，重命名/移动后会变，调用方拿返回值更新即可。
 */

const EXT = '.sql'
/** 没有库的连接（Redis / 未选库的新查询）落到这个目录，避免出现空名字目录 */
const NO_DB = '_未指定库'
const NAME_MAX = 80

// ---------------------------------------------------------------- 连接目录映射

interface ConnLite { id: string; name: string }

/** 直接读 connections.json 里的名字（只用到名字，不碰加密字段，避免与 store 循环依赖） */
function connections(): ConnLite[] {
  try {
    const f = join(configDir(), 'connections.json')
    if (!existsSync(f)) return []
    const raw = JSON.parse(readFileSync(f, 'utf8')) as ConnLite[]
    return Array.isArray(raw) ? raw.map(c => ({ id: String(c?.id || ''), name: String(c?.name || '') })) : []
  } catch (e) { log.warn('queries', e); return [] }
}

/** 目录名安全化：去掉文件系统不允许的字符，长度截断，去掉首尾的点与空格 */
export function safeName(name: string): string {
  const s = String(name || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .trim()
    .slice(0, NAME_MAX)
  // 兜底必须是纯字符串：双语标记（\u0001DBI18N...）里带引号和括号，拿去做目录名会直接建不出来
  return s || 'Query'
}

/** 连接 id → 目录名（用连接名，直观；同名连接加 id 尾巴区分） */
function connDirName(connId: string): string {
  const all = connections()
  const cur = all.find(c => c.id === connId)
  const base = safeName(cur?.name || connId)
  const same = all.filter(c => safeName(c.name || c.id) === base)
  return same.length > 1 ? `${base} (${connId.slice(-4)})` : base
}

/** 目录名 → 连接 id（读取时反查；找不到就返回目录名本身，孤儿目录也能显示） */
function connIdOfDir(dir: string): string {
  const all = connections()
  for (const c of all) if (connDirName(c.id) === dir) return c.id
  return dir
}

// ---------------------------------------------------------------- 路径工具

export function queryRoot(): string { return queriesDir() }

function dbDirOf(connId: string, database: string): string {
  return join(queriesDir(), connDirName(connId), safeName(database || NO_DB))
}

function relOf(abs: string): string {
  return relative(queriesDir(), abs).split(sep).join('/')
}

/** id（相对路径）→ 绝对路径；拒绝跳出 queries 根目录 */
function absOf(id: string): string | null {
  if (!id) return null
  const root = resolve(queriesDir())
  const abs = resolve(root, id.split('/').join(sep))
  if (abs !== root && !abs.startsWith(root + sep)) return null
  return abs
}

/**
 * 分组名 → 分组目录（库目录的直接子目录）。
 * 分组名先 safeName（去掉 / \ 等分隔符），再对最终路径做双重包含校验：
 * 必须是库目录的直接子目录、且仍在 queries 根目录之内。
 * 渲染层传 "../../.." 之类参数只会落到一个普通子目录名上，绝不跳出根目录，
 * 堵住 rename/remove 的路径穿越递归删除。校验不过返回 null，调用方按「组不存在」处理。
 */
function groupDirOf(dir: string, name: string): string | null {
  const base = resolve(dir)
  const abs = resolve(base, safeName(name))
  const root = resolve(queriesDir())
  if (dirname(abs) !== base) return null
  if (abs === root || !abs.startsWith(root + sep)) return null
  return abs
}

/** 路径是否在 queries 根目录之内（根目录本身不算，防误删根目录） */
function insideQueryRoot(abs: string): boolean {
  const root = resolve(queriesDir())
  const target = resolve(abs)
  return target !== root && target.startsWith(root + sep)
}

function uniquePath(dir: string, base: string, ext = EXT): string {
  let p = join(dir, base + ext)
  let n = 2
  while (existsSync(p)) p = join(dir, `${base} (${n++})${ext}`)
  return p
}

function samePath(a: string, b: string): boolean { return a.toLowerCase() === b.toLowerCase() }

function mkdirp(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

// ---------------------------------------------------------------- 记录构造

function record(abs: string, connId?: string, database?: string): SavedQuery {
  const rel = relOf(abs)
  const parts = rel.split('/')
  // parts: [连接名, 库名, ...可能的组, 文件名.sql]
  const file = parts.pop() as string
  const name = basename(file, EXT)
  const group = parts.length > 2 ? parts.slice(2).join('/') : undefined
  const st = statSync(abs)
  const dbFromPath = parts[1] === NO_DB ? '' : (parts[1] || '')
  return {
    id: rel,
    name,
    connId: connId ?? connIdOfDir(parts[0] || ''),
    database: database ?? dbFromPath,
    sql: readFileSync(abs, 'utf8'),
    group,
    createdAt: Math.round(st.birthtimeMs || st.mtimeMs),
    updatedAt: Math.round(st.mtimeMs)
  }
}

// ---------------------------------------------------------------- 旧数据迁移

let migrated = false

/**
 * 一次性把历史版本存在 config/queries.json 里的查询搬成 .sql 文件，
 * 搬完把原文件改名成 queries.json.bak-<时间戳> 留档（不删除，出问题能回退）。
 */
export function ensureMigrated(): void {
  if (migrated) return
  migrated = true
  const jsonFile = join(configDir(), 'queries.json')
  if (!existsSync(jsonFile)) return
  try {
    const raw = JSON.parse(readFileSync(jsonFile, 'utf8')) as SavedQuery[]
    const list = Array.isArray(raw) ? raw : []
    for (const q of list) {
      if (!q || !q.sql) continue
      try {
        const dir = q.group ? (groupDirOf(dbDirOf(q.connId, q.database || ''), q.group) ?? dbDirOf(q.connId, q.database || '')) : dbDirOf(q.connId, q.database || '')
        mkdirp(dir)
        const name = safeName(q.name || '查询')
        // 幂等：上次迁移中途失败会留下已写好的文件，同名同内容就不再写一份「(2)」
        const same = join(dir, name + EXT)
        if (existsSync(same) && readFileSync(same, 'utf8') === q.sql) continue
        writeFileSync(uniquePath(dir, name), q.sql, 'utf8')
      } catch (e) { log.warn('queries', e); /* 单条失败不影响其它查询迁移 */ }
    }
    // 只建了空组、组里没有查询的，也把目录建出来，树上的组不会凭空消失
    const groupsFile = join(configDir(), 'query-groups.json')
    if (existsSync(groupsFile)) {
      const gs = JSON.parse(readFileSync(groupsFile, 'utf8')) as QueryGroup[]
      const known = new Set(connections().map(c => c.id))
      for (const g of Array.isArray(gs) ? gs : []) {
        if (!g?.name) continue
        // 连接已经被删掉的历史组不用再建目录，否则会在 queries/ 下留一堆孤儿目录
        if (!known.has(g.connId)) continue
        try { const gd = groupDirOf(dbDirOf(g.connId, g.database || ''), g.name); if (gd) mkdirp(gd) } catch (e) { log.warn('queries', e) }
      }
    }
    renameSync(jsonFile, `${jsonFile}.bak-${Date.now()}`)
    log.info('queries', `已把 ${list.length} 条查询迁移为 .sql 文件`)
  } catch (e) {
    log.warn('queries', e)
  }
}

// ---------------------------------------------------------------- 查询

export function listQueries(connId: string, database: string): SavedQuery[] {
  ensureMigrated()
  const dir = dbDirOf(connId, database)
  if (!existsSync(dir)) return []
  const out: SavedQuery[] = []
  const walk = (d: string): void => {
    let names: string[]
    try { names = readdirSync(d) } catch (e) { log.warn('queries', e); return }
    for (const n of names) {
      const p = join(d, n)
      let st: ReturnType<typeof statSync>
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) walk(p)
      else if (st.isFile() && n.toLowerCase().endsWith(EXT)) {
        try { out.push(record(p, connId, database)) } catch (e) { log.warn('queries', e) }
      }
    }
  }
  walk(dir)
  return out.sort((a, b) => a.createdAt - b.createdAt)
}

export function getQuery(id: string): SavedQuery | null {
  ensureMigrated()
  const abs = absOf(id)
  if (!abs || !existsSync(abs)) return null
  try { return record(abs) } catch (e) { log.warn('queries', e); return null }
}

/**
 * 保存查询：带 id 表示覆盖（id 指向的文件不存在时退回「新建」），不带 id 为另存为。
 * 允许同库同名（不同文件靠文件名区分），这里名称撞车时自动加「 (2)」。
 */
export function saveQuery(input: { id?: string; name: string; connId: string; database: string; sql: string; group?: string }): SavedQuery {
  ensureMigrated()
  const name = safeName(input.name)
  const cur = input.id ? absOf(input.id) : null
  if (cur && existsSync(cur)) {
    const dir = dirname(cur)
    let target = cur
    if (basename(cur, EXT).toLowerCase() !== name.toLowerCase()) {
      const next = join(dir, name + EXT)
      if (existsSync(next) && !samePath(next, cur)) throw new Error(bi(`已存在同名查询「${name}」`, `A query named "${name}" already exists`))
      renameSync(cur, next)
      target = next
    }
    writeFileSync(target, input.sql, 'utf8')
    return record(target, input.connId, input.database)
  }
  const base = dbDirOf(input.connId, input.database)
  const dir = input.group ? (groupDirOf(base, input.group) ?? base) : base
  mkdirp(dir)
  const target = uniquePath(dir, name)
  writeFileSync(target, input.sql, 'utf8')
  return record(target, input.connId, input.database)
}

export function renameQuery(id: string, name: string): SavedQuery {
  ensureMigrated()
  const cur = absOf(id)
  if (!cur || !existsSync(cur)) throw new Error(bi('查询不存在', 'Query not found'))
  const next = safeName(name)
  if (!next) throw new Error(bi('查询名不能为空', 'Query name cannot be empty'))
  const dir = dirname(cur)
  const target = join(dir, next + EXT)
  if (!samePath(target, cur) && existsSync(target)) {
    throw new Error(bi(`已存在同名查询「${next}」`, `A query named "${next}" already exists`))
  }
  if (!samePath(target, cur)) renameSync(cur, target)
  return record(target)
}

/**「复制」：同目录下生成「原名 - 副本」 */
export function duplicateQuery(id: string): SavedQuery {
  ensureMigrated()
  const cur = absOf(id)
  if (!cur || !existsSync(cur)) throw new Error(bi('查询不存在', 'Query not found'))
  const dir = dirname(cur)
  const base = basename(cur, EXT)
  let target = join(dir, `${base} - 副本${EXT}`)
  let n = 2
  while (existsSync(target)) target = join(dir, `${base} - 副本 (${n++})${EXT}`)
  copyFileSync(cur, target)
  return record(target)
}

export function removeQuery(id: string): void {
  const abs = absOf(id)
  // 只删 queries 根下的 .sql 文件：id 指向目录或其它文件时一律不动
  if (!abs || !insideQueryRoot(abs) || !abs.toLowerCase().endsWith(EXT) || !existsSync(abs)) return
  try { if (!statSync(abs).isFile()) return } catch { return }
  rmSync(abs, { force: true })
}

/** 连接被删除时，连同它的查询目录一起清掉 */
export function removeQueriesOfConn(connId: string): void {
  const dir = join(queriesDir(), connDirName(connId))
  if (!insideQueryRoot(dir)) return
  if (existsSync(dir)) { try { rmSync(dir, { recursive: true, force: true }) } catch (e) { log.warn('queries', e) } }
}

/**
 * 连接改名后把查询目录一起改名（按连接名建目录）。
 * 必须在 connections.json 已经写入新名字之后调用，connDirName 才拿得到新目录名。
 */
export function onConnectionRenamed(connId: string, oldName: string): void {
  const oldDir = join(queriesDir(), safeName(oldName))
  const newDir = join(queriesDir(), connDirName(connId))
  if (!insideQueryRoot(oldDir) || !insideQueryRoot(newDir)) return
  if (samePath(oldDir, newDir) || !existsSync(oldDir) || existsSync(newDir)) return
  try { renameSync(oldDir, newDir) } catch (e) { log.warn('queries', e) }
}

// ---------------------------------------------------------------- 分组（= 子目录）

export function listGroups(connId: string, database: string): QueryGroup[] {
  ensureMigrated()
  const dir = dbDirOf(connId, database)
  if (!existsSync(dir)) return []
  const out: QueryGroup[] = []
  let names: string[]
  try { names = readdirSync(dir) } catch (e) { log.warn('queries', e); return [] }
  for (const n of names) {
    const p = join(dir, n)
    let st: ReturnType<typeof statSync>
    try { st = statSync(p) } catch { continue }
    if (!st.isDirectory()) continue
    out.push({ connId, database: database || '', name: n, createdAt: Math.round(st.birthtimeMs || st.mtimeMs) })
  }
  return out.sort((a, b) => a.createdAt - b.createdAt)
}

export function newQueryGroup(connId: string, database: string, name?: string): QueryGroup {
  ensureMigrated()
  const base = safeName((name || '').trim() || 'New Group')
  const dir = dbDirOf(connId, database)
  mkdirp(dir)
  let final = base
  let n = 2
  while (existsSync(join(dir, final))) final = `${base} (${n++})`
  const groupDir = groupDirOf(dir, final)
  if (!groupDir) throw new Error(bi('组名不合法', 'Invalid group name'))
  mkdirSync(groupDir)
  return { connId, database: database || '', name: final, createdAt: Date.now() }
}

export function renameQueryGroup(connId: string, database: string, from: string, name: string): QueryGroup {
  ensureMigrated()
  const next = safeName(name)
  if (!next) throw new Error(bi('组名不能为空', 'Group name cannot be empty'))
  const dir = dbDirOf(connId, database)
  // from 同样走 safeName + 包含校验：穿越参数只会指向普通子目录，找不到即报组不存在
  const cur = groupDirOf(dir, from)
  if (!cur || !existsSync(cur) || !statSync(cur).isDirectory()) throw new Error(bi('组不存在', 'Group not found'))
  const target = groupDirOf(dir, next)
  if (!target) throw new Error(bi('组名不合法', 'Invalid group name'))
  if (!samePath(target, cur) && existsSync(target)) {
    throw new Error(bi(`已存在同名组「${next}」`, `A group named "${next}" already exists`))
  }
  if (!samePath(target, cur)) renameSync(cur, target)
  let created = Date.now()
  try { created = Math.round(statSync(target).birthtimeMs || 0) } catch { /* 忽略 */ }
  return { connId, database: database || '', name: next, createdAt: created }
}

/**
 * 删除组。withQueries=true 时组内查询一并删除（返回被删查询的 id，渲染层据此关标签页）；
 * 否则把组内查询提到库根目录，「删除组但保留查询」一致。
 */
export function removeQueryGroup(connId: string, database: string, name: string, withQueries = false): string[] {
  ensureMigrated()
  const dir = dbDirOf(connId, database)
  // name 先 safeName 再校验包含关系，递归删除的目标只能是库目录下的直接子目录
  const groupDir = groupDirOf(dir, name)
  if (!groupDir || !existsSync(groupDir)) return []
  try { if (!statSync(groupDir).isDirectory()) return [] } catch { return [] }
  const groupName = basename(groupDir)
  if (withQueries) {
    const removed = listQueries(connId, database).filter(q => (q.group || '') === groupName || (q.group || '').startsWith(`${groupName}/`)).map(q => q.id)
    rmSync(groupDir, { recursive: true, force: true })
    return removed
  }
  const walk = (d: string): void => {
    let names: string[]
    try { names = readdirSync(d) } catch (e) { log.warn('queries', e); return }
    for (const n of names) {
      const p = join(d, n)
      let st: ReturnType<typeof statSync>
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) walk(p)
      else if (st.isFile() && n.toLowerCase().endsWith(EXT)) {
        const target = uniquePath(dir, basename(p, EXT))
        try { renameSync(p, target) } catch (e) { log.warn('queries', e) }
      }
    }
  }
  walk(groupDir)
  rmSync(groupDir, { recursive: true, force: true })
  return []
}

/** 「管理组 → 移动到」：group 为空表示移出组，回到库根目录 */
export function moveQueryToGroup(id: string, group?: string): SavedQuery {
  ensureMigrated()
  const cur = absOf(id)
  if (!cur || !existsSync(cur)) throw new Error(bi('查询不存在', 'Query not found'))
  const parts = relOf(cur).split('/')
  if (parts.length < 3) throw new Error(bi('查询路径异常', 'Unexpected query path'))
  const connDir = parts[0]
  const dbDir = parts[1]
  const base = join(queriesDir(), connDir, dbDir)
  const dir = group ? (groupDirOf(base, group) ?? base) : base
  mkdirp(dir)
  const target = join(dir, basename(cur))
  if (samePath(target, cur)) return record(cur)
  if (existsSync(target)) throw new Error(bi(`目标分组里已有同名查询「${basename(cur, EXT)}」`, `A query named "${basename(cur, EXT)}" already exists in the target group`))
  renameSync(cur, target)
  return record(target)
}

// ---------------------------------------------------------------- 「打开所在的文件夹」

/** 在资源管理器里选中这个 .sql 文件；文件不在了就打开它应该在的目录 */
export async function revealQuery(id: string): Promise<boolean> {
  ensureMigrated()
  const abs = absOf(id)
  if (!abs) return false
  if (existsSync(abs)) { shell.showItemInFolder(abs); return true }
  const dir = dirname(abs)
  if (existsSync(dir)) { await shell.openPath(dir); return true }
  return false
}

/** 打开某个连接 + 库的查询目录（必要时先建出来） */
export async function openQueryFolder(connId: string, database: string): Promise<boolean> {
  ensureMigrated()
  const dir = dbDirOf(connId, database)
  mkdirp(dir)
  const err = await shell.openPath(dir)
  if (err) { log.warn('queries', err); return false }
  return true
}

/** 设置页「打开数据目录」之外，供调试/自检：查询根目录 */
export function queryFolderOf(connId: string, database: string): string { return dbDirOf(connId, database) }
