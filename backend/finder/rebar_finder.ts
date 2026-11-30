// Find rebar shapes and their real lengths in any CAD-exported vector PDF.
//
// Bars: from a reinforcement CAD layer (REIN, REBAR, BAR, STEEL, RFT) if the PDF
// has one, otherwise the black/gray lines (detect_shapes_pdf.ts).
//
// Drawing scale (mm per PDF point), first that works:
//   1. --mm-per-pt / --scale given by you
//   2. the drawing's own dimensions (a straight line with small filled markers;
//      its number from the PDF text, or by OCR of the strokes next to it)
//   3. a "SCALE 1:N" label in the PDF text (assumes the sheet is plotted true size)
//
// Usage:
//   bun src/rebar_finder.ts file.pdf [--pages 1,2] [--scale 50 | --mm-per-pt 87.96]
//       [--scale-y N | --mm-per-pt-y X | --vertical-ratio R] [--bar-layer NAME] [--bar-width W]
//       [--dim-layer NAME] [--roi x0,y0,x1,y1] [--dpi 300] [--out DIR] [--probe]
//       [--length-factor R | --length-factor PAGE:R,PAGE:R]
//   --length-factor multiplies every length (and the scale) after the scale is found, e.g.
//   from a bar whose real length the user knows: R = real length / found length
//
// Outputs (in <pdf name>_results/ unless --out is given):
//   shapes.json, shapes.csv, page<N>_shapes.png, page<N>_shapes_only.png
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import type * as mupdf from "mupdf"
import { MAX_BLACK } from "./constant"
import { assignBeams, checkDepths, type DepthStatus, depthVerdict, findBeamTitles, sectionDepthCheck } from "./beams"
import { detectShapes, joinPolylines, openPdf, parseRoi, pathPolylines, shapesFromLines } from "./detect_shapes_pdf"
import { dist, round } from "./geometry"
import { ocrImages, ocrPageWords } from "./ocr"
import { detectTurn, rotatePage, textTurn, type Turn } from "./orient"
import { getDrawings, getText, getWords } from "./pdf_drawings"
import { renderPage, saveOverlay, shapesSvg, strokesPng } from "./render"
import { saveShapeImages } from "./shape_images"
import { csvRow, measure, scaleGroups } from "./shape_lengths"
import type { BBox, Dimension, Drawing, Polyline, Pt, Roi, ScaleGroup, Shape } from "./types"

const BAR_LAYER_PATTERN = /REIN|REBAR|\bBARS?\b|STEEL|RFT|\bTIES?\b/i
// Annotation layers named after the bars (BEAM_STEEL_TXT, BEAM_STEEL_DOT, CBM_OCS_REINF_DOT):
// stroked text, leaders and section dots, never bar shapes; hatch layers (REINF.HATCH.) are section dot fills
const NOT_BAR_LAYER_PATTERN = /TXT|TEXT|DOT|DIM|HATCH/i
const DIM_LAYER_PATTERN = /DIM/i
// A bar drawn with a dashed linetype comes as dashes up to MAX_DASH (pt) long, MAX_DASH_GAP apart;
// at least MIN_DASHES in a row, of like length and spacing (DASH_LIKE share), are one line
const MAX_DASH = 20
const MAX_DASH_GAP = 4
const MIN_DASHES = 3
const DASH_LIKE = 0.25
// Bars of another width (a beam drawn with a different pen): a line of that width at least
// OTHER_BAR_MIN_LENGTH (pt) long, with a run of at least OTHER_BAR_MIN_RUN in a close pair, no
// bar of the main width within OTHER_BAR_CLEAR, and both ends free (nothing within FREE_END)
const OTHER_BAR_MIN_LENGTH = 30
const OTHER_BAR_MIN_RUN = 5
const OTHER_BAR_CLEAR = 15
const FREE_END = 0.3
// A plot viewport whose scale is within this share of the dimension scale is the main one
const VIEWPORT_MATCH = 0.005
// A shape this close (pt) outside a viewport's box still belongs to it
const VIEWPORT_MARGIN = 2
// Bar width pick (no bar layer): only line runs at least this long (pt) are compared
const PAIR_MIN_RUN = 10
// Two parallel runs this far apart (pt) are a close pair, like bar rows "4-25T + 4-16T"
const PAIR_GAP: readonly [number, number] = [0.2, 2.5]
// Widths with less than this share of all long black runs are left out of the comparison
const MIN_WIDTH_SHARE = 0.05
// The bars' width has at least this share of its long runs in close pairs ...
const MIN_PAIRED_SHARE = 0.4
// ... and this many times the share of any other width
const PAIRED_MARGIN = 3
// How far (share of the radius) a section dot's outline may stray from a circle
const DOT_ROUNDNESS = 0.1
// A dot's fill strokes lie within this share of its radius (plot rounding)
const DOT_FILL_REACH = 1.1

// Bar pieces on a bar layer are joined when their ends are this share of the line width apart
const JOIN_SHARE_OF_WIDTH = 0.3
// ... but never less than the plotter's coordinate rounding allows: a bend arc plotted 0.12 pt
// across and 0.06 pt along from its straight leaves a 0.134 pt gap even with thin pens
const MIN_JOIN_TOL = 0.18

// Scale groups within this share of the main scale are the same scale (rounding of numbers)
const SAME_SCALE = 0.03

// Details drawn at another scale use a standard scale; a group whose ratio to the
// main scale is not a ratio of two of these is a repeated misread and is dropped
const STANDARD_SCALES = [1, 2, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 125, 150, 200, 250, 500, 1000]

// AutoCAD plots at 600 dpi, so a length between two plotted points is off by up to this (pt)
const PLOT_ROUNDING = 0.12

// Dimension markers: small filled shapes (arrowheads, ticks, dots) up to this size (pt)
const MAX_MARKER_SIZE = 4.0
// A marker belongs to a line if it is this close to it (pt) ...
const MARKER_ON_LINE = 0.3
// ... and no further beyond the line's ends than this (pt, plus 15% of the line)
const MARKER_BEYOND_END = 1.5
// Stroked dimension ends (slash ticks, or short extension-line stubs crossing the
// line) are lines up to this long (pt) ...
const MAX_TICK_LENGTH = 8.0
// ... that cross the dimension line at this angle or steeper (degrees)
const MIN_TICK_ANGLE = 30
// A scale is trusted only when at least this many dimensions agree on it;
// fewer is more likely misread table marks than a real scale
const MIN_SCALE_DIMENSIONS = 5
// Collinear pieces of one dimension line (e.g. broken around its text) are joined
// when the gap between them is less than this share of the longer piece
const LINE_JOIN_GAP = 0.6
// A line whose direction has an x part up to this (sin of ~3 deg) reads as vertical text
const NEAR_VERTICAL = 0.05
// A scale group whose dimensions run this share one way (all depths, or all along the beams)
const ONE_WAY_SHARE = 0.9

// Text strokes are paths no bigger than this (pt)
const MAX_GLYPH_SIZE = 15.0
// The number is searched up to this far from its line (pt, plus 10% of the line)
const MAX_TEXT_DISTANCE = 3.0

// A number is never drawn with more strokes than this
const MAX_TEXT_STROKES = 60

// Text heights (px) the number is rendered at for OCR; the first two must agree,
// otherwise all are read and the majority wins
const OCR_HEIGHTS = [40, 30, 50, 60, 80]
const OCR_WHITELIST = "0123456789-/@LTCRYXABEH()."
// A dimension value: 2 to 6 digits, never starting with 0 ("008" is 800 read upside down)
const DIM_NUMBER = /^[1-9]\d{1,5}$/
// Text wider than this many times its height is not a dimension number
const MAX_TEXT_ASPECT = 8

type Line = [origin: Pt, u: Pt, t0: number, t1: number]
interface Glyph {
  polylines: Polyline[]
  corners: Pt[]
}
// A glyph with its extent along / across the dimension line
type Near = [glyph: Glyph, a0: number, a1: number, c0: number, c1: number]
type Blob = [glyphs: Glyph[], box: [number, number, number, number], mid: Pt, u: Pt]

interface Viewport {
  k: number // drawing units per pt
  box: BBox // page coordinates
}

interface Args {
  pages?: number[]
  scale?: number
  mmPerPt?: number
  scaleY?: number
  mmPerPtY?: number
  verticalRatio?: number
  lengthFactor?: Map<number, number> // page (0 = all pages) -> factor
  barLayer?: string
  barWidth?: number
  dimLayer?: string
  dpi: number
  probe: boolean
}

interface PageResult {
  page: number
  mm_per_pt: number
  scale_from: string
  mm_per_pt_vertical: number
  vertical_scale_from: string
  length_factor: number
  bars_from: string
  beam_titles: number
  shapes_in_beams: number
  depth_check: string
  depth_status: DepthStatus
  // Degrees the page was turned clockwise before reading it (--rotate / --auto-rotate)
  rotated?: number
  shapes: Shape[]
}

const width = (r: Roi) => r.x1 - r.x0
const height = (r: Roi) => r.y1 - r.y0

// Counter.most_common(): [value, count] pairs, most frequent first (ties keep first-seen order)
function mostCommon<T>(items: T[], key: (item: T) => string = String): [T, number][] {
  const counts = new Map<string, [T, number]>()
  for (const item of items) {
    const k = key(item)
    const entry = counts.get(k)
    if (entry) entry[1]++
    else counts.set(k, [item, 1])
  }
  return [...counts.values()].sort((a, b) => b[1] - a[1])
}

// ---------------------------------------------------------------- geometry

function unit(a: Pt, b: Pt): Pt {
  const d = dist(a, b)
  return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]
}

// (along, across) coordinates of p relative to a line through origin with direction u
function project(p: Pt, origin: Pt, u: Pt): [number, number] {
  const [dx, dy] = [p[0] - origin[0], p[1] - origin[1]]
  return [dx * u[0] + dy * u[1], -dx * u[1] + dy * u[0]]
}

// Spatial hash of rectangles for quick "what is near here" queries
class Grid<T> {
  private cells = new Map<string, T[]>()

  constructor(private cell = 10.0) {}

  private *keys(x0: number, y0: number, x1: number, y1: number) {
    const c = this.cell
    for (let i = Math.floor(x0 / c); i <= Math.floor(x1 / c); i++) {
      for (let j = Math.floor(y0 / c); j <= Math.floor(y1 / c); j++) yield `${i},${j}`
    }
  }

  add(item: T, x0: number, y0: number, x1: number, y1: number) {
    for (const k of this.keys(x0, y0, x1, y1)) {
      if (!this.cells.has(k)) this.cells.set(k, [])
      this.cells.get(k)!.push(item)
    }
  }

  *query(x0: number, y0: number, x1: number, y1: number) {
    const seen = new Set<T>()
    for (const k of this.keys(x0, y0, x1, y1)) {
      for (const item of this.cells.get(k) ?? []) {
        if (!seen.has(item)) {
          seen.add(item)
          yield item
        }
      }
    }
  }
}

// ---------------------------------------------------------------- bars

function findBarLayers(drawings: Drawing[], forced?: string): string[] {
  const layers = [...new Set(drawings.map((p) => p.layer))]
  if (forced) return layers.filter((name) => name.toLowerCase() === forced.toLowerCase())
  return layers.filter((name) => name && BAR_LAYER_PATTERN.test(name) && !NOT_BAR_LAYER_PATTERN.test(name))
}

// A stroked circle (closed, every point about the same distance from the centre) is a bar
// seen end-on in a section. It is never a bar shape, and where it touches a link's corner its
// arcs would join onto the link and break it apart
function dotCircle(line: Polyline): [Pt, number] {
  const c: Pt = [0, 1].map((k) => line.reduce((sum, p) => sum + p[k]!, 0) / line.length) as Pt
  return [c, line.reduce((sum, p) => sum + dist(p, c), 0) / line.length]
}

function isDot(line: Polyline): boolean {
  if (line.length < 8 || dist(line[0]!, line.at(-1)!) > 0.05) return false
  const [c, mean] = dotCircle(line)
  return mean > 0 && line.every((p) => Math.abs(dist(p, c) - mean) <= DOT_ROUNDNESS * mean)
}

// A bar with a dashed linetype (e.g. a bottom bar shown hidden) is plotted as a row of short
// dashes; each is too short to be a shape. Rows of like dashes evenly spaced on one line become
// one line from the first dash's start to the last one's end
function mergeDashes(lines: Polyline[]): Polyline[] {
  type Dash = { line: Polyline; a: number; b: number; k: number }
  const rows = new Map<string, { u: Pt; dashes: Dash[] }>()
  // Lines keep their order (a merged row takes its first dash's place); undefined = merged away
  const out: (Polyline | undefined)[] = [...lines]
  lines.forEach((line, k) => {
    const len = line.length === 2 ? dist(line[0]!, line[1]!) : 0
    if (!len || len > MAX_DASH) return
    let u: Pt = [(line[1]![0] - line[0]![0]) / len, (line[1]![1] - line[0]![1]) / len]
    if (u[1] < -1e-9 || (Math.abs(u[1]) <= 1e-9 && u[0] < 0)) u = [-u[0], -u[1]]
    const off = -line[0]![0] * u[1] + line[0]![1] * u[0]
    const key = `${Math.round(Math.atan2(u[1], u[0]) * 1800 / Math.PI)},${Math.round(off * 20)}`
    if (!rows.has(key)) rows.set(key, { u, dashes: [] })
    const along = line.map((p) => p[0] * u[0] + p[1] * u[1])
    rows.get(key)!.dashes.push({ line, a: Math.min(...along), b: Math.max(...along), k })
  })
  const like = (x: number, y: number) => Math.abs(x - y) <= DASH_LIKE * Math.max(x, y) + 0.05
  for (const { u, dashes } of rows.values()) {
    dashes.sort((p, q) => p.a - q.a)
    const along = (p: Pt) => p[0] * u[0] + p[1] * u[1]
    let i = 0
    while (i < dashes.length) {
      // A run: the first gap, then dashes as long as the second one, kept apart by that gap
      let j = i
      const next = dashes[i + 1]
      const gap = next ? next.a - dashes[i]!.b : 0
      if (next && gap > 0 && gap <= MAX_DASH_GAP) {
        j = i + 1
        while (j + 1 < dashes.length && like(dashes[j + 1]!.a - dashes[j]!.b, gap)
          && like(dashes[j]!.b - dashes[j]!.a, next.b - next.a)) j++
      }
      if (j - i + 1 >= MIN_DASHES) {
        const run = dashes.slice(i, j + 1)
        const ends = run.flatMap((d) => d.line).sort((p, q) => along(p) - along(q))
        const first = Math.min(...run.map((d) => d.k))
        for (const d of run) out[d.k] = undefined
        out[first] = [ends[0]!, ends.at(-1)!]
        i = j + 1
      } else {
        i++
      }
    }
  }
  return out.filter((line): line is Polyline => line !== undefined)
}

// A black stroke (the kind taken as bars when the PDF has no bar layer)
const isBlackStroke = (p: Drawing) => p.type.includes("s") && !!p.color
  && Math.max(...p.color) - Math.min(...p.color) <= 0.02 && Math.max(...p.color) <= MAX_BLACK
const widthKey = (p: Drawing) => (p.width ?? 0).toFixed(2)

// Bars drawn in an elevation lie in close parallel rows ("4-25T + 4-16T" is two or three lines
// about a point apart); text, dimension lines, concrete outlines and leaders seldom do. When the
// black lines come in several widths, the width whose long lines mostly run in such pairs is the
// bars' width. null: one width only, or no width clearly wins (all widths are then kept)
function pickBarWidth(drawings: Drawing[]): string | null {
  type Seg = { a: Pt; u: Pt; len: number; off: number; along: number; key: string }
  const byAngle = new Map<number, Seg[]>()
  const total = new Map<string, number>()
  for (const p of drawings) {
    if (!isBlackStroke(p)) continue
    const key = widthKey(p)
    for (const line of pathPolylines(p)) {
      for (let i = 1; i < line.length; i++) {
        const [a, b] = [line[i - 1]!, line[i]!]
        const len = dist(a, b)
        if (len < PAIR_MIN_RUN) continue
        let u: Pt = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
        if (u[1] < 0 || (u[1] === 0 && u[0] < 0)) u = [-u[0], -u[1]]
        const angle = Math.round((Math.atan2(u[1], u[0]) * 180) / Math.PI) % 180
        const off = -a[0] * u[1] + a[1] * u[0]
        const seg = { a, u, len, off, along: a[0] * u[0] + a[1] * u[1], key }
        if (!byAngle.has(angle)) byAngle.set(angle, [])
        byAngle.get(angle)!.push(seg)
        total.set(key, (total.get(key) ?? 0) + len)
      }
    }
  }
  if (total.size < 2) return null
  const paired = new Map<string, number>()
  for (const segs of byAngle.values()) {
    segs.sort((s, t) => s.off - t.off)
    segs.forEach((s, i) => {
      for (let j = i + 1; j < segs.length && segs[j]!.off - s.off <= PAIR_GAP[1]; j++) {
        const t = segs[j]!
        if (t.key !== s.key || t.off - s.off < PAIR_GAP[0]) continue
        // Overlap along the lines: at least half the shorter one
        const [s0, s1] = [s.along, s.along + s.len]
        const [ta, tb] = [t.along, t.along + t.len * (t.u[0] * s.u[0] + t.u[1] * s.u[1])]
        const overlap = Math.min(s1, Math.max(ta, tb)) - Math.max(s0, Math.min(ta, tb))
        if (overlap < 0.5 * Math.min(s.len, t.len)) continue
        ;(s as Seg & { p?: boolean }).p = true
        ;(t as Seg & { p?: boolean }).p = true
      }
    })
    for (const s of segs) if ((s as Seg & { p?: boolean }).p) paired.set(s.key, (paired.get(s.key) ?? 0) + s.len)
  }
  const all = [...total.values()].reduce((a, b) => a + b, 0)
  const shares = [...total].filter(([, len]) => len >= MIN_WIDTH_SHARE * all)
    .map(([key, len]) => [key, (paired.get(key) ?? 0) / len] as const)
    .sort((a, b) => b[1] - a[1])
  if (shares.length < 2) return null
  const [[best, top], [, next]] = shares as [[string, number], [string, number]]
  const others = shares.slice(1).map(([k, v]) => `${k}: ${Math.round(100 * v)}%`).join(", ")
  if (top < MIN_PAIRED_SHARE || top < PAIRED_MARGIN * next) {
    console.log(`  bars: line widths not told apart (in close pairs: ${best}: ${Math.round(100 * top)}%, ${others}); all kept`)
    return null
  }
  console.log(`  bars: line width ${best} pt (${Math.round(100 * top)}% of its long lines in close pairs; ${others})`)
  return best
}

// Some beams of a sheet may be drawn with another pen than the bars' width (SWTestBeam1 B32 in
// 0.72 pt, the text's width, the rest in 0.24). Lines of other widths count as bars when they
// look like nothing else: long, running in a close pair with a line of their width, far from
// every bar of the main width, both ends free (a table or title block line ends on another line),
// not closed (a box), and straight ones only beside a bent one (a bar with a hook or a crank)
function otherWidthBars(drawings: Drawing[], width: string, tol: number, roi: Roi | null): Polyline[] {
  type Seg = { a: Pt; b: Pt; len: number }
  const segsOf = (line: Polyline): Seg[] => line.slice(1).map((b, i) => ({ a: line[i]!, b, len: dist(line[i]!, b) }))
  const toSeg = (p: Pt, s: Seg) => {
    const [dx, dy] = [s.b[0] - s.a[0], s.b[1] - s.a[1]]
    const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / (dx * dx + dy * dy || 1e-9)))
    return Math.hypot(p[0] - s.a[0] - t * dx, p[1] - s.a[1] - t * dy)
  }
  const paired = (r: Seg, t: Seg) => {
    if (r.len < OTHER_BAR_MIN_RUN || t.len < OTHER_BAR_MIN_RUN) return false
    const u = [(r.b[0] - r.a[0]) / r.len, (r.b[1] - r.a[1]) / r.len]
    const v = [(t.b[0] - t.a[0]) / t.len, (t.b[1] - t.a[1]) / t.len]
    if (Math.abs(u[0]! * v[1]! - u[1]! * v[0]!) > 0.02) return false
    const off = Math.abs(-(t.a[0] - r.a[0]) * u[1]! + (t.a[1] - r.a[1]) * u[0]!)
    if (off < PAIR_GAP[0] || off > PAIR_GAP[1]) return false
    const ta = (t.a[0] - r.a[0]) * u[0]! + (t.a[1] - r.a[1]) * u[1]!
    const tb = (t.b[0] - r.a[0]) * u[0]! + (t.b[1] - r.a[1]) * u[1]!
    return Math.min(r.len, Math.max(ta, tb)) - Math.max(0, Math.min(ta, tb)) > 0.5 * Math.min(r.len, t.len)
  }
  const bent = (segs: Seg[]) => segs.filter((s) => s.len > 0.5).some((q, k, ss) => {
    const p = ss[k - 1]
    return !!p && Math.abs(((p.b[0] - p.a[0]) * (q.b[1] - q.a[1]) - (p.b[1] - p.a[1]) * (q.b[0] - q.a[0])) / (p.len * q.len)) > 0.5
  })
  const byWidth = new Map<string, Polyline[]>()
  const allSegs: Seg[] = []
  for (const p of drawings) {
    if (!isBlackStroke(p)) continue
    const r = p.rect
    if (roi && (r.x1 < roi.x0 || r.x0 > roi.x1 || r.y1 < roi.y0 || r.y0 > roi.y1)) continue
    const lines = pathPolylines(p)
    if (!byWidth.has(widthKey(p))) byWidth.set(widthKey(p), [])
    byWidth.get(widthKey(p))!.push(...lines)
    for (const line of lines) allSegs.push(...segsOf(line))
  }
  const main = (byWidth.get(width) ?? []).flatMap(segsOf)
  const grid = new Grid<Seg>(OTHER_BAR_CLEAR)
  for (const s of main) grid.add(s, Math.min(s.a[0], s.b[0]), Math.min(s.a[1], s.b[1]), Math.max(s.a[0], s.b[0]), Math.max(s.a[1], s.b[1]))
  const allGrid = new Grid<Seg>(5)
  for (const s of allSegs) allGrid.add(s, Math.min(s.a[0], s.b[0]), Math.min(s.a[1], s.b[1]), Math.max(s.a[0], s.b[0]), Math.max(s.a[1], s.b[1]))
  const found: Polyline[] = []
  for (const [w, lines] of byWidth) {
    if (w === width) continue
    const chains = joinPolylines(lines, tol)
    const segs = chains.map(segsOf)
    const cand: { k: number; bent: boolean }[] = []
    chains.forEach((c, k) => {
      if (segs[k]!.reduce((sum, s) => sum + s.len, 0) < OTHER_BAR_MIN_LENGTH) return
      if (dist(c[0]!, c.at(-1)!) < 0.5) return // closed: a box
      const nearMain = c.some((p) => [...grid.query(p[0] - OTHER_BAR_CLEAR, p[1] - OTHER_BAR_CLEAR, p[0] + OTHER_BAR_CLEAR, p[1] + OTHER_BAR_CLEAR)]
        .some((s) => toSeg(p, s) <= OTHER_BAR_CLEAR))
      if (nearMain) return
      // Pieces of the chain itself lie on it; anything else touching an end means the end is not free
      const free = (e: Pt) => ![...allGrid.query(e[0] - FREE_END, e[1] - FREE_END, e[0] + FREE_END, e[1] + FREE_END)]
        .some((s) => toSeg(e, s) <= FREE_END && !segs[k]!.some((o) => toSeg(s.a, o) <= 0.05 && toSeg(s.b, o) <= 0.05))
      if (!free(c[0]!) || !free(c.at(-1)!)) return
      cand.push({ k, bent: bent(segs[k]!) })
    })
    const pairs = (x: { k: number }, y: { k: number }) => segs[x.k]!.some((r) => segs[y.k]!.some((t) => paired(r, t)))
    for (const x of cand) {
      const ok = x.bent
        ? cand.some((y) => y !== x && pairs(x, y)) || pairs(x, x)
        : cand.some((y) => y !== x && y.bent && pairs(x, y))
      if (ok) found.push(chains[x.k]!)
    }
  }
  return found
}

function findBars(
  drawings: Drawing[], barLayers: string[], roi: Roi | null, barWidth?: number,
): [Shape[], Drawing[], string] {
  if (barLayers.length) {
    const paths = drawings.filter((p) => barLayers.includes(p.layer) && p.type.includes("s"))
    let lines: Polyline[] = []
    for (const p of paths) {
      const r = p.rect
      if (roi && (r.x1 < roi.x0 || r.x0 > roi.x1 || r.y1 < roi.y0 || r.y0 > roi.y1)) continue
      lines.push(...pathPolylines(p))
    }
    // Section dots, and the strokes that fill them (hatch lines, or a zigzag of thin filled
    // triangles): drawn within the dot, straight or doubling back on themselves. A link's bend
    // also lies on the dot's edge, but it is a smooth arc that never doubles back
    const dots = lines.filter(isDot).map(dotCircle)
    const zigzags = (line: Polyline) => line.slice(2).some((c, k) => {
      const [a, b] = [line[k]!, line[k + 1]!]
      const [u, v] = [[b[0] - a[0], b[1] - a[1]], [c[0] - b[0], c[1] - b[1]]]
      return u[0]! * v[0]! + u[1]! * v[1]! < -0.5 * Math.hypot(u[0]!, u[1]!) * Math.hypot(v[0]!, v[1]!)
    })
    const inDot = (line: Polyline) => (line.length === 2 || zigzags(line))
      && dots.some(([c, r]) => line.every((p) => dist(p, c) <= DOT_FILL_REACH * r))
    lines = mergeDashes(lines.filter((line) => !isDot(line) && !inDot(line)))
    // CAD exports often draw each piece of a bar (straight, bend arc, leg) as its own
    // path with ends slightly apart; join ends closer than a share of the line width
    const widths = paths.map((p) => p.width ?? 0).sort((a, b) => a - b)
    const tol = widths.length
      ? Math.min(0.5, Math.max(MIN_JOIN_TOL, JOIN_SHARE_OF_WIDTH * widths[Math.floor(widths.length / 2)]!))
      : null
    const shapes = shapesFromLines(joinPolylines(lines, tol).map((line) => [line, "layer"] as const))
    return [shapes, paths, `layer ${barLayers.join(", ")}`]
  }
  // Some print-to-PDF exports draw lettering as thousands of tiny filled outlines.
  // In that case only unfilled strokes are candidates for bars.
  const filledStrokes = drawings.filter((p) => p.type.includes("f") && p.type.includes("s"))
  const tinyFilled = filledStrokes.filter((p) => Math.max(p.rect.x1 - p.rect.x0, p.rect.y1 - p.rect.y0) < 6)
  const outlinedText = tinyFilled.length >= 500 && tinyFilled.length >= filledStrokes.length * 0.9
  if (outlinedText) console.log(`  bars: ignoring ${filledStrokes.length} filled outlines (mostly small text)`)
  let candidates = outlinedText ? drawings.filter((p) => !(p.type.includes("f") && p.type.includes("s"))) : drawings
  const unfiltered = candidates
  // Only the black lines of the bars' width (text, dimensions, outlines are often other widths)
  const width = barWidth !== undefined ? barWidth.toFixed(2) : pickBarWidth(candidates)
  let mode = "black/gray lines"
  let tol: number | null = null
  if (width !== null) {
    candidates = candidates.filter((p) => !isBlackStroke(p) || widthKey(p) === width)
    mode += ` of width ${width}`
    // Bends are often separate little arcs whose ends miss the legs by a plot step (0.12 pt):
    // join them as layer bars are joined
    tol = Math.min(0.5, Math.max(MIN_JOIN_TOL, JOIN_SHARE_OF_WIDTH * Number(width)))
  }
  const others = width !== null ? otherWidthBars(unfiltered, width, tol!, roi) : []
  if (others.length) {
    console.log(`  bars: ${others.length} more lines of other widths drawn like bars (a beam drawn with another pen)`)
    mode += ` (+${others.length} of other widths)`
  }
  return [detectShapes(candidates, roi, tol, others), [], mode]
}

// ---------------------------------------------------------------- dimensions

// Measuring points of small filled markers: arrow tip or tick/dot centre
function markerPoints(drawings: Drawing[], maxSize = MAX_MARKER_SIZE): Pt[] {
  const points: Pt[] = []
  for (const path of drawings) {
    const r = path.rect
    if (!path.type.includes("f") || Math.max(width(r), height(r)) > maxSize) continue
    const verts: Pt[] = []
    for (const poly of pathPolylines(path)) {
      for (const q of poly) if (verts.every((v) => dist(q, v) > 1e-3)) verts.push(q)
    }
    if (verts.length === 3) {
      // Arrowhead: the tip is the corner opposite the shortest edge
      const [v0, v1, v2] = verts as [Pt, Pt, Pt]
      const edges = [dist(v1, v2), dist(v0, v2), dist(v0, v1)]
      points.push(verts[edges.indexOf(Math.min(...edges))]!)
    } else {
      points.push([(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2])
    }
  }
  return points
}

// Short stroked lines that may be dimension ends: slash ticks or extension-line stubs.
// Filled shapes are markers, never ticks (an arrowhead's back edge crosses the line too)
function tickSegments(drawings: Drawing[]): [Pt, Pt][] {
  const ticks: [Pt, Pt][] = []
  for (const path of drawings) {
    if (!path.type.includes("s") || path.type.includes("f")) continue
    for (const item of path.items) {
      if (item[0] !== "l") continue
      const length = dist(item[1], item[2])
      if (length >= 0.5 && length <= MAX_TICK_LENGTH) ticks.push([item[1], item[2]])
    }
  }
  return ticks
}

// Straight segments of the given paths, with collinear pieces joined
function candidateLines(paths: Drawing[]): Line[] {
  const groups = new Map<string, [Pt, Pt, Pt][]>()
  for (const path of paths) {
    if (!path.type.includes("s")) continue
    for (const item of path.items) {
      if (item[0] !== "l") continue
      let [a, b] = [item[1], item[2]]
      if (dist(a, b) < 0.5) continue
      let u = unit(a, b)
      if (u[0] < -1e-9 || (Math.abs(u[0]) <= 1e-9 && u[1] < 0)) [a, b, u] = [b, a, [-u[0], -u[1]]]
      const offset = -a[0] * u[1] + a[1] * u[0]
      const key = `${round((Math.atan2(u[1], u[0]) * 180) / Math.PI, 1)},${Math.round(offset / 0.05)}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push([a, b, u])
    }
  }

  const lines: Line[] = []
  for (const pieces of groups.values()) {
    const [origin, , u] = pieces[0]!
    const spans = pieces
      .map(([a, b]): [number, number] => [project(a, origin, u)[0], project(b, origin, u)[0]])
      .sort((x, y) => x[0] - y[0] || x[1] - y[1])
    let cur = [...spans[0]!] as [number, number]
    for (const [s0, s1] of spans.slice(1)) {
      const gap = s0 - cur[1]
      if (gap <= LINE_JOIN_GAP * Math.max(cur[1] - cur[0], s1 - s0)) {
        cur[1] = Math.max(cur[1], s1)
      } else {
        lines.push([origin, u, cur[0], cur[1]])
        cur = [s0, s1]
      }
    }
    lines.push([origin, u, cur[0], cur[1]])
  }
  return lines
}

// Pairs of consecutive markers lying on one line. Filled markers count where they
// sit; stroked ticks count where they cross the line
function dimensionIntervals(lines: Line[], markers: Pt[], ticks: [Pt, Pt][] = []): Dimension[] {
  const grid = new Grid<Pt>()
  for (const m of markers) grid.add(m, m[0], m[1], m[0], m[1])
  const tickGrid = new Grid<[Pt, Pt]>()
  for (const t of ticks) {
    tickGrid.add(t, Math.min(t[0][0], t[1][0]), Math.min(t[0][1], t[1][1]), Math.max(t[0][0], t[1][0]), Math.max(t[0][1], t[1][1]))
  }
  const minSin = Math.sin((MIN_TICK_ANGLE * Math.PI) / 180)

  const intervals: Dimension[] = []
  const seen = new Set<string>()
  for (const [origin, u, t0, t1] of lines) {
    const reach = MARKER_BEYOND_END + 0.15 * (t1 - t0)
    const a: Pt = [origin[0] + u[0] * (t0 - reach), origin[1] + u[1] * (t0 - reach)]
    const b: Pt = [origin[0] + u[0] * (t1 + reach), origin[1] + u[1] * (t1 + reach)]
    const found: [number, Pt][] = []
    for (const m of grid.query(Math.min(a[0], b[0]) - 1, Math.min(a[1], b[1]) - 1,
      Math.max(a[0], b[0]) + 1, Math.max(a[1], b[1]) + 1)) {
      const [along, across] = project(m, origin, u)
      // The end is where the marker sits along the line, on the line itself: a marker a
      // little off the line would tilt the interval and turn its text the wrong way up
      if (Math.abs(across) <= MARKER_ON_LINE && t0 - reach <= along && along <= t1 + reach) {
        found.push([along, [origin[0] + u[0] * along, origin[1] + u[1] * along]])
      }
    }
    if (ticks.length) {
      for (const [ta, tb] of tickGrid.query(Math.min(a[0], b[0]) - MAX_TICK_LENGTH, Math.min(a[1], b[1]) - MAX_TICK_LENGTH,
        Math.max(a[0], b[0]) + MAX_TICK_LENGTH, Math.max(a[1], b[1]) + MAX_TICK_LENGTH)) {
        const [alA, acA] = project(ta, origin, u)
        const [alB, acB] = project(tb, origin, u)
        if (acA * acB > 0 || Math.abs(acA - acB) < minSin * dist(ta, tb)) continue // misses the line, or too flat
        const along = alA + (acA / (acA - acB)) * (alB - alA)
        if (t0 - reach <= along && along <= t1 + reach) {
          found.push([along, [origin[0] + u[0] * along, origin[1] + u[1] * along]])
        }
      }
    }
    found.sort((x, y) => x[0] - y[0] || x[1][0] - y[1][0] || x[1][1] - y[1][1])
    const stops: [number, Pt][] = []
    for (const [along, m] of found) {
      if (!stops.length || along - stops.at(-1)![0] > 0.2) stops.push([along, m])
    }
    for (let i = 0; i < stops.length - 1; i++) {
      const [s0, p1] = stops[i]!
      const [s1, p2] = stops[i + 1]!
      if (s1 - s0 < 0.5) continue
      const key = [p1[0], p1[1], p2[0], p2[1]].map((v) => round(v, 1)).join(",")
      if (!seen.has(key)) {
        seen.add(key)
        intervals.push({ p1, p2, length_pt: s1 - s0, u, text: "", value: null, scale: null })
      }
    }
  }
  return intervals
}

// Reading direction u (left to right / bottom to top) and "down" v of a dimension's text
function textFrame(p1: Pt, p2: Pt): [Pt, Pt] {
  let u = unit(p1, p2)
  // Within a few degrees of vertical counts as vertical (plot rounding tilts lines slightly)
  if (Math.abs(u[0]) <= NEAR_VERTICAL ? u[1] > 0 : u[0] < 0) u = [-u[0], -u[1]]
  return [u, [-u[1], u[0]]]
}

// The text strokes of the number next to a dimension line (or null)
function glyphBlob(dim: Dimension, grid: Grid<Glyph>): Blob | null {
  const { p1, p2 } = dim
  const [u] = textFrame(p1, p2)
  const mid: Pt = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2]
  const half = dim.length_pt / 2
  const reach = MAX_TEXT_DISTANCE + 0.1 * dim.length_pt
  // Search a band along the line, not a square around it
  const band = reach + MAX_GLYPH_SIZE
  const xs = [p1[0], p2[0]]
  const ys = [p1[1], p2[1]]

  const near: Near[] = []
  for (const g of grid.query(Math.min(...xs) - band, Math.min(...ys) - band,
    Math.max(...xs) + band, Math.max(...ys) + band)) {
    const coords = g.corners.map((q) => project(q, mid, u))
    const al = coords.map((c) => c[0])
    const ac = coords.map((c) => c[1])
    const [c0, c1] = [Math.min(...ac), Math.max(...ac)]
    if (c0 < 0.05 && c1 > -0.05) continue // crosses the line: extension line, marker, not text
    near.push([g, Math.min(...al), Math.max(...al), c0, c1])
  }

  const gapTo = (n: Near) => Math.min(Math.abs(n[3]), Math.abs(n[4]))
  const seeds = near.filter((n) => n[1] < half && n[2] > -half && gapTo(n) <= reach)
  if (!seeds.length) return null
  const score = (n: Near) => gapTo(n) + 0.3 * Math.abs((n[1] + n[2]) / 2)
  const seed = seeds.reduce((best, n) => (score(n) < score(best) ? n : best))
  const blob = [seed]
  let [, a0, a1, c0, c1] = seed
  let grew = true
  while (grew) {
    grew = false
    const h = Math.max(c1 - c0, 0.5)
    for (const n of near) {
      if (blob.includes(n)) continue
      if (n[3] > c1 + 0.25 * h || n[4] < c0 - 0.25 * h) continue
      if (n[1] > a1 + 0.8 * h || n[2] < a0 - 0.8 * h) continue
      blob.push(n)
      ;[a0, a1, c0, c1] = [Math.min(a0, n[1]), Math.max(a1, n[2]), Math.min(c0, n[3]), Math.max(c1, n[4])]
      grew = true
    }
    if (blob.length > MAX_TEXT_STROKES) return null // far too much to be one number: hatching, a table, ...
  }
  return [blob.map((n) => n[0]), [a0, a1, c0, c1], mid, u]
}

// Draw the number's strokes black on white, reading left to right
// (turned half a turn when flip is set, for text written the other way round)
function renderBlob(blob: Blob, textHeight: number, flip = false): Promise<Buffer> {
  const [glyphs, [a0, a1, c0, c1], mid, u] = blob
  const zoom = textHeight / Math.max(c1 - c0, 0.3)
  const margin = 0.4 * (c1 - c0) + 0.2
  const w = Math.trunc((a1 - a0 + 2 * margin) * zoom) + 1
  const h = Math.trunc((c1 - c0 + 2 * margin) * zoom) + 1
  if (w * h > 4e6) return strokesPng(1, 1, [], 1)
  const polylines = glyphs.flatMap((g) => g.polylines.map((poly) => poly.map((q): Pt => {
    const [al, ac] = project(q, mid, u)
    return flip
      ? [Math.trunc((a1 - al + margin) * zoom), Math.trunc((c1 - ac + margin) * zoom)]
      : [Math.trunc((al - a0 + margin) * zoom), Math.trunc((ac - c0 + margin) * zoom)]
  })))
  return strokesPng(w, h, polylines, Math.max(2, Math.floor(textHeight / 12)))
}

// OCR at several sizes and vote: single OCR runs misread digits (5 -> 3) now and then.
// Round 1 reads every number at two sizes; if both agree it is accepted. The rest
// that look like numbers are read at the other sizes and the majority wins.
// With bothWays, numbers that do not read are read again turned half a turn
// (rotated sheets: "800" upside down reads "008")
async function ocrBlobs(blobs: Blob[], bothWays = false): Promise<string[]> {
  const results = blobs.map(() => "")
  const todo = blobs.flatMap(([, [a0, a1, c0, c1]], i) =>
    a1 - a0 <= MAX_TEXT_ASPECT * Math.max(c1 - c0, 0.1) ? [i] : []) // wider is not a number
  await ocrVote(blobs, todo, results, false)
  if (bothWays) {
    const again = todo.filter((i) => !DIM_NUMBER.test(results[i]!))
    const flipped = blobs.map(() => "")
    await ocrVote(blobs, again, flipped, true)
    for (const i of again) if (DIM_NUMBER.test(flipped[i]!)) results[i] = flipped[i]!
  }
  return results
}

async function ocrVote(blobs: Blob[], todo: number[], results: string[], flip: boolean) {
  const number = DIM_NUMBER
  const reads = new Map<number, string[]>(todo.map((i) => [i, []]))
  const readAt = async (indexes: number[], h: number) => {
    const texts = await ocrImages(await Promise.all(indexes.map((i) => renderBlob(blobs[i]!, h, flip))), OCR_WHITELIST)
    indexes.forEach((i, k) => reads.get(i)!.push(texts[k]!))
  }
  for (const h of OCR_HEIGHTS.slice(0, 2)) await readAt(todo, h)
  const vote: number[] = []
  for (const i of todo) {
    const r = reads.get(i)!
    if (r[0] === r[1] && number.test(r[0]!)) results[i] = r[0]!
    else if (r.some((t) => /\d{2}/.test(t))) vote.push(i)
    else results[i] = r[0]! // a letter or a label, not a number
  }
  for (const h of OCR_HEIGHTS.slice(2)) await readAt(vote, h)
  for (const i of vote) {
    const r = reads.get(i)!
    const top = mostCommon(r.filter((t) => number.test(t)))[0]
    results[i] = top && top[1] >= 2 ? top[0] : "?" + r[0] // no agreement: not trusted
  }
}

// Numbers in the PDF's real text: [value, centre, size]
function textWords(page: mupdf.Page): [number, Pt, number][] {
  const words: [number, Pt, number][] = []
  for (const { text, rect: r } of getWords(page)) {
    const w = text.replace(/,/g, "")
    if (/^\d{2,6}$/.test(w)) words.push([Number(w), [(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2], Math.max(width(r), height(r))])
  }
  return words
}

// strokedTicks (second try): also take stroked ticks and larger arrowheads as dimension
// ends, and read rotated text both ways
async function readDimensions(
  page: mupdf.Page, drawings: Drawing[], barPaths: Drawing[], dimLayers: string[], strokedTicks = false,
  ticksAnyLayer = false,
): Promise<Dimension[]> {
  const barSet = new Set(barPaths)
  const other = drawings.filter((p) => !barSet.has(p))
  const linePaths = dimLayers.length ? other.filter((p) => dimLayers.includes(p.layer)) : other
  // The second try also takes larger arrowheads (up to a tick's length). The third takes
  // ticks from any layer: some plots put the tick blocks on layer 0, not the dimension layer
  const ticks = strokedTicks ? tickSegments(ticksAnyLayer ? other : linePaths) : []
  const markers = markerPoints(other, strokedTicks ? MAX_TICK_LENGTH : MAX_MARKER_SIZE)
  const dims = dimensionIntervals(candidateLines(linePaths), markers, ticks)

  const words = textWords(page)
  const grid = new Grid<Glyph>(MAX_GLYPH_SIZE)
  for (const p of other) {
    const r = p.rect
    if (p.type.includes("s") && Math.max(width(r), height(r)) <= MAX_GLYPH_SIZE) {
      const polylines = pathPolylines(p)
      if (polylines.length) {
        grid.add({ polylines, corners: [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]] }, r.x0, r.y0, r.x1, r.y1)
      }
    }
  }

  const jobs: [Dimension, Blob][] = []
  for (const d of dims) {
    d.text = ""
    d.source = null
    const mid: Pt = [(d.p1[0] + d.p2[0]) / 2, (d.p1[1] + d.p2[1]) / 2]
    const [u] = textFrame(d.p1, d.p2)
    const reach = MAX_TEXT_DISTANCE + 0.1 * d.length_pt
    let best: [number, number] | null = null
    for (const [value, c, size] of words) {
      const [along, across] = project(c, mid, u)
      if (Math.abs(along) <= d.length_pt / 2 && Math.abs(across) <= reach + size) {
        const score = Math.abs(across) + 0.3 * Math.abs(along)
        if (!best || score < best[0]) best = [score, value]
      }
    }
    if (best) {
      d.text = String(best[1])
      d.source = "pdf text"
      continue
    }
    const blob = glyphBlob(d, grid)
    if (blob) jobs.push([d, blob])
  }

  const texts = await ocrBlobs(jobs.map(([, blob]) => blob), strokedTicks)
  jobs.forEach(([d], i) => {
    d.text = texts[i]!
    d.source = "ocr"
  })

  for (const d of dims) {
    d.value = DIM_NUMBER.test(d.text) ? Number(d.text) : null
    d.scale = d.value ? d.value / d.length_pt : null
  }
  return dims
}

function isStandardRatio(ratio: number, tol = 0.01): boolean {
  return STANDARD_SCALES.some((a) => STANDARD_SCALES.some((b) => Math.abs(ratio / (a / b) - 1) <= tol))
}

// The scale most dimensions agree on once plot rounding is allowed for, from those dimensions only.
// A misread number or an overridden text shifts a plain average but does not fit this consensus
function consensusScale(dims: Dimension[]): number {
  const events: [scale: number, change: number][] = []
  for (const d of dims) {
    if (d.length_pt <= PLOT_ROUNDING) continue
    events.push([d.value! / (d.length_pt + PLOT_ROUNDING), 1], [d.value! / (d.length_pt - PLOT_ROUNDING), -1])
  }
  events.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  let [open, most, best] = [0, 0, 0]
  events.forEach(([scale, change], i) => {
    open += change
    if (open > most) {
      most = open
      best = (scale + events[i + 1]![0]) / 2
    }
  })
  const agree = dims.filter((d) => Math.abs(d.value! / best - d.length_pt) <= PLOT_ROUNDING)
  const used = agree.length ? agree : dims
  const average = used.reduce((sum, d) => sum + d.value!, 0) / used.reduce((sum, d) => sum + d.length_pt, 0)
  // Short dimensions placed on one drawing grid all round the same way (every 800 reading
  // 21.12 pt where 21.075 is true), which biases the average; the scale can only lie where
  // every agreeing dimension allows it, so keep the average inside that range (if there is one)
  if (!agree.length) return average
  const low = Math.max(...agree.map((d) => d.value! / (d.length_pt + PLOT_ROUNDING)))
  const high = Math.min(...agree.map((d) => d.value! / (d.length_pt - PLOT_ROUNDING)))
  return low <= high ? Math.min(high, Math.max(low, average)) : average
}

// Scale groups with the main one merged from its rounding-split parts, or [] when
// too few dimensions back the main scale to trust it
function trustedGroups(dims: Dimension[], barsVertical = false): ScaleGroup[] {
  let groups = scaleGroups(dims)
  if (!groups.length) return []
  // The main scale is the one that covers the most of the drawing: the largest total
  // dimension length, not the most dimensions. Many small 1:25 sections can carry as
  // many dimensions as the long elevations they belong to
  const extent = (g: ScaleGroup) => dims.filter((d) => d.group_scale === g.scale).reduce((sum, d) => sum + d.length_pt, 0)
  groups.sort((a, b) => extent(b) - extent(a))
  // Elevations drawn N times deep carry depth dimensions overridden to the real depth ("600"
  // on 1200 drawn): a group of dimensions all across the bars at 1/N of a group all along
  // them. Lengths along the beam are drawn true, so the along group is the drawing scale
  // (as the CAD program measures the bars); the depth labels are no scale at all
  const share = (g: ScaleGroup, along: boolean) => {
    const own = dims.filter((d) => d.group_scale === g.scale)
    const vertical = own.filter((d) => Math.abs(d.p1[0] - d.p2[0]) <= NEAR_VERTICAL * d.length_pt).length
    const horizontal = own.filter((d) => Math.abs(d.p1[1] - d.p2[1]) <= NEAR_VERTICAL * d.length_pt).length
    return (along === barsVertical ? vertical : horizontal) / Math.max(own.length, 1)
  }
  const depths = groups[0]!
  if (share(depths, false) >= ONE_WAY_SHARE) {
    const along = groups.find((g) => g !== depths && share(g, true) >= ONE_WAY_SHARE
      && dims.filter((d) => d.group_scale === g.scale).length >= MIN_SCALE_DIMENSIONS
      && [2, 3, 4].some((n) => Math.abs(g.scale / (n * depths.scale) - 1) <= 0.01))
    if (along) {
      for (const d of dims) if (d.group_scale === depths.scale) d.group_scale = null
      groups = [along, ...groups.filter((g) => g !== depths && g !== along)]
    }
  }
  // Groups only slightly off the main one are the same scale: merge them
  const main = groups[0]!.scale
  const merged = new Set(groups.filter((g) => Math.abs(g.scale / main - 1) <= SAME_SCALE).map((g) => g.scale))
  const mergedDims = dims.filter((d) => merged.has(d.group_scale ?? NaN))
  if (mergedDims.length < MIN_SCALE_DIMENSIONS) {
    for (const d of dims) d.group_scale = null
    return []
  }
  // Rounding splits one scale into groups, each biased its own way: only all of them together are true
  const mergedScale = consensusScale(mergedDims)
  groups = [{ scale: mergedScale, count: mergedDims.length }, ...groups.slice(1).filter((g) =>
    !merged.has(g.scale) && isStandardRatio(g.scale / main))]
  for (const d of mergedDims) d.group_scale = mergedScale
  const kept = new Set(groups.map((g) => g.scale))
  for (const d of dims) if (!kept.has(d.group_scale ?? NaN)) d.group_scale = null
  return groups
}

// A few of the longest dimensions behind a scale, as "1400 = 44.10 pt"
function scaleExamples(dims: Dimension[], scale: number): string {
  const seen = new Set<number>()
  return dims
    .filter((d) => d.group_scale === scale)
    .sort((a, b) => b.length_pt - a.length_pt)
    .filter((d) => !seen.has(d.value!) && seen.add(d.value!))
    .slice(0, 3)
    .map((d) => `${d.value} = ${d.length_pt.toFixed(2)} pt`)
    .join(", ")
}

// mm per pt from a "SCALE 1:N" label in real text, assuming a true-size plot
function scaleFromLabel(page: mupdf.Page): [number | null, number | null] {
  const found = [...getText(page).matchAll(/SCALE\s*[-:=]?\s*1\s*[:/]\s*(\d+)/gi)].map((m) => m[1]!)
  if (!found.length) return [null, null]
  const n = Number(mostCommon(found)[0]![0])
  return [(25.4 / 72) * n, n]
}

// AutoCAD writes its plot scale into the page as a viewport measure dictionary:
// /VP [<< /BBox [..] /Measure << /X [<< /C k >>] >> >>], k = drawing units per pt. Units are taken
// as mm (as everywhere here). Viewports below 1 unit per pt are the paper sheet itself (0.35 mm
// per pt). Each viewport has a /BBox and a /Measure whose X C is drawing units per pt. A PDF of several layouts may carry every layout's viewports on every
// page; each layout's run then starts with its paper-space viewport (C <= 1). Grouped by layout,
// paper ones left out, boxes in page coordinates. [] when the PDF has none
function plotViewports(page: mupdf.Page): Viewport[][] {
  const pdfPage = page as mupdf.PDFPage
  if (typeof pdfPage.getObject !== "function") return []
  const raw = pdfPage.getObject().get("VP")
  if (raw.isNull()) return []
  const vps = raw.resolve()
  if (!vps.isArray()) return []
  const m = pdfPage.getTransform()
  const map = (x: number, y: number): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
  const groups: Viewport[][] = [[]]
  for (let i = 0; i < vps.length; i++) {
    let k: number
    let corners: number[]
    try {
      const vp = vps.get(i).resolve()
      const c = vp.get("Measure").resolve().get("X").resolve().get(0).resolve().get("C")
      const box = vp.get("BBox").resolve()
      if (!c.isNumber() || !box.isArray() || box.length !== 4) continue
      k = c.asNumber()
      corners = [0, 1, 2, 3].map((n) => box.get(n).asNumber())
    } catch {
      continue // no /Measure: not a scaled viewport
    }
    if (k <= 1) {
      if (groups.at(-1)!.length) groups.push([]) // paper space: a new layout starts
      continue
    }
    const [a, b] = [map(corners[0]!, corners[1]!), map(corners[2]!, corners[3]!)]
    groups.at(-1)!.push({ k, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] })
  }
  return groups.filter((g) => g.length)
}

const inBox = (box: BBox, points: Pt[], margin = VIEWPORT_MARGIN) => points.every(([x, y]) =>
  x >= box[0] - margin && x <= box[2] + margin && y >= box[1] - margin && y <= box[3] + margin)
const boxArea = (b: BBox) => (b[2] - b[0]) * (b[3] - b[1])

// Scale from the plot viewports alone (no dimensions agree): the one holding the most bar points
// wins (smallest on a tie)
function scaleFromViewport(page: mupdf.Page, shapes: Shape[]): [number, number] | null {
  const all = plotViewports(page).flat()
  const found = all.map((v) => ({
    k: v.k,
    inside: shapes.flatMap((s) => s.points).filter((p) => inBox(v.box, [p])).length,
    area: boxArea(v.box),
  }))
  found.sort((p, q) => q.inside - p.inside || p.area - q.area)
  return found.length ? [found[0]!.k, found.length] : null
}

// Each shape's own drawing scale when the page has viewports at other scales (a section plotted
// 1:75 beside 1:40 ones): this page's layout is the one with a viewport at the dimension scale;
// a shape inside a smaller viewport of it, at another scale, is drawn at that one. The function
// gives null for shapes at the main scale. null: no viewports, or none at the dimension scale
function viewportScales(page: mupdf.Page, mainScale: number): ((s: Shape) => number | null) | null {
  const [x0, y0, x1, y1] = page.getBounds()
  const pageBox: BBox = [x0, y0, x1, y1]
  const layout = plotViewports(page).find((g) => g.some((v) => Math.abs(v.k / mainScale - 1) <= VIEWPORT_MATCH)
    && g.every((v) => inBox(pageBox, [[v.box[0], v.box[1]], [v.box[2], v.box[3]]])))
  if (!layout) return null
  return (s) => {
    const own = layout.filter((v) => inBox(v.box, s.points)).sort((a, b) => boxArea(a.box) - boxArea(b.box))[0]
    return own && Math.abs(own.k / mainScale - 1) > VIEWPORT_MATCH ? own.k : null
  }
}

// ---------------------------------------------------------------- output

async function draw(page: mupdf.Page, shapes: Shape[], dpi: number, roi: Roi | null, outDir: string, pageNo: number) {
  const img = await renderPage(page, dpi, roi)
  const svg = shapesSvg(shapes, shapes.map((s) => `${s.tag} ${s.length_mm}`), img)
  await saveOverlay(img, svg,
    path.join(outDir, `page${pageNo}_shapes.png`), path.join(outDir, `page${pageNo}_shapes_only.png`))
}

function probe(
  page: mupdf.Page, drawings: Drawing[], dimLayers: string[], barMode: string,
  shapes: Shape[], dims: Dimension[], groups: ScaleGroup[],
) {
  const layers = mostCommon(drawings.map((p) => p.layer || "(none)")).slice(0, 15)
  const colors = mostCommon(
    drawings.filter((p) => p.color).map((p) => JSON.stringify([p.color!.map((v) => round(v, 2)), round(p.width ?? 0, 2)])),
  ).slice(0, 8)
  const [x0, y0, x1, y1] = page.getBounds()
  console.log(`  size ${(x1 - x0).toFixed(0)} x ${(y1 - y0).toFixed(0)} pt, ${drawings.length} paths,`
    + ` ${textWords(page).length} numbers in PDF text`)
  console.log(`  layers: ${JSON.stringify(Object.fromEntries(layers))}`)
  console.log(`  stroke colors (rgb, width): ${colors.map(([k, n]) => `${k} x${n}`).join(", ")}`)
  console.log(`  bars from: ${barMode} -> ${shapes.length} shapes`)
  console.log(`  dimension lines from: ${dimLayers.length ? "layer " + dimLayers.join(", ") : "any layer"}`
    + ` -> ${dims.length} marked intervals, ${dims.filter((d) => d.value).length} with a number`)
  const read = mostCommon(dims.filter((d) => d.text).map((d) => `${d.text} (${d.source})`)).slice(0, 25)
  console.log(`  text read (text, source): ${read.map(([k, n]) => `${k} x${n}`).join(", ")}`)
  for (const g of groups) console.log(`  scale group: ${g.scale.toFixed(3)} mm per pt (${g.count} dimensions)`)
}

// ---------------------------------------------------------------- main

async function processPage(page: mupdf.Page, pageNo: number, args: Args, roi: Roi | null): Promise<PageResult | null> {
  const drawings = getDrawings(page)
  const barLayers = findBarLayers(drawings, args.barLayer)
  if (args.barLayer && !barLayers.length) {
    console.log(`  warning: no layer named '${args.barLayer}'; using black/gray lines`)
  }
  const layerNames = [...new Set(drawings.map((p) => p.layer))]
  const dimLayers = args.dimLayer
    ? layerNames.filter((n) => n.toLowerCase() === args.dimLayer!.toLowerCase())
    : layerNames.filter((n) => n && DIM_LAYER_PATTERN.test(n))

  const [shapes, barPaths, barMode] = findBars(drawings, barLayers, roi, args.barWidth)

  let dims: Dimension[] = []
  let groups: ScaleGroup[] = []
  let mainScale: number | null
  let scaleNote: string | null
  if (args.mmPerPt) {
    [mainScale, scaleNote] = [args.mmPerPt, "given (--mm-per-pt)"]
  } else if (args.scale) {
    [mainScale, scaleNote] = [(25.4 / 72) * args.scale, `given (--scale 1:${args.scale})`]
  } else {
    // First filled arrowheads/ticks only; if that gives no trusted scale, also stroked
    // ticks (slashes, extension stubs) with rotated text read both ways
    let how = ""
    // Which way the bars mostly run (along the beams): total length of their straight runs
    let [runX, runY] = [0, 0]
    for (const s of shapes) {
      for (let i = 1; i < s.points.length; i++) {
        runX += Math.abs(s.points[i]![0] - s.points[i - 1]![0])
        runY += Math.abs(s.points[i]![1] - s.points[i - 1]![1])
      }
    }
    const barsVertical = runY > runX
    dims = await readDimensions(page, drawings, barPaths, dimLayers)
    groups = trustedGroups(dims, barsVertical)
    if (!groups.length) {
      dims = await readDimensions(page, drawings, barPaths, dimLayers, true)
      groups = trustedGroups(dims, barsVertical)
      how = ", second try: stroked ticks / large arrows"
    }
    if (!groups.length && dimLayers.length) {
      dims = await readDimensions(page, drawings, barPaths, dimLayers, true, true)
      groups = trustedGroups(dims, barsVertical)
      how = ", third try: stroked ticks on any layer"
    }
    if (groups.length) {
      mainScale = groups[0]!.scale
      scaleNote = `from ${groups[0]!.count} dimensions${how}`
      console.log(`  scale: ${mainScale.toFixed(3)} mm per pt = 1:${(mainScale / (25.4 / 72)).toFixed(1)} on paper; `
        + `${groups[0]!.count} dimensions agree, e.g. ${scaleExamples(dims, mainScale)}`)
    } else if (scaleFromViewport(page, shapes)) {
      // No dimensions agree (e.g. a schematic sheet whose callouts are not to scale): the
      // plotter's own scale gives lengths as drawn in the CAD file
      const [k, n] = scaleFromViewport(page, shapes)!
      mainScale = k
      scaleNote = `from the PDF's plot scale (AutoCAD viewport${n > 1 ? ` 1 of ${n}` : ""}; no dimensions agree)`
      console.log(`  scale: ${k.toFixed(3)} mm per pt = 1:${(k / (25.4 / 72)).toFixed(1)} on paper, `
        + "from the plot scale stored in the PDF; lengths as drawn in the CAD file")
    } else {
      const [scale, n] = scaleFromLabel(page)
      mainScale = scale
      scaleNote = scale ? `from label SCALE 1:${n} (assumes true-size plot)` : null
    }
  }

  if (args.probe) probe(page, drawings, dimLayers, barMode, shapes, dims, groups)
  if (mainScale === null) {
    console.log(`  page ${pageNo}: no scale found (no readable dimensions, no SCALE label).`
      + " Use --scale N or --mm-per-pt X, or --probe to see what the page contains.")
    return null
  }

  // Vertical scale: given, or assumed equal to the horizontal one
  let scaleY: number
  let scaleYNote: string
  if (args.mmPerPtY || args.scaleY) {
    scaleY = args.mmPerPtY || (25.4 / 72) * args.scaleY!
    scaleYNote = "given"
  } else if (args.verticalRatio) {
    scaleY = mainScale / args.verticalRatio
    scaleYNote = `horizontal / ${args.verticalRatio} (given --vertical-ratio)`
  } else {
    scaleY = mainScale
    const vertical = dims.filter((d) => d.group_scale === mainScale && Math.abs(d.p1[0] - d.p2[0]) < 0.05)
    scaleYNote = vertical.length
      ? `same as horizontal (checked by ${vertical.length} vertical dimensions)`
      : "ASSUMED same as horizontal: no vertical dimensions to check it"
  }
  let measuredDims = groups.length ? dims : []
  measure(shapes, measuredDims, mainScale, scaleY, 1, viewportScales(page, mainScale))
  shapes.forEach((s, i) => (s.tag = `#${i + 1}`))

  // Which beam each shape belongs to, from the beam titles ("B47 (300x600)")
  let titles = findBeamTitles(page)
  if (!titles.length) {
    console.log("  beams: no readable PDF titles, trying OCR")
    titles = findBeamTitles(page, await ocrPageWords(page))
  }
  const assignment = assignBeams(shapes, titles)
  shapes.forEach((s, i) => {
    const [t, also] = assignment.beams[i]!
    s.beam = t?.label ?? null
    s.beam_size = t?.size ?? null
    s.also_in = also.map((a) => a.label)
  })
  const inBeams = shapes.filter((s) => s.beam).length
  console.log(`  beams: ${titles.length} titles; ${inBeams} of ${shapes.length} shapes assigned`
    + `${shapes.some((s) => s.also_in!.length) ? `, ${shapes.filter((s) => s.also_in!.length).length} run on into a neighbouring beam` : ""}`
    + `${titles.length ? "" : " (no beam titles in the PDF text)"}`)

  // Check the scale against the beam depths in the titles
  const barSet = new Set(barPaths)
  const lines = drawings.filter((p) => !barSet.has(p) && p.type.includes("s"))
    .flatMap((p) => p.items.filter((it) => it[0] === "l").map((it) => [it[1], it[2]] as [Pt, Pt]))
  const verdict = depthVerdict(checkDepths(shapes, assignment, lines, scaleY))
  if (verdict.status === "confirmed") {
    console.log(`  scale check: ${verdict.text}`)
    if (scaleYNote.startsWith("ASSUMED")) scaleYNote = "same as horizontal (checked by beam depths)"
  } else if (verdict.status === "unchecked") {
    console.log(`  scale check: ${verdict.text}`)
  } else {
    console.log(`  WARNING: ${verdict.text}`)
    if (verdict.status === "exaggerated" && scaleYNote.startsWith("ASSUMED")) {
      scaleYNote = `same as horizontal, but beams are drawn ${verdict.factor}x deep (lengths as drawn)`
    }
  }
  // No beam titles to check against: the sections' depth dimensions tell the depths instead,
  // and elevations drawn N times deeper than their horizontal scale are measured at 1/N vertically
  let [depthText, depthStatus] = [verdict.text, verdict.status as DepthStatus]
  if (verdict.status === "unchecked" && scaleYNote.startsWith("ASSUMED")) {
    const check = sectionDepthCheck(shapes, (s) => !s.detail && s.mm_per_pt === round(mainScale!, 3), lines, dims, mainScale)
    console.log(`  scale check (sections): ${check.text}`)
    if (check.factor === 1) {
      scaleYNote = "same as horizontal (checked by section depths)"
      ;[depthText, depthStatus] = [check.text, "confirmed"]
    } else if (check.factor) {
      // The elevations' dimensions read N times what is drawn (a dimension scale factor, e.g.
      // DIMLFAC 2 on elevations squashed along the beam): the true drawing scale is the sections'
      // one. Lengths are as drawn, the same as the CAD program's length of each bar
      const dimsScale = mainScale
      // That group must be dimensioned both ways (a section's width and depth): a group of
      // vertical dimensions only is the elevations' own depths, overridden to read less than
      // drawn (depths drawn N times deep), and then the main scale is the drawing scale
      const both = (g: ScaleGroup) => {
        const own = dims.filter((d) => d.group_scale === g.scale)
        const vertical = own.filter((d) => Math.abs(d.p1[0] - d.p2[0]) <= NEAR_VERTICAL * d.length_pt).length
        return vertical > 0 && own.length - vertical > 0
      }
      const drawing = groups.find((g) => Math.abs((g.scale * check.factor!) / dimsScale - 1) <= 0.01 && both(g))
      if (drawing) {
        mainScale = scaleY = drawing.scale
        measuredDims = dims.filter((d) => d.group_scale !== dimsScale)
        measure(shapes, measuredDims, mainScale, mainScale, 1, viewportScales(page, mainScale))
        scaleNote = `from ${drawing.count} section dimensions (elevation dimensions read ${check.factor}x the drawing)`
        scaleYNote = "same as horizontal (as drawn; checked by section depths)"
        ;[depthText, depthStatus] = [`${check.text}: their dimensions read ${check.factor}x what is drawn, `
          + `lengths are as drawn at ${mainScale.toFixed(3)} mm per pt`, "corrected"]
        console.log(`  drawing scale: ${mainScale.toFixed(3)} mm per pt (sections); elevation dimensions read `
          + `${check.factor}x the drawing (${dimsScale.toFixed(3)} mm per pt); lengths as drawn`)
      } else {
        ;[depthText, depthStatus] = [`${check.text}: lengths as drawn at the dimension scale`, "exaggerated"]
        console.log(`  WARNING: ${depthText}`)
        scaleYNote = `same as horizontal, but elevations are drawn ${check.factor}x deep (lengths as drawn)`
      }
    }
  }
  if (scaleYNote.startsWith("ASSUMED")) {
    console.log(`  warning: vertical scale ${scaleYNote}. If the sheet is not drawn to scale`
      + " vertically, give it with --vertical-ratio R, --scale-y N or --mm-per-pt-y X.")
  }

  // A correction from a bar length the user checked: every length times the factor
  const factor = args.lengthFactor?.get(pageNo) ?? args.lengthFactor?.get(0) ?? 1
  if (factor !== 1) {
    measure(shapes, measuredDims, mainScale, scaleY, factor, viewportScales(page, mainScale))
    console.log(`  scale corrected: ${mainScale.toFixed(3)} x ${factor.toFixed(4)} = ${(mainScale * factor).toFixed(3)} mm per pt`
      + " (--length-factor, from a checked bar length)")
    mainScale *= factor
    scaleY *= factor
    scaleNote = `corrected x${factor.toFixed(4)} from a checked bar length (found ${scaleNote})`
  }

  console.log(`  page ${pageNo}: ${shapes.length} shapes (${barMode}), scale ${mainScale.toFixed(3)} mm/pt ${scaleNote}`)
  return {
    page: pageNo, mm_per_pt: round(mainScale, 4), scale_from: scaleNote!,
    mm_per_pt_vertical: round(scaleY, 4), vertical_scale_from: scaleYNote,
    length_factor: factor,
    bars_from: barMode, beam_titles: titles.length, shapes_in_beams: inBeams,
    depth_check: depthText, depth_status: depthStatus, shapes,
  }
}

// "1.02" -> all pages; "2:1.02,3:0.5" -> per page (key 0 = all pages)
function parseFactors(v?: string): Map<number, number> | undefined {
  if (!v) return undefined
  const map = new Map<number, number>()
  for (const part of v.split(",")) {
    const [a, b] = part.includes(":") ? part.split(":") : ["0", part]
    const f = Number(b)
    if (!(f > 0) || !Number.isInteger(Number(a))) throw new Error(`bad --length-factor "${v}"`)
    map.set(Number(a), f)
  }
  return map
}

// "--rotate 90" (every page) or "1:90,3:180" (per page): page -> degrees clockwise (page 0 = all)
function parseTurns(v?: string): Map<number, Turn> | undefined {
  if (!v) return undefined
  const map = new Map<number, Turn>()
  for (const part of v.split(",")) {
    const [a, b] = part.includes(":") ? part.split(":") : ["0", part]
    const t = Number(b)
    if (![0, 90, 180, 270].includes(t) || !Number.isInteger(Number(a))) throw new Error(`bad --rotate "${v}"`)
    map.set(Number(a), t as Turn)
  }
  return map
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      pages: { type: "string" }, // "1,2"
      scale: { type: "string" },
      "mm-per-pt": { type: "string" },
      "scale-y": { type: "string" },
      "mm-per-pt-y": { type: "string" },
      "vertical-ratio": { type: "string" },
      "length-factor": { type: "string" }, // "1.02" or "2:1.02,3:0.5"
      "bar-layer": { type: "string" },
      // Line width (pt) of the bars when the PDF has no bar layer, e.g. 0.24; picked by itself if not given
      "bar-width": { type: "string" },
      "dim-layer": { type: "string" },
      roi: { type: "string" },
      dpi: { type: "string", default: "300" },
      out: { type: "string" },
      probe: { type: "boolean", default: false },
      // Ask an LLM (OpenRouter) whether each page is sideways / upside down and turn it upright first
      "auto-rotate": { type: "boolean", default: true },
      // Or turn pages clockwise yourself: "90" for every page, or "1:90,3:180" per page
      rotate: { type: "string" },
    },
  })
  const pdf = positionals[0]
  if (!pdf) {
    console.error("usage: bun src/rebar_finder.ts file.pdf [options]")
    process.exit(1)
  }
  const num = (v?: string) => (v === undefined ? undefined : Number(v))
  const args: Args = {
    pages: values.pages?.split(",").map(Number),
    scale: num(values.scale),
    mmPerPt: num(values["mm-per-pt"]),
    scaleY: num(values["scale-y"]),
    mmPerPtY: num(values["mm-per-pt-y"]),
    verticalRatio: num(values["vertical-ratio"]),
    lengthFactor: parseFactors(values["length-factor"]),
    barLayer: values["bar-layer"],
    barWidth: num(values["bar-width"]),
    dimLayer: values["dim-layer"],
    dpi: Number(values.dpi),
    probe: values.probe!,
  }

  const turns = parseTurns(values.rotate)
  const doc = await openPdf(pdf)
  const outDir = values.out ?? path.basename(pdf, path.extname(pdf)) + "_results"
  await mkdir(outDir, { recursive: true })
  const roi = parseRoi(values.roi)

  const results: PageResult[] = []
  const images = new Map<Shape, string>()
  const pages = args.pages ?? Array.from({ length: doc.countPages() }, (_, i) => i + 1)
  for (const pageNo of pages) {
    console.log(`Page ${pageNo}:`)
    let page = doc.loadPage(pageNo - 1)
    const forced = turns?.get(pageNo) ?? turns?.get(0)
    let turn: Turn = forced ?? 0
    let sure = forced !== undefined || !values["auto-rotate"]
    let byText: Turn | null = null
    if (!sure) {
      // Real text tells the turn on its own; the vision model only for sheets without it
      byText = textTurn(doc, pageNo)
      if (byText !== null) {
        turn = byText
        sure = true
        console.log(`  orientation: text reads left to right at ${turn} degrees`)
      } else {
        try {
          turn = await detectTurn(page)
          sure = true
        } catch (e) {
          console.log(`  warning: ${e instanceof Error ? e.message : e}; trying OCR`)
        }
      }
    }
    if (turn) page = rotatePage(doc, pageNo, turn)
    // Check a vision model's answer against readable beam titles when the PDF has no text.
    if (forced === undefined && values["auto-rotate"] && byText === null && !findBeamTitles(page).length) {
      const count = findBeamTitles(page, await ocrPageWords(page)).length
      if (count) sure = true
      if (!count) {
        let best = 0
        let bestTurn = turn
        let current = turn
        for (const candidate of [0, 90, 180, 270] as Turn[]) {
          if (candidate === turn) continue
          page = rotatePage(doc, pageNo, ((candidate - current + 360) % 360) as Turn)
          current = candidate
          const found = findBeamTitles(page, await ocrPageWords(page)).length
          if (found > best) { best = found; bestTurn = candidate }
        }
        // Too few titles to trust OCR: go back to the vision model's turn
        const target = best >= 2 ? bestTurn : turn
        page = rotatePage(doc, pageNo, ((target - current + 360) % 360) as Turn)
        if (best >= 2) {
          turn = bestTurn
          sure = true
          console.log(`  orientation: OCR found ${best} beam titles at ${turn} degrees`)
        }
      }
    }
    if (!sure) console.log(`  WARNING: page ${pageNo} orientation could not be checked, read as it is`)
    if (turn) console.log(`  rotated ${turn} degrees clockwise`)
    const result = await processPage(page, pageNo, args, roi)
    if (result) {
      result.rotated = turn
      await draw(page, result.shapes, args.dpi, roi, outDir, pageNo)
      const files = await saveShapeImages(result.shapes, outDir, pageNo)
      result.shapes.forEach((s, i) => images.set(s, files[i]!))
      results.push(result)
    }
  }

  const rows = results.flatMap((r) => r.shapes.map((s) => ({
    page: r.page,
    tag: s.tag,
    beam: s.beam ?? null,
    beam_size: s.beam_size ?? null,
    also_in: s.also_in ?? [],
    shape: s.name,
    type: s.type,
    true_length_mm: s.true_length_mm,
    length_to_corners_mm: s.length_mm,
    segments_mm: s.segments_mm!,
    straight_length_mm: s.straight_length_mm,
    straight_parts_mm: s.straight_mm!,
    points_pt: s.points,
    image: images.get(s),
  })))

  await Bun.write(path.join(outDir, "shapes.json"), JSON.stringify({
    pdf,
    pages: results.map(({ shapes, ...info }) => info),
    shapes: rows,
  }, null, 2))
  let csv = csvRow(["page", "tag", "beam", "beam_size", "also_in", "shape", "type", "true_length_mm", "length_to_corners_mm",
    "segments_mm", "straight_length_mm", "straight_parts_mm", "image"])
  for (const row of rows) {
    csv += csvRow([row.page, row.tag, row.beam ?? "", row.beam_size ?? "", row.also_in.join(" "), row.shape, row.type,
      row.true_length_mm, row.length_to_corners_mm,
      row.segments_mm.join(" + "), row.straight_length_mm, row.straight_parts_mm.join(" + "), row.image])
  }
  await Bun.write(path.join(outDir, "shapes.csv"), csv)
  console.log(`Saved ${rows.length} shapes to ${outDir}/ (shapes.json, shapes.csv, page images, shapes/*.png)`)
}

if (import.meta.main) await main()
