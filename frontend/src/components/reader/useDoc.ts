import { useCallback, useEffect, useState } from 'react'
import { api, type Edition } from '../../api'
import { loadPdf, type PdfDoc } from './pdfDoc'
import type { DocLink, Paper } from '../../types'

export interface DocShape {
  pages: { w: number; h: number }[]
  outline: { level: number; title: string; page: number }[]
}

export interface LoadedDoc {
  paper: Paper | null
  doc: DocShape | null
  pdf: PdfDoc | null
  links: DocLink[]
  loading: boolean
  error: string
  /** Re-read this paper's record — not its PDF, and not its marks, which the
   *  pane's own marking owns. Tagging it from the compare bar changes the
   *  record, and a pane still showing the tags it had before the gesture is a
   *  pane saying the gesture did not work. */
  refresh: () => void
}

const EMPTY: LoadedDoc = {
  paper: null, doc: null, pdf: null, links: [],
  loading: false, error: '', refresh: () => {},
}

/**
 * Everything needed to *show* a paper, for a paper that is not the one being read.
 *
 * The reader's own loader does this and eleven other things — the guide, the
 * concepts, the seat, the back stack, a dozen resets — because it is opening a
 * desk, not a view. A second view needs three calls and no ceremony: the record
 * (for its title), the page boxes (to lay the stack out before a single page
 * has rendered) and the PDF itself. The marks are deliberately not here: they
 * belong to whoever is going to *write* them, which since the pane learned to
 * mark is the pane's own `useMarking`.
 *
 * Passing `null` is a first-class state, not an edge case: it is what the pane
 * holds when it is a second view of the paper already open, which is the pane's
 * older and still most common job. Hooks cannot be called conditionally, so the
 * emptiness has to live in here rather than at the call site.
 */
export function useDoc(id: string | null, edition?: Edition): LoadedDoc {
  const [paper, setPaper] = useState<Paper | null>(null)
  const [doc, setDoc] = useState<DocShape | null>(null)
  const [pdf, setPdf] = useState<PdfDoc | null>(null)
  const [links, setLinks] = useState<DocLink[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!id) {
      setPaper(null); setDoc(null); setPdf(null); setLinks([])
      setLoading(false); setError('')
      return
    }
    let alive = true
    setPaper(null); setDoc(null); setPdf(null); setLinks([])
    setLoading(true); setError('')

    Promise.all([api.paper(id), api.doc(id, edition)])
      .then(([p, d]) => {
        if (!alive) return
        setPaper(p)
        setDoc(d)
        setLoading(false)
      })
      .catch((e: Error) => {
        if (!alive) return
        setError(e.message)
        setLoading(false)
      })

    // Cross-references are a convenience here, not the point — a pane that
    // cannot resolve "§3.2" is still a second paper on the screen — so a
    // failure is swallowed rather than shown.
    api.docLinks(id, edition).then((r) => alive && setLinks(r.links)).catch(() => {})

    const task = loadPdf(api.pdfUrl(id, edition))
    task.promise.then((d) => alive && setPdf(d)).catch((e: Error) => alive && setError(e.message))
    return () => {
      alive = false
      task.cancel()
    }
  }, [id, edition])

  /** The record, never the document. The page boxes and the PDF do not change
   *  under a paper that is already open, and re-fetching a PDF to pick up one
   *  tag is a megabyte spent on a word. */
  const refresh = useCallback(() => {
    if (!id) return
    api.paper(id).then(setPaper).catch(() => {})
  }, [id])

  return id ? { paper, doc, pdf, links, loading, error, refresh } : EMPTY
}
