import 'd3-transition'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type MouseEvent } from 'react'
import { select } from 'd3-selection'
import { linkHorizontal, linkVertical } from 'd3-shape'
import { zoom, zoomIdentity, zoomTransform, type ZoomBehavior, type ZoomTransform } from 'd3-zoom'
import { downloadPng, downloadSvg } from '../svgExport'
import Legend from './Legend'
import {
  CARD_H, CARD_W, HUE, lineage, SAID, spentText, wrapText,
  type Layout, type Model, type Orientation, type Placed, type Step,
} from './model'

export type Level = 'birdseye' | 'cards' | 'detail'

export interface MapHandle {
  fit: () => void
  goTo: (id: string, k?: number) => void
  setLevel: (l: Level) => void
}

/** Where one level of detail gives way to the next. */
const CARDS_FROM = 0.34
const DETAIL_FROM = 0.78
const MIN_K = 0.05
const MAX_K = 2.2

const levelAt = (k: number): Level => (k < CARDS_FROM ? 'birdseye' : k < DETAIL_FROM ? 'cards' : 'detail')
/** Zoom in steps of a few percent: type is re-fitted per step, not per frame. */
const quantise = (k: number) => 1.12 ** Math.round(Math.log(k) / Math.log(1.12))
/** Cut instead of glide when nothing can be seen gliding, or it is not wanted. */
const glide = () =>
  document.visibilityState === 'visible' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 450 : 0

/**
 * The map of what was tried, at three distances.
 *
 * Far off, a step is a dot the colour of what came of it, and only the
 * landmarks are named, in type that stays readable however far you are. Closer,
 * it is a card that says what was tried. Closer still, what it showed, and the
 * number. The layout never moves between the three, so zooming is only ever
 * getting nearer.
 */
const TrajectoryMap = forwardRef<MapHandle, {
  model: Model
  layout: Layout
  orientation: Orientation
  /** Steps that answer the query; null — nothing was asked. */
  hits: Set<string> | null
  selected: string | null
  hovered: string | null
  onHover: (id: string | null) => void
  onSelect: (id: string | null) => void
  onFold: (id: string) => void
  onLevel: (l: Level) => void
  fitKey: string
  exportName: string
  /** A card from the board dropped on a step: plan it to come after that. */
  onDropIdea?: (stepId: string, ideaId: string) => void
}>(function TrajectoryMap(
  { model, layout, orientation, hits, selected, hovered, onHover, onSelect, onFold, onLevel, fitKey, exportName, onDropIdea }, ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const camRef = useRef<SVGGElement>(null)
  const miniRef = useRef<SVGRectElement>(null)
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null)
  const [k, setK] = useState(0.2)
  const [tip, setTip] = useState<{ id: string; x: number; y: number } | null>(null)
  const [dropOn, setDropOn] = useState<string | null>(null)
  const level = levelAt(k)
  const flat = orientation === 'horizontal'
  const { placed, at, links, width, height } = layout

  const mini = useMemo(() => {
    const s = Math.min(168 / Math.max(1, width), 104 / Math.max(1, height))
    return { s, w: Math.max(24, width * s), h: Math.max(16, height * s) }
  }, [width, height])

  // ---- the camera --------------------------------------------------------

  const drawn = useRef(mini)
  drawn.current = mini
  const frame = useCallback((t: ZoomTransform) => {
    camRef.current?.setAttribute('transform', t.toString())
    const el = wrapRef.current
    const r = miniRef.current
    if (!el || !r) return
    const { s } = drawn.current
    r.setAttribute('x', String((-t.x / t.k) * s))
    r.setAttribute('y', String((-t.y / t.k) * s))
    r.setAttribute('width', String((el.clientWidth / t.k) * s))
    r.setAttribute('height', String((el.clientHeight / t.k) * s))
  }, [])

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const z = zoom<SVGSVGElement, unknown>()
      .scaleExtent([MIN_K, MAX_K])
      .clickDistance(4)
      .filter((e: Event & { ctrlKey?: boolean; button?: number }) => (!e.ctrlKey || e.type === 'wheel') && !e.button)
      .on('zoom', (e: { transform: ZoomTransform }) => {
        frame(e.transform)
        setK(quantise(e.transform.k))
        setTip(null)
      })
    zoomRef.current = z
    const s = select(svg)
    s.call(z).on('dblclick.zoom', null)
    return () => {
      s.interrupt()
      s.on('.zoom', null)
    }
  }, [frame])

  useEffect(() => {
    if (svgRef.current) frame(zoomTransform(svgRef.current))
  }, [frame, mini])

  useEffect(() => onLevel(level), [level, onLevel])

  const move = useCallback((t: ZoomTransform) => {
    const svg = svgRef.current
    const z = zoomRef.current
    if (!svg || !z) return
    const ms = glide()
    const s = select(svg)
    s.interrupt()
    if (ms) s.transition().duration(ms).call(z.transform, t)
    else s.call(z.transform, t)
  }, [])

  const fit = useCallback((upTo = 1) => {
    const el = wrapRef.current
    if (!el) return
    const pad = 64
    const fitted = Math.min((el.clientWidth - pad * 2) / width, (el.clientHeight - pad * 2) / height, upTo)
    const nk = Math.max(MIN_K, fitted)
    move(zoomIdentity.translate((el.clientWidth - width * nk) / 2, (el.clientHeight - height * nk) / 2).scale(nk))
  }, [width, height, move])

  const goTo = useCallback((id: string, nk?: number) => {
    const el = wrapRef.current
    const svg = svgRef.current
    const p = at.get(id)
    if (!el || !svg || !p) return
    const to = nk ?? zoomTransform(svg).k
    move(zoomIdentity.translate(
      el.clientWidth / 2 - (p.x + CARD_W / 2) * to, el.clientHeight / 2 - (p.y + CARD_H / 2) * to).scale(to))
  }, [at, move])

  useImperativeHandle(ref, () => ({
    fit: () => fit(),
    goTo,
    setLevel: (l) => {
      // A wide screen may hold the whole search as cards; this is asking not to.
      if (l === 'birdseye') return fit(CARDS_FROM * 0.9)
      const nk = l === 'cards' ? 0.5 : 1
      const el = wrapRef.current
      const svg = svgRef.current
      if (selected && at.has(selected)) return goTo(selected, nk)
      if (model.here && at.has(model.here) && svg && levelAt(zoomTransform(svg).k) === 'birdseye') return goTo(model.here, nk)
      if (!el || !svg) return
      const t = zoomTransform(svg)
      const [cx, cy] = t.invert([el.clientWidth / 2, el.clientHeight / 2])
      move(zoomIdentity.translate(el.clientWidth / 2 - cx * nk, el.clientHeight / 2 - cy * nk).scale(nk))
    },
  }), [fit, goTo, move, at, selected, model.here])

  // A new picture is fitted; the same one, re-read, stays where you put it.
  useEffect(() => {
    if (selected && at.has(selected)) goTo(selected, 0.9)
    else fit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey])

  // ---- what is lit -------------------------------------------------------

  const lit = useMemo(() => {
    // A step pointed at on the ribbon may be one a filter has taken out.
    if (hovered && at.has(hovered)) return lineage(model, hovered)
    if (hits) return hits
    if (selected && model.byId.has(selected)) return lineage(model, selected)
    return null
  }, [model, at, hovered, hits, selected])
  const pale = (id: string) => !!lit && !lit.has(id)

  const pen = useMemo(
    () => (flat ? linkHorizontal : linkVertical)<unknown, { x: number; y: number }>().x((d) => d.x).y((d) => d.y),
    [flat],
  )
  const dot = level === 'birdseye'
  /** A mark that keeps its size on screen, and never touches its neighbour. */
  const r = Math.min(6.5 / k, (flat ? CARD_H : CARD_W) * 0.42)
  const spot = (p: Placed) => ({ x: p.x + CARD_W / 2, y: p.y + CARD_H / 2 })
  const ends = (a: Placed, b: Placed) => dot
    ? { source: spot(a), target: spot(b) }
    : flat
      ? { source: { x: a.x + CARD_W, y: a.y + CARD_H / 2 }, target: { x: b.x, y: b.y + CARD_H / 2 } }
      : { source: { x: a.x + CARD_W / 2, y: a.y + CARD_H }, target: { x: b.x + CARD_W / 2, y: b.y } }

  // Only the selected or hovered step's: all of them at once is a hairball.
  const focus = hovered ?? selected
  const asides = useMemo(
    () => (focus ? model.cross.filter((c) => (c.src === focus || c.dst === focus) && at.has(c.src) && at.has(c.dst)) : []),
    [model, focus, at],
  )

  /** From far off, name the landmarks that fit: where you are, what is chosen,
   *  then where the search branched and what worked. */
  const labels = useMemo(() => {
    if (!dot) return []
    const size = 11 / k
    const score = (p: Placed) =>
      (p.step.id === selected || p.step.id === hovered ? 1e6 : 0) + (p.step.id === model.here ? 1e5 : 0)
      + (lit?.has(p.step.id) ? 1e4 : 0) + (p.step.outcome === 'running' ? 60 : 0)
      + (p.kids > 1 ? 24 * p.kids : 0) + (model.main.has(p.step.id) ? 18 : 0) + (p.step.outcome === 'success' ? 12 : 0)
      + (p.step.metric ? 4 : 0)
    const taken: { x: number; y: number; w: number; h: number }[] = []
    const out: { p: Placed; text: string; x: number; y: number }[] = []
    for (const p of [...placed].sort((a, b) => score(b) - score(a))) {
      if (lit && !lit.has(p.step.id)) continue
      const text = wrapText(p.step.title, 26, 1)[0] ?? ''
      const w = text.length * size * 0.56, h = size * 1.25
      const c = spot(p)
      const box = { x: c.x - w / 2, y: c.y - r - h - 2 / k, w, h }
      if (taken.some((t) => box.x < t.x + t.w && t.x < box.x + box.w && box.y < t.y + t.h && t.y < box.y + box.h)) continue
      taken.push(box, { x: c.x - r, y: c.y - r, w: r * 2, h: r * 2 })
      out.push({ p, text, x: c.x, y: c.y - r - 4 / k })
      if (out.length >= 40) break
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dot, k, placed, model, selected, hovered, lit, r])

  // ---- pointing ----------------------------------------------------------

  const enter = (id: string) => (e: MouseEvent) => {
    onHover(id)
    const box = wrapRef.current?.getBoundingClientRect()
    if (box && level !== 'detail') setTip({ id, x: e.clientX - box.left, y: e.clientY - box.top })
  }
  const leave = () => {
    onHover(null)
    setTip(null)
  }
  const jumpMini = (e: MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const el = wrapRef.current
    const svg = svgRef.current
    if (!el || !svg) return
    const t = zoomTransform(svg)
    const gx = (e.clientX - box.left) / mini.s, gy = (e.clientY - box.top) / mini.s
    move(zoomIdentity.translate(el.clientWidth / 2 - gx * t.k, el.clientHeight / 2 - gy * t.k).scale(t.k))
  }
  // Only over what is still being pointed at: a map that glides out from under
  // the pointer never says so.
  const tipStep = tip && tip.id === hovered ? model.byId.get(tip.id) : undefined
  const wrapW = wrapRef.current?.clientWidth ?? 800
  const wrapH = wrapRef.current?.clientHeight ?? 600

  return (
    <div className={`tmap ${level}`} ref={wrapRef}>
      <svg ref={svgRef} className="tmap-svg" role="img" aria-label="Map of the trajectory"
        onClick={(e) => e.target === e.currentTarget && onSelect(null)}>
        <g ref={camRef}>
          <g fill="none">
            {links.map((l) => {
              const a = at.get(l.src)!, b = at.get(l.dst)!
              const main = model.main.has(l.dst) && model.main.has(l.src)
              const on = !lit || (lit.has(l.src) && lit.has(l.dst))
              const ahead = !!b.step.plan
              return (
                <path
                  key={`${l.src}>${l.dst}`}
                  className={`tmap-link${ahead ? ' ahead' : ''}`}
                  d={pen(ends(a, b)) ?? ''}
                  stroke={main || ahead ? 'var(--accent)' : 'var(--ink-500)'}
                  strokeWidth={(main ? 2.6 : ahead ? 1.8 : 1.3) / Math.min(1, k)}
                  strokeDasharray={ahead ? `${7 / Math.min(1, k)} ${5 / Math.min(1, k)}` : l.skipped ? `${5 / k} ${4 / k}` : undefined}
                  opacity={on ? (main ? 0.95 : ahead ? 0.75 : 0.6) : 0.12}
                />
              )
            })}
            {asides.map((c) => {
              const a = spot(at.get(c.src)!), b = spot(at.get(c.dst)!)
              const bend = Math.min(220, Math.hypot(b.x - a.x, b.y - a.y) * 0.25)
              return (
                <path key={`x${c.src}>${c.dst}`} className="tmap-aside"
                  d={`M${a.x},${a.y} Q${(a.x + b.x) / 2},${(a.y + b.y) / 2 - bend} ${b.x},${b.y}`}
                  stroke="var(--insight)" strokeWidth={1.4 / Math.min(1, k)} strokeDasharray={`${3 / k} ${3 / k}`} opacity={0.8}>
                  <title>{c.kind}</title>
                </path>
              )
            })}
          </g>

          {placed.map((p) => {
            const s = p.step
            return (
              <g
                key={s.id}
                className={`tmap-step${s.outcome === 'running' ? ' running' : ''}${s.plan ? ' planned' : ''}${dropOn === s.id ? ' drop' : ''}`}
                data-step={s.id}
                onDragOver={onDropIdea ? (e) => {
                  if (!e.dataTransfer.types.includes('text/x-idea')) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'link'
                  if (dropOn !== s.id) setDropOn(s.id)
                } : undefined}
                onDragLeave={onDropIdea ? () => setDropOn((d) => (d === s.id ? null : d)) : undefined}
                onDrop={onDropIdea ? (e) => {
                  e.preventDefault()
                  setDropOn(null)
                  const id = e.dataTransfer.getData('text/x-idea')
                  if (id && id !== s.plan?.id) onDropIdea(s.id, id)
                } : undefined}
                transform={`translate(${p.x},${p.y})`}
                opacity={pale(s.id) ? 0.2 : 1}
                onMouseEnter={enter(s.id)}
                onMouseLeave={leave}
                onClick={() => onSelect(s.id === selected ? null : s.id)}
                onDoubleClick={() => {
                  onSelect(s.id)
                  goTo(s.id, 1)
                }}
              >
                {dot
                  ? <Dot p={p} r={r} k={k} here={s.id === model.here} chosen={s.id === selected} />
                  : <Card p={p} k={k} detail={level === 'detail'} here={s.id === model.here}
                      chosen={s.id === selected || dropOn === s.id} main={model.main.has(s.id)} flat={flat} onFold={onFold} />}
              </g>
            )
          })}

          {labels.map(({ p, text, x, y }) => (
            <text key={p.step.id} className={`tmap-name${p.step.id === model.here ? ' here' : ''}`}
              x={x} y={y} fontSize={11 / k} strokeWidth={3 / k} textAnchor="middle">
              {text}
            </text>
          ))}
        </g>
      </svg>

      {tip && tipStep && (
        <div
          className="tmap-tip"
          style={{
            left: Math.min(Math.max(8, tip.x + 14), wrapW - 308),
            ...(tip.y > wrapH * 0.6 ? { bottom: wrapH - tip.y + 12 } : { top: tip.y + 14 }),
          }}
        >
          <Glance step={tipStep} />
        </div>
      )}

      <Legend level={level} narrowed={links.some((l) => l.skipped > 0)} crossed={asides.length > 0}
        planned={placed.some((p) => p.step.plan)} />

      <svg className="tmap-mini" width={mini.w} height={mini.h} onClick={jumpMini} aria-hidden>
        {placed.map((p) => (
          <circle key={p.step.id} cx={(p.x + CARD_W / 2) * mini.s} cy={(p.y + CARD_H / 2) * mini.s} r={1.6}
            fill={HUE[p.step.outcome]} opacity={pale(p.step.id) ? 0.2 : 1} />
        ))}
        <rect ref={miniRef} className="tmap-mini-view" />
      </svg>

      <div className="tmap-export">
        <button className="btn tiny" title="Fit everything (f)" onClick={() => fit()}>fit</button>
        {([['svg', downloadSvg], ['png', downloadPng]] as const).map(([ext, save]) => (
          <button key={ext} className="btn tiny" title={`Download the whole map as ${ext.toUpperCase()}, drawn as it is at this zoom`}
            onClick={() => svgRef.current && void save({ svg: svgRef.current, width, height, filename: exportName })}>
            {ext}
          </button>
        ))}
      </div>
    </div>
  )
})

export default TrajectoryMap

/** A step in one look: what was tried, what it showed, the number. */
export function Glance({ step }: { step: Step }) {
  return (
    <>
      <div className="glance-head">
        <span className="mono">{step.plan ? (step.plan.origin === 'llm' ? 'planned by the model' : 'planned by hand') : step.ids.join(' · ')}</span>
        <span className="glance-verdict" style={{ color: HUE[step.outcome] }}>{SAID[step.outcome]}</span>
      </div>
      <div className="glance-title">{step.title}</div>
      {step.result && <div className="glance-result">{step.result}</div>}
      <div className="glance-foot">
        {step.metric && <span><b>{step.metric}</b> {step.metricName}</span>}
        {step.questions.length > 0 && <span>{step.questions.length} open question{step.questions.length > 1 ? 's' : ''}</span>}
        {step.spent && <span>{spentText(step.spent)}</span>}
        {step.at && <span>{step.at.slice(0, 10)}</span>}
      </div>
    </>
  )
}

function Dot({ p, r, k, here, chosen }: { p: Placed; r: number; k: number; here: boolean; chosen: boolean }) {
  const hue = HUE[p.step.outcome]
  const cx = CARD_W / 2, cy = CARD_H / 2
  return (
    <>
      {/* The mark is small from here; what you can point at is not. */}
      <rect width={CARD_W} height={CARD_H} fill="transparent" />
      {(here || chosen) && (
        <circle cx={cx} cy={cy} r={r + 4 / k} fill="none" stroke={here ? 'var(--accent)' : 'var(--paper)'} strokeWidth={2 / k} />
      )}
      {p.step.plan ? (
        <circle className="tmap-dot" cx={cx} cy={cy} r={r * 0.8} fill="var(--ink-900)" stroke={hue}
          strokeWidth={1.8 / k} strokeDasharray={`${2.5 / k} ${2 / k}`} />
      ) : p.step.outcome === 'dead' ? (
        <path className="tmap-dead" stroke={hue} strokeWidth={2.4 / k} strokeLinecap="round"
          d={`M${cx - r * 0.75},${cy - r * 0.75}l${r * 1.5},${r * 1.5}m0,${-r * 1.5}l${-r * 1.5},${r * 1.5}`} />
      ) : p.step.outcome === 'ruled' ? (
        <>
          <circle className="tmap-ruled" cx={cx} cy={cy} r={r * 0.9} fill="var(--ink-900)" stroke={hue} strokeWidth={2 / k} />
          <path stroke={hue} strokeWidth={2 / k} strokeLinecap="round" d={`M${cx - r * 0.42},${cy}h${r * 0.84}`} />
        </>
      ) : (
        <circle className="tmap-dot" cx={cx} cy={cy} r={p.step.state ? r : r * 0.72}
          fill={p.step.outcome === 'running' ? 'var(--ink-900)' : hue} stroke={hue} strokeWidth={2 / k} />
      )}
      {p.folded > 0 && (
        <text className="tmap-count" x={cx + r + 3 / k} y={cy + 4 / k} fontSize={10 / k}>+{p.folded}</text>
      )}
    </>
  )
}

function Card({ p, k, detail, here, chosen, main, flat, onFold }: {
  p: Placed
  k: number
  detail: boolean
  here: boolean
  chosen: boolean
  main: boolean
  flat: boolean
  onFold: (id: string) => void
}) {
  const s = p.step
  const hue = HUE[s.outcome]
  const size = detail ? 12.5 : Math.min(26, Math.max(13, 10.5 / k))
  const chars = Math.floor((CARD_W - 26) / (size * 0.55))
  const rows = detail ? 2 : Math.max(1, Math.min(3, Math.floor((CARD_H - 14) / (size * 1.2))))
  const lines = wrapText(s.title, chars, rows)
  const top = detail ? 34 : (CARD_H - lines.length * size * 1.2) / 2 + size * 0.9
  const bx = flat ? CARD_W : CARD_W / 2
  const by = flat ? CARD_H / 2 : CARD_H
  return (
    <>
      <rect className="tmap-card" width={CARD_W} height={CARD_H} rx={8}
        fill={s.plan ? 'var(--ink-900)' : 'var(--ink-850)'}
        stroke={here ? 'var(--accent)' : chosen ? 'var(--paper)' : main || s.plan ? 'var(--accent)' : 'var(--ink-600)'}
        strokeWidth={here || chosen ? 2.4 : s.plan ? 1.4 : 1.1}
        strokeOpacity={(main || s.plan) && !here && !chosen ? 0.6 : 1}
        strokeDasharray={s.plan ? '7 5' : s.outcome === 'running' ? '6 4' : undefined} />
      {!s.plan && <rect width={detail ? 5 : 8} height={CARD_H} rx={4} fill={hue} />}
      {detail && (
        <>
          <text className="tmap-id" x={15} y={17} fontSize={10}>
            {s.plan ? `planned · ${s.plan.origin === 'llm' ? 'by the model' : 'by hand'}` : s.ids.join(' · ')}{here ? '  ← here' : ''}
          </text>
          <text x={CARD_W - 10} y={17} fontSize={10} textAnchor="end" style={{ fill: hue }} className="tmap-verdict">
            {s.metric ? wrapText(s.metric, 16, 1)[0] : SAID[s.outcome]}
          </text>
        </>
      )}
      {lines.map((ln, i) => (
        <text key={i} className="tmap-title" x={16} y={top + i * size * 1.2} fontSize={size}>{ln}</text>
      ))}
      {detail && s.result && wrapText(s.result, 38, lines.length > 1 ? 1 : 2).map((ln, i) => (
        <text key={`r${i}`} className="tmap-result" x={16} y={top + lines.length * 15 + 5 + i * 13} fontSize={11}>{ln}</text>
      ))}
      {p.kids > 0 && (
        <g
          className={`tmap-fold${p.folded ? ' folded' : ''}`}
          transform={`translate(${bx},${by})`}
          onClick={(e) => {
            e.stopPropagation()
            onFold(s.id)
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <title>{p.folded ? `Show ${p.folded} steps` : 'Fold what came of this'}</title>
          <circle r={p.folded ? 13 : 9} fill="var(--ink-800)" stroke="var(--ink-500)" />
          <text fontSize={p.folded ? 10 : 12} textAnchor="middle" y={4}>{p.folded ? `+${p.folded}` : '−'}</text>
        </g>
      )}
    </>
  )
}
