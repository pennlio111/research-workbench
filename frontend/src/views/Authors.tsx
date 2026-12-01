import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Segmented } from '../components/controls'
import MoreBy from '../components/people/MoreBy'
import { ScoreBadge, takeScore } from '../components/reader/Verdict'
import { Empty, Spinner } from '../components/ui'
import { projectPath, useDrillId } from '../nav'
import { useStore } from '../store'
import { READING_LABEL, type AuthorList, type PaperStatus } from '../types'

/** Most read first: the order the side panel lists a person's papers in. */
const STATUS_ORDER: Record<string, number> = { reading: 0, paused: 1, to_read: 2, read: 3, unread: 4 }

const years = (first: number | null, last: number | null) =>
  first ? `${first}${last && last !== first ? `–${last}` : ''}` : ''

/**
 * Every author in the library, one line each, most papers first. A line shows
 * how far you have got with their work (a dot per paper, coloured as the
 * library colours reading) and your average score from your verdicts; opening
 * it lists their papers here, and — a click further — what else they have
 * written lately (OpenAlex).
 */
export default function Authors() {
  const { projectId, projects } = useStore()
  const navigate = useNavigate()
  const project = projects.find((p) => p.id === projectId)
  const [scope, setScope] = useState<'project' | 'all'>('all')
  const [q, setQ] = useState('')
  const [min, setMin] = useState(2)
  const [data, setData] = useState<AuthorList | null>(null)
  const [error, setError] = useState('')
  const [takes, setTakes] = useState<Record<string, { body: string }>>({})
  const [focus, setFocus] = useDrillId('author')
  const [more, setMore] = useState(false)
  const scopeId = scope === 'project' ? projectId : ''

  useEffect(() => {
    let alive = true
    setData(null)
    api.peopleAuthors(scopeId).then(
      (d) => alive && (setData(d), setError('')),
      (e) => alive && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      alive = false
    }
  }, [scopeId])
  useEffect(() => {
    void api.verdicts().then(setTakes).catch(() => {})
  }, [])
  useEffect(() => setMore(false), [focus])

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return (data?.authors ?? []).filter((a) => (needle
      ? a.name.toLowerCase().includes(needle) || a.labs.some((l) => l.toLowerCase().includes(needle))
        || a.papers.some((p) => p.title.toLowerCase().includes(needle))
      : a.count >= min))
  }, [data, q, min])

  /** Your average score across their papers you have a verdict on. */
  const avg = (ids: string[]) => {
    const vs = ids.map((id) => (takes[id] ? takeScore(takes[id].body)?.value : undefined)).filter((v): v is number => v !== undefined)
    return vs.length ? { value: vs.reduce((s, v) => s + v, 0) / vs.length, n: vs.length } : null
  }

  const focused = focus ? data?.authors.find((a) => a.id === focus) ?? null : null

  return (
    <div className="view">
      <div className="toolbar">
        <span className="authors-title">Authors</span>
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            { key: 'project', label: project?.name ?? 'project', title: project?.name, disabled: !projectId },
            { key: 'all', label: 'all papers' },
          ]} />
        <input className="input" style={{ width: 240 }} type="search" placeholder="Find an author, lab or paper"
          value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find an author" />
        {!q && (
          <select className="select" style={{ width: 'auto' }} value={String(min)} onChange={(e) => setMin(Number(e.target.value))}
            aria-label="Fewest papers">
            {[1, 2, 3, 5].map((v) => <option key={v} value={v}>{v === 1 ? 'everyone' : `${v}+ papers`}</option>)}
          </select>
        )}
        <div className="topbar-spacer" />
        {data && <span className="tiny faint">{rows.length} of {data.total} authors</span>}
        {projectId && (
          <button className="btn ghost tiny" onClick={() => navigate(`${projectPath(project ?? { id: projectId })}/papers-map?map=people`)}
            title="The same people as a map">On the map</button>
        )}
      </div>

      <div className="split" style={{ gridTemplateColumns: focused ? 'minmax(0,1fr) 420px' : 'minmax(0,1fr)' }}>
        <div className="pane authors-pane">
          {!data && !error ? <div className="pad"><Spinner label="reading who wrote what" /></div>
            : error ? <Empty glyph="◎" title="Could not list authors">{error}</Empty>
            : rows.length === 0 ? <Empty glyph="◎" title="No one matches">{q ? 'Try another name.' : 'Try “everyone”.'}</Empty>
            : (
              <div className="authors-list" role="list">
                {rows.map((a) => {
                  const score = avg(a.papers.map((p) => p.id))
                  const read = a.papers.filter((p) => p.status === 'read').length
                  return (
                    <button key={a.id} role="listitem" className={`author-line${focus === a.id ? ' on' : ''}`}
                      onClick={() => setFocus(focus === a.id ? null : a.id)}>
                      <span className="author-name ellipsis">{a.name}</span>
                      <span className="chip dim">{a.count}</span>
                      <span className="tiny faint author-years">{years(a.first, a.last)}</span>
                      <span className="author-lab tiny faint ellipsis">{a.labs[0] ?? ''}</span>
                      <span className="author-dots" title={`${read} of ${a.papers.length} read`}>
                        {a.papers.slice(0, 12).map((p) => <i key={p.id} className={`author-dot ${p.status}`} />)}
                      </span>
                      <span className="author-score" title={score ? `Your average score over ${score.n} verdict${score.n === 1 ? '' : 's'}` : 'No verdict on their papers yet'}>
                        {score ? <span className={`my-score ${score.value >= 4 ? 'good' : score.value >= 2.5 ? 'mid' : 'low'}`}>{score.value.toFixed(1)}</span>
                          : <span className="faint">—</span>}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
        </div>

        {focused && (
          <aside className="pane people-side">
            <div className="people-side-head">
              <div className="people-side-name">{focused.name}</div>
              <button className="icon-btn" onClick={() => setFocus(null)} aria-label="Close">×</button>
            </div>
            <div className="tiny faint">
              {focused.count} paper{focused.count === 1 ? '' : 's'} here
              {focused.first ? ` · ${years(focused.first, focused.last)}` : ''}
            </div>
            {focused.labs.length > 0 && <div className="people-labs">{focused.labs.map((l) => <span key={l} className="chip dim">{l}</span>)}</div>}

            <div className="micro people-sec">Their papers here</div>
            {[...focused.papers].sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || (b.year ?? 0) - (a.year ?? 0))
              .map((p) => (
                <button key={p.id} className={`author-paper status-${p.status}`} onClick={() => navigate(`/paper/${p.id}`)}>
                  <span className={`read-word ${p.status}`}>{READING_LABEL[p.status as PaperStatus] ?? p.status}</span>
                  <span className="author-paper-title">
                    {p.starred && <span className="author-star">★ </span>}{p.title}
                    <span className="tiny faint"> · {p.year ?? '—'}</span>
                  </span>
                  <ScoreBadge body={takes[p.id]?.body} />
                </button>
              ))}

            <div className="micro people-sec">Beyond your library</div>
            {more ? <MoreBy author={focused.id} name={focused.name} />
              : <button className="btn tiny" onClick={() => setMore(true)} title="Their recent work, from OpenAlex">More by {focused.name.split(' ')[0]} ↗</button>}
          </aside>
        )}
      </div>
    </div>
  )
}
