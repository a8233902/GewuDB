import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 第三部分批次1（UX-04/07/08/09/10/41）主题对比度回归锁。
 * 直接解析 styles.css 的实际色值验算，不写死期望色：
 * 13 palette × 明暗 ×（auto + 6 强调色覆盖）全组合，
 * 小字 ≥4.5:1（WCAG AA）、禁用/非文本 ≥3:1、边框与底拉开档位。
 * 改任何 palette 色值 / ink 公式前先跑本文件。
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const css = read('src/renderer/src/styles.css')

type RGB = [number, number, number]
const parseColor = (s: string): RGB => {
  s = s.trim()
  const hex = s.match(/^#([0-9a-f]{6})$/i)
  if (hex) {
    const h = hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const rgb = s.match(/^rgba?\(([^)]+)\)$/)
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number)
    return [parts[0], parts[1], parts[2]]
  }
  throw new Error(`无法解析颜色: ${s}`)
}
const mix = (a: RGB, b: RGB, pa: number): RGB =>
  [a[0] * pa + b[0] * (1 - pa), a[1] * pa + b[1] * (1 - pa), a[2] * pa + b[2] * (1 - pa)]
const lum = (rgb: RGB): number => {
  const f = (c: number) => {
    c /= 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2])
}
const cr = (a: RGB, b: RGB): number => {
  const [la, lb] = [lum(a), lum(b)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
/** oklch → sRGB（连接色可读下限验算用，色域外钳制近似浏览器 gamut mapping） */
const oklchToSrgb = (L: number, C: number, H: number): RGB => {
  const h = (H * Math.PI) / 180
  const A = C * Math.cos(h)
  const B = C * Math.sin(h)
  let l = L + 0.3963377774 * A + 0.2158037573 * B
  let m = L - 0.1055613458 * A - 0.0638541728 * B
  let s = L - 0.0894841775 * A - 1.291485548 * B
  l = l ** 3; m = m ** 3; s = s ** 3
  const lin: RGB = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ]
  return lin.map(c => {
    c = Math.max(0, Math.min(1, c))
    return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)
  }) as RGB
}

const SURFACES = ['--bg', '--bg-2', '--bg-3', '--panel', '--panel-2', '--input-bg']
type Vars = Record<string, string>
const varsOf = (body: string): Vars => {
  const v: Vars = {}
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) v[m[1]] = m[2].trim()
  return v
}

/** palette 块（深/浅）+ 无 palette 基调 */
const palettes = new Map<string, Vars>()
for (const m of css.matchAll(/:root(\[data-theme='light'\])?\[data-palette='(\w+)'\] \{([^}]*)\}/g)) {
  palettes.set(`${m[1] ? 'light' : 'dark'}:${m[2]}`, varsOf(m[3]))
}
const baseDark = varsOf(css.match(/^:root \{([^}]*)\}/m)![1])
const baseLight = varsOf(css.match(/\/\* —— 浅色基调 —— \*\/\n:root\[data-theme='light'\] \{([^}]*)\}/)![1])
palettes.set('dark:_base', baseDark)
palettes.set('light:_base', { ...baseDark, ...baseLight })

/** 强调色覆盖（data-accent） */
const accentOverrides: Record<string, Record<string, RGB>> = { dark: {}, light: {} }
for (const m of css.matchAll(/:root(\[data-theme='light'\])?\[data-accent='(\w+)'\]\s*\{ --accent: ([^;]+);/g)) {
  accentOverrides[m[1] ? 'light' : 'dark'][m[2]] = parseColor(m[3])
}

/** 从 CSS 提取公式百分比，避免测试与实现各写一份数字 */
const inkPcts = [...css.matchAll(/--accent-ink: color-mix\(in srgb, var\(--accent\) (\d+)%, #(fff|000)\)/g)]
  .map(m => ({ pct: Number(m[1]) / 100, toward: m[2] }))
const disabledPct = Number(css.match(/--fg-disabled: color-mix\(in srgb, var\(--fg-2\) (\d+)%, var\(--bg\)\)/)![1]) / 100
const linePcts = [...css.matchAll(/:root(?:\[data-theme='light'\])?\[data-palette\] \{\n  --line: color-mix\(in srgb, var\(--fg\) (\d+)%, transparent\);\n  --line-soft: color-mix\(in srgb, var\(--fg\) (\d+)%, transparent\);\n  --line-strong: color-mix\(in srgb, var\(--fg\) (\d+)%, transparent\);/g)]
  .map(m => ({ line: Number(m[1]) / 100, soft: Number(m[2]) / 100, strong: Number(m[3]) / 100 }))

test('UX-04/08/09 对比度全组合：ink/fg-3 ≥4.5、禁用 ≥3、边框拉开（13 palette × 明暗 × 7 强调）', () => {
  assert.equal([...palettes.keys()].filter(k => !k.endsWith('_base')).length, 26, '应有 13×2 palette')
  assert.equal(Object.keys(accentOverrides.dark).length, 6)
  assert.equal(Object.keys(accentOverrides.light).length, 6)
  // ink 公式：深色混白、浅色混黑（浅色基调 + 派生区两处定义须一致）
  const darkInk = inkPcts.find(i => i.toward === 'fff')!
  const lightInks = inkPcts.filter(i => i.toward === '000')
  assert.ok(lightInks.length >= 1 && lightInks.every(i => i.pct === lightInks[0].pct), '浅色 ink 公式不一致')
  assert.equal(linePcts.length, 2, '边框派生应有深/浅两档')

  const fails: string[] = []
  const mins: Record<string, { v: number; at: string }> = {}
  const track = (key: string, v: number, at: string, floor: number) => {
    if (!mins[key] || v < mins[key].v) mins[key] = { v, at }
    if (v < floor) fails.push(`${key} ${v.toFixed(2)} < ${floor} @ ${at}`)
  }

  for (const [key, vars] of palettes) {
    const [theme, name] = key.split(':')
    const v: Vars = { ...(theme === 'dark' ? baseDark : { ...baseDark, ...baseLight }), ...vars }
    const surfs = SURFACES.map(s => ({ s, c: parseColor(v[s]) }))
    const fg = parseColor(v['--fg'])
    const fg2 = parseColor(v['--fg-2'])
    const fg3 = parseColor(v['--fg-3'])
    const bg = parseColor(v['--bg'])
    const panel = parseColor(v['--panel'])
    const panel2 = parseColor(v['--panel-2'])

    // fg-3 小字：全部常驻 surface
    for (const { s, c } of surfs) track(`fg-3/${theme}`, cr(fg3, c), `${name}${s}`, 4.5)
    // 禁用专用色：全部 surface + 禁用底
    const fgDisabled = mix(fg2, bg, disabledPct)
    const bgDisabled = mix(panel2, bg, 0.65)
    for (const { s, c } of surfs) track(`disabled/${theme}`, cr(fgDisabled, c), `${name}${s}`, 3)
    track(`disabled/${theme}`, cr(fgDisabled, bgDisabled), `${name}--bg-disabled`, 3)
    // 边框：line/line-strong 与主要底拉开（非文本装饰线不要求 3:1，但不能糊成一片）
    if (name !== '_base') {
      const lp = linePcts[theme === 'dark' ? 0 : 1]
      for (const s of ['--bg', '--bg-2', '--panel']) {
        const c = parseColor(v[s])
        track(`line/${theme}`, cr(mix(fg, c, lp.line), c), `${name}${s}`, theme === 'dark' ? 1.6 : 1.45)
        track(`line-strong/${theme}`, cr(mix(fg, c, lp.strong), c), `${name}${s}`, theme === 'dark' ? 2.2 : 1.9)
      }
    }
    // accent-ink 小字 + chip tint + 焦点环（ring = ink）
    const accents: Array<[string, RGB]> = [
      ['auto', parseColor(v['--accent'])],
      ...Object.entries(accentOverrides[theme])
    ]
    for (const [an, acc] of accents) {
      const ink = theme === 'dark'
        ? mix(acc, [255, 255, 255], darkInk.pct)
        : mix(acc, [0, 0, 0], lightInks[0].pct)
      for (const { s, c } of surfs) track(`ink/${theme}`, cr(ink, c), `${name}/${an}${s}`, 4.5)
      track(`ink-chip/${theme}`, cr(ink, mix(acc, panel, 0.18)), `${name}/${an} chip18`, 4.5)
      // tb-btn active 按下态 accent 38% tint 上图标（非文本 ≥3）
      track(`ink-tint38/${theme}`, cr(ink, mix(acc, panel, 0.38)), `${name}/${an} tint38`, 3)
    }
  }
  assert.deepEqual(fails, [], `对比度不达标:\n${fails.slice(0, 20).join('\n')}`)
  // 留痕：把各指标最低值打进测试输出，方便人工核对余量
  for (const [k, m] of Object.entries(mins).sort()) console.log(`  min ${k}: ${m.v.toFixed(2)} @ ${m.at}`)
})

test('UX-07 mark / find-hit 实底深字 ≥4.5（深浅统一）', () => {
  const grab = (name: string) => [...css.matchAll(new RegExp(`${name}: (#[0-9a-f]{6})`, 'gi'))].map(m => parseColor(m[1]))
  const [markBg] = grab('--mark-bg')
  const [markFg] = grab('--mark-fg')
  assert.ok(cr(markBg, markFg) >= 4.5, `mark ${cr(markBg, markFg).toFixed(2)}`)
  const findBg = grab('--find-hit-bg')
  const findActive = grab('--find-hit-active-bg')
  const findFg = grab('--find-hit-fg')
  assert.equal(findBg.length, 2, 'find-hit 应有深/浅两档')
  for (let i = 0; i < 2; i++) {
    assert.ok(cr(findBg[i], findFg[i]) >= 4.5, `find-hit[${i}] ${cr(findBg[i], findFg[i]).toFixed(2)}`)
    assert.ok(cr(findActive[i], findFg[i]) >= 4.5, `find-hit-active[${i}] ${cr(findActive[i], findFg[i]).toFixed(2)}`)
  }
  // DDL / 树 mark 走实底 token，不再半透明黄底保留着色
  assert.ok(!css.includes('rgba(234, 179, 8'), 'DDL mark 半透明黄底残留')
  assert.match(css, /\.tbl-hover-ddl mark \{[^}]*background: var\(--mark-bg\)/)
  assert.match(css, /\.tprops-ddl mark, \.tprops-stmt mark \{[^}]*background: var\(--mark-bg\)/)
  assert.match(css, /\.tree-row \.label mark \{[^}]*background: var\(--mark-bg\)/)
})

test('UX-04 前景不再直用 --accent / --accent-2（CSS + TSX）', () => {
  assert.ok(!/(^|[^-])color: var\(--accent(-2)?\);/.test(css), 'styles.css 仍有 color: var(--accent)')
  assert.ok(!/border(-top|-bottom)?-color: var\(--accent(-2)?\);/.test(css), 'styles.css 仍有 border-color: var(--accent)')
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap(f => {
      const p = join(dir, f)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tsx') ? [p] : []
    })
  for (const f of walk(join(process.cwd(), 'src/renderer/src'))) {
    const s = readFileSync(f, 'utf8')
    assert.ok(!s.includes("'var(--accent)'") && !s.includes('"var(--accent)"'),
      `${f} 仍直用 var(--accent) 作前景，应改 --accent-ink`)
  }
})

test('UX-08 焦点环双环 + ring 实色；UX-09 禁用不用 opacity 压字', () => {
  assert.match(css, /--ring: var\(--accent-ink\);/)
  assert.match(css, /:focus-visible \{ outline: none; box-shadow: 0 0 0 2px var\(--bg\), 0 0 0 4px var\(--ring\);/)
  assert.ok(!/:disabled \{[^}]*opacity: \./.test(css), '仍有 :disabled opacity 压字')
  assert.ok(!/\.disabled \{[^}]*opacity: \./.test(css), '仍有 .disabled opacity 压字')
  assert.match(css, /\.btn:disabled \{ color: var\(--fg-disabled\)/)
  assert.match(css, /\.menu-item:disabled \{ color: var\(--fg-disabled\)/)
  assert.match(css, /\.context-item\.disabled \{ color: var\(--fg-disabled\)/)
})

test('UX-10 accent 缺省 auto 一致 / 未定义变量补齐 / 连接色可读下限', () => {
  const appearance = read('src/renderer/src/appearance.ts')
  const options = read('src/renderer/src/components/OptionsDialog.tsx')
  assert.match(appearance, /data-accent', s\.accent \|\| 'auto'/)
  assert.ok(!options.includes("accent || 'blue'"), 'OptionsDialog accent 缺省仍回退 blue')
  assert.match(options, /settings\.accent \|\| 'auto'/)
  for (const token of ['--danger:', '--fg-1:', '--muted:', '--fg-disabled:', '--mark-bg:']) {
    assert.ok(css.includes(token), `${token} 未定义`)
  }
  // 连接色：只保留色相，明度钳制；任意色相在各 palette 侧栏底（bg-2）上 ≥4.5
  assert.match(css, /oklch\(from var\(--conn-color, var\(--fg\)\) max\(l, 0\.78\) min\(c, 0\.14\) h\)/)
  assert.match(css, /oklch\(from var\(--conn-color, var\(--fg\)\) min\(l, 0\.42\) min\(c, 0\.14\) h\)/)
  for (const [key, vars] of palettes) {
    if (key.endsWith('_base')) continue
    const [theme, name] = key.split(':')
    const bg2 = parseColor(vars['--bg-2'])
    const L = theme === 'dark' ? 0.78 : 0.42
    for (let H = 0; H < 360; H += 10) {
      const ratio = cr(oklchToSrgb(L, 0.14, H), bg2)
      assert.ok(ratio >= 4.5, `conn ${theme}/${name} H${H} ${ratio.toFixed(2)} < 4.5`)
    }
  }
})

test('UX-41 pearl 深色明度阶梯：bg<bg-2<panel<panel-2、bg<grid<panel 且档位拉开', () => {
  const pearl = palettes.get('dark:pearl')!
  const bg = parseColor(pearl['--bg'])
  const bg2 = parseColor(pearl['--bg-2'])
  const panel = parseColor(pearl['--panel'])
  const panel2 = parseColor(pearl['--panel-2'])
  const grid = mix(bg, [40, 40, 40], 0.55) // --grid-bg 派生公式
  assert.ok(lum(bg) < lum(bg2) && lum(bg2) < lum(panel) && lum(bg) < lum(grid) && lum(grid) < lum(panel) && lum(panel) < lum(panel2),
    'pearl 明度顺序不对')
  assert.ok(cr(bg, panel) >= 1.2, `pearl bg/panel ${cr(bg, panel).toFixed(2)} < 1.2（旧 1.10）`)
  assert.ok(cr(panel, grid) >= 1.1, `pearl panel/grid ${cr(panel, grid).toFixed(2)} < 1.1（旧 1.06）`)
  assert.ok(cr(bg, bg2) >= 1.08, `pearl bg/bg-2 ${cr(bg, bg2).toFixed(2)}`)
})

test('网格斑马纹柔和低对比：与底色拉开一小档、hover 再高一档', () => {
  for (const [name, vars] of [['dark', baseDark], ['light', { ...baseDark, ...baseLight }]] as const) {
    const bg = parseColor(vars['--grid-bg'])
    const stripe = parseColor(vars['--grid-stripe-bg'])
    const hover = parseColor(vars['--grid-hover-bg'])
    const cs = cr(bg, stripe)
    assert.ok(cs >= 1.03 && cs <= 1.18, `${name} 斑马纹/底色 ${cs.toFixed(2)} 不在柔和区间`)
    assert.ok(cr(bg, hover) > cs, `${name} hover 应比斑马纹再明显一档`)
    // 正文色在斑马纹上仍达 AA
    assert.ok(cr(parseColor(vars['--fg']), stripe) >= 4.5, `${name} 正文/斑马纹 < 4.5`)
  }
  // B2 微斑马基底色值锁定：深 #282828/#2e2f31、浅 #ffffff/#f7f7f8
  assert.equal(baseDark['--grid-bg'], '#282828')
  assert.equal(baseDark['--grid-stripe-bg'], '#2e2f31')
  assert.equal(baseLight['--grid-bg'], '#ffffff')
  assert.equal(baseLight['--grid-stripe-bg'], '#f7f7f8')
  // palette 派生同等微差：深色掺 4% fg（对比 1.09–1.11）、浅色掺 50% bg-2（1.04–1.10）
  assert.match(css, /--grid-stripe-bg: color-mix\(in srgb, var\(--grid-bg\) 96%, var\(--fg\)\)/)
  assert.match(css, /--grid-stripe-bg: color-mix\(in srgb, var\(--bg-2\) 50%, var\(--panel\)\)/)
  for (const [key, vars] of palettes) {
    if (key.endsWith('_base')) continue
    const [theme, name] = key.split(':')
    const v: Vars = { ...(theme === 'dark' ? baseDark : { ...baseDark, ...baseLight }), ...vars }
    const grid = theme === 'dark' ? mix(parseColor(v['--bg']), [40, 40, 40], 0.55) : parseColor(v['--panel'])
    const stripe = theme === 'dark'
      ? mix(grid, parseColor(v['--fg']), 0.96)
      : mix(parseColor(v['--bg-2']), parseColor(v['--panel']), 0.5)
    const cs = cr(grid, stripe)
    assert.ok(cs >= 1.04 && cs <= 1.12, `${theme}/${name} B2 斑马纹/底色 ${cs.toFixed(3)} 不在微差区间`)
    assert.ok(cr(parseColor(v['--fg']), stripe) >= 4.5, `${theme}/${name} 正文/斑马纹 < 4.5`)
  }
})

test('D-11 列选中与整行/多行选中同一蓝色阶梯（col-selected 不得回退到 accent 混色）', () => {
  // 基础主题（默认 palette，不带 data-palette）必须自带 --grid-sel-fg：
  // 否则 tr.selected td 的 color: var(--grid-sel-fg) 落到 unset，只能继承正文灰
  assert.match(css, /--grid-sel-fg: #ffffff;/, '暗色基础主题缺 --grid-sel-fg')
  assert.match(css, /--grid-sel-fg: #0f2542;/, '亮色基础主题缺 --grid-sel-fg')
  // 列体用整行选中底、列表头用行号列底（深一档）并带 3px 底部色条锚点
  assert.match(css, /\.dtable th\.col-selected \{[^}]*background: var\(--grid-sel-rownum-bg\)[^}]*color: var\(--grid-sel-fg\)[^}]*box-shadow: inset 0 -3px 0 var\(--grid-sel-border\)/)
  assert.match(css, /\.dtable td\.col-selected \{[^}]*background: var\(--grid-sel-bg\)[^}]*color: var\(--grid-sel-fg\)/)
  // 旧公式 accent 15%/30% 混网格底（暗色仅 1.23:1 一层灰）不得回归
  assert.ok(!/\.dtable (th|td)\.col-selected \{[^}]*var\(--accent\)/.test(css), 'col-selected 不应再用 accent 混色')
  // 选中列内单元格悬停：在选中底上混 --fg（暗色提亮、亮色压深，方向随主题自动正确）
  assert.match(css, /\.dtable td\.col-selected:hover \{[^}]*color-mix\(in srgb, var\(--grid-sel-bg\) 86%, var\(--fg\)\)/)
})
