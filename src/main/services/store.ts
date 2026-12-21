import { safeStorage } from 'electron'
import { log } from './log'
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, renameSync, readdirSync, rmSync, statSync, openSync, fsyncSync, closeSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { configDir, dataRoot } from './paths'
import {
  duplicateQuery as qfDuplicate, getQuery as qfGet, listGroups as qfGroups, listQueries as qfList,
  moveQueryToGroup as qfMove, newQueryGroup as qfNewGroup, onConnectionRenamed as qfConnRenamed,
  openQueryFolder as qfOpenFolder, removeQueriesOfConn as qfRemoveConn, removeQuery as qfRemove,
  removeQueryGroup as qfRemoveGroup, renameQuery as qfRename, renameQueryGroup as qfRenameGroup,
  revealQuery as qfReveal, saveQuery as qfSave
} from './queryFiles'
import type { ConnectionConfig, AppSettings, HistoryEntry, GeneratorProfile, TransferProfile, TablePref, SavedQuery, QueryGroup } from '../../shared/types'
import { migrateMaxRows } from '../../shared/queryPaging'
import { redactSecrets } from '../../shared/security'

/** 配置文件统一放 <root>/config */
const cfgFile = (name: string) => join(configDir(), name)
const CONN_FILE = cfgFile('connections.json')
const SETTINGS_FILE = cfgFile('settings.json')
const HISTORY_FILE = cfgFile('history.json')
const GENERATOR_FILE = cfgFile('generators.json')
const TRANSFER_FILE = cfgFile('transfers.json')
const PREFS_FILE = cfgFile('prefs.json')
const KEY_FILE = cfgFile('.key')
/** 历史日志最多留多少条（超过就丢最旧的） */
const HISTORY_MAX = 300

export function dataDir(): string { return dataRoot() }

function ensureDir(): void {
  const dir = configDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/**
 * 加密密钥：优先用 Electron safeStorage（Windows DPAPI / macOS Keychain / Linux libsecret）
 * 保护主密钥，使密钥与本机当前用户绑定。
 */
/**
 * 坏密钥的善后：改名留档（只留一份）、清掉旧的重复备份。
 * 绝不能默默覆盖 —— 万一是「以管理员运行/换用户」这种可恢复场景，
 * 留档文件还能手工放回；但也不能每次都复制一份，否则 config 目录几秒钟就被刷满。
 */
function archiveBrokenKey(osWrapped: string): void {
  const bad = `${osWrapped}.bad`
  try {
    if (!existsSync(bad)) renameSync(osWrapped, bad)
    else unlinkSync(osWrapped)
  } catch (e) { log.warn('store', e) }
  try {
    const dir = configDir()
    for (const f of readdirSync(dir)) {
      if (f.startsWith('.key.os.bak-')) { try { rmSync(join(dir, f)) } catch (e2) { log.warn('store', e2) } }
    }
  } catch (e) { log.warn('store', e) }
}

/** M16：凭据主密钥是否降级为裸文件存放（无系统凭据存储时），供状态栏提示 */
let credentialDegraded = false
export function credentialStorageDegraded(): boolean { return credentialDegraded }

function machineKey(forWrite = false): Buffer {
  ensureDir()
  const osWrapped = KEY_FILE + '.os'
  // 新格式：主密钥本身由系统凭据存储加密，拿走整个目录也无法解开
  if (existsSync(osWrapped)) {
    try {
      const raw = readFileSync(osWrapped)
      if (safeStorage.isEncryptionAvailable()) return Buffer.from(safeStorage.decryptString(raw), 'base64')
      // 没有系统凭据存储（个别精简系统/容器）时，文件里就是裸 base64
      credentialDegraded = true
      return Buffer.from(raw.toString('utf8').trim(), 'base64')
    } catch (e) {
      // 先排除「其实是裸 base64」：44 字符的 base64 被当成 OSCrypt 密文解析必然失败
      const asText = readFileSync(osWrapped).toString('utf8').trim()
      if (/^[A-Za-z0-9+/]{43}=?$/.test(asText)) {
        credentialDegraded = true
        log.warn('store', '主密钥以裸 base64 形式存放，按明文读取')
        return Buffer.from(asText, 'base64')
      }
      // 只读场景：不解密、不重建、不写任何文件 —— 交给调用方按「凭据失效」处理
      if (!forWrite) throw new CredentialError()
      // 用户正在主动保存，却连主密钥都读不出来：留档（只留一份）后重建。
      // 已存的密码此时本就解不开，界面会把它们标成「需重新输入」。
      log.warn('store', `凭据主密钥无法解密，已留档并重新生成：${e instanceof Error ? e.message : e}`)
      archiveBrokenKey(osWrapped)
    }
  }
  if (existsSync(KEY_FILE)) {
    if (!safeStorage.isEncryptionAvailable()) credentialDegraded = true
    const old = Buffer.from(readFileSync(KEY_FILE, 'utf8').trim(), 'base64')
    // 迁移：把旧主密钥交给系统凭据存储保护，删除明文文件
    try {
      if (safeStorage.isEncryptionAvailable()) {
        writeFileSync(osWrapped, safeStorage.encryptString(old.toString('base64')), { mode: 0o600 })
        try { unlinkSync(KEY_FILE) } catch (e) { log.warn('store', e); /* 保留旧文件也不影响使用 */ }
      }
    } catch (e) { log.warn('store', e); /* 无系统凭据存储时用文件方式 */ }
    return old
  }
  const seed = randomBytes(32)
  // 盐值固定，随意改动会让后续生成的密钥与既有密文不兼容
  const salt = createHash('sha256').update(`${process.platform}|${process.arch}|DBStudio`).digest()
  const key = pbkdf2Sync(seed, salt, 120000, 32, 'sha256')
  const b64 = key.toString('base64')
  try {
    if (safeStorage.isEncryptionAvailable()) writeFileSync(osWrapped, safeStorage.encryptString(b64), { mode: 0o600 })
    else { credentialDegraded = true; writeFileSync(KEY_FILE, b64, { mode: 0o600 }) }
  } catch (e) { log.warn('store', e); credentialDegraded = true; writeFileSync(KEY_FILE, b64, { mode: 0o600 }) }
  return key
}

/** 密钥损坏时给出可操作提示 */
export class CredentialError extends Error {
  constructor() {
    super('凭据密钥损坏或缺失，无法解密已保存的密码。请删除应用数据目录下的 .key / .key.os 文件后重新填写连接密码。')
    this.name = 'CredentialError'
  }
}

let cachedKey: Buffer | null = null
/**
 * @param forWrite 只有「用户主动保存」才允许在主密钥解不开时重建密钥。
 *   读取/列表/连接一律传 false：绝不在用户没操作的时候动 `.key.os`，
 *   否则打开一次应用就可能把可恢复的密钥换掉、连带废掉所有已存密码。
 */
function key(forWrite = false): Buffer {
  if (!cachedKey) cachedKey = machineKey(forWrite)
  return cachedKey
}

export function encrypt(plain: string): string {
  if (!plain) return ''
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(true), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
}

/** 真正解密；失败抛 CredentialError（不在此处刷日志，调用方决定是否记录） */
function decryptRaw(cipherText: string): string {
  const [, ivB64, tagB64, dataB64] = cipherText.split(':')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
  } catch (e) { throw new CredentialError() }
}

export function decrypt(cipherText: string): string {
  if (!cipherText) return ''
  if (!cipherText.startsWith('enc:')) return cipherText // 兼容旧明文
  try { return decryptRaw(cipherText) } catch (e) { log.warn('store', e); throw e }
}

/**
 * 导出用：把连接里所有凭证字段一起加密。
 * 已经是密文的值（mergeSecrets 在「密码未改动」时原样带回的旧密文）必须直接沿用 ——
 * 否则会被再加密一层，读出来就是 `enc:...` 这串乱码，等于把用户密码悄悄改坏。
 */
function sealConnection(c: ConnectionConfig): ConnectionConfig {
  const seal = (v?: string): string => (!v ? '' : v.startsWith('enc:') ? v : encrypt(v))
  return {
    ...c,
    password: seal(c.password),
    ssh: c.ssh ? { ...c.ssh, password: seal(c.ssh.password), passphrase: seal(c.ssh.passphrase || '') } : undefined,
    http: c.http ? { ...c.http, password: seal(c.http.password || '') } : undefined
  }
}

/** 容错解密：密钥丢失/损坏时返回 null，而不是让整个连接列表抛错 */export function tryDecrypt(cipherText: string | undefined): string | null {
  if (!cipherText) return ''
  if (!cipherText.startsWith('enc:')) return cipherText // 兼容旧明文
  try { return decryptRaw(cipherText) } catch { return null }
}

/** 这条连接里所有已存凭证是否都还能解开 */
function credentialsOk(c: ConnectionConfig): boolean {
  const all = [c.password, c.ssh?.password, c.ssh?.passphrase, c.http?.password]
  return all.every(v => tryDecrypt(v) !== null)
}

/** 读取用：把所有凭证字段一起解密；解不开时留空并打标记，由界面提示重新输入 */
function openConnection(c: ConnectionConfig): ConnectionConfig {
  let lost = false
  const take = (v?: string): string => {
    const r = tryDecrypt(v)
    if (r === null) { lost = true; return '' }
    return r
  }
  return {
    ...c,
    password: take(c.password),
    ssh: c.ssh ? { ...c.ssh, password: take(c.ssh.password), passphrase: take(c.ssh.passphrase || '') } : undefined,
    http: c.http ? { ...c.http, password: take(c.http.password || '') } : undefined,
    credentialLost: lost || undefined
  }
}

/** 口令掩码：渲染层只看到这串，编辑保存时原样回传表示「未修改」 */
export const SECRET_MASK = '••••••'

/** 把回传的掩码替换为已存的真实密文，避免把掩码当成新口令存下去 */
function mergeSecrets(cfg: ConnectionConfig, stored?: ConnectionConfig): ConnectionConfig {
  const keep = (incoming: string | undefined, old: string | undefined): string =>
    incoming === SECRET_MASK ? (old ?? '') : (incoming ?? '')
  return {
    ...cfg,
    password: keep(cfg.password, stored?.password),
    ssh: cfg.ssh ? { ...cfg.ssh, password: keep(cfg.ssh.password, stored?.ssh?.password), passphrase: keep(cfg.ssh.passphrase, stored?.ssh?.passphrase) } : undefined,
    http: cfg.http ? { ...cfg.http, password: keep(cfg.http.password, stored?.http?.password) } : undefined
  }
}

/** 已提示过「凭据解不开」的连接，避免每次刷新列表都刷一条日志 */
const warnedLost = new Set<string>()

/** 给渲染层的脱敏副本：凭证一律不回传，避免任意脚本读取全部口令 */
export function redactConnection(c: ConnectionConfig): ConnectionConfig {
  // 解不开的凭证不给掩码：留空才能让「编辑连接」里直接重新输入，而不是显示一排假圆点
  const ok = credentialsOk(c)
  if (!ok && !warnedLost.has(c.id)) { warnedLost.add(c.id); log.warn('store', `凭据无法解密，需重新输入密码：${c.name}`) }
  const hide = (v?: string): string => (v ? (ok ? SECRET_MASK : '') : '')
  return {
    ...c,
    password: hide(c.password),
    ssh: c.ssh ? { ...c.ssh, password: hide(c.ssh.password), passphrase: hide(c.ssh.passphrase) } : undefined,
    http: c.http ? { ...c.http, password: hide(c.http.password) } : undefined,
    credentialLost: ok ? undefined : true
  }
}

/**
 * M1+M15：配置读写收口。
 * - 内存缓存（mtime+size 校验）：listConnections/settings 等热路径不再每次读盘+解析；
 *   返回克隆，调用方改动不污染缓存。
 * - 原子写：tmp 写满+fsync → 旧文件复制为 .bak → rename 覆盖。崩溃/断电时
 *   要么旧文件完整、要么新文件完整，绝不出现写一半的 JSON。
 * - 读到损坏文件时尝试 .bak 恢复并记录提示（状态栏告知），不再静默回空列表。
 */
const jsonCache = new Map<string, { mtimeMs: number; size: number; data: any }>()
const recoveryNotices: string[] = []
let tmpCounter = 0

export function takeStoreNotices(): string[] {
  const out = [...recoveryNotices]
  recoveryNotices.length = 0
  if (credentialDegraded) {
    out.push('本机系统凭据存储不可用，连接密码的主密钥以本机文件形式存放，请勿把应用数据目录分享给他人')
  }
  return out
}

function readJson<T>(file: string, fallback: T): T {
  ensureDir()
  let st: ReturnType<typeof statSync>
  try { st = statSync(file) } catch { return fallback }
  const hit = jsonCache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return structuredClone(hit.data) as T
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as T
    jsonCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: structuredClone(data) })
    return data
  } catch (e) {
    log.warn('store', e)
    // 主文件损坏：尝试 .bak（上一次成功写入前的完整副本）
    try {
      const bak = JSON.parse(readFileSync(file + '.bak', 'utf8')) as T
      log.warn('store', `配置文件损坏，已从备份恢复：${file}`)
      recoveryNotices.push('检测到配置文件损坏，已从备份恢复（最近一次修改可能丢失）')
      try { writeJson(file, bak, true) } catch (e2) { log.warn('store', e2) }
      return structuredClone(bak)
    } catch {
      recoveryNotices.push('配置文件损坏且无可用备份，已按空配置启动，原文件已保留请勿删除')
      return fallback
    }
  }
}

function writeJson(file: string, data: any, keepBak = false): void {
  ensureDir()
  const text = JSON.stringify(data, null, 2)
  const tmp = `${file}.tmp-${process.pid}-${++tmpCounter}`
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
  } finally { closeSync(fd) }
  try {
    if (!keepBak && existsSync(file)) {
      try { copyFileSync(file, file + '.bak') } catch (e) { log.warn('store', e) }
    }
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
    throw e
  }
  try {
    const st = statSync(file)
    jsonCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: structuredClone(data) })
  } catch { jsonCache.delete(file) }
  if (file === CONN_FILE) connCache = null
}

let historyCache: HistoryEntry[] | null = null
let historyTimer: ReturnType<typeof setTimeout> | null = null

/** M1：连接解密/脱敏结果缓存（文件未变不重复解密 4 个凭据字段） */
let connCache: { stamp: string; opened: ConnectionConfig[]; redacted: ConnectionConfig[] } | null = null
function connectionsCached(): { opened: ConnectionConfig[]; redacted: ConnectionConfig[] } {
  let stamp = ''
  try { const st = statSync(CONN_FILE); stamp = `${st.mtimeMs}:${st.size}` } catch { stamp = 'none' }
  if (connCache && connCache.stamp === stamp) return connCache
  const raw = readJson<ConnectionConfig[]>(CONN_FILE, [])
  connCache = { stamp, opened: raw.map(openConnection), redacted: raw.map(c => redactConnection(c)) }
  return connCache
}

export const store = {
  /** 主进程内部用：拿到解密后的完整凭证 */
  listConnections(): ConnectionConfig[] {
    return structuredClone(connectionsCached().opened)
  },
  /** 渲染层用：脱敏副本，不含任何口令 */
  listConnectionsRedacted(): ConnectionConfig[] {
    return structuredClone(connectionsCached().redacted)
  },
  saveConnection(cfg: ConnectionConfig): ConnectionConfig {
    const list = readJson<ConnectionConfig[]>(CONN_FILE, [])
    const idx = list.findIndex(c => c.id === cfg.id)
    // 渲染层回传的是掩码时，沿用已存密文（口令未修改）
    const merged = mergeSecrets(cfg, idx >= 0 ? list[idx] : undefined)
    const stored = sealConnection(merged)
    const oldName = idx >= 0 ? (list[idx].name || '') : ''
    if (idx >= 0) list[idx] = stored; else list.push(stored)
    writeJson(CONN_FILE, list)
    // 查询目录是按连接名建的，改名后跟着搬，否则树上的查询会"消失"
    if (oldName && oldName !== stored.name) qfConnRenamed(cfg.id, oldName)
    return redactConnection(merged)
  },
  /** 测试连接用：把掩码还原为真实口令（不落盘） */
  resolveSecrets(cfg: ConnectionConfig): ConnectionConfig {
    const stored = readJson<ConnectionConfig[]>(CONN_FILE, []).find(c => c.id === cfg.id)
    return openConnection(mergeSecrets(cfg, stored))
  },
  removeConnection(id: string): void {
    writeJson(CONN_FILE, readJson<ConnectionConfig[]>(CONN_FILE, []).filter(c => c.id !== id))
  },
  settings(): AppSettings {
    const raw = readJson<Partial<AppSettings>>(SETTINGS_FILE, {})
    // maxRows 语义迁移：旧版「单次截断 1000」→ 新版「总上限 100000、每批 1000 续取」。
    // 持久化 1000 且 rev<2 时迁移并落盘写 rev=2；手动改回 1000 后 rev=2 不再迁移。
    const mig = migrateMaxRows(raw)
    if (mig.migrated) {
      try { writeJson(SETTINGS_FILE, { ...raw, maxRows: mig.maxRows, maxRowsRev: mig.maxRowsRev }) }
      catch (e) { log.warn('store', e); /* 落盘失败下次启动再迁，本次先按迁移值生效 */ }
    }
    return {
      theme: 'dark', language: 'zh', pageSize: 100, autoComplete: true,
      showRowNumbers: true, minimizeToTray: true, notifyOnFailure: true,
      // 启动自动检查更新默认开启（更新清单地址内置，见 services/updater.ts）
      autoCheckUpdate: true,
      // 外观默认值：与 styles.css 的 :root 保持一致
      accent: 'auto', palette: 'pearl', uiFont: '', radius: 'default', density: 'default', uiScale: 1,
      fontSmoothing: true, selectStyle: 'soft', colorTabs: false, motion: true,
      // 编辑器字号：13px 起
      editorFontFamily: '"Consolas"', editorFontSize: 13,
      ...raw,
      // 迁移/钳制后的值覆盖 raw，避免旧 1000 或非法值漏回界面与适配器
      maxRows: mig.maxRows,
      maxRowsRev: mig.maxRowsRev
    }
  },
  saveSettings(s: AppSettings): void { writeJson(SETTINGS_FILE, s) },
  /** 历史日志：保留最近 300 条 */
  history(limit = HISTORY_MAX): HistoryEntry[] {
    const list = historyCache ?? readJson<HistoryEntry[]>(HISTORY_FILE, [])
    return list.slice(-Math.min(HISTORY_MAX, Math.max(1, limit))).reverse()
      .map(e => ({ ...e, sql: redactSecrets(e.sql || ''), error: e.error ? redactSecrets(e.error) : e.error }))
  },
  addHistory(e: HistoryEntry): void {
    // M1：内存追加 + 500ms 防抖落盘，每条查询不再同步重写整个 history.json
    if (!historyCache) historyCache = readJson<HistoryEntry[]>(HISTORY_FILE, [])
    // H8：历史落盘前脱敏（CREATE USER 口令、连接串口令等不进 history.json）
    historyCache.push({ ...e, sql: redactSecrets(e.sql || ''), error: e.error ? redactSecrets(e.error) : e.error })
    if (historyCache.length > HISTORY_MAX) historyCache = historyCache.slice(-HISTORY_MAX)
    if (!historyTimer) {
      historyTimer = setTimeout(() => {
        historyTimer = null
        try { if (historyCache) writeJson(HISTORY_FILE, historyCache) } catch (err) { log.warn('store', err) }
      }, 500)
      historyTimer.unref?.()
    }
  },
  clearHistory(): void {
    historyCache = []
    if (historyTimer) { clearTimeout(historyTimer); historyTimer = null }
    writeJson(HISTORY_FILE, [])
  },

  // ————————————————— 已保存的查询（「查询」对象 = 真实 .sql 文件） —————————————————
  /** 连接 + 库下的查询列表；按创建时间升序（与树里的顺序一致） */
  queries(connId: string, database: string): SavedQuery[] { return qfList(connId, database) },
  getQuery(id: string): SavedQuery | null { return qfGet(id) },
  /** 覆盖已有查询 / 新建查询（不带 id）；迁移后落到 <数据根>/queries/... 的 .sql 文件 */
  saveQuery(input: { id?: string; name: string; connId: string; database: string; sql: string; group?: string }): SavedQuery {
    return qfSave(input)
  },
  renameQuery(id: string, name: string): SavedQuery { return qfRename(id, name) },
  /** 「复制」：生成「原名 - 副本」，再复制则「- 副本 (2)」 */
  duplicateQuery(id: string): SavedQuery { return qfDuplicate(id) },
  removeQuery(id: string): void { qfRemove(id) },
  /** 连接被删除时一并清掉它名下的查询目录，避免留下孤儿 */
  removeQueriesOfConn(connId: string): void { qfRemoveConn(connId) },
  /** 在资源管理器里定位这条查询的 .sql 文件 */
  revealQuery(id: string): Promise<boolean> { return qfReveal(id) },
  /** 打开某连接 + 库的查询目录 */
  openQueryFolder(connId: string, database: string): Promise<boolean> { return qfOpenFolder(connId, database) },

  // ————————————————— 查询分组（「新建组 / 管理组」= 查询目录下的子文件夹） —————————————————
  /** 该连接 + 库下的组；按创建时间升序（ 树里组排在查询之前，排序由渲染层处理） */
  queryGroups(connId: string, database: string): QueryGroup[] { return qfGroups(connId, database) },
  /** 新建组：默认名，同库重名自动加序号 */
  newQueryGroup(connId: string, database: string, name?: string): QueryGroup {
    return qfNewGroup(connId, database, name)
  },
  /** 组改名：目录改名，组内查询自动跟着走 */
  renameQueryGroup(connId: string, database: string, from: string, name: string): QueryGroup {
    return qfRenameGroup(connId, database, from, name)
  },
  /**
   * 删除组。withQueries=true 时组内查询一并删除（返回被删查询的 id 让渲染层关掉标签），
   * 否则把组内查询提到库根目录（「删除组」不会静默毁数据）。
   */
  removeQueryGroup(connId: string, database: string, name: string, withQueries = false): string[] {
    return qfRemoveGroup(connId, database, name, withQueries)
  },
  /** 「管理组 → 移动到」：group 为空表示从组中排除 */
  moveQueryToGroup(id: string, group?: string): SavedQuery { return qfMove(id, group) },

  /** 数据生成配置（可复用） */
  generatorProfiles(): GeneratorProfile[] { return readJson<GeneratorProfile[]>(GENERATOR_FILE, []) },
  saveGeneratorProfile(p: GeneratorProfile): void {
    const list = readJson<GeneratorProfile[]>(GENERATOR_FILE, [])
    const idx = list.findIndex(x => x.id === p.id)
    if (idx >= 0) list[idx] = p; else list.push(p)
    writeJson(GENERATOR_FILE, list.slice(-100))
  },
  removeGeneratorProfile(id: string): void {
    writeJson(GENERATOR_FILE, readJson<GeneratorProfile[]>(GENERATOR_FILE, []).filter(x => x.id !== id))
  },

  /** 导入导出配置 */
  transferProfiles(): TransferProfile[] { return readJson<TransferProfile[]>(TRANSFER_FILE, []) },
  saveTransferProfile(p: TransferProfile): void {
    const list = readJson<TransferProfile[]>(TRANSFER_FILE, [])
    const i = list.findIndex(x => x.id === p.id)
    if (i >= 0) list[i] = p; else list.push(p)
    writeJson(TRANSFER_FILE, list.slice(-100))
  },
  removeTransferProfile(id: string): void {
    writeJson(TRANSFER_FILE, readJson<TransferProfile[]>(TRANSFER_FILE, []).filter(x => x.id !== id))
  },

  /** 表视图偏好（筛选/排序/页大小） */
  tablePref(key: string): TablePref | null {
    const all = readJson<Record<string, TablePref>>(PREFS_FILE, {})
    return all[key] || null
  },
  setTablePref(key: string, pref: TablePref): void {
    const all = readJson<Record<string, TablePref>>(PREFS_FILE, {})
    all[key] = pref
    // 控制体积：最多保留 300 张表
    const keys = Object.keys(all)
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete all[k]
    writeJson(PREFS_FILE, all)
  }
}
