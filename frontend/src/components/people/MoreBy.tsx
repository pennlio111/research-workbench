import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { PaperHit } from '../../types'
import { Spinner } from '../ui'

/**
 * An author's recent work from OpenAlex, beyond what is in the library — each
 * row saying whether you have it, and one click to add it. Asked for only when
 * opened: it is a network call per author, free but not instant.
 */
export default function MoreBy({ author, name }: { author: string; name: string }) {
  const projectId = useStore((s) => s.projectId)
  const navigate = useNavigate()
  const [rows, setRows] = useState<PaperHit[] | null>(null)
  const [note, setNote] = useState('')
  const [added, setAdded] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState('')

  useEffect(() => {
    let alive = true
    setRows(null)
    setNote('')
    api.peopleMore(author, projectId).then(
      (r) => {
        if (!alive) return
        setRows(r.results)
        setNote(r.error || r.note || '')
      },
      (e) => alive && (setRows([]), setNote(e instanceof Error ? e.message : String(e))),
    )
    return () => {
      alive = false
    }
  }, [author, projectId])

  const add = async (h: PaperHit) => {
    setAdding(h.ref)
    const r = await withToast(api.addPaper({ ref: h.ref, project_id: projectId || undefined, with_pdf: true }))
    setAdding('')
    if (r) setAdded((s) => new Set(s).add(h.ref))
  }

  if (!rows) return <div className="more-by"><Spinner label={`asking OpenAlex for ${name}’s work`} /></div>
  return (
    <div className="more-by">
      {note && <div className="tiny faint">{note}</div>}
      {rows.length === 0 && !note && <div className="tiny faint">Nothing more in OpenAlex.</div>}
      {rows.map((h) => (
        <div key={h.ref || h.title} className="more-by-row">
          <div className="more-by-text">
            <div className="more-by-title">{h.title}</div>
            <div className="tiny faint">
              {[h.year, h.venue, h.citation_count ? `${h.citation_count} cited` : ''].filter(Boolean).join(' · ')}
            </div>
          </div>
          {h.in_library ? (
            <button className="btn ghost tiny" onClick={() => navigate(`/paper/${h.in_library}`)} title="In your library — open it">
              open ↗
            </button>
          ) : (
            <button className="btn tiny" disabled={!!adding || added.has(h.ref)} onClick={() => void add(h)}
              title="Add it to the library and read it in the background">
              {adding === h.ref ? <Spinner /> : added.has(h.ref) ? 'added' : '+ add'}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
