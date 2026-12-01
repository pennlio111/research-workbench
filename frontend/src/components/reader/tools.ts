/**
 * The pen tray.
 *
 * `select` is the default and it does nothing but select — dragging text marks
 * nothing until you choose an action. `highlight` is the same selection
 * gesture with the action pre-chosen, for when you are marking a paper front
 * to back and do not want a decision per passage.
 *
 * What is *not* here is the point. The tray used to carry ten tools and four
 * of them could not justify a permanent button:
 *
 *   underline, strike   the selection bar offers both the moment you have
 *                       words selected, which is the only moment either is
 *                       wanted. A tool that pre-chooses them is for marking a
 *                       whole paper one way, and nobody underlines a paper
 *                       front to back.
 *   brush               a second ink tool whose entire difference from the
 *                       pencil was its width — beside a nib control that
 *                       already offers three widths. Two ways to say the same
 *                       thing, one of them permanently occupying the tray.
 *   pin                 a dot you attach words to. `text` is that, with the
 *                       words on the paper where you can read them, which is
 *                       what a note dropped on a page was always trying to be.
 *
 * Everything they did is still reachable; none of them needed a button.
 */

import type { HighlightColor, MarkKind } from '../../types'

export type Tool =
  | 'select'
  | 'highlight'
  | 'text'
  | 'ink'
  | 'eraser'
  | 'box'
  | 'snip'

export interface ToolSpec {
  key: Tool
  label: string
  hint: string
  /** Single-key shortcut. Deliberately unmodified — marking is a two-hand job. */
  short: string
  /** Which run of the tray it belongs to; a separator is drawn where this
   *  changes. */
  group: 'read' | 'write' | 'take'
}

/**
 * The tray, in the order the hand reaches for it, and grouped by what the
 * gesture *is*: point at the paper, write on it, or take something off it.
 * `group` breaks the row where the meaning breaks, so the tray reads as three
 * short thoughts rather than one long one.
 */
export const TOOLS: ToolSpec[] = [
  { key: 'select', label: 'Select', hint: 'select text — nothing is marked until you say so', short: 'v', group: 'read' },

  { key: 'highlight', label: 'Highlight', hint: 'drag text to highlight it directly', short: 'h', group: 'write' },
  { key: 'text', label: 'Text', hint: 'click to put a box of your own words on the page', short: 'a', group: 'write' },
  { key: 'ink', label: 'Ink', hint: 'freehand — the nib control sets how broad', short: 'p', group: 'write' },
  { key: 'eraser', label: 'Eraser', hint: 'drag over marks to remove them', short: 'e', group: 'write' },

  { key: 'box', label: 'Region', hint: 'drag a box around a figure, table or any area to comment on it', short: 'r', group: 'take' },
  { key: 'snip', label: 'Snip & ask', hint: 'drag a box around a figure and ask the model about the picture', short: 'i', group: 'take' },
]

/**
 * The tray for a compare pane.
 *
 * Everything except the snip, which hands a picture to the conversation about
 * the paper being read — and the second window is showing a different paper,
 * with no conversation of its own to hand anything to. A button that quietly
 * did something else instead would be worse than a button that is not there.
 */
export const PANE_TOOLS: ToolSpec[] = TOOLS.filter((t) => t.key !== 'snip')

/** Tools that mark by selecting text, and the kind each one produces. */
export const TEXT_TOOL_KIND: Partial<Record<Tool, MarkKind>> = {
  highlight: 'highlight',
}

export const isInkTool = (t: Tool) => t === 'ink'
/** The two tools drawn by dragging a rectangle. Same gesture, and deliberately
 *  so: one keeps the region as a mark on the paper, the other hands it to the
 *  model as a picture. What differs is where it goes, not how it is drawn. */
export const isBoxTool = (t: Tool) => t === 'box' || t === 'snip'
/** Tools that take over the pointer, so the text layer must stand down. */
export const grabsPointer = (t: Tool) => t !== 'select' && !(t in TEXT_TOOL_KIND)

export const PENS: HighlightColor[] = ['yellow', 'green', 'cyan', 'magenta', 'orange', 'violet']

/** Ink widths as a fraction of page width — a fraction, so a stroke keeps its
 *  weight relative to the text at every zoom. */
export const BRUSH_WIDTH = 0.011
export const PENCIL_WIDTH = 0.0028
export const ERASER_RADIUS = 0.012

/**
 * The nibs, as multiples of the fine width.
 *
 * One ink tool now spans what two used to: the fine end is the old pencil, the
 * broad end is the old brush, to the pixel. The tray lost a button and the pen
 * lost nothing — which is the test a merge like this has to pass.
 */
export const NIBS: { label: string; scale: number }[] = [
  { label: 'fine', scale: 1 },
  { label: 'med', scale: 2 },
  { label: 'broad', scale: BRUSH_WIDTH / PENCIL_WIDTH },
]

/** Literal hues, for the places CSS variables cannot reach: canvas cursors and
 *  data-URI SVG. Kept in step with the `--pen-*` scale in tokens.css by hand —
 *  there are six.
 *
 *  `PEN_HEX` is the ink, for anything broad enough to read at full saturation;
 *  `PEN_LINE_HEX` is the same pen drawn down, for a hairline on white paper.
 *  A fluorescent yellow pencil stroke is invisible, which is not a colour
 *  choice so much as a missing one. */
export const PEN_HEX: Record<HighlightColor, string> = {
  yellow: '#ffd21e',
  green: '#2fdc6e',
  cyan: '#17ccf0',
  magenta: '#ff4fa8',
  orange: '#ff8c26',
  violet: '#9a6bff',
}

export const PEN_LINE_HEX: Record<HighlightColor, string> = {
  yellow: '#c78f00',
  green: '#0f9e4d',
  cyan: '#0090b8',
  magenta: '#d01a70',
  orange: '#d95f00',
  violet: '#6337d6',
}

/** The hex a tool should draw in: the broad tools lay down ink, the fine ones
 *  need the drawn-down edge to register at all. */
export const penHex = (color: HighlightColor, fine: boolean) =>
  fine ? PEN_LINE_HEX[color] : PEN_HEX[color]

/** A ring the size of the tip, so you can see what a stroke will cover. */
export function inkCursor(diameterPx: number, hex: string): string {
  const d = Math.round(Math.max(8, Math.min(72, diameterPx)))
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${d}" height="${d}">` +
    `<circle cx="${d / 2}" cy="${d / 2}" r="${d / 2 - 1}" fill="none" stroke="${hex}" stroke-width="1.4" opacity="0.9"/>` +
    `</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${d / 2} ${d / 2}, crosshair`
}

export const MARK_GLYPH: Record<MarkKind, string> = {
  highlight: '▬',
  underline: '▁',
  strike: '—',
  box: '▢',
  ink: '✎',
  pin: '◉',
  text: 'A',
  bookmark: '⚑',
}

/**
 * A bookmark's flag, as fractions of the page.
 *
 * Its top edge is the reading line at the moment it was set, which is also the
 * line every jump lands on — so going to a bookmark puts that line back
 * exactly where it was. The size is stored with the mark, as a text box's is,
 * so the flag is clickable wherever it is drawn.
 */
export const BOOKMARK_BOX = { w: 0.026, h: 0.016 }

/** What to call a mark that has no words of its own to show. */
export const markStandIn = (kind: MarkKind) =>
  kind === 'ink' ? 'freehand ink' : kind === 'bookmark' ? 'bookmark' : 'anchored mark'
