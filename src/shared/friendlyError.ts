/**
 * friendlyError —— 全局错误人话化（UX-18 / UX-37）。
 *
 * 驱动层报错（ECONNREFUSED / Access denied / ER_xxx / 1146 …）此前在
 * toast、连接失败、备份日志等处原样透传。查询编辑器已有 sqlHelp 做中文
 * 解读，这里把同类规则抽成主/渲染进程共用的纯函数：
 *   summary：一句可读结论（按 lang 中/英）
 *   detail ：清洗后的原文（去 IPC 前缀），供「详情/复制」保留排查信息
 *   kind   ：机器可判的分类（测试连接据此区分超时/拒绝/认证）
 *
 * 未知错误不硬编：known=false，summary=原文（已是中文的业务提示原样保留）。
 */
import { tr, type Lang } from './i18n'

export type FriendlyKind =
  | 'refused' | 'timeout' | 'dns' | 'reset' | 'auth' | 'permission'
  | 'unknown-db' | 'no-table' | 'no-column' | 'duplicate' | 'syntax'
  | 'foreign-key' | 'lock' | 'tls' | 'disk' | 'file-permission'
  | 'file-not-found' | 'cancelled' | 'unknown'

export interface FriendlyError {
  kind: FriendlyKind
  /** 一句结论（当前语言） */
  summary: string
  /** 原文（清洗后）；与 summary 相同表示没有额外原文 */
  detail: string
  /** 是否命中已知驱动/系统错误规则 */
  known: boolean
}

/** 测试连接统一超时（UX-37：3s 硬超时误报 → 10s，可取消） */
export const TEST_CONNECTION_TIMEOUT_MS = 10_000

const RULES: Array<{ kind: FriendlyKind; re: RegExp; zh: string; en: string }> = [
  { kind: 'cancelled', re: /已取消|已停止|operation cancell?ed|query (?:was )?interrupted|ER_QUERY_INTERRUPTED|aborted by user/i, zh: '操作已取消', en: 'Operation cancelled' },
  { kind: 'refused', re: /ECONNREFUSED|connect ECONN|connection refused|actively refused|Cannot connect|failed to connect|server selection timed out.*ECONNREFUSED/i, zh: '连不上数据库服务：连接被拒绝，请确认服务已启动、主机与端口正确', en: 'Cannot reach the database: connection refused — check the service is running and host/port are correct' },
  { kind: 'dns', re: /ENOTFOUND|EAI_AGAIN|getaddrinfo|name or service not known|no such host|unknown host/i, zh: '主机名解析失败：请检查主机地址拼写，或改用 IP', en: 'Host name resolution failed: check the host address or use an IP' },
  { kind: 'timeout', re: /ETIMEDOUT|timed? ?out|timeout expired|connection timeout|connect timeout|server selection timed out|i\/o timeout|deadline exceeded/i, zh: '连接或查询超时：服务器无响应，请检查网络、防火墙与数据库负载', en: 'Connection or query timed out: server not responding — check network, firewall and load' },
  { kind: 'reset', re: /ECONNRESET|EPIPE|connection (?:was )?(?:closed|lost|reset|terminated)|socket hang up|broken pipe|gone away|lost connection/i, zh: '连接已中断：服务器关闭了连接，请重新连接后重试', en: 'Connection interrupted: the server closed it — reconnect and retry' },
  { kind: 'auth', re: /Access denied|1045\b|ER_ACCESS_DENIED|login failed|18456\b|authentication failed|password authentication failed|28P01|NOAUTH|WRONGPASS|invalid password|bad auth|auth(?:entication)? (?:failed|error)/i, zh: '认证失败：用户名或密码错误，或该账号不允许从当前主机登录', en: 'Authentication failed: wrong user/password, or this account may not log in from here' },
  { kind: 'permission', re: /1142\b|1143\b|1044\b|42501|permission denied for|privilege|not authorized|insufficient privilege|command denied/i, zh: '权限不足：当前账号没有执行该操作的权限', en: 'Permission denied: this account lacks the required privilege' },
  { kind: 'unknown-db', re: /1049\b|Unknown database|4060\b|cannot open database|database .* does not exist|3D000/i, zh: '数据库不存在或无访问权限：请检查默认数据库与账号权限', en: 'Database does not exist or is not accessible: check the default database and privileges' },
  { kind: 'no-table', re: /1146\b|Table .* doesn't exist|no such table|42P01|Invalid object name|relation .* does not exist|collection .* not found/i, zh: '表/对象不存在：请确认选中的数据库与对象名（注意大小写）', en: 'Table/object does not exist: check the selected database and object name (case-sensitive)' },
  { kind: 'no-column', re: /1054\b|Unknown column|no such column|42703|Invalid column name|column .* does not exist/i, zh: '字段不存在：请检查列名，或刷新表结构后再试', en: 'Column does not exist: check the column name or refresh the table structure' },
  { kind: 'duplicate', re: /1062\b|Duplicate entry|duplicate key|unique constraint|23505|2627\b|2601\b|Violation of (?:UNIQUE|PRIMARY KEY)/i, zh: '违反唯一约束：该值已存在于主键或唯一索引', en: 'Unique constraint violated: the value already exists' },
  { kind: 'foreign-key', re: /1451\b|1452\b|foreign key constraint|23503|conflicted with the (?:FOREIGN KEY|REFERENCE) constraint/i, zh: '外键约束失败：引用的记录不存在，或仍被其它记录引用', en: 'Foreign key constraint failed: referenced row missing or still referenced' },
  { kind: 'lock', re: /1205\b|1213\b|lock wait timeout|deadlock|database is locked|SQLITE_BUSY/i, zh: '锁等待超时或死锁：有其它事务占用这些行，稍后重试', en: 'Lock wait timeout or deadlock: another transaction holds these rows — retry later' },
  { kind: 'syntax', re: /1064\b|42601|syntax error|You have an error in your SQL syntax|Incorrect syntax/i, zh: 'SQL 语法错误：请检查报错位置附近的引号、逗号与括号', en: 'SQL syntax error: check quotes, commas and brackets near the reported position' },
  { kind: 'tls', re: /certificate|self[- ]signed|SSL|TLS handshake|unable to verify|DEPTH_ZERO|CERT_/i, zh: 'TLS/证书校验失败：请检查证书，或在连接设置里调整证书验证', en: 'TLS/certificate verification failed: check certificates or adjust verification in connection settings' },
  { kind: 'disk', re: /ENOSPC|no space left|disk (?:is )?full|not enough space/i, zh: '磁盘空间不足：请清理空间后重试', en: 'Disk full: free up space and retry' },
  { kind: 'file-permission', re: /EACCES|EPERM|permission denied|access is denied/i, zh: '文件权限不足：目标位置不可写，请换一个目录或检查权限', en: 'File permission denied: the target location is not writable' },
  { kind: 'file-not-found', re: /ENOENT|no such file|file not found|cannot find the (?:file|path)/i, zh: '文件不存在：请确认路径正确，或文件未被移动/删除', en: 'File not found: check the path, or whether the file was moved/deleted' }
]

/** 去掉 IPC / Error 包装前缀，留下数据库原话 */
export function cleanRawError(raw: unknown): string {
  return String((raw as any)?.message ?? raw ?? '')
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

export function friendlyError(raw: unknown, lang: Lang = 'zh'): FriendlyError {
  const decoded = tr(lang, cleanRawError(raw))
  const detail = cleanRawError(decoded)
  if (!detail) {
    return { kind: 'unknown', summary: lang === 'en' ? 'Unknown error' : '未知错误', detail: '', known: false }
  }
  for (const rule of RULES) {
    if (rule.re.test(detail)) {
      return { kind: rule.kind, summary: lang === 'en' ? rule.en : rule.zh, detail, known: true }
    }
  }
  return { kind: 'unknown', summary: detail, detail, known: false }
}

/**
 * toast 文案收敛：调用方常拼「备份失败：{驱动原文}」。
 * 命中已知错误时保留业务前缀、把原文换成一句结论，原文进 detail；
 * 未命中（中文业务提示等）原样返回、detail 为空。
 */
export function friendlyToastText(text: string, lang: Lang = 'zh'): { text: string; detail?: string; kind: FriendlyKind } {
  const decoded = tr(lang, String(text ?? ''))
  const whole = friendlyError(decoded, lang)
  if (!whole.known) return { text: decoded, kind: 'unknown' }
  // 「前缀：原文」——前缀短且不含驱动原文时保留（如 备份失败 / 连接失败 / Failed to load）
  const m = /^([^:：\n]{1,24})[:：]\s*([\s\S]+)$/.exec(decoded)
  if (m && friendlyError(m[2], lang).known && !friendlyError(m[1], lang).known) {
    const sep = lang === 'en' ? ': ' : '：'
    return { text: `${m[1]}${sep}${whole.summary}`, detail: whole.detail, kind: whole.kind }
  }
  return { text: whole.summary, detail: whole.detail !== whole.summary ? whole.detail : undefined, kind: whole.kind }
}

/** 测试连接失败分类（UX-37：区分超时/拒绝/认证/解析/TLS） */
export type ConnectionErrorClass = 'timeout' | 'refused' | 'auth' | 'dns' | 'tls' | 'unknown'
export function classifyConnectionError(raw: unknown): ConnectionErrorClass {
  const { kind } = friendlyError(raw, 'zh')
  if (kind === 'timeout' || kind === 'refused' || kind === 'auth' || kind === 'dns' || kind === 'tls') return kind
  if (kind === 'reset') return 'refused'
  return 'unknown'
}

/** 测试连接结果一句结论（双语由调用方语言决定；原文另行保留） */
export function connectionTestSummary(raw: unknown, lang: Lang = 'zh'): string {
  const cls = classifyConnectionError(raw)
  const secs = Math.round(TEST_CONNECTION_TIMEOUT_MS / 1000)
  const map: Record<ConnectionErrorClass, { zh: string; en: string }> = {
    timeout: { zh: `连接超时（${secs} 秒）：服务器无响应，请检查地址/端口、防火墙与白名单`, en: `Connection timed out (${secs}s): server not responding — check host/port, firewall and allowlist` },
    refused: { zh: '连接被拒绝：服务未启动，或主机/端口不正确', en: 'Connection refused: service not running, or wrong host/port' },
    auth: { zh: '认证失败：用户名或密码错误，或账号不允许从当前主机登录', en: 'Authentication failed: wrong user/password, or login not allowed from here' },
    dns: { zh: '主机名解析失败：请检查主机地址拼写', en: 'Host name resolution failed: check the host address' },
    tls: { zh: 'TLS/证书校验失败：请检查证书设置', en: 'TLS/certificate verification failed: check certificate settings' },
    unknown: { zh: friendlyError(raw, 'zh').summary, en: friendlyError(raw, 'en').summary }
  }
  return lang === 'en' ? map[cls].en : map[cls].zh
}

/**
 * 备份/还原信息日志中文化（UX-18）：主进程新日志走 bi() 双语编码，
 * 这里同时兜底旧的英文 [BAK]/[Msg] 行，显示时按当前语言呈现。
 * 对象名/路径/错误原文保留不译。
 */
export function localizeBackupLog(line: string, lang: Lang = 'zh'): string {
  const decoded = tr(lang, String(line ?? ''))
  if (lang === 'en') return decoded
  const rules: Array<[RegExp, string]> = [
    [/^\[BAK\] Backup schema (.+) start$/, '[备份] 开始备份数据库 $1'],
    [/^\[BAK\] Physical backup (.+) start$/, '[备份] 开始物理备份 $1'],
    [/^\[BAK\] Getting tables$/, '[备份] 正在读取表'],
    [/^\[BAK\] Getting views$/, '[备份] 正在读取视图'],
    [/^\[BAK\] Getting functions$/, '[备份] 正在读取函数/存储过程'],
    [/^\[BAK\] Getting events$/, '[备份] 正在读取事件'],
    [/^\[BAK\] Getting triggers$/, '[备份] 正在读取触发器'],
    [/^\[BAK\] Resume$/, '[备份] 已继续'],
    [/^\[BAK\] Stop by user$/, '[备份] 已被用户停止'],
    [/^\[BAK\] Finished successfully$/, '[备份] 备份完成'],
    [/^\[BAK\] Start to back up collection `(.+)`$/, '[备份] 开始备份集合 `$1`'],
    [/^\[BAK\] Get collection data for `(.+)`$/, '[备份] 正在读取集合 `$1` 的数据'],
    [/^\[BAK\] Start to back up table `(.+)`$/, '[备份] 开始备份表 `$1`'],
    [/^\[BAK\] Get table data for `(.+)`$/, '[备份] 正在读取表 `$1` 的数据'],
    [/^\[BAK\] Start to back up view `(.+)`$/, '[备份] 开始备份视图 `$1`'],
    [/^\[BAK\] Start to back up (?:function|procedure) `(.+)`$/, '[备份] 开始备份函数/存储过程 `$1`'],
    [/^\[BAK\] Start to back up event `(.+)`$/, '[备份] 开始备份事件 `$1`'],
    [/^\[BAK\] Start to back up trigger `(.+)`$/, '[备份] 开始备份触发器 `$1`'],
    [/^\[BAK\] Fail to get view `(.+)`: ([\s\S]+)$/, '[备份] 读取视图 `$1` 失败：$2'],
    [/^\[BAK\] Fail to get (?:function|procedure) `(.+)`: ([\s\S]+)$/, '[备份] 读取函数/存储过程 `$1` 失败：$2'],
    [/^\[BAK\] Fail to get event `(.+)`: ([\s\S]+)$/, '[备份] 读取事件 `$1` 失败：$2'],
    [/^\[BAK\] Fail to get trigger `(.+)`: ([\s\S]+)$/, '[备份] 读取触发器 `$1` 失败：$2'],
    [/^\[Msg\] Decompressing backup file\.\.\.$/, '[还原] 正在解压备份文件…'],
    [/^\[Msg\] Stop by user$/, '[还原] 已被用户停止'],
    [/^\[Msg\] Finished successfully$/, '[还原] 还原完成'],
    [/^\[Msg\] Dropping existing objects for overwrite\.\.\.$/, '[还原] 正在删除已有对象以覆盖…'],
    [/^\[Msg\] Emptying existing tables\.\.\.$/, '[还原] 正在清空已有表…'],
    [/^\[Msg\] Creating objects\.\.\.$/, '[还原] 正在创建对象…'],
    [/^\[Msg\] Restoring data\.\.\.$/, '[还原] 正在还原数据…'],
    [/^\[Msg\] (?:Table|View|Function|Event|Collection) dropped: (.+)$/, '[还原] 已删除对象：$1'],
    [/^\[Msg\] (?:Table|View|Function|Event|Collection) created: (.+)$/, '[还原] 已创建对象：$1'],
    [/^\[Msg\] Data restored: (.+)$/, '[还原] 数据已还原：$1'],
    [/^\[Msg\] Skip USE in script: ([\s\S]+)$/, '[还原] 跳过脚本中的 USE：$1'],
    [/^\[ERR\] Skip table (.+?): ([\s\S]+)$/, '[错误] 跳过表 $1：$2'],
    [/^\[BAK\] /, '[备份] '],
    [/^\[Msg\] /, '[还原] '],
    [/^\[ERR\] /, '[错误] ']
  ]
  for (const [re, rep] of rules) if (re.test(decoded)) return decoded.replace(re, rep)
  return decoded
}
