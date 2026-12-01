import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Note } from '../types'
import { Markdown } from './ui'

/**
 * What the app made or imported about a paper that is not a note of yours.
 *
 * The paper's Notes tab used to hold these beside the four notes you actually
 * wrote — the guide's older briefs, one-pagers, kept Ask answers, and the
 * arXiv comments a Zotero import carries ("Accepted by ICML 2025"). Your notes
 * live in the notebook now; these stay with the paper: the comment as one line
 * of its details, the write-ups folded at the foot of the Guide.
 */
export default function PaperExtras({ paperId }: { paperId: string }) {
  const [notes, setNotes] = useState<Note[]>([])
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void api.notes(paperId).then((n) => live && setNotes(n)).catch(() => {})
    return () => {
      live = false
    }
  }, [paperId])

  const imported = notes.filter((n) => n.model === 'zotero' && n.kind !== 'moved')
  const written = notes.filter((n) => n.model && n.model !== 'zotero' && n.kind !== 'moved')
  if (!imported.length && !written.length) return null

  return (
    <section className="guide-sec paper-extras">
      {imported.map((n) => (
        <div key={n.id} className="extras-comment tiny" title="From the paper's record, imported from Zotero">
          <span className="faint">Comment · </span>
          {(n.content || n.title).replace(/^Comment:\s*/i, '')}
        </div>
      ))}
      {written.length > 0 && (
        <details className="extras-writeups">
          <summary className="tiny faint">
            Earlier AI write-ups · {written.length}
          </summary>
          {written.map((n) => (
            <div key={n.id} className="extras-writeup">
              <button className="linkish tiny" onClick={() => setOpen(open === n.id ? null : n.id)}>
                {open === n.id ? '▾' : '▸'} {n.title || n.kind}
                <span className="faint"> · {n.kind.replace('_', ' ')} · {n.created_at.slice(0, 10)}</span>
              </button>
              {open === n.id && <Markdown>{n.content}</Markdown>}
            </div>
          ))}
        </details>
      )}
    </section>
  )
}
