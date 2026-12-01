import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { api } from '../api'
import { useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import { Empty, Spinner } from '../components/ui'
import type { ActivityFeed, Episode, TraceDay } from '../types'
import { FilterChip, PageHead, Segmented } from '../components/controls'

/**
 * Where the time went.
 *
 * Your reading, and only yours: what the workbench is doing is in the jobs
 * panel on the top bar, and what a project has done is on its Log.
 *
 *   Where did the week actually go?          → the strip
 *   Is the time buying depth or just pages?  → the figures
 *   Which papers took an hour and gave       → the sessions, and `touched`
 *     nothing back?
 *
 * So the page is three grains stacked, coarsest first, and you read down it
 * until you reach the grain that answers what you came for. Nothing here is
 * stored: every figure is folded on the server out of one append-only event
 * stream, which is also mirrored, anonymised, to a folder on disk — the whole
 * point being that a model can eventually be handed the fortnight and asked
 * what to change.
 */

/* ------------------------------------------------------------------------ */

const RANGES = [
  { key: '1', label: 'today', days: 1, span: 1 },
  { key: '7', label: '7 days', days: 7, span: 7 },
  { key: '14', label: '14 days', days: 14, span: 14 },
  { key: '30', label: '30 days', days: 30, span: 30 },
  { key: '90', label: '90 days', days: 90, span: 30 },
] as const

type RangeKey = (typeof RANGES)[number]['key']

/** Durations, said the way you would say them. Never "0m" for something that
 *  happened — a sub-minute stretch is real and rounding it to nothing makes
 *  the row look like a bug. */
function dur(ms: number): string {
  if (!ms) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

/* Timestamps arrive in UTC. Everything shown to the reader is in the reader's
   own clock — a stretch that started at nine in the evening has to say nine in
   the evening, and the day it belongs to is the day it felt like. */
const clock = (at: string) =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })

/** The local calendar day an instant fell on, as `YYYY-MM-DD`. */
function localDay(at: string): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function dayLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  const today = new Date()
  const delta = Math.round(
    (new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - date.getTime()) / 86400000,
  )
  if (delta === 0) return 'Today'
  if (delta === 1) return 'Yesterday'
  if (delta < 7 && delta > 0) return DAY_NAMES[date.getDay()]
  return `${DAY_NAMES[date.getDay()]} ${d} ${MONTHS[m - 1]}`
}

/** What each depth means, in one line, on hover. The words are doing real work
 *  here — `touched` is the one to act on and it has to say so. */
const DEPTH_NOTE: Record<string, string> = {
  glanced: 'opened and left within the minute',
  touched: 'real minutes went in, nothing came out — no mark, no note, no question',
  skimmed: 'a mark or two, moving through',
  worked: 'worked over — several marks, or a good spread of pages',
  studied: 'read properly — marks, notes and questions together',
}

const DEPTH_ORDER = ['studied', 'worked', 'skimmed', 'touched', 'glanced']

/* ------------------------------------------------------------------------ */
/* the strip                                                                  */

/**
 * Days of reading, drawn to scale. Empty days keep their column — the gaps in
 * a working rhythm are part of its shape.
 */
function Strip({ days, onPick, picked }: {
  days: TraceDay[]
  onPick: (day: string) => void
  picked: string
}) {
  const peak = Math.max(1, ...days.map((d) => d.you_ms))
  return (
    <div className="strip" role="group" aria-label="Reading time by day">
      {days.map((d) => {
        const total = d.you_ms
        const height = total ? Math.max(3, (total / peak) * 100) : 0
        return (
          <button
            key={d.day}
            className={`strip-col${picked === d.day ? ' on' : ''}${total ? '' : ' quiet'}`}
            onClick={() => onPick(picked === d.day ? '' : d.day)}
            title={
              total
                ? `${dayLabel(d.day)} — ${dur(d.you_ms)}` +
                  ` · ${d.papers} papers · ${d.marks} marks`
                : `${dayLabel(d.day)} — nothing recorded`
            }
          >
            <span className="strip-bar" style={{ height: `${height}%` }}>
              <span className="strip-you" style={{ height: '100%' }} />
            </span>
            <span className="strip-tick">{d.day.slice(8)}</span>
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* the ledger                                                                 */

function Fig({ label, value, sub, tone }: {
  label: string
  value: string
  sub?: string
  tone?: 'you'
}) {
  return (
    <div className={`fig${tone ? ` fig-${tone}` : ''}`}>
      <div className="fig-label">{label}</div>
      <div className="fig-value">{value}</div>
      {sub && <div className="fig-sub">{sub}</div>}
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* the stream                                                                 */

/** Getting about: opening a screen, leaving one. Recorded, and not reading. */
const MOVING = new Set(['visit', 'open', 'close'])

const didSomething = (ep: Episode) =>
  !!ep.paper_id || ep.marks + ep.notes + ep.asks > 0 || Object.keys(ep.verbs).some((v) => !MOVING.has(v))

function verbSummary(ep: Episode): string {
  const bits: string[] = []
  if (ep.pages.length) bits.push(`${ep.pages.length} ${ep.pages.length === 1 ? 'page' : 'pages'}`)
  if (ep.marks) bits.push(`${ep.marks} ${ep.marks === 1 ? 'mark' : 'marks'}`)
  if (ep.notes) bits.push(`${ep.notes} ${ep.notes === 1 ? 'note' : 'notes'}`)
  if (ep.asks) bits.push(`${ep.asks} ${ep.asks === 1 ? 'question' : 'questions'}`)
  const rest = Object.entries(ep.verbs).filter(([v]) =>
    !['read', 'open', 'mark', 'note', 'ask', 'recall', 'visit', 'close'].includes(v))
  for (const [v, n] of rest) bits.push(n > 1 ? `${v} ×${n}` : v)
  return bits.join(' · ')
}

function Row({ ep, feed, onOpen }: {
  ep: Episode
  feed: ActivityFeed
  onOpen: (paperId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const title = ep.paper_id
    ? feed.labels.papers[ep.paper_id]?.title ?? 'a paper no longer in the library'
    : Object.keys(ep.verbs).filter((v) => !MOVING.has(v)).map((v) => feed.verbs[v] ?? v).join(', ') || 'writing'


  return (
    <div className={`ep${open ? ' ep-open' : ''}`}>
      <button className="ep-main" onClick={() => setOpen((o) => !o)}>
        <span className="ep-time mono">{clock(ep.start)}</span>
        <span className={"ep-dot you"} />
        <span className={`ep-title ellipsis${ep.paper_id ? ' paper' : ''}`}>{title}</span>
        {ep.depth && (
          <span className={`ep-depth d-${ep.depth}`} title={DEPTH_NOTE[ep.depth]}>
            {ep.depth}
          </span>
        )}
        {/* An unmeasured stretch shows what it honestly knows — the span
            between the first mark and the last — and says which it is, rather
            than printing a zero that would read as "no time at all". */}
        <span className="ep-dur mono" title={ep.measured ? 'measured attention' : 'reconstructed from marks and notes — duration was never recorded'}>
          {ep.measured ? dur(ep.ms) : ep.span_ms ? `~${dur(ep.span_ms)}` : '·'}
        </span>
      </button>

      <div className="ep-sub">
        <span className="ep-summary">{verbSummary(ep) || `${ep.events} event${ep.events === 1 ? '' : 's'}`}</span>
        {ep.paper_id && (
          <button className="btn ghost tiny" onClick={() => onOpen(ep.paper_id)}>
            open →
          </button>
        )}
      </div>

      {open && (
        <div className="ep-detail">
          <div className="ep-facts">
            <span><b>{clock(ep.start)}–{clock(ep.end)}</b> · {dur(ep.span_ms)} on the clock</span>
            {ep.measured && <span>{dur(ep.ms)} of it attending</span>}
            {!ep.measured && <span className="faint">duration not recorded — this predates the trace</span>}
            {ep.pages.length > 0 && (
              <span>pages {ep.pages.length > 8
                ? `${ep.pages[0]}–${ep.pages[ep.pages.length - 1]} (${ep.pages.length})`
                : ep.pages.join(', ')}</span>
            )}
          </div>
          <div className="ep-verbs">
            {Object.entries(ep.verbs).sort((a, b) => b[1] - a[1]).map(([v, n]) => (
              <span key={v} className="chip tiny" title={feed.verbs[v] ?? v}>
                {v}{n > 1 ? ` ×${n}` : ''}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------------ */


export default function Activity() {
  const navigate = useNavigate()
  const { projectId } = useStore()

  const [range, setRange] = useUrlState<RangeKey>('range', '14')
  const [scope, setScope] = useUrlState<'project' | 'all'>('scope', 'all')
  const [day, setDay] = useUrlState<string>('day', '')

  const [feed, setFeed] = useState<ActivityFeed | null>(null)
  const [loading, setLoading] = useState(true)
  const [seeding, setSeeding] = useState(false)

  const chosen = RANGES.find((r) => r.key === range) ?? RANGES[2]

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.activity({
        project: scope === 'project' ? projectId : '',
        days: chosen.days,
        span: chosen.span,
        actor: 'you',
      })
      setFeed(r)
    } catch {
      setFeed(null)
    } finally {
      setLoading(false)
    }
  }, [scope, projectId, chosen.days, chosen.span])

  useEffect(() => { void load() }, [load])

  // A day picked on the strip filters the stream below it, which is the whole
  // reason the strip is clickable — otherwise it would be a picture.
  const episodes = useMemo(() => {
    if (!feed) return []
    const reading = feed.episodes.filter(didSomething)
    return day ? reading.filter((e) => localDay(e.start) === day) : reading
  }, [feed, day])

  const byDay = useMemo(() => {
    const out = new Map<string, Episode[]>()
    for (const ep of episodes) {
      const key = localDay(ep.start)
      const list = out.get(key)
      if (list) list.push(ep)
      else out.set(key, [ep])
    }
    return [...out.entries()]
  }, [episodes])

  const seed = async () => {
    setSeeding(true)
    const r = await withToast(api.backfillTrace())
    setSeeding(false)
    if (r) {
      useStore.getState().toast(
        r.stored ? `Reconstructed ${r.stored} events from what was already on disk` : 'Nothing left to reconstruct',
        'ok',
      )
      void load()
    }
  }

  const t = feed?.totals

  return (
    <div className="view">
      <PageHead title="Reading time">Where your hours with the papers went, and what came of them.</PageHead>
      <div className="toolbar">
        <Segmented label="How far back" value={range} onChange={(r) => { setRange(r); setDay('') }} options={RANGES} />
        {projectId && (
          <FilterChip on={scope === 'project'} title="Limit to the project you were last in"
            onClick={() => setScope(scope === 'project' ? 'all' : 'project')}>
            this project only
          </FilterChip>
        )}
      </div>

      <div className="view-body pad">
        {loading && !feed ? (
          <Spinner label="reading the trace" />
        ) : !feed ? (
          <Empty title="The trace is unreachable" glyph="◷">
            The API did not answer. Nothing was lost — events queue in the tab until it does.
          </Empty>
        ) : feed.stored === 0 ? (
          <Empty
            title="Nothing recorded in this window"
            glyph="◷"
            action={
              <button className="btn primary" onClick={() => void seed()} disabled={seeding}>
                {seeding ? 'reconstructing…' : 'Reconstruct from what is already on disk'}
              </button>
            }
          >
            The trace starts recording the moment you read something. Highlights, notes and
            background jobs from before it existed can be folded in — durations will be missing,
            because nothing wrote them down, but the shape of the work survives.
          </Empty>
        ) : (
          <>
            <section className="card">
              <div className="card-head">
                <span className="card-title">By day</span>
                <span className="tiny faint">
                  {day ? `${dayLabel(day)} — click again to clear` : 'click a day to filter below'}
                </span>
              </div>
              <Strip days={feed.days} onPick={setDay} picked={day} />
            </section>

            {t && (
              <section className="figs">
                <Fig
                  label="your attention"
                  value={dur(t.read_ms)}
                  tone="you"
                  sub={
                    t.measured_episodes < t.episodes
                      ? `${t.measured_episodes} of ${t.episodes} sessions timed`
                      : `${t.episodes} session${t.episodes === 1 ? '' : 's'}`
                  }
                />
                <Fig
                  label="papers touched"
                  value={String(t.papers)}
                  /* The average is over the papers that were actually timed, not
                     over all of them — saying "0.3m each" of 77 papers when 75 of
                     them were never timed would be a made-up number. */
                  sub={
                    t.measured_papers
                      ? `${t.minutes_per_paper}m each across ${t.measured_papers} timed`
                      : 'durations not yet recorded'
                  }
                />
                <Fig label="marks placed" value={String(t.marks)} sub={`${t.notes} note${t.notes === 1 ? '' : 's'}`} />
                <Fig label="questions asked" value={String(t.asks)} sub={`${t.searches} search${t.searches === 1 ? '' : 'es'}`} />
                <Fig
                  label="left no trace"
                  value={String(t.touched_away)}
                  sub={t.touched_away ? 'time in, nothing out' : 'none — good'}
                />
              </section>
            )}

            {t && Object.keys(t.by_depth).length > 0 && (
              <section className="card">
                <div className="card-head">
                  <span className="card-title">Depth</span>
                  <span className="tiny faint">what those sessions amounted to</span>
                </div>
                <div className="depth-bar">
                  {DEPTH_ORDER.filter((d) => t.by_depth[d]).map((d) => (
                    <span
                      key={d}
                      className={`depth-seg d-${d}`}
                      style={{ flexGrow: t.by_depth[d] }}
                      title={`${t.by_depth[d]} × ${d} — ${DEPTH_NOTE[d]}`}
                    >
                      <span className="depth-n">{t.by_depth[d]}</span>
                      <span className="depth-name">{d}</span>
                    </span>
                  ))}
                </div>
                <p className="tiny dim" style={{ margin: '10px 0 0' }}>
                  The pile to watch is <b>touched</b>: papers that took real minutes and produced no
                  mark, no note and no question. Over a fortnight that is the clearest signal this
                  app has that something about those papers — or about how it presented them — was
                  not working.
                </p>
              </section>
            )}

            <section className="card">
              <div className="card-head">
                <span className="card-title">Sessions</span>
                <span className="tiny faint">
                  {episodes.length} {episodes.length === 1 ? 'session' : 'sessions'}
                  {day ? ` on ${dayLabel(day)}` : ''}
                </span>
              </div>

              {byDay.length === 0 ? (
                <p className="tiny dim">Nothing on that day.</p>
              ) : (
                byDay.map(([d, eps]) => {
                  const yours = eps.filter((e) => e.actor === 'you')
                  const mine = eps.reduce((s, e) => s + (e.actor === 'you' ? e.ms : 0), 0)
                  return (
                    <div key={d} className="ep-day">
                      <div className="ep-day-head">
                        <span className="ep-day-name">{dayLabel(d)}</span>
                        <span className="mono tiny faint">{d}</span>
                        <div className="topbar-spacer" />
                        <span className="tiny faint">
                          {yours.length} {yours.length === 1 ? 'session' : 'sessions'}{mine ? ` · ${dur(mine)} attending` : ''}
                        </span>
                      </div>
                      {eps.map((ep, i) => (
                        <Row
                          key={`${ep.session_id}-${ep.start}-${i}`}
                          ep={ep}
                          feed={feed}
                          onOpen={(pid) => navigate(`/paper/${pid}`)}
                        />
                      ))}
                    </div>
                  )
                })
              )}
            </section>

          </>
        )}
      </div>
    </div>
  )
}
