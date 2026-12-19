import type { GeneratorType } from './types'

/** 数据生成器清单（主进程与渲染层共用） */
export const GENERATOR_LABELS: Array<{ type: GeneratorType; zh: string; en: string }> = [
  { type: 'sequence', zh: '序列（自增）', en: 'Sequence' },
  { type: 'number', zh: '整数', en: 'Integer' },
  { type: 'decimal', zh: '小数', en: 'Decimal' },
  { type: 'boolean', zh: '布尔', en: 'Boolean' },
  { type: 'constant', zh: '常量', en: 'Constant' },
  { type: 'null', zh: '空值 NULL', en: 'Null' },
  { type: 'date', zh: '日期', en: 'Date' },
  { type: 'datetime', zh: '日期时间', en: 'Date Time' },
  { type: 'time', zh: '时间', en: 'Time' },
  { type: 'year', zh: '年份', en: 'Year' },
  { type: 'uuid', zh: 'UUID', en: 'UUID' },
  { type: 'text', zh: '随机文本', en: 'Random text' },
  { type: 'pattern', zh: '模式串 (#?*)', en: 'Pattern (#?*)' },
  { type: 'email', zh: '电子邮箱', en: 'Email' },
  { type: 'username', zh: '用户名', en: 'Username' },
  { type: 'phone', zh: '手机号（中国）', en: 'Phone (CN)' },
  { type: 'nameCn', zh: '中文姓名', en: 'Name (CN)' },
  { type: 'nameEn', zh: '英文姓名', en: 'Name (EN)' },
  { type: 'gender', zh: '性别', en: 'Gender' },
  { type: 'company', zh: '公司名', en: 'Company' },
  { type: 'department', zh: '部门', en: 'Department' },
  { type: 'job', zh: '职位', en: 'Job title' },
  { type: 'city', zh: '城市', en: 'City' },
  { type: 'country', zh: '省 / 地区', en: 'Province' },
  { type: 'address', zh: '地址', en: 'Address' },
  { type: 'product', zh: '产品名', en: 'Product' },
  { type: 'category', zh: '产品类别', en: 'Category' },
  { type: 'color', zh: '颜色', en: 'Color' },
  { type: 'size', zh: '尺寸', en: 'Size' },
  { type: 'weight', zh: '重量单位', en: 'Weight' },
  { type: 'sku', zh: 'SKU', en: 'SKU' },
  { type: 'barcode', zh: '条码', en: 'Barcode' },
  { type: 'price', zh: '金额', en: 'Amount' },
  { type: 'ip', zh: 'IP 地址', en: 'IP address' },
  { type: 'mac', zh: 'MAC 地址', en: 'MAC address' },
  { type: 'url', zh: '网址', en: 'URL' },
  { type: 'hostname', zh: '主机名', en: 'Hostname' },
  { type: 'filepath', zh: '文件路径', en: 'File path' },
  { type: 'filename', zh: '文件名', en: 'File name' },
  { type: 'fileext', zh: '文件扩展名', en: 'File extension' },
  { type: 'foreignKey', zh: '外键引用', en: 'Foreign key' },
  { type: 'expression', zh: '表达式（引用其它列）', en: 'Expression (other columns)' }
]

/** 需要哪些参数控件 */
export function generatorFields(type: GeneratorType): Array<'min' | 'max' | 'decimals' | 'step' | 'length' | 'pattern' | 'values' | 'dateRange' | 'refTable' | 'prefixSuffix' | 'expression'> {
  switch (type) {
    case 'sequence': return ['min', 'step']
    case 'number': return ['min', 'max']
    case 'decimal': return ['min', 'max', 'decimals']
    case 'price': return ['min', 'max', 'decimals']
    case 'text': return ['length', 'prefixSuffix']
    case 'pattern': case 'regex': return ['pattern', 'prefixSuffix']
    case 'enum': case 'constant': return ['values']
    case 'date': case 'datetime': case 'time': case 'year': return ['dateRange']
    case 'foreignKey': return ['refTable']
    case 'expression': return ['expression']
    case 'sku': case 'barcode': case 'username': case 'filename': return ['prefixSuffix']
    default: return []
  }
}

export function generatorLabel(type: GeneratorType, lang: 'zh' | 'en'): string {
  const found = GENERATOR_LABELS.find(g => g.type === type)
  return found ? (lang === 'en' ? found.en : found.zh) : type
}

/**
 * 序列列的实际起点：用户设的最小值必须生效（设 101 就从 101 开始），
 * 只有当它会与现有数据撞号（<= 现有最大值）时才抬到现有最大值 + 步长。
 * 旧逻辑在追加模式无条件用 MAX+步长覆盖最小值，用户设 101 实际却从 7 开始。
 */
export function effectiveSequenceMin(min: number | undefined, step: number | undefined, existingMax: number | null | undefined): number {
  const start = Number.isFinite(min) ? Number(min) : 1
  const st = Number.isFinite(step) && Number(step) !== 0 ? Number(step) : 1
  const max = Number(existingMax)
  if (!Number.isFinite(max) || max <= 0) return start
  return Math.max(start, max + st)
}

/** 预览样例行数：最多 12 行，且不得超过实际要生成的行数（生成 10 行却预览 12 行是误导） */
export function previewSampleCount(rows: number): number {
  const n = Math.floor(Number(rows)) || 1
  return Math.max(1, Math.min(12, n))
}
