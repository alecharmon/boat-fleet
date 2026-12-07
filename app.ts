import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createInterface } from "node:readline"
import { drawShader, type Frame, type Key, matchesShortcut, runApp, split, text, truncate, wrap } from "tui"

// A pixel-art harbor of your boat sandboxes. Live ones float at sea, sized by machine type; stopped
// ones lie in a graveyard under the water. Auth and data go through the `boat` CLI, so its login
// (`boat login`) is the only one there is. BOAT_FLEET_DEMO=1 runs on a made-up fleet instead.
const BOAT = process.env.BOAT_BIN ?? "boat"
const DEMO = process.env.BOAT_FLEET_DEMO === "1"
const here = import.meta.dirname

// ---------- assets (made by tools/ships.cjs and tools/scenes.cjs) ----------

interface Sprite {
  w: number
  h: number
  px: number[] // 0xrrggbb, -1 clear
  deck: number // the row the crew stands on
}
type Pose = "sail" | "furled" | "wreck" | "bones"
const SHIPS: Record<string, Record<Pose, Sprite>> = JSON.parse(readFileSync(`${here}/assets/ships.json`, "utf8"))
const SCENES: Record<"above" | "below" | "above_night" | "below_night", { w: number; h: number; px: number[] }> = JSON.parse(
  readFileSync(`${here}/assets/scenes.json`, "utf8"),
)
// The beach in the art sweeps out across the bottom of the sea. Below the middle, pull each row's
// sea leftwards over the sand so the foam line runs down the left in a gentle curve instead. The
// night art is too dark to find its own shoreline, but it has the day's layout, so both use the day's.
{
  const { w, h, px } = SCENES.above
  const water = (c: number) => (c & 255) > ((c >> 16) & 255) + 30 && ((c >> 16) & 255) < 200
  const edge = Array.from({ length: h }, (_, y) => {
    let run = 0
    for (let x = 0; x < w; x++) {
      run = water(px[y * w + x]!) ? run + 1 : 0
      if (run >= 8) return x - 7
    }
    return w
  })
  const y0 = Math.round(h * 0.62)
  for (let y = y0 + 1; y < h; y++) if (edge[y]! < edge[y - 1]! || edge[y]! >= w) edge[y] = edge[y - 1]!
  for (const scene of [SCENES.above, SCENES.above_night]) {
    for (let y = y0; y < h; y++) {
      const cap = Math.round(edge[y0]! + (y - y0) * 0.4)
      if (edge[y]! <= cap) continue
      const shift = edge[y]! - cap - 2
      const row = scene.px.slice(y * w, (y + 1) * w)
      for (let x = cap; x < w; x++) {
        let src = x + shift
        if (src >= w) src = edge[y]! + 30 + ((src - w) % Math.max(1, w - edge[y]! - 30)) // wrap round into open sea
        scene.px[y * w + x] = row[Math.min(w - 1, src)]!
      }
      // Grass doesn't run into the sea: a strip of this row's sand before the foam.
      const sand = row[Math.max(0, edge[y]! - 4)]!
      for (let x = Math.max(0, cap - 7); x < cap; x++) {
        const c = scene.px[y * w + x]!
        const [r, g, b] = [(c >> 16) & 255, (c >> 8) & 255, c & 255]
        if (g > r + 10 || (b > r && b > 60 && scene === SCENES.above)) scene.px[y * w + x] = sand
      }
    }
  }
}
// Where the shore ends on each row of the sea backdrop, in its pixels: the start of the first run of
// open water from the left. Wave crests out at sea are too short to count as land.
const SHORE: number[] = (() => {
  const { w, h, px } = SCENES.above
  const water = (c: number) => (c & 255) > ((c >> 16) & 255) + 30 && ((c >> 16) & 255) < 200
  const edge = Array.from({ length: h }, (_, y) => {
    let run = 0
    for (let x = 0; x < w; x++) {
      run = water(px[y * w + x]!) ? run + 1 : 0
      if (run >= 8) return x - 7
    }
    return w
  })
  // Rows above the horizon are sky, not land; and a ship's hull reaches a row or two lower.
  return edge.map((_, y) => Math.max(...edge.slice(y, y + 3).map((e, i) => (y + i < h * 0.12 ? 0 : e))))
})()

for (const poses of Object.values(SHIPS))
  for (const s of Object.values(poses)) {
    // The deck: the top row that is mostly dark wood, so crew stand on the hull, not in the sails.
    s.deck = Math.floor(s.h * 0.7)
    for (let r = 0; r < s.h; r++) {
      let wood = 0
      for (let c = 0; c < s.w; c++) {
        const v = s.px[r * s.w + c]!
        if (v < 0) continue
        const [R, G, B] = [(v >> 16) & 255, (v >> 8) & 255, v & 255]
        if (R > G && G >= B && R - B > 30 && (R + G + B) / 3 < 150) wood++
      }
      if (wood >= s.w * 0.45) {
        s.deck = r
        break
      }
    }
  }
const shipOf = (type: string) => SHIPS[type] ?? SHIPS.default!

/** The size of a ship at a scale, without making it. */
const sizeAt = (type: string, pose: Pose, k: number) => {
  const s = shipOf(type)[pose]
  return { w: Math.max(3, Math.round(s.w * k)), h: Math.max(3, Math.round(s.h * k)) }
}
const scaled = new Map<string, Sprite>()
/** A ship at a scale, nearest-neighbour so pixels stay crisp, cached per 0.05 step. */
function look(type: string, pose: Pose, scale: number): Sprite {
  const k = Math.max(0.3, Math.round(scale * 20) / 20)
  const key = `${type}:${pose}:${k}`
  let out = scaled.get(key)
  if (!out) {
    const src = shipOf(type)[pose]
    const { w, h } = sizeAt(type, pose, k)
    const px = new Array<number>(w * h)
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++)
        px[j * w + i] = src.px[Math.min(src.h - 1, Math.floor(((j + 0.5) * src.h) / h)) * src.w + Math.min(src.w - 1, Math.floor(((i + 0.5) * src.w) / w))]!
    out = { w, h, px, deck: Math.min(h - 1, Math.round((src.deck * h) / src.h)) }
    scaled.set(key, out)
  }
  return out
}
const CREW: Record<string, number> = { small: 1, default: 2, large: 3, xlarge: 4 }

// ---------- the fleet ----------

interface Box {
  id: string
  name: string
  state: string
  type: string
  health: string
  createdAt: string
  stoppedAt: string | null
  archiveAfter: string | null
  dataExpiredAt: string | null
}
interface Line {
  id: string
  at: number
  kind: "prompt" | "reply" | "tool" | "info"
  text: string
}
type Region = "sea" | "deep"
const regionOf = (state: string): Region =>
  ["stopped", "stopping", "archived", "archiving"].includes(state) ? "deep" : "sea"

let boxes: Box[] = []
let working = new Set<string>()
// Which agents each live sandbox runs: the harnesses of its running conversations, newest first,
// and the last one used, so an idle ship still says whose it is.
let agents = new Map<string, { running: string[]; last: string; model: string }>()

/** Each harness boat can run, with a color for its flags, crew and name tag. */
const HARNESSES: { key: string; name: string; color: number }[] = [
  { key: "claude", name: "claude", color: 0xd97757 },
  { key: "codex", name: "codex", color: 0x10a37f },
  { key: "pi", name: "pi", color: 0xb36ae0 },
  { key: "opencode", name: "opencode", color: 0x9aa3ad },
  { key: "prime", name: "prime", color: 0xf2efe6 },
  { key: "kimi", name: "kimi", color: 0x45dec5 },
  { key: "mistral", name: "mistral", color: 0xffc400 },
  { key: "antigravity", name: "antigravity", color: 0x4285f4 },
]
/** A harness by the name boat reports ("claude-code", "codex", …); unknown ones get grey. */
const harness = (raw: string) => HARNESSES.find((h) => raw.startsWith(h.key)) ?? { key: raw, name: raw, color: 0x9aa3ad }
const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}` as `#${string}`
let loaded = false
let selId = ""
let lastSea = ""
let lastDeep = ""
let message = "loading fleet…"
/** The box over the harbor, if one is open, and how far the events in it are scrolled back. */
let panel: "help" | "events" | "details" | null = null
let scrollBack = 0
const desktopUrls = new Map<string, string>()
const HELP: [string, string][] = [
  ["← → tab", "choose a ship"],
  ["↓ / k", "dive to the graveyard"],
  ["↑ / k", "surface"],
  ["⏎ / d", "open the desktop"],
  ["e", "events (↑↓ to scroll)"],
  ["i", "details"],
  ["r", "resume (raise a wreck)"],
  ["s s", "stop (fire a cannonball)"],
  ["x x", "delete, for good"],
  ["g", "refresh"],
  ["?", "this help"],
  ["q", "quit"],
]
let confirm: { action: "stop" | "delete"; id: string } | null = null
let lines: Line[] = []
let follower: ChildProcess | null = null
let followingId = ""
// What we did that the next list may not show yet: it wins until the list agrees, or a while passes.
const pending = new Map<string, { state: string; at: number }>()
const deleted = new Map<string, number>()

function boatJson(args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(BOAT, [...args, "--json"], { maxBuffer: 64 << 20 }, (err, out, errOut) =>
      err ? reject(new Error((errOut || err.message).trim().split("\n").pop())) : resolve(out),
    ),
  )
}
const jsonl = (out: string) => out.split("\n").filter(Boolean).map((l) => JSON.parse(l))

type Agents = typeof agents
async function fetchFleet(): Promise<{ list: Box[]; agents: Agents }> {
  if (DEMO) return demo.fleet()
  const list = (JSON.parse(await boatJson(["list", "--all"])) as { sandboxes: Box[] }).sandboxes
  // ponytail: one `convos` call per live sandbox; fine for tens, batch if the API grows an endpoint
  const live = list.filter((b) => regionOf(b.state) === "sea")
  const found = await Promise.all(
    live.map((b) =>
      boatJson(["convos", b.id])
        .then((o) => {
          const convos = jsonl(o)
            .map((r) => r.data ?? {})
            .sort((x, y) => String(y.lastPromptAt).localeCompare(String(x.lastPromptAt)))
          const running = [...new Set(convos.filter((c) => c.running).map((c) => String(c.lastHarness ?? "agent")))]
          const latest = convos.find((c) => c.running) ?? convos[0]
          return { running, last: String(latest?.lastHarness ?? ""), model: String(latest?.lastModel ?? "") }
        })
        .catch(() => ({ running: [], last: "", model: "" })),
    ),
  )
  return { list, agents: new Map(live.map((b, i) => [b.id, found[i]!])) }
}

async function refresh() {
  try {
    const { list, agents: found } = await fetchFleet()
    const now = Date.now()
    const next = list
      .filter((b) => !(deleted.has(b.id) && now - deleted.get(b.id)! < 90_000))
      .map((b) => {
        const p = pending.get(b.id)
        if (!p) return b
        if (regionOf(b.state) === regionOf(p.state) || now - p.at > 90_000) {
          pending.delete(b.id)
          return b
        }
        return { ...b, state: p.state }
      })
    // A sandbox that changed region since the last list sinks or floats up.
    const before = new Map(boxes.map((b) => [b.id, regionOf(b.state)]))
    for (const b of next) {
      const was = before.get(b.id)
      if (was && was !== regionOf(b.state)) startMove(b.id, regionOf(b.state))
    }
    boxes = next
    agents = found
    working = new Set([...found].filter(([, a]) => a.running.length).map(([id]) => id))
    if (!boxes.some((b) => b.id === selId)) selId = seaList()[0]?.id ?? deepList()[0]?.id ?? ""
    if (!loaded) message = ""
    loaded = true
  } catch (e) {
    message = `boat list failed: ${(e as Error).message}`
  }
}

// Big ships take the far lanes and small ones the near, so nothing hides behind a bigger ship.
const SIZE_ORDER = ["xlarge", "large", "default", "small"]
const seaList = () =>
  boxes
    .filter((b) => regionOf(b.state) === "sea")
    .sort((a, b) => SIZE_ORDER.indexOf(a.type) - SIZE_ORDER.indexOf(b.type) || a.createdAt.localeCompare(b.createdAt))
const deepList = () =>
  boxes
    .filter((b) => regionOf(b.state) === "deep")
    .sort((a, b) => (b.stoppedAt ?? b.createdAt).localeCompare(a.stoppedAt ?? a.createdAt))
const current = () => boxes.find((b) => b.id === selId)

/** Sets a sandbox's state here before the list shows it: what makes a ship sink or rise at once. */
function setLocal(id: string, state: string) {
  const b = boxes.find((x) => x.id === id)
  if (!b) return
  if (regionOf(b.state) !== regionOf(state)) startMove(id, regionOf(state))
  b.state = state
  if (state === "stopping") b.stoppedAt = new Date().toISOString()
  pending.set(id, { state, at: Date.now() })
}

// ---------- the agent's events ----------

function describe(ev: any): Line[] {
  const d = ev.data ?? {}
  const body = d.data ?? {}
  const at = d.timestamp ?? Date.now()
  const flat = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim()
  if (ev.event !== "chat") return []
  if (d.type === "prompt") return [{ id: d.id, at, kind: "prompt", text: flat(body.prompt) }]
  const out: Line[] = []
  for (const [i, t] of (body.tools ?? []).entries()) {
    const input = t.use?.input ?? {}
    const arg = input.command ?? input.file_path ?? input.path ?? input.url ?? JSON.stringify(input)
    out.push({ id: `${d.id}:t${i}`, at, kind: "tool", text: `${t.use?.name ?? "tool"} ${flat(arg)}` })
  }
  if (flat(body.content)) out.push({ id: d.id, at, kind: "reply", text: flat(body.content) })
  return out
}

/** Streams the selected sandbox's agent events into `lines`. */
function follow(box: Box) {
  if (box.id === followingId) return
  follower?.kill()
  follower = null
  followingId = box.id
  if (DEMO) {
    lines = demo.events(box)
    return
  }
  lines = [{ id: "-", at: Date.now(), kind: "info", text: "reading events…" }]
  const args = ["events", box.id, "--json", ...(regionOf(box.state) === "sea" ? ["--follow"] : [])]
  const child = spawn(BOAT, args, { stdio: ["ignore", "pipe", "ignore"] })
  follower = child
  let first = true
  const settle = () => {
    if (first && follower === child) (lines = []), (first = false)
  }
  createInterface({ input: child.stdout! }).on("line", (raw) => {
    if (follower !== child) return
    settle()
    let ev
    try {
      ev = JSON.parse(raw)
    } catch {
      return
    }
    for (const line of describe(ev)) {
      // A message the agent is still writing comes again under the same id: replace it.
      const at = lines.findIndex((l) => l.id === line.id)
      if (at >= 0) lines[at] = line
      else lines.push(line)
    }
    if (lines.length > 500) lines.splice(0, lines.length - 500)
  })
  child.on("exit", () => {
    if (follower !== child) return
    settle()
    if (lines.length === 0) lines = [{ id: "-", at: Date.now(), kind: "info", text: "no agent events yet" }]
  })
}

/** Runs a boat command; on failure, undoes what we showed and says why. */
function run(label: string, args: string[], id?: string) {
  message = `${label}…`
  const done = (err: Error | null, errOut = "") => {
    message = err ? `${label} failed: ${(errOut || err.message).trim().split("\n").pop()}` : `${label} ✓`
    if (err && id) pending.delete(id), deleted.delete(id)
    followingId = ""
    refresh()
  }
  if (DEMO) return demo.run(args, done)
  execFile(BOAT, args, (err, _out, errOut) => done(err, errOut))
}

// ---------- the picture ----------

let W = 0
let H = 0 // one screen of pixels; the world is two screens tall, sea above and graveyard below
let px = new Int32Array(1)
let camY = 0
let clock = 0

const SEA_DAY = 0x1673b8
const DEEP_DAY = 0x0d4a5a
let SEA_TINT = SEA_DAY
let DEEP_TINT = DEEP_DAY
let night = 0

/**
 * How much it is night, 0 to 1, by the local clock (so the system's timezone): night from 20:00 to
 * 06:00, fading over an hour at dusk and at dawn. BOAT_FLEET_TIME=day|night forces it.
 */
function nightness(d = new Date()) {
  const forced = process.env.BOAT_FLEET_TIME
  if (forced === "night") return 1
  if (forced === "day") return 0
  const h = d.getHours() + d.getMinutes() / 60
  if (h >= 20 || h < 6) return 1
  if (h >= 19) return h - 19
  if (h < 7) return 7 - h
  return 0
}

function mix(a: number, b: number, t: number) {
  const ch = (s: number) => ((a >> s) & 255) + (((b >> s) & 255) - ((a >> s) & 255)) * t
  return (Math.round(ch(16)) << 16) | (Math.round(ch(8)) << 8) | Math.round(ch(0))
}
/** Paints a pixel at world coordinates. */
function plot(x: number, wy: number, c: number, cover = 1) {
  const sx = Math.round(x)
  const sy = Math.round(wy - camY)
  if (sx < 0 || sy < 0 || sx >= W || sy >= H || cover <= 0) return
  px[sy * W + sx] = cover >= 1 ? c : mix(px[sy * W + sx]!, c, cover)
}
function disc(cx: number, cy: number, r: number, c: number, cover = 1) {
  for (let j = Math.floor(-r); j <= Math.ceil(r); j++)
    for (let i = Math.floor(-r); i <= Math.ceil(r); i++) if (i * i + j * j <= r * r + 0.5) plot(cx + i, cy + j, c, cover)
}
function hash(s: string) {
  let h = 2166136261
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return h >>> 0
}
const rnd = (seed: number, k: number) => ((Math.imul(seed ^ (k * 2654435761), 1597334677) >>> 0) % 10000) / 10000
const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2)

// How the sea backdrop sits on screen: cropped from its left by `cropX` (to drop the shore when the
// fleet is cramped), then scaled by `aboveS`. And the ships' scales, at sea and in the graveyard.
let cropX = 0
let aboveS = 1
let seaK = 1
let deepK = 1
const fitAbove = (crop: number) => Math.max(W / (SCENES.above.w - crop), H / SCENES.above.h)
/** Screen x where the shore ends at world row y; 0 when it's off screen. */
function shoreAt(y: number) {
  const row = Math.max(0, Math.min(SCENES.above.h - 1, Math.floor(y / aboveS)))
  return Math.max(0, Math.ceil((SHORE[row]! - cropX) * aboveS))
}

/** The backdrops, scaled to cover the screen, nearest-neighbour: above anchored top, below bottom. */
function backdrop() {
  for (let sy = 0; sy < H; sy++) {
    const wy = sy + camY
    // Day and night share one layout, so both are read at the same pixel and mixed by the hour.
    const day = wy < H ? SCENES.above : SCENES.below
    const dark = wy < H ? SCENES.above_night : SCENES.below_night
    const s = wy < H ? aboveS : Math.max(W / day.w, H / day.h)
    const crop = wy < H ? cropX : 0
    const local = wy < H ? wy : wy - H
    const srcY = wy < H ? Math.floor(local / s) : day.h - 1 - Math.floor((H - 1 - local) / s)
    const row = Math.max(0, Math.min(day.h - 1, srcY)) * day.w
    for (let sx = 0; sx < W; sx++) {
      const at = row + Math.min(day.w - 1, crop + Math.floor(sx / s))
      px[sy * W + sx] = night <= 0 ? day.px[at]! : night >= 1 ? dark.px[at]! : mix(day.px[at]!, dark.px[at]!, night)
    }
  }
  // The surface between the two: a line of foam, and sparkles drifting on the sea.
  for (let x = 0; x < W; x++) plot(x, H, 0xcfefff, 0.5 + 0.3 * Math.sin(x * 0.7 + clock * 3))
  for (let k = 0; k < Math.floor(W / 6); k++) {
    const seed = hash(`spark${k}`)
    const on = Math.sin(clock * 2 + k) > 0.92
    const sy = H * 0.15 + rnd(seed, 2) * H * 0.8
    const sx = rnd(seed, 1) * W
    if (on && sx > shoreAt(sy) + 2) plot(sx, sy, 0xffffff, 0.8)
  }
}

interface Spot {
  x: number
  y: number // the waterline (sea) or the sand (deep), world pixels
  back?: boolean
}

/**
 * Where every live ship sits, and how big: the largest scale at which the whole fleet fits in lanes
 * of open water right of the shore, no ship touching another or the shore. Ships come biggest first,
 * so each lane's first ship is its tallest, and a lane starts below the one behind it.
 */
function packSea(sea: Box[], k: number) {
  const spots = new Map<string, Spot>()
  const top = H * 0.1 // the horizon
  const bottom = H * 0.98
  const GAP = 10 // a working ship drifts 4px either way
  let laneTop = top
  let y = -1
  let x = Infinity
  for (const b of sea) {
    const { w, h } = sizeAt(b.type, "sail", k)
    if (y < 0 || x + w > W - 4) {
      y = Math.round(y < 0 ? top + h : laneTop + h)
      if (y > bottom) return null
      x = shoreAt(y) + 6
      if (x + w > W - 4) return null
    }
    spots.set(b.id, { x, y })
    x += w + GAP
    laneTop = Math.max(laneTop, y + 2)
  }
  return spots
}
function seaSpots(sea: Box[]) {
  // The biggest a ship gets: its fleet's tallest no more than half the water's height, at most 3x.
  const tallest = Math.max(1, ...sea.map((b) => shipOf(b.type).sail.h))
  const most = Math.min(3, (H * 0.5) / tallest)
  const fit = () => {
    for (let k = most; k >= 0.3; k -= 0.05) {
      const spots = packSea(sea, k)
      if (spots) return { spots, k }
    }
    return null
  }
  cropX = 0
  aboveS = fitAbove(0)
  let best = fit()
  if (!best || best.k < 1) {
    // Cramped: drop the shore from the picture, up to the rows the screen shows, and fit again.
    const rows = Math.min(SCENES.above.h, Math.ceil(H / fitAbove(0)) + 2)
    cropX = Math.min(SCENES.above.w - 40, Math.max(...SHORE.slice(0, rows)) + 2)
    aboveS = fitAbove(cropX)
    best = fit()
  }
  // Still too many for the water: the smallest scale, and they overlap.
  seaK = best?.k ?? 0.3
  return best?.spots ?? packSea(sea, 0.3) ?? new Map(sea.map((b, i) => [b.id, { x: 4 + ((i * 17) % Math.max(1, W - 20)), y: Math.round(H * 0.9) }]))
}

/** The graveyard: pages of wrecks on the sand, newest first, a wreck about 60% of the screen tall. */
function deepPages(deep: Box[]) {
  const pages: Map<string, Spot>[] = [new Map()]
  const tallest = Math.max(1, ...deep.map((b) => shipOf(b.type).wreck.h))
  deepK = Math.max(0.3, Math.min(3, (H * 0.6) / tallest))
  // ponytail: one row of wrecks a page reads clearly; a second row only crowded a short terminal
  const rows = [Math.round(H + H * 0.93)]
  let row = 0
  let x = 4
  for (const b of deep) {
    const { w } = sizeAt(b.type, "wreck", deepK)
    if (x + w > W - 4) {
      row++
      x = 4 + (row % 2) * 6
      if (row >= rows.length) {
        pages.push(new Map())
        row = 0
        x = 4
      }
    }
    pages[pages.length - 1]!.set(b.id, { x, y: rows[row]!, back: row === 0 })
    x += w + 6
  }
  return pages
}

// Ships moving between the sea and the graveyard, and the last place each ship was drawn.
const moves = new Map<string, { to: Region; t0: number; from: Spot | null }>()
const lastPos = new Map<string, Spot>()
function startMove(id: string, to: Region) {
  moves.set(id, { to, t0: clock, from: lastPos.get(id) ?? null })
}

// Cannonballs fired from behind the camera, explosions, and the planks a deleted ship leaves.
const shots: { id: string; t0: number; hit: () => void; done?: boolean }[] = []
const booms: { x: number; y: number; t0: number; big: boolean }[] = []

function drawShip(s: Sprite, pose: Pose, x: number, y: number, o: { flip?: boolean; tilt?: number; murk?: number; sink?: boolean; flag?: number }) {
  // Afloat, the keel sits a little under the waterline; on the sand, the hull sinks into it.
  const sub = Math.max(1, Math.round(s.h * (pose === "wreck" || pose === "bones" ? 0.08 : 0.12)))
  const top = y - s.h + sub
  const tilt = o.tilt ?? 0
  for (let j = 0; j < s.h; j++)
    for (let i = 0; i < s.w; i++) {
      let v = s.px[j * s.w + (o.flip ? s.w - 1 - i : i)]!
      if (v < 0) continue
      const wy = top + j + Math.round((i - s.w / 2) * tilt)
      // The red pennants fly the color of the agent working the ship.
      // Flag reds are at least 2.5x as red as green; the hull's browns at most 1.6x.
      if (o.flag !== undefined) {
        const [r, g, bl] = [(v >> 16) & 255, (v >> 8) & 255, v & 255]
        if (r > 120 && r > g * 2.2 && r > bl * 3) v = r > 180 ? o.flag : mix(o.flag, 0x000000, 0.25)
      }
      if (night) v = mix(v, 0x0b1838, night * 0.45) // moonlight
      if (o.murk) v = mix(v, DEEP_TINT, o.murk)
      if (wy >= H) v = mix(v, DEEP_TINT, 0.2)
      else if (wy > y && !o.sink) v = mix(v, SEA_TINT, 0.55) // under the waterline
      plot(x + i, wy, v)
    }
  return { top, s }
}

function crew(b: Box, x: number, top: number, s: Sprite, flip: boolean, busy: boolean, waterline: number) {
  const seed = hash(b.id)
  const deck = top + s.deck
  // Crew wear the colors of the agents they work for: one hand per running agent at least.
  const a = agents.get(b.id)
  const team = (busy ? a?.running : a?.last ? [a.last] : []) ?? []
  const SHIRTS = team.length ? team.map((h) => harness(h).color) : [0xd94a3d, 0x3d6fd9, 0xf2efe6, 0x3ecf8e]
  const n = Math.max(CREW[b.type] ?? 2, busy ? team.length : 0)
  const at = (fx: number) => x + (flip ? s.w - 1 - Math.round(fx) : Math.round(fx))
  for (let k = 0; k < n; k++) {
    const shirt = SHIRTS[(team.length ? k : seed + k) % SHIRTS.length]!
    if (busy) {
      // Hands on deck: walking the deck, hauling, the odd hop.
      const fx = s.w * (0.2 + 0.6 * (0.5 + 0.5 * Math.sin(clock * (0.7 + k * 0.35) + rnd(seed, k) * 6)))
      const hop = Math.sin(clock * 5 + k * 2) > 0.85 ? 1 : 0
      const step = Math.floor(clock * 6 + k) % 2
      const cx = at(fx)
      plot(cx, deck - 3 - hop, 0xf1c27d)
      plot(cx, deck - 2 - hop, shirt)
      plot(cx + (step ? 1 : -1) * 0, deck - 1 - hop, 0x2a2f36)
      if (step) plot(cx + (flip ? -1 : 1), deck - 2 - hop, 0xf1c27d) // an arm out, pulling a line
    } else if (k === 0) {
      // Idle: one sits at the stern with a fishing line in the water.
      const cx = at(s.w * 0.18)
      const dir = flip ? 1 : -1
      plot(cx, deck - 2, 0xf1c27d)
      plot(cx, deck - 1, shirt)
      for (let d = 1; d <= 3; d++) plot(cx + dir * d, deck - 2 - d, 0x8a6a40) // rod
      const tipX = cx + dir * 3
      for (let yy = deck - 5; yy <= waterline + 1; yy++) plot(tipX + dir * Math.min(2, (yy - deck + 5) / 3), yy, 0xd8dde3, 0.6)
    } else if (k === 1) {
      // …and one dozes on deck.
      const cx = at(s.w * 0.55)
      plot(cx, deck - 1, shirt)
      plot(cx + 1, deck - 1, 0xf1c27d)
      if (Math.floor(clock) % 3 === 0) plot(cx + 2, deck - 3 - (clock % 1 > 0.5 ? 1 : 0), 0xffffff, 0.8) // z
    }
  }
}

function fire(x: number, top: number, s: Sprite, seed: number) {
  const deck = top + s.deck
  for (let k = 0; k < 18; k++) {
    const age = (clock * 1.3 + rnd(seed, k)) % 1
    const fx = x + s.w * (0.2 + 0.6 * rnd(seed, k + 50)) + Math.sin(clock * 4 + k) * age * 2
    const fy = deck - age * 10
    const c = age < 0.25 ? 0xffe066 : age < 0.5 ? 0xff9a2e : age < 0.7 ? 0xd9432b : 0x4a4f57
    disc(fx, fy, age < 0.7 ? 1 : 1.5 + age, c, age < 0.7 ? 1 : 0.6 * (1 - age))
  }
}

function gull(x: number, top: number, s: Sprite, seed: number) {
  const gx = x + s.w / 2 + Math.cos(clock * 0.9 + seed) * s.w * 0.5
  const gy = top - 5 + Math.sin(clock * 1.8 + seed) * 2
  const flap = Math.sin(clock * 10) > 0 ? 1 : 0
  plot(gx, gy, 0xffffff)
  plot(gx - 1, gy - flap, 0xffffff)
  plot(gx + 1, gy - flap, 0xffffff)
  plot(gx - 2, gy - flap * 2 + 1 - 1, 0xb8c0c8)
  plot(gx + 2, gy - flap * 2 + 1 - 1, 0xb8c0c8)
}

function bubbles(x: number, top: number, s: Sprite, seed: number, many = false) {
  const n = many ? 10 : 3
  for (let k = 0; k < n; k++) {
    const age = (clock * (many ? 0.9 : 0.35) + rnd(seed, k)) % 1
    const bx = x + s.w * rnd(seed, k + 9) + Math.sin(clock * 3 + k) * 1.5
    const by = top + s.h * 0.6 - age * (many ? 30 : 22)
    if (by > H + 1) disc(bx, by, age < 0.6 ? 0.5 : 1, 0xcfefff, 0.7 * (1 - age))
  }
}

function boom(e: (typeof booms)[number]) {
  const a = clock - e.t0
  const seed = Math.round(e.t0 * 1000)
  if (a < 0.35) disc(e.x, e.y, 2 + a * (e.big ? 30 : 18), a < 0.15 ? 0xfff2b3 : 0xff9a2e, 1 - a / 0.35)
  for (let k = 0; k < (e.big ? 10 : 6); k++) {
    const ang = rnd(seed, k) * Math.PI * 2
    const r = (2 + a * 6) * (e.big ? 1.4 : 1)
    disc(e.x + Math.cos(ang) * r * 1.5, e.y + Math.sin(ang) * r - a * 6, 1.5 + a * 2.5, 0x6b717a, Math.max(0, 0.7 - a / 2))
  }
  for (let k = 0; k < 8; k++) {
    // spray
    const vx = (rnd(seed, k + 20) - 0.5) * 30
    const vy = -10 - rnd(seed, k + 30) * 18
    plot(e.x + vx * a, e.y + vy * a + 30 * a * a, 0xe6f6ff, Math.max(0, 1 - a))
  }
  if (e.big)
    for (let k = 0; k < 14; k++) {
      // planks: fly out, fall, and drift down through the water
      const vx = (rnd(seed, k + 40) - 0.5) * 40
      const vy = -14 - rnd(seed, k + 60) * 14
      const fall = e.y + vy * a + 24 * a * a
      const py = fall > H ? H + (fall - H) * 0.3 : fall
      plot(e.x + vx * Math.min(a, 1.2), py, 0x7a4a22, Math.max(0, 1 - a / 3.5))
      plot(e.x + vx * Math.min(a, 1.2) + 1, py, 0x5a3818, Math.max(0, 1 - a / 3.5))
    }
}

let placed: { box: Box; x: number; y: number; top: number; w: number }[] = []
let pageInfo = ""

function scene() {
  const sea = seaList()
  const deep = deepList()
  const spotsSea = seaSpots(sea) // decides the shore crop, so before the backdrop
  const pages = deepPages(deep)
  backdrop()
  const want = regionOf(current()?.state ?? "running") === "deep" ? selId : lastDeep
  const page = Math.max(0, pages.findIndex((p) => p.has(want)))
  pageInfo = pages.length > 1 ? `graveyard ${page + 1}/${pages.length}` : ""
  const spotsDeep = pages[page]!
  placed = []

  const spotOf = (b: Box): Spot | null => (regionOf(b.state) === "sea" ? spotsSea.get(b.id) : spotsDeep.get(b.id)) ?? null
  const draw: { b: Box; at: Spot; moving: number; to?: Region }[] = []
  for (const b of [...deep, ...sea]) {
    const home = spotOf(b)
    const m = moves.get(b.id)
    if (m) {
      const dur = m.to === "deep" ? 5 : 4
      const p = Math.min(1, (clock - m.t0) / dur)
      const from = m.from ?? (m.to === "sea" && home ? { x: home.x, y: 2 * H - 2 } : null)
      const to = home ?? (from ? { x: from.x, y: 2 * H + 30 } : null)
      if (p >= 1 || !from || !to) moves.delete(b.id)
      else {
        const e = m.to === "deep" ? p * p : ease(p)
        draw.push({ b, at: { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e }, moving: p, to: m.to })
        continue
      }
    }
    if (home) draw.push({ b, at: home, moving: -1 })
  }
  // The back row of wrecks first, then the front, then the sea by depth in the picture.
  draw.sort((a, b) => a.at.y - b.at.y)

  for (const { b, at, moving, to } of draw) {
    const seed = hash(b.id)
    const underwater = at.y > H + 2
    const busy = working.has(b.id)
    const expired = !!b.dataExpiredAt
    let pose: Pose = underwater ? (expired ? "bones" : "wreck") : busy ? "sail" : "furled"
    let x = at.x
    let y = at.y
    let flip = false
    let tilt = 0
    if (moving >= 0) {
      tilt = to === "deep" ? 0.35 * Math.min(1, moving * 3) * (1 - moving) : 0
    } else if (!underwater) {
      y += Math.round(Math.sin(clock * 1.6 + (seed & 15)) * 0.8)
      if (busy) {
        x += Math.sin(clock * 0.35 + seed) * 4
        flip = Math.cos(clock * 0.35 + seed) < 0
      }
      if (b.health !== "ok") tilt = 0.18 // listing
    }
    // Moving between the sea and the graveyard, a ship changes scale along the way.
    const k = moving >= 0 ? (to === "deep" ? seaK + (deepK - seaK) * moving : deepK + (seaK - deepK) * moving) : underwater ? deepK : seaK
    const sp = look(b.type, pose, k)
    const who = agents.get(b.id)
    const { top } = drawShip(sp, pose, Math.round(x), Math.round(y), {
      flag: !underwater && who && (who.running[0] ?? who.last) ? harness(who.running[0] ?? who.last).color : undefined,
      flip,
      tilt,
      murk: underwater && spotsDeep.get(b.id)?.back ? 0.3 : 0,
      sink: moving >= 0,
    })
    if (moving >= 0 && (underwater || y > H - 4)) bubbles(x, top, sp, seed, true)
    else if (underwater) bubbles(x, top, sp, seed)
    if (!underwater && moving < 0) {
      if (night > 0.3) {
        // a lantern at the stern
        const lx = Math.round(x) + (flip ? sp.w - 3 : 2)
        const ly = top + sp.deck - 2
        disc(lx, ly, 2.5, 0xffd75e, 0.25 * night * (0.85 + 0.15 * Math.sin(clock * 7 + seed)))
        plot(lx, ly, 0xffe9a8)
      }
      if (b.state === "error") fire(x, top, sp, seed)
      else crew(b, Math.round(x), top, sp, flip, busy, Math.round(y))
      const left = b.archiveAfter ? Date.parse(b.archiveAfter) - Date.now() : Infinity
      if (left > 0 && left < 10 * 60_000) gull(x, top, sp, seed)
      if (b.state !== "running" && b.state !== "idle" && b.state !== "error") bubbles(x, top, sp, seed, true) // starting
    }
    lastPos.set(b.id, { x: Math.round(x), y: Math.round(y) })
    placed.push({ box: b, x: Math.round(x), y: Math.round(y), top, w: sp.w })
  }

  // Cannonballs come from behind the camera: big and close at the bottom of the screen, shrinking
  // with distance as they arc out to the ship.
  for (const shot of shots) {
    if (shot.done) continue
    const target = placed.find((p) => p.box.id === shot.id)
    const a = (clock - shot.t0) / 1.1
    const sx = W / 2
    const sy = camY + H + H * 0.15 // just under the bottom edge, where the camera is
    const tx = target ? target.x + target.w / 2 : W * 0.6
    const ty = target ? target.top + (target.y - target.top) * 0.6 : H * 0.5
    if (a < 0.2) disc(sx, camY + H, H * 0.12 * (1 + a * 4), 0xd8dde3, 0.7 - a * 3.5) // smoke off the muzzle
    if (a >= 1) {
      shot.done = true
      booms.push({ x: tx, y: ty, t0: clock, big: false })
      shot.hit()
      continue
    }
    // Depth: the ball's apparent size falls off as 1/distance, and so does its screen speed.
    const z = 1 / (1 + a * 4)
    const t = (1 - z) / (1 - 1 / 5)
    const r = Math.max(1, H * 0.16 * z)
    const bx = sx + (tx - sx) * t
    const by = sy + (ty - sy) * t - Math.sin(t * Math.PI) * H * 0.12
    disc(bx, by, r, 0x1d2025)
    if (r > 2) disc(bx - r * 0.35, by - r * 0.35, r * 0.3, 0x5b6169) // a glint, so it reads as round
  }
  for (let i = shots.length - 1; i >= 0; i--) if (shots[i]!.done) shots.splice(i, 1)
  for (const e of booms) boom(e)
  for (let i = booms.length - 1; i >= 0; i--) if (clock - booms[i]!.t0 > 4) booms.splice(i, 1)

  // the selected ship: a bobbing arrow above it
  const sel = placed.find((p) => p.box.id === selId)
  if (sel) {
    const ay = sel.top - 7 - Math.round(Math.abs(Math.sin(clock * 4)) * 2)
    const ax = sel.x + Math.floor(sel.w / 2)
    for (let j = 0; j < 3; j++) for (let i = -(2 - j); i <= 2 - j; i++) plot(ax + i, ay + j, 0xffe14d)
  }
}

// ---------- the app ----------

function ago(iso: string | null) {
  if (!iso) return ""
  const s = (Date.now() - Date.parse(iso)) / 1000
  return s < 90 ? `${s | 0}s` : s < 5400 ? `${(s / 60) | 0}m` : s < 172800 ? `${(s / 3600) | 0}h` : `${(s / 86400) | 0}d`
}

function statusOf(b: Box) {
  if (b.dataExpiredAt) return "bones: snapshot data expired, can't resume"
  if (regionOf(b.state) === "deep") return b.state === "stopping" ? "sinking (stopping)" : `wreck · stopped ${ago(b.stoppedAt)} ago`
  if (b.state === "error") return "on fire (error)"
  if (b.health !== "ok") return `listing (${b.health})`
  const a = agents.get(b.id)
  const names = (a?.running ?? []).map((h) => harness(h).name).join(" + ")
  const parts = [
    names ? `sails up · ${names} working${a?.model ? ` (${a.model})` : ""}` : `sails furled · idle${a?.last ? ` · last ran ${harness(a.last).name}` : ""}`,
  ]
  const left = b.archiveAfter ? Date.parse(b.archiveAfter) - Date.now() : Infinity
  if (left > 0 && left < 10 * 60_000) parts.push(`auto-stop in ${Math.ceil(left / 60_000)}m`)
  if (!["running", "idle"].includes(b.state)) parts.push(b.state)
  return parts.join(" · ")
}

const COLORS: Record<Line["kind"], `#${string}`> = { prompt: "#3291ff", reply: "#ededed", tool: "#8f8f8f", info: "#8f8f8f" }
const MARKS: Record<Line["kind"], string> = { prompt: "›", reply: "‹", tool: "⚙", info: "·" }
let lastTime = 0

function view(frame: Frame) {
  clock = frame.time / 1000
  const dt = Math.min(0.1, clock - lastTime)
  lastTime = clock
  const [top, info] = split(frame.rect, "rows", [-1, 2])
  night = nightness()
  SEA_TINT = mix(SEA_DAY, 0x0a1f4a, night)
  DEEP_TINT = mix(DEEP_DAY, 0x04101f, night)
  W = top!.columns
  H = top!.rows * 2
  if (px.length !== W * H) px = new Int32Array(W * H)

  // The camera follows the selected ship, down to the graveyard and back up.
  const box = current()
  const sel = box && lastPos.get(box.id)
  const target = !box ? 0 : moves.has(box.id) && sel ? Math.max(0, Math.min(H, sel.y - H * 0.6)) : regionOf(box.state) === "deep" ? H : 0
  camY += (target - camY) * Math.min(1, dt * 3)
  if (Math.abs(target - camY) < 0.5) camY = target

  scene()
  drawShader(frame, top!, (x, y) => px[y * W + x] ?? 0)
  snapshot()

  // labels: every ship at sea, and the selected wreck
  for (const p of placed) {
    const isSel = p.box.id === selId
    if (regionOf(p.box.state) === "deep" && !isSel) continue
    const row = top!.y + Math.floor((p.y + 2 - camY) / 2) + 1
    if (row < top!.y || row >= top!.y + top!.rows) continue
    const bg = p.y > H ? "#0d3b45" : "#0b4f86"
    const name = truncate(p.box.name, Math.max(6, p.w + 6))
    const end = text(frame, top!.x + Math.max(0, p.x), row, name, { fg: isSel ? "#ffe14d" : "#ffffff", bg, bold: isSel })
    // …and who's aboard: the running agents, or the last one, dimmed, on an idle ship.
    const a = regionOf(p.box.state) === "sea" ? agents.get(p.box.id) : undefined
    const crewOf = a?.running.length ? a.running : a?.last ? [a.last] : []
    let at = end
    for (const h of crewOf) at = text(frame, at, row, ` ${harness(h).name}`, { fg: hex(harness(h).color), bg, dim: !a?.running.length })
  }
  if (pageInfo && camY > H * 0.5) text(frame, top!.x + 1, top!.y, ` ${pageInfo} `, { fg: "#cfefff", bg: "#0d3b45" })

  // Two lines under the harbor. First: the selected ship, and the keys when there's room.
  // The keys, most useful first: as many as fit at the right of the two lines.
  const KEYS = ["[?] help", "[s] stop", "[r] resume", "[⏎] desktop", "[e] events", "[i] details", "[x] delete", "[k] graveyard", "[←→] ship", "[g] refresh", "[q] quit"]
  let nextKey = 0
  const keysAt = (y: number, from: number) => {
    let s = ""
    while (nextKey < KEYS.length && from + s.length + KEYS[nextKey]!.length + 4 < info!.x + info!.columns) s += (s ? "  " : "") + KEYS[nextKey++]
    if (s) text(frame, info!.x + info!.columns - s.length - 1, y, s, { fg: "#6b7280" })
  }
  let used = info!.x + 1
  if (box) {
    used = text(frame, used, info!.y, box.name, { fg: "#ffe14d", bold: true })
    used = text(frame, used + 1, info!.y, truncate(`${box.type} · ${statusOf(box)}`, info!.columns - used - 2), { fg: "#8f8f8f" })
  }
  // Second: what just happened, else the agent's latest event, else the fleet in numbers.
  if (box) follow(box)
  const last = lines[lines.length - 1]
  const sea = seaList().length
  const second = message
    ? { s: message, fg: "#f5a623" as const }
    : last && last.kind !== "info"
      ? { s: `${new Date(last.at).toTimeString().slice(0, 5)} ${MARKS[last.kind]} ${last.text}`, fg: COLORS[last.kind] }
      : { s: `${sea} at sea · ${working.size} working · ${boxes.length - sea} in the graveyard`, fg: "#8f8f8f" as const }
  keysAt(info!.y, used)
  const secondEnd = text(frame, info!.x + 1, info!.y + 1, truncate(second.s, info!.columns - 2), { fg: second.fg })
  keysAt(info!.y + 1, secondEnd)

  if (panel === "help") drawPanel(frame, "keys", HELP.map(([k, d]) => ({ s: `${k.padEnd(9)}${d}` })), 40)
  if (panel === "details" && box) drawPanel(frame, box.name, detailsOf(box), 90)
  if (panel === "events" && box) {
    const w = Math.min(110, frame.rect.columns - 4)
    const all = lines.flatMap((l) =>
      wrap(`${new Date(l.at).toTimeString().slice(0, 5)} ${MARKS[l.kind]} ${l.text}`, w - 4).map((s) => ({ s, fg: COLORS[l.kind] })),
    )
    const room = Math.max(1, frame.rect.rows - 6)
    scrollBack = Math.max(0, Math.min(scrollBack, all.length - room))
    const end = all.length - scrollBack
    const title = `${box.name} events${scrollBack ? ` (↑ ${scrollBack} more below)` : ""}`
    drawPanel(frame, title, all.slice(Math.max(0, end - room), end), w)
  }
}

/** A box over the middle of the screen, as wide as its text up to `max`. */
function drawPanel(frame: Frame, title: string, rows: { s: string; fg?: `#${string}` }[], max: number) {
  const w = Math.min(frame.rect.columns - 2, Math.max(title.length + 8, ...rows.map((r) => r.s.length + 4)), max)
  const out = [{ s: `╭─ ${truncate(title, w - 6)} `.padEnd(w - 1, "─") + "╮", fg: "#ffe14d" as const }]
  for (const r of rows) out.push({ s: `│ ${truncate(r.s, w - 4).padEnd(w - 4)} │`, fg: r.fg ?? "#e8eef5" })
  out.push({ s: "╰" + "─".repeat(w - 2) + "╯", fg: "#ffe14d" })
  const x = frame.rect.x + Math.max(0, Math.floor((frame.rect.columns - w) / 2))
  const y = frame.rect.y + Math.max(0, Math.floor((frame.rect.rows - out.length) / 2))
  out.forEach((r, i) => text(frame, x, y + i, r.s, { fg: r.fg, bg: "#14203a" }))
}

function detailsOf(b: Box) {
  const a = agents.get(b.id)
  const when = (t: string | null) => (t ? `${new Date(t).toLocaleString()} (${ago(t)} ago)` : "—")
  const rows: [string, string][] = [
    ["id", b.id],
    ["type", b.type],
    ["state", `${b.state} · ${statusOf(b)}`],
    ["health", b.health],
    ["created", when(b.createdAt)],
    ["stopped", when(b.stoppedAt)],
    ["auto-stop", b.archiveAfter ? new Date(b.archiveAfter).toLocaleString() : "—"],
    ["data expired", b.dataExpiredAt ? new Date(b.dataExpiredAt).toLocaleString() : "—"],
    ["agents", a?.running.length ? a.running.map((h) => harness(h).name).join(", ") + " working" : a?.last ? `idle · last ${harness(a.last).name}` : "—"],
    ["model", a?.model || "—"],
    ["desktop", desktopUrls.get(b.id) ?? "press ⏎ to open"],
  ]
  return rows.map(([k, v]) => ({ s: `${k.padEnd(13)}${v}` }))
}

/** `boat desktop` only prints the URL when it isn't on a terminal, as here: open it ourselves. */
function openDesktop(box: Box) {
  message = `opening desktop of ${box.name}…`
  if (DEMO) return void setTimeout(() => (message = `(demo) would open ${box.name}'s desktop`), 500)
  execFile(BOAT, ["desktop", box.id, "--json"], (err, out, errOut) => {
    let url = ""
    try {
      const j = JSON.parse(out)
      url = j.viewerUrl ?? j.desktopUrl ?? ""
    } catch {}
    if (err || !url) return void (message = `opening desktop failed: ${(errOut || err?.message || "no URL in reply").trim().split("\n").pop()}`)
    desktopUrls.set(box.id, url)
    execFile(process.platform === "darwin" ? "open" : "xdg-open", [url], (e) => {
      message = e ? `open ${url}` : `opened ${box.name}'s desktop in your browser`
    })
  })
}

function fireAt(id: string, then: () => void) {
  shots.push({ id, t0: clock, hit: then })
}

function keys(key: Key) {
  const box = current()
  const pick = (b: Box | undefined) => {
    if (!b) return
    selId = b.id
    if (regionOf(b.state) === "sea") lastSea = b.id
    else lastDeep = b.id
    confirm = null
    message = ""
  }
  const step = (by: number) => {
    const list = box && regionOf(box.state) === "deep" ? deepList() : seaList()
    const i = list.findIndex((b) => b.id === selId)
    pick(list[(i + by + list.length) % Math.max(1, list.length)])
  }
  const is = (...names: string[]) => names.some((n) => matchesShortcut(key, n))
  if (key.text === "?") return (panel = panel === "help" ? null : "help"), true
  if (panel === "events" && is("up", "k")) return scrollBack++, true
  if (panel === "events" && is("down", "j")) return (scrollBack = Math.max(0, scrollBack - 1)), true
  if (panel && !is("ctrl+c", "q")) {
    // Any key closes the box; e and i switch to theirs if it wasn't the one open.
    const was = panel
    panel = null
    if (is("e") && was !== "events") return (panel = "events"), (scrollBack = 0), true
    if (is("i") && was !== "details") return (panel = "details"), true
    return true
  }
  if (is("e")) return (panel = "events"), (scrollBack = 0), true
  if (is("i")) return (panel = "details"), true
  if (is("q", "ctrl+c")) {
    follower?.kill()
    process.exit(0)
  }
  if (is("right", "tab")) return step(1), true
  if (is("left", "shift+tab")) return step(-1), true
  const dive = () => pick(deepList().find((b) => b.id === lastDeep) ?? deepList()[0])
  const surface = () => pick(seaList().find((b) => b.id === lastSea) ?? seaList()[0])
  if (is("down")) return dive(), true
  if (is("up")) return surface(), true
  if (is("k")) return (box && regionOf(box.state) === "deep" ? surface() : dive()), true
  if (is("g")) return (message = "refreshing…"), refresh(), true
  if (!box) return false
  const deep = regionOf(box.state) === "deep"
  if (is("enter", "d")) {
    if (box.state !== "running" && box.state !== "idle") message = `${box.name} is ${deep ? "in the graveyard" : box.state}; press r to raise it first`
    else openDesktop(box)
    return true
  }
  if (is("r")) {
    if (!deep) message = `${box.name} is already afloat`
    else if (box.dataExpiredAt) message = `${box.name}'s snapshot data expired; it can't be raised`
    else if (box.state === "stopping") message = `${box.name} is still sinking; wait for it to settle`
    else {
      setLocal(box.id, "starting")
      run(`raising ${box.name}`, ["resume", box.id, "--no-wait"], box.id)
    }
    return true
  }
  if (is("s")) {
    if (deep) message = `${box.name} is already in the graveyard`
    else if (confirm?.action !== "stop" || confirm.id !== box.id) (confirm = { action: "stop", id: box.id }), (message = `press s again to sink ${box.name} (stop; resume later with r)`)
    else {
      confirm = null
      const id = box.id
      fireAt(id, () => setLocal(id, "stopping"))
      run(`stopping ${box.name}`, ["stop", id], id)
    }
    return true
  }
  if (is("x")) {
    if (confirm?.action !== "delete" || confirm.id !== box.id)
      (confirm = { action: "delete", id: box.id }), (message = `press x again to DELETE ${box.name} and all its data, for good`)
    else {
      confirm = null
      const id = box.id
      const blowUp = () => {
        const p = lastPos.get(id)
        const drawn = placed.find((q) => q.box.id === id)
        if (p) booms.push({ x: p.x + (drawn?.w ?? 10) / 2, y: p.y - 4, t0: clock, big: true })
        deleted.set(id, Date.now())
        boxes = boxes.filter((b) => b.id !== id)
        const next = (deep ? deepList() : seaList())[0]
        selId = next?.id ?? ""
      }
      if (deep) blowUp()
      else fireAt(id, blowUp)
      run(`deleting ${box.name}`, ["delete", id, "--yes"], id)
    }
    return true
  }
  return false
}

// ---------- a made-up fleet, for trying the harbor without touching real sandboxes ----------

const demo = (() => {
  const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
  const mk = (i: number, name: string, type: string, state: string, extra: Partial<Box> = {}): Box => ({
    id: `bx_demo${String(i).padStart(4, "0")}`,
    name,
    type,
    state,
    health: "ok",
    createdAt: minutes(-300 + i),
    stoppedAt: regionOf(state) === "deep" ? minutes(-i * 37) : null,
    archiveAfter: minutes(50),
    dataExpiredAt: null,
    ...extra,
  })
  const fleet: Box[] = [
    mk(1, "flagship", "xlarge", "running"),
    mk(2, "ci-runner", "large", "running"),
    mk(3, "scratch", "small", "idle"),
    mk(4, "docs-site", "default", "running", { archiveAfter: minutes(4) }),
    mk(5, "broken-build", "default", "error"),
    mk(6, "flaky-net", "large", "running", { health: "degraded" }),
  ]
  const types = ["default", "default", "large", "small", "default", "xlarge"]
  for (let i = 0; i < 40; i++)
    fleet.push(mk(100 + i, `old-task-${i}`, types[i % types.length]!, "stopped", i % 9 === 8 ? { dataExpiredAt: minutes(-60) } : {}))
  const busy = new Set(["bx_demo0001", "bx_demo0002", "bx_demo0006"])
  return {
    fleet: async () => ({
      list: fleet.map((b) => ({ ...b })),
      agents: new Map<string, { running: string[]; last: string; model: string }>([
        ["bx_demo0001", { running: ["claude-code", "codex"], last: "claude-code", model: "opus-5-5" }],
        ["bx_demo0002", { running: ["codex"], last: "codex", model: "gpt-6.1-sol" }],
        ["bx_demo0003", { running: [], last: "pi", model: "" }],
        ["bx_demo0004", { running: [], last: "claude-code", model: "" }],
        ["bx_demo0006", { running: ["antigravity"], last: "antigravity", model: "gemini-3-pro" }],
      ]),
    }),
    events: (b: Box): Line[] =>
      busy.has(b.id)
        ? [
            { id: "1", at: Date.now() - 60_000, kind: "prompt", text: "fix the failing tests and open a PR" },
            { id: "2", at: Date.now() - 50_000, kind: "tool", text: "Bash npm test" },
            { id: "3", at: Date.now() - 20_000, kind: "reply", text: "Two tests fail on a stale snapshot; updating it now." },
          ]
        : [{ id: "-", at: Date.now(), kind: "info", text: "no agent events yet" }],
    run: (args: string[], done: (err: Error | null) => void) => {
      const b = fleet.find((x) => x.id === args[1])
      setTimeout(() => {
        if (b && args[0] === "stop") Object.assign(b, { state: "stopped", stoppedAt: new Date().toISOString() })
        if (b && args[0] === "resume") Object.assign(b, { state: "running", stoppedAt: null, archiveAfter: minutes(60) })
        if (b && args[0] === "delete") fleet.splice(fleet.indexOf(b), 1)
        done(null)
      }, 2500)
    },
  }
})()

// ---------- dev: BOAT_FLEET_SNAP=<dir> saves the picture once a second, and BOAT_FLEET_KEYS
// presses keys on a schedule ("2:s,2.5:s,9:k"), so animations can be checked frame by frame ----------

let snapped = -1
function snapshot() {
  const dir = process.env.BOAT_FLEET_SNAP
  if (!dir || !loaded) return
  const second = Math.floor(clock * 2) / 2
  if (second === snapped) return
  snapped = second
  const P = createRequire(import.meta.url)(`${process.env.HOME}/.claude/skills/codixel/core/pixel.js`)
  const buf = new P.Buf(W, H)
  for (let i = 0; i < W * H; i++) {
    const c = px[i]!
    buf.px[i] = (0xff000000 | ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255)) >>> 0
  }
  P.save(buf, `${dir}/t${second.toFixed(1).padStart(5, "0")}.png`)
  if (second >= Number(process.env.BOAT_FLEET_SNAP_UNTIL ?? 12)) process.exit(0)
}

// Sign in with the CLI before taking over the terminal.
if (!DEMO) {
  const status = spawnSync(BOAT, ["status", "--json"], { encoding: "utf8" })
  if (status.error) {
    console.error(`can't run ${BOAT}: ${status.error.message}. Install the boat CLI, set BOAT_BIN, or try BOAT_FLEET_DEMO=1.`)
    process.exit(1)
  }
  let signedIn = false
  try {
    signedIn = JSON.parse(status.stdout).account?.signedIn === true
  } catch {}
  if (!signedIn && spawnSync(BOAT, ["login"], { stdio: "inherit" }).status !== 0) process.exit(1)
}

refresh()
setInterval(refresh, DEMO ? 3000 : 15_000)
const app = runApp({ fps: 15, view, keys })
for (const step of (process.env.BOAT_FLEET_KEYS ?? "").split(",").filter(Boolean)) {
  const [at, name] = step.split(":")
  setTimeout(() => app.press(name!), Number(at) * 1000)
}
