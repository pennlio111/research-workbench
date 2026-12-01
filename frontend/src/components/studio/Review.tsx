import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, follow } from '../../api'
import { FilterChip } from '../controls'
import { Empty, Field, Modal } from '../ui'
import { useStore, withToast } from '../../store'
import type { AxisKey, Discussion, Synthesis, Turn } from '../../types'
import { partKey } from '../paperParts'
import EvolveView from './Evolve'

/**
 * Turns arrive as four labelled lines. Rendering them as labelled lines rather
 * than a wall of prose is the difference between reading a review and scanning
 * one, which is what you actually do with four reviewers and six axes.
 */
function TurnBody({ text }: { text: string }) {
  const parts = useMemo(() => {
    const out: { label: string; body: string }[] = []
    const re = /^\s*(Verdict|Claim|Why|Falsifier)\s*:\s*/i
    let current: { label: string; body: string } | null = null
    for (const line of (text || '').split('\n')) {
      const m = line.match(re)
      if (m) {
        if (current) out.push(current)
        current = { label: m[1].toLowerCase(), body: line.slice(m[0].length).trim() }
      } else if (current) {
        current.body += (current.body ? ' ' : '') + line.trim()
      } else if (line.trim()) {
        out.push({ label: '', body: line.trim() })
      }
    }
    if (current) out.push(current)
    return out
  }, [text])

  if (parts.length === 0) return null
  // Unstructured reply (an older run, or a model that ignored the format).
  if (parts.every((p) => !p.label)) return <div className="turn-body">{text}</div>

  return (
    <div className="turn-body">
      {parts.map((p, i) =>
        p.label === 'verdict' ? null : (
          <div key={i} className="turn-part">
            {p.label && <span className="turn-part-label">{p.label}</span>}
            {p.body}
          </div>
        ),
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

/**
 * The review room: a group of critical reviewers on one question, one axis of
 * the argument at a time, closed by a chair's scorecard.
 *
 * It is not a place of its own any more. It is what "stress-test" opens — on
 * an idea, whose review is filed with it and whose next actions come back as
 * ideas built on it — or on a past review, to read or resume.
 */
export function ReviewRoom({
  projectId,
  paperIds,
  idea,
  openId,
  onChanged,
}: {
  projectId: string
  paperIds: string[]
  /** The idea under test. */
  idea?: { id: string; title: string; hypothesis?: string; method?: string }
  /** A past review to open on arrival. */
  openId?: string
  onChanged?: () => void
}) {
  const { axes, defaultAxes, personas: personaOptions } = useStore()
  const projectName = useStore((s) => s.projects.find((p) => p.id === projectId)?.name ?? '')
  const [topic, setTopic] = useState(() => idea
    ? [idea.title, idea.hypothesis && `Claim: ${idea.hypothesis}`, idea.method && `Method: ${idea.method}`]
      .filter(Boolean).join('\n')
    : '')
  const [chosen, setChosen] = useState<string[]>(['theorist', 'empiricist', 'critic', 'engineer'])
  const [chosenAxes, setChosenAxes] = useState<AxisKey[]>([])
  const [rounds, setRounds] = useState(2)
  // The quick loop first: one box, three roles, no settings to make.
  const [mode, setMode] = useState<'evolve' | 'review'>('evolve')
  const [loops, setLoops] = useState(3)
  const [options, setOptions] = useState(false)
  const config = useStore((s) => s.config)
  const routed = (task: string) => {
    const name = config?.task_providers?.[task] || config?.chat_provider || ''
    return config?.providers?.[name]?.label ?? name
  }
  // The proposer, online or on your own box: one click, saved as its route.
  const localName = Object.entries(config?.providers ?? {}).find(([, p]) => p.local && p.configured)?.[0] ?? ''
  const proposerLocal = !!localName && (config?.task_providers?.propose || config?.chat_provider) === localName
  const routePropose = async (name: string) => {
    const saved = await withToast(api.saveConfig({ task_providers: { ...(config?.task_providers ?? {}), propose: name } }))
    if (saved) useStore.setState({ config: saved })
  }
  const [running, setRunning] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [live, setLive] = useState<{ agent: string; axis: AxisKey | ''; text: string } | null>(null)
  const [synthesis, setSynthesis] = useState<Synthesis | null>(null)
  const [current, setCurrent] = useState<string | null>(null)
  const [history, setHistory] = useState<Discussion[]>([])
  const [stopped, setStopped] = useState('')
  const abort = useRef<AbortController | null>(null)
  // Every run this one continues, oldest first: the idea's whole trajectory.
  const [thread, setThread] = useState<Discussion[]>([])
  useEffect(() => {
    if (!current) {
      setThread([])
      return
    }
    let alive = true
    api.discussionThread(current).then((t) => alive && setThread(t), () => alive && setThread([]))
    return () => {
      alive = false
    }
  }, [current, synthesis])
  const logRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (chosenAxes.length === 0 && defaultAxes.length > 0) setChosenAxes(defaultAxes)
  }, [defaultAxes, chosenAxes.length])

  const axisOf = (k: AxisKey | '') => axes.find((a) => a.key === k || a.key === partKey(k))

  const loadHistory = useCallback(async () => {
    const r = await withToast(api.discussions(projectId, idea?.id))
    if (r) setHistory(r)
  }, [projectId])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [live?.text, turns.length])

  const labelOf = (k: string) => ROLE[k]?.label ?? personaOptions.find((p) => p.key === k)?.label ?? k
  const glyphOf = (k: string) => ROLE[k]?.glyph ?? personaOptions.find((p) => p.key === k)?.glyph ?? '·'

  /**
   * Follow a review that is already running on the server.
   *
   * The room is a background job, so this only watches what it has written.
   * Leaving the tab aborts the watching, never the review — come back and the
   * turns are all there.
   */
  const watch = useCallback(
    async (id: string, from = 0) => {
      abort.current?.abort()
      abort.current = new AbortController()
      setRunning(true)
      try {
        await follow(
          `/discussions/${id}/stream?after=${from}`,
          (e) => {
            if (e.type === 'turn_end') {
              setLive(null)
              setTurns((t) =>
                t.some((x) => x.seq === e.seq)
                  ? t
                  : [...t, {
                      seq: e.seq, round: e.round ?? 0, agent: e.agent, axis: e.axis ?? '',
                      verdict: e.verdict ?? '', content: e.content, created_at: e.created_at ?? '',
                    }],
              )
            } else if (e.type === 'synthesis') {
              setLive(null)
              setSynthesis(e.synthesis)
            } else if (e.type === 'error') {
              setLive(null)
              setStopped(e.message)
            }
          },
          abort.current.signal,
        )
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          useStore.getState().toast((err as Error).message, 'err')
        }
      }
      setRunning(false)
      void loadHistory()
    },
    [loadHistory],
  )

  const run = async (kind: 'evolve' | 'review' = mode) => {
    if (!topic.trim()) return
    setMode(kind)
    setTurns([])
    setSynthesis(null)
    setLive(null)
    setStopped('')

    const disc = await withToast(
      api.createDiscussion(kind === 'evolve'
        ? { project_id: projectId, topic, paper_ids: paperIds, personas: chosen, axes: [], rounds: loops, idea_id: idea?.id, mode: kind }
        : { project_id: projectId, topic, paper_ids: paperIds, personas: chosen, axes: chosenAxes, rounds, idea_id: idea?.id, mode: kind }),
    )
    if (!disc) return
    setCurrent(disc.id)

    const started = await withToast(api.runDiscussion(disc.id))
    if (!started) return
    useStore.getState().toast(`${kind === 'evolve' ? 'Sharpening' : 'Audit'} started — it keeps going if you navigate away`, 'ok')
    void watch(disc.id)
  }

  /** The next run on the same idea, linked to this one: audit what was
   *  sharpened, or sharpen what the audit found weak. */
  const followUp = async (kind: 'sharpen' | 'audit') => {
    if (!current) return
    const d = await withToast(api.followDiscussion(current, kind))
    if (!d) return
    setMode(d.mode === 'evolve' ? 'evolve' : 'review')
    setTopic(d.topic)
    setTurns([])
    setSynthesis(null)
    setStopped('')
    setCurrent(d.id)
    const started = await withToast(api.runDiscussion(d.id))
    if (!started) return
    logRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
    void watch(d.id)
  }

  /** Pick a stopped review up where it stopped: the turns already written are
   *  kept, and only the missing ones are paid for. */
  const resume = async () => {
    if (!current) return
    setStopped('')
    const started = await withToast(api.runDiscussion(current))
    if (!started) return
    void watch(current, Math.max(0, ...turns.map((t) => t.seq)))
  }

  // Stop watching on unmount; the review itself is untouched.
  useEffect(() => () => abort.current?.abort(), [])

  // Arriving on a past review: open it (and keep watching, if it still runs).
  useEffect(() => {
    if (openId) void openPast(openId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId])

  const openPast = async (id: string) => {
    const d = await withToast(api.discussion(id))
    if (!d) return
    abort.current?.abort()
    setCurrent(d.id)
    setMode(d.mode === 'evolve' ? 'evolve' : 'review')
    setTopic(d.topic)
    setTurns(d.turns ?? [])
    const failed = d.status === 'error'
    setStopped(failed ? `Review stopped — ${d.synthesis?.error || 'see Jobs for why'}` : '')
    setSynthesis(failed ? null : d.synthesis ?? null)
    setRunning(d.status === 'running')
    if (d.status === 'running') void watch(d.id, Math.max(0, ...(d.turns ?? []).map((t) => t.seq)))
  }

  return (
    <div className="split review-room">
      <div className="pane pad" ref={logRef}>
        <div className="card disc-start">
          <Field label={idea ? 'The idea' : 'An idea, or a question about one'}
            hint={`Sharpen goes deep: a challenger attacks the weakest element, a proposer fixes or defends it, a judge keeps only what is better. Audit goes broad: four reviewers grade all six elements. Each hands over to the other. ${paperIds.length ? `They read the ${paperIds.length} papers in your working set` : `They find the papers in ${projectName || 'the project'} that bear on it`}, and your notes and verdicts.`}>
            <textarea
              className="textarea"
              rows={3}
              value={topic}
              placeholder="e.g. Gate prompt edits on a held-out batch, so reflection cannot overfit the minibatch it learned from"
              onChange={(e) => setTopic(e.target.value)}
            />
          </Field>
          <div className="hstack" style={{ flexWrap: 'wrap', gap: 10 }}>
            {localName && (
              <span className="hstack tiny" style={{ gap: 6 }} title="Where the proposer runs — the same switch as Settings › Routing">
                <span className="faint">✎ proposer</span>
                <FilterChip on={!proposerLocal} onClick={() => void routePropose(config?.chat_provider || 'deepseek')}
                  title="The proposer runs on the hosted model (DeepSeek): stronger, costs a little">online</FilterChip>
                <FilterChip on={proposerLocal} onClick={() => void routePropose(localName)}
                  title="The proposer runs on your own box: free, weaker">local</FilterChip>
              </span>
            )}
            <span className="tiny faint" title="Settings › Routing › Agent discussion">
              {!localName && <>✎ proposer: {routed('propose')} · </>}⚔ ⚖ {routed('discussion')}
            </span>
            <button className="linkish tiny" onClick={() => setOptions(!options)}>{options ? 'fewer options' : 'options'}</button>
            <div className="topbar-spacer" />
            {running ? (
              <button className="btn" title="Stops following it here. The run itself keeps going."
                onClick={() => { abort.current?.abort(); setRunning(false) }}>Stop watching</button>
            ) : (
              <>
                <button className="btn" onClick={() => void run('review')}
                  disabled={!topic.trim() || chosen.length === 0 || chosenAxes.length === 0}
                  title={`Four reviewers grade all six elements; a chair scores them. ${chosenAxes.length + (rounds - 1) * chosen.length + 1} model calls`}>
                  Audit all six
                </button>
                <button className="btn primary" onClick={() => void run('evolve')} disabled={!topic.trim()}
                  title={`Attack and fix one element per round, up to ${loops} rounds — about ${loops * 3 + 1} model calls`}>
                  Sharpen it
                </button>
              </>
            )}
          </div>
          {options && (
            <div className="disc-options">
              <div className="hstack" style={{ gap: 8 }}>
                <span className="micro">sharpen</span>
                <select className="select" style={{ width: 'auto' }} value={loops} onChange={(e) => setLoops(Number(e.target.value))}
                  aria-label="Rounds">
                  {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>up to {n} round{n === 1 ? '' : 's'}</option>)}
                </select>
              </div>
              <div className="hstack" style={{ flexWrap: 'wrap', gap: 5 }}>
                <span className="micro">audit</span>
                {axes.map((a) => (
                  <FilterChip key={a.key} on={chosenAxes.includes(a.key)} title={a.brief}
                    onClick={() => setChosenAxes((c) => c.includes(a.key) ? c.filter((x) => x !== a.key) : [...c, a.key])}>
                    {a.glyph} {a.label}
                  </FilterChip>
                ))}
              </div>
              <div className="hstack" style={{ flexWrap: 'wrap', gap: 5 }}>
                <span className="micro" title="The audit's panel. In sharpen, they take the challenger's seat in turn, one per round">reviewers</span>
                {personaOptions.filter((p) => p.key !== 'moderator').map((p) => (
                  <FilterChip key={p.key} on={chosen.includes(p.key)}
                    onClick={() => setChosen((c) => (c.includes(p.key) ? c.filter((x) => x !== p.key) : [...c, p.key]))}>
                    {p.glyph} {p.label}
                  </FilterChip>
                ))}
                <select className="select" style={{ width: 'auto' }} value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>
                  <option value={1}>audit only</option>
                  <option value={2}>+1 cross-examination</option>
                  <option value={3}>+2 cross-examinations</option>
                  <option value={4}>+3 cross-examinations</option>
                </select>
              </div>
            </div>
          )}
        </div>

        {stopped && !running && (
          <div className="card sb-stopped" role="alert">
            <div className="tiny" style={{ color: 'var(--bad)' }}>{stopped}</div>
            <div className="hstack" style={{ marginTop: 8 }}>
              <span className="tiny faint">
                {turns.length > 0
                  ? `The ${turns.length} turn${turns.length === 1 ? '' : 's'} already written are kept; resuming runs only the rest.`
                  : 'Nothing was written yet.'}
              </span>
              <div className="topbar-spacer" />
              <button className="btn primary tiny" onClick={resume}>Resume review</button>
            </div>
          </div>
        )}

        {turns.length === 0 && !live && !synthesis && !stopped && mode === 'evolve' && (
          <Empty glyph="⚖" title="Nothing being sharpened yet">
            Each round: the challenger names the one part most likely to sink the idea and what would settle it; the
            proposer rewrites just that part, or defends it; the judge keeps the change only if it beats the last
            version. Every objection and verdict is kept, so a rejected fix is not tried twice.
          </Empty>
        )}
        {turns.length === 0 && !live && !synthesis && !stopped && mode === 'review' && (
          <Empty glyph="◎" title="Nothing under review yet">
            The room attacks one part of the argument at a time — motivation, hypothesis, problem
            formulation, method, results, limitations. Every turn carries a verdict and the observation that would
            overturn it, and the chair closes with a per-axis scorecard.
          </Empty>
        )}

        {mode === 'evolve' && (turns.length > 0 || running) && (
          <EvolveView turns={turns} synthesis={synthesis} running={running} discussionId={current}
            builtOn={idea?.title} onAdded={onChanged}
            onAudit={() => void followUp('audit')} onSharpenOn={() => void followUp('sharpen')}
            thread={thread.filter((d) => d.id !== current)} onOpen={(id) => void openPast(id)} />
        )}

        {mode !== 'evolve' && turns.map((t) => (
          <div key={t.seq} className={`turn ${t.agent}`}>
            <div className="turn-head">
              <span className="turn-agent">
                {glyphOf(t.agent)} {labelOf(t.agent)}
              </span>
              {t.axis && (
                <span className="axis-chip">
                  {axisOf(t.axis)?.glyph} {axisOf(t.axis)?.label ?? t.axis}
                </span>
              )}
              {t.verdict && <span className={`verdict ${t.verdict}`}>{t.verdict}</span>}
            </div>
            <TurnBody text={t.content} />
          </div>
        ))}

        {running && (
          <div className="turn" style={{ borderLeftColor: 'var(--accent)' }}>
            <div className="turn-head">
              <span className="spin" />
              <span className="turn-round">
                {mode === 'evolve'
                  ? turns.length === 0 ? 'putting the idea into its six elements — this continues if you go elsewhere'
                    : `${ROLE[NEXT[turns[turns.length - 1]?.agent ?? ''] ?? 'challenger'].label} is thinking — this continues if you go elsewhere`
                  : `reviewer ${turns.length + 1} of ${chosenAxes.length + (rounds - 1) * chosen.length + 1} is writing — this continues if you go elsewhere`}
              </span>
            </div>
          </div>
        )}

        {synthesis && !synthesis.error && synthesis.mode !== 'evolve' && (
          <SynthesisCard synthesis={synthesis} discussionId={current} builtOn={idea?.title} onAdded={onChanged}
            onSharpen={() => void followUp('sharpen')} />
        )}
      </div>

      <div className="pane" style={{ borderLeft: 'var(--line)', background: 'var(--ink-850)' }}>
        <div className="inspector-head">
          <div className="card-title">{idea ? 'Past stress-tests of this idea' : 'Past runs'}</div>
        </div>
        <div style={{ padding: '10px 14px' }}>
          {history.length === 0 && <p className="tiny faint">None yet.</p>}
          {threads(history).map(({ d, depth }) => (
            <button
              key={d.id}
              className={`disc-run${current === d.id ? ' on' : ''}`}
              style={{ marginLeft: depth * 14, width: `calc(100% - ${depth * 14}px)` }}
              onClick={() => openPast(d.id)}
            >
              <div className="disc-run-head">
                {depth > 0 && <span className="faint">↳</span>}
                <span className={`disc-kind ${d.mode === 'evolve' ? 'sharpen' : 'audit'}`}>{d.mode === 'evolve' ? 'sharpen' : 'audit'}</span>
                <span className="tiny faint mono">{d.created_at.slice(5, 10)}</span>
                <span className="tiny" style={{ marginLeft: 'auto', color: d.status === 'done' ? 'var(--ok)' : 'var(--warn)' }}>{d.status}</span>
              </div>
              {depth === 0 && <div className="disc-run-topic">{d.topic.replace(/^#\s*/, '').slice(0, 110)}</div>}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

/** The three roles of the quick loop, as the room names them. */
const ROLE: Record<string, { label: string; glyph: string }> = {
  challenger: { label: 'Challenger', glyph: '⚔' },
  proposer: { label: 'Proposer', glyph: '✎' },
  judge: { label: 'Judge', glyph: '⚖' },
}
/** Who speaks after whom. */
const NEXT: Record<string, string> = { idea: 'challenger', challenger: 'proposer', proposer: 'judge', judge: 'challenger', '': 'challenger' }

/** Runs as threads: each follow-up under the run it continues, newest thread first. */
function threads(list: Discussion[]): { d: Discussion; depth: number }[] {
  const ids = new Set(list.map((d) => d.id))
  const kids = new Map<string, Discussion[]>()
  for (const d of list) {
    if (d.parent_id && ids.has(d.parent_id)) kids.set(d.parent_id, [...(kids.get(d.parent_id) ?? []), d])
  }
  const out: { d: Discussion; depth: number }[] = []
  const walk = (d: Discussion, depth: number) => {
    out.push({ d, depth: Math.min(depth, 4) })
    for (const k of [...(kids.get(d.id) ?? [])].sort((x, y) => x.created_at.localeCompare(y.created_at))) walk(k, depth + 1)
  }
  for (const d of list) if (!d.parent_id || !ids.has(d.parent_id)) walk(d, 0)
  return out
}

function SynthesisCard({ synthesis, discussionId, builtOn, onAdded, onSharpen }: {
  synthesis: Synthesis
  discussionId: string | null
  builtOn?: string
  onAdded?: () => void
  onSharpen?: () => void
}) {
  const weak = (synthesis.scorecard ?? []).filter((s) => s.verdict === 'weak' || s.verdict === 'broken').length
  const { axes } = useStore()
  const [added, setAdded] = useState(false)
  const axisLabel = (k: AxisKey) => axes.find((a) => a.key === k || a.key === partKey(k))?.label ?? k
  const axisGlyph = (k: AxisKey) => axes.find((a) => a.key === k || a.key === partKey(k))?.glyph ?? '·'

  return (
    <div className="card" style={{ borderLeft: '3px solid var(--paper)', marginTop: 18 }}>
      <div className="card-head">
        <span className="card-title">◎ Chair’s close</span>
        <div className="card-actions">
          {discussionId && onSharpen && weak > 0 && (
            <button className="btn tiny primary" onClick={onSharpen}
              title="Start the sharpening loop on this idea, attacking the elements this audit found weak or broken first">
              Sharpen the {weak} weak element{weak === 1 ? '' : 's'} →
            </button>
          )}
          {discussionId && (synthesis.next_actions?.length ?? 0) > 0 && (
            <button
              className="btn tiny primary"
              disabled={added}
              onClick={async () => {
                const r = await withToast(api.discussionToIdeas(discussionId))
                if (r) {
                  setAdded(true)
                  onAdded?.()
                  useStore.getState().toast(builtOn
                    ? `${r.created.length} actions added as ideas built on “${builtOn.slice(0, 40)}”`
                    : `${r.created.length} actions added to the board`, 'ok')
                }
              }}
            >
              {added ? 'on the board' : 'Add actions to the board'}
            </button>
          )}
        </div>
      </div>

      {synthesis.verdict && (
        <div style={{ fontFamily: 'var(--font-text)', lineHeight: 1.6, marginBottom: 14, maxWidth: '78ch' }}>
          {synthesis.verdict}
        </div>
      )}

      {(synthesis.scorecard?.length ?? 0) > 0 && (
        <>
          <div className="card-title" style={{ marginBottom: 2 }}>Scorecard</div>
          <div className="scorecard">
            {synthesis.scorecard!.map((s, i) => (
              <div className="score-row" key={i}>
                <div className="score-axis">
                  {axisGlyph(s.axis)} {axisLabel(s.axis)}
                </div>
                <div className={`verdict ${s.verdict || 'unresolved'}`}>{s.verdict || 'unresolved'}</div>
                <div>
                  <div className="score-finding">{s.finding}</div>
                  {s.weakest_point && (
                    <div className="score-weak">
                      <b>open:</b> {s.weakest_point}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {(synthesis.consensus?.length ?? 0) > 0 && (
        <>
          <div className="card-title" style={{ marginBottom: 5 }}>Agreed</div>
          <ul className="bullets">{synthesis.consensus!.map((c, i) => <li key={i}>{c}</li>)}</ul>
        </>
      )}

      {(synthesis.disagreements?.length ?? 0) > 0 && (
        <>
          <div className="card-title" style={{ margin: '14px 0 5px' }}>Still contested</div>
          {synthesis.disagreements!.map((d, i) => (
            <div key={i} style={{ marginBottom: 9 }}>
              <div className="tiny" style={{ color: 'var(--paper)' }}>{d.point}</div>
              <div className="tiny faint">{d.positions}</div>
              <div className="tiny" style={{ color: 'var(--accent)' }}>settles it: {d.resolver}</div>
            </div>
          ))}
        </>
      )}

      {(synthesis.next_actions?.length ?? 0) > 0 && (
        <>
          <div className="card-title" style={{ margin: '14px 0 5px' }}>Do next</div>
          {synthesis.next_actions!.map((a, i) => (
            <div key={i} className="sao action" style={{ marginBottom: 12 }}>
              <div className="sao-label">
                {a.priority ?? i + 1} · {a.effort}
              </div>
              <div className="sao-body">{a.title}</div>
              {a.hypothesis && <div className="tiny dim" style={{ marginTop: 4 }}>tests: {a.hypothesis}</div>}
              {a.expected_signal && <div className="tiny faint" style={{ marginTop: 3 }}>{a.expected_signal}</div>}
            </div>
          ))}
        </>
      )}
    </div>
  )
}


/** The review room, over whatever you were doing. */
export function ReviewModal({ onClose, ...room }: Parameters<typeof ReviewRoom>[0] & { onClose: () => void }) {
  return (
    <Modal title={room.idea ? `Stress-test · ${room.idea.title.slice(0, 70)}` : 'Review'} size="xl" onClose={onClose}>
      <ReviewRoom {...room} />
    </Modal>
  )
}
