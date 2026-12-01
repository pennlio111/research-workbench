import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Segmented } from '../components/controls'
import GraphCanvas, { type GraphHandle } from '../components/GraphCanvas'
import { callName, lineOf, TIE_HUE, type Line } from '../components/papers/model'
import PaperInspector from '../components/PaperInspector'
import { Empty, Spinner, clusterHue } from '../components/ui'
import { useDrillId, useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import type { MapGhost, PaperMap, PaperMapNode, PaperMapWay, Predecessor } from '../types'

/**
 * The papers as lines of work that grow over time.
 *
 * The proximity map says what sits near what, and says it well, but it has no
 * direction: a 2023 paper and the 2026 paper that took it further sit side by
 * side, and which came first — which is the whole story of a field — is not on
 * the page. Here time runs left to right, each group the proximity map finds
 * is a lane, and inside a lane every paper hangs off the earlier one it grew
 * from. A lane therefore reads as a small tree: where the line of work started,
 * where it branched, and which branch is still being pushed.
 *
 * "Grew from" is the strongest earlier tie a paper has: a model's reading that
 * it develops the other one, else a citation that extends it, else — inside
 * its own lane only — the earlier paper it is nearest to. The first two are
 * claims and are drawn solid; the last is only proximity and is drawn faint,
 * so the map never presents a guess as a lineage.
 */

const CARD_W = 178
const CARD_H = 42
const ROW_H = 56
const LANE_PAD = 18
const LANE_GAP = 14
const GUTTER = 190
/** Horizontal room for a month, and the bounds on any one step of the axis. */
const PX_PER_YEAR = 12 * 20
const MIN_STEP = 0
const MAX_STEP = 200
/** A gap longer than this is folded: two decades of nothing are not drawn. */
const FOLD_YEARS = 1.5
const FOLD_W = 70

/** `sparked`: named by the AI parse as a predecessor (services/predecessors.py). */
type Kind = 'sparked' | 'develops' | 'cites' | 'near'

interface Parent {
  id: string
  kind: Kind
  /** The map line it came from, for a tie read off the map. */
  line?: Line
  /** The predecessor record, for one the parse named. */
  pred?: Predecessor
}

interface Card {
  n: PaperMapNode
  when: number
  lane: number
  row: number
  x: number
  y: number
  parent: Parent | null
}

interface Lane {
  id: number
  name: string
  about: string
  hue: string
  y: number
  h: number
  members: string[]
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const whenOf = (n: PaperMapNode) => n.when ?? (n.year ? n.year + 0.5 : null)
const isGhost = (id: string) => id.startsWith('ghost:')

/** A predecessor not on the map, as a node the layout can place. */
const ghostNode = (g: MapGhost): PaperMapNode => ({
  id: g.id, title: g.title, author_line: '', year: g.year, when: g.when, venue: '', status: 'ghost',
  rating: 0, starred: false, has_pdf: false, analyzed: false, key_advance: '', problem: '', concepts: [],
  theme: -1, degree: 0, bridge: false, reaches: [], x: 0, y: 0,
})
const dateLabel = (w: number, exact: boolean) => {
  const y = Math.floor(w)
  return exact ? `${MONTHS[Math.min(11, Math.floor((w - y) * 12))]} ${y}` : String(y)
}

const READING_HUE: Record<string, string> = {
  read: 'var(--ok)',
  reading: 'var(--hl-yellow)',
  paused: 'var(--slate)',
  to_read: 'var(--hl-cyan)',
  unread: 'var(--ink-500)',
}

/** Time to x, with long empty stretches folded down to a fixed width. */
function timeScale(whens: number[]) {
  const pts = [...new Set(whens)].sort((a, b) => a - b)
  const xs: number[] = []
  const folds: { x: number; from: number; to: number }[] = []
  pts.forEach((w, i) => {
    if (i === 0) return void xs.push(0)
    const gap = w - pts[i - 1]
    if (gap > FOLD_YEARS) {
      folds.push({ x: xs[i - 1] + CARD_W + FOLD_W / 2, from: pts[i - 1], to: w })
      xs.push(xs[i - 1] + CARD_W + FOLD_W)
    } else xs.push(xs[i - 1] + Math.max(MIN_STEP, Math.min(MAX_STEP, gap * PX_PER_YEAR)))
  })
  const at = (w: number) => {
    const i = pts.indexOf(w)
    if (i >= 0) return xs[i]
    // Between two known points, in proportion; only asked for unfolded gaps.
    const j = pts.findIndex((p) => p > w)
    if (j <= 0) return j === 0 ? xs[0] : xs[xs.length - 1]
    const t = (w - pts[j - 1]) / (pts[j] - pts[j - 1])
    return xs[j - 1] + t * (xs[j] - xs[j - 1])
  }
  // A tick at every new year the papers reach, where that year is drawn.
  const ticks: { x: number; label: string }[] = []
  for (let i = 0; i < pts.length; i++) {
    const y0 = Math.floor(pts[i])
    if (i === 0) ticks.push({ x: xs[0], label: String(y0) })
    else {
      const prev = pts[i - 1]
      const folded = pts[i] - prev > FOLD_YEARS
      for (let y = Math.floor(prev) + 1; y <= y0; y++) {
        if (folded) {
          if (y === y0) ticks.push({ x: xs[i], label: String(y) })
        } else ticks.push({ x: at(y), label: String(y) })
      }
    }
  }
  return { at, folds, ticks, width: (xs[xs.length - 1] ?? 0) + CARD_W, exact: pts.some((p) => Math.abs((p % 1) - 0.5) > 0.01) }
}

export default function Evolution({ modeSwitch }: { modeSwitch?: ReactNode }) {
  const { projectId, projects } = useStore()
  const navigate = useNavigate()
  const [scope, setScope] = useState<'project' | 'all'>('project')
  const [way, setWay] = useUrlState<PaperMapWay>('by', 'topic')
  const [faint, setFaint] = useState(true)
  /** Ghosts: predecessors not on the map. Only shared ones by default. */
  const [ghostsShown, setGhostsShown] = useState<'shared' | 'all' | 'none'>('shared')
  const [data, setData] = useState<PaperMap | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [focus, setFocus] = useDrillId('paper')
  const [hover, setHover] = useState<string | null>(null)
  const graph = useRef<GraphHandle>(null)

  const project = projects.find((p) => p.id === projectId)
  const scopeId = scope === 'project' ? projectId : ''

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.paperMap({ project: scopeId, knn: 4 }))
      setError('')
    } catch (e) {
      setData(null)
      setError(e instanceof Error ? e.message : String(e))
    }
    setLoading(false)
  }, [scopeId])
  useEffect(() => {
    void load()
  }, [load])

  // ---- who grew from whom ----------------------------------------------------

  const groups = useMemo(() => data?.groupings[way]?.groups ?? [], [data, way])
  const ghosts = useMemo(() => (data?.ghosts ?? []).filter((g) => g.when !== null
    && (ghostsShown === 'all' || (ghostsShown === 'shared' && g.children.length >= 2))), [data, ghostsShown])
  const nodes = useMemo(() => [
    ...(data?.nodes ?? []).filter((n) => whenOf(n) !== null),
    ...ghosts.map(ghostNode),
  ], [data, ghosts])
  const undated = (data?.nodes ?? []).filter((n) => whenOf(n) === null).length
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const laneOf = useMemo(() => {
    const m = new Map<string, number>()
    for (const g of groups) for (const p of g.papers) if (!m.has(p)) m.set(p, g.id)
    // A ghost sits in the lane of the first paper that grew out of it.
    for (const g of ghosts) {
      const lane = g.children.map((c) => m.get(c)).find((x) => x !== undefined)
      if (lane !== undefined) m.set(g.id, lane)
    }
    return m
  }, [groups, ghosts])

  const parents = useMemo(() => {
    const lines = (data?.edges ?? []).map(lineOf)
    const best = new Map<string, { p: Parent; score: number }>()
    const offerPred = (child: string, other: string, pred: Predecessor, score: number) => {
      const c = byId.get(child)
      const o = byId.get(other)
      if (!c || !o || whenOf(o)! > whenOf(c)!) return
      const had = best.get(child)
      if (!had || score > had.score) best.set(child, { p: { id: other, kind: 'sparked', pred }, score })
    }
    const offer = (child: string, other: string, kind: Kind, line: Line, score: number) => {
      const c = byId.get(child)
      const o = byId.get(other)
      if (!c || !o) return
      const wc = whenOf(c)!
      const wo = whenOf(o)!
      // A parent comes first. The same month is allowed only where the tie
      // itself says which way it ran.
      if (wo > wc || (wo === wc && kind === 'near')) return
      if (kind === 'near' && laneOf.get(child) !== laneOf.get(other)) return
      const s = score + (laneOf.get(child) === laneOf.get(other) ? 0.2 : 0)
      const had = best.get(child)
      if (!had || s > had.score) best.set(child, { p: { id: other, kind, line }, score: s })
    }
    // What the paper itself names as its predecessors comes first: it is the
    // paper's own account of where it came from.
    for (const n of data?.nodes ?? []) {
      (n.sparked_by ?? []).forEach((r, i) => {
        const target = r.ghost || (r.paper_id && byId.has(r.paper_id) ? r.paper_id : '')
        if (!target || !byId.has(target)) return
        offerPred(n.id, target, r, 4 - i * 0.3)
      })
    }
    for (const l of lines) {
      if (l.kind === 'develops') {
        offer(l.to, l.from, l.read ? 'develops' : 'cites', l, (l.read ? 3 : 2) + l.e.score)
      } else {
        // Undirected: the later of the two may have grown from the earlier.
        offer(l.e.a, l.e.b, 'near', l, l.e.score)
        offer(l.e.b, l.e.a, 'near', l, l.e.score)
      }
    }
    return new Map([...best].map(([k, v]) => [k, v.p]))
  }, [data, byId, laneOf])

  /** Every predecessor tie the tree did not use, drawn faintly: a paper grows
   *  out of more than one, and a ghost two papers share is worth seeing. */
  const sparks = useMemo(() => {
    const out: { from: string; to: string; pred: Predecessor }[] = []
    for (const n of data?.nodes ?? []) {
      for (const r of n.sparked_by ?? []) {
        const target = r.ghost || r.paper_id
        if (target && byId.has(target) && parents.get(n.id)?.id !== target) out.push({ from: target, to: n.id, pred: r })
      }
    }
    return out
  }, [data, byId, parents])

  // ---- where everything goes -------------------------------------------------

  const layout = useMemo(() => {
    if (!nodes.length) return null
    const scale = timeScale(nodes.map((n) => whenOf(n)!))
    const laneIds = [...new Set(nodes.map((n) => laneOf.get(n.id) ?? -1))]
    const first = (id: number) => Math.min(...nodes.filter((n) => (laneOf.get(n.id) ?? -1) === id).map((n) => whenOf(n)!))
    // Lanes in the order their line of work began: the page reads top-down as
    // well as left to right.
    laneIds.sort((a, b) => first(a) - first(b) || a - b)

    const kids = new Map<string, string[]>()
    for (const n of nodes) {
      const p = parents.get(n.id)
      if (p && (p.kind !== 'near' || faint) && laneOf.get(p.id) === laneOf.get(n.id)) {
        if (!kids.has(p.id)) kids.set(p.id, [])
        kids.get(p.id)!.push(n.id)
      }
    }
    const t = (id: string) => whenOf(byId.get(id)!)!
    for (const v of kids.values()) v.sort((a, b) => t(a) - t(b))

    const cards = new Map<string, Card>()
    const lanes: Lane[] = []
    let y = 34
    for (const lid of laneIds) {
      const members = nodes.filter((n) => (laneOf.get(n.id) ?? -1) === lid)
      const inLane = new Set(members.map((n) => n.id))
      const hasParent = (id: string) => {
        const p = parents.get(id)
        return !!p && inLane.has(p.id) && (p.kind !== 'near' || faint)
      }
      const roots = members.filter((n) => !hasParent(n.id)).sort((a, b) => whenOf(a)! - whenOf(b)!)
      const rowEnd: number[] = []
      const rowOf = new Map<string, number>()
      // Depth first, so a branch stays on its parent's row or just under it.
      const put = (id: string, want: number) => {
        const x = scale.at(t(id))
        let r = want
        while ((rowEnd[r] ?? -Infinity) > x - 14) r++
        rowEnd[r] = x + CARD_W
        rowOf.set(id, r)
        for (const k of kids.get(id) ?? []) put(k, r)
      }
      for (const r of roots) put(r.id, 0)
      const rows = Math.max(1, rowEnd.length)
      const g = groups.find((x) => x.id === lid)
      const h = rows * ROW_H + LANE_PAD * 2 - (ROW_H - CARD_H)
      lanes.push({
        id: lid, name: g?.name ?? 'Not grouped', about: g?.about ?? '', hue: lid < 0 ? 'var(--ink-500)' : clusterHue(lid),
        y, h, members: members.map((n) => n.id),
      })
      for (const n of members) {
        const r = rowOf.get(n.id) ?? 0
        cards.set(n.id, {
          n, when: t(n.id), lane: lid, row: r, x: GUTTER + scale.at(t(n.id)), y: y + LANE_PAD + r * ROW_H,
          parent: parents.get(n.id) ?? null,
        })
      }
      y += h + LANE_GAP
    }
    return { cards, lanes, scale, width: GUTTER + scale.width + 40, height: y + 10 }
  }, [nodes, laneOf, parents, byId, groups, faint])

  // ---- what lights up ---------------------------------------------------------

  /** A paper's line: everything it grew from, and everything that grew from it. */
  const lit = useMemo(() => {
    const id = hover ?? focus
    if (!id || !layout) return null
    const on = new Set([id])
    for (let p = parents.get(id); p && !on.has(p.id); p = parents.get(p.id)) on.add(p.id)
    const down = [id]
    while (down.length) {
      const cur = down.pop()!
      for (const c of layout.cards.values()) {
        if (c.parent?.id === cur && !on.has(c.n.id)) {
          on.add(c.n.id)
          down.push(c.n.id)
        }
      }
    }
    return on
  }, [hover, focus, layout, parents])

  /** The focused paper's ancestry, oldest first, with what each step added. */
  const lineage = useMemo(() => {
    if (!focus || !byId.has(focus)) return []
    const chain: { n: PaperMapNode; via: Parent | null }[] = []
    const seen = new Set<string>()
    for (let id: string | undefined = focus; id && !seen.has(id); id = parents.get(id)?.id) {
      seen.add(id)
      const n = byId.get(id)
      if (!n) break
      chain.unshift({ n, via: parents.get(id) ?? null })
    }
    return chain
  }, [focus, byId, parents])

  const pick = (id: string | null) => {
    setFocus(id)
    if (id && layout) {
      const c = layout.cards.get(id)
      if (c) graph.current?.centerOn(c.x + CARD_W / 2, c.y + CARD_H / 2, undefined, true)
    }
  }

  const edgeLook = (k: Kind) =>
    k === 'sparked' ? { stroke: 'var(--hl-violet)', dash: undefined, w: 1.8 }
      : k === 'develops' ? { stroke: TIE_HUE.develops, dash: undefined, w: 1.8 }
      : k === 'cites' ? { stroke: 'var(--paper-faint)', dash: undefined, w: 1.3 }
        : { stroke: 'var(--ink-500)', dash: '2 4', w: 1.1 }

  return (
    <div className="view">
      <div className="toolbar">
        {modeSwitch}
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            { key: 'project', label: project?.name ?? 'project', title: project?.name, disabled: !projectId },
            { key: 'all', label: 'all papers' },
          ]} />
        <Segmented label="Lanes" value={way} onChange={setWay}
          options={[
            { key: 'topic', label: 'lanes by problem', title: 'One lane per problem formulation — each paper’s Problem part, with Motivation and Hypothesis as context' },
            { key: 'method', label: 'lanes by method', title: 'One lane per method — each paper’s Method part' },
          ]} />
        <label className="tiny dim" title="Inside a lane, hang a paper off the earlier one it is nearest to when nothing says it developed from anything">
          <input type="checkbox" checked={faint} onChange={(e) => setFaint(e.target.checked)} /> nearest-earlier links
        </label>
        <select className="select" value={ghostsShown} onChange={(e) => setGhostsShown(e.target.value as typeof ghostsShown)}
          aria-label="Papers not on the map" title="Predecessors these papers name that are not on the map, drawn in outline">
          <option value="shared">sparked-by papers not here: shared</option>
          <option value="all">sparked-by papers not here: all</option>
          <option value="none">sparked-by papers not here: hide</option>
        </select>
        <div className="topbar-spacer" />
        {data && data.reading.model === '' && scope === 'project' && (
          <span className="tiny faint">Read the map (proximity view) to name the lanes and the developed links</span>
        )}
        {focus && <button className="btn tiny" onClick={() => setFocus(null)}>Clear</button>}
      </div>

      <div className="split" style={{ gridTemplateColumns: focus ? 'minmax(0,1fr) 320px 384px' : 'minmax(0,1fr) 340px' }}>
        <div className="pane" style={{ overflow: 'hidden', position: 'relative' }}>
          {loading && !data ? (
            <div className="pad"><Spinner label="laying the papers out in time" /></div>
          ) : !layout ? (
            <Empty glyph="⟶" title="Nothing to lay out">{error || 'This scope has no dated papers yet.'}</Empty>
          ) : (
            <GraphCanvas
              ref={graph}
              width={layout.width}
              height={layout.height}
              padding={40}
              fitMode="contain"
              fitKey={`${scopeId}-${way}-${nodes.length}-${faint}`}
              exportName={`${scope === 'project' ? project?.key ?? 'project' : 'library'}-evolution`}
              onBackgroundClick={() => setFocus(null)}
              legend={
                <div className="map-legend">
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--hl-violet)" strokeWidth="2" /></svg>
                    sparked it (named by the paper’s AI parse)
                  </div>
                  <div className="legend-row">
                    <svg width="26" height="12" aria-hidden><rect x="2" y="1" width="22" height="10" rx="3" fill="none" stroke="var(--paper-faint)" strokeDasharray="3 2" /></svg>
                    a paper they grew out of, not on this map
                  </div>
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke={TIE_HUE.develops} strokeWidth="2" /></svg>
                    developed from (a model’s reading)
                  </div>
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--paper-faint)" strokeWidth="1.4" /></svg>
                    extends a paper it cites
                  </div>
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--ink-500)" strokeWidth="1.2" strokeDasharray="2 4" /></svg>
                    nearest earlier paper in the lane
                  </div>
                </div>
              }
            >
              <defs>
                <marker id="evo-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill={TIE_HUE.develops} />
                </marker>
                <marker id="evo-arrow-spark" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill="var(--hl-violet)" />
                </marker>
                <marker id="evo-arrow-cite" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" fill="var(--paper-faint)" />
                </marker>
              </defs>

              {/* The axis: a year wherever one begins, and a fold wherever
                  nothing happened for a long while. */}
              {layout.scale.ticks.map((tk) => (
                <g key={`t${tk.label}`}>
                  <line x1={GUTTER + tk.x} x2={GUTTER + tk.x} y1={22} y2={layout.height} stroke="var(--ink-700)" strokeDasharray="1 5" />
                  <text x={GUTTER + tk.x + 4} y={16} className="evo-tick">{tk.label}</text>
                </g>
              ))}
              {layout.scale.folds.map((f) => (
                <g key={`f${f.from}`}>
                  <path d={`M${GUTTER + f.x - 5},22 l5,6 l-5,6 l5,6`} fill="none" stroke="var(--paper-ghost)" />
                  <text x={GUTTER + f.x} y={52} className="evo-fold" textAnchor="middle">{Math.round(f.to - f.from)} yrs</text>
                </g>
              ))}

              {layout.lanes.map((l) => (
                <g key={`l${l.id}`}>
                  <rect x={0} y={l.y} width={layout.width} height={l.h} rx={10} fill={l.hue} opacity={0.06} />
                  <rect x={0} y={l.y} width={4} height={l.h} rx={2} fill={l.hue} />
                  <foreignObject x={12} y={l.y + 8} width={GUTTER - 26} height={l.h - 12}>
                    <div className="evo-lane-name" title={l.about}>
                      <b>{l.name}</b>
                      <span>{l.members.length} paper{l.members.length === 1 ? '' : 's'}</span>
                    </div>
                  </foreignObject>
                </g>
              ))}

              {[...layout.cards.values()].map((c) => {
                const p = c.parent
                if (!p) return null
                if (p.kind === 'near' && !faint) return null
                const from = layout.cards.get(p.id)
                if (!from) return null
                const look = edgeLook(p.kind)
                const on = !lit || (lit.has(c.n.id) && lit.has(p.id))
                const x1 = from.x + CARD_W
                const y1 = from.y + CARD_H / 2
                const x2 = c.x
                const y2 = c.y + CARD_H / 2
                // Same moment, or parent drawn past the child's left edge: leave
                // from the parent's foot instead of doubling back.
                const d = x2 - x1 > 12
                  ? `M${x1},${y1} C${x1 + (x2 - x1) / 2},${y1} ${x1 + (x2 - x1) / 2},${y2} ${x2},${y2}`
                  : `M${from.x + 24},${from.y + CARD_H} C${from.x + 24},${y2} ${x2 - 30},${y2} ${x2},${y2}`
                const label = p.kind !== 'near' && lit && on ? (p.pred ? p.pred.delta : p.line?.concept ?? '') : ''
                return (
                  <g key={`e${c.n.id}`} opacity={on ? 1 : 0.12}>
                    <path d={d} fill="none" stroke={look.stroke} strokeWidth={look.w} strokeDasharray={look.dash}
                      markerEnd={p.kind === 'develops' ? 'url(#evo-arrow)' : p.kind === 'sparked' ? 'url(#evo-arrow-spark)' : p.kind === 'cites' ? 'url(#evo-arrow-cite)' : undefined} />
                    {label && (
                      <text x={(Math.max(x1, from.x + 24) + x2) / 2} y={(y1 + y2) / 2 - 5} className="evo-edge-label" textAnchor="middle">
                        {label.length > 34 ? `${label.slice(0, 33)}…` : label}
                      </text>
                    )}
                  </g>
                )
              })}

              {/* Predecessor ties the tree did not take: faint, so a ghost
                  several papers share shows its reach. */}
              {sparks.map(({ from, to }) => {
                const a = layout.cards.get(from)
                const b = layout.cards.get(to)
                if (!a || !b) return null
                const on = !lit || (lit.has(from) && lit.has(to))
                const x1 = a.x + CARD_W
                const y1 = a.y + CARD_H / 2
                const x2 = b.x
                const y2 = b.y + CARD_H / 2
                return (
                  <path key={`s${from}${to}`} d={`M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`}
                    fill="none" stroke="var(--hl-violet)" strokeWidth={1.1} strokeDasharray="5 4" opacity={on ? 0.55 : 0.08} />
                )
              })}

              {[...layout.cards.values()].map((c) => {
                const on = !lit || lit.has(c.n.id)
                const here = c.n.id === focus
                const ghost = isGhost(c.n.id)
                const g = ghost ? ghosts.find((x) => x.id === c.n.id) : undefined
                return (
                  <g key={c.n.id} transform={`translate(${c.x},${c.y})`} className={`evo-card${ghost ? ' ghost' : ''}`} opacity={on ? 1 : 0.25}
                    onClick={(e) => {
                      e.stopPropagation()
                      pick(c.n.id)
                    }}
                    onDoubleClick={() => (!ghost ? navigate(`/paper/${c.n.id}`) : g?.paper_id && navigate(`/paper/${g.paper_id}`))}
                    onPointerEnter={() => setHover(c.n.id)} onPointerLeave={() => setHover(null)}>
                    <title>{ghost
                      ? `${c.n.title}\n\nNot on this map — sparked ${g?.children.length ?? 0} paper(s) here. Click to add it.`
                      : `${c.n.title}${c.n.key_advance ? `\n\n${c.n.key_advance}` : ''}\n\nDouble-click to read`}</title>
                    <rect width={CARD_W} height={CARD_H} rx={7} className={`evo-card-box${here ? ' on' : ''}`}
                      stroke={here ? 'var(--accent)' : laneOf.has(c.n.id) ? clusterHue(c.lane) : 'var(--ink-600)'} />
                    <circle cx={11} cy={14} r={3.6} fill={READING_HUE[c.n.status] ?? 'var(--ink-500)'} />
                    {c.n.starred && <text x={CARD_W - 14} y={16} className="evo-star">★</text>}
                    <text x={20} y={17} className="evo-card-name">{callName(c.n.title)}</text>
                    <text x={10} y={33} className="evo-card-sub">
                      {dateLabel(c.when, !ghost && layout.scale.exact && c.n.when !== null && c.n.when !== undefined)}
                      {ghost ? ` · ${g?.paper_id ? 'outside this map' : 'not in library'}${(g?.children.length ?? 0) > 1 ? ` · sparked ${g!.children.length}` : ''}`
                        : c.n.key_advance ? ` · ${c.n.key_advance.slice(0, 24)}${c.n.key_advance.length > 24 ? '…' : ''}` : ''}
                    </text>
                  </g>
                )
              })}
            </GraphCanvas>
          )}
        </div>

        <div className="pane map-side">
          {focus && lineage.length > 0 ? (
            <>
              <div className="inspector-head">
                <div className="card-title">How it got here</div>
                <div className="tiny faint">The line this paper grew out of, oldest first.</div>
              </div>
              <ol className="evo-chain">
                {lineage.map(({ n, via }, i) => (
                  <li key={n.id} className={n.id === focus ? 'here' : ''}>
                    {i > 0 && via && (
                      <div className={`evo-step ${via.kind}`}>
                        {via.kind === 'sparked' ? `sparked it · ${via.pred?.relation ?? ''}`
                          : via.kind === 'develops' ? 'developed' : via.kind === 'cites' ? 'extended' : 'next nearest'}
                        {via.line?.concept ? <> · <b>{via.line.concept}</b></> : null}
                        {via.pred?.part ? <> · <b>{via.pred.part}</b></> : null}
                        {via.line?.parts && <p className="evo-step-parts">{via.line.parts}</p>}
                        {via.pred?.delta && <p>{via.pred.delta}</p>}
                        {via.line && (via.line.developed || via.line.differs) && <p>{via.line.developed || via.line.differs}</p>}
                      </div>
                    )}
                    <button className="near-row" onClick={() => pick(n.id)}>
                      <span className="near-head">
                        <span className="cluster-swatch" style={{ background: laneOf.has(n.id) ? clusterHue(laneOf.get(n.id)!) : 'var(--ink-500)' }} />
                        <span className="near-title ellipsis-2">{n.title}</span>
                        <span className="near-score">{n.year ?? ''}</span>
                      </span>
                      {n.key_advance && <span className="near-why">{n.key_advance}</span>}
                    </button>
                  </li>
                ))}
              </ol>
              {lineage.length === 1 && (
                <p className="pad tiny dim">Nothing earlier in this scope is tied to it: it starts a line here.</p>
              )}
            </>
          ) : layout ? (
            <>
              <div className="inspector-head">
                <div className="card-title">Lines of work</div>
                <div className="tiny faint">
                  Each lane, start to latest, by what each paper moved forward.
                  {undated > 0 && ` ${undated} undated paper${undated === 1 ? '' : 's'} left off.`}
                </div>
              </div>
              {layout.lanes.map((l) => {
                const ordered = l.members.map((id) => layout.cards.get(id)!).sort((a, b) => a.when - b.when)
                return (
                  <details key={l.id} className="evo-story" open={layout.lanes.length <= 3}>
                    <summary>
                      <span className="cluster-swatch" style={{ background: l.hue }} />
                      <span className="cluster-name">{l.name}</span>
                      <span className="cluster-n">
                        {dateLabel(ordered[0].when, false)}{ordered.length > 1 ? `–${dateLabel(ordered[ordered.length - 1].when, false)}` : ''}
                      </span>
                    </summary>
                    <ol>
                      {ordered.map((c) => (
                        <li key={c.n.id}>
                          <button className="linkish" onClick={() => pick(c.n.id)}>{callName(c.n.title)}</button>
                          <span className="tiny faint"> {dateLabel(c.when, layout.scale.exact && c.n.when != null)}</span>
                          {c.n.key_advance && <div className="evo-story-adv">{c.n.key_advance}</div>}
                        </li>
                      ))}
                    </ol>
                  </details>
                )
              })}
            </>
          ) : null}
        </div>

        {focus && !isGhost(focus) && <PaperInspector paperId={focus} />}
        {focus && isGhost(focus) && (() => {
          const g = data?.ghosts?.find((x) => x.id === focus)
          return g ? <GhostPanel g={g} byId={byId} projectId={projectId} onPick={pick} onAdded={load}
            onOpen={(id) => navigate(`/paper/${id}`)} /> : null
        })()}
      </div>
    </div>
  )
}

/** A predecessor that is not on the map: what it sparked here, and adding it. */
function GhostPanel({ g, byId, projectId, onPick, onAdded, onOpen }: {
  g: MapGhost
  byId: Map<string, PaperMapNode>
  projectId: string
  onPick: (id: string) => void
  onAdded: () => void
  onOpen: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try {
      if (g.paper_id) {
        await withToast(api.addToProject(projectId, [g.paper_id]))
      } else {
        const r = await withToast(api.lookup(g.title, projectId))
        const hit = r?.results[0]
        if (!hit) {
          useStore.getState().toast('Could not find it — try Add paper with its arXiv id', 'err')
          return
        }
        await withToast(api.addPaper({ ref: hit.ref, project_id: projectId }))
      }
      useStore.getState().toast(`Added “${g.title.slice(0, 50)}”`, 'ok')
      onAdded()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="pane inspector">
      <div className="inspector-head">
        <div className="card-title">Not on this map</div>
        <div className="tiny faint">A paper these grew out of{g.paper_id ? ', in your library but outside this map' : ', not in your library yet'}.</div>
      </div>
      <div className="pad">
        <p style={{ fontFamily: 'var(--font-text)', margin: '0 0 6px' }}>{g.title}</p>
        {g.year && <p className="tiny faint" style={{ margin: '0 0 10px' }}>{g.year}</p>}
        <div className="hstack" style={{ gap: 6, marginBottom: 12 }}>
          <button className="btn primary tiny" disabled={busy} onClick={() => void add()}>
            {busy ? <Spinner /> : g.paper_id ? '+ file it in this project' : '+ add to library'}
          </button>
          {g.paper_id && <button className="btn ghost tiny" onClick={() => onOpen(g.paper_id)}>open ↗</button>}
        </div>
        <div className="micro" style={{ marginBottom: 4 }}>sparked here</div>
        {g.children.map((id) => {
          const n = byId.get(id)
          const pred = n?.sparked_by?.find((r) => r.ghost === g.id)
          return n ? (
            <button key={id} className="near-row" onClick={() => onPick(id)}>
              <span className="near-head"><span className="near-title ellipsis-2">{n.title}</span></span>
              {pred?.delta && <span className="near-why">{pred.relation}: {pred.delta}</span>}
            </button>
          ) : null
        })}
      </div>
    </div>
  )
}
