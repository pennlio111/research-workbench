import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Spinner } from './ui'
import { useStore, withToast } from '../store'
import type { LibraryHit, PaperHit } from '../types'

/**
 * Add a paper, from anywhere — by id, link, title, or a reference as printed.
 *
 * Papers arrive mid-reading: a reference in the paper open in front of you, a
 * title someone mentioned. An arXiv id, a DOI or a link is fetched outright.
 * Anything else — a title, or a whole reference copied out of a bibliography,
 * authors and all — is looked up in the scholarly indexes and the matches are
 * shown, each saying whether it is already in the library or this project, so
 * adding is one click on the right one rather than a guess.
 *
 * Or a few words about it — "the one that distils memory tips into the
 * policy" — which go to your library first, then to DeepSeek's web search and
 * a model's guess at the paper meant, each confirmed against the indexes.
 *
 * It used to capture ideas and log trajectory steps too. Both had better homes
 * that say where the thing went — the Studio's board for ideas, the trajectory
 * for steps — and a box that routed by guessing left you unsure where your
 * words had landed.
 */

const ARXIV = /(?:arxiv[.:/ ]|^)(\d{4}\.\d{4,5})(v\d+)?/i
const DOI = /\b10\.\d{4,9}\/\S+/
const URL_RE = /^https?:\/\/\S+$/i

/** An identifier that can be fetched without a search. */
const direct = (t: string) => !t.includes('\n') && (ARXIV.test(t) || DOI.test(t) || URL_RE.test(t))

export default function Capture({ onClose, initial = '' }: { onClose: () => void; initial?: string }) {
  const { projectId, projects, toast, reloadHealth } = useStore()
  const navigate = useNavigate()
  const [text, setText] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [hits, setHits] = useState<PaperHit[] | null>(null)
  const [mine, setMine] = useState<LibraryHit[]>([])
  const [note, setNote] = useState('')
  const [adding, setAdding] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)

  const project = projects.find((p) => p.id === projectId)
  const t = text.trim()
  const isDirect = direct(t)

  useEffect(() => {
    ref.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // A new query is a new search: old matches would answer the wrong one.
  useEffect(() => {
    setHits(null)
    setMine([])
    setNote('')
  }, [text])

  const add = async (r: string, title = '') => {
    setAdding(r)
    const res = await withToast(api.addPaper({ ref: r, project_id: projectId }))
    setAdding('')
    if (!res) return
    toast(
      res.queued
        ? `Added “${(res.paper.title || title).slice(0, 48)}” to ${project?.name ?? 'the library'} — reading it now`
        : `Already in the library: ${(res.paper.title || title).slice(0, 48)}`,
      'ok',
    )
    void reloadHealth()
    onClose()
  }

  const find = async () => {
    if (!t || busy) return
    if (isDirect) return add(t)
    setBusy(true)
    // A reference pasted over several lines is still one reference.
    const r = await withToast(api.lookup(t.replace(/\s+/g, ' '), projectId, { ai: true, library: true }))
    setBusy(false)
    if (!r) return
    setHits(r.results)
    setMine(r.library ?? [])
    setNote(r.error || r.note || '')
  }

  // Opened with a reference already in it (from the reader): look it up at once.
  const searched = useRef(false)
  useEffect(() => {
    if (initial.trim() && !searched.current) {
      searched.current = true
      void find()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="backdrop capture-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="capture" role="dialog" aria-label="Add a paper">
        <div className="capture-head">
          <span className="micro">Add a paper to {project?.name ?? 'the library'}</span>
          <div className="topbar-spacer" />
          {t && <span className="chip dim">{isDirect ? 'fetch directly' : 'search by title or description'}</span>}
        </div>

        <textarea data-no-rewrite
          data-no-mention
          ref={ref}
          className="capture-input"
          rows={3}
          value={text}
          placeholder={'An arXiv id, DOI or link — a title or reference — or a few words about the paper.'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void find()
            }
          }}
        />

        {busy && !hits && (
          <p className="tiny faint pad">Searching your library, the indexes and the web — a description takes a few seconds…</p>
        )}

        {mine.length > 0 && (
          <div className="capture-hits capture-mine">
            <div className="micro capture-group">In your library</div>
            {mine.map((m) => (
              <div key={m.paper_id} className="capture-hit">
                <div className="capture-hit-text">
                  <div className="capture-hit-title">{m.title}</div>
                  <div className="tiny faint">
                    {[m.author_line, m.year, m.matched.length ? `matched in ${m.matched.join(', ')}` : ''].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <button className="btn ghost tiny" onClick={() => { onClose(); navigate(`/paper/${m.paper_id}`) }}
                  title={m.in_project ? 'In this project — open it' : 'In your library — open it'}>
                  open ↗
                </button>
              </div>
            ))}
          </div>
        )}

        {hits && (
          <div className="capture-hits">
            {mine.length > 0 && hits.length > 0 && <div className="micro capture-group">Found</div>}
            {hits.length === 0 && <p className="tiny dim pad">{note || 'Nothing found. Try other words, its arXiv id or DOI.'}</p>}
            {hits.length > 0 && note && <p className="tiny faint capture-note">{note}</p>}
            {hits.map((h, i) => (
              <div key={`${h.ref}-${i}`} className="capture-hit">
                <div className="capture-hit-text">
                  <div className="capture-hit-title">{h.title}</div>
                  <div className="tiny faint">
                    {h.via && (
                      <span className="chip dim capture-via" title={h.via === 'ai'
                        ? 'Named by the model from your description, and confirmed in OpenAlex'
                        : 'Found by DeepSeek web search, and resolved to its record'}>
                        {h.via === 'ai' ? 'AI pick' : 'web'}
                      </span>
                    )}
                    {[h.authors.slice(0, 3).join(', ') + (h.authors.length > 3 ? ' et al.' : ''), h.year, h.venue]
                      .filter(Boolean).join(' · ')}
                  </div>
                </div>
                {h.in_project ? (
                  <button className="btn ghost tiny" onClick={() => { onClose(); navigate(`/paper/${h.in_library}`) }}
                    title="Already in this project — open it">
                    in project ↗
                  </button>
                ) : (
                  <button className="btn tiny" disabled={!!adding} onClick={() => void add(h.ref, h.title)}
                    title={h.in_library ? `Already in the library — file it under ${project?.name ?? 'this project'} too` : 'Add it and read it in the background'}>
                    {adding === h.ref ? <Spinner /> : h.in_library ? '+ to project' : '+ add'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="capture-foot">
          <span className="tiny faint">
            {isDirect ? 'Fetched and read in the background.' : 'Your library, the title indexes, DeepSeek web search and an AI pick — choose the right one.'}
          </span>
          <div className="topbar-spacer" />
          <span className="tiny faint mono">↵</span>
          <button className="btn primary" onClick={() => void find()} disabled={!t || busy || !!adding}>
            {busy || (isDirect && adding) ? <Spinner /> : isDirect ? 'Add paper' : 'Find'}
          </button>
        </div>
      </div>
    </div>
  )
}
