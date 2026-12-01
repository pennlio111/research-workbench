import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import { forceSimulation, forceX, forceY, type Simulation, type SimulationNodeDatum } from 'd3-force'
import GraphCanvas, { type GraphHandle } from '../GraphCanvas'
import { hullPath } from '../hull'
import { bow, CELL_H, CELL_W, QUESTION_W, type Box, type Fork, type Layout, type Region } from './layout'

export interface MapNode {
  id: string
  /** The whole name, for those who cannot see the map. */
  title: string
  /** What to write under it, fullest first; the first that fits is written. */
  text: string[][]
  /** The last line of any of those is said more quietly than the rest. */
  quiet?: boolean
  r: number
  hue: string
  /** How solid the mark is: 0 a ring, 1 filled. */
  fill: number
  ring?: boolean
  star?: boolean
  /** Where the reading of it stands, shown as a small badge beside the star.
   *  Left out for a paper not yet decided on: its hollow mark already says so. */
  reading?: 'to_read' | 'reading' | 'paused' | 'read'
  /** Who is written first where there is not room for everyone. */
  weight: number
}

export interface MapLine {
  id: string
  from: string
  to: string
  look: 'dots' | 'arrow' | 'dashes'
  hue: string
  label: string
  weight: number
}

export interface MapGroup extends Region {
  name: string
  sub: string
  hue: string
  /** Its place on the route. */
  step?: number
}

export interface MapHandle {
  goTo: (id: string) => void
  goToGroup: (id: number) => void
  goToBox: (b: Box) => void
  fit: () => void
}

interface Dot extends SimulationNodeDatum { id: string; x: number; y: number }

const seen = () =>
  document.visibilityState === 'visible' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches

const CHAR = 5.9
const NAME_CHAR = 8.6

/** Words over as many lines as fit, the last cut. */
function wrap(text: string, px: number, most: number): string[] {
  const room = Math.max(10, Math.floor(px / CHAR))
  const out: string[] = []
  let cur = ''
  const words = text.split(' ')
  for (const [i, w] of words.entries()) {
    if (cur && `${cur} ${w}`.length > room) {
      out.push(cur)
      cur = w
      if (out.length === most) {
        out[most - 1] = `${out[most - 1].slice(0, room - 1).trimEnd()}…`
        return out
      }
    } else cur = cur ? `${cur} ${w}` : w
    if (i === words.length - 1) out.push(cur)
  }
  return out
}

/** A region's name in the room its region has: two lines, then it is cut. */
function fitName(name: string, px: number): string[] {
  const most = Math.max(11, Math.floor(px / NAME_CHAR))
  if (name.length <= most) return [name]
  const words = name.split(' ')
  let first = words.shift() ?? ''
  while (words.length && `${first} ${words[0]}`.length <= most) first += ` ${words.shift()}`
  const rest = words.join(' ')
  return [first, ...(rest ? [rest.length > most ? `${rest.slice(0, most - 1).trimEnd()}…` : rest] : [])]
}
/** Where a region's name sits in its rectangle. */
const HEAD_AT = 50

/**
 * Marks, the regions they belong to, and what each line between two of them
 * stands for.
 *
 * Everything written is a constant size on screen: zooming spreads the map out
 * rather than magnifying it, and what does not fit is left out, least useful
 * first. Pointing at a mark lights what it is tied to and writes what each of
 * its lines is. A mark can be dragged; its neighbours lean after it and it stays
 * where it was put until it is put back.
 */
const BubbleMap = forwardRef<MapHandle, {
  nodes: MapNode[]
  groups: MapGroup[]
  lines: MapLine[]
  layout: Layout
  matches?: Set<string> | null
  /** Marks to ring: what to look at first. */
  spot?: Set<string>
  focus: string | null
  /** The regions being asked about; null — all of them alike. */
  on: Set<number> | null
  line?: string | null
  inSet?: string[]
  onFocus: (id: string | null, add: boolean) => void
  onGroup: (id: number) => void
  onLine?: (id: string | null) => void
  hoverLine?: string | null
  onHoverLine?: (id: string | null) => void
  /** The way through the regions, in order, and what is said on each leg. */
  route?: { ids: number[]; at: number; says: string[] } | null
  /** Questions, and the regions each forks to. */
  forks?: (Fork & { question: string; shared: string; hue: string })[]
  legend?: ReactNode
  fitKey: string
  exportName: string
}>(function BubbleMap(p, ref) {
  const { nodes, groups, lines, layout, focus, on } = p
  const matches = p.matches ?? null
  const groupOf = useMemo(() => new Map(groups.flatMap((g) => g.members.map((m) => [m, g.id] as [string, number]))), [groups])
  const canvas = useRef<GraphHandle>(null)
  const [zoom, setZoom] = useState(1)
  const [hover, setHover] = useState<string | null>(null)
  const [, redraw] = useState(0)
  const [moved, setMoved] = useState<Map<string, [number, number]>>(new Map())

  // ---- motion: every paper is on a spring to the place the layout gave it --

  const dots = useRef(new Map<string, Dot>())
  const sim = useRef<Simulation<Dot, undefined> | null>(null)
  const home = useRef(new Map<string, [number, number]>())
  const lean = useRef<{ id: string; dx: number; dy: number } | null>(null)

  const near = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const l of lines) {
      if (!m.has(l.from)) m.set(l.from, new Set())
      if (!m.has(l.to)) m.set(l.to, new Set())
      m.get(l.from)!.add(l.to)
      m.get(l.to)!.add(l.from)
    }
    return m
  }, [lines])
  const nearRef = useRef(near)
  nearRef.current = near

  const target = useCallback((id: string): [number, number] => {
    const h = home.current.get(id) ?? [0, 0]
    const l = lean.current
    if (!l || l.id === id || !nearRef.current.get(l.id)?.has(id)) return h
    return [h[0] + l.dx * 0.28, h[1] + l.dy * 0.28]
  }, [])

  // Moved papers go back to their places when the map itself changes.
  useEffect(() => setMoved(new Map()), [layout])

  useEffect(() => {
    home.current = new Map(nodes.map((n) => [n.id, moved.get(n.id) ?? layout.at.get(n.id) ?? [0, 0]]))
    const was = dots.current
    dots.current = new Map(nodes.map((n) => {
      const h = home.current.get(n.id)!
      const d = was.get(n.id)
      return [n.id, d ?? { id: n.id, x: h[0], y: h[1] }]
    }))
    if (!seen() || was.size === 0) {
      for (const d of dots.current.values()) [d.x, d.y] = home.current.get(d.id)!
      redraw((v) => v + 1)
    }
    const s = forceSimulation<Dot>([...dots.current.values()])
      .force('x', forceX<Dot>((d) => target(d.id)[0]).strength(0.22))
      .force('y', forceY<Dot>((d) => target(d.id)[1]).strength(0.22))
      .velocityDecay(0.5)
      .alphaDecay(0.03)
      .on('tick', () => redraw((v) => v + 1))
    sim.current = s
    return () => {
      s.stop()
    }
  }, [nodes, layout, moved, target])

  const pos = (id: string): [number, number] => {
    const d = dots.current.get(id)
    return d ? [d.x, d.y] : layout.at.get(id) ?? [0, 0]
  }

  const dragged = useRef(false)
  const startDrag = (id: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const k = canvas.current?.viewport().k ?? 1
    const sx = e.clientX
    const sy = e.clientY
    const d = dots.current.get(id)
    if (!d) return
    const [ox, oy] = [d.x, d.y]
    dragged.current = false
    const s = sim.current
    const aim = () => {
      s?.force('x', forceX<Dot>((x) => target(x.id)[0]).strength(0.22))
      s?.force('y', forceY<Dot>((x) => target(x.id)[1]).strength(0.22))
    }
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / k
      const dy = (ev.clientY - sy) / k
      if (!dragged.current && Math.hypot(dx * k, dy * k) < 4) return
      dragged.current = true
      d.fx = ox + dx
      d.fy = oy + dy
      d.x = ox + dx
      d.y = oy + dy
      lean.current = { id, dx, dy }
      aim()
      s?.alphaTarget(0.4).restart()
      redraw((v) => v + 1)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      lean.current = null
      d.fx = null
      d.fy = null
      s?.alphaTarget(0)
      if (dragged.current) setMoved((m) => new Map(m).set(id, [d.x, d.y]))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  useImperativeHandle(ref, () => ({
    goTo: (id) => {
      const h = home.current.get(id)
      if (h) canvas.current?.centerOn(h[0], h[1], Math.max(canvas.current.viewport().k, 0.9), true)
    },
    goToBox: (b) => {
      const el = document.querySelector('.graph-wrap')
      const k = el ? Math.min(1, el.clientWidth / (b.w + 80), el.clientHeight / (b.h + 80)) : 0.8
      canvas.current?.centerOn(b.x + b.w / 2, b.y + b.h / 2, k, true)
    },
    fit: () => canvas.current?.fit(),
    goToGroup: (id) => {
      const b = layout.boxes.get(id)
      if (b) canvas.current?.centerOn(b.x + b.w / 2, b.y + b.h / 2, Math.max(0.8, canvas.current.viewport().k), true)
    },
  }))

  // ---- what is lit -------------------------------------------------------

  const asked = hover ?? focus
  const shown = p.hoverLine ?? p.line ?? null
  const lit = useMemo(() => {
    const l = lines.find((x) => x.id === shown)
    if (l) return new Set([l.from, l.to])
    if (asked) return new Set([asked, ...(near.get(asked) ?? [])])
    if (matches) return matches
    if (on) return new Set(nodes.filter((n) => on.has(groupOf.get(n.id) ?? -1)).map((n) => n.id))
    return null
  }, [asked, shown, near, matches, on, nodes, groupOf, lines])

  const litLine = (l: MapLine) => {
    if (shown) return l.id === shown
    if (asked) return l.from === asked || l.to === asked
    if (!lit) return true
    return lit.has(l.from) && lit.has(l.to)
  }

  // ---- what there is room to write ----------------------------------------

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const titles = useMemo(() => {
    const taken: { x0: number; y0: number; x1: number; y1: number }[] = []
    const free = (b: (typeof taken)[number]) => !taken.some((t) => b.x0 < t.x1 && b.x1 > t.x0 && b.y0 < t.y1 && b.y1 > t.y0)
    // Region names and the marks themselves are always drawn, so their room goes first.
    for (const g of groups) {
      const b = layout.boxes.get(g.id)
      if (!b) continue
      const name = fitName(g.name, (b.w + 30) * zoom - 40)
      const w = (Math.max(...name.map((l) => l.length)) + 3) * NAME_CHAR
      const y = (b.y + HEAD_AT) * zoom
      taken.push({ x0: (b.x + b.w / 2) * zoom - w / 2, y0: y - 16 - name.length * 18, x1: (b.x + b.w / 2) * zoom + w / 2, y1: y + 4 })
    }
    const marks = nodes.map((n) => {
      const at = moved.get(n.id) ?? layout.at.get(n.id) ?? [0, 0]
      return { id: n.id, x0: at[0] * zoom - n.r, y0: at[1] * zoom - n.r, x1: at[0] * zoom + n.r, y1: at[1] * zoom + n.r }
    })
    const want = (n: MapNode) =>
      (n.id === focus || n.id === hover ? 1000 : 0) + (matches?.has(n.id) ? 500 : 0) + (lit?.has(n.id) ? 300 : 0)
      + (p.spot?.has(n.id) ? 100 : 0) + n.weight
    const out = new Map<string, string[]>()
    for (const n of [...nodes].sort((a, b) => want(b) - want(a) || a.title.localeCompare(b.title))) {
      const at = moved.get(n.id) ?? layout.at.get(n.id)
      if (!at) continue
      const y = at[1] * zoom + n.r + 5
      for (const text of n.text) {
        const w = Math.max(...text.map((t) => t.length)) * CHAR
        const box = { x0: at[0] * zoom - w / 2 - 2, y0: y, x1: at[0] * zoom + w / 2 + 2, y1: y + text.length * 14 + 1 }
        const onMark = marks.some((m) => m.id !== n.id && box.x0 < m.x1 && box.x1 > m.x0 && box.y0 < m.y1 && box.y1 > m.y0)
        if ((!free(box) || onMark) && want(n) < 1000) continue
        taken.push(box)
        out.set(n.id, text)
        break
      }
    }
    return { out, taken: [...taken, ...marks] }
  }, [nodes, groups, layout, zoom, focus, hover, matches, lit, moved, p.spot])

  const drawn = lines.map((l) => {
    const a = byId.get(l.from)
    const b = byId.get(l.to)
    return a && b ? { l, ...bow(pos(l.from), pos(l.to), l.id, a.r + 3, b.r + (l.look === 'arrow' ? 4 : 3)) } : null
  }).filter((x): x is NonNullable<typeof x> => !!x)

  /* The concept on a line, where there is room for it. The lines being asked
     about are always written; of the rest, the strongest first. */
  const written = (() => {
    const taken = [...titles.taken]
    const out: { l: MapLine; x: number; y: number; w: number; text: string }[] = []
    const pull = (l: MapLine) => (litLine(l) && (asked || shown) ? 10 : 0) + (l.look === 'arrow' ? 0.4 : 0) + l.weight
    for (const { l, mid } of [...drawn].sort((x, y) => pull(y.l) - pull(x.l))) {
      if (!l.label || !litLine(l)) continue
      // Unasked, only what is said inside a region: across them it is a tangle.
      if (!asked && !shown && (zoom < 0.5 || (!p.forks && groupOf.get(l.from) !== groupOf.get(l.to) && zoom < 1.1))) continue
      const text = l.label.length > 30 ? `${l.label.slice(0, 29).trimEnd()}…` : l.label
      const w = text.length * 5.7 + 12
      const box = { x0: mid[0] * zoom - w / 2, y0: mid[1] * zoom - 9, x1: mid[0] * zoom + w / 2, y1: mid[1] * zoom + 9 }
      const clash = taken.some((t) => box.x0 < t.x1 && box.x1 > t.x0 && box.y0 < t.y1 && box.y1 > t.y0)
      if (clash && !(litLine(l) && (shown || focus === l.from || focus === l.to || hover))) continue
      taken.push(box)
      out.push({ l, x: mid[0], y: mid[1], w, text })
    }
    return out
  })()

  const hulls = groups.map((g) => {
    const pts = g.members.flatMap((id) => {
      const [x, y] = pos(id)
      return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([i, j]) =>
        [x + i * (CELL_W / 2 - 14), y + (j < 0 ? -26 : CELL_H / 2 + 8)] as [number, number])
    })
    const top = Math.min(...pts.map((q) => q[1]))
    const mid = (Math.min(...pts.map((q) => q[0])) + Math.max(...pts.map((q) => q[0]))) / 2
    const name = fitName(g.name, ((layout.boxes.get(g.id)?.w ?? 200) + 30) * zoom - 40)
    const px = ((layout.boxes.get(g.id)?.w ?? 200) + 10) * zoom
    return { g, d: hullPath(pts, 22), x: mid, y: top - 30, name, sub: wrap(g.sub, px, p.forks ? (zoom > 0.55 ? 2 : 1) : 1) }
  })
  // Names are a constant size on screen, so zoomed far out they can run into
  // each other: the larger region keeps its name, the smaller waits for room.
  const named = (() => {
    const taken: { x0: number; y0: number; x1: number; y1: number }[] = []
    const out = new Set<number>()
    for (const h of [...hulls].sort((a, b) => Number(on?.has(b.g.id)) - Number(on?.has(a.g.id))
      || b.g.members.length - a.g.members.length)) {
      const w = (Math.max(...h.name.map((l) => l.length), ...h.sub.map((l) => l.length * 0.7)) + 2) * NAME_CHAR
      const box = { x0: h.x * zoom - w / 2, y0: h.y * zoom - 18 - (h.name.length + h.sub.length) * 17, x1: h.x * zoom + w / 2, y1: h.y * zoom + 4 }
      if (taken.some((t) => box.x0 < t.x1 && box.x1 > t.x0 && box.y0 < t.y1 && box.y1 > t.y0) && !on?.has(h.g.id)) continue
      taken.push(box)
      out.add(h.g.id)
    }
    return out
  })()
  const dim = !!on && !asked && !shown
  const off = (id: number) => dim && !on!.has(id)
  const lead = (id: number) => !!on?.has(id)

  // ---- the way through ----------------------------------------------------

  const legs = (p.route?.ids ?? []).slice(0, -1).flatMap((id, i) => {
    const a = layout.boxes.get(id)
    const b = layout.boxes.get(p.route!.ids[i + 1])
    if (!a || !b) return []
    const mid = (q: typeof a) => [q.x + q.w / 2, q.y + q.h / 2]
    const [ax, ay] = mid(a)
    const [bx, by] = mid(b)
    const level = Math.abs(by - ay) < Math.max(a.h, b.h) / 2
    const s = level ? [bx > ax ? a.x + a.w - 14 : a.x + 14, (ay + by) / 2] : [ax + (bx - ax) * 0.3, a.y + a.h - 8]
    const e = level ? [bx > ax ? b.x + 14 : b.x + b.w - 14, (ay + by) / 2] : [bx - (bx - ax) * 0.3, b.y + 8]
    return [{
      i, x: (s[0] + e[0]) / 2, y: (s[1] + e[1]) / 2, say: p.route!.says[i + 1] ?? '',
      d: level ? `M${s[0]},${s[1]} L${e[0]},${e[1]}` : `M${s[0]},${s[1]} C${s[0]},${(s[1] + e[1]) / 2} ${e[0]},${(s[1] + e[1]) / 2} ${e[0]},${e[1]}`,
    }]
  })

  return (
    <>
      <GraphCanvas
        ref={canvas}
        width={layout.width}
        height={layout.height}
        padding={36}
        minZoom={0.15}
        maxZoom={2.6}
        fitKey={p.fitKey}
        exportName={p.exportName}
        onZoom={setZoom}
        onBackgroundClick={() => {
          p.onFocus(null, false)
          p.onLine?.(null)
        }}
        legend={p.legend}
      >
        <defs>
          <marker id="pm-way" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="13" markerHeight="13" orient="auto"
            markerUnits="userSpaceOnUse">
            <path d="M 0 0.8 L 7.4 4 L 0 7.2 z" fill="var(--paper-faint)" />
          </marker>
          {/* In stroke widths, not map units: the line keeps its width on
              screen at any zoom, and so does the head that ends it. */}
          <marker id="pm-arrow" viewBox="0 0 8 8" refX="7.4" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto"
            markerUnits="strokeWidth">
            <path d="M 0 0.8 L 7.4 4 L 0 7.2 z" fill="var(--accent)" />
          </marker>
        </defs>

        <g className="pm-hulls">
          {hulls.map(({ g, d }) => (
            <path key={g.id} d={d} fill={g.hue} stroke={g.hue} strokeWidth={1.4 / zoom}
              fillOpacity={off(g.id) ? 0.03 : lead(g.id) ? 0.14 : 0.09} strokeOpacity={off(g.id) ? 0.15 : lead(g.id) ? 0.8 : 0.4}
              onClick={() => p.onGroup(g.id)} />
          ))}
        </g>

        {p.forks && (
          <g className="pm-forks">
            {p.forks.map((f) => {
              const far = dim && !f.to.some((id) => on!.has(id))
              const q = wrap(f.question, QUESTION_W * zoom * 0.92, zoom > 0.5 ? 4 : 3)
              const s = zoom > 0.5 ? wrap(f.shared, QUESTION_W * zoom, 2) : []
              const y0 = f.y - ((q.length - 1) * 18) / (2 * zoom)
              return (
                <g key={f.key} opacity={far ? 0.2 : 1}>
                  {f.to.map((id) => {
                    const b = layout.boxes.get(id)
                    if (!b) return null
                    const ex = b.x + 24
                    const ey = b.y + b.h / 2 + 24
                    return <path key={id} d={`M${f.x + f.w},${f.y} C${f.x + f.w + 60},${f.y} ${ex - 60},${ey} ${ex},${ey}`}
                      strokeWidth={3 / zoom} stroke={groups.find((g) => g.id === id)?.hue} />
                  })}
                  {f.to.slice(1).map((id) => {
                    const b = layout.boxes.get(id)
                    return b && (
                      <g key={`vs${id}`} transform={`translate(${b.x + 4},${b.y - 10}) scale(${1 / zoom})`}>
                        <circle r={10} className="pm-versus" /><text className="pm-versus-t" textAnchor="middle" y={4}>vs</text>
                      </g>
                    )
                  })}
                  <g transform={`translate(${f.x + f.w - 8},${y0}) scale(${1 / zoom})`}>
                    {q.map((l, i) => <text key={i} className="pm-question" textAnchor="end" y={i * 18}>{l}</text>)}
                    {s.map((l, i) => <text key={`s${i}`} className="pm-count" textAnchor="end" y={q.length * 18 + 4 + i * 14}>{l}</text>)}
                  </g>
                </g>
              )
            })}
          </g>
        )}

        {legs.length > 0 && (
          <g className="pm-route" pointerEvents="none">
            {legs.map((leg) => (
              <path key={leg.i} d={leg.d} strokeWidth={(leg.i === (p.route?.at ?? -1) - 1 ? 4 : 2.6) / zoom}
                opacity={dim && leg.i !== (p.route?.at ?? -1) - 1 && leg.i !== p.route?.at ? 0.2 : 0.75} markerEnd="url(#pm-way)" />
            ))}
          </g>
        )}

        <g>
          {drawn.map(({ l, d }) => {
            const on = litLine(l)
            const strong = on && (!!asked || !!shown)
            const across = groupOf.get(l.from) !== groupOf.get(l.to)
            const w = (strong ? 2.4 : 1.2 + Math.min(1.4, l.weight * 4)) / zoom
            return (
              <g key={l.id}>
                <path d={d} fill="none" stroke={l.hue} strokeWidth={w} strokeLinecap="round" pointerEvents="none"
                  strokeDasharray={l.look === 'dots' ? `${0.1 / zoom} ${5.5 / zoom}` : `${7 / zoom} ${4.5 / zoom}`}
                  opacity={!on ? 0.05 : strong ? 1 : across ? 0.38 : 0.8}
                  markerEnd={l.look === 'arrow' ? 'url(#pm-arrow)' : undefined} />
                {/* The line the pointer can find: a dotted stroke is hittable only on its dots. */}
                <path d={d} fill="none" stroke="transparent" strokeWidth={12 / zoom} style={{ cursor: 'pointer' }}
                  onPointerEnter={() => p.onHoverLine?.(l.id)} onPointerLeave={() => p.onHoverLine?.(null)}
                  onClick={(e) => {
                    e.stopPropagation()
                    p.onLine?.(p.line === l.id ? null : l.id)
                  }} />
              </g>
            )
          })}
        </g>

        <g pointerEvents="none">
          {hulls.filter((h) => named.has(h.g.id)).map(({ g, x, y, name, sub }) => (
            <g key={g.id} transform={`translate(${x},${y}) scale(${1 / zoom})`} opacity={off(g.id) ? 0.3 : 1}>
              {g.step !== undefined && (
                <g transform={`translate(${-(name[0].length * NAME_CHAR) / 2 - 16},${-21 - (name.length - 1) * 18 - (sub.length - 1) * 14})`}>
                  <circle r={11} fill={lead(g.id) ? g.hue : 'var(--ink-950)'} stroke={g.hue} strokeWidth={1.6} />
                  <text className="pm-step" textAnchor="middle" y={4} fill={lead(g.id) ? 'var(--ink-950)' : g.hue}>{g.step}</text>
                </g>
              )}
              {name.map((l, i) => (
                <text key={i} className="theme-name" textAnchor="middle" y={-16 - (name.length - 1 - i) * 18 - (sub.length - 1) * 14} fill={g.hue}>{l}</text>
              ))}
              {sub.map((l, i) => (
                <text key={`s${i}`} className="pm-count" textAnchor="middle" y={-2 - (sub.length - 1 - i) * 14}>{l}</text>
              ))}
            </g>
          ))}
        </g>

        <g>
          {nodes.map((n) => {
            const [x, y] = pos(n.id)
            const r = n.r
            const c = n.hue
            const off = !!lit && !lit.has(n.id)
            const text = titles.out.get(n.id)
            return (
              <g key={n.id} className="pm-node" role="button" tabIndex={0} aria-label={n.title}
                transform={`translate(${x},${y}) scale(${1 / zoom})`} opacity={off ? 0.16 : 1}
                onPointerDown={startDrag(n.id)}
                onPointerEnter={() => setHover(n.id)}
                onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
                onFocus={(e) => e.currentTarget.matches(':focus-visible') && setHover(n.id)}
                onBlur={() => setHover((h) => (h === n.id ? null : h))}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  p.onFocus(focus === n.id ? null : n.id, false)
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  if (dragged.current) {
                    dragged.current = false
                    return
                  }
                  p.onFocus(focus === n.id ? null : n.id, e.metaKey || e.ctrlKey || e.shiftKey)
                }}>
                <circle r={r + 8} fill="transparent" />
                {n.ring && <circle r={r + 4.5} fill="none" stroke={c} strokeWidth={1} strokeDasharray="2 2.5" />}
                {p.spot?.has(n.id) && <circle r={r + 6} fill="none" stroke={c} strokeWidth={1.4} className="pm-spot" />}
                {(focus === n.id || matches?.has(n.id) || p.inSet?.includes(n.id)) && (
                  <circle r={r + 3} fill="none" strokeWidth={1.8}
                    stroke={focus === n.id ? 'var(--paper)' : matches?.has(n.id) ? 'var(--hl-yellow)' : 'var(--accent)'} />
                )}
                <circle r={r} fill="var(--ink-950)" />
                <circle r={r} fill={c} fillOpacity={0.2 + 0.8 * n.fill} stroke={c} strokeWidth={1.6} />
                {n.star && <text className="pm-star" textAnchor="middle" y={-r - 4}>★</text>}
                {n.reading && <ReadingBadge state={n.reading} r={r} />}
                {text?.map((t, i) => (
                  <text key={i} className={`map-node-label${n.quiet && i === text.length - 1 && i > 0 ? ' quiet' : ''}`} textAnchor="middle" y={r + 15 + i * 14}>{t}</text>
                ))}
              </g>
            )
          })}
        </g>

        <g pointerEvents="none">
          {legs.map((leg) => leg.say && (
            <g key={leg.i} className="pm-leg" transform={`translate(${leg.x},${leg.y}) scale(${1 / zoom})`}>
              <text textAnchor="middle" y={-7}>{leg.say}</text>
            </g>
          ))}
          {written.map(({ l, x, y, w, text }) => (
            <g key={l.id} className="pm-concept" transform={`translate(${x},${y}) scale(${1 / zoom})`}>
              <rect x={-w / 2} y={-9} width={w} height={18} rx={9} style={l.look === 'dots' ? undefined : { stroke: l.hue }} />
              <text textAnchor="middle" y={3.8}>{text}</text>
            </g>
          ))}
        </g>
      </GraphCanvas>
      {moved.size > 0 && (
        <button className="btn tiny pm-reset" onClick={() => setMoved(new Map())}>Put back {moved.size} moved</button>
      )}
    </>
  )
})

export default BubbleMap

const BADGE: Record<NonNullable<MapNode['reading']>, { hue: string; say: string }> = {
  to_read: { hue: 'var(--hl-cyan)', say: 'to read' },
  reading: { hue: 'var(--hl-yellow)', say: 'reading' },
  paused: { hue: 'var(--slate)', say: 'paused' },
  read: { hue: 'var(--ok)', say: 'read' },
}

/**
 * Where the reading stands, on the mark's shoulder opposite the star: a ring
 * for planned, half full for in hand, two bars for put down, a tick for done.
 * The same four the reading board has, so the map and the board agree.
 */
export function ReadingBadge({ state, r, x, y }: { state: NonNullable<MapNode['reading']>; r?: number; x?: number; y?: number }) {
  const { hue, say } = BADGE[state]
  const at = r === undefined ? { x: x ?? 0, y: y ?? 0 } : { x: r * 0.78 + 2.5, y: -r * 0.78 - 2.5 }
  const k = 4.6
  return (
    <g className="pm-badge" transform={`translate(${at.x} ${at.y})`}>
      <title>{say}</title>
      <circle r={k + 1.4} fill="var(--ink-950)" />
      <circle r={k} fill={state === 'read' ? hue : 'var(--ink-950)'} stroke={hue} strokeWidth={1.4} />
      {state === 'reading' && <path d={`M 0 ${-k} A ${k} ${k} 0 0 0 0 ${k} Z`} fill={hue} />}
      {state === 'paused' && <path d="M -1.5 -2.2 V 2.2 M 1.5 -2.2 V 2.2" stroke={hue} strokeWidth={1.4} strokeLinecap="round" />}
      {state === 'read' && <path d="M -2.2 0.2 L -0.6 1.8 L 2.3 -1.6" fill="none" stroke="var(--ink-950)" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />}
    </g>
  )
}
