/**
 * A soft region around a set of points.
 *
 * The proximity map needs each theme to read as a place rather than as a
 * colour repeated across scattered dots — you should be able to see the shape
 * of a group before you can read a single title. That is a convex hull, padded
 * outwards so it clears the marks, and rounded so it looks like a region on a
 * map instead of a polygon in a geometry lesson.
 */

type Pt = [number, number]

/** Andrew's monotone chain. Returns the hull counter-clockwise. */
function convexHull(pts: Pt[]): Pt[] {
  if (pts.length < 3) return pts
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o: Pt, a: Pt, b: Pt) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

  const half = (src: Pt[]): Pt[] => {
    const out: Pt[] = []
    for (const q of src) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop()
      out.push(q)
    }
    out.pop()
    return out
  }
  return [...half(p), ...half([...p].reverse())]
}

/** Push each hull vertex away from the centroid so the region clears its marks. */
function inflate(hull: Pt[], pad: number): Pt[] {
  const cx = hull.reduce((s, p) => s + p[0], 0) / hull.length
  const cy = hull.reduce((s, p) => s + p[1], 0) / hull.length
  return hull.map(([x, y]) => {
    const dx = x - cx
    const dy = y - cy
    const d = Math.hypot(dx, dy) || 1
    return [x + (dx / d) * pad, y + (dy / d) * pad] as Pt
  })
}

/** Closed Catmull-Rom through the vertices, emitted as cubic beziers. */
function smoothClosed(pts: Pt[]): string {
  const n = pts.length
  if (n < 3) return ''
  const at = (i: number) => pts[((i % n) + n) % n]
  let d = `M${at(0)[0].toFixed(1)},${at(0)[1].toFixed(1)}`
  for (let i = 0; i < n; i++) {
    const p0 = at(i - 1)
    const p1 = at(i)
    const p2 = at(i + 1)
    const p3 = at(i + 2)
    const c1: Pt = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2: Pt = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    d += `C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`
  }
  return `${d}Z`
}

/**
 * The path for a theme's region. A group of one or two papers has no hull, so
 * it gets a capsule around the points instead — the alternative is a theme
 * that silently has no region, which reads as a bug.
 */
export function hullPath(pts: Pt[], pad = 60): string {
  if (pts.length === 0) return ''
  if (pts.length <= 2) {
    const xs = pts.map((p) => p[0])
    const ys = pts.map((p) => p[1])
    const x0 = Math.min(...xs) - pad
    const y0 = Math.min(...ys) - pad
    const w = Math.max(...xs) - Math.min(...xs) + pad * 2
    const h = Math.max(...ys) - Math.min(...ys) + pad * 2
    const r = Math.min(w, h) / 2
    return `M${x0 + r},${y0}h${w - 2 * r}a${r},${r} 0 0 1 ${r},${r}v${h - 2 * r}a${r},${r} 0 0 1 ${-r},${r}h${2 * r - w}a${r},${r} 0 0 1 ${-r},${-r}v${2 * r - h}a${r},${r} 0 0 1 ${r},${-r}z`
  }
  const hull = convexHull(pts)
  // Three collinear points collapse the hull; fall back to the capsule.
  if (hull.length < 3) return hullPath(pts.slice(0, 2), pad)
  return smoothClosed(inflate(hull, pad))
}
