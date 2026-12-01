import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { DiscoverFeed, DiscoverProject, FeedItem, FeedStage } from '../../types'
import { ago } from '../time'
import { accentVar } from '../Filing'
import { projectPath } from '../../nav'
import AlsoFor from './AlsoFor'
import { plainTitle } from '../../plainTitle'

/**
 * Discover: each week, recent papers near each project's thread — from a top
 * venue or lab, or already well cited — ranked partly by how close they are to
 * the papers you rated best in it (services/discover). Each shows its abstract
 * and the model's quick comment; you keep it (into the library and the
 * project, to read) or dismiss it (never brought back to that project).
 *
 * Stages: new → seen (shown to you) → kept | dismissed. "To decide" is new and
 * seen together; the new ones carry a dot until you have had them in view.
 */
type Filter = 'decide' | 'kept' | 'dismissed'
const READ_WORD: Record<string, string> = { must: 'read now', worth: 'worth a read', skim: 'skim' }

export default function Discover() {
  const [feed, setFeed] = useState<DiscoverFeed | null>(null)
  const [at, setAt] = useState('')
  const [filter, setFilter] = useState<Filter>('decide')
  const load = useCallback(() => api.discover().then(setFeed).catch(() => {}), [])
  useEffect(() => { void load() }, [load])

  const projects = feed?.projects ?? []
  const pick = projects.find((p) => p.id === at) ?? [...projects].sort((a, b) => waiting(b) - waiting(a))[0]
  // While a run is going, look again every few seconds.
  const live = projects.some((p) => p.running || p.queued)
  useEffect(() => {
    if (!live) return
    const t = window.setInterval(() => void load(), 4000)
    return () => window.clearInterval(t)
  }, [live, load])

  if (!feed || !projects.length) return null
  return (
    <section className="hm-sec dsc" aria-label="Discover">
      <h2 className="hm-h">
        Discover
        <span className="hm-sub">new near each project, weekly · steered by the papers you rated best</span>
      </h2>
      <div className="dsc-tabs" role="tablist">
        {projects.map((p) => (
          <button key={p.id} role="tab" aria-selected={p.id === pick?.id}
            className={`dsc-tab${p.id === pick?.id ? ' on' : ''}`} onClick={() => { setAt(p.id); setFilter('decide') }}>
            <span className="rail-dot" style={{ background: accentVar(p.accent) }} aria-hidden />
            {p.name}
            {waiting(p) > 0 && <span className="dsc-n">{waiting(p)}</span>}
            {(p.running || p.queued) && <span className="dsc-spin" title={p.running ? 'looking now' : 'queued'}>⟳</span>}
          </button>
        ))}
      </div>
      {pick && <ProjectFeed key={pick.id} p={pick} filter={filter} setFilter={setFilter} reload={load} />}
    </section>
  )
}

/** A project's own feed, short: its top finds as lines, for its Overview. */
export function ProjectFeedCard({ projectId, projectKey }: { projectId: string; projectKey: string }) {
  const [p, setP] = useState<DiscoverProject | null | undefined>(undefined)
  const load = useCallback(() => api.discover(projectId).then((r) => setP(r.projects[0] ?? null)).catch(() => setP(null)), [projectId])
  useEffect(() => { void load() }, [load])
  if (p === undefined) return <p className="ov-empty">…</p>
  if (!p) return <p className="ov-empty">Add papers to this project and it will look for new work near it weekly.</p>
  const open = p.items.filter((i) => i.stage === 'new' || i.stage === 'seen')
    .sort((a, b) => (b.score.total ?? 0) - (a.score.total ?? 0))
  return (
    <div className="dsc-side">
      {open.length === 0 ? (
        <p className="ov-empty">{p.last_at ? `All decided · next ${p.next_at ? new Date(p.next_at).toLocaleDateString() : 'this week'}` : 'Not run yet.'}</p>
      ) : open.slice(0, 4).map((i) => <Find key={i.id} i={i} onChanged={() => load().then(() => undefined)} />)}
      <Link className="dsc-open" to={projectPath({ id: projectId, key: projectKey }, 'discover')}>
        {open.length ? `${open.length} to decide — read them in full →` : 'the feed →'}
      </Link>
    </div>
  )
}

const waiting = (p: DiscoverProject) => p.counts.new + p.counts.seen

function ProjectFeed({ p, filter, setFilter, reload }: {
  p: DiscoverProject; filter: Filter; setFilter: (f: Filter) => void; reload: () => Promise<void>
}) {
  const items = useMemo(() => p.items.filter((i) =>
    filter === 'decide' ? i.stage === 'new' || i.stage === 'seen' : i.stage === filter), [p.items, filter])

  // Home stays a page you read at a glance: the best three, the rest on asking.
  const shownItems = items.slice(0, 3)

  // What has been in view a few seconds is seen: the dot goes, it stays to decide.
  const shown = useRef(new Set<string>())
  useEffect(() => {
    const fresh = shownItems.filter((i) => i.stage === 'new' && !shown.current.has(i.id))
    if (!fresh.length) return
    const t = window.setTimeout(() => {
      fresh.forEach((i) => shown.current.add(i.id))
      void Promise.all(fresh.map((i) => api.discoverStage(i.id, 'seen').catch(() => null)))
    }, 4000)
    return () => window.clearTimeout(t)
  }, [shownItems])

  const pull = async () => {
    const r = await withToast(api.discoverPull(p.id))
    if (r?.queued) useStore.getState().toast(`Looking for new papers for ${p.name}…`, 'ok')
    await reload()
  }

  return (
    <div className="dsc-body">
      <div className="dsc-head">
        <div className="dsc-filters" role="tablist">
          {(['decide', 'kept', 'dismissed'] as Filter[]).map((f) => (
            <button key={f} className={`dsc-filter${filter === f ? ' on' : ''}`} onClick={() => setFilter(f)}>
              {f === 'decide' ? 'To decide' : f === 'kept' ? 'Kept' : 'Dismissed'}
              <span className="dsc-fn">{f === 'decide' ? waiting(p) : p.counts[f]}</span>
            </button>
          ))}
        </div>
        <span className="dsc-when tiny faint"
          title={p.best.length ? `Steered by your best-rated papers here: ${p.best.join('; ')}` : 'Rate papers (your verdict, or stars) to steer it'}>
          {p.running ? 'looking now…' : p.queued ? 'queued' : p.last_at ? `last ${ago(p.last_at)}` : 'not run yet'}
          {p.next_at && !p.running && !p.queued ? ` · next ${inDays(p.next_at)}` : ''}
          {p.best.length ? ` · steered by ${p.best.length} of your best` : ''}
        </span>
        <button className="btn tiny" onClick={() => void pull()} disabled={p.running || p.queued}
          title="Look now rather than wait for the week — uses the hosted model (a few cents)">
          ⟳ look now
        </button>
      </div>

      {items.length === 0 ? (
        <p className="dsc-empty tiny faint">
          {filter === 'decide'
            ? p.last_at ? 'Nothing waiting — you have decided on every find. New ones come weekly.' : 'No finds yet: “look now”, or wait for the weekly run.'
            : filter === 'kept' ? 'Nothing kept yet.' : 'Nothing dismissed.'}
        </p>
      ) : (
        <div className="dsc-list">
          {shownItems.map((i) => <Find key={i.id} i={i} onChanged={reload} />)}
          <Link className="dsc-open" to={projectPath({ id: p.id, key: p.key }, 'discover')}>
            {items.length > 3 ? `all ${items.length}, one at a time, with the abstracts →` : 'read them in full →'}
          </Link>
        </div>
      )}
    </div>
  )
}

/** One find on Home: a line, not a page — what it is, the model's line on
 *  why it matters, keep or dismiss. The whole of it is in Track › Discover. */
function Find({ i, onChanged }: { i: FeedItem; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const set = async (stage: FeedStage) => {
    setBusy(true)
    const r = await withToast(api.discoverStage(i.id, stage))
    setBusy(false)
    if (r && stage === 'kept') useStore.getState().toast(r.added ? 'Added to the library and the project, to read' : 'Kept — already in your library', 'ok')
    await onChanged()
  }
  const read = i.signals.read || ''
  return (
    <article className={`dsc-row${i.stage === 'new' ? ' is-new' : ''}`}>
      <div className="dsc-row-main">
        <div className="dsc-row-head">
          {i.stage === 'new' && <span className="dsc-dot" title="new this week" aria-label="new" />}
          {i.paper_id || i.in_library ? <Link className="dsc-row-t" to={`/paper/${i.paper_id || i.in_library}`}>{plainTitle(i.title)}</Link>
            : <span className="dsc-row-t" title={i.abstract.slice(0, 400)}>{plainTitle(i.title)}</span>}
          <span className="dsc-row-m tiny faint">{[i.signals.top_venue || i.venue, i.year].filter(Boolean).join(' · ')}</span>
        </div>
        {i.comment && <p className="dsc-row-c">{i.comment}</p>}
        <AlsoFor i={i} />
      </div>
      {read && <span className={`dsc-read ${read}`}>{READ_WORD[read]}</span>}
      {i.in_library && i.stage !== 'kept' && <span className="dsc-inlib" title="Already in your library">in library</span>}
      <div className="dsc-row-acts">
        {i.stage === 'kept' ? <span className="tiny faint">kept</span>
          : i.stage === 'dismissed' ? <button className="btn ghost tiny" disabled={busy} onClick={() => void set('seen')}>↶</button>
            : (
              <>
                <button className="btn tiny" disabled={busy} onClick={() => void set('kept')} title="Keep: into the library and the project, to read">＋ keep</button>
                <button className="btn ghost tiny" disabled={busy} onClick={() => void set('dismissed')} title="Dismiss: not for this project">✕</button>
              </>
            )}
      </div>
    </article>
  )
}

const inDays = (iso: string) => {
  const d = Math.round((new Date(iso).getTime() - Date.now()) / 86400000)
  return d <= 0 ? 'due now' : d === 1 ? 'tomorrow' : `in ${d} days`
}
