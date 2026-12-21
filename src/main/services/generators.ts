import { log } from './log'
import type { ColumnMeta, DbType, ForeignKeyMeta, GeneratorConfig, GeneratorType } from '../../shared/types'
import { quoteIdent, type BaseAdapter } from '../db/base'
import { bi } from '../../shared/i18n'
import { effectiveSequenceMin } from '../../shared/generator-meta'

/**
 * 数据生成器引擎。
 * 纯函数实现，不依赖数据库；外键取值由调用方预先查好后通过 context 传入。
 */

export interface GenContext {
  /** 外键候选值：key = `表.列` */
  refs: Map<string, any[]>
  /** 序列当前值：key = 列名 */
  cursors: Map<string, number>
  /** 已生成值的去重集合：key = 列名 */
  seen: Map<string, Set<string>>
}

export function createContext(): GenContext {
  return { refs: new Map(), cursors: new Map(), seen: new Map() }
}

// ————————————————— 数据池 —————————————————

const SURNAMES = '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳'
const GIVEN = '伟芳娜秀英敏静丽强磊军洋勇艳杰娟涛明超秀霞平刚桂英建国文静晓明志强海燕春梅'
const CITIES = ['北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '西安', '南京', '苏州', '天津', '重庆', '长沙', '青岛', '厦门', '郑州', '合肥', '福州', '济南', '宁波']
const PROVINCES = ['北京市', '上海市', '广东省', '浙江省', '江苏省', '四川省', '湖北省', '陕西省', '山东省', '福建省']
const STREETS = ['中山路', '人民路', '解放路', '建设大道', '高新一路', '科技二路', '文化街', '长江路', '和平大街', '迎宾大道']
const COMPANIES = ['云启', '繁星', '蓝鲸', '锐思', '智远', '同辉', '恒达', '万联', '启元', '博文', '嘉禾', '星辰']
const COMPANY_SUFFIX = ['科技有限公司', '信息技术有限公司', '网络科技股份有限公司', '数据服务有限公司', '软件有限公司']
const DEPARTMENTS = ['研发部', '产品部', '测试部', '运维部', '市场部', '销售部', '人力资源部', '财务部', '客户成功部', '设计部']
const JOBS = ['后端工程师', '前端工程师', '数据工程师', '测试工程师', '产品经理', '项目经理', '运维工程师', 'UI 设计师', '数据分析师', '解决方案顾问']
const PRODUCTS = ['智能网关', '数据中台', '可视化大屏', '边缘计算盒', '云存储节点', '安全审计系统', '日志采集器', '监控探针', '报表引擎', '调度中心']
const CATEGORIES = ['硬件', '软件', '服务', '配件', '耗材', '解决方案']
const COLORS = ['黑色', '白色', '银色', '深空灰', '午夜蓝', '玫瑰金', '星光色', '墨绿色', '珊瑚红', '极光紫']
const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL']
const WEIGHTS = ['100g', '250g', '500g', '1kg', '2kg', '5kg', '10kg']
const EXTENSIONS = ['txt', 'csv', 'json', 'png', 'jpg', 'pdf', 'zip', 'log', 'xlsx', 'docx']
const FILEWORDS = ['report', 'export', 'backup', 'data', 'snapshot', 'summary', 'invoice', 'draft', 'record', 'archive']
const DOMAINS = ['example.com', 'test.cn', 'demo.org', 'sample.net', 'mail.com', 'corp.cn']

const WORDS = ['alpha', 'beta', 'delta', 'gamma', 'omega', 'north', 'south', 'east', 'west', 'fast', 'smart', 'cloud', 'data', 'flow', 'node', 'core', 'edge', 'prime', 'light', 'stone', 'river', 'shadow', 'silver', 'golden']
const CN_WORDS = ['项目', '订单', '客户', '备注', '批次', '渠道', '区域', '版本', '任务', '记录', '调整', '复核', '归档', '说明']

const pick = <T,>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)]
const randInt = (min: number, max: number): number => Math.floor(Math.random() * (max - min + 1)) + min
const pad = (n: number, w: number, ch = '0'): string => String(n).padStart(w, ch)
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

function randomChars(n: number, charset = LETTERS + '0123456789'): string {
  let s = ''
  for (let i = 0; i < n; i++) s += charset[Math.floor(Math.random() * charset.length)]
  return s
}

function uuid(): string {
  const hex = '0123456789abcdef'
  let s = ''
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-'
    else if (i === 14) s += '4'
    else if (i === 19) s += hex[8 + Math.floor(Math.random() * 8)]
    else s += hex[Math.floor(Math.random() * 16)]
  }
  return s
}

// ————————————————— 类型推荐 —————————————————

/** 按列名与类型推荐生成规则 */
export function recommendConfig(col: ColumnMeta, dialect: string, autoIncrementColumn = false): GeneratorConfig {
  const name = col.name.toLowerCase()
  const type = col.type.toLowerCase()
  const base = (t: GeneratorType, extra: Partial<GeneratorConfig> = {}): GeneratorConfig => ({ column: col.name, type: t, ...extra })

  if (col.autoIncrement || autoIncrementColumn) return base('sequence', { min: 1, step: 1 })
  if (name === '_id' || name.endsWith('id') || type.includes('objectid')) {
    if (name === 'uuid' || name.includes('uuid') || name.includes('guid')) return base('uuid')
    if (/int|long|bigint|number|decimal|numeric/.test(type) && !name.includes('uuid')) return base('number', { min: 1, max: 99999 })
    return base('pattern', { pattern: '?' + '#'.repeat(11) })
  }
  if (name.includes('email') || name.includes('mail')) return base('email')
  if (name.includes('phone') || name.includes('mobile') || name.includes('tel')) return base('phone')
  if (name.includes('name') && (name.includes('user') || name.includes('real') || name.includes('person') || name === 'name' || name.includes('author') || name.includes('contact'))) return base('nameCn')
  if (name.includes('nick')) return base('username')
  if (name.includes('gender') || name.includes('sex')) return base('gender')
  if (name.includes('company') || name.includes('corp') || name.includes('org')) return base('company')
  if (name.includes('dept') || name.includes('department')) return base('department')
  if (name.includes('job') || name.includes('title') || name.includes('position')) return base('job')
  if (name.includes('city')) return base('city')
  if (name.includes('province') || name.includes('region') || name.includes('country')) return base('country')
  if (name.includes('address') || name.includes('addr')) return base('address')
  if (name.includes('product') || name.includes('goods') || name.includes('item')) return base('product')
  if (name.includes('category') || name.includes('type')) return base('category')
  if (name.includes('color')) return base('color')
  if (name.includes('size')) return base('size')
  if (name.includes('weight')) return base('weight')
  if (name.includes('sku')) return base('sku')
  if (name.includes('barcode') || name.includes('bar_code')) return base('barcode')
  if (name.includes('price') || name.includes('amount') || name.includes('money') || name.includes('fee') || name.includes('salary')) return base('price', { min: 1, max: 9999, decimals: 2 })
  if (name.includes('url') || name.includes('link')) return base('url')
  if (name.includes('ip') && !name.includes('zip')) return base('ip')
  if (name.includes('mac')) return base('mac')
  if (name.includes('host')) return base('hostname')
  if (name.includes('path')) return base('filepath')
  if (name.includes('file')) return base('filename')
  if (name.includes('status') || name.includes('state')) return base('enum', { values: ['active', 'pending', 'closed', 'blocked'] })
  if (name.includes('remark') || name.includes('desc') || name.includes('comment') || name.includes('note')) return base('text', { length: 30 })

  if (/bool|bit|tinyint\(1\)/.test(type)) return base('boolean')
  if (/date|time|timestamp|year/.test(type)) return base(dialect === 'mongodb' ? 'datetime' : (/^date$/.test(type) ? 'date' : 'datetime'))
  if (/int|long|serial/.test(type)) return base('number', { min: 1, max: 100000 })
  if (/decimal|numeric|double|float|real/.test(type)) return base('decimal', { min: 0, max: 9999, decimals: 2 })
  if (/blob|binary|image/.test(type)) return base('pattern', { pattern: '#'.repeat(8) })
  return base('text', { length: Math.min(Number((type.match(/\((\d+)/) || [])[1] || 20), 200) || 20 })
}

export function recommendAll(columns: ColumnMeta[], dialect: string, primaryKeys: string[], foreignKeys: ForeignKeyMeta[] = []): GeneratorConfig[] {
  const autoCols = new Set(primaryKeys.filter(pk => columns.find(c => c.name === pk && /int|bigint|long/i.test(c.type)) ? pk : ''))
  // 外键列必须引用被引用表的真实值，不能按列名猜随机内容（否则违反外键约束，生成直接失败）
  const fkByColumn = new Map<string, ForeignKeyMeta>()
  for (const fk of foreignKeys) {
    fk.columns.forEach((col, i) => fkByColumn.set(col, { ...fk, refColumns: [fk.refColumns[i] || fk.refColumns[0]] }))
  }
  return columns.map(c => {
    const fk = fkByColumn.get(c.name)
    if (fk && fk.refTable && fk.refColumns[0]) {
      return {
        column: c.name, type: 'foreignKey' as GeneratorType,
        refTable: fk.refTable, refColumn: fk.refColumns[0]
      } satisfies GeneratorConfig
    }
    return recommendConfig(c, dialect, autoCols.has(c.name))
  })
}

// ————————————————— 取值 —————————————————

/** 生成单个值 */
export function generateValue(cfg: GeneratorConfig, ctx: GenContext, row: Record<string, any> = {}): any {
  const uniqueKey = cfg.column
  const done = (v: any) => v
  switch (cfg.type) {
    case 'null': return null
    case 'sequence': {
      const cur = (ctx.cursors.get(uniqueKey) ?? (cfg.min ?? 1) - (cfg.step ?? 1)) + (cfg.step ?? 1)
      ctx.cursors.set(uniqueKey, cur)
      return cur
    }
    case 'number': return randInt(cfg.min ?? 0, cfg.max ?? 100)
    case 'decimal': {
      const v = (cfg.min ?? 0) + Math.random() * ((cfg.max ?? 100) - (cfg.min ?? 0))
      return Number(v.toFixed(cfg.decimals ?? 2))
    }
    case 'price': {
      const v = (cfg.min ?? 1) + Math.random() * ((cfg.max ?? 9999) - (cfg.min ?? 1))
      return Number(v.toFixed(cfg.decimals ?? 2))
    }
    case 'boolean': return Math.random() < 0.5
    case 'constant': return cfg.values?.[0] ?? ''
    case 'enum': {
      const vals = (cfg.values || []).filter(v => v !== '')
      return vals.length ? pick(vals) : ''
    }
    case 'date': return randomDate(cfg, 'date')
    case 'time': return randomDate(cfg, 'time')
    case 'datetime': return randomDate(cfg, 'datetime')
    case 'year': return String(randInt(Number((cfg.dateFrom || '2000').slice(0, 4)), Number((cfg.dateTo || new Date().toISOString()).slice(0, 4))))
    case 'uuid': return uuid()
    case 'text': {
      const n = Math.max(2, Math.min(6, Math.round((cfg.length ?? 12) / 4)))
      const useCn = /\p{Script=Han}/u.test(String(cfg.values?.[0] ?? '')) || false
      return Array.from({ length: n }, () => useCn ? pick(CN_WORDS) : pick(WORDS)).join(' ')
    }
    case 'username': return randomChars(randInt(6, 10), LOWER + '0123456789')
    case 'pattern': return expandPattern(cfg.pattern || '???-###')
    case 'regex': return expandPattern(cfg.regex || '???-###')
    case 'email': {
      const user = randomChars(randInt(6, 10), LOWER + '0123456789')
      return `${user}@${pick(DOMAINS)}`
    }
    case 'phone': return `1${pick(['3', '5', '7', '8', '9'])}${pad(randInt(0, 999999999), 9)}`
    case 'nameCn': {
      const g = GIVEN.split('')
      const given = Math.random() < 0.5 ? pick(g) : pick(g) + pick(g)
      return pick(SURNAMES.split('')) + given
    }
    case 'nameEn': return `${pick(['Alice', 'Bob', 'Carol', 'David', 'Emma', 'Frank', 'Grace', 'Henry', 'Ivy', 'Jack', 'Kevin', 'Lucy'])} ${pick(['Smith', 'Johnson', 'Brown', 'Davis', 'Miller', 'Wilson', 'Moore', 'Taylor'])}`
    case 'gender': return pick(['男', '女'])
    case 'company': return `${pick(COMPANIES)}${pick(COMPANY_SUFFIX)}`
    case 'department': return pick(DEPARTMENTS)
    case 'job': return pick(JOBS)
    case 'city': return pick(CITIES)
    case 'country': return pick(PROVINCES)
    case 'address': return `${pick(CITIES)}市${pick(STREETS)}${randInt(1, 888)}号`
    case 'product': return `${pick(PRODUCTS)} ${randomChars(3, UPPER + '0123456789')}`
    case 'category': return pick(CATEGORIES)
    case 'color': return pick(COLORS)
    case 'size': return pick(SIZES)
    case 'weight': return pick(WEIGHTS)
    case 'sku': return `SKU-${randomChars(8, UPPER + '0123456789')}`
    case 'barcode': return `69${pad(randInt(0, 9999999999), 11)}`
    case 'ip': return `${randInt(10, 250)}.${randInt(0, 255)}.${randInt(0, 255)}.${randInt(1, 254)}`
    case 'mac': {
      const byte = (): string => randInt(0, 255).toString(16).toUpperCase().padStart(2, '0')
      return Array.from({ length: 6 }, byte).join(':')
    }
    case 'url': return `https://${pick(DOMAINS)}/${randomChars(randInt(4, 10), LOWER)}`
    case 'hostname': return `${randomChars(6, LOWER)}-${pick(['web', 'db', 'cache', 'node', 'api'])}`
    case 'filepath': return `/var/data/${randomChars(6, LOWER)}/${pick(FILEWORDS)}.${pick(EXTENSIONS)}`
    case 'filename': return `${pick(FILEWORDS)}_${pad(randInt(1, 9999), 4)}.${pick(EXTENSIONS)}`
    case 'fileext': return pick(EXTENSIONS)
    case 'expression': {
      const expr = String(cfg.expression || '').trim()
      if (!expr) return null
      return evalExpression(expr, row)
    }
    case 'foreignKey': {
      const key = `${cfg.refTable || ''}.${cfg.refColumn || ''}`
      const pool = ctx.refs.get(key)
      if (!pool || !pool.length) return null
      return pick(pool)
    }
    default: return done(null)
  }
}

function randomDate(cfg: GeneratorConfig, mode: 'date' | 'time' | 'datetime'): string {
  const from = cfg.dateFrom ? new Date(cfg.dateFrom).getTime() : Date.UTC(2020, 0, 1)
  const to = cfg.dateTo ? new Date(cfg.dateTo).getTime() : Date.now()
  const d = new Date(from + Math.random() * Math.max(1, to - from))
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`
  const time = `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`
  if (mode === 'date') return date
  if (mode === 'time') return time
  return `${date} ${time}`
}

/**
 * 安全求值：仅允许 数字 / 列名 / + - * / ( ) / round(x[,n])。
 * 先把列名替换为字面量数字，再用严格白名单校验后才执行，避免任意代码执行。
 */
export function evalExpression(expr: string, row: Record<string, any>): any {
  let out = expr.replace(/\bround\s*\(/gi, '__r(')
  // 列名替换：优先长名，避免 amount 先被 amt 命中
  const names = Object.keys(row || {}).sort((a, b) => b.length - a.length)
  for (const n of names) {
    const val = row[n]
    const num = typeof val === 'number' ? val : (val === null || val === undefined || val === '' ? 0 : Number(val))
    out = out.replace(new RegExp('(^|[^\\w.])' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w])', 'g'), (_m, pre) => pre + (Number.isFinite(num) ? String(num) : '0'))
  }
  // 白名单：只允许数字、运算符、括号、逗号、点、空白，以及我们自己注入的 __r
  const probe = out.replace(/__r/g, '')
  if (!/^[\d\s+\-*/().,]*$/.test(probe)) return null
  try {
    // eslint-disable-next-line no-new-func
    const v = Function('__r', '"use strict"; return (' + out + ')')((x: number, n = 0) => {
      const p = Math.pow(10, n)
      return Math.round(Number(x) * p) / p
    })
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  } catch (e) { log.warn('generators', e); return null }
}

/** 展开模式串：# 数字，? 字母，* 字母或数字，其余原样 */
export function expandPattern(pattern: string): string {
  let out = ''
  for (const ch of pattern) {
    if (ch === '#') out += randInt(0, 9)
    else if (ch === '?') out += pick(LETTERS.split(''))
    else if (ch === '*') out += pick((LETTERS + '0123456789').split(''))
    else out += ch
  }
  return out
}

/** 批量生成行 */
export function generateRows(count: number, configs: GeneratorConfig[], ctx: GenContext): Array<Record<string, any>> {
  const rows: Array<Record<string, any>> = []
  for (let i = 0; i < count; i++) {
    const row: Record<string, any> = {}
    for (const cfg of configs) {
      let v = generateValue(cfg, ctx, row)
      // 唯一性保证：重复则重新生成（最多 50 次，超出则拼接计数后缀）
      if (cfg.unique && v !== null && v !== undefined) {
        if (!ctx.seen.has(cfg.column)) ctx.seen.set(cfg.column, new Set())
        const seen = ctx.seen.get(cfg.column)!
        let guard = 0
        while (seen.has(String(v)) && guard++ < 50) v = generateValue(cfg, ctx)
        if (seen.has(String(v))) v = `${v}${seen.size}`
        seen.add(String(v))
      }
      // 统一应用前后缀（数字/布尔/空值除外）
      if (v !== null && typeof v !== 'boolean' && typeof v !== 'number' && (cfg.prefix || cfg.suffix)) {
        v = `${cfg.prefix || ''}${v}${cfg.suffix || ''}`
      }
      row[cfg.column] = v
    }
    rows.push(row)
  }
  return rows
}

/**
 * 追加模式下校准序列列起点（预览与实际生成共用，保证预览样例与实际写入一致）：
 * 用户设的最小值优先，仅当会与现有最大值撞号时才抬高（见 effectiveSequenceMin）。
 * 直接改 configs 的 min；查不到最大值（空表/不可比较）时沿用用户设定。
 */
export async function applySequenceStarts(
  adapter: BaseAdapter, database: string, table: string,
  configs: GeneratorConfig[], connType: DbType
): Promise<void> {
  if (connType === 'mongodb' || connType === 'redis') return
  const q = (s: string) => quoteIdent(s, connType === 'mysql' || connType === 'mariadb' ? '`' : '"')
  for (const c of configs) {
    if (c.type !== 'sequence') continue
    try {
      const r = await adapter.query(`SELECT MAX(${q(c.column)}) AS m FROM ${q(database)}.${q(table)}`, database)
      const cur = Number((r.rows?.[0] as any)?.m)
      c.min = effectiveSequenceMin(c.min, c.step, Number.isFinite(cur) ? cur : null)
    } catch (e) { log.warn('generators', e); /* 空表 / 不可比较的列：沿用用户起点 */ }
  }
}

/** 载入外键候选值（用分页接口取，避免方言差异） */
export async function loadForeignRefs(adapter: BaseAdapter, database: string, configs: GeneratorConfig[], ctx: GenContext, limit = 2000): Promise<void> {
  const targets = configs.filter(c => c.type === 'foreignKey' && c.refTable && c.refColumn)
  for (const cfg of targets) {
    const key = `${cfg.refTable}.${cfg.refColumn}`
    if (ctx.refs.has(key)) continue
    try {
      const page = await adapter.page({ database, table: cfg.refTable!, page: 1, pageSize: limit, filters: {} })
      const values = page.rows.map(r => r[cfg.refColumn!]).filter(v => v !== null && v !== undefined)
      ctx.refs.set(key, values)
    } catch (e) { log.warn('generators', e);
      ctx.refs.set(key, [])
    }
    // 引用表读不到数据：外键列会全生成 NULL，NOT NULL 时整批插入失败且报错是英文原文。
    // 这里给出明确的中文原因，用户才知道是「引用表为空/读不到」而不是生成器坏了。
    if (!ctx.refs.get(key)?.length) {
      log.warn('generators', bi(`外键引用 ${key} 没有可用值，生成的该列将为 NULL`, `Foreign key reference ${key} has no usable values; generated column will be NULL`))
    }
  }
}
