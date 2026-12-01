import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { projectPath } from '../../nav'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { Discussion, Synthesis, Turn } from '../../types'

/**
 * An idea being sharpened, laid out as what it is: six elements, and rounds
 * that each attack one of them.
 *
 * The board at the top is the idea as it stands — every element with what has
 * happened to it (attacked, revised, defended, a fix rejected). Below, a round
 * is one exchange: the attack, the element before and after (or the defence),
 * and the verdict. Nothing is prose the reader has to dig an answer out of.
 */

export const ELEMENTS: { key: string; label: string; glyph: string }[] = [
  { key: 'motivation', label: 'Motivation', glyph: '①' },
  { key: 'hypothesis', label: 'Hypothesis', glyph: '②' },
  { key: 'problem', label: 'Problem', glyph: '③' },
  { key: 'method', label: 'Method', glyph: '④' },
  { key: 'result', label: 'Results', glyph: '⑤' },
  { key: 'limitation', label: 'Limitations', glyph: '⑥' },
]
const LABEL = Object.fromEntries(ELEMENTS.map((e) => [e.key, e.label]))

type Parts = Record<string, string>
interface Attack { objection: string; evidence?: string; test?: string; persona?: string }
interface Answer { move: 'revise' | 'defend'; before?: string; after?: string; change?: string; defence?: string }
interface Ruling { keep: boolean; why?: string; still_open?: string }
interface Round { n: number; axis: string; verdict: string; attack?: Attack; answer?: Answer; ruling?: Ruling }

const read = <T,>(t: Turn): T | null => {
  try {
    return JSON.parse(t.content) as T
  } catch {
    return null
  }
}

/** What has happened to one element, latest first. */
type Mark = { state: 'attacked' | 'revised' | 'defended' | 'rejected'; round: number }

function digest(turns: Turn[]) {
  let start: Parts | null = null
  const rounds: Round[] = []
  let sound = false
  for (const t of turns) {
    if (t.agent === 'idea') start = read<{ parts: Parts }>(t)?.parts ?? null
    else if (t.agent === 'challenger') {
      if (t.verdict === 'sound') {
        sound = true
        continue
      }
      rounds.push({ n: t.round, axis: t.axis, verdict: t.verdict, attack: read<Attack>(t) ?? { objection: t.content } })
    } else {
      const r = rounds.find((x) => x.n === t.round)
      if (!r) continue
      if (t.agent === 'proposer') r.answer = read<Answer>(t) ?? undefined
      if (t.agent === 'judge') r.ruling = read<Ruling>(t) ?? undefined
    }
  }
  const parts: Parts = { ...(start ?? {}) }
  const marks: Record<string, Mark> = {}
  // Every version the idea went through: the start, then one per kept revision.
  const versions: { parts: Parts; round: number; axis: string }[] = start ? [{ parts: { ...start }, round: 0, axis: '' }] : []
  for (const r of rounds) {
    if (!r.ruling) {
      marks[r.axis] = { state: 'attacked', round: r.n }
      continue
    }
    if (r.answer?.move === 'revise' && r.ruling.keep && r.answer.after) {
      parts[r.axis] = r.answer.after
      marks[r.axis] = { state: 'revised', round: r.n }
      versions.push({ parts: { ...parts }, round: r.n, axis: r.axis })
    } else if (r.answer?.move === 'defend' && r.ruling.keep) marks[r.axis] = { state: 'defended', round: r.n }
    else marks[r.axis] = { state: 'rejected', round: r.n }
  }
  return { start, parts, marks, rounds, sound, versions }
}

/** One run of the thread, in a few words: what it changed, or what it found weak. */
function stepSay(d: Discussion): string {
  const syn = d.synthesis ?? {}
  if (d.mode === 'evolve') {
    const kept = (syn.changelog ?? []).filter((r) => r.kept && r.move === 'revise').map((r) => LABEL[r.axis] ?? r.axis)
    return kept.length ? `revised ${[...new Set(kept)].join(', ')}` : d.status === 'done' ? 'nothing changed' : d.status
  }
  const weak = (syn.scorecard ?? []).filter((x) => x.verdict === 'weak' || x.verdict === 'broken').map((x) => LABEL[x.axis] ?? x.axis)
  return weak.length ? `weak: ${weak.join(', ')}` : d.status === 'done' ? 'all sound' : d.status
}

const MARK_SAY: Record<Mark['state'], string> = {
  attacked: 'under attack', revised: 'revised', defended: 'defended', rejected: 'fix rejected',
}

export default function EvolveView({ turns, synthesis, running, discussionId, builtOn, onAdded, onAudit, onSharpenOn, thread, onOpen }: {
  turns: Turn[]
  synthesis: Synthesis | null
  running: boolean
  discussionId: string | null
  builtOn?: string
  onAdded?: () => void
  /** Hand the last version to the panel, to grade all six elements. */
  onAudit?: () => void
  /** Run more rounds from the last version. */
  onSharpenOn?: () => void
  /** The runs this one continues, oldest first. */
  thread?: Discussion[]
  onOpen?: (id: string) => void
}) {
  const personas = useStore((st) => st.personas)
  const who = (k?: string) => personas.find((p) => p.key === k)
  const { start, parts: latest, marks: latestMarks, rounds, sound, versions: own } = useMemo(() => digest(turns), [turns])
  // Versions across the whole thread: earlier sharpen runs, then this one. A
  // run that carries on from another starts where it ended, so that repeat is
  // not counted twice.
  const { versions, firstOwn } = useMemo(() => {
    const all: { parts: Parts; round: number; axis: string; run: number }[] = []
    const earlier = (thread ?? []).filter((d) => d.mode === 'evolve' && d.turns?.length)
    earlier.forEach((d, i) => {
      for (const v of digest(d.turns!).versions) {
        const last = all[all.length - 1]
        if (v.round === 0 && last && JSON.stringify(last.parts) === JSON.stringify(v.parts)) continue
        all.push({ ...v, run: i + 1 })
      }
    })
    const firstOwn = all.length
    for (const v of own) {
      const last = all[all.length - 1]
      if (v.round === 0 && last && JSON.stringify(last.parts) === JSON.stringify(v.parts)) continue
      all.push({ ...v, run: earlier.length + 1 })
    }
    return { versions: all, firstOwn }
  }, [thread, own])
  // Which version the board shows: the latest unless one is picked on the strip.
  const [picked, setPicked] = useState<number | null>(null)
  const at = picked !== null && picked < versions.length - 1 ? picked : null
  const parts = at === null ? latest : versions[at].parts
  const prev = at === null ? (versions[0]?.parts ?? start) : at > 0 ? versions[at - 1].parts : null
  const marks = at === null ? latestMarks : {}
  const [kept, setKept] = useState('')
  const navigate = useNavigate()
  const project = useStore((st) => st.projects.find((p) => p.id === st.projectId))
  const toStudio = (id: string) => project && navigate(`${projectPath(project, 'studio')}?idea=${id}`)
  const [added, setAdded] = useState(false)
  const done = !!synthesis && !synthesis.error
  // Elements that now differ from the start — not kept changes, of which one element can have several.
  const origin = versions[0]?.parts ?? start
  const fixes = origin ? ELEMENTS.filter((e) => (origin[e.key] ?? '') !== (latest[e.key] ?? '')).length : 0

  const steps = thread ?? []
  return (
    <div className="ev">
      {steps.length > 0 && (
        <section className="ev-trail">
          <span className="ev-kicker">Trajectory</span>
          {steps.map((d) => (
            <button key={d.id} className="ev-trail-step" onClick={() => onOpen?.(d.id)} title="Open this run">
              <span className={`disc-kind ${d.mode === 'evolve' ? 'sharpen' : 'audit'}`}>{d.mode === 'evolve' ? 'sharpen' : 'audit'}</span>
              <span className="ev-trail-say">{stepSay(d)}</span>
              <span className="ev-arrow">→</span>
            </button>
          ))}
          <span className="ev-trail-step here"><span className="disc-kind sharpen">sharpen</span><span className="ev-trail-say">this run</span></span>
        </section>
      )}
      {start && (
        <section className="ev-board">
          <header className="ev-board-head">
            <span className="ev-kicker">{done ? 'The idea, sharpened' : 'The idea'}</span>
            <span className="ev-title">{parts.title || 'Untitled idea'}</span>
            <span className="ev-count">
              {fixes ? `${fixes} element${fixes === 1 ? '' : 's'} revised` : 'as you wrote it'}
            </span>
            {done && discussionId && at === null && (
              <span className="ev-actions">
                {onSharpenOn && (
                  <button className="btn tiny primary" onClick={onSharpenOn}
                    title="Run more rounds, starting from this version — the trajectory carries on">Sharpen further</button>
                )}
                {onAudit && (
                  <button className="btn tiny" onClick={onAudit}
                    title="Four reviewers grade all six elements of this version, to catch what the rounds did not reach">Audit all six</button>
                )}
                {kept ? (
                  <button className="btn tiny" onClick={() => toStudio(kept)}
                    title={builtOn ? 'The idea on your shortlist now reads as this version' : 'One card in the Studio pantry, under Ideas'}>
                    {builtOn ? 'Applied ✓' : 'Saved ✓ — open in Studio ↗'}</button>
                ) : (
                  <button className="btn tiny" onClick={async () => {
                    const r = await withToast(api.keepDiscussion(discussionId))
                    if (r) {
                      setKept(r.idea.id)
                      onAdded?.()
                      useStore.getState().toast(builtOn
                        ? `“${builtOn.slice(0, 40)}” now reads as the sharpened version`
                        : 'Saved as one idea card — Studio › The pass › Served', 'ok')
                    }
                  }} title={builtOn ? 'Rewrite the idea on your shortlist as this version — same card, its history keeps the change'
                    : 'Save this version as ONE idea card: title, all six elements, and the papers it drew on'}>
                    {builtOn ? 'Apply to this idea' : 'Save as idea'}
                  </button>
                )}
                {(synthesis?.next_actions?.length ?? 0) > 0 && (
                  <button className="btn tiny ghost" disabled={added} onClick={async () => {
                    const r = await withToast(api.discussionToIdeas(discussionId))
                    if (r) {
                      setAdded(true)
                      onAdded?.()
                      useStore.getState().toast(`${r.created.length} open question${r.created.length === 1 ? '' : 's'} saved as ideas`, 'ok')
                    }
                  }} title="Each objection still open becomes its own idea card in the Studio: the test that would settle it">
                    {added ? 'saved ✓' : `Open questions → ideas (${synthesis!.next_actions!.length})`}
                  </button>
                )}
              </span>
            )}
          </header>
          {versions.length > 1 && (
            <nav className="ev-versions" aria-label="Versions">
              {versions.map((v, i) => {
                const on = (at ?? versions.length - 1) === i
                return (
                  <button key={i} className={`ev-v${on ? ' on' : ''}${i < firstOwn ? ' earlier' : ''}`}
                    onClick={() => setPicked(i === versions.length - 1 ? null : i)}
                    title={i === 0 ? 'As it started' : `Run ${v.run}, round ${v.round}: ${LABEL[v.axis] ?? v.axis} revised`}>
                    <b>v{i + 1}</b>{i === 0 ? ' start' : ` ${LABEL[v.axis] ?? v.axis}`}
                  </button>
                )
              }).flatMap((b, i) => (i ? [<span key={`a${i}`} className={`ev-arrow${versions[i].run !== versions[i - 1].run ? ' run' : ''}`}
                title={versions[i].run !== versions[i - 1].run ? `run ${versions[i].run} begins` : undefined}>
                {versions[i].run !== versions[i - 1].run ? '⇢' : '→'}</span>, b] : [b]))}
              {at !== null && (
                <button className="linkish tiny" style={{ marginLeft: 8 }} onClick={() => setPicked(null)}>
                  {at === 0 ? 'the idea as it started' : `v${at + 1} — highlighted: what changed from v${at}`} · back to the latest
                </button>
              )}
            </nav>
          )}
          {ELEMENTS.map((e) => {
            const m = marks[e.key]
            const changed = !!prev && prev[e.key] !== parts[e.key]
            return (
              <div key={e.key} className={`ev-el${m ? ` ${m.state}` : ''}${changed ? ' changed' : ''}`}>
                <span className="ev-el-name"><i>{e.glyph}</i>{e.label}</span>
                <span className="ev-el-text">{parts[e.key] || <span className="faint">not stated</span>}</span>
                <span className="ev-el-mark">{m && <><b>R{m.round}</b> {MARK_SAY[m.state]}</>}</span>
              </div>
            )
          })}
        </section>
      )}

      {rounds.map((r) => (
        <section key={r.n} className="ev-round">
          <header className="ev-round-head">
            <span className="ev-round-n">Round {r.n}</span>
            <span className="ev-target">⚔ attack on <b>{LABEL[r.axis] ?? r.axis}</b>
              {who(r.attack?.persona) && <> by <span className="ev-persona">{who(r.attack?.persona)!.glyph} {who(r.attack?.persona)!.label}</span></>}
            </span>
            {r.verdict && <span className={`ev-sev ${r.verdict}`}>{r.verdict}</span>}
            {r.ruling && (
              <span className={`ev-outcome ${r.ruling.keep ? 'kept' : 'rejected'}`}>
                {r.answer?.move === 'defend' ? (r.ruling.keep ? 'defended' : 'defence failed') : r.ruling.keep ? 'fix kept' : 'fix rejected'}
              </span>
            )}
          </header>

          <div className="ev-step attack">
            <span className="ev-who" title={who(r.attack?.persona) ? `The challenger, arguing as the ${who(r.attack?.persona)!.label}` : undefined}>
              ⚔ {who(r.attack?.persona)?.label ?? 'Challenger'}
            </span>
            <div>
              <div className="ev-say">{r.attack?.objection}</div>
              {r.attack?.evidence && <div className="ev-aside"><b>evidence</b> {r.attack.evidence}</div>}
              {r.attack?.test && <div className="ev-aside"><b>settles it</b> {r.attack.test}</div>}
            </div>
          </div>

          {r.answer && (
            <div className={`ev-step ${r.answer.move}`}>
              <span className="ev-who">{r.answer.move === 'defend' ? '🛡 Proposer defends' : '✎ Proposer revises'}</span>
              {r.answer.move === 'defend' ? (
                <div className="ev-say">{r.answer.defence || r.answer.change}</div>
              ) : (
                <div className="ev-diff">
                  <div className="ev-before">{r.answer.before || 'not stated'}</div>
                  <div className={`ev-after${r.ruling && !r.ruling.keep ? ' dropped' : ''}`}>{r.answer.after}</div>
                  {r.answer.change && <div className="ev-aside">{r.answer.change}</div>}
                </div>
              )}
            </div>
          )}

          {r.ruling && (
            <div className={`ev-step judge ${r.ruling.keep ? 'kept' : 'rejected'}`}>
              <span className="ev-who">⚖ Judge</span>
              <div>
                <div className="ev-say">{r.ruling.why}</div>
                {r.ruling.still_open && <div className="ev-aside"><b>still open</b> {r.ruling.still_open}</div>}
              </div>
            </div>
          )}
        </section>
      ))}

      {sound && <div className="ev-sound">⚖ The challenger found nothing weak enough to attack — every element holds.</div>}

      {done && (synthesis?.open_risks?.length ?? 0) > 0 && (
        <section className="ev-open">
          <div className="ev-kicker">Still open</div>
          {synthesis!.open_risks!.map((o, i) => (
            <div key={i} className="ev-open-row">
              <span className="ev-tag">{LABEL[o.axis] ?? o.axis}</span>
              <span>{o.still_open || o.objection}{o.test && <span className="faint"> — settles it: {o.test}</span>}</span>
            </div>
          ))}
        </section>
      )}
      {done && synthesis?.models && (
        <div className="ev-models">{Object.entries(synthesis.models).map(([k, v]) => `${k}: ${v}`).join(' · ')}</div>
      )}
      {running && !start && <div className="ev-aside">Reading the idea into its six elements…</div>}
    </div>
  )
}
