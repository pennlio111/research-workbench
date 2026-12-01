import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { projectPath } from '../nav'
import { isTyping } from '../keys'
import { plainTitle } from '../plainTitle'
import { useStore, withToast } from '../store'
import type { DiscoverProject, FeedItem, FeedStage } from '../types'
import AlsoFor from '../components/home/AlsoFor'
import { ago } from '../components/time'

/**
 * Track › Discover: this project's weekly finds, one at a time.
 *
 * A list of eight abstracts is a wall; the feed is read the way a stack of
 * papers on a desk is — the one in front, in full (what it does, the model's
 * line on why it matters here, the whole abstract), and the rest as a short
 * queue beside it. Keep (K) or dismiss (D) moves on to the next; J and ← / →
 * step through without deciding.
 */
type Filter = 'decide' | 'kept' | 'dismissed'
const READ_WORD: Record<string, string> = { must: 'read now', worth: 'worth a read', skim: 'skim' }

export default function DiscoverPage() {
  const projectId = useStore((s) => s.projectId)
  const project = useStore((s) => s.projects.find((x) => x.id === s.projectId))
  const [p, setP] = useState<DiscoverProject | null | undefined>(undefined)
  const [filter, setFilter] = useState<Filter>('decide')
  const [at, setAt] = useState('')
  const load = useCallback(async () => {
    const r = await api.discover(projectId).catch(() => null)
    setP(r?.projects[0] ?? null)
  }, [projectId])
  useEffect(() => { void load() }, [load])
  const live = !!p && (p.running || p.queued)
  useEffect(() => {
    if (!live) return
    const t = window.setInterval(() => void load(), 4000)
    return () => window.clearInterval(t)
  }, [live, load])

  const items = useMemo(() => (p?.items ?? [])
    .filter((i) => (filter === 'decide' ? i.stage === 'new' || i.stage === 'seen' : i.stage === filter))
    .sort((a, b) => (b.score.total ?? 0) - (a.score.total ?? 0)), [p, filter])
  const cur = items.find((i) => i.id === at) ?? items[0]
  const idx = cur ? items.indexOf(cur) : -1

  // In front is seen.
  useEffect(() => {
    if (cur?.stage === 'new') {
      void api.discoverStage(cur.id, 'seen').then(() => setP((x) => x && { ...x, items: x.items.map((i) => (i.id === cur.id ? { ...i, stage: 'seen' } : i)) })).catch(() => {})
    }
  }, [cur?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const step = (d: number) => {
    if (!items.length) return
    setAt(items[(idx + d + items.length) % items.length].id)
  }
  const decide = async (stage: FeedStage) => {
    if (!cur) return
    const next = items[idx + 1] ?? items[idx - 1]
    const r = await withToast(api.discoverStage(cur.id, stage))
    if (!r) return
    if (stage === 'kept') useStore.getState().toast(r.added ? 'Added to the library and this project, to read' : 'Kept — already in your library', 'ok')
    setAt(next && next.id !== cur.id ? next.id : '')
    await load()
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      if (filter === 'decide' && e.key === 'k') { e.preventDefault(); void decide('kept') }
      else if (filter === 'decide' && e.key === 'd') { e.preventDefault(); void decide('dismissed') }
      else if (e.key === 'j' || e.key === 'ArrowRight') { e.preventDefault(); step(1) }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const pull = async () => {
    const r = await withToast(api.discoverPull(projectId))
    if (r?.queued) useStore.getState().toast('Looking for new papers…', 'ok')
    await load()
  }

  if (p === undefined) return <div className="view"><p className="faint tiny dp-pad">loading…</p></div>
  if (p === null) {
    return (
      <div className="view">
        <p className="faint tiny dp-pad">
          {project && project.status !== 'active'
            ? <>This project is {project.status}, and the feed runs only for active ones — change it in <Link to={projectPath(project, 'settings')}>Settings</Link>.</>
            : 'The feed runs for active projects with papers in them. Add a few papers and it will look weekly.'}
        </p>
      </div>
    )
  }
  const waiting = p.counts.new + p.counts.seen
  return (
    <div className="view">
      <div className="toolbar dp-bar">
        <div className="seg">
          {(['decide', 'kept', 'dismissed'] as Filter[]).map((f) => (
            <button key={f} className={`seg-btn${filter === f ? ' on' : ''}`} onClick={() => { setFilter(f); setAt('') }}>
              {f === 'decide' ? 'To decide' : f === 'kept' ? 'Kept' : 'Dismissed'}{' '}
              <span className="seg-n">{f === 'decide' ? waiting : p.counts[f]}</span>
            </button>
          ))}
        </div>
        <span className="tiny faint" title={p.best.length ? `Steered by your best-rated papers here: ${p.best.join('; ')}` : ''}>
          {p.running ? 'looking now…' : p.queued ? 'queued' : p.last_at ? `found ${ago(p.last_at)}` : 'not run yet'}
          {p.next_at && !live ? ` · next ${inDays(p.next_at)}` : ''}
          {p.best.length ? ` · steered by ${p.best.length} of your best` : ''}
        </span>
        <div className="topbar-spacer" />
        <button className="btn tiny" onClick={() => void pull()} disabled={live} title="Look now rather than wait for the week">⟳ look now</button>
      </div>
      {p.watching === false && (
        <div className="dp-off">
          <span className="tiny">Discover is off for this project — nothing runs on its own. “Look now” still works.</span>
          <button className="btn tiny" onClick={async () => {
            if (await withToast(api.discoverWatch(p.id, true), 'Discover on — it looks weekly')) {
              void load()
              void useStore.getState().reloadProjects()
            }
          }}>Turn on</button>
        </div>
      )}
      <div className="view-body dp-body">
        {!cur ? (
          <div className="dp-empty">
            <p>{filter === 'decide' ? (p.last_at ? 'All decided. New finds come weekly.' : 'No finds yet — “look now”, or wait for the weekly run.')
              : filter === 'kept' ? 'Nothing kept yet.' : 'Nothing dismissed.'}</p>
          </div>
        ) : (
          <div className="dp-split">
            <nav className="dp-queue" aria-label="The finds">
              {items.map((i, n) => (
                <button key={i.id} className={`dp-q${i.id === cur.id ? ' on' : ''}`} onClick={() => setAt(i.id)}>
                  <span className="dp-q-n">{n + 1}</span>
                  <span className="dp-q-t">{plainTitle(i.title)}</span>
                  <span className="dp-q-m">
                    {i.stage === 'new' && <i className="dp-new" aria-label="new" />}
                    {i.signals.read && <span className={`dsc-read ${i.signals.read}`}>{READ_WORD[i.signals.read]}</span>}
                    {i.in_library && i.stage !== 'kept' && <span className="dsc-inlib" title="Already in your library">in library</span>}
                    <span className="dp-q-score" title="score: venue, labs, citations, recency, and closeness to your best papers">{i.score.total ?? '—'}</span>
                  </span>
                </button>
              ))}
            </nav>
            <Focus i={cur} n={idx + 1} of={items.length} filter={filter} onDecide={decide} onStep={step} />
          </div>
        )}
      </div>
    </div>
  )
}

function Focus({ i, n, of, filter, onDecide, onStep }: {
  i: FeedItem; n: number; of: number; filter: Filter; onDecide: (s: FeedStage) => Promise<void>; onStep: (d: number) => void
}) {
  const s = i.score
  const why = [s.venue ? `venue +${s.venue}` : '', s.labs ? `labs +${s.labs}` : '', s.cited ? `cited +${s.cited}` : '',
    s.recent ? `recent +${s.recent}` : '', s.like_yours ? `like your best +${s.like_yours}` : ''].filter(Boolean).join(' · ')
  const meta = [i.signals.top_venue || i.venue, i.date || i.year, (i.signals.labs ?? []).slice(0, 3).join(', '),
    i.signals.citations ? `${i.signals.citations} cited` : ''].filter(Boolean).join(' · ')
  return (
    <article className="dp-focus">
      <div className="dp-pos tiny faint">
        <button className="icon-btn" onClick={() => onStep(-1)} aria-label="Previous">‹</button>
        {n} of {of}
        <button className="icon-btn" onClick={() => onStep(1)} aria-label="Next">›</button>
        <span className="dp-score" title={why}>score {s.total ?? '—'}</span>
      </div>
      <AlsoFor i={i} />
      {i.in_library && i.stage !== 'kept' && (
        <div className="dp-inlib">
          Already in your library — <Link to={`/paper/${i.in_library}`}>open it</Link>; keeping it files it under this project, to read.
        </div>
      )}
      <h2 className="dp-title">
        {i.paper_id || i.in_library ? <Link to={`/paper/${i.paper_id || i.in_library}`}>{plainTitle(i.title)}</Link>
          : i.url ? <a href={i.url} target="_blank" rel="noreferrer">{plainTitle(i.title)}</a> : plainTitle(i.title)}
      </h2>
      <div className="dp-meta">{meta}</div>
      {i.authors.length > 0 && <div className="dp-authors tiny faint">{i.authors.slice(0, 6).join(', ')}{i.authors.length > 6 ? ' et al.' : ''}</div>}
      {i.comment && (
        <div className="dp-comment">
          <span className="dp-ai" title={`The model's quick comment${i.model ? ` · ${i.model}` : ''}`}>✦ why it matters here</span>
          <p>{i.comment}</p>
        </div>
      )}
      {i.abstract && (
        <section className="dp-abstract">
          <h3>Abstract</h3>
          <p>{i.abstract}</p>
        </section>
      )}
      <footer className="dp-acts">
        {filter === 'decide' ? (
          <>
            <button className="btn primary" onClick={() => void onDecide('kept')} title="Into the library and this project, marked to read (K)">＋ Keep · to read <kbd>K</kbd></button>
            <button className="btn ghost" onClick={() => void onDecide('dismissed')} title="Not for this project — never brought back (D)">Dismiss <kbd>D</kbd></button>
            <button className="btn ghost" onClick={() => onStep(1)} title="Decide later (J)">Later <kbd>J</kbd></button>
          </>
        ) : filter === 'kept' ? (
          i.paper_id && <Link className="btn" to={`/paper/${i.paper_id}`}>Open it ↗</Link>
        ) : (
          <button className="btn ghost" onClick={() => void onDecide('seen')}>↶ Bring back</button>
        )}
      </footer>
    </article>
  )
}

const inDays = (iso: string) => {
  const d = Math.round((new Date(iso).getTime() - Date.now()) / 86400000)
  return d <= 0 ? 'due now' : d === 1 ? 'tomorrow' : `in ${d} days`
}
