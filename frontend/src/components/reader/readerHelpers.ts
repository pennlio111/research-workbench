/**
 * The reader's small pure pieces: layout limits, where the eye is on a page,
 * stepping among marks and bookmarks, the table of contents, and which links
 * leave the app. Kept apart from views/Reader.tsx so that file is the reader
 * and nothing else.
 */
import type { Annotation, DocLink } from '../../types'
import type { TocEntry } from './Contents'
import type { LinkSlip } from './PageView'
import { markBox } from './ink'

/** How long the tag list waits before asking again. Long enough that typing
 *  three tags onto a mark is one question, short enough to be over before you
 *  look at the panel. */
export const TAGS_SETTLE_MS = 400
/** Where in the viewport "you are" is measured, and where a jump puts its
 *  target. One number for both, so going back lands you where you left. */
export const PROBE = 130

/**
 * The page under the reading line, and how far down it you are.
 *
 * Four things ask this question — the page counter, the seat, the back stack,
 * and a re-fit that is about to change every page height — and they have to
 * agree, or going back lands a page off from where the counter said you were.
 * One reading, one place to change it.
 */
export function spotAt(el: HTMLElement): { page: number; y: number } | null {
  const probe = el.scrollTop + PROBE
  for (const pg of Array.from(el.querySelectorAll<HTMLElement>('.page'))) {
    // The gap between two sheets counts as the top of the one below it: that is
    // where the reading line is about to be. "Nowhere", which the gap used to
    // answer, froze the counter and left a bookmark set there silently unset.
    if (probe < pg.offsetTop) return { page: Number(pg.dataset.page ?? 0), y: 0 }
    if (probe < pg.offsetTop + pg.offsetHeight) {
      return { page: Number(pg.dataset.page ?? 0), y: (probe - pg.offsetTop) / pg.offsetHeight }
    }
  }
  return null
}

/** Within this much of a page of the reading line, a bookmark is the one you
 *  are at: B there takes it away rather than setting a second a line below it,
 *  and the toolbar's flag reads as set. A few lines' worth, so a jump that lands
 *  a pixel off still counts as having arrived. */
export const BOOKMARK_NEAR = 0.05

export const bookmarkAt = (list: Annotation[], page: number, y: number) =>
  list.find((b) => b.page === page && Math.abs(markBox(b).y - y) <= BOOKMARK_NEAR) ?? null

/**
 * The next place in a list (a bookmark, a linked note's passage) counted from
 * the reading line at `pos`.
 *
 * Counted from where you are reading, so a step after scrolling on goes to the
 * next place *ahead* rather than the one after the last you visited. A place
 * you are at, within BOOKMARK_NEAR of the line, is passed over in both
 * directions: stepping back straight after arriving means the one before it,
 * not the one that has drifted a few pixels above the line.
 *
 * The exception is just after a step: the page may still be scrolling there,
 * or may never arrive because the place sits too near the end of the paper for
 * the reading line to reach it — and counting from wherever the page happens
 * to be would send you to the same place again. So the step just taken is
 * where you are until you have clearly moved off it.
 */
export function stepAmong<T extends { id: string }>(
  list: T[],
  key: (t: T) => number,
  pos: number,
  dir: 1 | -1,
  last: { id: string; at: number } | null,
): T {
  const n = list.length
  const li = last ? list.findIndex((t) => t.id === last.id) : -1
  let i: number
  if (last && li >= 0 && (Date.now() - last.at < 1200 || Math.abs(pos - key(list[li])) < 0.35)) {
    i = (li + dir + n) % n
  } else if (dir > 0) {
    i = list.findIndex((t) => key(t) > pos + BOOKMARK_NEAR)
    if (i < 0) i = 0
  } else {
    i = n - 1
    while (i >= 0 && key(list[i]) >= pos - BOOKMARK_NEAR) i--
    if (i < 0) i = n - 1
  }
  return list[i]
}

/** Where the linked note in hand is kept between papers, for this tab. */
export const HELD_KEY = 'workbench.links.held'

export const sameSlip = (a: LinkSlip, b: LinkSlip) =>
  a.page === b.page && a.mark === b.mark && a.note === b.note && a.title === b.title &&
  a.n === b.n && a.of === b.of && a.on === b.on

/**
 * The contents entry a place in the paper falls under: the last one starting
 * at or before it, or -1.
 *
 * The *last* match rather than the first, because sections nest — §3.2
 * starting on the same page as §3 should win over it.
 */
export function tocIndexAt(toc: TocEntry[], page: number, y: number): number {
  let found = -1
  for (let i = 0; i < toc.length; i++) {
    const e = toc[i]
    if (e.page < page || (e.page === page && (e.y ?? 0) <= y + 0.02)) found = i
    else break
  }
  return found
}

/** A literal, safe to drop into a RegExp — reference names carry dots. */
export const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The contents rail, which shares the page column's floor with the panel: the
 *  two of them together can never squeeze the paper below PAGE_MIN. */
export const TOC_DEFAULT = 224
export const TOC_MIN = 150

/** The panel's default share of the reader's width: page 70, panel 30. */
export const PANEL_FRAC = 0.3
export const PANEL_MIN = 260
/** The pages keep right of way: however wide the panel is dragged, the column
 *  being read never drops below this, so the panel cannot be used to squeeze
 *  the paper into a gutter it can't be read in. */
export const PAGE_MIN = 420
/** Measured against the split's own container, never the window — the nav rail
 *  takes a slice of the window that the reader never had, and budgeting against
 *  the larger number hands the panel space the pages were owed. */
export const clampPanel = (w: number, available: number) =>
  Math.max(PANEL_MIN, Math.min(w, Math.max(PANEL_MIN, available - PAGE_MIN)))

/**
 * Every name a paper might print for the thing a route step calls "Fig 1".
 *
 * The step is written in whatever shorthand the model reached for; the caption
 * is written in whatever the typesetter chose. "Fig 1" appears nowhere in a
 * paper whose figures are captioned "Figure 1:", and searching for it lands the
 * reader nowhere at all. Each spelling is tried in turn, the word spelled out
 * first because that is what a caption most often does.
 */
export const REF_KINDS: { opens: RegExp; forms: string[] }[] = [
  { opens: /^fig/i, forms: ['Figure', 'Fig.', 'Fig'] },
  { opens: /^tab/i, forms: ['Table', 'Tab.'] },
  { opens: /^alg/i, forms: ['Algorithm', 'Alg.'] },
  { opens: /^eq/i, forms: ['Equation', 'Eq.'] },
  { opens: /^list/i, forms: ['Listing'] },
]

export const spellings = (ref: string): string[] => {
  const m = /^([A-Za-z.]+)\s*(\d+(?:\.\d+)*)$/.exec(ref)
  const kind = m && REF_KINDS.find((k) => k.opens.test(m[1]))
  if (!m || !kind) return [ref]
  return [...new Set([...kind.forms.map((f) => `${f} ${m[2]}`), ref])]
}

/**
 * Hand a web address to the browser, and say whether that is what happened.
 *
 * Every window that shows a page follows links, and each of them owns a
 * different answer to "where does a cross-reference go" — the main view scrolls
 * itself, the compare pane scrolls the pane. A link out of the paper has no
 * such choice to make: it goes to the browser from anywhere. Kept in one place
 * so that adding a third window cannot quietly leave addresses dead in it.
 */
export function leavesTheApp(l: DocLink): boolean {
  if (l.kind !== 'uri' || !l.url) return false
  // `noopener` is not a nicety here: without it the opened page is handed a
  // live handle to the reader through `window.opener`.
  window.open(l.url, '_blank', 'noopener,noreferrer')
  return true
}

/**
 * Papers this browser has opened before, and when.
 *
 * Only so that opening one can say `revisit` rather than `open` — coming back
 * to a paper a third time is one of the few things in the trace that means
 * something on its own, and it is invisible from a single event. Kept locally
 * because it is a fact about this reader at this desk, not about the library.
 */
export const SEEN = 'wb.trace.seen'

export function seenBefore(id: string): boolean {
  try {
    const map = JSON.parse(localStorage.getItem(SEEN) || '{}') as Record<string, number>
    const had = Boolean(map[id])
    map[id] = Date.now()
    /* An entry per paper ever opened is a few kilobytes at library scale, and
       the oldest are the least interesting. Keep the most recent few hundred. */
    const trimmed = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 400)
    localStorage.setItem(SEEN, JSON.stringify(Object.fromEntries(trimmed)))
    return had
  } catch {
    return false
  }
}
