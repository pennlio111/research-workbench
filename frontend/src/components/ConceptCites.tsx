/**
 * The concepts a note or comment cites, and what else is about them.
 *
 * Citing a concept with @ (`[@credit assignment](#/concepts?c=…)`) ties what
 * you wrote to the shared vocabulary: the passage joins that concept on the
 * concept map, and here, under the box, the rest of the library on it turns up
 * — the papers resting on it, your other comments and notes that cite or name
 * it, and entries with a similar name that may be the same idea.
 */

import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useStore } from '../store'
import type { ConceptRelated } from '../types'

const CITE = /\]\(#\/concepts\?c=([A-Za-z0-9_:%.-]+)\)/g

export const citedConcepts = (text: string): string[] =>
  [...new Set([...(text || '').matchAll(CITE)].map((m) => m[1]))]

export default function ConceptCites({ text, markId = '', thoughtId = '', onGo }: {
  text: string
  /** The mark or note being written, left out of its own "also about". */
  markId?: string
  thoughtId?: string
  /** Called before leaving for something listed (a popover closes itself). */
  onGo?: () => void
}) {
  const navigate = useNavigate()
  const projectId = useStore((s) => s.projectId)
  const ids = useMemo(() => citedConcepts(text), [text])
  const key = ids.join(',')
  const [rel, setRel] = useState<Record<string, ConceptRelated>>({})
  const [open, setOpen] = useState<string | null>(null)

  useEffect(() => {
    if (!ids.length) return
    let live = true
    const t = window.setTimeout(() => {
      void Promise.all(ids.map((id) => api.conceptRelated(id, { mark: markId, thought: thoughtId })
        .then((r) => [id, r] as const).catch(() => null)))
        .then((rs) => live && setRel(Object.fromEntries(rs.filter(Boolean) as [string, ConceptRelated][])))
    }, 300)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [key, markId, thoughtId, projectId]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!ids.length) return null
  const go = (path: string) => {
    onGo?.()
    navigate(path)
  }

  return (
    <div className="ccites" onMouseDown={(e) => e.preventDefault()}>
      {ids.map((id) => {
        const r = rel[id]
        if (!r?.concept) return null
        const c = r.concept
        const others = r.comments.length + r.notes.length
        const on = open === id
        return (
          <div key={id} className={`ccite${on ? ' on' : ''}`}>
            <div className="ccite-row">
              <button className="ccite-name" onClick={() => go(`/concepts?c=${id}`)} title="Open it on the concept map">
                ❖ {c.name}
              </button>
              <button className="ccite-count" onClick={() => setOpen(on ? null : id)} aria-expanded={on}
                title={on ? 'Hide' : 'What else is about this concept'}>
                {r.papers.length ? `${r.papers.length} paper${r.papers.length === 1 ? '' : 's'}` : 'no papers yet'}
                {others ? ` · ${others} of yours` : ''}
                {r.similar.length ? ` · ${r.similar.length} alike` : ''} {on ? '▴' : '▾'}
              </button>
            </div>
            {on && (
              <div className="ccite-list">
                {r.papers.map((p) => (
                  <button key={`p${p.paper_id}`} className="ccite-item" onClick={() => go(`/paper/${p.paper_id}${p.page ? `?page=${p.page}` : ''}`)}>
                    <span className="ccite-g">📄</span>{p.title}{p.year ? ` (${p.year})` : ''}
                    {p.role === 'mine' && <span className="faint"> · your mark</span>}
                  </button>
                ))}
                {r.comments.map((m) => (
                  <button key={`m${m.mark_id}`} className="ccite-item" onClick={() => go(`/paper/${m.paper_id}?mark=${m.mark_id}`)}>
                    <span className="ccite-g">◆</span>{m.text || '(a mark)'} <span className="faint">— {m.title.slice(0, 40)}, p.{m.page}</span>
                  </button>
                ))}
                {r.notes.map((n) => (
                  <button key={`n${n.thought_id}`} className="ccite-item" onClick={() => go(`/note/${n.thought_id}`)}>
                    <span className="ccite-g">✎</span>{n.title}
                  </button>
                ))}
                {r.similar.length > 0 && (
                  <div className="ccite-alike">
                    alike:{' '}
                    {r.similar.map((s) => (
                      <button key={s.id} className="ccite-chip" onClick={() => go(`/concepts?c=${s.id}`)}
                        title={s.gist || 'A concept with a similar name — the same idea? Merge them on the concept map.'}>
                        ❖ {s.name}
                      </button>
                    ))}
                  </div>
                )}
                {!r.papers.length && !others && !r.similar.length && (
                  <div className="faint tiny">Only here so far. Cite it again anywhere and the two are linked.</div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
