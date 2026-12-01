import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useStore } from '../store'
import type { MyConcept, MyConcepts } from '../types'
import { RecallDrill } from './Concepts'
import { Markdown } from '../components/ui'
import { plainTitle } from '../plainTitle'

/**
 * Think › Concept bank: every concept you labelled (◆ concept on a passage),
 * each with what you wrote about it and the papers it points to —
 *
 *   marked in   where you labelled it (the passage, your note, a jump to it)
 *   linked      papers its note links to (@-links, ⛓ links)
 *   also in     papers here whose title or abstract names it
 *
 * Nothing in it is the model's. Recall tests you on them.
 */
type Scope = 'here' | 'everything'

export function useMyConcepts(scope: Scope) {
  const projectId = useStore((s) => s.projectId)
  const [data, setData] = useState<MyConcepts | null>(null)
  useEffect(() => {
    setData(null)
    void api.myConcepts(scope === 'here' ? projectId : '').then(setData).catch(() => setData({ concepts: [], papers: {} }))
  }, [scope, projectId])
  return data
}

export function ScopeSwitch({ scope, setScope }: { scope: Scope; setScope: (s: Scope) => void }) {
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId))
  return (
    <div className="seg">
      <button className={`seg-btn${scope === 'here' ? ' on' : ''}`} onClick={() => setScope('here')}>{project?.name ?? 'this project'}</button>
      <button className={`seg-btn${scope === 'everything' ? ' on' : ''}`} onClick={() => setScope('everything')}>everything</button>
    </div>
  )
}

export const LABEL_HINT = 'Label a concept while reading: select its words, then ◆ Concept in the bar that appears.'

export default function ConceptBank() {
  const navigate = useNavigate()
  const projectId = useStore((s) => s.projectId)
  // ⌘K lands here with ?q=<concept>&scope=everything.
  const [params] = useSearchParams()
  const [scope, setScope] = useState<Scope>(params.get('scope') === 'everything' ? 'everything' : 'here')
  const [q, setQ] = useState(params.get('q') ?? '')
  useEffect(() => {
    if (params.get('q') !== null) setQ(params.get('q') ?? '')
    if (params.get('scope') === 'everything') setScope('everything')
  }, [params])
  const [recall, setRecall] = useState(false)
  const data = useMyConcepts(scope)

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase()
    return [...(data?.concepts ?? [])].sort((a, b) => a.name.localeCompare(b.name)).filter((c) => !term || c.name.toLowerCase().includes(term)
      || c.marks.some((m) => `${m.quote} ${m.comment}`.toLowerCase().includes(term))
      || (c.notes ?? []).some((n) => `${n.title} ${n.line}`.toLowerCase().includes(term)))
  }, [data, q])

  return (
    <div className="view">
      <div className="toolbar cb-bar">
        <ScopeSwitch scope={scope} setScope={setScope} />
        <input className="input cb-find" placeholder="Find a concept…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="tiny faint">{data ? `${data.concepts.length} concept${data.concepts.length === 1 ? '' : 's'} you labelled` : ''}</span>
        <div className="topbar-spacer" />
        <button className={`btn tiny${recall ? ' on' : ''}`} onClick={() => setRecall(!recall)}
          title="Test yourself: what each concept is, from memory, before you look">
          {recall ? '← the bank' : 'Recall'}
        </button>
      </div>
      <div className="view-body pad">
        {recall ? (
          <RecallDrill projectId={scope === 'here' ? projectId : ''} onGo={(pid) => navigate(`/paper/${pid}`)} />
        ) : !data ? (
          <p className="faint tiny">loading…</p>
        ) : shown.length === 0 ? (
          <div className="cb-empty">
            <p>{q ? 'No concept matches.' : 'No concepts labelled yet.'}</p>
            {!q && <p className="tiny faint">{LABEL_HINT}</p>}
          </div>
        ) : (
          <div className="cb-list">
            <div className="cb-head"><span>Concept</span><span>What it is</span><span>Papers</span></div>
            {shown.map((c) => <ConceptRow key={c.key} c={c} papers={data.papers} />)}
          </div>
        )}
      </div>
    </div>
  )
}

// Compared without spaces or hyphens: a PDF's text runs words together
// ("AdaptiveCurriculum") and breaks them at line ends ("re-flection").
const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
/** A passage worth showing: more than the concept's own words. */
const saysMore = (quote: string, name: string) => {
  const q = norm(quote)
  const n = norm(name.replace(/\([^)]*\)/g, ' '))
  return !!q && !(q === n || q.startsWith(n) || n.startsWith(q) || q.includes(n) && q.length < n.length + 12)
}

/** The papers a concept points to, as one line of chips: where you marked it
 *  (with the page), where its note links, and — dashed — where it is named. */
function Papers({ c, papers }: { c: MyConcept; papers: MyConcepts['papers'] }) {
  const title = (id: string) => plainTitle(papers[id]?.title ?? '') || 'a paper'
  const chip = (id: string, cls: string, page?: number, mark?: string) => (
    <Link key={`${cls}${id}`} className={`cb-paper ${cls}`} to={mark ? `/paper/${id}?mark=${mark}` : `/paper/${id}`}
      title={`${title(id)}${cls === 'names' ? ' — names it' : cls === 'linked' ? ' — your note links it' : ' — you marked it here'}`}>
      {page !== undefined ? <span className="cb-page">p.{page + 1} · </span> : null}{title(id).length > 42 ? `${title(id).slice(0, 40)}…` : title(id)}
    </Link>
  )
  return (
    <div className="cb-papers">
      {(c.notes ?? []).map((n) => (
        <Link key={`n${n.id}`} className="cb-paper noted" to={`/notebook?t=${n.id}`} title={`${n.title} — your note marks it ◆`}>
          ✎ {n.title.length > 42 ? `${n.title.slice(0, 40)}…` : n.title || 'a note'}
        </Link>
      ))}
      {c.marks.map((m) => chip(m.paper_id, 'marked', m.page, m.id))}
      {c.linked.map((id) => chip(id, 'linked'))}
      {c.names.map((id) => chip(id, 'names'))}
    </div>
  )
}

/** One concept as a row: its name, what you said it is, its papers. */
export function ConceptRow({ c, papers }: { c: MyConcept; papers: MyConcepts['papers'] }) {
  const notes = c.marks.map((m) => m.comment.trim()).filter(Boolean)
  // What your notes say about it: the line it was marked in, when it says more than the name.
  const lines = (c.notes ?? []).map((n) => n.line).filter((l) => saysMore(l, c.name))
  const quotes = c.marks.map((m) => m.quote).filter((q) => saysMore(q, c.name))
  return (
    <div className="cb-row" id={`concept-${c.key}`}>
      <div className="cb-name"><span className="cb-dia" aria-hidden>◆</span>{c.name}</div>
      <div className="cb-what">
        {notes.length || lines.length ? <>
          {notes.map((n, i) => <div key={i} className="cb-note"><Markdown>{n}</Markdown></div>)}
          {lines.map((l, i) => <div key={`l${i}`} className="cb-note"><Markdown>{l}</Markdown></div>)}
        </> : <span className="cb-none">no note yet — open its passage and write what it is</span>}
        {quotes.map((q, i) => <div key={i} className="cb-quote">“{q}”</div>)}
      </div>
      <Papers c={c} papers={papers} />
    </div>
  )
}

/** A concept on its own (the map's side panel): the same, stacked. */
export function ConceptCard({ c, papers }: { c: MyConcept; papers: MyConcepts['papers'] }) {
  return <div className="cb-card"><ConceptRow c={c} papers={papers} /></div>
}
