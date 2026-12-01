import {
  forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
} from 'react'
import type { Annotation, MarkRole } from '../../types'
import { startResize } from './drag'
import { ROLE_HUE } from './Guide'
import { markBox } from './ink'
import { markStandIn } from './tools'

/** A mark's hue, wherever it is drawn away from the page. Origin decides which
 *  scale it is read on — the reader's own marks carry the pen they were made
 *  with, a beacon carries the role it was placed for — and both are data, which
 *  is the only thing allowed to be in colour. */
export const markHue = (m: Annotation) =>
  m.origin === 'ai' ? ROLE_HUE[(m.role || 'method') as MarkRole] : `var(--pen-${m.color}-ui)`

export interface MinimapHandle {
  /**
   * Re-read the scrollport and move the thumb.
   *
   * Called from the reader's own scroll handler rather than from a listener of
   * ours, and it writes to the DOM directly rather than through state. Both
   * halves matter. A second scroll listener is a second layout read per event
   * on the one element in the app that is scrolled continuously; and routing
   * the thumb through React would re-render the reader on every scroll frame,
   * which means walking a hundred `<PageView>` elements past their memo
   * comparison to move one box four pixels. The pages must not feel the map.
   */
  sync: () => void
}

interface Tick {
  m: Annotation
  /** Where the mark falls in the whole document, 0 at the first page's top and
   *  1 at the last page's bottom. */
  at: number
  lit: boolean
}

/**
 * The whole paper, as a strip down the edge of it.
 *
 * The tag lanes this grew out of had the right idea and the wrong axis. A lane
 * laid the document out left to right under a tag name, which meant it could
 * only live in a panel, only ever showed the tags you had scrolled to, and put
 * "where in the paper" at ninety degrees to the paper itself. Turned upright
 * and pinned beside the pages, the same picture stops being a diagram of the
 * document and becomes part of it: position in the strip *is* position in the
 * document, at the same scale, in the same direction, permanently — so a mark
 * two thirds of the way down the strip is two thirds of the way through the
 * paper, and no legend is needed to say so.
 *
 * It shows every mark, not only tagged ones. A map with holes in it is not a
 * map — if half the highlights were missing the strip would stop being a
 * picture of the paper and become a picture of one filter. Following a thread
 * dims the rest instead of deleting it, so the answer to "where does this idea
 * sit relative to everything else I marked" survives the question.
 *
 * Origin is carried by form and role by hue, exactly as on the page: the
 * reader's marks are bars across the strip, machine beacons are strokes in the
 * margin beside them — the same bracket they draw down the edge of a paragraph.
 *
 * The viewport is a box, so "how much is left" is answerable at a glance, which
 * is the one thing a native scrollbar on a 96-page PDF cannot say without being
 * read as a 9-page one.
 */
function Minimap(
  {
    marks,
    pages,
    active,
    focus,
    lit,
    scroll,
    onScrub,
    onPick,
    onClose,
  }: {
    /** Every mark currently drawn on the pages — beacons included when they are
     *  shown, excluded when they are not, because the map is a map *of the
     *  pages* and not of the database. */
    marks: Annotation[]
    pages: number
    active: string | null
    /** Tags being followed. Empty means everything is at full strength. */
    focus: string[]
    /** The passages of the linked note in hand. Lit alongside any tags being
     *  followed, with everything else dimmed: the same reading as a thread. */
    lit?: ReadonlySet<string> | null
    /** The page stack's scrollport, which is what the thumb is measuring. */
    scroll: HTMLElement | null
    /** Somewhere in the document, as a fraction of it. */
    onScrub: (fraction: number) => void
    onPick: (m: Annotation) => void
    onClose: () => void
  },
  ref: React.ForwardedRef<MinimapHandle>,
) {
  const railRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState(-1)

  const ticks = useMemo<Tick[]>(() => {
    const span = Math.max(1, pages)
    const wanted = focus.map((t) => t.toLowerCase())
    const filtering = wanted.length > 0 || !!lit
    return marks
      .map((m) => ({
        m,
        at: Math.min(1, Math.max(0, (m.page + markBox(m).y) / span)),
        lit:
          !filtering ||
          !!lit?.has(m.id) ||
          (wanted.length > 0 && m.tags.some((t) => wanted.includes(t.toLowerCase()))),
      }))
      // Reading order, so the index a pointer resolves to is stable and the
      // tooltip for two marks at the same height picks the earlier one.
      .sort((a, b) => a.at - b.at)
  }, [marks, pages, focus, lit])

  const sync = useCallback(() => {
    const el = scroll
    const thumb = thumbRef.current
    if (!el || !thumb) return
    const span = el.scrollHeight || 1
    thumb.style.top = `${(el.scrollTop / span) * 100}%`
    // A floor, or a 200-page paper gives the viewport a box too small to see —
    // and the box is the part that says where you are.
    thumb.style.height = `${Math.max(1.5, (el.clientHeight / span) * 100)}%`
  }, [scroll])

  useImperativeHandle(ref, () => ({ sync }), [sync])
  // Whatever else re-drew the strip, the thumb is drawn from live geometry that
  // React knows nothing about — so it is re-read here rather than being left
  // wherever the last scroll put it.
  useLayoutEffect(sync)

  /** Where on the strip a pointer is, as a fraction of the document. */
  const fractionAt = useCallback((clientY: number) => {
    const r = railRef.current?.getBoundingClientRect()
    if (!r || r.height === 0) return 0
    return Math.min(1, Math.max(0, (clientY - r.top) / r.height))
  }, [])

  /** The tick under an event, if the event landed on one. Read off the DOM
   *  rather than closed over per tick: a handler per mark is a fresh closure
   *  per mark on every render of the strip, which is the cost this whole
   *  component exists to avoid paying elsewhere. */
  const tickAt = (e: React.PointerEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tick]')
    return el ? Number(el.dataset.tick) : -1
  }

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const i = tickAt(e)
    const hit = i >= 0 ? ticks[i] : undefined
    // A tick is a mark, and going to a mark is a jump like any other — it
    // selects, it remembers where you came from, it obeys ⌥. Bare strip is the
    // scrollbar, and a scrollbar has never been somewhere you came from.
    if (hit) {
      onPick(hit.m)
      return
    }
    onScrub(fractionAt(e.clientY))
    // Pointer capture and a teardown that survives the pointer leaving the
    // window come from the same helper the two rails resize with; a scrub that
    // ended anywhere but where it ends would leave `user-select: none` on the
    // document and quietly cost the reader the ability to select text at all.
    startResize(e, 'row', (ev) => onScrub(fractionAt(ev.clientY)))
  }

  const over = (e: React.PointerEvent) => {
    const i = tickAt(e)
    setHover((cur) => (cur === i ? cur : i))
  }

  const shown = hover >= 0 ? ticks[hover] : undefined

  return (
    <aside className="minimap">
      <button className="minimap-hide" onClick={onClose} title="hide the map (M)" aria-label="hide the map">
        ✕
      </button>

      {/* Not a list of buttons, deliberately: a hundred marks is a hundred tab
          stops in the middle of the reader, for a control whose whole point is
          that it is read with the eye and hit with the pointer. Every mark here
          is reachable by keyboard from the Marks list and the Tags tab, which
          are proper lists and are where that job belongs. */}
      <div
        className="minimap-rail"
        ref={railRef}
        onPointerDown={down}
        onPointerOver={over}
        onPointerLeave={() => setHover(-1)}
        title="the whole paper — click to jump, drag to scrub"
      >
        <div className="minimap-thumb" ref={thumbRef} />
        {ticks.map((t, i) => (
          <div
            key={t.m.id}
            data-tick={i}
            className={
              `minimap-tick${t.m.origin === 'ai' ? ' beacon' : t.m.kind === 'bookmark' ? ' bookmark' : ''}` +
              `${t.lit ? '' : ' dim'}${t.m.id === active ? ' on' : ''}`
            }
            style={{ top: `${t.at * 100}%`, background: markHue(t.m) }}
          />
        ))}
      </div>

      {shown && (
        // Held off the ends of the strip: a tick on page one would otherwise
        // hang its card half above the window, where the sentence it exists to
        // show cannot be read. A few percent of misalignment costs nothing —
        // the card names the page it belongs to.
        <div className="minimap-tip" style={{ top: `${Math.min(94, Math.max(6, shown.at * 100))}%` }}>
          <span className="mono faint">p{shown.m.page + 1}</span>
          <span className="minimap-tip-text">
            {(shown.m.comment || shown.m.quote || markStandIn(shown.m.kind))
              .slice(0, 220)}
          </span>
          {shown.m.tags.length > 0 && <span className="minimap-tip-tags">{shown.m.tags.join(' · ')}</span>}
        </div>
      )}
    </aside>
  )
}

/**
 * Memoised, and the reader keeps its props stable.
 *
 * The map sits beside a stack that must not re-render while it is scrolled, and
 * the reader above it re-renders for plenty of reasons the map does not care
 * about — the page counter ticking over, a tab change, a search hit. Every prop
 * here is either a primitive or something the reader holds still: the mark list
 * as it comes out of state, the focus array, `useCallback`s that close over
 * nothing that moves.
 */
export default memo(forwardRef(Minimap))
