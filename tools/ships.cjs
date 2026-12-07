// Turns Flora reference lineups (4 ships, side view, white background, smallest to largest) into
// pixel sprites with codixel's core.
// Usage: node tools/ships.cjs sail=a.png furled=b.png wreck=c.png bones=d.png
// Writes assets/ships-preview.png (for checking) and assets/ships.json (for the TUI):
// { [machineType]: { [pose]: { w, h, px: 0xrrggbb[] with -1 for clear } } }
const path = require("path")
const fs = require("fs")
const P = require(path.join(process.env.HOME, ".claude/skills/codixel/core/pixel.js"))

const out = path.join(__dirname, "..", "assets")
const poses = Object.fromEntries(process.argv.slice(2).map((a) => a.split("=")))
if (!Object.keys(poses).length) throw new Error("usage: node tools/ships.cjs sail=lineup.png [furled=...] ...")
// In-game widths in pixels (one terminal column each), by `boat` machine type.
const SIZES = { small: 14, default: 22, large: 32, xlarge: 44 }

/** The ships of a lineup, left to right, background removed. */
function shipsOf(file) {
  const full = P.removeBg(P.load(file), { tol: 40, erode: 1, flood: false })
  const solid = (x) => {
    for (let y = 0; y < full.h; y++) if (full.px[y * full.w + x] >>> 24) return true
    return false
  }
  const runs = []
  let start = -1
  for (let x = 0; x <= full.w; x++) {
    const on = x < full.w && solid(x)
    if (on && start < 0) start = x
    if (!on && start >= 0) {
      if (x - start > full.w * 0.03) runs.push([start, x])
      start = -1
    }
  }
  if (runs.length !== 4) throw new Error(`${file}: expected 4 ships, found ${runs.length}`)
  return { full, ships: runs.map(([x0, x1]) => P.trim(P.crop(full, x0, 0, x1 - x0, full.h), 0)) }
}

const result = {}
const sheet = []
for (const [pose, file] of Object.entries(poses)) {
  const { full, ships } = shipsOf(file)
  sheet.push({ buf: P.resize(full, 480), label: pose })
  let palette
  Object.entries(SIZES).forEach(([type, width], i) => {
    // Quantize at full size, one palette per pose, then average-shrink with a low alpha cut so 1px
    // masts and flags survive, and snap back to the palette.
    const q = P.quantize(ships[i], 14, palette ? { palette } : { dither: true })
    palette ??= q.palette
    let px = P.resize(q.buf, width, { alpha: 0.2 })
    px = P.quantize(px, 14, { palette }).buf
    px = P.cleanup(px, { tol: 20, keepLone: true })
    // codixel packs ABGR; the TUI wants 0xrrggbb.
    const rgb = Array.from(px.px, (c) => (c >>> 24 ? ((c & 255) << 16) | (c & 0xff00) | ((c >>> 16) & 255) : -1))
    ;(result[type] ??= {})[pose] = { w: px.w, h: px.h, px: rgb }
    sheet.push({ buf: px, label: `${type}`, scale: 6 })
  })
}

fs.mkdirSync(out, { recursive: true })
P.save(P.sheet(sheet, { cols: 5, fit: 150 }), path.join(out, "ships-preview.png"))
fs.writeFileSync(path.join(out, "ships.json"), JSON.stringify(result))
console.log("wrote assets/ships-preview.png and assets/ships.json:", Object.keys(poses).join(", "))
