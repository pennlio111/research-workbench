import { useEffect, useMemo, useState } from 'react'
import type { Annotation } from '../../types'

/**
 * The links between passages of one paper, drawn.
 *
 * A comment that cites another passage in the same paper — an @-link to it, or
 * a link added with ⛓ link — is a thread through the paper, and a thread you
 * can only find by reading the comment is half a thread. So each one is a
 * curve down the right margin from the passage that cites to the one it
 * cites, ending in an arrow: hover lights it, a click goes to the other end.
 *
 * Drawn in the page stack's own coordinates, so it scrolls with the pages.
 */

type Pair = { from: Annotation; to: Annotation }

const MARK_IN_TEXT = /\]\(#\/paper\/[^)?\s]+\?(?:[^)\s]*&)?mark=([A-Za-z0-9_]+)/g

/** Every (citing, cited) pair of marks in this paper. */
export function internalLinks(marks: Annotation[]): Pair[] {
  const byId = new Map(marks.map((m) => [m.id, m]))
  const out: Pair[] = []
  const seen = new Set<string>()
  for (const m of marks) {
    const targets = new Set<string>()
    for (const hit of (m.comment || '').matchAll(MARK_IN_TEXT)) targets.add(hit[1])
    for (const r of m.refs ?? []) if (r.mark_id) targets.add(r.mark_id)
    for (const t of targets) {
      const to = byId.get(t)
      const key = `${m.id}>${t}`
      if (to && t !== m.id && !seen.has(key)) {
        seen.add(key)
        out.push({ from: m, to })
      }
    }
  }
  return out
}

/** Where a mark sits, in stack coordinates: the right edge of its page, at
 *  the height of its first line. */
function anchor(stack: HTMLElement, m: Annotation): { x: number; y: number } | null {
  const page = stack.querySelector<HTMLElement>(`.page[data-page="${m.page}"]`)
  if (!page) return null
  // A comment card the reader moved: the thread meets the card itself.
  const card = m.slip?.x !== undefined ? page.querySelector<HTMLElement>(`.note-slip[data-mark="${m.id}"]`) : null
  if (card) {
    const s = stack.getBoundingClientRect()
    const r = card.getBoundingClientRect()
    return { x: r.right - s.left + stack.scrollLeft + 2, y: r.top + r.height / 2 - s.top + stack.scrollTop }
  }
  const r = m.rects?.[0]
  const y = page.offsetTop + ((r ? r.y + r.h / 2 : 0.5) * page.offsetHeight)
  return { x: page.offsetLeft + page.offsetWidth + 4, y }
}

export default function MarkLinks({ stack, marks, zoom, active = null, onJump }: {
  stack: HTMLElement | null
  marks: Annotation[]
  zoom: number
  /** The mark whose note is open: its threads stay shown. */
  active?: string | null
  onJump: (m: Annotation) => void
}) {
  // Threads are hidden until wanted: those of the card under the pointer, or
  // of the mark whose note is open.
  const [over, setOver] = useState('')
  useEffect(() => {
    // Leaving a card lets its threads linger a moment, long enough to reach
    // one and click it.
    let t = 0
    const on = (e: Event) => {
      const id = String((e as CustomEvent).detail ?? '')
      window.clearTimeout(t)
      if (id) setOver(id)
      else t = window.setTimeout(() => setOver(''), 600)
    }
    window.addEventListener('wb:hover-mark', on)
    return () => {
      window.removeEventListener('wb:hover-mark', on)
      window.clearTimeout(t)
    }
  }, [])
  const pairs = useMemo(() => internalLinks(marks), [marks])
  const [paths, setPaths] = useState<{ key: string; d: string; to: Annotation; from: Annotation; tip: { x: number; y: number } }[]>([])
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [hot, setHot] = useState('')

  useEffect(() => {
    if (!stack || !pairs.length) {
      setPaths([])
      return
    }
    const draw = () => {
      const out = []
      for (const { from, to } of pairs) {
        const a = anchor(stack, from)
        const b = anchor(stack, to)
        if (!a || !b) continue
        // Bowed out into the margin, further for a longer reach, so threads
        // that cross pages stay clear of the ones within a page.
        const x = Math.max(a.x, b.x)
        // …but never past the edge of the column: the pages can fill it
        // nearly to the side, and a curve cut off there reads as broken.
        const room = Math.max(14, stack.scrollWidth - x - 8)
        const bow = Math.min(150, room, 28 + Math.abs(b.y - a.y) * 0.08)
        out.push({
          key: `${from.id}>${to.id}`, from, to, tip: b,
          d: `M${a.x},${a.y} C${x + bow},${a.y} ${x + bow},${b.y} ${b.x + 2},${b.y}`,
        })
      }
      setPaths(out)
      setSize({ w: stack.scrollWidth, h: stack.scrollHeight })
    }
    draw()
    // Pages settle a beat after a zoom, and when the window resizes.
    const t = window.setTimeout(draw, 300)
    const ro = new ResizeObserver(draw)
    ro.observe(stack)
    // A card being dragged: the threads follow it.
    let raf = 0
    const follow = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    window.addEventListener('wb:slip-move', follow)
    return () => {
      window.clearTimeout(t)
      ro.disconnect()
      window.removeEventListener('wb:slip-move', follow)
      cancelAnimationFrame(raf)
    }
  }, [stack, pairs, zoom])

  if (!paths.length) return null
  return (
    <svg className="mark-links" width={size.w} height={size.h} aria-hidden>
      <defs>
        <marker id="mark-link-tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" fill="var(--accent)" />
        </marker>
      </defs>
      {paths.filter((p) => hot === p.key || [over, active].some((id) => id && (id === p.from.id || id === p.to.id))).map((p) => (
        <g key={p.key} className={`mark-link${hot === p.key ? ' hot' : ''}`}
          onPointerEnter={() => setHot(p.key)} onPointerLeave={() => setHot('')}
          onClick={(e) => {
            e.stopPropagation()
            // Go to whichever end is further from where you are looking.
            const view = (stack?.scrollTop ?? 0) + (stack?.clientHeight ?? 0) / 2
            const a = anchor(stack!, p.from)
            onJump(a && Math.abs(a.y - view) > Math.abs(p.tip.y - view) ? p.from : p.to)
          }}>
          <title>{`${(p.from.comment || p.from.quote).slice(0, 60)}… → ${(p.to.comment || p.to.quote).slice(0, 60)}… — click to go to the other end`}</title>
          <path className="mark-link-hit" d={p.d} />
          <path className="mark-link-line" d={p.d} markerEnd="url(#mark-link-tip)" />
        </g>
      ))}
    </svg>
  )
}
