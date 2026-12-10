// 生成 GewuDB 应用图标（方案 C：网格切片）
// 纯 Node 实现：几何光栅化 + 手写 PNG 编码 + ICO 打包，无第三方依赖。
// 用法：node scripts/make-icon.mjs

import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUILD = join(ROOT, 'build')

const C = {
  bg: [0x0b, 0x12, 0x20],
  dim: [0x26, 0x34, 0x49],
  dimSmall: [0x33, 0x47, 0x64],
  accent: [0x4d, 0x8d, 0xff],
  cyan: [0x22, 0xd3, 0xee],
}

// ---------- 几何 ----------

function inRoundRect(px, py, x, y, w, h, r) {
  if (px < x || px > x + w || py < y || py > y + h) return false
  if (r <= 0) return true
  const cx = Math.min(Math.max(px, x + r), x + w - r)
  const cy = Math.min(Math.max(py, y + r), y + h - r)
  const dx = px - cx
  const dy = py - cy
  return dx * dx + dy * dy <= r * r
}

function geometry(size) {
  const small = size < 32

  // 16px：九格在 16 个像素里无法产生列间隔，改为像素对齐的三条横杠，
  // 保住「表格行」的结构语义，同时避免小数坐标被抗锯齿糊掉。
  if (size <= 16) {
    const pad = 2
    const gap = 1
    const avail = size - pad * 2 - gap * 2
    const base = Math.floor(avail / 3)
    const heights = [base + (avail - base * 3), base, base]
    const barW = size - pad * 2
    const cells = []
    let y = pad
    for (let row = 0; row < 3; row++) {
      cells.push({
        x: pad,
        y,
        w: barW,
        h: heights[row],
        col: row === 0 ? C.accent : C.dimSmall,
      })
      y += heights[row] + gap
    }
    return { size, outerR: size * 0.234, cellR: 1, cells }
  }

  const pad = size * (small ? 0.156 : 0.164)
  const gap = size * (small ? 0.0625 : 0.0547)
  const cell = (size - pad * 2 - gap * 2) / 3
  const cellR = Math.max(0.6, cell * 0.21)
  const dim = small ? C.dimSmall : C.dim

  const cells = []
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      let color = dim
      if (row === 0) color = C.accent
      else if (row === 2 && col === 2) color = C.cyan
      cells.push({
        x: pad + col * (cell + gap),
        y: pad + row * (cell + gap),
        w: cell,
        h: cell,
        col: color,
      })
    }
  }
  return { size, outerR: size * 0.234, cellR, cells }
}

// ---------- 光栅化 ----------

let _r = 0
let _g = 0
let _b = 0
let _a = 0

function shade(px, py, G) {
  const { size } = G
  if (!inRoundRect(px, py, 0, 0, size, size, G.outerR)) {
    _r = _g = _b = _a = 0
    return
  }
  _r = C.bg[0]
  _g = C.bg[1]
  _b = C.bg[2]
  _a = 1
  const cells = G.cells
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]
    if (inRoundRect(px, py, c.x, c.y, c.w, c.h, G.cellR)) {
      const col = c.col
      _r = col[0]
      _g = col[1]
      _b = col[2]
      return
    }
  }
}

function render(size, ss) {
  const G = geometry(size)
  const out = Buffer.alloc(size * size * 4)
  const inv = 1 / (ss * ss)
  const step = 1 / ss
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ar = 0
      let ag = 0
      let ab = 0
      let aa = 0
      for (let sy = 0; sy < ss; sy++) {
        const py = y + (sy + 0.5) * step
        for (let sx = 0; sx < ss; sx++) {
          shade(x + (sx + 0.5) * step, py, G)
          if (_a === 0) continue
          ar += _r * _a
          ag += _g * _a
          ab += _b * _a
          aa += _a
        }
      }
      const i = (y * size + x) * 4
      if (aa > 0) {
        out[i] = Math.round(ar / aa)
        out[i + 1] = Math.round(ag / aa)
        out[i + 2] = Math.round(ab / aa)
        out[i + 3] = Math.round(aa * inv * 255)
      }
    }
  }
  return out
}

// ---------- PNG ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}

function encodePNG(w, h, rgba) {
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- ICO ----------

function encodeICO(images) {
  const head = Buffer.alloc(6)
  head.writeUInt16LE(0, 0)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  const entries = []
  const bodies = []
  let offset = 6 + 16 * images.length
  for (const { size, data } of images) {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size
    e[1] = size >= 256 ? 0 : size
    e[2] = 0
    e[3] = 0
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(data.length, 8)
    e.writeUInt32LE(offset, 12)
    entries.push(e)
    bodies.push(data)
    offset += data.length
  }
  return Buffer.concat([head, ...entries, ...bodies])
}

// ---------- 主流程 ----------

const SIZES = [16, 24, 32, 48, 64, 128, 256]
mkdirSync(BUILD, { recursive: true })

const pngs = []
for (const size of SIZES) {
  const ss = size <= 32 ? 8 : 4
  const t0 = Date.now()
  const rgba = render(size, ss)
  const data = encodePNG(size, size, rgba)
  pngs.push({ size, data })
  console.log(`  ${String(size).padStart(3)}px  超采样 ${ss}x  ${String(data.length).padStart(6)} B  ${Date.now() - t0}ms`)
}

const ico = encodeICO(pngs)
writeFileSync(join(BUILD, 'icon-multi.ico'), ico)
writeFileSync(join(BUILD, 'icon.ico'), ico)
writeFileSync(join(BUILD, 'icon.png'), pngs.find(p => p.size === 256).data)
writeFileSync(join(BUILD, 'tray-32.png'), pngs.find(p => p.size === 32).data)

console.log('icon-multi.ico', ico.length, 'B')
writeFileSync(join(tmpdir(), 'gewudb-tray-32.b64'), pngs.find(p => p.size === 32).data.toString('base64'))
console.log('托盘 base64 →', join(tmpdir(), 'gewudb-tray-32.b64'))

// ---------- 小尺寸验收图（仅调试用，输出到临时目录） ----------

if (process.argv.includes('--preview')) {
  const navBg = [0x12, 0x14, 0x18]
  const items = [
    { size: 16, scale: 8 },
    { size: 24, scale: 6 },
    { size: 32, scale: 5 },
    { size: 48, scale: 4 },
    { size: 64, scale: 3 },
  ]
  const gap = 18
  const H = 64 * 3 + gap * 2
  const W = items.reduce((s, it) => s + it.size * it.scale, 0) + gap * (items.length + 1)
  const canvas = Buffer.alloc(W * H * 4)
  for (let i = 0; i < W * H; i++) {
    canvas[i * 4] = navBg[0]
    canvas[i * 4 + 1] = navBg[1]
    canvas[i * 4 + 2] = navBg[2]
    canvas[i * 4 + 3] = 255
  }

  let x0 = gap
  for (const it of items) {
    const rgba = render(it.size, it.size <= 32 ? 8 : 4)
    const n = it.size * it.scale
    const y0 = Math.round((H - n) / 2)
    for (let y = 0; y < n; y++) {
      const sy = Math.floor(y / it.scale)
      for (let x = 0; x < n; x++) {
        const sx = Math.floor(x / it.scale)
        const si = (sy * it.size + sx) * 4
        const a = rgba[si + 3] / 255
        if (a === 0) continue
        const di = ((y0 + y) * W + x0 + x) * 4
        for (let k = 0; k < 3; k++) {
          canvas[di + k] = Math.round(rgba[si + k] * a + canvas[di + k] * (1 - a))
        }
      }
    }
    x0 += n + gap
  }
  const out = join(tmpdir(), 'gewudb-icon-strip.png')
  writeFileSync(out, encodePNG(W, H, canvas))
  console.log('验收图', out)
}
