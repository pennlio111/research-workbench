import { linkHorizontal } from 'd3-shape'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { isFront, type Annotation, type DocLink, type FrontRole, type PopFocus, type Rect, type SearchHit } from '../../types'
import { inkPath, nearStroke, simplify } from './ink'
import { renderScale, TextLayer, type PdfDoc, type PdfPage } from './pdfDoc'
import { BOOKMARK_BOX, ERASER_RADIUS, grabsPointer, isBoxTool, isInkTool, type Tool } from './tools'

/** A stroke this wide was laid down with the brush, not the pencil — the two
 *  tools are separated by a factor of four, so width alone tells them apart and
 *  the schema stays a single `ink` kind. */
export const isBroad = (w: number) => w >= 0.006

/* --- the read's notes on the abstract ---------------------------------------
   Not slips: a sentence in the margin for every note turned the abstract's
   margin into a second abstract. Each note is a small marker — a glyph and one
   word — tied to its words by a thin curve, and the note itself opens in a
   card when the marker is pointed at, and stays open when it is clicked. */

const FRONT_GLYPH: Record<FrontRole, string> = { claim: '◆', dig: '⇄', challenge: '?' }
const FRONT_WORD: Record<FrontRole, string> = { claim: 'Claim', dig: 'Compare', challenge: 'Challenge' }
/** A note of yours marked as a claim, a challenge or a comparison — pinned in
 *  the margin like the AI's, in the same colours, under your own number. */
type YourRole = FrontRole | 'example'
const YOUR_GLYPH: Record<YourRole, string> = { ...FRONT_GLYPH, example: '▤' }
const YOUR_WORD: Record<YourRole, string> = { ...FRONT_WORD, example: 'Example' }
const yourRole = (m: Annotation): YourRole | null =>
  (m.origin !== 'ai' && (isFront(m.role) || m.role === 'example') ? (m.role as YourRole) : null)
const PIN_H = 18
const PIN_GAP = 5
const CARD_W = 250
/** "FooEnv: An Open-Ended…" is FooEnv. */
const shortTitle = (t: string) => {
  const head = t.split(':')[0].trim()
  return head.length <= 34 ? head : `${head.slice(0, 32).trimEnd()}…`
}
const leader = linkHorizontal<unknown, [number, number]>()
  .source((d) => (d as { s: [number, number] }).s)
  .target((d) => (d as { t: [number, number] }).t)

function FrontMarkers({
  marks,
  w,
  h,
  blockRight,
  activeMark,
  onHover,
  onOpenRef,
  onRemove,
}: {
  marks: Annotation[]
  w: number
  h: number
  blockRight: number | null
  activeMark: string | null
  onHover: (id: string | null) => void
  onOpenRef?: (paperId: string) => void
  /** Take the AI's note off the paper (⌘Z brings it back). */
  onRemove?: (id: string) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  const edge = (blockRight ?? BLOCK_FALLBACK) * w
  const room = w - edge - 12
  const compact = room < 78
  let next = 0
  const placed = [...marks]
    .map((m) => {
      const rs = m.rects ?? []
      const last = rs[rs.length - 1] ?? { x: 0, y: 0, w: 0, h: 0 }
      return { m, y: anchorY(m), end: [(last.x + last.w) * w, (last.y + last.h / 2) * h] as [number, number] }
    })
    .sort((a, b) => a.y - b.y)
    .map((it) => {
      const top = Math.min(Math.max(it.end[1] - PIN_H / 2, next), h - PIN_H)
      next = top + PIN_H + PIN_GAP
      return { ...it, top }
    })
  const left = Math.min(edge + 10, w - (compact ? 24 : 92))
  const open = pinned ?? hover
  return (
    <div className="front-layer">
      <svg className="front-leaders" width={w} height={h}>
        {placed.map(({ m, end, top }) => (
          <path
            key={m.id}
            className={`front-leader front-${m.role}${open === m.id || activeMark === m.id ? ' hot' : ''}`}
            d={leader({ s: [Math.max(end[0], edge - 4) + 3, end[1]], t: [left, top + PIN_H / 2] } as never) ?? ''}
          />
        ))}
      </svg>
      {placed.map(({ m, top }) => {
        const role = m.role as FrontRole
        // Notes written before `refs` keep the comparison in their text.
        const [note, legacy] = m.comment.split('\nCompare: ')
        const refs = m.refs?.length
          ? m.refs
          : (legacy ?? '').split(';').map((t) => ({ title: t.trim(), paper_id: '' })).filter((r) => r.title)
        const below = top < h - 170
        return (
          <div key={m.id}>
            <button
              type="button"
              className={`front-pin front-${role}${open === m.id ? ' on' : ''}${compact ? ' compact' : ''}`}
              style={{ top, left }}
              onMouseEnter={() => {
                setHover(m.id)
                onHover(m.id)
              }}
              onMouseLeave={() => {
                setHover(null)
                onHover(null)
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                setPinned((cur) => (cur === m.id ? null : m.id))
              }}
              aria-expanded={open === m.id}
            >
              <span className="front-glyph">{FRONT_GLYPH[role]}</span>
              {!compact && <span className="front-word">{FRONT_WORD[role]}</span>}
            </button>
            {open === m.id && (
              <div
                className={`front-card front-${role}`}
                style={{
                  left: Math.max(8, Math.min(left - 140, w - CARD_W - 8)),
                  ...(below ? { top: top + PIN_H + 6 } : { bottom: h - top + 6 }),
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onMouseEnter={() => setHover(m.id)}
                onMouseLeave={() => setHover(null)}
              >
                <div className="front-card-kind">
                  <span className="front-dot" />
                  {FRONT_LABEL[role].replace(':', '')}
                  {onRemove && (
                    <button type="button" className="front-card-rm"
                      onClick={() => {
                        setPinned(null)
                        setHover(null)
                        onHover(null)
                        onRemove(m.id)
                      }}
                      title="Remove this AI note from the paper (⌘Z to bring it back)">
                      remove
                    </button>
                  )}
                  {pinned === m.id && (
                    <button type="button" className="front-card-x" onClick={() => setPinned(null)} aria-label="close">
                      ×
                    </button>
                  )}
                </div>
                <div className="front-card-note">{note}</div>
                {refs.length > 0 && (
                  <div className="front-card-refs">
                    {refs.map((r) =>
                      r.paper_id && onOpenRef ? (
                        <button
                          key={r.title}
                          type="button"
                          className="front-ref"
                          onClick={() => onOpenRef(r.paper_id)}
                          title={`Open ${r.title} beside this paper`}
                        >
                          <span className="front-ref-glyph">⇄</span>
                          {shortTitle(r.title)}
                        </button>
                      ) : (
                        <span key={r.title} className="front-ref off" title="not in your library">
                          {shortTitle(r.title)}
                        </span>
                      ),
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** How each abstract note introduces itself in the margin and the panel. */
export const FRONT_LABEL: Record<FrontRole, string> = {
  claim: 'Claim:',
  dig: 'Dig deeper:',
  challenge: 'Challenge:',
}

/* --- notes in the margin ---------------------------------------------------
   A mark says *this matters*; the note written on it says *why*. The why used
   to live only inside the bubble — one click away, and invisible until you
   went looking — so a page of highlights gave no clue which of them you had
   actually thought about. Reading back through a paper meant opening marks to
   find out.

   So the note comes out onto the paper, in the margin beside its mark, which is
   where it would have been written on a printed copy. One line of it while
   reading, the whole of it on hover. */

/** Breathing room between a slip and the edge of the sheet, in px. */
const SLIP_GUTTER = 6
/** A folded comment: a pin of one line, the same as the AI's — a glyph and
 *  a few words — opened into the whole note by pointing at it. Kept in step
 *  with `.note-slip` in app.css. */
const SLIP_H = 18
const SLIP_GAP = 3
/** Below this a slip holds no readable words, so a tight page gets a slip that
 *  reaches back over the text rather than a sliver that says nothing. */
const SLIP_MIN_W = 96
/** Used until the text layer has been measured, and for pages with too little
 *  text to measure — roughly the margin of an ordinary preprint. */
const BLOCK_FALLBACK = 0.87

/**
 * The right-hand edge of the paper's own text block, as a fraction of the page
 * width.
 *
 * Where the margin starts belongs to the paper, not to the app: a wide-margined
 * preprint has room for a real sentence, a tight two-column page has room for a
 * few words, and measuring rather than guessing gets both right with nothing to
 * configure.
 *
 * The 98th percentile rather than the maximum, because one full-bleed table or
 * one rotated arXiv stamp should not be allowed to declare that the page has no
 * margin at all.
 */
function measureBlockRight(host: HTMLElement): number | null {
  const box = host.getBoundingClientRect()
  if (!box.width) return null
  const rights: number[] = []
  for (const el of Array.from(host.querySelectorAll('span'))) {
    const r = el.getBoundingClientRect()
    // `.markedContent` wrappers are `display: contents` and measure as nothing.
    if (r.width < 1) continue
    rights.push((r.right - box.left) / box.width)
  }
  if (rights.length < 8) return null
  rights.sort((a, b) => a - b)
  const q = rights[Math.min(rights.length - 1, Math.floor(0.98 * rights.length))]
  return Math.min(Math.max(q, 0.5), 0.95)
}

/** Where a mark begins, as a fraction down the page — what a note about it
 *  lines up with. Ink is stored as page-normalised points, text marks as one
 *  rect per covered line, so both answer the same question. */
function anchorY(m: Annotation): number {
  let top = Infinity
  if (m.kind === 'ink') {
    for (const stroke of m.strokes ?? []) {
      for (let i = 1; i < stroke.length; i += 2) top = Math.min(top, stroke[i])
    }
  } else {
    for (const r of m.rects ?? []) top = Math.min(top, r.y)
  }
  return Number.isFinite(top) ? top : 0
}

/**
 * Lay the slips out down the margin, in page pixels — a mark's own note and
 * the linked notes holding it alike, since both are words about a place and
 * both want the same stretch of margin.
 *
 * A slip wants to sit level with its mark and cannot always have that: two
 * highlights three lines apart would put two slips on top of each other. So
 * they are placed top-down and each one is pushed just far enough below the
 * last to clear it — the order down the margin always matches the order down
 * the page, which is the property that makes the column readable. The sort is
 * stable, so a mark's own note sits above the linked notes that hold it.
 */
function marginSlips<T extends { y: number }>(items: T[], w: number, h: number, blockRight: number | null) {
  if (items.length === 0) return []
  const width = Math.max(Math.round((1 - (blockRight ?? BLOCK_FALLBACK)) * w) - SLIP_GUTTER * 2, SLIP_MIN_W)
  const floor = Math.max(h - SLIP_H, 0)
  let next = 0
  return [...items]
    .sort((a, b) => a.y - b.y)
    .map((it) => {
      const top = Math.min(Math.max(it.y * h, next), floor)
      next = top + SLIP_H + SLIP_GAP
      return { ...it, top, width }
    })
}

/**
 * A linked note, written in the margin beside one of its passages.
 *
 * Built by the reader and bucketed by page, and a slip keeps its identity
 * until something about it changes — so linking a passage on page 4 costs page
 * 4 a render and leaves the other pages alone.
 */
export interface LinkSlip {
  page: number
  /** The passage: the mark this slip sits beside. */
  mark: string
  note: string
  title: string
  /** Which of the note's passages in this paper this is, in reading order. */
  n: number
  of: number
  /** The note is the one in hand. */
  on: boolean
}

interface Props {
  doc: PdfDoc | null
  index: number
  /** Natural page size in PDF points, for reserving layout before render. */
  size: { w: number; h: number }
  zoom: number
  tool: Tool
  inkWidth: number
  inkColor: string
  marks: Annotation[]
  /** Strokes drawn but not yet committed — the ink still being written. */
  draft: number[][]
  activeMark: string | null
  hits: SearchHit[]
  activeHit: SearchHit | null
  links: DocLink[]
  /** Reveal every cross-reference at once, rather than only on hover. */
  showLinks: boolean
  /** Where a followed link just landed on this page: the entry there is lit
   *  for a moment, so the reader can see which one the link meant. */
  landing?: Landing | null
  onFollowLink: (link: DocLink) => void
  onStroke: (page: number, pts: number[]) => void
  onRegion: (page: number, rect: Rect) => void
  /** Where a text box was asked for, in page fractions. */
  onText: (page: number, x: number, y: number) => void
  onErase: (ids: string[]) => void
  onPickMark: (id: string | null, focus?: PopFocus) => void
  /** The mark editor, when this page owns the active mark. */
  overlay?: ReactNode
  /** Only on the first page: your take, stamped on the cover. */
  cover?: ReactNode
  /** Linked notes holding a passage on this page, to be written in its margin. */
  linkSlips?: LinkSlip[]
  /** A linked note's slip was clicked: pick the note up. */
  onPickLink?: (note: string, mark: string) => void
  /** A comment card dragged to a new place on the page (fractions of the
   *  page, its top-left), or null to put it back in the margin. */
  onMoveSlip?: (markId: string, at: { x: number; y: number } | null) => void
  /** Hold another paper beside this one — where an abstract note's comparison goes. */
  onOpenBeside?: (paperId: string) => void
  /**
   * What "near the viewport" is measured against.
   *
   * The main stack fills the window, so the window is the right answer and the
   * default. A page held in a short docked pane is not: measured against the
   * window, every page in the pane's scroll range reads as near, and a 40-page
   * paper tries to hold 40 bitmaps in a strip 300px tall. Passing the pane's
   * own scrollport puts the budget back in proportion to what is visible.
   */
  scrollRoot?: Element | null
  /** How far outside the root a page still renders. Bigger buys scrolling that
   *  never shows a blank page, at the cost of memory. */
  rootMargin?: string
  /**
   * Render before the observer has had a chance to speak.
   *
   * The observer fires a frame after mount, so without a guess the paper opens
   * blank and then fills in. The right guess is "the pages we are about to be
   * looking at", which for the main stack is the front of the document and for
   * a pane opened at page 20 is emphatically not.
   */
  eager?: boolean
}

function PageView({
  doc, index, size, zoom, tool, inkWidth, inkColor, marks, draft, activeMark,
  hits, activeHit, links, showLinks, landing = null, onFollowLink,
  onStroke, onRegion, onText, onErase, onPickMark, overlay, cover, linkSlips = NO_SLIPS, onPickLink, onOpenBeside, onMoveSlip,
  scrollRoot = null, rootMargin = '1400px 0px', eager = index < 2,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<PdfPage | null>(null)
  const taskRef = useRef<{ cancel: () => void; promise: Promise<void> } | null>(null)
  const layerRef = useRef<InstanceType<typeof TextLayer> | null>(null)
  const runRef = useRef(0)
  const buildingRef = useRef<InstanceType<typeof TextLayer> | null>(null)

  const [near, setNear] = useState(eager)
  const erasedRef = useRef<Set<string>>(new Set())
  /** Where this paper's own text block ends, so a note can be put beside it
   *  rather than on top of it. Null until the text layer has been built once. */
  const [blockRight, setBlockRight] = useState<number | null>(null)
  /** The slip the pointer is over: its mark lights up, so a page carrying
   *  several notes still answers "which one is this about?". */
  const [hoverNote, setHoverNote] = useState<string | null>(null)

  // The stroke being drawn lives in a ref and is painted straight onto its
  // <path>, never through state. Two reasons, and both are correctness before
  // they are speed: pointermove events that arrive in one task would read the
  // same stale state and silently drop every sample but the last, and routing
  // 120 samples a second through a re-render of the whole page makes the ink
  // lag behind the pen.
  const livePts = useRef<number[] | null>(null)
  const livePath = useRef<SVGPathElement>(null)
  const [drawing, setDrawing] = useState(false)
  const [hoverLink, setHoverLink] = useState(-1)

  // The region rectangle is held the same way and for the same reason.
  const boxAnchor = useRef<{ x: number; y: number } | null>(null)
  const boxRect = useRef<Rect | null>(null)
  const boxEl = useRef<HTMLDivElement>(null)
  const [boxing, setBoxing] = useState(false)

  const aspect = size.h / size.w
  const w = Math.round(size.w * zoom)
  const h = Math.round(size.h * zoom)
  /** Ink is drawn in a 1000-wide viewBox whose height carries the page's own
   *  proportions, so x and y scale by the same factor and a stroke keeps its
   *  round nib instead of being squashed into an ellipse. */
  const sy = 1000 * aspect

  // Only pages in or near the viewport hold a bitmap. A 30-page paper at 3×
  // zoom would otherwise sit on hundreds of megabytes of canvas.
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), {
      root: scrollRoot,
      rootMargin,
    })
    io.observe(el)
    return () => io.disconnect()
  }, [scrollRoot, rootMargin])

  useEffect(() => {
    if (!near || !doc) return
    // Every await below is a chance for a newer zoom to overtake this run. A
    // token makes "am I still the current attempt?" answerable at each of them,
    // which matters most for the text layer: publishing a half-built one leaves
    // the page with no selectable text at all, and no later run will rebuild it
    // because one already appears to exist.
    const myRun = ++runRef.current
    const superseded = () => myRun !== runRef.current

    ;(async () => {
      const page = pageRef.current ?? (pageRef.current = await doc.getPage(index + 1))
      if (superseded()) return
      const viewport = page.getViewport({ scale: zoom })

      const canvas = canvasRef.current
      if (canvas) {
        // Render at device resolution for the *current* zoom: this is what
        // keeps the page vector-sharp instead of an upscaled bitmap.
        const rv = page.getViewport({ scale: renderScale(zoom, size.w, size.h) })
        taskRef.current?.cancel()
        canvas.width = Math.max(1, Math.floor(rv.width))
        canvas.height = Math.max(1, Math.floor(rv.height))
        const task = page.render({ canvas, viewport: rv })
        taskRef.current = task as unknown as typeof taskRef.current
        try {
          await task.promise
        } catch {
          return // superseded by a newer zoom, or the page went away
        }
      }
      if (superseded()) return

      const host = textRef.current
      if (!host) return
      if (layerRef.current) {
        // Re-laying out the existing spans beats re-streaming the text content:
        // zoom stays smooth and any live selection survives the change.
        layerRef.current.update({ viewport })
        return
      }
      // A layer renders straight into the host, so an overtaken one has to be
      // stopped before a new one starts writing into the same node — otherwise
      // two runs interleave their spans and selection returns doubled text.
      buildingRef.current?.cancel()
      host.replaceChildren()
      const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: host, viewport })
      buildingRef.current = layer
      await layer.render()
      if (superseded()) {
        layer.cancel()
        return
      }
      buildingRef.current = null
      // Published only now: a half-built layer left in this ref would be
      // `update()`d by every later run and never rebuilt, and the page would
      // have no selectable text for the rest of the session.
      layerRef.current = layer
      // The margin is a property of the paper, so it is read off the paper —
      // once, here, where the spans have just been laid out. The answer is a
      // fraction of the page width and so survives every later zoom.
      setBlockRight(measureBlockRight(host))
    })().catch(() => {})
  }, [doc, index, near, zoom, size.w, size.h])

  // Scrolled well away: give the memory back.
  useEffect(() => {
    if (near) return
    runRef.current++
    buildingRef.current?.cancel()
    buildingRef.current = null
    taskRef.current?.cancel()
    taskRef.current = null
    const c = canvasRef.current
    if (c) {
      c.width = 0
      c.height = 0
    }
    layerRef.current?.cancel()
    layerRef.current = null
    textRef.current?.replaceChildren()
  }, [near])

  useEffect(
    () => () => {
      runRef.current++
      taskRef.current?.cancel()
      buildingRef.current?.cancel()
      layerRef.current?.cancel()
      pageRef.current?.cleanup()
    },
    [],
  )

  // ---- pointer geometry ---------------------------------------------------

  const norm = useCallback((cx: number, cy: number) => {
    const r = rootRef.current!.getBoundingClientRect()
    return { x: (cx - r.left) / r.width, y: (cy - r.top) / r.height }
  }, [])

  /** Topmost mark under a point — ink by proximity to the stroke, everything
   *  else by its rects. Reverse order so the most recent mark wins, which is
   *  what "on top" means visually. */
  const markAt = useCallback(
    (x: number, y: number, pad: number): Annotation | null => {
      for (let i = marks.length - 1; i >= 0; i--) {
        const m = marks[i]
        if (m.kind === 'ink') {
          if (nearStroke(m.strokes ?? [], x, y, (m.width ?? 0.004) / 2 + pad)) return m
        } else if (
          (m.rects ?? []).some((r) => x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad)
        ) {
          return m
        }
      }
      return null
    },
    [marks],
  )

  /** The cross-reference under a point, if any.
   *
   *  Links are hit-tested rather than made into real elements on top of the
   *  text: an anchor over a citation would swallow the pointerdown and you
   *  could no longer start a selection on the sentence containing it. Reading
   *  comes first; following a reference is one click either way. */
  const linkAt = useCallback(
    (x: number, y: number): number => {
      const pad = 0.0015
      for (let i = 0; i < links.length; i++) {
        const r = links[i].rect
        if (x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad) return i
      }
      return -1
    },
    [links],
  )

  const eraseAt = useCallback(
    (x: number, y: number) => {
      const hit = markAt(x, y, ERASER_RADIUS)
      if (hit && !erasedRef.current.has(hit.id)) {
        erasedRef.current.add(hit.id)
        onErase([hit.id])
      }
    },
    [markAt, onErase],
  )

  /** A plain click with nothing selected means "pick the mark under here" —
   *  which is how a mark stays clickable while the text layer above it keeps
   *  full run of selection. */
  const onClick = (e: React.MouseEvent) => {
    if (grabsPointer(tool)) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    const p = norm(e.clientX, e.clientY)
    // A reference wins over a mark underneath it: it is the smaller, more
    // deliberate target, and the rest of a highlight is still clickable.
    const li = linkAt(p.x, p.y)
    if (li >= 0) {
      onFollowLink(links[li])
      return
    }
    const hit = markAt(p.x, p.y, 0.005)
    onPickMark(hit ? hit.id : null)
  }

  const onHover = (e: React.PointerEvent) => {
    if (grabsPointer(tool)) {
      if (hoverLink !== -1) setHoverLink(-1)
      return
    }
    const p = norm(e.clientX, e.clientY)
    const i = linkAt(p.x, p.y)
    if (i !== hoverLink) setHoverLink(i)
  }

  // ---- drawing ------------------------------------------------------------

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const p = norm(e.clientX, e.clientY)
    // Capture is a convenience — it keeps a stroke alive when the pen wanders
    // off the page edge. It is not allowed to be a precondition: if the browser
    // refuses it, the gesture must still start.
    try {
      ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    } catch {
      /* no active pointer with this id */
    }
    if (tool === 'text') {
      onText(index, p.x, p.y)
    } else if (isBoxTool(tool)) {
      boxAnchor.current = { x: p.x, y: p.y }
      boxRect.current = { x: p.x, y: p.y, w: 0, h: 0 }
      setBoxing(true)
    } else if (isInkTool(tool)) {
      livePts.current = [p.x, p.y]
      setDrawing(true)
    } else if (tool === 'eraser') {
      erasedRef.current = new Set()
      eraseAt(p.x, p.y)
    }
  }

  const move = (e: React.PointerEvent) => {
    if (isBoxTool(tool) && boxAnchor.current) {
      const a = boxAnchor.current
      const p = norm(e.clientX, e.clientY)
      const r = {
        x: Math.min(a.x, p.x),
        y: Math.min(a.y, p.y),
        w: Math.abs(p.x - a.x),
        h: Math.abs(p.y - a.y),
      }
      boxRect.current = r
      const el = boxEl.current
      if (el) {
        el.style.left = `${r.x * 100}%`
        el.style.top = `${r.y * 100}%`
        el.style.width = `${r.w * 100}%`
        el.style.height = `${r.h * 100}%`
      }
      return
    }
    if (isInkTool(tool) && livePts.current) {
      // Coalesced events carry the samples the browser batched between frames;
      // without them a fast stroke is a polygon. The list can legitimately come
      // back empty (synthetic events, and some input paths), and treating empty
      // as "nothing to draw" silently drops every sample — fall back to the
      // event itself rather than to nothing.
      const native = e.nativeEvent as PointerEvent
      const coalesced = native.getCoalescedEvents?.()
      const batch = coalesced && coalesced.length > 0 ? coalesced : [native]
      for (const ev of batch) {
        const p = norm(ev.clientX, ev.clientY)
        livePts.current.push(p.x, p.y)
      }
      livePath.current?.setAttribute('d', inkPath(livePts.current, 1000, sy))
      return
    }
    if (tool === 'eraser' && e.buttons === 1) {
      const p = norm(e.clientX, e.clientY)
      eraseAt(p.x, p.y)
    }
  }

  const up = (e: React.PointerEvent) => {
    try {
      ;(e.currentTarget as Element).releasePointerCapture(e.pointerId)
    } catch {
      /* already released */
    }
    if (isBoxTool(tool) && boxAnchor.current) {
      const r = boxRect.current
      boxAnchor.current = null
      boxRect.current = null
      setBoxing(false)
      if (r && r.w > 0.012 && r.h > 0.008) onRegion(index, r)
      return
    }
    if (isInkTool(tool) && livePts.current) {
      const done = livePts.current
      livePts.current = null
      livePath.current?.setAttribute('d', '')
      setDrawing(false)
      if (done.length >= 2) onStroke(index, simplify(done))
      return
    }
    if (tool === 'eraser') erasedRef.current = new Set()
  }

  // ---- paint --------------------------------------------------------------

  /** The address under the pointer, when there is one. A cross-reference lands
   *  somewhere you can see and come back from; a web address takes the reader
   *  out of the app entirely, so it says where it goes before it is clicked. */
  const under = hoverLink >= 0 ? links[hoverLink] : undefined
  const dest = under && under.kind === 'uri' && under.url ? under : null

  const inkMarks = marks.filter((m) => m.kind === 'ink')
  const flatMarks = marks.filter((m) => m.kind !== 'ink')
  const frontMarks = marks.filter((m) => m.origin === 'ai' && isFront(m.role))
  const byId = new Map(marks.map((m) => [m.id, m]))
  const slips = marginSlips(
    [
      ...marks
        // A concept is labelled in the margin whether or not it has a note:
        // its name is the point of it.
        // A card dragged somewhere of its own keeps no slot in the margin's
        // stack, so the others close up around where it was.
        .filter((m) => m.origin !== 'ai' && (m.comment.trim() !== '' || !!conceptOf(m) || !!ideaOf(m) || !!yourRole(m)) && m.slip?.x === undefined)
        .map((m) => ({ key: m.id, y: anchorY(m), mark: m, link: null as LinkSlip | null })),
      // A slip for a passage that is not drawn — a beacon, with the beacons
      // hidden — would point at nothing, so it waits until the mark is back.
      ...linkSlips.flatMap((s) => {
        const m = byId.get(s.mark)
        return m ? [{ key: `${s.note}:${s.mark}`, y: anchorY(m), mark: m, link: s }] : []
      }),
    ],
    w,
    h,
    blockRight,
  )
  for (const m of marks) {
    if (m.origin !== 'ai' && m.slip?.x !== undefined && (m.comment.trim() !== '' || !!conceptOf(m) || !!ideaOf(m) || !!yourRole(m))) {
      slips.push({ key: m.id, y: anchorY(m), mark: m, link: null as LinkSlip | null, top: 0,
        width: slips[0]?.width ?? Math.max(Math.round((1 - (blockRight ?? BLOCK_FALLBACK)) * w) - SLIP_GUTTER * 2, SLIP_MIN_W) })
    }
  }
  /** The passages of the note in hand, ringed so they stand out while you read. */
  const heldMarks = new Set(linkSlips.filter((s) => s.on).map((s) => s.mark))

  // ---- comment cards: drag to place, a line back to the passage ----------

  /** A card being dragged, at its live place (page px, top-left). */
  const [moving, setMoving] = useState<{ id: string; x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const slipStyle = (m: Annotation, top: number, width: number): CSSProperties => {
    const at = moving?.id === m.id ? moving : m.slip?.x !== undefined ? { x: (m.slip.x ?? 0) * w, y: (m.slip.y ?? 0) * h } : null
    return at
      ? { left: at.x, top: at.y, '--slip-w': `${width}px` } as CSSProperties
      : { top, left: w - SLIP_GUTTER - width, '--slip-w': `${width}px` } as CSSProperties
  }
  const slipTop = (m: Annotation, top: number) => (moving?.id === m.id ? moving.y : m.slip?.x !== undefined ? (m.slip.y ?? 0) * h : top)
  const slipLeft = (m: Annotation, width: number) => (moving?.id === m.id ? moving.x : m.slip?.x !== undefined ? (m.slip.x ?? 0) * w : w - SLIP_GUTTER - width)
  const grabSlip = (e: React.PointerEvent<HTMLButtonElement>, m: Annotation, top: number, width: number) => {
    e.stopPropagation()
    if (!onMoveSlip || e.button !== 0) return
    const card = e.currentTarget.getBoundingClientRect()
    const page = rootRef.current!.getBoundingClientRect()
    const start = { x: e.clientX, y: e.clientY, left: card.left - page.left, top: card.top - page.top }
    let live: { x: number; y: number } | null = null
    dragged.current = false
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x
      const dy = ev.clientY - start.y
      if (!dragged.current && Math.hypot(dx, dy) < 4) return  // a click, not a drag
      dragged.current = true
      live = {
        x: Math.min(Math.max(start.left + dx, 0), w - width),
        y: Math.min(Math.max(start.top + dy, 0), h - SLIP_H),
      }
      setMoving({ id: m.id, ...live })
      // The threads between cards follow the card as it moves.
      window.dispatchEvent(new Event('wb:slip-move'))
    }
    const up = () => {
      window.removeEventListener('pointermove', mv)
      window.removeEventListener('pointerup', up)
      if (dragged.current && live) onMoveSlip(m.id, { x: live.x / w, y: live.y / h })
      setMoving(null)
      window.setTimeout(() => window.dispatchEvent(new Event('wb:slip-move')), 60)
    }
    window.addEventListener('pointermove', mv)
    window.addEventListener('pointerup', up)
    void top
  }
  /** The passage end of a moved card's leader line: the right end of its
   *  first line, in page px. */
  // Hidden until wanted: only the card under the pointer, the one open, or
  // the one being dragged shows its line back to the passage.
  const leaders = slips.filter((sl) => !sl.link
    && (hoverNote === sl.mark.id || activeMark === sl.mark.id || moving?.id === sl.mark.id)).map((sl) => {
    const r = sl.mark.rects?.[0]
    const from = r ? { x: (r.x + r.w) * w, y: (r.y + r.h / 2) * h } : { x: w * 0.8, y: sl.y * h }
    const at = moving?.id === sl.mark.id ? moving
      : sl.mark.slip?.x !== undefined ? { x: (sl.mark.slip.x ?? 0) * w, y: (sl.mark.slip.y ?? 0) * h }
      : { x: w - SLIP_GUTTER - sl.width, y: sl.top }
    const to = { x: at.x, y: at.y + SLIP_H / 2 }
    // Toward whichever side of the card faces the passage.
    if (from.x > at.x + sl.width) to.x = at.x + sl.width
    return { key: sl.key, from, to }
  })

  return (
    <div
      className={`page${grabsPointer(tool) ? ' drawing' : ''}${hoverLink >= 0 ? ' over-link' : ''}`}
      data-page={index}
      ref={rootRef}
      onClick={onClick}
      onPointerMove={onHover}
      onPointerLeave={() => setHoverLink(-1)}
      style={{ width: w, height: h, '--total-scale-factor': zoom, '--scale-factor': zoom } as CSSProperties}
    >
      <canvas className="page-canvas" ref={canvasRef} />

      <div className={`link-layer${showLinks ? ' show' : ''}`}>
        {links.map((l, i) => (
          <div key={i} className={`doc-link ${l.ref}${hoverLink === i ? ' on' : ''}`} style={pct(l.rect)} />
        ))}
      </div>

      <div className="mark-layer">
        {flatMarks.map((m) => (
          <MarkShape
            key={m.id}
            mark={m}
            active={activeMark === m.id || hoverNote === m.id}
            held={heldMarks.has(m.id)}
          />
        ))}
        {hits.map((hit, i) => (
          <div
            key={i}
            className={`find-hit${activeHit === hit ? ' on' : ''}`}
            style={pct(hit.rect)}
          />
        ))}
      </div>

      <svg className="ink-layer" viewBox={`0 0 1000 ${sy}`} preserveAspectRatio="none" aria-hidden="true">
        {inkMarks.map((m) => (
          <g
            key={m.id}
            className={[activeMark === m.id && 'on', heldMarks.has(m.id) && 'held'].filter(Boolean).join(' ') || undefined}
          >
            {(m.strokes ?? []).map((s, i) => (
              <path
                key={i}
                className={`ink-stroke ${isBroad(m.width) ? 'broad' : 'fine'}`}
                d={inkPath(s, 1000, sy)}
                stroke={`var(--pen-${m.color}${isBroad(m.width) ? '' : '-line'})`}
                strokeWidth={(m.width || 0.004) * 1000}
              />
            ))}
          </g>
        ))}
        {draft.map((s, i) => (
          <path
            key={`d${i}`}
            className={`ink-stroke ${isBroad(inkWidth) ? 'broad' : 'fine'}`}
            d={inkPath(s, 1000, sy)}
            stroke={inkColor}
            strokeWidth={inkWidth * 1000}
          />
        ))}
        {drawing && (
          <path
            ref={livePath}
            className={`ink-stroke ${isBroad(inkWidth) ? 'broad' : 'fine'}`}
            d=""
            stroke={inkColor}
            strokeWidth={inkWidth * 1000}
          />
        )}
      </svg>

      {/* Real DOM text, so selection is the browser's own. */}
      <div className="textLayer" ref={textRef} />

      {frontMarks.length > 0 && (
        <FrontMarkers
          marks={frontMarks}
          w={w}
          h={h}
          blockRight={blockRight}
          activeMark={activeMark}
          onHover={setHoverNote}
          onOpenRef={onOpenBeside}
          onRemove={(id) => onErase([id])}
        />
      )}

      {/* The reader's own notes, out where they were always going to go. */}
      {/* A card moved off its margin keeps a line back to its passage. */}
      {leaders.length > 0 && (
        <svg className="slip-leaders" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden>
          {leaders.map((l) => (
            <g key={l.key}>
              <circle cx={l.from.x} cy={l.from.y} r={2.5} />
              <path d={`M${l.from.x},${l.from.y} C${(l.from.x + l.to.x) / 2},${l.from.y} ${(l.from.x + l.to.x) / 2},${l.to.y} ${l.to.x},${l.to.y}`} />
            </g>
          ))}
        </svg>
      )}

      {slips.length > 0 && (
        <div className="note-layer">
          {slips.map(({ key, mark, link, top, width }) =>
            link ? (
              // The note, beside each passage it holds — which is what makes a
              // passage met again say what it belongs to. Clicking it picks the
              // note up, rather than opening the mark: the slip is the note's.
              <button
                key={key}
                type="button"
                className={`note-slip link-slip${link.on ? ' on' : ''}`}
                style={{ top, left: w - SLIP_GUTTER - width, '--slip-w': `${width}px` } as CSSProperties}
                title={`${link.title}: passage ${link.n} of ${link.of} in this paper. Click to hold the note.`}
                onMouseEnter={() => setHoverNote(mark.id)}
                onMouseLeave={() => setHoverNote(null)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onPickLink?.(link.note, mark.id)
                }}
              >
                <span className="slip-glyph" aria-hidden="true">⛓</span>
                <span className="slip-word">{link.title}</span>
                {link.of > 1 && (
                  <span className="link-slip-n">
                    {link.n}/{link.of}
                  </span>
                )}
              </button>
            ) : (
              <button
                key={key}
                type="button"
                className={`note-slip ${mark.color}${yourRole(mark) ? ` role-slip front-${mark.role}` : conceptOf(mark) ? ' concept-slip' : ideaOf(mark) ? ' idea-slip' : linksOut(mark) ? ' linked-slip' : ' comment-slip'}${activeMark === mark.id ? ' on' : ''}`}
                data-mark={mark.id}
                style={slipStyle(mark, top, width)}
                onMouseEnter={() => {
                  setHoverNote(mark.id)
                  window.dispatchEvent(new CustomEvent('wb:hover-mark', { detail: mark.id }))
                }}
                onMouseLeave={() => {
                  setHoverNote(null)
                  window.dispatchEvent(new CustomEvent('wb:hover-mark', { detail: '' }))
                }}
                onPointerDown={(e) => grabSlip(e, mark, top, width)}
                onDoubleClick={(e) => {
                  // Back to the margin, where it was laid out.
                  e.stopPropagation()
                  if (mark.slip?.x !== undefined) onMoveSlip?.(mark.id, null)
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  if (dragged.current) {
                    dragged.current = false
                    return
                  }
                  onPickMark(mark.id, 'note')
                }}
              >
                {/* Folded: a glyph and a few words — ◆ a concept, ⛓ a note that
                    links somewhere, ✎ a plain note. Pointed at, it opens. */}
                {/* Folded to its kind, as the AI's Claim / Challenge are — a
                    comment, a linked comment, a concept — and opened on hover. */}
                <span className="slip-glyph" aria-hidden>{yourRole(mark) ? YOUR_GLYPH[yourRole(mark)!] : conceptOf(mark) ? '◆' : ideaOf(mark) ? '💡' : linksOut(mark) ? '⛓' : '✎'}</span>
                <span className="slip-word">{yourRole(mark) ? YOUR_WORD[yourRole(mark)!] : conceptOf(mark) ? 'Concept' : ideaOf(mark) ? 'Idea' : linksOut(mark) ? 'Linked' : 'Comment'}</span>
                {/* A challenge (or claim, concept…) that was also sent to Studio
                    is both: the 💡 says so beside its kind. */}
                {(yourRole(mark) || conceptOf(mark)) && ideaOf(mark) && (
                  <span className="slip-idea" title="Also an idea in Studio">💡</span>
                )}
                {!!mark.seq && <span className="slip-id">#{mark.seq}</span>}
                <SlipCard mark={mark} pageW={w} pageH={h} top={slipTop(mark, top)} left={slipLeft(mark, width)} />
              </button>
            ),
          )}
        </div>
      )}

      {grabsPointer(tool) && (
        <div className="draw-layer" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      )}

      {boxing && <div className="region-draft" ref={boxEl} />}

      {dest && (
        <div className="link-dest" style={destPos(dest.rect)}>
          {bareUrl(dest.url!)}
        </div>
      )}

      {landing && <LandingMark key={landing.seq} at={landing} page={rootRef} text={textRef} />}

      {overlay}
      {cover}
      <div className="page-num">{index + 1}</div>
    </div>
  )
}

export interface Landing {
  x?: number
  y: number
  seq: number
}

type Box = { x: number; y: number; w: number; h: number }

/**
 * The entry a link landed on, found in the page's own text.
 *
 * A citation's destination is a point — the top-left of a reference entry —
 * and scrolling to it put the entry somewhere on screen among thirty others
 * that look the same. The lines from that point down are read off the text
 * layer: the first line, then each line under it that is indented past it (a
 * reference list's hanging indent) or follows without a gap, up to the next
 * entry. Two-column lists keep to the column the point is in.
 */
function entryBox(root: HTMLElement, layer: HTMLElement, at: Landing): Box | null {
  const pr = root.getBoundingClientRect()
  if (!pr.width || !pr.height) return null
  const spans = [...layer.querySelectorAll('span')]
    .map((el) => {
      const r = el.getBoundingClientRect()
      return {
        l: (r.left - pr.left) / pr.width, t: (r.top - pr.top) / pr.height,
        r: (r.right - pr.left) / pr.width, b: (r.bottom - pr.top) / pr.height,
        text: el.textContent ?? '',
      }
    })
    .filter((s) => s.text.trim() && s.r > s.l && s.b > s.t)
  if (!spans.length) return null
  const x = at.x ?? 0
  // Which column: a point left of the middle on a page with text right of it
  // is in the left column, and the entry stops at the gutter.
  // Two columns have a gutter nothing crosses; one column has words over the
  // middle on nearly every line.
  const crossing = spans.filter((s) => s.l < 0.5 && s.r > 0.5).length
  const twoCol = crossing < Math.max(2, spans.length * 0.02) && spans.some((s) => s.l > 0.52) && spans.some((s) => s.r < 0.48)
  const [lo, hi] = twoCol ? (x < 0.5 ? [0, 0.505] : [0.495, 1]) : [0, 1]
  const inCol = spans.filter((s) => s.l >= lo - 0.01 && s.l < hi && s.b > at.y - 0.015)
  // Lines, top to bottom.
  const lines: { t: number; b: number; l: number; r: number; text: string }[] = []
  for (const s of inCol.sort((a, b) => a.t - b.t || a.l - b.l)) {
    const line = lines.find((ln) => Math.abs(ln.t - s.t) < 0.004)
    if (line) {
      line.l = Math.min(line.l, s.l)
      line.r = Math.max(line.r, Math.min(s.r, hi))
      line.b = Math.max(line.b, s.b)
      line.text += s.text
    } else lines.push({ t: s.t, b: s.b, l: s.l, r: Math.min(s.r, hi), text: s.text })
  }
  lines.sort((a, b) => a.t - b.t)
  const first = lines.find((ln) => ln.b > at.y + 0.002)
  if (!first) return null
  const lh = first.b - first.t
  const out = { l: first.l, t: first.t, r: first.r, b: first.b }
  let prev = first
  for (const ln of lines.slice(lines.indexOf(first) + 1, lines.indexOf(first) + 8)) {
    const gap = ln.t - prev.b
    const hanging = ln.l > first.l + 0.006
    const starts = /^\s*(\[\d+\]|\d+\.)/.test(ln.text)
    if (gap > lh * 1.1 || starts || (!hanging && gap > lh * 0.45)) break
    out.l = Math.min(out.l, ln.l)
    out.r = Math.max(out.r, ln.r)
    out.b = ln.b
    prev = ln
  }
  const pad = 0.004
  return { x: out.l - pad, y: out.t - pad, w: out.r - out.l + 2 * pad, h: out.b - out.t + 2 * pad }
}

function LandingMark({ at, page, text }: {
  at: Landing
  page: RefObject<HTMLDivElement | null>
  text: RefObject<HTMLDivElement | null>
}) {
  const [box, setBox] = useState<Box | null>(null)
  const [gone, setGone] = useState(false)
  useEffect(() => {
    let tries = 0
    let timer = 0
    // The text layer is drawn after the jump lands, so it is looked for a few
    // times; failing that, a band where the line is still says "here".
    const look = () => {
      const found = page.current && text.current ? entryBox(page.current, text.current, at) : null
      if (found) return setBox(found)
      if (++tries < 16) timer = window.setTimeout(look, 150)
      else {
        const x = at.x ?? 0.08
        setBox({ x: x - 0.004, y: at.y - 0.004, w: Math.min(0.44, 0.96 - x), h: 0.034 })
      }
    }
    look()
    const end = window.setTimeout(() => setGone(true), 4200)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(end)
    }
  }, [at, page, text])
  if (!box || gone) return null
  return (
    <div className="link-landing" aria-hidden="true"
      style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }} />
  )
}

/**
 * Memoised, and the callers keep the props stable on purpose.
 *
 * A paper is a hundred of these, so without this every page in the document
 * re-renders for anything that touches the reader at all — a mark made on page
 * four, a tag typed into a bubble, the page counter ticking over twice a second
 * while you scroll. The props are arranged so that only the pages that actually
 * changed fail the comparison: marks, hits and links arrive pre-bucketed and
 * unchanged buckets keep their identity, the handlers are `useCallback`s that
 * do not close over the mark list, and `overlay` is null on every page but the
 * one holding the open bubble.
 */
export default memo(PageView)

/** Shared, so a page no note reaches is handed the same empty list every
 *  render and its memo holds. */
const NO_SLIPS: LinkSlip[] = []

const pct = (r: Rect): CSSProperties => ({
  left: `${r.x * 100}%`,
  top: `${r.y * 100}%`,
  width: `${r.w * 100}%`,
  height: `${r.h * 100}%`,
})

/** The address without the parts every address has. What matters when deciding
 *  whether to leave the paper is the host and the path, and dropping the scheme
 *  buys eight characters of the part that does. */
const bareUrl = (u: string) => u.replace(/^https?:\/\//i, '').replace(/\/$/, '')

/**
 * Where to hang the destination chip.
 *
 * Below the link, except at the foot of the page where there is nothing below
 * to hang it in; anchored by whichever edge of the link is nearer the middle of
 * the sheet, so a URL in the outer column pushes its chip inward rather than
 * off the paper.
 */
function destPos(r: Rect): CSSProperties {
  const side: CSSProperties =
    r.x + r.w / 2 > 0.5 ? { right: `${Math.max(0, 1 - r.x - r.w) * 100}%` } : { left: `${r.x * 100}%` }
  return r.y + r.h < 0.9
    ? { ...side, top: `calc(${(r.y + r.h) * 100}% + 3px)` }
    : { ...side, bottom: `calc(${(1 - r.y) * 100}% + 3px)` }
}

/**
 * The painted form of a non-ink mark.
 *
 * Highlight, underline and strike share their geometry exactly — one rect per
 * covered line — and differ only here, which is why switching between them is
 * instant and lossless.
 */
export function MarkShape({ mark, active, held = false }: { mark: Annotation; active: boolean; held?: boolean }) {
  // Origin is carried by *form*, role by hue. Keeping the two orthogonal means
  // a glance answers both "did I mark this?" and "what kind of thing is it?"
  // without a legend — a beacon is a bracket down the margin of a paragraph, a
  // human highlight is ink laid over words.
  // The read's notes on the title and abstract are words, not paragraphs: the
  // words themselves are tinted, like a pen, and dotted underneath to say a
  // machine laid them; the note itself goes in the margin.
  const front = mark.origin === 'ai' && isFront(mark.role)
  const ai = mark.origin === 'ai' && !front
  const cls =
    `mark ${mark.kind} ${mark.color}${active ? ' active' : ''}${held ? ' held' : ''}${conceptOf(mark) ? ' concept' : ''}` +
    (ai ? ` beacon role-${mark.role || 'method'}` : '') +
    (front ? ` ai-front front-${mark.role}` : '') +
    // A highlight you labelled (claim, challenge, compare, example, concept)
    // is drawn as a rule under the words in its label's colour, as the AI's
    // labels are — the label says what it is; a band over the text is for
    // plain highlights.
    (!mark.origin?.startsWith('ai') && mark.kind === 'highlight' && (mark.role || conceptOf(mark)) ? ' labelled' : '')
  // Words the reader put on the paper. The rect says where and how wide; the
  // height is whatever the words need, because a box that clips its own text to
  // the size it was dropped at is a box you have to fight. An empty one still
  // draws — it has just been placed and is waiting to be typed into, and a
  // target that vanishes when you look away is not a target.
  if (mark.kind === 'text') {
    const r = mark.rects[0] ?? { x: 0.5, y: 0.5, w: 0.24, h: 0.05 }
    return (
      <div
        className={`${cls}${mark.comment ? '' : ' empty'}`}
        data-mark={mark.id}
        style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%` }}
      >
        {/* The words are their own element so the box can keep `currentColor`
            for the pen that placed it — every `.mark.<hue>` sets that, and the
            stripe down the left is the only thing here that should be in ink. */}
        <span className="mark-text-body">{mark.comment || 'type here'}</span>
      </div>
    )
  }
  if (mark.kind === 'pin') {
    const r = mark.rects[0] ?? { x: 0.5, y: 0.5, w: 0, h: 0 }
    return (
      <div className={cls} data-mark={mark.id} style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%` }}>
        <span className="pin-dot" />
      </div>
    )
  }
  // A place to come back to: a ribbon at the edge of the sheet, level with the
  // line that was being read. It marks where rather than what, so it keeps off
  // the words — its name, when it has one, goes in the margin like any note.
  if (mark.kind === 'bookmark') {
    return <div className={cls} data-mark={mark.id} style={pct(mark.rects[0] ?? { x: 0, y: 0, ...BOOKMARK_BOX })} />
  }
  if (ai) {
    const r = mark.rects[0]
    if (!r) return null
    return (
      <div className={cls} data-mark={mark.id} style={pct(r)} title={mark.comment || mark.quote}>
        <span className="beacon-tab">{mark.role}</span>
      </div>
    )
  }

  // A passage that became an idea says so in the margin (its ✦ Idea pin),
  // not with a bulb set into the text.
  return (
    <>
      {(mark.rects ?? []).map((r, i) => {
        if (mark.kind === 'underline') {
          return <div key={i} className={cls} data-mark={mark.id} style={{ ...pct(r), top: `${(r.y + r.h * 0.94) * 100}%`, height: 0 }} />
        }
        if (mark.kind === 'strike') {
          return <div key={i} className={cls} data-mark={mark.id} style={{ ...pct(r), top: `${(r.y + r.h * 0.55) * 100}%`, height: 0 }} />
        }
        return <div key={i} className={cls} data-mark={mark.id} style={pct(r)} />
      })}
    </>
  )
}


/** The name of the concept a mark makes, or "" — a mark you made with
 *  ◆ concept carries the tag `concept:<name>`. */
export function conceptOf(m: Annotation): string {
  const t = (m.tags ?? []).find((x) => x.startsWith('concept:'))
  return t ? t.slice('concept:'.length) : ''
}


/** Does this mark point anywhere — an @-link in its note, or a link added
 *  with ⛓ link? */
export function linksOut(m: Annotation): boolean {
  return /\]\((?:#\/|https?:\/\/)/.test(m.comment || '') || (m.refs ?? []).some((r) => r.mark_id || r.paper_id || r.url || r.idea_id)
}

/** A note as the margin shows it: an @-link is its name as a small pill,
 *  never its address. */
function SlipText({ text }: { text: string }) {
  const parts: ReactNode[] = []
  const re = /\[(@?[^\]]+)\]\(((?:#\/|https?:\/\/)[^)\s]+)\)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(<span key={m.index} className="slip-pill">{m[1].length > 28 ? `${m[1].slice(0, 26)}…` : m[1]}</span>)
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}


/** The whole note, opened from its pin while pointed at: a card in the AI
 *  notes' style, kept inside the page whichever way it has room. */
function SlipCard({ mark, pageW, pageH, top, left }: { mark: Annotation; pageW: number; pageH: number; top: number; left: number }) {
  const concept = conceptOf(mark)
  const up = top > pageH - 190
  const fromLeft = left < 260
  const idea = ideaOf(mark)
  const kind = concept ? `Concept · ${concept}` : idea ? 'Idea' : linksOut(mark) ? 'Comment · linked' : 'Comment'
  void pageW
  return (
    <span className={`slip-card${up ? ' up' : ''}${fromLeft ? ' from-left' : ''}`}>
      <span className="slip-card-kind">
        <span className="slip-card-dot" />
        {kind}{mark.seq ? ` · #${mark.seq}` : ''}
      </span>
      {/* The idea's title is the note as it was when sent, so with a note
          here it would only repeat (or contradict, once edited) the note. */}
      {idea && !mark.comment.trim() && <span className="slip-card-title">{idea}</span>}
      {mark.comment.trim() && (
        <span className="slip-card-note">
          <SlipText text={mark.comment} />
        </span>
      )}
      {idea && mark.comment.trim() && <span className="slip-card-hint">→ an idea in the Studio</span>}
      <span className="slip-card-hint">click to edit · drag to move{mark.slip?.x !== undefined ? ' · double-click to put back' : ''}</span>
    </span>
  )
}


/** A passage that gave you an idea (💡 idea): the idea's title, or '' if
 *  it is not one. */
function ideaOf(m: Annotation): string {
  const ref = (m.refs ?? []).find((r) => r.idea_id)
  if (ref) return ref.title || 'An idea'
  return (m.tags ?? []).includes('idea') ? 'An idea' : ''
}
