import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import LogView from './Log'
import { api, ApiError } from '../api'
import { RepoNotice, SidesTable, usePoll } from '../components/RepoStatus'
import {
  ANY, asked, buildModel, layout as lay, matching, OUTCOMES, type Orientation, type Outcome, type Query,
} from '../components/trajectory/model'
import Ribbon from '../components/trajectory/Ribbon'
import StepPanel from '../components/trajectory/StepPanel'
import { PlanFrom, PlanPanel } from '../components/trajectory/PlanFrom'
import TrajectoryMap, { type Level, type MapHandle } from '../components/trajectory/TrajectoryMap'
import { Empty, Field, Modal, Spinner } from '../components/ui'
import { useDrillId, useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import type { Idea, RepoSides, Trajectory as TrajData, TrajNode } from '../types'
import { FilterChip, Segmented } from '../components/controls'

const PREF = 'workbench.trajectory.map'

function readPref(): { orientation: Orientation; only: boolean } {
  const base = { orientation: 'horizontal' as Orientation, only: false }
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(PREF) ?? '{}') }
  } catch {
    return base
  }
}

const LEVELS: { key: Level; label: string; hint: string }[] = [
  { key: 'birdseye', label: 'Bird’s eye', hint: 'The whole search: one mark a step, landmarks named (1)' },
  { key: 'cards', label: 'Cards', hint: 'What was tried (2)' },
  { key: 'detail', label: 'Detail', hint: 'What it showed, and the number (3)' },
]

/**
 * What was tried, as a map you ask things of.
 *
 * Three ways in, and they work together: distance (zoom from the whole search
 * down to one result), questions (outcome, topic, words, a stretch of time),
 * and following (point at a step to light what led to it and what came of it).
 */
/**
 * The trajectory, two ways: the search as a map, or what was done as a plain
 * list in time order — what was the separate Log tab. One place to look at
 * the record, a switch for how. In the address, so a link can ask for the list.
 */
export default function TrajectoryView() {
  const [view, setView] = useUrlState<'map' | 'list'>('view', 'map')
  const viewSwitch = (
    <Segmented label="Trajectory view" value={view} onChange={setView}
      options={[
        { key: 'map', label: 'map', title: 'The search as a tree: what was tried, what came of it' },
        { key: 'list', label: 'list', title: 'What was done, and when, as a plain list — steps, notes and commits' },
      ]} />
  )
  return view === 'list' ? <LogView viewSwitch={viewSwitch} /> : <TrajectorySearch viewSwitch={viewSwitch} />
}

function TrajectorySearch({ viewSwitch }: { viewSwitch: ReactNode }) {
  const { projectId, projects, selection, reloadProjects, toast } = useStore()
  const [data, setData] = useState<TrajData | null>(null)
  /** The project's ideas: the planned ones are the road ahead on the map. */
  const [ideas, setIdeas] = useState<Idea[]>([])
  /* The picked step rides in the URL: the detail panel is a step down, and
     back is how you get out of it. It may name any of a step's records. */
  const [focus, setFocus] = useDrillId('node')
  const [logging, setLogging] = useState(false)
  const [refused, setRefused] = useState<{ message: string; sides: RepoSides } | null>(null)
  const [query, setQuery] = useState<Query>(ANY)
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const [hovered, setHovered] = useState<string | null>(null)
  const [level, setLevel] = useState<Level>('birdseye')
  const [pref, setPref] = useState(readPref)
  const map = useRef<MapHandle>(null)
  const search = useRef<HTMLInputElement>(null)

  const { orientation, only } = pref
  const setPrefs = (patch: Partial<typeof pref>) => {
    const next = { ...pref, ...patch }
    setPref(next)
    try {
      localStorage.setItem(PREF, JSON.stringify(next))
    } catch {
      /* preference is a nicety, not worth failing over */
    }
  }
  const ask = (patch: Partial<Query>) => setQuery((q) => ({ ...q, ...patch }))

  const project = projects.find((p) => p.id === projectId)

  const load = useCallback(async () => {
    if (!projectId) return
    const [d, i] = await Promise.all([withToast(api.trajectory(projectId)), api.ideas(projectId).catch(() => [] as Idea[])])
    if (d && useStore.getState().projectId === projectId) {
      setData(d)
      setIdeas(i)
    }
  }, [projectId])

  // A step named in the address is where a link was pointing; only moving to
  // another project makes it somebody else's.
  const shownFor = useRef(projectId)
  useEffect(() => {
    setData(null)
    if (shownFor.current && shownFor.current !== projectId) setFocus(null, { replace: true })
    shownFor.current = projectId
    setQuery(ANY)
    setFolded(new Set())
    setHovered(null)
    void load()
    // `setFocus` is stable per URL, not per identity, and listing it here would
    // re-fetch the tree every time the panel opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load])

  // The repo is where this is written, so it can change while you look at it.
  // Asked about by content; the tree is only fetched again when it has moved.
  const stamp = data?.sync ? `${data.sync.loaded_at}|${data.sync.state}|${data.sync.error}` : ''
  usePoll(!!data?.sync, async () => {
    const s = await api.repoStatus(projectId)
    if (s.bound && `${s.loaded_at}|${s.state}|${s.error}` !== stamp) await load()
  })

  const model = useMemo(() => (data ? buildModel(data, ideas) : null), [data, ideas])
  const hits = useMemo(() => (model && asked(query) ? matching(model, query) : null), [model, query])
  const narrowed = only && hits && hits.size > 0 ? hits : null
  const placed = useMemo(
    () => (model ? lay(model, orientation, folded, narrowed) : null), [model, orientation, folded, narrowed])
  const selected = (focus && model?.stepOf.get(focus)) || null
  const step = selected ? model?.byId.get(selected) : undefined

  const go = useCallback((id: string | null) => setFocus(id), [setFocus])
  /** Pick a step and bring it into view, opening whatever it was folded into. */
  const visit = useCallback((id: string) => {
    if (!model) return
    const above: string[] = []
    for (let c = model.byId.get(id)?.parent ?? null; c; c = model.byId.get(c)?.parent ?? null) above.push(c)
    setFolded((f) => (above.some((a) => f.has(a)) ? new Set([...f].filter((x) => !above.includes(x))) : f))
    go(id)
    requestAnimationFrame(() => map.current?.goTo(id))
  }, [model, go])

  const fold = (id: string) => setFolded((f) => {
    const next = new Set(f)
    if (!next.delete(id)) next.add(id)
    return next
  })

  /** Through the matches one at a time, in the order they were logged. */
  const through = (by: 1 | -1) => {
    if (!model || !hits || hits.size === 0) return
    const ids = model.steps.filter((s) => hits.has(s.id)).map((s) => s.id)
    const i = selected ? ids.indexOf(selected) : -1
    visit(ids[(i + by + ids.length + (i < 0 && by < 0 ? 1 : 0)) % ids.length])
  }

  // ---- the keyboard --------------------------------------------------------

  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined)
  keys.current = (e) => {
    const el = e.target as HTMLElement
    if (e.metaKey || e.ctrlKey || e.altKey || logging || refused) return
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable) return
    if (document.querySelector('.modal')) return
    const done = () => e.preventDefault()
    if (e.key === '/') return done(), search.current?.focus()
    if (e.key === 'f') return done(), map.current?.fit()
    if (e.key === 'n') return done(), through(1)
    if (e.key === 'N') return done(), through(-1)
    if (e.key >= '1' && e.key <= '3') return done(), map.current?.setLevel(LEVELS[Number(e.key) - 1].key)
    if (e.key === 'Escape') {
      if (selected) go(null)
      else if (asked(query)) setQuery(ANY)
      return
    }
    if (!e.key.startsWith('Arrow') || !model || !placed) return
    done()
    const at = selected && placed.at.get(selected)
    if (!at) {
      const first = model.here ?? model.roots[0]
      if (first) visit(first)
      return
    }
    // The nearest step that way, weighing sideways drift double.
    const flat = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
    const sign = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1
    let best: string | null = null, cost = Infinity
    for (const p of placed.placed) {
      const along = ((flat ? p.x - at.x : p.y - at.y)) * sign
      const aside = Math.abs(flat ? p.y - at.y : p.x - at.x)
      if (along > 1 && along + aside * 2 < cost) [best, cost] = [p.step.id, along + aside * 2]
    }
    if (best) visit(best)
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])

  if (!projectId) {
    return (
      <div className="view">
        <Empty glyph="⌥" title="No project selected">
          Pick a project in the top bar, or create one from the Portfolio.
        </Empty>
      </div>
    )
  }

  if (!data || !model || !placed) {
    return (
      <div className="view">
        <div className="pad">
          <Spinner label="loading trajectory" />
        </div>
      </div>
    )
  }

  /* Creating a project seeds its opening state, so a project nobody has logged
     against still has one node. What makes a trajectory a trajectory is a step
     taken from that state — until one is, there is no shape to draw, and the
     controls that shape it are steering nothing. */
  const nothingLogged = !model.steps.some((s) => s.action)
  const count = (o: Outcome) => o === 'planned' ? model.plans.length : model.steps.reduce((n, s) => n + Number(s.outcome === o && !!s.action), 0)
  const open = model.steps.filter((s) => s.questions.length > 0).length
  const sync = data.sync
  const writable = sync ? sync.writable : true

  const exportToRepo = async () => {
    try {
      const r = await api.exportTrajectory(projectId)
      toast(`Written to ${r.written}`, 'ok')
      await load()
    } catch (e) {
      const d = e instanceof ApiError ? (e.detail as (RepoSides & { message: string }) | string | undefined) : undefined
      if (d && typeof d === 'object') setRefused({ message: d.message, sides: d })
      else toast(e instanceof Error ? e.message : String(e), 'err')
    }
  }

  const toggle = (o: Outcome) => {
    const next = new Set(query.outcomes)
    if (!next.delete(o)) next.add(o)
    ask({ outcomes: next })
  }

  return (
    <div className="view">
      <div className="toolbar">
        {viewSwitch}
        {!nothingLogged && (
          <>
            <Segmented label="How close" value={level} onChange={(l) => map.current?.setLevel(l)}
              options={LEVELS.map((l) => ({ key: l.key, label: l.label, title: l.hint }))} />
            <button className="btn tiny" title="Which way the search runs"
              onClick={() => setPrefs({ orientation: orientation === 'vertical' ? 'horizontal' : 'vertical' })}>
              {orientation === 'vertical' ? '↓' : '→'}
            </button>
            {model.here && (
              <button className="btn tiny" title={model.byId.get(model.here)?.title} onClick={() => visit(model.here!)}>
                at {data.project.current_state}
              </button>
            )}
            {folded.size > 0 && (
              <button className="btn tiny" onClick={() => setFolded(new Set())}>unfold {folded.size}</button>
            )}
          </>
        )}
        <div className="topbar-spacer" />
        {writable ? (
          <button className="btn primary" onClick={() => setLogging(true)}>
            Log a step
          </button>
        ) : (
          <span
            className="chip dim"
            title={`The record is ${sync?.trajectory_path}. Logging here is off; it can be turned on in the project's settings.`}
          >
            read-only · from the repo
          </span>
        )}
        {sync?.worktree && (
          <span
            className="chip dim"
            title={`Read from the git worktree on ${sync.worktree} (${sync.trajectory_path}) — its record is newer than the one in ${sync.configured_path}. When the worktree is merged or removed, the folder as set is read again.`}
          >
            ⑂ worktree · {sync.worktree}
          </span>
        )}
        {sync?.allow_export && (
          <button className="btn" onClick={exportToRepo}>
            Export to repo
          </button>
        )}
      </div>

      {sync && (
        <RepoNotice
          projectId={projectId}
          sync={sync}
          onReloaded={async () => {
            await load()
            await reloadProjects()
          }}
        />
      )}

      {!nothingLogged && (
        <div className="tq">
          <div className="tq-row">
            {OUTCOMES.map((o) => (
              <FilterChip key={o.key} on={query.outcomes.has(o.key)} dot={o.color} count={count(o.key)}
                disabled={count(o.key) === 0} onClick={() => toggle(o.key)}>
                {o.label}
              </FilterChip>
            ))}
            <span className="tq-gap" />
            <FilterChip on={query.questions} count={open} disabled={open === 0}
              onClick={() => ask({ questions: !query.questions })}>
              open questions
            </FilterChip>
            <FilterChip on={query.mainOnly} count={model.main.size} disabled={model.main.size === 0}
              title="The line that reached where the project is now" onClick={() => ask({ mainOnly: !query.mainOnly })}>
              main line
            </FilterChip>
            {model.topics.length > 0 && (
              <select className="select tq-topic" aria-label="Topic" value={query.topic} onChange={(e) => ask({ topic: e.target.value })}>
                <option value="">any topic</option>
                {model.topics.map((t) => (
                  <option key={t.tag} value={t.tag}>{t.tag.replace(/^cat:/, '')} ({t.n})</option>
                ))}
              </select>
            )}
            <input ref={search} className="input tq-search" type="search" placeholder="Search steps  /" aria-label="Search steps"
              value={query.words} onChange={(e) => ask({ words: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') through(e.shiftKey ? -1 : 1)
                if (e.key === 'Escape') e.currentTarget.blur()
              }} />
            {hits && (
              <span className="tq-found" role="status">
                <b>{hits.size}</b> of {model.steps.length}
                <button className="btn tiny" aria-label="Previous match" disabled={hits.size === 0} onClick={() => through(-1)}>‹</button>
                <button className="btn tiny" aria-label="Next match" title="Next match (n)" disabled={hits.size === 0} onClick={() => through(1)}>›</button>
                <Segmented label="What to do with the rest" value={only ? 'only' : 'all'}
                  onChange={(v) => setPrefs({ only: v === 'only' })}
                  options={[{ key: 'all', label: 'highlight' }, { key: 'only', label: 'only these' }]} />
                <button className="btn ghost tiny" onClick={() => setQuery(ANY)}>clear</button>
              </span>
            )}
          </div>
          <Ribbon
            model={model}
            hits={hits}
            range={query.range}
            hovered={hovered}
            selected={selected}
            onRange={(range) => ask({ range })}
            onHover={setHovered}
            onSelect={visit}
          />
        </div>
      )}

      <div className={`split${step ? '' : ' no-inspector'}`}>
        <div className="pane" style={{ overflow: 'hidden' }}>
          {nothingLogged ? (
            <Empty
              glyph="⌥"
              title="Nothing logged yet"
              action={writable ? (
                <button className="btn primary" onClick={() => setLogging(true)}>
                  Log the first step
                </button>
              ) : undefined}
            >
              {writable
                ? `Say what you just did in a sentence — it is written up as the action, what it showed,
                  and where that leaves the project. Dead ends stay on the map on purpose; knowing what
                  did not work is the half of the record you cannot rebuild later.`
                : 'This project’s record is kept in its repo, and it has no steps in it yet.'}
            </Empty>
          ) : (
            <TrajectoryMap
              ref={map}
              model={model}
              layout={placed}
              orientation={orientation}
              hits={hits}
              selected={selected}
              hovered={hovered}
              onHover={setHovered}
              onSelect={go}
              onFold={fold}
              onLevel={setLevel}
              fitKey={`${projectId}-${orientation}-${narrowed ? [...narrowed].join() : ''}`}
              exportName={`${project?.key ?? 'project'}-trajectory`}
            />
          )}
        </div>

        {step?.plan && (
          <PlanPanel
            step={step}
            projectId={projectId}
            ideas={ideas}
            readOnly={!writable}
            paperIds={selection}
            onGo={visit}
            onChanged={async () => {
              await load()
              await reloadProjects()
            }}
            onClose={() => go(null)}
          />
        )}
        {step && !step.plan && (
          <StepPanel
            model={model}
            step={step}
            projectId={projectId}
            readOnly={!writable}
            current={data.project.current_state}
            onGo={visit}
            onChanged={async () => {
              await load()
              await reloadProjects()
            }}
            onClose={() => go(null)}
            planSlot={<PlanFrom step={step} projectId={projectId} ideas={ideas} paperIds={selection} onChanged={load} />}
          />
        )}
      </div>

      {refused && (
        <Modal title="Not exported" wide onClose={() => setRefused(null)}
          footer={<button className="btn" onClick={() => setRefused(null)}>Close</button>}>
          <p className="repo-said">{refused.message}</p>
          <SidesTable sides={refused.sides} />
        </Modal>
      )}

      {logging && (
        <LogStep
          projectId={projectId}
          fromState={data.project.current_state}
          states={data.nodes.filter((n) => n.kind === 'state')}
          paperIds={selection}
          onClose={() => setLogging(false)}
          onDone={async () => {
            setLogging(false)
            await load()
            await reloadProjects()
          }}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

/** Hours as typed, or null for a box left empty. */
const hours = (s: string): number | null => {
  const n = Number(s.trim().replace(',', '.'))
  return s.trim() && Number.isFinite(n) && n >= 0 ? n : null
}

function LogStep({
  projectId,
  fromState,
  states,
  paperIds,
  onClose,
  onDone,
}: {
  projectId: string
  fromState: string
  states: TrajNode[]
  paperIds: string[]
  onClose: () => void
  onDone: () => void
}) {
  const [from, setFrom] = useState(fromState)
  const [actionTitle, setActionTitle] = useState('')
  const [hypothesis, setHypothesis] = useState('')
  const [obsTitle, setObsTitle] = useState('')
  const [obsSummary, setObsSummary] = useState('')
  const [verdict, setVerdict] = useState('success')
  const [metrics, setMetrics] = useState('')
  const [stateTitle, setStateTitle] = useState('')
  const [humanH, setHumanH] = useState('')
  const [agentH, setAgentH] = useState('')
  const [machineH, setMachineH] = useState('')
  const [linkPapers, setLinkPapers] = useState(paperIds.length > 0)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    let parsed: Record<string, unknown> = {}
    if (metrics.trim()) {
      try {
        parsed = JSON.parse(metrics)
      } catch {
        for (const line of metrics.split(/[\n,]/)) {
          const [k, v] = line.split(/[:=]/)
          if (k && v) parsed[k.trim()] = Number(v.trim()) || v.trim()
        }
      }
    }
    const r = await withToast(
      api.advance(projectId, {
        from_state: from,
        action_title: actionTitle,
        hypothesis,
        observation_title: obsTitle,
        observation_summary: obsSummary,
        verdict,
        metrics: parsed,
        new_state_title: stateTitle,
        paper_ids: linkPapers ? paperIds : [],
        // Left empty is not recorded, which is not the same as none.
        spent: { human_h: hours(humanH), agent_h: hours(agentH), machine_h: hours(machineH) },
      }),
      'Step logged',
    )
    setBusy(false)
    if (r) onDone()
  }

  return (
    <Modal
      title="Log a step"
      wide
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={busy || !actionTitle.trim()}>
            {busy ? <Spinner /> : 'Commit step'}
          </button>
        </>
      }
    >
      <Field
        label="Branch from"
        hint="Branch from the state that owns the assets this work consumed — not automatically the latest one. That is what keeps the map a tree instead of a list."
      >
        <select className="select" value={from} onChange={(e) => setFrom(e.target.value)}>
          {states.map((s) => (
            <option key={s.node_id} value={s.node_id}>
              {s.node_id} — {s.title}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Action — what you did">
        <input
          className="input"
          autoFocus
          value={actionTitle}
          placeholder="Swap the value head for a learned reward model"
          onChange={(e) => setActionTitle(e.target.value)}
        />
      </Field>
      <Field label="Hypothesis — what it was testing" hint="State it so it could come out false.">
        <textarea className="textarea" rows={2} value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} />
      </Field>

      <div className="row-fields">
        <Field label="Observation — what happened">
          <input className="input" value={obsTitle} placeholder="+4.2 pts, but 1.8× slower" onChange={(e) => setObsTitle(e.target.value)} />
        </Field>
        <Field label="Verdict">
          <select className="select" value={verdict} onChange={(e) => setVerdict(e.target.value)}>
            <option value="success">success</option>
            <option value="dead_end">dead end</option>
            <option value="insight">insight</option>
            <option value="neutral">neutral</option>
            <option value="pending">pending</option>
          </select>
        </Field>
      </div>
      <Field label="Detail">
        <textarea className="textarea" rows={3} value={obsSummary} onChange={(e) => setObsSummary(e.target.value)} />
      </Field>
      <Field label="Metrics" hint='JSON, or plain "gsm8k: 0.71, latency_ms: 240".'>
        <input className="input mono" value={metrics} placeholder="gsm8k: 0.71, latency_ms: 240" onChange={(e) => setMetrics(e.target.value)} />
      </Field>
      <Field label="Resulting state" hint="Leave blank if this step did not move you anywhere new.">
        <input className="input" value={stateTitle} placeholder="Reward-model decoder, verified" onChange={(e) => setStateTitle(e.target.value)} />
      </Field>

      <div className="row-fields">
        <Field label="Your hours" hint="Only if noted. Empty means not recorded; 0 means none.">
          <input className="input mono" type="number" min="0" step="any" value={humanH} onChange={(e) => setHumanH(e.target.value)} />
        </Field>
        <Field label="Agent hours" hint="Agents' time on it.">
          <input className="input mono" type="number" min="0" step="any" value={agentH} onChange={(e) => setAgentH(e.target.value)} />
        </Field>
        <Field label="Machine hours" hint="Devices' time, summed.">
          <input className="input mono" type="number" min="0" step="any" value={machineH} onChange={(e) => setMachineH(e.target.value)} />
        </Field>
      </div>

      {paperIds.length > 0 && (
        <label className="check">
          <input type="checkbox" checked={linkPapers} onChange={(e) => setLinkPapers(e.target.checked)} />
          Link the {paperIds.length} papers in the working set to this action
        </label>
      )}
    </Modal>
  )
}
