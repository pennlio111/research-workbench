/**
 * PDF.js wiring.
 *
 * The reader renders the PDF itself rather than server-side PNGs, for two
 * reasons that are really one: the page is vector, so zoom stays sharp at any
 * scale, and the text layer is real DOM, so selection is the browser's own —
 * click-drag, double-click a word, triple-click a line, ⌘C, all for free.
 */

import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export type PdfDoc = pdfjs.PDFDocumentProxy
export type PdfPage = pdfjs.PDFPageProxy
export const { TextLayer } = pdfjs

/**
 * The PDFs opened lately, parsed, so going back to a tab is not a fresh
 * download and parse. Keyed by URL (one per paper and edition). Each entry
 * counts the views holding it; past KEEP, the longest-unused one that no view
 * holds is destroyed — never one on screen.
 */
const KEEP = 6
type Entry = { task: ReturnType<typeof pdfjs.getDocument>; users: number; used: number; failed: boolean }
const docs = new Map<string, Entry>()

function trim() {
  const idle = [...docs.entries()].filter(([, e]) => e.users === 0).sort((a, b) => a[1].used - b[1].used)
  for (const [url, e] of idle) {
    if (docs.size <= KEEP) break
    docs.delete(url)
    void e.task.destroy().catch(() => {})
  }
}

/** A PDF, from the cache when it was opened lately. `cancel` lets go of it:
 *  the document stays parsed for the next time unless it falls out of the
 *  cache. A load that failed is not kept, so the next open tries again. */
export function loadPdf(url: string): { promise: Promise<PdfDoc>; cancel: () => void } {
  // A translated edition is rewritten while it is being translated: read
  // fresh every time, as before. Only the paper as published is kept.
  if (/[?&]ed=/.test(url)) {
    const task = pdfjs.getDocument({ url })
    return { promise: task.promise, cancel: () => void task.destroy().catch(() => {}) }
  }
  let e = docs.get(url)
  if (!e || e.failed) {
    const task = pdfjs.getDocument({ url })
    const entry: Entry = { task, users: 0, used: Date.now(), failed: false }
    task.promise.catch(() => {
      entry.failed = true
      if (docs.get(url) === entry) docs.delete(url)
    })
    docs.set(url, entry)
    e = entry
  }
  const held = e
  held.users += 1
  held.used = Date.now()
  let let_go = false
  trim()
  return {
    promise: held.task.promise,
    cancel: () => {
      if (let_go) return
      let_go = true
      held.users -= 1
      held.used = Date.now()
      trim()
    },
  }
}

/** Forget a paper's parsed PDF — after its file changed (a re-fetch, a new
 *  edition), so the next open reads the new one. */
export function dropPdf(url: string) {
  const e = docs.get(url)
  if (!e) return
  docs.delete(url)
  if (e.users === 0) void e.task.destroy().catch(() => {})
}

/**
 * Backing-store scale for a canvas.
 *
 * Rendering at device resolution is what keeps the page sharp, but zoom × DPR
 * is also what allocates memory, and unbounded it is ~200MB a page at high
 * zoom. The budget is therefore in *pixels*, not in scale: below it you always
 * get the full device resolution, and above it the scale degrades smoothly
 * rather than falling off a fixed cliff.
 *
 * A flat scale cap gets this backwards — it costs nothing on a small page and
 * bites hardest exactly when someone is zooming in to read a figure.
 */
export const MAX_CANVAS_PIXELS = 16e6 // ≈64MB at 4 bytes/px

export function renderScale(cssScale: number, pageW: number, pageH: number): number {
  const want = cssScale * (window.devicePixelRatio || 1)
  const pixels = pageW * want * pageH * want
  if (pixels <= MAX_CANVAS_PIXELS || pixels <= 0) return want
  return want * Math.sqrt(MAX_CANVAS_PIXELS / pixels)
}

export const ZOOM_MIN = 0.4
export const ZOOM_MAX = 5
export const ZOOM_STEP = 1.2

export const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
