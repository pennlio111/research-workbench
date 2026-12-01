import { useEffect, useRef, useState } from 'react'
import { loadPdf, type PdfDoc } from './reader/pdfDoc'

/**
 * A PDF shown as it is, page after page, at the width it is given — the
 * reader's PDF.js, without the reader. For a note that is an imported PDF:
 * its pages are its content, so nothing is re-flowed or re-typeset. Pages are
 * drawn as they come into view (a long, drawn-not-typed PDF is heavy).
 */
export default function PdfPages({ url }: { url: string }) {
  const [doc, setDoc] = useState<PdfDoc | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    const h = loadPdf(url)
    h.promise.then(setDoc, (e) => setErr(String(e?.message ?? e)))
    return h.cancel
  }, [url])
  if (err) return <p className="tiny bad">Could not open the PDF — {err}</p>
  if (!doc) return <p className="tiny faint">opening the PDF…</p>
  return (
    <div className="pdfp">
      {Array.from({ length: doc.numPages }, (_, i) => <Page key={i} doc={doc} n={i + 1} />)}
    </div>
  )
}

function Page({ doc, n }: { doc: PdfDoc; n: number }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState(1.414)
  const [seen, setSeen] = useState(n <= 2)
  const drawn = useRef(0)

  useEffect(() => {
    void doc.getPage(n).then((p) => {
      const v = p.getViewport({ scale: 1 })
      setRatio(v.height / v.width)
    })
  }, [doc, n])

  useEffect(() => {
    const el = box.current
    if (!el || seen) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '600px' })
    io.observe(el)
    return () => io.disconnect()
  }, [seen])

  useEffect(() => {
    const el = box.current
    const c = canvas.current
    if (!seen || !el || !c) return
    let task: { cancel: () => void; promise: Promise<void> } | null = null
    const draw = async () => {
      const width = el.clientWidth
      if (!width || Math.abs(width - drawn.current) < 4) return
      drawn.current = width
      const page = await doc.getPage(n)
      const base = page.getViewport({ scale: 1 })
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const vp = page.getViewport({ scale: (width / base.width) * dpr })
      c.width = Math.floor(vp.width)
      c.height = Math.floor(vp.height)
      task?.cancel()
      task = page.render({ canvas: c, canvasContext: c.getContext('2d')!, viewport: vp } as never)
      await task.promise.catch(() => {})
    }
    void draw()
    const ro = new ResizeObserver(() => void draw())
    ro.observe(el)
    return () => { ro.disconnect(); task?.cancel() }
  }, [seen, doc, n])

  return (
    <div ref={box} className="pdfp-page" style={{ aspectRatio: `1 / ${ratio}` }}>
      <canvas ref={canvas} />
      <span className="pdfp-n">{n}</span>
    </div>
  )
}
