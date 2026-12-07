// Turns Flora scene references into pixel backdrops with codixel's core.
// Usage: node tools/scenes.cjs above=a.png below=b.png
// Writes assets/scenes-preview.png and assets/scenes.json: { [name]: { w, h, px: 0xrrggbb[] } }.
// The TUI scales a backdrop to the terminal with nearest-neighbour, so pixels stay crisp.
const path = require("path")
const fs = require("fs")
const P = require(path.join(process.env.HOME, ".claude/skills/codixel/core/pixel.js"))

const WIDTH = 320 // about a wide terminal's columns; the TUI only ever scales a little
const out = path.join(__dirname, "..", "assets")
const scenes = Object.fromEntries(process.argv.slice(2).map((a) => a.split("=")))
if (!Object.keys(scenes).length) throw new Error("usage: node tools/scenes.cjs above=a.png below=b.png")

const result = {}
const sheet = []
for (const [name, file] of Object.entries(scenes)) {
  const src = P.load(file)
  // Quantize at full size, then shrink with mode so flat bands stay flat.
  const { buf } = P.quantize(src, 24, { dither: true })
  const px = P.cleanup(P.resize(buf, WIDTH, { mode: true }), { tol: 20 })
  result[name] = { w: px.w, h: px.h, px: Array.from(px.px, (c) => ((c & 255) << 16) | (c & 0xff00) | ((c >>> 16) & 255)) }
  sheet.push({ buf: px, label: `${name} ${px.w}x${px.h}`, scale: 3 })
}
fs.mkdirSync(out, { recursive: true })
P.save(P.sheet(sheet, { cols: 1 }), path.join(out, "scenes-preview.png"))
fs.writeFileSync(path.join(out, "scenes.json"), JSON.stringify(result))
console.log("wrote assets/scenes-preview.png and assets/scenes.json:", Object.keys(scenes).join(", "))
