/**
 * Drawing in a note, with Excalidraw.
 *
 * The home-made block editor this replaces could only do boxes, arrows and a
 * pen on a fixed 2:1 sheet, and its saved view was a stretched copy of the
 * editor with clipped labels. Excalidraw brings what a drawing tool is
 * expected to have — an endless canvas you scroll and zoom, lines, shapes,
 * fills, colours, text — and renders the saved drawing as a clean SVG.
 *
 * Two things are kept beside the scene:
 *  - `outline`: the drawing in words (its boxes, what points to what, its
 *    text). It is what lets the app's model, and search, read a diagram.
 *  - the older `strokes / blocks / edges`, untouched, until the drawing is
 *    next saved — older drawings are converted to a scene when opened.
 *
 * Excalidraw is large, so it is loaded only when a drawing is opened or shown.
 */

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { DrawElement, Sketch } from '../../types'
import '@excalidraw/excalidraw/index.css'

// Served by the app (copied out of node_modules at build), not from a CDN.
;(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = '/excalidraw/'

const lib = () => import('@excalidraw/excalidraw')
const Excalidraw = lazy(() => lib().then((m) => ({ default: m.Excalidraw })))

/** The old editor's ink, named by CSS variable, as Excalidraw colours.
 *  Scenes are stored in light-theme colours — dark ink — and the dark theme
 *  inverts them for display, so "paper white" is stored as Excalidraw black. */
const INK: Record<string, string> = {
  'var(--hl-cyan)': '#1971c2', 'var(--hl-red)': '#e03131', 'var(--pen-yellow-line)': '#f08c00',
  'var(--pen-cyan-line)': '#1971c2', 'var(--pen-magenta-line)': '#c2255c', 'var(--pen-green-line)': '#2f9e44',
  'var(--paper)': '#1e1e1e',
}
const ink = (c?: string) => (c && (INK[c] ?? (c.startsWith('#') ? c : undefined))) || '#1e1e1e'
/** A clean, modern look: smooth lines (no hand-drawn wobble) and Nunito. */
const CLEAN = { roughness: 0, fontFamily: 6 }

/** Whether there is anything drawn. */
export const hasDrawing = (s?: Sketch): boolean =>
  Boolean(s && ((s.scene?.elements?.some((e) => !e.isDeleted) ?? false) ||
    (s.strokes?.length ?? 0) || (s.blocks?.length ?? 0)))

/**
 * An older drawing, as Excalidraw element skeletons. The old canvas was 2:1
 * in fractions; 1000 × 500 keeps its proportions.
 */
function legacySkeleton(s: Sketch): Record<string, unknown>[] {
  const W = 1000
  const H = 500
  const out: Record<string, unknown>[] = []
  for (const b of s.blocks ?? []) {
    out.push({
      type: b.shape === 'ellipse' ? 'ellipse' : b.shape === 'diamond' ? 'diamond' : 'rectangle',
      id: b.id, x: b.x * W, y: b.y * H, width: b.w * W, height: b.h * H,
      strokeColor: '#1e1e1e', backgroundColor: 'transparent', ...CLEAN,
      roundness: b.shape === 'rect' ? null : { type: 3 },
      ...(b.text ? { label: { text: b.text, fontSize: 18, fontFamily: 6 } } : {}),
    })
  }
  for (const e of s.edges ?? []) {
    const a = s.blocks?.find((b) => b.id === e.from)
    const z = s.blocks?.find((b) => b.id === e.to)
    if (!a || !z) continue
    // From the side facing the other box to the side facing back, along the
    // grid as the old editor drew it — not centre to centre through the labels.
    const px = (bx: typeof a, side: string): [number, number] => {
      const L = bx.x * W, T = bx.y * H, R = (bx.x + bx.w) * W, B = (bx.y + bx.h) * H
      return side === 'n' ? [(L + R) / 2, T] : side === 's' ? [(L + R) / 2, B] : side === 'w' ? [L, (T + B) / 2] : [R, (T + B) / 2]
    }
    const dx = (z.x + z.w / 2 - a.x - a.w / 2) * W
    const dy = (z.y + z.h / 2 - a.y - a.h / 2) * H
    const vertical = Math.abs(dy) >= Math.abs(dx)
    const s1 = e.fromSide ?? (vertical ? (dy > 0 ? 's' : 'n') : dx > 0 ? 'e' : 'w')
    const s2 = e.toSide ?? (vertical ? (dy > 0 ? 'n' : 's') : dx > 0 ? 'w' : 'e')
    const [x1, y1] = px(a, s1)
    const [x2, y2] = px(z, s2)
    const ex = x2 - x1
    const ey = y2 - y1
    const up = s1 === 'n' || s1 === 's'
    const points: [number, number][] = e.route === 'straight' || e.route === 'curve'
      ? [[0, 0], [ex, ey]]
      : up ? [[0, 0], [0, ey / 2], [ex, ey / 2], [ex, ey]] : [[0, 0], [ex / 2, 0], [ex / 2, ey], [ex, ey]]
    out.push({
      type: 'arrow', x: x1, y: y1, width: ex, height: ey, points,
      strokeColor: '#495057', ...CLEAN, start: { id: e.from }, end: { id: e.to },
      ...(e.label ? { label: { text: e.label, fontFamily: 6 } } : {}),
    })
  }
  for (const st of s.strokes ?? []) {
    if (st.d.length < 4) continue
    const x0 = st.d[0] * W
    const y0 = st.d[1] * H
    const points: [number, number][] = []
    for (let i = 0; i + 1 < st.d.length; i += 2) points.push([st.d[i] * W - x0, st.d[i + 1] * H - y0])
    out.push({ type: 'line', x: x0, y: y0, points, strokeColor: ink(st.color), strokeWidth: 2, roughness: 0 })
  }
  return out
}

async function elementsOf(s: Sketch): Promise<{ elements: DrawElement[]; files?: Record<string, unknown> }> {
  if (s.scene?.elements) return { elements: s.scene.elements, files: s.scene.files }
  const m = await lib()
  const skel = legacySkeleton(s)
  if (!skel.length) return { elements: [] }
  // The skeleton API's own types are stricter than this hand-built list.
  const conv = m.convertToExcalidrawElements as unknown as (x: unknown[]) => DrawElement[]
  return { elements: conv(skel) }
}

/**
 * The drawing in words, for the model and for search: what is boxed, what
 * points to what (and what the arrow says), and any free text. Freehand ink
 * cannot be put into words, so it is only counted.
 */
export function outlineOf(elements: DrawElement[]): string {
  const live = elements.filter((e) => !e.isDeleted)
  const byId = new Map(live.map((e) => [e.id, e]))
  const textOf = (el?: DrawElement): string => {
    if (!el) return ''
    if (el.type === 'text') return String(el.text ?? '').replace(/\s+/g, ' ').trim()
    const bound = el.boundElements?.find((b) => b.type === 'text')
    return bound ? textOf(byId.get(bound.id)) : ''
  }
  const name = (el?: DrawElement) => textOf(el) || (el ? `a ${el.type}` : 'nothing')
  const shapes = live.filter((e) => ['rectangle', 'ellipse', 'diamond'].includes(e.type))
  const arrows = live.filter((e) => e.type === 'arrow')
  const loose = live.filter((e) => e.type === 'text' && !e.containerId)
  const ink = live.filter((e) => e.type === 'freedraw' || e.type === 'line').length

  const lines: string[] = []
  const named = shapes.map(textOf).filter(Boolean)
  if (named.length) lines.push(`Boxes: ${named.join('; ')}`)
  const unnamed = shapes.length - named.length
  if (unnamed) lines.push(`${unnamed} unlabelled shape${unnamed > 1 ? 's' : ''}`)
  for (const a of arrows) {
    const from = a.startBinding ? name(byId.get(a.startBinding.elementId)) : 'loose end'
    const to = a.endBinding ? name(byId.get(a.endBinding.elementId)) : 'loose end'
    const says = textOf(a)
    lines.push(`${from} → ${to}${says ? ` (${says})` : ''}`)
  }
  for (const t of loose) {
    const words = textOf(t)
    if (words) lines.push(`Text: ${words}`)
  }
  if (ink) lines.push(`${ink} freehand line${ink > 1 ? 's' : ''}`)
  return lines.join('\n')
}

/** The outline, kept in the note's own text as a hidden comment — so whatever
 *  reads the note (the model, search, the CLI) reads the drawing too. */
const OUTLINE = /\n*<!-- drawing\n[\s\S]*?\n-->\s*$/
export const withoutOutline = (body: string) => body.replace(OUTLINE, '')
export const withOutline = (body: string, s?: Sketch) => {
  const clean = withoutOutline(body).trimEnd()
  const o = s && hasDrawing(s) ? (s.outline ?? '').trim() : ''
  return o ? `${clean}\n\n<!-- drawing\n${o.replace(/-->/g, '—>')}\n-->\n` : clean
}

/** The editor: Excalidraw, dark, filling its box. */
export function DrawingEditor({ value, onChange }: { value: Sketch; onChange: (s: Sketch) => void }) {
  const [start, setStart] = useState<{ elements: DrawElement[]; files?: Record<string, unknown> } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const sent = useRef('')

  useEffect(() => {
    let live = true
    void elementsOf(value).then((d) => live && setStart(d))
    return () => {
      live = false
    }
    // Read once: the scene then lives in Excalidraw, and flows back by onChange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const change = (elements: readonly unknown[], _app: unknown, files: unknown) => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      const els = (elements as DrawElement[]).filter((e) => !e.isDeleted)
      const key = els.map((e) => `${e.id}:${String(e.version ?? '')}`).join(',')
      if (key === sent.current) return
      sent.current = key
      onChange({ scene: { elements: els, files: files as Record<string, unknown> }, outline: outlineOf(els) })
    }, 250)
  }

  return (
    <div className="drawing-editor">
      {start ? (
        <Suspense fallback={<div className="drawing-wait">loading the drawing tools…</div>}>
          <Excalidraw
            theme="dark"
            initialData={{
              elements: start.elements as never,
              files: start.files as never,
              appState: { viewBackgroundColor: '#ffffff', currentItemRoughness: 0, currentItemFontFamily: 6, currentItemRoundness: 'round' } as never,
              scrollToContent: true,
            }}
            onChange={change}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: true, toggleTheme: false } }}
          />
        </Suspense>
      ) : (
        <div className="drawing-wait">loading the drawing tools…</div>
      )}
    </div>
  )
}

/** A saved drawing, shown as a picture: Excalidraw's SVG, fitted to the width. */
/** `light`: drawn in its own colours on a light page (a note's paper), not
 *  inverted for the dark app. */
export function DrawingView({ value, onOpen, light = false }: { value: Sketch; onOpen?: () => void; light?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const key = useMemo(() => JSON.stringify(value.scene?.elements?.map((e) => [e.id, e.version]) ?? value), [value])
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const m = await lib()
        const { elements, files } = await elementsOf(value)
        if (!live || !box.current) return
        const svg = await m.exportToSvg({
          elements: elements as never,
          files: (files ?? null) as never,
          appState: { exportBackground: false, exportWithDarkMode: !light, viewBackgroundColor: 'transparent' } as never,
          exportPadding: 16,
        })
        if (!live || !box.current) return
        svg.removeAttribute('width')
        svg.removeAttribute('height')
        svg.classList.add('drawing-svg')
        box.current.replaceChildren(svg)
      } catch {
        if (live) setFailed(true)
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, light])

  return (
    <div className={`drawing-view${onOpen ? ' openable' : ''}${light ? ' light' : ''}`} onClick={onOpen} title={onOpen ? 'Open the drawing' : undefined}>
      {failed ? <span className="faint tiny">This drawing could not be shown.</span> : <div ref={box} className="drawing-svg-box" />}
    </div>
  )
}
