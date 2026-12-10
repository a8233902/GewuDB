/**
 * MySQL DDL 版式规范化。
 *
 * `SHOW CREATE TABLE` 返回的是 MySQL 自己的排版，而 Navicat 的「转储 SQL 文件」
 * 会把它重排成自己的一套固定版式。两者语义完全一致，只是写法不同：
 *
 *   MySQL                                    Navicat
 *   CREATE TABLE `t` (                       CREATE TABLE `t`  (        ← 双空格
 *   `name` varchar(255) DEFAULT NULL ...     `name` varchar(255) CHARACTER SET utf8mb4
 *                                              COLLATE utf8mb4_general_ci NULL DEFAULT NULL ...
 *   UNIQUE KEY `u` (`id`)                    UNIQUE INDEX `u`(`id`) USING BTREE
 *   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4  ) ENGINE = InnoDB CHARACTER SET = utf8mb4
 *                                              COLLATE = utf8mb4_general_ci ...
 *
 * 这里只做**等价改写**：所有转换都不改变语义（显式写出等于表默认的字符集/排序规则、
 * 显式 NULL、显式 USING BTREE 都是合法且等价的）。任何无法确定的结构
 * （分区表、生成列、CHECK 等）一律原样返回，宁可排版不一致也不弄坏可重放性。
 */

/** 有字符集/排序规则的文本类型 */
const TEXT_TYPES = new Set([
  'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set'
])

/** 数值类型：Navicat 给参数加空格（decimal(18, 2)）、默认值不加引号（DEFAULT 1） */
const NUMERIC_TYPES = new Set([
  'bit', 'tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint',
  'decimal', 'numeric', 'dec', 'float', 'double', 'real'
])

/** 列定义里出现即表示「类型部分结束」的关键字 */
const ATTR_KEYWORDS = new Set([
  'NOT', 'NULL', 'DEFAULT', 'AUTO_INCREMENT', 'COMMENT', 'CHARACTER', 'CHARSET', 'COLLATE',
  'ON', 'GENERATED', 'AS', 'VIRTUAL', 'STORED', 'SRID', 'COLUMN_FORMAT', 'STORAGE',
  'INVISIBLE', 'VISIBLE', 'CHECK', 'REFERENCES', 'UNIQUE', 'PRIMARY', 'KEY'
])

/** 按空白切词，但保留引号内（'..'、".."、`..`）的空格 */
function tokenize(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === '\\') { cur += s[++i] ?? ''; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = '' }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** 类型名（去掉参数、unsigned 等修饰） */
function bareType(typeText: string): string {
  return String(typeText).trim().toLowerCase().replace(/\(.*$/, '')
}

/** 重建一列的定义（Navicat 的属性顺序：类型 → 字符集 → 排序规则 → 可空 → 默认 → 自增 → ON UPDATE → 注释 → 其它） */
function formatColumnLine(line: string, tableCharset: string, tableCollation: string): string {
  const m = line.match(/^\s*`((?:[^`]|``)+)`\s*([\s\S]*)$/)
  if (!m) return line
  const name = m[1]
  const rest = m[2].replace(/,\s*$/, '').trim()
  const toks = tokenize(rest)
  if (!toks.length) return line

  // 类型部分：关键词之前的连续 token（容纳 int(10) unsigned / double(10,2) 这类写法）
  let i = 0
  const typeToks: string[] = []
  while (i < toks.length && !ATTR_KEYWORDS.has(toks[i].toUpperCase())) typeToks.push(toks[i++])
  if (!typeToks.length) return line

  let charset = ''
  let collate = ''
  let nullClause = ''
  let def = ''
  let autoInc = false
  let onUpdate = ''
  let comment = ''
  const others: string[] = []

  while (i < toks.length) {
    const up = toks[i].toUpperCase()
    if (up === 'CHARACTER' && (toks[i + 1] || '').toUpperCase() === 'SET') {
      charset = toks[i + 2] || ''
      i += 3
      continue
    }
    if (up === 'CHARSET') {
      charset = toks[i + 1] || ''
      i += 2
      continue
    }
    if (up === 'COLLATE') {
      collate = toks[i + 1] || ''
      i += 2
      continue
    }
    if (up === 'NOT' && (toks[i + 1] || '').toUpperCase() === 'NULL') {
      nullClause = 'NOT NULL'
      i += 2
      continue
    }
    if (up === 'NULL') {
      nullClause = 'NULL'
      i++
      continue
    }
    if (up === 'DEFAULT') {
      def = `DEFAULT ${toks[i + 1] ?? ''}`.trim()
      i += 2
      continue
    }
    if (up === 'AUTO_INCREMENT') {
      autoInc = true
      i++
      continue
    }
    if (up === 'ON' && (toks[i + 1] || '').toUpperCase() === 'UPDATE') {
      onUpdate = `ON UPDATE ${toks[i + 2] ?? ''}`.trim()
      i += 3
      continue
    }
    if (up === 'COMMENT') {
      comment = `COMMENT ${toks[i + 1] ?? ''}`.trim()
      i += 2
      continue
    }
    others.push(toks[i++])
  }

  // MySQL 不写 NOT NULL 就是可空，Navicat 会显式写出来
  if (!nullClause) nullClause = 'NULL'

  // 文本列：SHOW CREATE TABLE 只在「与表默认不同」时才写字符集，Navicat 一律写出来
  const typeName = bareType(typeToks[0] || '')
  if (!charset && !collate && TEXT_TYPES.has(typeName) && tableCharset) {
    charset = tableCharset
    if (tableCollation) collate = tableCollation
  }

  // 数值类型：Navicat 写 decimal(18, 2)（括号内逗号后带空格），默认值也去掉引号
  let typeText = typeToks.join(' ')
  if (NUMERIC_TYPES.has(typeName)) {
    typeText = typeText.replace(/\(([^()]*)\)/, (_m, inner: string) => `(${inner.replace(/\s*,\s*/g, ', ')})`)
    const mm = def.match(/^DEFAULT\s*'([^']*)'$/)
    if (mm) def = `DEFAULT ${mm[1]}`
  }

  const parts: string[] = [typeText]
  if (charset) parts.push(`CHARACTER SET ${charset}`)
  if (collate) parts.push(`COLLATE ${collate}`)
  if (nullClause) parts.push(nullClause)
  if (def) parts.push(def)
  if (autoInc) parts.push('AUTO_INCREMENT')
  if (onUpdate) parts.push(onUpdate)
  if (comment) parts.push(comment)
  parts.push(...others)

  return `  \`${name}\` ${parts.join(' ')}${line.trimEnd().endsWith(',') ? ',' : ''}`
}

/** 重建索引/主键行（统一成 Navicat 的 UNIQUE INDEX / INDEX + USING BTREE 写法） */
function formatKeyLine(line: string): string {
  const trimmed = line.trimEnd()
  const comma = trimmed.endsWith(',') ? ',' : ''
  let body = trimmed.replace(/,$/, '').trim()
  if (/^CONSTRAINT\b/i.test(body)) return line  // 外键/CHECK 原样保留

  const hasBtree = /\bUSING\s+BTREE\b/i.test(body)
  const m = body.match(/^(PRIMARY\s+KEY|UNIQUE\s+KEY|UNIQUE\s+INDEX|FULLTEXT\s+KEY|FULLTEXT\s+INDEX|SPATIAL\s+KEY|SPATIAL\s+INDEX|KEY|INDEX)\s*([\s\S]*)$/i)
  if (!m) return line
  const KIND: Record<string, string> = {
    'PRIMARY KEY': 'PRIMARY KEY',
    'UNIQUE KEY': 'UNIQUE INDEX', 'UNIQUE INDEX': 'UNIQUE INDEX',
    KEY: 'INDEX', INDEX: 'INDEX',
    'FULLTEXT KEY': 'FULLTEXT INDEX', 'FULLTEXT INDEX': 'FULLTEXT INDEX',
    'SPATIAL KEY': 'SPATIAL INDEX', 'SPATIAL INDEX': 'SPATIAL INDEX'
  }
  const kind = KIND[m[1].toUpperCase().replace(/\s+/g, ' ')] || m[1]
  let rest = m[2].trim()

  // 名称与括号之间不留空格：`n`(`a`,`b`)
  rest = rest.replace(/^(`(?:[^`]|``)+`)\s+\(/, '$1(')
  if (/\bUSING\s+BTREE\b/i.test(rest)) rest = rest.replace(/\s*\bUSING\s+BTREE\b\s*/i, ' USING BTREE').trim()

  const isFullOrSpatial = /^(FULLTEXT|SPATIAL)/.test(kind)
  const needBtree = !isFullOrSpatial && !hasBtree
  body = `${kind} ${rest}`.trim()
  if (needBtree) body = `${body} USING BTREE`
  return `  ${body}${comma}`
}

/** 是否含自增列（决定要不要补 AUTO_INCREMENT = … 表选项） */
function hasAutoIncColumn(lines: string[]): boolean {
  return lines.some(l => /^\s*`/.test(l) && /\bAUTO_INCREMENT\b/i.test(l))
}

/** 解析 `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ...` 这段表选项 */
function parseOptions(text: string): { key: string; value: string }[] {
  const opts: { key: string; value: string }[] = []
  let i = 0
  const isSpace = (c: string) => /\s/.test(c)
  while (i < text.length) {
    while (i < text.length && (isSpace(text[i]) || text[i] === ',')) i++
    let key = ''
    while (i < text.length && /[A-Za-z_]/.test(text[i])) key += text[i++]
    if (!key) { i++; continue }
    while (i < text.length && isSpace(text[i])) i++
    // DEFAULT CHARSET= / DEFAULT CHARACTER SET=
    if (key.toUpperCase() === 'DEFAULT') {
      let w = ''
      while (i < text.length && /[A-Za-z_]/.test(text[i])) w += text[i++]
      if (/^CHARSET$/i.test(w) || /^CHARACTER$/i.test(w)) {
        if (/^CHARACTER$/i.test(w)) {
          while (i < text.length && isSpace(text[i])) i++
          while (i < text.length && /[A-Za-z_]/.test(text[i])) i++ // 跳过 SET
        }
        key = 'CHARSET'
      } else if (w) {
        key = `${key} ${w}`
      }
      while (i < text.length && isSpace(text[i])) i++
    }
    if (text[i] === '=') i++
    while (i < text.length && isSpace(text[i])) i++
    let value = ''
    if (text[i] === "'" || text[i] === '"') {
      const q = text[i]
      value += text[i++]
      while (i < text.length) {
        const ch = text[i++]
        value += ch
        if (ch === '\\') { value += text[i++] ?? ''; continue }
        if (ch === q) break
      }
    } else {
      while (i < text.length && !isSpace(text[i])) value += text[i++]
    }
    opts.push({ key: key.toUpperCase(), value: value.replace(/;+$/, '') })
  }
  return opts
}

/**
 * 把 MySQL 的 `SHOW CREATE TABLE` 输出排成 Navicat 版式。
 * 返回的字符串**不带**结尾分号（调用方统一补 `;`）。
 */
export function formatMySqlDdl(ddl: string, tableCharset = '', tableCollation = ''): string {
  const src = String(ddl || '')
  if (!/^\s*CREATE\s+TABLE\b/i.test(src)) return src
  // 分区表的选项后面还有 PARTITION BY … 结构，保守起见不动
  if (/\bPARTITION\s+BY\b/i.test(src)) return src
  // 生成列 / CHECK 的表达式可能跨行，排版收益低风险高，原样返回
  if (/\bGENERATED\s+ALWAYS\b/i.test(src) || /\bCHECK\s*\(/i.test(src)) return src

  const openIdx = src.indexOf('(')
  const closeIdx = src.lastIndexOf('\n)')
  if (openIdx < 0 || closeIdx < 0 || closeIdx < openIdx) return src

  // 表头：`CREATE TABLE \`t\` (` → `CREATE TABLE \`t\`  (`（Navicat 是两个空格）
  const head = src.slice(0, openIdx).replace(/\s+$/, '')
  const header = `${head}  (`

  const bodyRaw = src.slice(openIdx + 1, closeIdx)
  const footerRaw = src.slice(closeIdx + 2)

  const bodyLines = bodyRaw
    .split('\n')
    .map(l => l.trimEnd())
    .filter(l => l.trim().length > 0)
    .map(l => (/^\s*`/.test(l) ? formatColumnLine(l, tableCharset, tableCollation) : formatKeyLine(l)))

  // 表选项
  let footer = ''
  const opts = parseOptions(footerRaw)
  if (opts.length) {
    const pick = (k: string) => opts.find(o => o.key === k)?.value.replace(/^['"]|['"]$/g, '') || ''
    const order = ['ENGINE', 'AUTO_INCREMENT', 'CHARSET', 'COLLATE', 'COMMENT', 'ROW_FORMAT']
    const rendered: string[] = []
    const known = new Set(order)
    const engine = pick('ENGINE')
    if (engine) rendered.push(`ENGINE = ${engine}`)
    // MySQL 在自增计数器为 1 时不写 AUTO_INCREMENT 选项，Navicat 一律写出来
    const autoInc = pick('AUTO_INCREMENT') || (hasAutoIncColumn(bodyLines) ? '1' : '')
    if (autoInc) rendered.push(`AUTO_INCREMENT = ${autoInc}`)
    const charset = pick('CHARSET') || tableCharset
    if (charset) rendered.push(`CHARACTER SET = ${charset}`)
    const collation = pick('COLLATE') || tableCollation
    if (collation) rendered.push(`COLLATE = ${collation}`)
    const commentOpt = opts.find(o => o.key === 'COMMENT')
    if (commentOpt) rendered.push(`COMMENT = ${commentOpt.value}`)
    const rowFormat = pick('ROW_FORMAT')
    // MySQL 给的是全大写（DYNAMIC / COMPACT），Navicat 写首字母大写（Dynamic）
    if (rowFormat) rendered.push(`ROW_FORMAT = ${rowFormat.charAt(0).toUpperCase()}${rowFormat.slice(1).toLowerCase()}`)
    // 其余选项（PACK_KEYS / STATS_* / KEY_BLOCK_SIZE …）原样保留
    for (const o of opts) {
      if (!known.has(o.key)) rendered.push(`${o.key} = ${o.value}`)
    }
    footer = `) ${rendered.join(' ')}`
  } else {
    footer = ')'
  }

  return [header, ...bodyLines, footer].join('\n')
}

/** Navicat 把服务端版本写成数字（5.7.44 → 50744），这里跟着对齐 */
export function numericVersion(v: string): string {
  const m = String(v || '').match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return String(v || '')
  return String(Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]))
}

/**
 * 去掉 `DEFINER=`user`@`host`` 子句。
 * Navicat 转储视图/函数/存储过程/触发器时都不写 DEFINER，这样脚本换账号也能重放
 * （否则还原时报「The user specified as a definer does not exist」）。
 */
export function stripDefiner(ddl: string): string {
  return String(ddl || '').replace(
    /\bDEFINER\s*=\s*(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|\S+?)(?:@(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|[^\s(]+))?\s*/gi,
    ''
  )
}

/**
 * 函数 / 存储过程的转储正文，对齐 Navicat 版式：
 *
 *   CREATE DEFINER=`root`@`%` FUNCTION `f`(x INT) RETURNS int(11)      ← SHOW CREATE 原文
 *       DETERMINISTIC
 *
 *   CREATE FUNCTION `f`(x INT)          ← Navicat：去 DEFINER，RETURNS/特性各占一行
 *    RETURNS int(11)
 *     DETERMINISTIC
 */
export function routineCreate(def: string): string {
  let s = stripDefiner(String(def || '').trim().replace(/;\s*$/, '')).trim()
  s = s.replace(/\s+RETURNS\s+/i, '\n RETURNS ')
  s = s.replace(/\n\s*(NOT\s+DETERMINISTIC|DETERMINISTIC|CONTAINS\s+SQL|NO\s+SQL|READS\s+SQL\s+DATA|MODIFIES\s+SQL\s+DATA)\b/gi, '\n  $1')
  s = s.replace(/\n\s*RETURN\s+/i, '\nRETURN ')
  return s
}

/**
 * 触发器的转储正文。`SHOW CREATE TRIGGER` 返回的是原始 `CREATE ... TRIGGER` 语句，
 * Navicat 同样原样输出（只去 DEFINER），BEFORE/AFTER、ON 表名、FOR EACH ROW 都由服务端给出。
 */
export function triggerCreate(def: string): string {
  return stripDefiner(String(def || '').trim().replace(/;\s*$/, '')).trim()
}

/**
 * MySQL 视图的转储写法，对齐 Navicat：
 *
 *   DROP VIEW IF EXISTS `v_dept`;
 *   CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v_dept` AS select ...
 *
 * 正文直接取 `SHOW CREATE VIEW` 的原文（Navicat 对视图也是原样输出，不重排 DDL、
 * 不改 DEFINER、不补字符集）。唯一的改写是把 `CREATE OR REPLACE` 降成 `CREATE`：
 * 脚本里已经先 DROP 了，重放时不需要 OR REPLACE，而 Navicat 也不会写 OR REPLACE。
 */
export function mysqlViewCreate(def: string): string {
  const s = String(def || '').trim().replace(/;\s*$/, '')
  return s
    .replace(/^CREATE\s+(?:OR\s+REPLACE\s+)?(?=(?:ALGORITHM|DEFINER|SQL|VIEW)\b)/i, 'CREATE ')
    // Navicat 在等号两边加空格：ALGORITHM = UNDEFINED
    .replace(/\b(ALGORITHM|SQL\s+SECURITY|DEFINER)\s*=\s*/gi, (_m, k: string) => `${k.toUpperCase().replace(/\s+/g, ' ')} = `)
}

