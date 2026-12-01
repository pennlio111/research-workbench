import { memo, useEffect, useRef, useState } from 'react'
import type { PdfDoc } from './pdfDoc'

/**
 * The paper's pages, small, down the side — the fastest way through a long
 * paper: see the figure you want, click it, you are there.
 *
 * A thumbnail is drawn only when it scrolls into the rail's view, once, at a
 * small scale, and kept; a hundred-page paper costs nothing until you look.
 * The page you are on is outlined and kept in view as you read.
 */
const W = 112

function Thumb({ pdf, index, size, on, onPick }: {
  pdf: PdfDoc; index: number; size: { w: number; h: number }; on: boolean; onPick: (i: number) => void
}) {
  const box = useRef<HTMLButtonElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [drawn, setDrawn] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el || drawn) return
    let live = true
    const io = new IntersectionObserver((seen) => {
      if (!seen.some((s) => s.isIntersecting)) return
      io.disconnect()
      void (async () => {
        try {
          const page = await pdf.getPage(index + 1)
          const dpr = Math.min(2, window.devicePixelRatio || 1)
          const vp = page.getViewport({ scale: (W / page.getViewport({ scale: 1 }).width) * dpr })
          const c = canvas.current
          if (!c || !live) return
          c.width = Math.round(vp.width)
          c.height = Math.round(vp.height)
          await page.render({ canvas: c, viewport: vp }).promise
          if (live) setDrawn(true)
        } catch {
          /* a page that will not draw stays a blank sheet with its number */
        }
      })()
    }, { root: el.closest('.page-thumbs'), rootMargin: '300px 0px' })
    io.observe(el)
    return () => {
      live = false
      io.disconnect()
    }
  }, [pdf, index, drawn])

  useEffect(() => {
    if (on) box.current?.scrollIntoView({ block: 'nearest' })
  }, [on])

  return (
    <button ref={box} type="button" className={`page-thumb${on ? ' on' : ''}`} onClick={() => onPick(index)}
      title={`Page ${index + 1}`} style={{ aspectRatio: `${size.w} / ${size.h}` }}>
      <canvas ref={canvas} className={drawn ? 'drawn' : ''} />
      <span className="page-thumb-no">{index + 1}</span>
    </button>
  )
}

export default memo(function PageThumbs({ pdf, pages, current, onPick, onClose }: {
  pdf: PdfDoc
  pages: { w: number; h: number }[]
  current: number
  onPick: (page: number) => void
  onClose: () => void
}) {
  return (
    <nav className="page-thumbs" aria-label="Pages">
      <div className="page-thumbs-head">
        <span>Pages</span>
        <button type="button" className="btn ghost tiny" onClick={onClose} title="Hide the pages (N)" aria-label="Hide the pages">✕</button>
      </div>
      {pages.map((size, i) => (
        <Thumb key={i} pdf={pdf} index={i} size={size} on={i === current} onPick={onPick} />
      ))}
    </nav>
  )
})
