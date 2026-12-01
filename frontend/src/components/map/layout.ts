import { forceCenter, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from 'd3-force'

export interface Region { id: number; members: string[] }
export interface Tie { a: string; b: string; score: number }

/**
 * Where everything goes.
 *
 * Each group is arranged by itself first, then the groups are packed as whole
 * rectangles, so two groups can never lie across each other: which region a
 * mark is in has one answer. d3's own jiggle is seeded, and the starts are
 * fixed, so the same things always make the same picture.
 *
 * Regions with an order are laid out along it, row by row and back again, so
 * that the way through them is a line the eye can follow.
 */

/** The room one mark needs, with its words under it. */
export const CELL_W = 176
export const CELL_H = 82
const PAD = 30
const HEAD = 66
const GAP = 44
/** Screens are wide, so the map is. */
const WIDE = 1.9

export interface Box { x: number; y: number; w: number; h: number }
export interface Layout {
  at: Map<string, [number, number]>
  boxes: Map<number, Box>
  width: number
  height: number
}

interface P extends SimulationNodeDatum { id: string; x: number; y: number }
interface G extends SimulationNodeDatum, Box { id: number; x: number; y: number }

/** Push apart whatever overlaps, along whichever axis it overlaps least. */
function separate(ps: { x: number; y: number }[], size: (i: number) => [number, number], rounds: number, wide = 1) {
  for (let r = 0; r < rounds; r++) {
    let moved = false
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) {
        const [wi, hi] = size(i)
        const [wj, hj] = size(j)
        const dx = ps[j].x - ps[i].x
        const dy = ps[j].y - ps[i].y
        const ox = (wi + wj) / 2 - Math.abs(dx)
        const oy = (hi + hj) / 2 - Math.abs(dy)
        if (ox <= 0.5 || oy <= 0.5) continue
        moved = true
        if (ox < oy * wide) {
          const s = (ox / 2) * (dx >= 0 ? 1 : -1)
          ps[i].x -= s
          ps[j].x += s
        } else {
          const s = (oy / 2) * (dy >= 0 ? 1 : -1)
          ps[i].y -= s
          ps[j].y += s
        }
      }
    }
    if (!moved) return
  }
}

function inside(ids: string[], edges: Tie[]): P[] {
  const n = ids.length
  const ps: P[] = ids.map((id, i) => {
    const t = (i / n) * 2 * Math.PI
    return { id, x: Math.cos(t) * CELL_W * Math.sqrt(n) * 0.4, y: Math.sin(t) * CELL_H * Math.sqrt(n) * 0.4 }
  })
  const has = new Set(ids)
  const links = edges.filter((e) => has.has(e.a) && has.has(e.b))
    .map((e) => ({ source: e.a, target: e.b, s: e.score }))
  forceSimulation(ps)
    .force('link', forceLink<P, (typeof links)[number]>(links).id((p) => p.id).distance(120).strength((l) => 0.15 + Math.min(0.5, l.s)))
    .force('push', forceManyBody().strength(-260))
    .force('x', forceX(0).strength(0.06))
    .force('y', forceY(0).strength(0.14))
    .stop().tick(260)
  separate(ps, () => [CELL_W, CELL_H], 240)
  return ps
}

/**
 * A big group as rows, wider than it is tall: who sits near whom in the force
 * layout still decides the row and the place in it. A dense group (thirty
 * authors of one paper all tied to each other) otherwise comes out as a tall
 * column, which a wide screen shows as a sliver.
 */
function inRows(ps: P[]): P[] {
  // About 1.6 times as wide as tall.
  const cols = Math.ceil(Math.sqrt(1.6 * ps.length * (CELL_H / CELL_W)))
  const byY = [...ps].sort((a, b) => a.y - b.y)
  const rows = Math.ceil(ps.length / cols)
  for (let r = 0; r < rows; r++) {
    const row = byY.slice(r * cols, (r + 1) * cols).sort((a, b) => a.x - b.x)
    row.forEach((p, i) => {
      p.x = (i - (row.length - 1) / 2) * CELL_W
      p.y = (r - (rows - 1) / 2) * CELL_H
    })
  }
  return ps
}

/** In order: along a row, then back along the next. */
function alongRows(gs: G[]) {
  const gap = 96
  const area = gs.reduce((s, g) => s + (g.w + gap) * (g.h + GAP), 0)
  const room = Math.max(Math.sqrt(area * 2.3), ...gs.map((g) => g.w))
  const rows: G[][] = [[]]
  let w = 0
  for (const g of gs) {
    if (w > 0 && w + g.w > room) {
      rows.push([])
      w = 0
    }
    rows[rows.length - 1].push(g)
    w += g.w + gap
  }
  let y = 0
  rows.forEach((row, r) => {
    const h = Math.max(...row.map((g) => g.h))
    const line = r % 2 ? [...row].reverse() : row
    const total = line.reduce((s, g) => s + g.w, 0) + gap * (line.length - 1)
    // Turned at the end it arrived at, so the step down to the next row is short.
    const full = Math.max(...rows.map((q) => q.reduce((s, g) => s + g.w, 0) + gap * (q.length - 1)))
    let x = r % 2 ? full - total : 0
    for (const g of line) {
      g.x = x + g.w / 2
      g.y = y + h / 2
      x += g.w + gap
    }
    y += h + GAP + 30
  })
}

/** `compact`: a group of more than eight that comes out taller than wide is set in rows. */
export function arrange(groups: Region[], edges: Tie[], ordered = false, compact = false): Layout {
  const of = new Map(groups.flatMap((g) => g.members.map((p) => [p, g.id] as [string, number])))
  const local = new Map<number, P[]>()
  const gs: G[] = groups.map((g, i) => {
    let ps = inside(g.members, edges)
    if (compact && ps.length > 8) {
      const w = Math.max(...ps.map((p) => p.x)) - Math.min(...ps.map((p) => p.x)) + CELL_W
      const h = Math.max(...ps.map((p) => p.y)) - Math.min(...ps.map((p) => p.y)) + CELL_H
      if (h > w * 0.6) ps = inRows(ps)
    }
    const x0 = Math.min(...ps.map((p) => p.x)) - CELL_W / 2 - PAD
    const x1 = Math.max(...ps.map((p) => p.x)) + CELL_W / 2 + PAD
    const y0 = Math.min(...ps.map((p) => p.y)) - CELL_H / 2 - PAD - HEAD
    const y1 = Math.max(...ps.map((p) => p.y)) + CELL_H / 2 + PAD
    // Kept about the middle of the rectangle, so moving one moves the other.
    for (const p of ps) {
      p.x -= (x0 + x1) / 2
      p.y -= (y0 + y1) / 2
    }
    local.set(g.id, ps)
    const t = (i / groups.length) * 2 * Math.PI
    return { id: g.id, x: Math.cos(t) * 420 * WIDE, y: Math.sin(t) * 420, w: x1 - x0, h: y1 - y0 }
  })

  if (ordered) alongRows(gs)
  else {
    const between = new Map<string, { source: number; target: number; s: number }>()
    for (const e of edges) {
      const a = of.get(e.a)
      const b = of.get(e.b)
      if (a === undefined || b === undefined || a === b) continue
      const key = `${Math.min(a, b)}-${Math.max(a, b)}`
      const was = between.get(key)
      if (was) was.s += e.score
      else between.set(key, { source: a, target: b, s: e.score })
    }
    forceSimulation(gs)
      .force('link', forceLink<G, { source: number; target: number; s: number }>([...between.values()]).id((g) => g.id)
        .distance(340).strength((l) => Math.min(0.5, 0.06 + l.s * 0.15)))
      .force('push', forceManyBody().strength(-900))
      .force('x', forceX(0).strength(0.1))
      .force('y', forceY(0).strength(0.1 * WIDE * 1.4))
      .force('mid', forceCenter(0, 0))
      .stop().tick(300)
    // Drawn in, then let go: packed tightly without ever overlapping. How
    // readily they slide sideways decides the shape, so a few are tried and the
    // one that fills a screen best is kept.
    const from = gs.map((g) => [g.x, g.y])
    const size = (k: number): [number, number] => [gs[k].w + GAP, gs[k].h + GAP]
    let best: { room: number; at: number[][] } | null = null
    for (const wide of [0.7, 0.85, 1, 1.15, 1.3, 1.5]) {
      gs.forEach((g, i) => [g.x, g.y] = from[i])
      for (let i = 0; i < 60; i++) {
        for (const g of gs) {
          g.x *= 0.96
          g.y *= 0.95
        }
        separate(gs, size, 80, wide)
      }
      separate(gs, size, 600, wide)
      const w = Math.max(...gs.map((g) => g.x + g.w / 2)) - Math.min(...gs.map((g) => g.x - g.w / 2))
      const h = Math.max(...gs.map((g) => g.y + g.h / 2)) - Math.min(...gs.map((g) => g.y - g.h / 2))
      const room = Math.max(w / WIDE, h)
      if (!best || room < best.room) best = { room, at: gs.map((g) => [g.x, g.y]) }
    }
    gs.forEach((g, i) => [g.x, g.y] = best!.at[i])
  }

  const x0 = Math.min(...gs.map((g) => g.x - g.w / 2))
  const y0 = Math.min(...gs.map((g) => g.y - g.h / 2))
  const at = new Map<string, [number, number]>()
  const boxes = new Map<number, Box>()
  for (const g of gs) {
    for (const p of local.get(g.id)!) at.set(p.id, [p.x + g.x - x0, p.y + g.y - y0])
    boxes.set(g.id, { x: g.x - g.w / 2 - x0, y: g.y - g.h / 2 - y0, w: g.w, h: g.h })
  }
  return {
    at, boxes,
    width: Math.max(...gs.map((g) => g.x + g.w / 2)) - x0,
    height: Math.max(...gs.map((g) => g.y + g.h / 2)) - y0,
  }
}

/** The question's own room, beside its sides. */
export const QUESTION_W = 250

export interface Fork { key: string; x: number; y: number; w: number; h: number; to: number[]; cell: Box }

/**
 * Questions that fork. Each is a cell: the question at the left, the sides that
 * answer it one under another at the right, so that what is opposed is adjacent.
 * Cells go into columns, shortest first.
 */
export function arrangeForks(debates: { key: string; sides: Region[] }[]): Layout & { forks: Fork[] } {
  const head = 104
  const cells = debates.map((d) => {
    const sides = d.sides.map((g) => {
      // Two abreast at most, in the order given: a side is read, not explored.
      const cols = Math.min(2, g.members.length)
      const rows = Math.ceil(g.members.length / cols)
      return { g, cols, w: Math.max(cols * CELL_W, 300) + PAD * 2, h: rows * CELL_H + PAD + head }
    })
    return { d, sides, w: QUESTION_W + 70 + Math.max(...sides.map((s) => s.w)), h: sides.reduce((s, x) => s + x.h + 26, -26) }
  })
  const n = cells.length
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3
  const colW = Math.max(...cells.map((c) => c.w))
  const ys = Array.from({ length: cols }, () => 0)
  const at = new Map<string, [number, number]>()
  const boxes = new Map<number, Box>()
  const forks: Fork[] = []
  for (const c of cells) {
    const col = ys.indexOf(Math.min(...ys))
    const x0 = col * (colW + 110)
    let y = ys[col]
    forks.push({
      key: c.d.key, x: x0, y: y + c.h / 2, w: QUESTION_W, h: c.h, to: c.sides.map((s) => s.g.id),
      cell: { x: x0, y, w: c.w, h: c.h },
    })
    for (const s of c.sides) {
      const x = x0 + QUESTION_W + 70
      boxes.set(s.g.id, { x, y, w: s.w, h: s.h })
      s.g.members.forEach((m, i) => {
        const row = Math.floor(i / s.cols)
        const inRow = Math.min(s.cols, s.g.members.length - row * s.cols)
        at.set(m, [x + s.w / 2 + ((i % s.cols) - (inRow - 1) / 2) * CELL_W, y + head + CELL_H / 2 + row * CELL_H - 14])
      })
      y += s.h + 26
    }
    ys[col] += c.h + 110
  }
  return {
    at, boxes, forks,
    width: cols * colW + (cols - 1) * 110,
    height: Math.max(...ys) - 110,
  }
}

/** A line with a slight bow, stopped short of both marks, and its middle. */
export function bow(a: [number, number], b: [number, number], id: string, ra: number, rb: number) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const d = Math.hypot(dx, dy) || 1
  const side = id.charCodeAt(id.length - 1) % 2 ? 1 : -1
  const off = Math.min(46, d * 0.1) * side
  const cx = (a[0] + b[0]) / 2 - (dy / d) * off
  const cy = (a[1] + b[1]) / 2 + (dx / d) * off
  const trim = (from: [number, number], r: number): [number, number] => {
    const l = Math.hypot(cx - from[0], cy - from[1]) || 1
    return [from[0] + ((cx - from[0]) / l) * r, from[1] + ((cy - from[1]) / l) * r]
  }
  const s = trim(a, ra)
  const e = trim(b, rb)
  return {
    d: `M${s[0].toFixed(1)},${s[1].toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${e[0].toFixed(1)},${e[1].toFixed(1)}`,
    mid: [0.25 * s[0] + 0.5 * cx + 0.25 * e[0], 0.25 * s[1] + 0.5 * cy + 0.25 * e[1]] as [number, number],
  }
}
