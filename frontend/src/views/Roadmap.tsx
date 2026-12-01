import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { usePoll } from '../components/RepoStatus'
import { When } from '../components/time'
import { Spinner } from '../components/ui'
import { projectPath } from '../nav'
import { useStore } from '../store'
import type { Project, Roadmap, RoadmapItem } from '../types'

/**
 * Track › Roadmap: the road to the north star, as the repo tells it.
 *
 * The trajectory is the record of what was done; this is the forward view an
 * agent in the repo keeps in `.research/roadmap.json` — lanes of work, each
 * item done, active, planned, blocked, parked or rejected, and what it needs.
 * Read-only: the repo holds it, and it is re-read while you look.
 *
 * Key things first: the north star and how far along it is, then what is being
 * resolved now (and what is stuck), then every lane laid out by dependency
 * depth. Click an item to see what it needs and what it unlocks.
 */

const STATUS: { key: string; label: string; icon: string }[] = [
  { key: 'active', label: 'Active', icon: '●' },
  { key: 'blocked', label: 'Blocked', icon: '■' },
  { key: 'planned', label: 'Planned', icon: '○' },
  { key: 'done', label: 'Done', icon: '✓' },
  { key: 'parked', label: 'Parked', icon: '‖' },
  { key: 'rejected', label: 'Rejected', icon: '✕' },
]
const ICON = Object.fromEntries(STATUS.map((s) => [s.key, s.icon]))

export default function RoadmapView() {
  const projectId = useStore((s) => s.projectId)
  const project = useStore((s) => s.projects.find((x) => x.id === s.projectId))
  const [rm, setRm] = useState<Roadmap | null | undefined>(undefined)
  const [params, setParams] = useSearchParams()
  const [only, setOnly] = useState('')
  const sel = params.get('item') ?? ''

  const load = useCallback(async () => {
    if (!projectId) return
    const r = await api.roadmap(projectId).catch(() => null)
    setRm(r)
  }, [projectId])
  useEffect(() => {
    setRm(undefined)
    void load()
  }, [load])
  usePoll(rm?.source === 'file' || rm?.source === 'missing', load)

  const pick = useCallback((id: string) => {
    setParams((p) => {
      const n = new URLSearchParams(p)
      if (!id || n.get('item') === id) n.delete('item')
      else n.set('item', id)
      return n
    }, { replace: true })
  }, [setParams])

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && sel) pick('') }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [sel, pick])

  if (rm === undefined || !project) return <div className="view"><Spinner label="Reading the roadmap…" /></div>
  if (!rm || rm.source !== 'file') return <div className="view"><Empty rm={rm} project={project} /></div>
  return <RoadmapBody rm={rm} project={project} sel={sel} pick={pick} only={only} setOnly={setOnly} />
}

function Empty({ rm, project }: { rm: Roadmap | null; project: Project }) {
  return (
    <div className="view-body rm-empty">
      <h2>No roadmap yet</h2>
      {!rm ? <p>The roadmap could not be read just now.</p>
        : rm.source === 'none' ? (
          <p>This project has no repo. A roadmap is read from a repo’s <code>.research/roadmap.json</code> —{' '}
            <Link to={projectPath(project, 'settings')}>point it at one</Link>.</p>
        ) : rm.source === 'error' ? (
          <p className="rm-bad"><code>{rm.path}</code>: {rm.error}</p>
        ) : (
          <>
            <p>The repo has no <code>.research/roadmap.json</code>. An agent working in the repo writes it with the
              trajectory skill (<code>trajectory roadmap</code>): a north star, lanes of work, and items that are done,
              active, planned or blocked, each with what it depends on.</p>
            <p className="tiny faint">It shows here as soon as it is written.</p>
          </>
        )}
    </div>
  )
}

function RoadmapBody({ rm, project, sel, pick, only, setOnly }: {
  rm: Roadmap
  project: Project
  sel: string
  pick: (id: string) => void
  only: string
  setOnly: (s: string) => void
}) {
  const nodes = rm.nodes ?? []
  const ns = rm.north_star!
  const by = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const unlocks = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const n of nodes) for (const d of n.depends) m.set(d, [...(m.get(d) ?? []), n.id])
    for (const d of ns.depends) m.set(d, [...(m.get(d) ?? []), ns.id])
    return m
  }, [nodes, ns])
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const n of nodes) c[n.status] = (c[n.status] ?? 0) + 1
    return c
  }, [nodes])

  // What the picked item needs (everything under it) and what it leads to (up to the star).
  // Hovering an item traces it; otherwise the picked one stays traced.
  const [hot, setHot] = useState('')
  const focus = hot && by.has(hot) ? hot : sel
  const trace = useMemo(() => {
    if (!focus || !by.has(focus)) return null
    const walk = (start: string, next: (i: string) => string[]) => {
      const seen = new Set<string>()
      const go = (i: string) => next(i).forEach((x) => { if (!seen.has(x)) { seen.add(x); go(x) } })
      go(start)
      return seen
    }
    return {
      up: walk(focus, (i) => by.get(i)?.depends ?? []), down: walk(focus, (i) => unlocks.get(i) ?? []),
      up1: new Set(by.get(focus)?.depends ?? []), down1: new Set(unlocks.get(focus) ?? []),
    }
  }, [focus, by, unlocks])
  const relOf = (id: string) => !trace ? '' : id === focus ? ' on'
    : trace.up.has(id) ? (trace.up1.has(id) ? ' up direct' : ' up') : trace.down.has(id) ? (trace.down1.has(id) ? ' down direct' : ' down') : ''
  const hover = (id: string) => ({ onMouseEnter: () => setHot(id), onMouseLeave: () => setHot((h) => (h === id ? '' : h)),
    onFocus: () => setHot(id), onBlur: () => setHot((h) => (h === id ? '' : h)) })

  const counted = nodes.filter((n) => n.status !== 'rejected')
  const done = counts.done ?? 0
  const now = nodes.filter((n) => n.status === 'active' || n.status === 'blocked')
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'blocked' ? 1 : -1))
  const steps = new Set(rm.steps ?? [])
  const item = sel ? by.get(sel) : undefined

  return (
    <div className="view">
      <div className="toolbar rm-bar">
        <div className="seg" role="group" aria-label="Show by status">
          <button className={`seg-btn${!only ? ' on' : ''}`} onClick={() => setOnly('')}>
            All <span className="seg-n">{nodes.length}</span>
          </button>
          {STATUS.filter((s) => counts[s.key]).map((s) => (
            <button key={s.key} className={`seg-btn rm-seg ${s.key}${only === s.key ? ' on' : ''}`}
              onClick={() => setOnly(only === s.key ? '' : s.key)}>
              <i aria-hidden>{s.icon}</i> {s.label} <span className="seg-n">{counts[s.key]}</span>
            </button>
          ))}
        </div>
        <div className="topbar-spacer" />
        <span className="tiny faint" title={`${project.repo_path}/${rm.path}`}>
          {rm.updated ? `updated ${rm.updated}` : ''}
          {rm.mtime ? <> · written <When at={rm.mtime} /></> : null}
        </span>
      </div>

      <div className={`view-body rm-body${item ? ' with-item' : ''}`}>
        <div className="rm-main">
          {/* --- the north star, and how far along ------------------------ */}
          <section className="rm-star">
            <div className="rm-star-head">
              <span className="rm-star-glyph" aria-hidden>★</span>
              <h2>{ns.title || 'North star'}</h2>
            </div>
            {(ns.metric || ns.target) && (
              <dl className="rm-star-dl">
                {ns.metric && <><dt>Measured by</dt><dd>{ns.metric}</dd></>}
                {ns.target && <><dt>Target</dt><dd>{ns.target}</dd></>}
              </dl>
            )}
            <div className="rm-progress" title={`${done} of ${counted.length} done (rejected not counted)`}>
              {STATUS.filter((s) => s.key !== 'rejected' && counts[s.key]).map((s) => (
                <span key={s.key} className={`rm-progress-seg ${s.key}`} style={{ flexGrow: counts[s.key] }} />
              ))}
            </div>
            <div className="rm-progress-label tiny">
              <b>{done}</b> of {counted.length} done · {counts.active ?? 0} active
              {counts.blocked ? <> · <span className="rm-warn">{counts.blocked} blocked</span></> : null}
              {ns.depends.length > 0 && <> · needs{' '}
                {ns.depends.map((d) => <Chip key={d} id={d} by={by} onPick={pick} />)}</>}
            </div>
          </section>

          {rm.policy && <div className="rm-policy"><b>Policy</b> {rm.policy}</div>}
          {(rm.problems?.length ?? 0) > 0 && (
            <details className="rm-problems">
              <summary>{rm.problems!.length} problem{rm.problems!.length === 1 ? '' : 's'} in the file</summary>
              <ul>{rm.problems!.map((p, i) => <li key={i}>{p}</li>)}</ul>
            </details>
          )}

          {(rm.advice?.length ?? 0) > 0 && (
            <details className="rm-advice">
              <summary>{rm.advice!.length} way{rm.advice!.length === 1 ? '' : 's'} to make this roadmap clearer</summary>
              <ul>{rm.advice!.map((a, i) => (
                <li key={i}>{a.id ? <button className="rm-chip" onClick={() => pick(a.id)}>{a.id}</button> : null} {a.text}</li>
              ))}</ul>
              <p className="tiny faint">The agent working in the repo fixes these in <code>.research/roadmap.json</code>; <code>wb here</code> lists them too.</p>
            </details>
          )}

          {/* --- what is being resolved now ------------------------------ */}
          {now.length > 0 && (
            <section className="rm-sec">
              <h3 className="rm-h">Resolving now <span className="faint">{now.length}</span></h3>
              <div className="rm-now">
                {now.map((n) => (
                  <button key={n.id} className={`rm-card ${n.status}${sel === n.id ? ' on' : ''}`} onClick={() => pick(n.id)} {...hover(n.id)}>
                    <span className="rm-card-top">
                      <span className="rm-id">{ICON[n.status]} {n.id}</span>
                      <span className="rm-lane">{n.lane}</span>
                    </span>
                    <span className="rm-card-title">{n.title}</span>
                    {n.next && <span className="rm-card-line"><b>Next</b> {n.next}</span>}
                    {!n.next && n.resolving && <span className="rm-card-line">{n.resolving}</span>}
                    {n.evidence && <span className="rm-card-line faint">{n.evidence}</span>}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* --- every lane, by dependency depth ------------------------- */}
          <section className="rm-sec">
            <h3 className="rm-h">Lanes{' '}
              {trace ? (
                <span className="rm-tracing">
                  <b>{focus}</b> <span className="rm-k up">◂ needs {trace.up.size}</span>
                  <span className="rm-k down">unlocks {trace.down.size} ▸</span>
                  {trace.down.has(ns.id) ? <span className="faint">→ ★ north star</span> : <span className="rm-warn">not on the road to ★</span>}
                </span>
              ) : <span className="faint">each in dependency order; hover an item to trace what it needs and what it unlocks</span>}
            </h3>
            <div className="rm-lanes">
              {(rm.lanes ?? []).map((lane) => {
                const inLane = nodes.filter((n) => n.lane === lane)
                  .sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id, undefined, { numeric: true }))
                if (!inLane.length) return null
                const left = inLane.filter((n) => n.status !== 'done' && n.status !== 'rejected').length
                return (
                  <div key={lane} className="rm-lane-row">
                    <div className="rm-lane-name">{lane}<span className="faint">{left ? `${left} to go` : 'all done'}</span></div>
                    <div className="rm-cell">
                      {inLane.map((n) => {
                        const dim = (only && n.status !== only)
                          || (trace && n.id !== focus && !trace.up.has(n.id) && !trace.down.has(n.id))
                        const rel = relOf(n.id)
                        return (
                          <button key={n.id} className={`rm-node ${n.status}${n.kind === 'milestone' ? ' milestone' : ''}${dim ? ' dim' : ''}${rel}`}
                            onClick={() => pick(n.id)} title={n.resolving || n.title} {...hover(n.id)}>
                            <span className="rm-id">{ICON[n.status] ?? '?'} {n.id}</span>
                            <span className="rm-node-title">{n.title}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
            <p className="tiny faint rm-legend">
              {STATUS.map((s) => <span key={s.key} className={`rm-leg ${s.key}`}>{s.icon} {s.label.toLowerCase()}</span>)}
              <span className="rm-leg">◆ milestone</span>
            </p>
          </section>
        </div>

        {item && (
          <aside className="rm-detail" aria-label={`${item.id} ${item.title}`}>
            <div className="rm-detail-head">
              <span className={`rm-status ${item.status}`}>{ICON[item.status] ?? '?'} {item.status}</span>
              {item.kind === 'milestone' && <span className="rm-status">◆ milestone</span>}
              <span className="rm-lane">{item.lane}</span>
              <div className="topbar-spacer" />
              <button className="btn ghost tiny" onClick={() => pick('')} aria-label="Close">✕</button>
            </div>
            <h3><span className="rm-id">{item.id}</span> {item.title}</h3>
            <Field label="Resolving" text={item.resolving} />
            <Field label="Why it matters" text={item.why} />
            <Field label="Evidence so far" text={item.evidence} />
            <Field label="Next" text={item.next} />
            {item.depends.length > 0 && (
              <div className="rm-field"><b>Needs</b>
                <div className="rm-chips">{item.depends.map((d) => <Chip key={d} id={d} by={by} onPick={pick} />)}</div>
              </div>
            )}
            {(unlocks.get(item.id)?.length ?? 0) > 0 && (
              <div className="rm-field"><b>Unlocks</b>
                <div className="rm-chips">{unlocks.get(item.id)!.map((d) => <Chip key={d} id={d} by={by} onPick={pick} star={ns.id} />)}</div>
              </div>
            )}
            {item && leadsToStar(item.id, unlocks, ns.id) && <p className="tiny faint">On the road to the ★ north star.</p>}
            {item.refs.length > 0 && (
              <div className="rm-field"><b>Refs</b>
                <div className="rm-chips">
                  {item.refs.map((r) => steps.has(r)
                    ? <Link key={r} className="rm-ref step" to={`${projectPath(project, 'trajectory')}?node=${encodeURIComponent(r)}`}
                      title="Open this step in the trajectory">{r}</Link>
                    : <span key={r} className="rm-ref">{r}</span>)}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

function Field({ label, text }: { label: string; text: string }) {
  if (!text) return null
  return <div className="rm-field"><b>{label}</b><p>{text}</p></div>
}

function Chip({ id, by, onPick, star }: { id: string; by: Map<string, RoadmapItem>; onPick: (id: string) => void; star?: string }) {
  const n = by.get(id)
  if (!n) return <span className="rm-chip" title="Not an item on the roadmap">{id === star ? '★ north star' : id}</span>
  return (
    <button className={`rm-chip ${n.status}`} onClick={() => onPick(id)} title={`${n.status} · ${n.title}`}>
      {ICON[n.status] ?? '?'} {id} <span className="rm-chip-title">{n.title}</span>
    </button>
  )
}

function leadsToStar(id: string, unlocks: Map<string, string[]>, star: string): boolean {
  const seen = new Set<string>()
  const go = (i: string): boolean => {
    if (i === star) return true
    if (seen.has(i)) return false
    seen.add(i)
    return (unlocks.get(i) ?? []).some(go)
  }
  return go(id)
}
