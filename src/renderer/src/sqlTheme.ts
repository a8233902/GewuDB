import { EditorView, Decoration, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { Prec, type Extension, RangeSetBuilder } from '@codemirror/state'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as tg } from '@lezer/highlight'
import { statementAt } from './sqlStatements'

/**
 * 查询编辑器外观：六色方案（常规 / 关键字 / 字符串 / 数字 / 注释 / 背景），
 * 具体颜色放在 styles.css 的 --sql-* 变量里；「选项 → 编辑器」的取色直接覆盖这些变量。
 */
const highlight = HighlightStyle.define([
  {
    tag: [tg.keyword, tg.controlKeyword, tg.definitionKeyword, tg.moduleKeyword, tg.operatorKeyword, tg.self, tg.bool, tg.null],
    color: 'var(--sql-keyword)'
  },
  { tag: [tg.string, tg.regexp, tg.escape], color: 'var(--sql-string)' },
  { tag: [tg.number, tg.integer, tg.float], color: 'var(--sql-number)' },
  { tag: [tg.comment, tg.lineComment, tg.blockComment], color: 'var(--sql-comment)' },
  { tag: [tg.typeName, tg.typeOperator, tg.standard(tg.name)], color: 'var(--sql-type)' },
  { tag: [tg.function(tg.variableName), tg.function(tg.propertyName), tg.macroName], color: 'var(--sql-function)' },
  { tag: [tg.name, tg.variableName, tg.definition(tg.variableName), tg.attributeName], color: 'var(--sql-name)' },
  { tag: [tg.propertyName, tg.special(tg.string)], color: 'var(--sql-quoted)' },
  { tag: [tg.operator, tg.compareOperator, tg.logicOperator, tg.arithmeticOperator, tg.derefOperator], color: 'var(--sql-operator)' },
  { tag: [tg.punctuation, tg.paren, tg.brace, tg.bracket, tg.separator], color: 'var(--sql-punctuation)' },
  { tag: tg.invalid, color: 'var(--red)' },
  { tag: tg.strong, fontWeight: 'bold' },
  { tag: tg.emphasis, fontStyle: 'italic' }
])

function buildChrome(dark: boolean): Extension {
  return EditorView.theme(
  {
    '&': {
      backgroundColor: 'var(--sql-bg)',
      color: 'var(--sql-fg)',
      fontSize: 'var(--sql-font-size)',
      height: '100%'
    },
    '.cm-scroller': {
      fontFamily: 'var(--sql-font)',
      lineHeight: '1.6',
      overflow: 'auto'
    },
    '.cm-content': {
      padding: '6px 0 240px',
      caretColor: 'var(--sql-caret)'
    },
    '.cm-line': { padding: '0 16px 0 17px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--sql-caret)', borderLeftWidth: '2px' },
    // 选区：深色主题实测是偏深的钢蓝（#285078），不能带透明度，否则压不住底色；
    // 画这一层，不会再给「相同文字的其他位置」涂色（selectionMatches 已关）
    '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'var(--sql-selection) !important'
    },
    '.cm-activeLine': { backgroundColor: 'var(--sql-active-line)' },
    // 行号列：实测只有 34px 宽、比代码区浅一点点、且没有竖直分隔线（靠底色分界）
    '.cm-gutters': {
      backgroundColor: 'var(--sql-gutter-bg)',
      color: 'var(--sql-gutter-fg)',
      borderRight: 'none'
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 5px 0 10px',
      minWidth: '0',
      fontSize: 'inherit',
      textAlign: 'right'
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'var(--sql-active-gutter)',
      color: 'var(--sql-gutter-fg-active)'
    },
    // 折叠 gutter 已从 basicSetup 移除（QueryEditor 里 foldGutter: false），
    // 这里不再需要 .cm-foldGutter / .cm-foldPlaceholder 的样式
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'var(--sql-bracket)',
      outline: '1px solid color-mix(in srgb, var(--sql-bracket) 70%, var(--fg))',
      borderRadius: '2px'
    },
    '.cm-tooltip': {
      border: '1px solid var(--line-strong)',
      backgroundColor: 'var(--panel)',
      color: 'var(--fg)',
      borderRadius: '6px',
      boxShadow: 'var(--shadow-pop)'
    },
    '.cm-scroller::-webkit-scrollbar': { width: '10px', height: '10px' },
    '.cm-scroller::-webkit-scrollbar-thumb': {
      background: 'color-mix(in srgb, var(--fg) 18%, transparent)',
      borderRadius: '6px',
      border: '2px solid transparent',
      backgroundClip: 'content-box'
    },
    '.cm-scroller::-webkit-scrollbar-thumb:hover': { background: 'color-mix(in srgb, var(--fg) 32%, transparent)', backgroundClip: 'content-box' },
    '.cm-scroller::-webkit-scrollbar-track': { background: 'transparent' }
  },
  { dark }
  )
}

/**
 * 当前语句高亮：光标所在语句整段铺一层淡底 + 左侧竖条。
 * 用浅色高亮带。
 */
const MAX_BAND_LINES = 240
/** 超大脚本不做高亮带探测（每次按键都要序列化全文，代价太高） */
const MAX_BAND_CHARS = 400_000

// 同一个文档 + 同一个光标位置只算一次（方向键移动很频繁）
let cacheDoc: unknown = null
let cacheHead = -1
let cacheRange: { from: number; to: number } | null = null

function bandFor(view: EditorView): DecorationSet {
  const sel = view.state.selection.main
  if (!sel.empty) return Decoration.none
  const doc = view.state.doc
  if (doc.length > MAX_BAND_CHARS) return Decoration.none
  if (cacheDoc === doc && cacheHead === sel.head) {
    if (!cacheRange) return Decoration.none
  } else {
    const st = statementAt(doc.toString(), sel.head)
    cacheDoc = doc
    cacheHead = sel.head
    cacheRange = st ? { from: st.from, to: st.to } : null
  }
  const range = cacheRange
  if (!range) return Decoration.none
  const startLine = doc.lineAt(range.from).number
  const endLine = doc.lineAt(range.to).number
  if (endLine - startLine > MAX_BAND_LINES) return Decoration.none
  const b = new RangeSetBuilder<Decoration>()
  const mark = Decoration.line({ class: 'cm-stmt-line' })
  for (let n = startLine; n <= endLine; n++) {
    const line = doc.line(n)
    b.add(line.from, line.from, mark)
  }
  return b.finish()
}

const statementBand = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = bandFor(view) }
  update(u: ViewUpdate) {
    if (u.docChanged || u.selectionSet || u.viewportChanged) this.decorations = bandFor(u.view)
  }
}, { decorations: v => v.decorations })

/**
 * Ctrl + 滚轮缩放字号：只用 CSS 改字号、不重建编辑器，
 * 所以补全弹窗、撤销历史都不会丢；done 回调负责把新字号写进设置。
 */
function zoomOnWheel(onZoom?: (size: number) => void): Extension {
  return EditorView.domEventHandlers({
    wheel(ev, view) {
      if (!(ev.ctrlKey || ev.metaKey)) return false
      ev.preventDefault()
      const cur = parseFloat(getComputedStyle(view.contentDOM).fontSize) || 13
      const step = ev.deltaY > 0 ? -1 : 1
      const next = Math.min(40, Math.max(9, Math.round(cur) + step))
      if (next === Math.round(cur)) return true
      // 立刻生效：内联字号盖过主题里的 var(--sql-font-size)
      view.dom.style.fontSize = next + 'px'
      view.requestMeasure()
      onZoom?.(next)
      return true
    }
  })
}

/**
 * 扩展单例缓存（性能组 10）：主题/语言切换时 extensions 数组会重建，
 * 此前每次都新建 chrome 主题、高亮、缩放扩展，CodeMirror 要对每个挂载的
 * 编辑器做一次全量 reconfigure（keep-alive 下最多 9 个）。
 * 颜色全部走 CSS 变量，明暗只差 chrome 的 dark 标志，所以 chrome 只需
 * 深/浅两个单例来回换，其余扩展引用恒定，reconfigure 退化为近乎空操作。
 * 语言切换不进 extensions（文案在调用时按当前语言取），天然不重建。
 */
const chromeDark = buildChrome(true)
const chromeLight = buildChrome(false)
const highlightExt = Prec.highest(syntaxHighlighting(highlight))
const zoomCache = new WeakMap<Function, Extension>()
const zoomNoop = zoomOnWheel(undefined)

export function sqlEditorExtensions(dark: boolean, syntaxOff = false, onZoom?: (size: number) => void): Extension[] {
  let zoom = zoomNoop
  if (onZoom) {
    zoom = zoomCache.get(onZoom) || zoomOnWheel(onZoom)
    zoomCache.set(onZoom, zoom)
  }
  // @uiw/react-codemirror 自带的默认高亮会在后面覆盖普通扩展，这里用最高优先级压住它
  return [
    ...(syntaxOff ? [] : [highlightExt]),
    dark ? chromeDark : chromeLight,
    statementBand,
    zoom
  ]
}
