import { useEffect, useMemo, useState } from 'react'
import { api, stream } from '../api'
import { Modal, Progress, Spinner, StreamLog } from './ui'
import { useStore, withToast } from '../store'
import type { WhatsNew as Found, WhatsNewPick } from '../types'
import { Segmented } from './controls'

type Sort = 'rank' | 'newest' | 'cited'

const SORTS: { key: Sort; label: string }[] = [
  { key: 'rank', label: 'Ranked' },
  { key: 'newest', label: 'Newest' },
  { key: 'cited', label: 'Most cited' },
]

const sorters: Record<Sort, (a: WhatsNewPick, b: WhatsNewPick) => number> = {
  rank: (a, b) => b.score.total - a.score.total,
  newest: (a, b) => (b.date || String(b.year ?? '')).localeCompare(a.date || String(a.year ?? '')),
  cited: (a, b) => b.citation_count - a.citation_count,
}

/**
 * What the field has done lately on this project's topic.
 *
 * One click, no form: the project already says what it is about. The last 6 or
 * 12 months, kept only if a top venue, a top lab or 50+ citations vouches for
 * a paper, and ranked by how many of those it has — plus how recent it is. It
 * is for keeping up, not for filing, so nothing is ticked until you tick it.
 */
export default function WhatsNew({ projectId, projectName, onClose }: {
  projectId: string
  projectName: string
  onClose: () => void
}) {
  const [months, setMonths] = useState<6 | 12>(6)
  const [sort, setSort] = useState<Sort>('rank')
  const [found, setFound] = useState<Found | null>(null)
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState(false)
  const [log, setLog] = useState<{ text: string; tone?: 'ok' | 'err' }[]>([])
  const [done, setDone] = useState(0)

  useEffect(() => {
    let live = true
    setBusy(true)
    setFound(null)
    setPicked(new Set())
    void withToast(api.whatsNew(projectId, months)).then((r) => {
      if (!live) return
      setBusy(false)
      if (r) setFound(r)
    })
    return () => {
      live = false
    }
  }, [projectId, months])

  const papers = useMemo(() => (found ? [...found.papers].sort(sorters[sort]) : []), [found, sort])
  const chosen = papers.filter((p) => picked.has(p.ref) && !p.in_project)

  const toggle = (ref: string) =>
    setPicked((s) => {
      const n = new Set(s)
      n.has(ref) ? n.delete(ref) : n.add(ref)
      return n
    })

  const add = async () => {
    setAdding(true)
    setLog([])
    setDone(0)
    const have = chosen.filter((p) => p.in_library)
    const fresh = chosen.filter((p) => !p.in_library)
    if (have.length) {
      await withToast(api.addToProject(projectId, have.map((p) => p.in_library)))
      setDone(have.length)
      setLog(have.map((p) => ({ text: `   · ${p.title.slice(0, 70)}  (already in library)` })))
    }
    if (fresh.length) {
      try {
        await stream('/papers/add-batch', { refs: fresh.map((p) => p.ref), project_id: projectId, with_pdf: true }, (e) => {
          if (e.type === 'item') {
            setDone(have.length + e.i)
            setLog((l) => [
              ...l,
              e.ok
                ? { text: `${String(e.i).padStart(2)} ✓ ${e.paper.title.slice(0, 70)}${e.pdf ? '  [pdf]' : ''}`, tone: 'ok' as const }
                : { text: `${String(e.i).padStart(2)} ✕ ${e.ref} — ${e.error}`, tone: 'err' as const },
            ])
          }
        })
      } catch (err) {
        useStore.getState().toast((err as Error).message, 'err')
      }
    }
    await useStore.getState().reloadProjects()
    setAdding(false)
    setAdded(true)
  }

  const footer = added ? (
    <button className="btn primary" onClick={onClose}>Done</button>
  ) : (
    <>
      <span className="tiny faint">
        {chosen.length ? `${chosen.length} selected` : 'Tick papers to add them to this project'}
      </span>
      <div className="topbar-spacer" />
      <button className="btn" onClick={onClose} disabled={adding}>Close</button>
      <button className="btn primary" onClick={add} disabled={adding || chosen.length === 0}>
        {adding ? <Spinner /> : `Add ${chosen.length || ''} to project`}
      </button>
    </>
  )

  return (
    <Modal title={`What's new · ${projectName}`} wide onClose={adding ? () => {} : onClose} footer={footer}>
      {!adding && !added && (
        <>
          <div className="wn-bar">
            <Segmented label="How far back" value={String(months)} disabled={busy}
              onChange={(m) => setMonths(m === '6' ? 6 : 12)}
              options={['6', '12'].map((m) => ({ key: m, label: `Last ${m} months` }))} />
            <Segmented label="Order" value={sort} onChange={setSort} options={SORTS} />
          </div>
          <p className="wn-rule">
            Papers from a top AI conference, a top lab, or with 50+ citations, screened for relevance to this
            project. Ranked by those three signals plus how recent each one is.
          </p>

          {busy ? (
            <div className="wn-wait">
              <Spinner /> Searching OpenAlex for the last {months} months — usually under a minute.
            </div>
          ) : found && papers.length === 0 ? (
            <p className="ov-empty">
              Nothing from the last {months} months cleared the bar
              {found.qualified === 0 ? '' : ' and was on topic'}.
              {months === 6 ? ' Try the last 12 months.' : ' A fuller project description gives the search more to go on.'}
            </p>
          ) : (
            <>
              <ul className="wn-list">
                {papers.map((p) => (
                  <Row key={p.ref} p={p} on={picked.has(p.ref)} toggle={() => toggle(p.ref)} />
                ))}
              </ul>
              {found && (
                <p className="tiny faint" style={{ marginTop: 10 }}>
                  {found.papers.length} of {found.candidates} recent hits · searched {found.queries.map((q) => `“${q}”`).join(', ')}
                  {found.model ? ` · screened by ${found.model}` : ' · no model answered, so these are not screened for relevance'}
                </p>
              )}
            </>
          )}
        </>
      )}

      {(adding || added) && (
        <>
          <Progress value={done} total={chosen.length} />
          <div style={{ marginTop: 10 }}><StreamLog lines={log} /></div>
          {added && <p className="tiny dim">New papers are read in the background; they fill in as each one is parsed.</p>}
        </>
      )}
    </Modal>
  )
}

/** Whether you have this one already, or were shown it before and passed. */
export function HaveMark({ p }: { p: { in_library: string; in_project?: boolean; seen?: WhatsNewPick['seen'] } }) {
  if (p.in_project) return <span className="have-mark have">In this project</span>
  if (p.in_library)
    return (
      <span className="have-mark lib" title="Already in your library — ticking it files the same copy here, nothing is downloaded twice">
        In library
      </span>
    )
  if (p.seen) {
    const when = new Date(p.seen.first)
    const day = Number.isNaN(when.getTime())
      ? ''
      : when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    return (
      <span
        className="have-mark seen"
        title={`Shown to you ${p.seen.times} time${p.seen.times === 1 ? '' : 's'} before, first on ${day}, and not added`}
      >
        Seen {day}
        {p.seen.times > 1 ? ` · ${p.seen.times}×` : ''}
      </span>
    )
  }
  return null
}

const fmtDate = (p: WhatsNewPick) => {
  if (!p.date) return p.year ? String(p.year) : 'n.d.'
  const d = new Date(p.date)
  return Number.isNaN(d.getTime()) ? p.date : d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
}

function Row({ p, on, toggle }: { p: WhatsNewPick; on: boolean; toggle: () => void }) {
  const s = p.score
  return (
    <li className={`wn-row${on ? ' on' : ''}${p.in_project ? ' have' : ''}`}>
      <input
        type="checkbox"
        checked={on || p.in_project}
        disabled={p.in_project}
        onChange={toggle}
        aria-label={`select ${p.title}`}
        title={p.in_project ? 'Already in this project' : undefined}
      />
      <div className="wn-body">
        <div className="wn-title">
          {p.url ? (
            <a href={p.url} target="_blank" rel="noreferrer">{p.title}</a>
          ) : (
            p.title
          )}
          <HaveMark p={p} />
        </div>
        <div className="wn-meta">
          {p.authors.slice(0, 3).join(', ')}
          {p.authors.length > 3 ? ' et al.' : ''} · {fmtDate(p)}
          {p.venue && !p.top_venue ? ` · ${p.venue}` : ''}
        </div>
        <div className="wn-badges">
          {p.top_venue && <span className="wn-badge venue">{p.top_venue}</span>}
          {p.labs.map((l) => (
            <span key={l} className="wn-badge lab">{l}</span>
          ))}
          {p.citation_count > 0 && (
            <span className={`wn-badge${p.cited ? ' cited' : ''}`}>{p.citation_count.toLocaleString()} citations</span>
          )}
        </div>
        {p.why && <div className="wn-why">{p.why}</div>}
      </div>
      <div
        className="wn-score"
        title={`venue ${s.venue} · labs ${s.labs} · citations ${s.cited} · recency ${s.recent}`}
      >
        {s.total.toFixed(1)}
      </div>
    </li>
  )
}
