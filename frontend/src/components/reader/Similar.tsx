import { useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import type { Neighbour } from '../../types'
import { Spinner } from '../ui'

/**
 * The five papers you already have that are most like this one.
 *
 * Which they are is computed and costs nothing, and the concepts they share
 * say why. No model is asked to compare each pair: the close reading is kept
 * for your anchor papers, in Anchors & sources. A gist written before that
 * still shows as one line.
 */
export default function SimilarPapers({ paperId, onOpenPaper, named }: {
  paperId: string
  projectId?: string
  onOpenPaper: (id: string) => void
  /** Papers the abstract notes say to compare with — marked here, so the two
   *  halves of "how does this sit next to that" point at each other. */
  named?: Set<string>
}) {
  const [rows, setRows] = useState<Neighbour[] | null>(null)
  const [problem, setProblem] = useState('')
  const current = useRef(paperId)
  current.current = paperId

  useEffect(() => {
    setRows(null)
    setProblem('')
    api.neighbours(paperId).then(
      (r) => current.current === paperId && setRows(r.neighbours),
      (e) => current.current === paperId && setProblem(e instanceof Error ? e.message : String(e)),
    )
  }, [paperId])

  if (rows?.length === 0) return null
  return (
    <section className="guide-col similar" aria-label="Similar papers in your library">
      <div className="card">
        <div className="card-head">
          <span className="card-title">Similar in your library</span>
        </div>
        {problem && <div className="tiny" style={{ color: 'var(--warn)' }}>{problem}</div>}
        {!rows && !problem && <Spinner />}
        {rows?.map((n) => (
          <div key={n.paper_id} className="similar-row">
            <button className="similar-title" onClick={() => onOpenPaper(n.paper_id)}>
              {n.title} {n.year ? <span className="faint">({n.year})</span> : null}
            </button>
            {named?.has(n.paper_id) && (
              <span className="chip dim similar-named" title="An abstract note says to compare with this paper">
                ⇄ named on the abstract
              </span>
            )}
            {n.gist ? (
              <div className="similar-gist">
                {n.relation && <span className="chip dim">{n.relation}</span>} {n.gist}
              </div>
            ) : n.shared.length > 0 ? (
              <div className="similar-why">shares {n.shared.join(', ')}</div>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  )
}
