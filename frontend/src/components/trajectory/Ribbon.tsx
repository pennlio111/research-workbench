import { useEffect, useMemo, useRef, useState } from 'react'
import { brushX, type BrushBehavior } from 'd3-brush'
import { select } from 'd3-selection'
import { HUE, hrs, SAID, spentText, type Model } from './model'

const H = 34
/** A step whose hours are not known: there, and no taller than another. */
const PLAIN = 24
/** The foot every bar stands on once some hours are known. */
const FOOT = 8

/**
 * Every step in the order it happened — or, where the record does not say, the
 * order it was logged — one bar each.
 *
 * The map shows what led to what; this shows when. Height is hours, human and
 * machine, where they were recorded; while none were, every bar is the same,
 * because a height that means nothing will be read as something. Drag across it to ask about
 * a stretch of time, point at a bar to find it on the map, click to open it.
 */
export default function Ribbon({ model, hits, range, hovered, selected, onRange, onHover, onSelect }: {
  model: Model
  hits: Set<string> | null
  range: [number, number] | null
  hovered: string | null
  selected: string | null
  onRange: (r: [number, number] | null) => void
  onHover: (id: string | null) => void
  onSelect: (id: string) => void
}) {
  const wrap = useRef<HTMLDivElement>(null)
  const layer = useRef<SVGGElement>(null)
  const brush = useRef<BrushBehavior<unknown> | null>(null)
  const [w, setW] = useState(600)
  const n = model.steps.length
  const step = w / Math.max(1, n)

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const see = new ResizeObserver(() => setW(Math.max(120, el.clientWidth)))
    see.observe(el)
    return () => see.disconnect()
  }, [])

  // The handlers change every render; the brush is made once per size.
  const on = useRef({ onRange, onSelect })
  on.current = { onRange, onSelect }
  useEffect(() => {
    const g = layer.current
    if (!g || n === 0) return
    const b = brushX<unknown>().extent([[0, 0], [w, H]]).on('end', (e: { sourceEvent?: globalThis.MouseEvent; selection: [number, number] | null }) => {
      if (!e.sourceEvent) return   // moved from here, not by hand
      if (!e.selection) {
        const box = g.ownerSVGElement?.getBoundingClientRect()
        on.current.onRange(null)
        if (box) {
          const i = Math.floor((e.sourceEvent.clientX - box.left) / step)
          const s = model.steps[Math.max(0, Math.min(n - 1, i))]
          if (s) on.current.onSelect(s.id)
        }
        return
      }
      const a = Math.max(0, Math.round(e.selection[0] / step))
      const z = Math.min(n - 1, Math.round(e.selection[1] / step) - 1)
      on.current.onRange(z >= a ? [a, z] : null)
    })
    brush.current = b
    select<SVGGElement, unknown>(g).call(b)
  }, [w, n, step, model])

  useEffect(() => {
    if (!layer.current || !brush.current) return
    select<SVGGElement, unknown>(layer.current).call(
      brush.current.move, range ? [range[0] * step, (range[1] + 1) * step] : null)
  }, [range, step, w])

  const known = useMemo(() => model.steps.filter((s) => s.spent), [model])
  const most = Math.max(0, ...known.map((s) => (s.spent?.human ?? 0) + (s.spent?.agent ?? 0) + (s.spent?.machine ?? 0)))
  /** Square root: an overnight run must not flatten an afternoon's labelling. */
  const rise = (h: number) => (most > 0 ? Math.sqrt(h / most) * (H - FOOT - 2) : 0)

  const days = useMemo(() => {
    const out: { x: number; text: string }[] = []
    let last = '', lastX = -100
    model.steps.forEach((s, i) => {
      const d = s.at.slice(0, 10)
      if (d && d !== last && i * step - lastX > 62) {
        out.push({ x: i * step, text: new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) })
        lastX = i * step
      }
      last = d
    })
    return out
  }, [model, step])

  return (
    <div className="ribbon" ref={wrap}>
      <svg width={w} height={H + 14} role="img" aria-label="Steps in time order"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          const s = model.steps[Math.floor((e.clientX - box.left) / step)]
          onHover(s ? s.id : null)
        }}
        onMouseLeave={() => onHover(null)}
      >
        {model.steps.map((s, i) => {
          const lit = s.id === hovered || s.id === selected
          const human = s.spent?.human ?? 0, agent = s.spent?.agent ?? 0
          const total = human + agent + (s.spent?.machine ?? 0)
          const foot = known.length ? FOOT : PLAIN
          const up = rise(total)
          const manned = total > 0 ? (up * human) / total : 0
          const run = total > 0 ? (up * agent) / total : 0
          const x = i * step + 0.5, w1 = Math.max(1, step - 1.5)
          return (
            <g key={s.id} fill={HUE[s.outcome]} opacity={hits && !hits.has(s.id) ? 0.16 : lit ? 1 : 0.85}>
              <title>{`${s.ids.join(' · ')} — ${s.title} (${SAID[s.outcome]})\n${spentText(s.spent) || 'hours not recorded'}`}</title>
              {lit && <rect x={x} width={w1} y={0} height={H} fillOpacity={0.28} />}
              <rect x={x} width={w1} y={H - foot} height={foot} rx={Math.min(2, step / 4)} />
              {manned > 0 && <rect x={x} width={w1} y={H - foot - manned} height={manned} />}
              {run > 0 && <rect x={x} width={w1} y={H - foot - manned - run} height={run} fillOpacity={0.65} />}
              {up - manned - run > 0.1 && <rect x={x} width={w1} y={H - foot - up} height={up - manned - run} fillOpacity={0.35} />}
            </g>
          )
        })}
        {model.here && (
          <path className="ribbon-here" d={`M${(model.byId.get(model.here)!.seq + 0.5) * step},${H + 1}l4,6h-8z`} />
        )}
        {days.map((d) => <text key={d.x} className="ribbon-day" x={d.x} y={H + 12}>{d.text}</text>)}
        <g ref={layer} className="ribbon-brush" />
      </svg>
      <div className="ribbon-note">
        {known.length === 0
          ? 'In the order they happened, or were logged where that is not recorded. Hours are not recorded, so height means nothing here.'
          : <>
            In the order they happened, or were logged where that is not recorded. Height is hours: <i /> human <i className="agent" /> agent <i className="machine" /> machine, tallest {hrs(most)} (square-root scale).
            Recorded for {known.length} of {model.steps.filter((s) => s.action).length} steps; the rest are flat.
          </>}
      </div>
    </div>
  )
}
