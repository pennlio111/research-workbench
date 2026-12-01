/**
 * Turning a browser text selection into page geometry.
 *
 * Nothing is marked while you select — selecting is just selecting, the way it
 * is in every other reader. This module only reports *what* is selected and
 * *where* it sits on each page; whether that becomes a highlight is the
 * reader's decision, taken when you pick an action.
 */

import type { Rect } from '../../types'

export interface PageSelection {
  page: number
  rects: Rect[]
  quote: string
}

export interface ReadSelection {
  pages: PageSelection[]
  /** Viewport point to hang the action bar off — the end of the selection. */
  anchor: { x: number; y: number }
  text: string
}

/** Rejoin a word the typesetter split across lines, and flatten the rest of the
 *  whitespace. A quote pasted into a note should read as prose, not as a
 *  column of fragments. */
export function tidyQuote(raw: string): string {
  return raw
    .replace(/-\s*\n\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Collapse a run of client rects into one rect per text line.
 *
 * Rects are only merged when they actually touch: in a two-column paper the
 * same horizontal band holds text from both columns, and a naive per-line union
 * would paint a highlight straight across the gutter.
 */
export function mergeLineRects(rects: Rect[], gap = 0.015): Rect[] {
  const src = rects.filter((r) => r.w > 0.0004 && r.h > 0.0004)
  if (src.length === 0) return []
  const sorted = [...src].sort((a, b) => a.y - b.y || a.x - b.x)

  const lines: Rect[][] = []
  for (const r of sorted) {
    const line = lines.find((ln) => {
      const m = ln[0]
      const overlap = Math.min(m.y + m.h, r.y + r.h) - Math.max(m.y, r.y)
      return overlap > Math.min(m.h, r.h) * 0.5
    })
    if (line) line.push(r)
    else lines.push([r])
  }

  const out: Rect[] = []
  for (const line of lines) {
    line.sort((a, b) => a.x - b.x)
    let cur = { ...line[0] }
    for (const r of line.slice(1)) {
      if (r.x <= cur.x + cur.w + gap) {
        const right = Math.max(cur.x + cur.w, r.x + r.w)
        const top = Math.min(cur.y, r.y)
        const bottom = Math.max(cur.y + cur.h, r.y + r.h)
        cur = { x: cur.x, y: top, w: right - cur.x, h: bottom - top }
      } else {
        out.push(cur)
        cur = { ...r }
      }
    }
    out.push(cur)
  }
  return out
}

/** Clip `range` to the contents of `node`, or null if they do not overlap. */
function clipToNode(range: Range, node: Node): Range | null {
  if (!range.intersectsNode(node)) return null
  const bounds = document.createRange()
  bounds.selectNodeContents(node)
  const clip = range.cloneRange()
  if (bounds.compareBoundaryPoints(Range.START_TO_START, clip) > 0) {
    clip.setStart(bounds.startContainer, bounds.startOffset)
  }
  if (bounds.compareBoundaryPoints(Range.END_TO_END, clip) < 0) {
    clip.setEnd(bounds.endContainer, bounds.endOffset)
  }
  return clip.collapsed ? null : clip
}

/**
 * What is selected right now, split per page.
 *
 * A selection that runs over a page break yields one entry per page, each with
 * its own text — so marking it produces a mark that sits correctly on each
 * page instead of one mark with geometry it cannot possibly draw.
 */
export function readSelection(stack: HTMLElement): ReadSelection | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  const text = tidyQuote(sel.toString())
  if (!text) return null

  const pages: PageSelection[] = []
  let anchor: { x: number; y: number } | null = null

  for (const pageEl of Array.from(stack.querySelectorAll<HTMLElement>('.page'))) {
    const layer = pageEl.querySelector<HTMLElement>('.textLayer')
    if (!layer) continue
    const clip = clipToNode(range, layer)
    if (!clip) continue

    const box = pageEl.getBoundingClientRect()
    if (box.width < 1 || box.height < 1) continue
    const rects = mergeLineRects(
      Array.from(clip.getClientRects()).map((r) => ({
        x: (r.left - box.left) / box.width,
        y: (r.top - box.top) / box.height,
        w: r.width / box.width,
        h: r.height / box.height,
      })),
    )
    if (rects.length === 0) continue

    pages.push({ page: Number(pageEl.dataset.page ?? 0), rects, quote: tidyQuote(clip.toString()) })
    const last = Array.from(clip.getClientRects()).pop()
    if (last) anchor = { x: last.right, y: last.bottom }
  }

  if (pages.length === 0 || !anchor) return null
  return { pages, anchor, text }
}
