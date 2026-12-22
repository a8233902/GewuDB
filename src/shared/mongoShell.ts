/**
 * MongoDB shell 语法安全解析（纯函数，不 eval / 不 Function）。
 *
 * 支持 mongosh 常见写法：无引号键、单引号/双引号/反引号字符串、尾逗号、
 * 注释、ObjectId()/ISODate()/NumberLong() 等构造、正则字面量、多语句
 * （分号或换行后 db. 分隔）、db.getCollection('名').方法(...)、
 * find(...).sort(...).limit(...).skip(...) 链式。
 * 严格 JSON 是其子集，原样兼容。
 * 拒绝：任意标识符值、函数/箭头函数、运算符表达式、成员访问、赋值、
 * 模板插值 ${}、__proto__ 键等危险构造 —— 一律抛错，不执行任何代码。
 * BSON 构造返回标记对象 { __mongoType, value }，由主进程适配器转成
 * 真正的 ObjectId/Date/Long/Decimal128/RegExp（共享层不引 mongodb 驱动）。
 */

export interface MongoShellMarker {
  __mongoType: 'ObjectId' | 'ISODate' | 'NumberLong' | 'NumberInt' | 'NumberDecimal' | 'RegExp'
  value: string
  flags?: string
}

export interface MongoCall {
  method: string
  args: any[]
}

export interface MongoStatement {
  /** db.集合.方法(...) 形式；纯 JSON 筛选/管道时为空 */
  collection: string
  /** 首个方法（find/insertOne/…）；纯 JSON 时为 find/aggregate 占位由调用方报错 */
  method: string
  args: any[]
  /** find 后的链式调用（sort/limit/skip） */
  chain: MongoCall[]
  /** 纯 JSON 形式解析出的值（筛选对象或聚合数组），db. 形式为 undefined */
  bare?: any
  /** 原文（逐条结果展示用） */
  text: string
}

const MAX_LEN = 1024 * 1024
const MAX_DEPTH = 64

const CONSTRUCTORS = new Set(['ObjectId', 'ISODate', 'Date', 'NumberLong', 'Long', 'NumberInt', 'NumberDecimal', 'Decimal128'])

class Parser {
  private i = 0
  constructor(private src: string) {}

  private err(msg: string): Error {
    return new Error(`${msg}（位置 ${this.i + 1}）`)
  }

  /** 跳空白与注释 */
  skipWs(): void {
    for (;;) {
      while (this.i < this.src.length && /\s/.test(this.src[this.i])) this.i++
      if (this.src.startsWith('//', this.i)) {
        const nl = this.src.indexOf('\n', this.i)
        this.i = nl < 0 ? this.src.length : nl + 1
        continue
      }
      if (this.src.startsWith('/*', this.i)) {
        const end = this.src.indexOf('*/', this.i + 2)
        if (end < 0) throw this.err('块注释未闭合')
        this.i = end + 2
        continue
      }
      return
    }
  }

  peek(): string {
    this.skipWs()
    return this.src[this.i] ?? ''
  }

  eof(): boolean {
    this.skipWs()
    return this.i >= this.src.length
  }

  expect(ch: string): void {
    this.skipWs()
    if (this.src[this.i] !== ch) throw this.err(`期望 ${ch}`)
    this.i++
  }

  tryConsume(ch: string): boolean {
    this.skipWs()
    if (this.src[this.i] === ch) { this.i++; return true }
    return false
  }

  /** 标识符（键名/方法名/集合名）：$ 与 _ 开头亦可 */
  ident(): string {
    this.skipWs()
    const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.src.slice(this.i))
    if (!m) throw this.err('期望标识符')
    this.i += m[0].length
    return m[0]
  }

  string(): string {
    this.skipWs()
    const quote = this.src[this.i]
    if (quote !== '"' && quote !== "'" && quote !== '`') throw this.err('期望字符串')
    this.i++
    let out = ''
    while (this.i < this.src.length) {
      const ch = this.src[this.i]
      if (ch === quote) { this.i++; return out }
      if (quote === '`' && ch === '$' && this.src[this.i + 1] === '{') {
        throw this.err('不支持模板字符串插值 ${}')
      }
      if ((quote === '"' || quote === "'") && (ch === '\n' || ch === '\r')) {
        throw this.err('字符串未闭合')
      }
      if (ch === '\\') {
        const n = this.src[this.i + 1]
        if (n === undefined) break
        this.i += 2
        switch (n) {
          case 'n': out += '\n'; break
          case 'r': out += '\r'; break
          case 't': out += '\t'; break
          case 'b': out += '\b'; break
          case 'f': out += '\f'; break
          case 'v': out += '\v'; break
          case '0': out += '\0'; break
          case 'u': {
            if (this.src[this.i] === '{') {
              const end = this.src.indexOf('}', this.i)
              if (end < 0) throw this.err('\\u{...} 未闭合')
              const hex = this.src.slice(this.i + 1, end)
              if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw this.err('\\u{...} 非法')
              out += String.fromCodePoint(parseInt(hex, 16))
              this.i = end + 1
            } else {
              const hex = this.src.slice(this.i, this.i + 4)
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw this.err('\\uXXXX 非法')
              out += String.fromCharCode(parseInt(hex, 16))
              this.i += 4
            }
            break
          }
          case 'x': {
            const hex = this.src.slice(this.i, this.i + 2)
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw this.err('\\xXX 非法')
            out += String.fromCharCode(parseInt(hex, 16))
            this.i += 2
            break
          }
          case '\n': break // 行续接
          default: out += n; break // \' \" \\ \/ \` 等原样取字符
        }
        continue
      }
      out += ch
      this.i++
    }
    throw this.err('字符串未闭合')
  }

  private number(): number {
    this.skipWs()
    const rest = this.src.slice(this.i)
    let m = /^[+-]?0[xX][0-9a-fA-F]+/.exec(rest)
    if (m) { this.i += m[0].length; return parseInt(m[0], 16) }
    m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)
    if (!m) throw this.err('期望数值')
    this.i += m[0].length
    return Number(m[0])
  }

  private regex(): MongoShellMarker {
    // 当前字符为 /，且不是注释（skipWs 已吃注释）
    this.i++
    let source = ''
    let inClass = false
    while (this.i < this.src.length) {
      const ch = this.src[this.i]
      if (ch === '\\') { source += ch + (this.src[this.i + 1] ?? ''); this.i += 2; continue }
      if (ch === '[') inClass = true
      if (ch === ']') inClass = false
      if (ch === '/' && !inClass) { this.i++; break }
      if (ch === '\n') throw this.err('正则字面量未闭合')
      source += ch
      this.i++
    }
    const fm = /^[a-z]*/.exec(this.src.slice(this.i))
    const flags = fm ? fm[0] : ''
    this.i += flags.length
    if (!/^[imsux]*$/.test(flags) || new Set(flags).size !== flags.length) {
      throw this.err(`不支持的正则标志: ${flags}`)
    }
    try { new RegExp(source, flags.replace('x', '')) } catch { throw this.err('正则表达式非法') }
    return { __mongoType: 'RegExp', value: source, flags }
  }

  value(depth = 0): any {
    if (depth > MAX_DEPTH) throw this.err('嵌套过深')
    this.skipWs()
    const ch = this.src[this.i] ?? ''
    if (ch === '{') return this.object(depth)
    if (ch === '[') return this.array(depth)
    if (ch === '"' || ch === "'" || ch === '`') return this.string()
    if (ch === '/' && this.src[this.i + 1] !== '/' && this.src[this.i + 1] !== '*') return this.regex()
    if (/[0-9]/.test(ch) || ch === '-' || ch === '+' || ch === '.') {
      // 一元正负只允许直接跟数值/Infinity/NaN，不允许表达式
      const rest = this.src.slice(this.i)
      const inf = /^([+-]?)(Infinity|NaN)\b/.exec(rest)
      if (inf) {
        this.i += inf[0].length
        const v = inf[2] === 'NaN' ? NaN : Infinity
        return inf[1] === '-' ? -v : v
      }
      return this.number()
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const name = this.ident()
      if (name === 'true') return true
      if (name === 'false') return false
      if (name === 'null' || name === 'undefined') return null
      if (name === 'Infinity') return Infinity
      if (name === 'NaN') return NaN
      if (name === 'new') {
        const ctor = this.ident()
        if (!CONSTRUCTORS.has(ctor)) throw this.err(`不支持的构造: new ${ctor}`)
        return this.construct(ctor)
      }
      if (CONSTRUCTORS.has(name)) return this.construct(name)
      throw this.err(`不支持的标识符值: ${name}`)
    }
    throw this.err(ch ? `无法解析: ${ch}` : '内容为空')
  }

  private construct(name: string): MongoShellMarker {
    this.expect('(')
    this.skipWs()
    let arg: any = ''
    if (this.peek() !== ')') {
      arg = this.value(1)
      if (typeof arg !== 'string' && typeof arg !== 'number') {
        throw this.err(`${name}() 参数须为字符串或数值`)
      }
      // 只接受单个参数（Date 的多参数形式拒绝，避免语义含糊）
      this.skipWs()
      if (this.peek() === ',') throw this.err(`${name}() 只接受单个参数`)
    }
    this.expect(')')
    const type = name === 'Date' ? 'ISODate'
      : name === 'Long' ? 'NumberLong'
      : name === 'Decimal128' ? 'NumberDecimal'
      : name as MongoShellMarker['__mongoType']
    return { __mongoType: type, value: String(arg) }
  }

  private object(depth: number): Record<string, any> {
    this.expect('{')
    const out: Record<string, any> = {}
    if (this.tryConsume('}')) return out
    for (;;) {
      this.skipWs()
      const ch = this.src[this.i] ?? ''
      let key: string
      if (ch === '"' || ch === "'" || ch === '`') key = this.string()
      else if (/[0-9]/.test(ch)) key = String(this.number())
      else key = this.ident()
      if (key === '__proto__') throw this.err('不允许 __proto__ 键')
      this.expect(':')
      out[key] = this.value(depth + 1)
      if (this.tryConsume('}')) return out
      this.expect(',')
      if (this.tryConsume('}')) return out // 尾逗号
    }
  }

  private array(depth: number): any[] {
    this.expect('[')
    const out: any[] = []
    if (this.tryConsume(']')) return out
    for (;;) {
      out.push(this.value(depth + 1))
      if (this.tryConsume(']')) return out
      this.expect(',')
      if (this.tryConsume(']')) return out // 尾逗号
    }
  }

  /** 方法实参表：(v, v, …)，空参返回 [] */
  args(): any[] {
    this.expect('(')
    const out: any[] = []
    if (this.tryConsume(')')) return out
    for (;;) {
      out.push(this.value())
      if (this.tryConsume(')')) return out
      this.expect(',')
      if (this.tryConsume(')')) return out
    }
  }
}

/** 解析单个 shell 值（对象/数组/标量），整串必须恰好是一个值 */
export function parseMongoShellValue(src: string): any {
  const text = String(src ?? '')
  if (text.length > MAX_LEN) throw new Error('内容过长')
  const p = new Parser(text)
  const v = p.value()
  p.tryConsume(';')
  if (!p.eof()) throw new Error('值之后有多余内容')
  return v
}

/**
 * 切分多语句：顶层分号分隔；无分号时换行后紧跟 db. 也视为新语句。
 * 字符串/注释/括号内部的分号与换行不切。
 */
export function splitMongoStatements(src: string): string[] {
  const text = String(src ?? '')
  const out: string[] = []
  let cur = ''
  let depth = 0
  let quote: string | null = null
  const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = '' }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      cur += ch
      if (ch === '\\') { cur += text[i + 1] ?? ''; i++ }
      else if (ch === quote) quote = null
      continue
    }
    if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? text.length : nl
      cur += text.slice(i, end)
      i = end - 1
      continue
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      const stop = end < 0 ? text.length : end + 2
      cur += text.slice(i, stop)
      i = stop - 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && ch === ';') { flush(); continue }
    if (depth === 0 && ch === '\n' && cur.trim() && /^\s*db\s*[.[]/.test(text.slice(i + 1))) {
      flush()
      continue
    }
    cur += ch
  }
  flush()
  return out
}

/** 解析一条语句：db.集合.方法(…).链(…) / db.getCollection('名').方法(…) / 纯 JSON 值 */
export function parseMongoStatement(src: string): MongoStatement {
  const raw = String(src ?? '').trim()
  if (!raw) throw new Error('语句为空')
  if (raw.length > MAX_LEN) throw new Error('语句过长')
  // 去掉语句头注释（粘贴脚本常见），正文里的注释由 Parser 跳过
  let text = raw
  for (;;) {
    const m = /^(?:\/\/[^\n]*\n?|\/\*[\s\S]*?\*\/)\s*/.exec(text)
    if (!m) break
    text = text.slice(m[0].length)
  }
  if (!text) throw new Error('语句为空')
  if (!/^db\s*[.[]/.test(text)) {
    return { collection: '', method: '', args: [], chain: [], bare: parseMongoShellValue(text), text }
  }
  const p = new Parser(text)
  if (p.ident() !== 'db') throw new Error('语句须以 db. 开头')
  let collection: string
  if (p.tryConsume('[')) {
    collection = p.string()
    p.expect(']')
  } else {
    p.expect('.')
    const name = p.ident()
    if (name === 'getCollection') {
      p.expect('(')
      collection = p.string()
      p.expect(')')
    } else if (name === 'dropDatabase' || name === 'getCollectionNames' || name === 'stats') {
      // 库级方法：集合名留空，method 即该方法
      const args = p.args()
      p.tryConsume(';')
      if (!p.eof()) throw new Error('语句之后有多余内容')
      return { collection: '', method: name, args, chain: [], text }
    } else {
      collection = name
    }
  }
  p.expect('.')
  const method = p.ident()
  const args = p.args()
  const chain: MongoCall[] = []
  while (p.tryConsume('.')) {
    const m = p.ident()
    chain.push({ method: m, args: p.args() })
  }
  p.tryConsume(';')
  if (!p.eof()) throw new Error('语句之后有多余内容')
  return { collection, method, args, chain, text }
}

export function isMongoShellMarker(v: any): v is MongoShellMarker {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && typeof v.__mongoType === 'string' && Object.keys(v).length <= 3
}
