/**
 * 数据库原始错误 → 一句「人话」+ 可操作建议
 *
 * 数据库返回的 1146 / 1064 / 208 这类错误码对专业用户友好，对普通用户等于没提示。
 * 这里按错误码（拿不到码时按错误文本）给出一句中文解释和 1～3 条排查建议，
 * 显示在错误面板的错误正文下方，原始错误仍然完整保留在上面。
 *
 * 返回的字符串都是 i18n 词条 key，由调用方用 t() 翻译。
 */

export type SqlHelp = { title: string; tips: string[] }

/** 各数据库的错误码解释（key 一律用字符串，避免 SQL Server 的数字码与 MySQL 撞号） */
const BY_CODE: Record<string, Record<string, SqlHelp>> = {
  mysql: {
    '1146': { title: '表不存在', tips: ['确认左侧选中的数据库是否正确', 'MySQL 在 Linux 上表名区分大小写，检查大小写', '报错文本里的库名/表名是 MySQL 生成的，不含反引号；以「出错语句」原文为准'] },
    '1049': { title: '数据库不存在或无访问权限', tips: ['检查连接配置里的默认数据库', '刷新侧栏确认库是否已被删除或改名'] },
    '1054': { title: '字段不存在', tips: ['检查 SELECT / WHERE 里的列名', '列名被改动过时请刷新表结构'] },
    '1064': { title: 'SQL 语法错误', tips: ['检查报错位置附近的引号、逗号与括号是否成对', '表名或列名是保留字时用反引号包起来'] },
    '1065': { title: '执行的语句为空', tips: ['编辑器里只有注释或空白时不会真正执行'] },
    '1062': { title: '违反唯一约束', tips: ['该值在主键或唯一索引里已存在', '改用 INSERT ... ON DUPLICATE KEY UPDATE，或换一个值'] },
    '1364': { title: '字段没有默认值', tips: ['表的该列是 NOT NULL 且无默认值，INSERT 时必须显式给值'] },
    '1451': { title: '被外键引用，无法删除或更新', tips: ['先删除引用它的子表记录，或调整外键的级联规则'] },
    '1452': { title: '外键约束失败', tips: ['写入的外键值在父表里不存在', '先插入父表记录，或检查两边的字段类型是否一致'] },
    '1045': { title: '用户名或密码错误', tips: ['打开连接属性重新输入密码', '确认该账号允许从当前主机登录'] },
    '1044': { title: '没有该数据库的访问权限', tips: ['让管理员授予该库的 SELECT 等权限'] },
    '1142': { title: '没有该表的操作权限', tips: ['当前账号缺少 SELECT / INSERT / UPDATE 权限'] },
    '1143': { title: '没有该列的权限', tips: ['当前账号对涉及的部分列没有权限'] },
    '2003': { title: '连不上数据库服务', tips: ['确认服务已启动、端口正确', '检查防火墙与安全组是否放通', '云数据库请确认白名单包含本机 IP'] },
    '2005': { title: '主机名解析失败', tips: ['检查主机地址是否拼写正确', '必要时改用 IP 或配置 hosts'] },
    '2013': { title: '查询过程中连接中断', tips: ['查询耗时过长被服务端断开，可调大超时或减少数据量'] },
    '1205': { title: '锁等待超时', tips: ['有其它事务正在锁着这些行，稍后重试或先提交/回滚那个事务'] },
    '1213': { title: '检测到死锁，事务已回滚', tips: ['把多个事务的加锁顺序统一，或缩短事务时长'] },
    '1267': { title: '排序规则冲突', tips: ['参与比较或拼接的两列使用了不同的字符集排序规则', '用 COLLATE 显式统一排序规则，或修改列/库的默认排序规则'] },
    '1271': { title: '排序规则冲突', tips: ['参与比较或拼接的两列使用了不同的字符集排序规则', '用 COLLATE 显式统一排序规则，或修改列/库的默认排序规则'] },
    '1305': { title: '函数或存储过程不存在', tips: ['自定义函数需要带库名前缀，或先切换到对应数据库'] }
  },
  mariadb: {},
  mssql: {
    '208': { title: '对象名无效', tips: ['表不存在或未加架构前缀：试试 dbo.表名', '确认当前连接的数据库是否正确'] },
    '207': { title: '列名无效', tips: ['检查列名拼写', '多表关联时给同名列加表别名前缀'] },
    '102': { title: 'SQL 语法错误', tips: ['检查报错位置附近的引号与关键字拼写'] },
    '156': { title: '关键字附近有语法错误', tips: ['检查是否用了保留字做列名，需要加 [方括号]'] },
    '2627': { title: '违反唯一约束', tips: ['主键或唯一索引里已有相同值'] },
    '2601': { title: '违反唯一索引', tips: ['唯一索引列出现重复值'] },
    '547': { title: '外键或 CHECK 约束冲突', tips: ['写入值在父表不存在，或删除的记录仍被引用'] },
    '4060': { title: '无法打开数据库', tips: ['库不存在，或当前账号无权访问', '确认连接里指定的默认数据库'] },
    '18456': { title: '登录失败', tips: ['用户名或密码错误', '若为 SQL 登录，确认实例已开启「SQL Server 和 Windows 身份验证模式」'] },
    '229': { title: '权限被拒绝', tips: ['当前账号对该对象缺少 SELECT / EXECUTE 等权限'] },
    '8152': { title: '字符串会被截断', tips: ['写入内容超过了列定义的长度，检查列长度或改用更大类型'] },
    '241': { title: '日期或数值转换失败', tips: ['检查写入的日期格式，或用 CONVERT 显式转换'] }
  },
  postgres: {
    '42P01': { title: '关系（表/视图）不存在', tips: ['确认表名与 search_path 下的 schema 是否正确', '需要时写成 schema.表名'] },
    '3F000': { title: 'schema 不存在', tips: ['检查 schema 名称，或先 CREATE SCHEMA'] },
    '42601': { title: 'SQL 语法错误', tips: ['PostgreSQL 的标识符区分大小写，混合大小写需要加双引号'] },
    '42703': { title: '列不存在', tips: ['检查列名大小写与拼写'] },
    '23505': { title: '违反唯一约束', tips: ['该值已存在于主键或唯一索引'] },
    '23503': { title: '外键约束失败', tips: ['引用的父表记录不存在，或仍被子表引用'] },
    '23502': { title: '非空列插入了空值', tips: ['给该列显式赋值，或调整表定义'] },
    '28P01': { title: '密码认证失败', tips: ['重新输入密码', '检查 pg_hba.conf 的认证方式'] },
    '42501': { title: '权限不足', tips: ['当前角色缺少该对象的操作权限'] }
  }
}

/** 拿不到数字错误码时，用错误文本兜底（MongoDB、驱动层异常等） */
const BY_TEXT: Array<[RegExp, SqlHelp]> = [
  [/ECONNREFUSED|connect ECONN|Cannot connect|failed to connect/i, BY_CODE.mysql['2003']],
  [/ETIMEDOUT|timeout expired|timed out/i, { title: '连接或查询超时', tips: ['检查网络与数据库负载', '数据量大时缩小查询范围'] }],
  [/Access denied|login failed|authentication failed/i, { title: '认证失败', tips: ['重新输入用户名与密码', '确认该账号允许从本机登录'] }],
  [/Invalid object name/i, BY_CODE.mssql['208']],
  [/Invalid column name/i, BY_CODE.mssql['207']],
  [/Violation of (UNIQUE|PRIMARY KEY) constraint|Cannot insert duplicate key/i, BY_CODE.mssql['2627']],
  [/conflicted with the (FOREIGN KEY|REFERENCE) constraint/i, BY_CODE.mssql['547']],
  [/no such table|no such column|does not exist|doesn't exist|不存在/i, { title: '对象不存在', tips: ['确认表/库名与所在数据库'] }],
  [/Illegal mix of collations|COLLATION.*IMPLICIT/i, BY_CODE.mysql['1267']],
  [/duplicate key|unique constraint|Duplicate entry/i, BY_CODE.mysql['1062']],
  [/syntax error/i, { title: 'SQL 语法错误', tips: ['检查报错位置附近的引号、括号与关键字'] }]
]

/** 没匹配到任何已知错误时的兜底解释：明确告诉用户这是数据库原文，不是程序异常 */
const FALLBACK: SqlHelp = {
  title: '数据库返回的原始错误',
  tips: ['上方是数据库服务返回的原文，程序未做改写', '可据此检查 SQL 语法、对象名与字段类型，或搜索错误码对应的官方说明']
}

/**
 * 从数据库错误文本里取出错误码（MySQL 1146 / SQL Server 208 / PG 42P01），拿不到返回空串。
 * 查询历史、错误标题等处需要用它把「失败」补成「失败 · 1146」。
 */
export function sqlErrorCode(msg?: string | null): string {
  if (!msg) return ''
  // 数字码：MySQL 开头、SQL Server 的 [Microsoft][ODBC ...] 后面
  const num = /^(?:\[[^\]]*\]\s*)*(\d{3,5})\b/.exec(msg)?.[1] || /\b(\d{3,5})\s*[-–:]/.exec(msg)?.[1]
  if (num) return num
  // PostgreSQL 的 SQLSTATE：只在确实是已知状态码时才认，避免把普通单词当码
  const state = /\b([0-9A-Z]{5})\b/.exec(msg)?.[1]
  return state && BY_CODE.postgres[state] ? state : ''
}

export function explainSqlError(msg: string, connType?: string): SqlHelp | null {
  if (!msg) return null
  const t = (connType || 'mysql') === 'mariadb' ? 'mysql' : (connType || 'mysql')
  const table = BY_CODE[t] || {}
  // 错误码一般出现在开头（`1146 - Table ...` / `[Microsoft][ODBC]... 208`）
  const code = /^(?:\[[^\]]*\]\s*)*(\d{3,5})\b/.exec(msg)?.[1] || /\b(\d{3,5})\s*[-–:]/.exec(msg)?.[1]
  if (code) {
    if (table[code]) return table[code]
    // MySQL 与 SQL Server 都用三位/四位数字码，别跨库借用别的库的解释
  }
  // PostgreSQL 的 SQLSTATE（字母数字混排）
  const state = /\b([0-9A-Z]{5})\b/.exec(msg)?.[1]
  if (state && BY_CODE.postgres[state]) return BY_CODE.postgres[state]
  for (const [re, help] of BY_TEXT) if (re.test(msg)) return help
  return FALLBACK
}
