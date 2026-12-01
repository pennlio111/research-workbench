import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import dagre from '@dagrejs/dagre'
import { line, curveBasis } from 'd3-shape'
import { select } from 'd3-selection'
import { zoom, zoomIdentity, type ZoomBehavior } from 'd3-zoom'
import { useStore } from '../store'
import { escapeTex, mathify, plain, upper, visibleLength, SvgMath, HtmlMath } from './flowMath'

/**
 * A diagram drawn from a small description — the model says *what* is in it,
 * this decides how it looks.
 *
 * The model is good at choosing the five to nine things that carry an idea and
 * bad at drawing; Mermaid made it do both, and the result looked like Mermaid.
 * Here the model writes nodes, edges and groups as JSON, dagre lays them out,
 * and the picture is ours: each kind of thing has its own shape and colour,
 * hovering a box traces what flows into and out of it, and clicking one says
 * what it is, with the page it comes from.
 *
 * Every colour is written onto the SVG as an attribute, not left to the
 * stylesheet, so a saved SVG or PNG looks exactly like the one on screen.
 */

export type NodeKind = 'input' | 'model' | 'step' | 'output' | 'decision'

export interface FlowSpec {
  title?: string
  direction?: 'TB' | 'LR'
  groups?: { id: string; label: string }[]
  nodes: { id: string; label: string; kind?: NodeKind; group?: string; detail?: string; page?: number }[]
  edges: { from: string; to: string; label?: string }[]
}

const KINDS: Record<NodeKind, { name: string; hue: string }> = {
  input: { name: 'Input', hue: '--hl-cyan' },
  model: { name: 'Model', hue: '--hl-violet' },
  step: { name: 'Step', hue: '' },
  output: { name: 'Output', hue: '--hl-green' },
  decision: { name: 'Decision', hue: '--hl-orange' },
}

/** The model's JSON, forgiven the two mistakes models make in it. */
export function parseSpec(raw: string): FlowSpec {
  const text = raw
    .trim()
    .replace(/^```\w*\s*/, '')
    .replace(/```\s*$/, '')
    .replace(/,(\s*[}\]])/g, '$1')
  const data = JSON.parse(escapeTex(text)) as Partial<FlowSpec>
  const nodes = (data.nodes ?? [])
    .filter((n) => n && n.id && n.label)
    .slice(0, 20)
    .map((n) => ({ ...n, id: String(n.id), label: mathify(String(n.label)), detail: n.detail ? mathify(String(n.detail)) : undefined, kind: (n.kind && n.kind in KINDS ? n.kind : 'step') as NodeKind }))
  if (!nodes.length) throw new Error('the diagram has no nodes')
  const ids = new Set(nodes.map((n) => n.id))
  const edges = (data.edges ?? []).filter((e) => e && ids.has(String(e.from)) && ids.has(String(e.to)))
    .map((e) => ({ from: String(e.from), to: String(e.to), label: e.label ? mathify(String(e.label)) : '' }))
  const groups = (data.groups ?? []).filter((g) => g && g.id && nodes.some((n) => n.group === g.id))
    .map((g) => ({ ...g, label: upper(mathify(String(g.label))) }))
  return { title: data.title ? mathify(String(data.title)) : undefined, direction: data.direction === 'LR' ? 'LR' : 'TB', groups, nodes, edges }
}

/* ------------------------------------------------------------------------ */

const FONT = '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif'
const LINE_H = 16
const CHAR_W = 6.9
const GROUP_PAD = 14
const GROUP_HEAD = 18

function wrap(label: string, max = 15): string[] {
  const words = label.split(/\s+/)
  const lines: string[] = []
  for (const w of words) {
    const last = lines[lines.length - 1]
    if (last && visibleLength(last + ' ' + w) <= max) lines[lines.length - 1] = last + ' ' + w
    else lines.push(w)
  }
  return lines.slice(0, 3)
}

interface Laid {
  origin: { x: number; y: number }
  nodes: (FlowSpec['nodes'][number] & { x: number; y: number; w: number; h: number; lines: string[] })[]
  edges: { from: string; to: string; label: string; d: string; lx: number; ly: number }[]
  groups: { id: string; label: string; x: number; y: number; w: number; h: number }[]
  width: number
  height: number
}

function layout(spec: FlowSpec): Laid {
  const g = new dagre.graphlib.Graph({ compound: true, multigraph: true })
  const grouped = (spec.groups?.length ?? 0) > 0
  // Tight: this is drawn in a side panel a few hundred pixels wide, and every
  // pixel of spacing is a pixel of text size lost when it is scaled to fit.
  // With groups dagre adds a border rank around each, doubling every gap — so
  // the gap it is given is halved to land at the same spacing.
  g.setGraph({ rankdir: spec.direction ?? 'TB', nodesep: 18, ranksep: grouped ? 16 : 30, edgesep: 10, marginx: 12, marginy: 12 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const grp of spec.groups ?? []) g.setNode(`grp:${grp.id}`, { label: grp.label, clusterLabelPos: 'top' })
  for (const n of spec.nodes) {
    const lines = wrap(n.label)
    const w = Math.max(84, Math.max(...lines.map(visibleLength)) * CHAR_W + 26)
    const h = lines.length * LINE_H + 18
    g.setNode(n.id, { width: w, height: h, lines })
    if (n.group && spec.groups?.some((x) => x.id === n.group)) g.setParent(n.id, `grp:${n.group}`)
  }
  // Labels are not given to dagre: it would give each one a rank of its own
  // and double the height. They sit on the curve's midpoint instead.
  spec.edges.forEach((e, i) => g.setEdge(e.from, e.to, {}, `e${i}`))
  dagre.layout(g)

  const curve = line<{ x: number; y: number }>().x((p) => p.x).y((p) => p.y).curve(curveBasis)
  const nodes = spec.nodes.map((n) => {
    const v = g.node(n.id) as unknown as { x: number; y: number; width: number; height: number; lines: string[] }
    return { ...n, x: v.x, y: v.y, w: v.width, h: v.height, lines: v.lines }
  })
  const edges = spec.edges.map((e, i) => {
    const v = g.edge({ v: e.from, w: e.to, name: `e${i}` }) as unknown as { points: { x: number; y: number }[] }
    const mid = v.points[Math.floor(v.points.length / 2)] ?? { x: 0, y: 0 }
    return { from: e.from, to: e.to, label: e.label ?? '', d: curve(v.points) ?? '', lx: mid.x, ly: mid.y }
  })
  // A group is drawn round its own members, with room for its name above
  // them, rather than trusting the cluster box dagre computes without one.
  const groups = (spec.groups ?? []).map((grp) => {
    const members = nodes.filter((n) => n.group === grp.id)
    const x0 = Math.min(...members.map((n) => n.x - n.w / 2)) - GROUP_PAD
    const x1 = Math.max(...members.map((n) => n.x + n.w / 2)) + GROUP_PAD
    const y0 = Math.min(...members.map((n) => n.y - n.h / 2)) - GROUP_PAD - GROUP_HEAD
    const y1 = Math.max(...members.map((n) => n.y + n.h / 2)) + GROUP_PAD
    return { id: grp.id, label: grp.label, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  })
  // Everything stays in dagre's frame; the drawing is translated once so that
  // a group's label, which can sit above the first rank, is not cut off.
  // Labels sit on curves that can run along the outside edge; count them in.
  const labelHalf = (e: { label: string }) => (e.label ? (labelW(e.label)) / 2 : 0)
  const minX = Math.min(0, ...groups.map((gr) => gr.x), ...edges.map((e) => e.lx - labelHalf(e))) - 8
  const minY = Math.min(0, ...groups.map((gr) => gr.y)) - 8
  const maxX = Math.max(...nodes.map((n) => n.x + n.w / 2), ...groups.map((gr) => gr.x + gr.w),
    ...edges.map((e) => e.lx + labelHalf(e)))
  const maxY = Math.max(...nodes.map((n) => n.y + n.h / 2), ...groups.map((gr) => gr.y + gr.h))
  return {
    nodes, edges, groups,
    origin: { x: -minX, y: -minY },
    width: maxX - minX + 16,
    height: maxY - minY + 16,
  }
}

const labelW = (label: string) => visibleLength(label) * 6 + 10

/** The theme, as concrete colours — read live, so both themes come for free. */
function palette() {
  const css = getComputedStyle(document.documentElement)
  const v = (n: string, f: string) => css.getPropertyValue(n).trim() || f
  const dark = document.documentElement.dataset.theme !== 'light'
  return {
    dark,
    ink: v('--paper', dark ? '#ececef' : '#1b1c20'),
    dim: v('--paper-dim', '#a3a6ae'),
    faint: v('--paper-faint', '#777b84'),
    card: dark ? v('--ink-750', '#222329') : v('--ink-950', '#ffffff'),
    cardLine: v('--ink-500', '#4b4f59'),
    panel: dark ? v('--ink-850', '#17181c') : v('--ink-850', '#f6f6f8'),
    panelLine: v('--ink-650', '#303239'),
    accent: v('--accent', '#7c85f2'),
    bg: dark ? v('--ink-900', '#131418') : v('--ink-950', '#ffffff'),
    hue: (name: string) => (name ? v(name, '#888') : ''),
  }
}

/* ------------------------------------------------------------------------ */

function Graph({ spec, laid, focus, picked, onHover, onPick, svgRef, zoomable }: {
  spec: FlowSpec
  laid: Laid
  focus: string
  picked: string
  onHover: (id: string) => void
  onPick: (id: string) => void
  svgRef?: React.Ref<SVGSVGElement>
  zoomable?: boolean
}) {
  const theme = useStore((s) => s.theme)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const c = useMemo(palette, [theme])
  const active = focus || picked
  const near = useMemo(() => {
    if (!active) return null
    const s = new Set([active])
    for (const e of spec.edges) {
      if (e.from === active) s.add(e.to)
      if (e.to === active) s.add(e.from)
    }
    return s
  }, [active, spec.edges])
  const lit = (e: { from: string; to: string }) => !!active && (e.from === active || e.to === active)
  const o = laid.origin

  return (
    <svg
      ref={svgRef}
      className={`flow-svg${zoomable ? ' zoomable' : ''}`}
      viewBox={`0 0 ${laid.width} ${laid.height}`}
      width={zoomable ? '100%' : laid.width}
      height={zoomable ? '100%' : laid.height}
      xmlns="http://www.w3.org/2000/svg"
      fontFamily={FONT}
      role="img"
      aria-label={spec.title ? plain(spec.title) : 'diagram'}
    >
      <defs>
        <marker id="fa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 1.5 L9 5 L0 8.5 z" fill={c.faint} />
        </marker>
        <marker id="fa-lit" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 1.5 L9 5 L0 8.5 z" fill={c.accent} />
        </marker>
      </defs>
      <g className="flow-viewport">
       <g transform={`translate(${o.x},${o.y})`}>
        {laid.groups.map((gr) => (
          <g key={gr.id} opacity={near ? 0.75 : 1}>
            <rect x={gr.x} y={gr.y} width={gr.w} height={gr.h} rx={12} fill={c.panel} stroke={c.panelLine} strokeWidth={1} />
            <text x={gr.x + 12} y={gr.y + 15} fontSize={10} fontWeight={600} letterSpacing="0.06em" fill={c.faint}>
              <SvgMath text={gr.label} size={10} />
            </text>
          </g>
        ))}
        <g>
          {laid.edges.map((e, i) => (
            <path
              key={i}
              d={e.d}
              fill="none"
              stroke={lit(e) ? c.accent : c.faint}
              strokeWidth={lit(e) ? 1.8 : 1.2}
              opacity={near && !lit(e) ? 0.18 : lit(e) ? 1 : 0.7}
              markerEnd={`url(#${lit(e) ? 'fa-lit' : 'fa'})`}
              className={lit(e) ? 'flow-edge lit' : 'flow-edge'}
            />
          ))}
        </g>
        {laid.edges.map((e, i) =>
          e.label ? (
            <g key={`l${i}`} opacity={near && !lit(e) ? 0.2 : 1}>
              <rect
                x={e.lx - labelW(e.label) / 2}
                y={e.ly - 8}
                width={labelW(e.label)}
                height={16}
                rx={8}
                fill={c.bg}
                stroke={c.panelLine}
                strokeWidth={0.75}
              />
              <text x={e.lx} y={e.ly + 3.5} textAnchor="middle" fontSize={10} fill={lit(e) ? c.ink : c.dim}>
                <SvgMath text={e.label} size={10} />
              </text>
            </g>
          ) : null,
        )}
        {laid.nodes.map((n) => {
          const kind = KINDS[n.kind ?? 'step']
          const hue = c.hue(kind.hue)
          const pill = n.kind === 'input' || n.kind === 'output'
          const on = n.id === active
          const dimmed = near && !near.has(n.id)
          return (
            <g
              key={n.id}
              className="flow-node"
              transform={`translate(${n.x - n.w / 2},${n.y - n.h / 2})`}
              opacity={dimmed ? 0.28 : 1}
              onMouseEnter={() => onHover(n.id)}
              onMouseLeave={() => onHover('')}
              onClick={(ev) => {
                ev.stopPropagation()
                onPick(n.id === picked ? '' : n.id)
              }}
              tabIndex={0}
              role="button"
              aria-label={`${plain(n.label)}${n.detail ? ` — ${plain(n.detail)}` : ''}`}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  onPick(n.id === picked ? '' : n.id)
                }
              }}
            >
              {/* A soft halo on the one in focus. */}
              {on && <rect x={-4} y={-4} width={n.w + 8} height={n.h + 8} rx={pill ? (n.h + 8) / 2 : 13} fill={c.accent} opacity={0.16} />}
              <rect
                width={n.w}
                height={n.h}
                rx={pill ? n.h / 2 : n.kind === 'decision' ? 4 : 9}
                fill={c.card}
                stroke={on ? c.accent : hue || c.cardLine}
                strokeWidth={on ? 1.6 : 1}
                strokeDasharray={n.kind === 'decision' ? '4 3' : undefined}
              />
              {hue && (
                <rect width={n.w} height={n.h} rx={pill ? n.h / 2 : n.kind === 'decision' ? 4 : 9} fill={hue} opacity={c.dark ? 0.16 : 0.09} />
              )}
              {/* A model is the thing doing the learning: a bar on its edge says so. */}
              {n.kind === 'model' && <rect x={0} y={7} width={3} height={n.h - 14} rx={1.5} fill={hue} />}
              {n.lines.map((l, i) => (
                <text
                  key={i}
                  x={n.w / 2}
                  y={n.h / 2 + (i - (n.lines.length - 1) / 2) * LINE_H + 4.5}
                  textAnchor="middle"
                  fontSize={12.5}
                  fontWeight={500}
                  fill={c.ink}
                >
                  <SvgMath text={l} size={12.5} />
                </text>
              ))}
            </g>
          )
        })}
       </g>
      </g>
    </svg>
  )
}

/* ------------------------------------------------------------------------ */

export function FlowDiagram({ source, live, onFix, onJumpPage }: {
  source: string
  live?: boolean
  onFix?: (error: string) => void
  onJumpPage?: (page: number) => void
}) {
  const parsed = useMemo(() => {
    if (live) return null
    try {
      const spec = parseSpec(source)
      return { spec, laid: layout(spec) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [source, live])
  const [hover, setHover] = useState('')
  const [picked, setPicked] = useState('')
  const [big, setBig] = useState(false)
  const svgRef = useRef<SVGSVGElement>(null)

  if (live || !parsed) {
    return (
      <div className="diagram is-live">
        <span className="spin" style={{ width: 10, height: 10 }} /> drawing the diagram…
      </div>
    )
  }
  if ('error' in parsed) {
    return (
      <div className="diagram is-error">
        <div className="diagram-err">
          Couldn't draw this diagram — the description the model wrote is not valid.
          <span className="diagram-err-detail">{parsed.error}</span>
        </div>
        {onFix && (
          <div className="diagram-bar">
            <button className="ask-act strong" onClick={() => onFix(parsed.error!)}>
              fix it
            </button>
          </div>
        )}
      </div>
    )
  }

  const { spec, laid } = parsed
  const node = spec.nodes.find((n) => n.id === picked)
  const kinds = [...new Set(spec.nodes.map((n) => n.kind ?? 'step'))]

  return (
    <div className="diagram flow" onClick={() => setPicked('')}>
      {spec.title && <div className="flow-title"><HtmlMath text={spec.title} /></div>}
      <div className="flow-canvas">
        <Graph spec={spec} laid={laid} focus={hover} picked={picked} onHover={setHover} onPick={setPicked} svgRef={svgRef} />
      </div>

      <div className="flow-foot" onClick={(e) => e.stopPropagation()}>
        {node ? (
          <div className="flow-card">
            <span className={`flow-kind k-${node.kind}`}>{KINDS[node.kind ?? 'step'].name}</span>
            <b><HtmlMath text={node.label} /></b>
            {node.detail && <span className="flow-detail"><HtmlMath text={node.detail} /></span>}
            {node.page && onJumpPage && (
              <button className="page-cite" onClick={() => onJumpPage(node.page! - 1)} title={`go to page ${node.page}`}>
                p{node.page}
              </button>
            )}
          </div>
        ) : (
          <div className="flow-legend">
            {kinds.map((k) => (
              <span key={k} className={`flow-kind k-${k}`}>{KINDS[k].name}</span>
            ))}
            <span className="flow-hint">hover to trace · click for details</span>
          </div>
        )}
      </div>

      <div className="diagram-tools" onClick={(e) => e.stopPropagation()}>
        <button onClick={() => setBig(true)} title="Expand — drag to pan, scroll to zoom">
          <Glyph d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" />
        </button>
        <button onClick={() => void exportSvg(svgRef.current, 'png', spec.title)} title="Download PNG">
          <Glyph d="M8 2.5v8m0 0L5 7.5m3 3 3-3M3 13.5h10" />
        </button>
        <button onClick={() => void exportSvg(svgRef.current, 'svg', spec.title)} title="Download SVG">
          <span className="diagram-tool-word">SVG</span>
        </button>
      </div>

      {big && <Zoomed spec={spec} laid={laid} onClose={() => setBig(false)} onJumpPage={onJumpPage} />}
    </div>
  )
}

function Zoomed({ spec, laid, onClose, onJumpPage }: {
  spec: FlowSpec
  laid: Laid
  onClose: () => void
  onJumpPage?: (page: number) => void
}) {
  const ref = useRef<SVGSVGElement>(null)
  const zb = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null)
  const [hover, setHover] = useState('')
  const [picked, setPicked] = useState('')

  useEffect(() => {
    const svg = ref.current
    if (!svg) return
    const vp = select(svg).select<SVGGElement>('g.flow-viewport')
    const z = zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.4, 4])
      .on('zoom', (ev) => vp.attr('transform', ev.transform.toString()))
    zb.current = z
    select(svg).call(z)
    return () => {
      select(svg).on('.zoom', null)
    }
  }, [])

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', esc, true)
    return () => window.removeEventListener('keydown', esc, true)
  }, [onClose])

  const node = spec.nodes.find((n) => n.id === picked)
  return createPortal(
    <div className="diagram-zoom" onClick={onClose} role="dialog" aria-label="Diagram">
      <div className="flow-zoom-body" onClick={(e) => e.stopPropagation()}>
        <div className="flow-zoom-head">
          <span className="flow-title">{spec.title && <HtmlMath text={spec.title} />}</span>
          <span className="flow-hint">drag to pan · scroll to zoom</span>
          <button
            className="ask-act"
            onClick={() => ref.current && zb.current && select(ref.current).transition().call(zb.current.transform, zoomIdentity)}
          >
            reset
          </button>
        </div>
        <div className="flow-zoom-canvas">
          <Graph spec={spec} laid={laid} focus={hover} picked={picked} onHover={setHover} onPick={setPicked} svgRef={ref} zoomable />
        </div>
        {node && (
          <div className="flow-card">
            <span className={`flow-kind k-${node.kind}`}>{KINDS[node.kind ?? 'step'].name}</span>
            <b><HtmlMath text={node.label} /></b>
            {node.detail && <span className="flow-detail"><HtmlMath text={node.detail} /></span>}
            {node.page && onJumpPage && (
              <button className="page-cite" onClick={() => { onJumpPage(node.page! - 1); onClose() }}>
                p{node.page}
              </button>
            )}
          </div>
        )}
      </div>
      <button className="diagram-zoom-x" onClick={onClose} aria-label="Close">
        ✕
      </button>
    </div>,
    document.body,
  )
}

function Glyph({ d }: { d: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}

async function exportSvg(el: SVGSVGElement | null, kind: 'svg' | 'png', title?: string) {
  if (!el) return
  const clone = el.cloneNode(true) as SVGSVGElement
  const vb = el.viewBox.baseVal
  clone.setAttribute('width', String(vb.width))
  clone.setAttribute('height', String(vb.height))
  const bg = getComputedStyle(document.body).backgroundColor || '#fff'
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  rect.setAttribute('width', '100%')
  rect.setAttribute('height', '100%')
  rect.setAttribute('fill', bg)
  clone.insertBefore(rect, clone.firstChild)
  const svg = new XMLSerializer().serializeToString(clone)
  const name = `${plain(title || 'diagram').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${kind}`
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  if (kind === 'svg') return save(blob, name)
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = vb.width * 2
    canvas.height = vb.height * 2
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
    const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
    if (png) save(png, name)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function save(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
