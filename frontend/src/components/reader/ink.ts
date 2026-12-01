/**
 * Freehand ink: capture, thinning, smoothing, hit-testing.
 *
 * Points are page-normalised ([0..1] on both axes) and stored flat —
 * `[x0,y0,x1,y1,...]`. A single brush stroke is hundreds of points, and the
 * `[{x,y}]` form triples the stored JSON for nothing.
 */

import type { Rect } from '../../types'

/** Drop points that add nothing to the shape (Ramer–Douglas–Peucker).
 *
 *  A 60Hz pointer emits far more detail than a 2px-wide stroke can show, so
 *  thinning is not an optimisation here — it is what keeps a page of margin
 *  notes from being a megabyte of JSON. */
export function simplify(pts: number[], tol = 0.0009): number[] {
  const n = pts.length / 2
  if (n < 3) return pts.slice()

  const keep = new Uint8Array(n)
  keep[0] = keep[n - 1] = 1
  const stack: [number, number][] = [[0, n - 1]]

  while (stack.length) {
    const [a, b] = stack.pop()!
    if (b - a < 2) continue
    const ax = pts[2 * a]
    const ay = pts[2 * a + 1]
    const bx = pts[2 * b]
    const by = pts[2 * b + 1]
    const dx = bx - ax
    const dy = by - ay
    const len2 = dx * dx + dy * dy
    let far = -1
    let worst = tol

    for (let i = a + 1; i < b; i++) {
      const px = pts[2 * i]
      const py = pts[2 * i + 1]
      // Distance from the point to the segment a→b, degenerate segment included.
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
      const qx = ax + t * dx
      const qy = ay + t * dy
      const d = Math.hypot(px - qx, py - qy)
      if (d > worst) {
        worst = d
        far = i
      }
    }
    if (far > 0) {
      keep[far] = 1
      stack.push([a, far], [far, b])
    }
  }

  const out: number[] = []
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1])
  }
  return out
}

/**
 * A smooth SVG path through the points, scaled into the ink layer's viewBox.
 *
 * Catmull-Rom through every point, converted to cubic Béziers — it passes
 * through the samples rather than near them, so a deliberate hook or arrowhead
 * survives instead of being averaged away.
 */
export function inkPath(pts: number[], sx: number, sy: number): string {
  const n = pts.length / 2
  if (n === 0) return ''
  const at = (i: number) => {
    const k = Math.max(0, Math.min(n - 1, i))
    return [pts[2 * k] * sx, pts[2 * k + 1] * sy] as const
  }
  const [x0, y0] = at(0)
  // A tap is a dot: give it a hair of length so round caps render it.
  if (n === 1) return `M ${x0} ${y0} l 0.01 0`

  let d = `M ${x0} ${y0}`
  for (let i = 0; i < n - 1; i++) {
    const [pax, pay] = at(i - 1)
    const [bx, by] = at(i)
    const [cx, cy] = at(i + 1)
    const [dx, dy] = at(i + 2)
    d += ` C ${bx + (cx - pax) / 6} ${by + (cy - pay) / 6} ${cx - (dx - bx) / 6} ${cy - (dy - by) / 6} ${cx} ${cy}`
  }
  return d
}

/** Is (x, y) within `r` of any of these strokes? Used by the eraser. */
export function nearStroke(strokes: number[][], x: number, y: number, r: number): boolean {
  const r2 = r * r
  for (const s of strokes) {
    for (let i = 0; i + 1 < s.length; i += 2) {
      const dx = s[i] - x
      const dy = s[i + 1] - y
      if (dx * dx + dy * dy <= r2) return true
      // Also test the segment, so a fast stroke with sparse points still erases.
      if (i + 3 < s.length) {
        const ax = s[i]
        const ay = s[i + 1]
        const bx = s[i + 2]
        const by = s[i + 3]
        const vx = bx - ax
        const vy = by - ay
        const len2 = vx * vx + vy * vy
        if (len2 > 0) {
          const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / len2))
          const qx = x - (ax + t * vx)
          const qy = y - (ay + t * vy)
          if (qx * qx + qy * qy <= r2) return true
        }
      }
    }
  }
  return false
}

/** The box a set of strokes occupies, for anchoring popovers and recall crops. */
export function strokeBounds(strokes: number[][]): Rect | null {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const s of strokes) {
    for (let i = 0; i + 1 < s.length; i += 2) {
      x0 = Math.min(x0, s[i])
      x1 = Math.max(x1, s[i])
      y0 = Math.min(y0, s[i + 1])
      y1 = Math.max(y1, s[i + 1])
    }
  }
  if (!isFinite(x0)) return null
  return { x: x0, y: y0, w: Math.max(x1 - x0, 0.004), h: Math.max(y1 - y0, 0.004) }
}

/** Every mark has *somewhere* on the page it belongs to — rects for text and
 *  regions, the ink bounds for freehand. One accessor keeps every caller
 *  (popover anchor, recall crop, jump target, sort order) from re-deriving it. */
export function markBox(m: { rects: Rect[]; strokes: number[][] }): Rect {
  if (m.rects && m.rects.length) {
    const x0 = Math.min(...m.rects.map((r) => r.x))
    const y0 = Math.min(...m.rects.map((r) => r.y))
    const x1 = Math.max(...m.rects.map((r) => r.x + r.w))
    const y1 = Math.max(...m.rects.map((r) => r.y + r.h))
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }
  return strokeBounds(m.strokes ?? []) ?? { x: 0, y: 0, w: 1, h: 0.02 }
}
