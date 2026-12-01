import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../api'
import { useStore, withToast } from '../store'
import type { ConceptDebate, ConceptEntry } from '../types'
import { callName } from './papers/model'
import { Spinner } from './ui'

/** One step of the way through the concepts. */
export interface Stop {
  key: string
  id: number
  hue: string
  /** The region's own name, as the map writes it. */
  name: string
  /** What is understood here. */
  title: string
  /** Why it comes after the one before. */
  connects: string
  say: string
  use: string
  watch: string
  probe: string
  members: ConceptEntry[]
  first: string[]
}

/** Before the first stop; past the last is the end. */
export const OPENING = -1

/** The first of it, and the rest: long answers were written before short ones were asked for. */
function cut(text: string, most = 190): [string, string] {
  if (text.length <= most) return [text, '']
  const stop = text.slice(0, most).lastIndexOf('. ')
  const at = stop > 50 ? stop + 1 : text.indexOf('. ') > 0 ? text.indexOf('. ') + 1 : most
  return [text.slice(0, at).trim(), text.slice(at).trim()]
}

/** Where a concept can be read: its paper, at its page. */
export function Source({ c, onOpenPaper }: { c: ConceptEntry; onOpenPaper: (id: string, page: number) => void }) {
  const papers = [...new Map(c.papers.map((p) => [p.paper_id, p])).values()]
  return (
    <>
      {papers.map((p) => (
        <button key={p.paper_id} className="concept-src" title={`Read it in ${p.title}`} onClick={() => onOpenPaper(p.paper_id, p.page)}>
          {callName(p.title)}{p.year ? ` (${p.year})` : ''}, p. {p.page + 1}
        </button>
      ))}
    </>
  )
}

/**
 * The way through the map, one step at a time: what the step is, why it follows
 * the last, and the concepts in it, each with the paper it can be read in. Short
 * first; what is longer is a click further.
 */
export default function ConceptRail({
  stops, opening, closing, gaps, at, onStep, picked, onPick, onOpenPaper, head, foot, scopeKey, projectId,
}: {
  stops: Stop[]
  opening: string
  closing: string
  gaps: { gap: string; why: string }[]
  at: number
  onStep: (i: number) => void
  picked: string | null
  onPick: (key: string | null) => void
  onOpenPaper: (id: string, page: number) => void
  head?: ReactNode
  foot?: ReactNode
  scopeKey: string
  projectId: string
}) {
  const last = stops.length
  const cur = useRef<HTMLDivElement>(null)

  /* Written answers, kept per map and on this machine: a reader talking to
     themselves. What deserves to outlive that is kept as an idea. */
  const store = `workbench.tour.${scopeKey}`
  const [notes, setNotes] = useState<Record<string, string>>({})
  useEffect(() => {
    try {
      setNotes(JSON.parse(localStorage.getItem(store) || '{}'))
    } catch {
      setNotes({})
    }
  }, [store])
  const write = useCallback((key: string, text: string) => {
    setNotes((was) => {
      const next = { ...was, [key]: text }
      try {
        localStorage.setItem(store, JSON.stringify(next))
      } catch {
        /* nothing here is worth failing over */
      }
      return next
    })
  }, [store])

  const step = useCallback((by: number) => onStep(Math.max(OPENING, Math.min(last, at + by))), [at, last, onStep])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable)) return
      if (e.key === 'ArrowRight') { e.preventDefault(); step(1) }
      if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [step])
  useEffect(() => {
    cur.current?.scrollIntoView({ block: 'nearest' })
  }, [at])

  return (
    <div className="crail">
      {head}
      <div className="crail-stops">
        {opening && <p className="crail-opening">{cut(opening)[0]}</p>}
        {stops.map((s, i) => {
          const open = at === i
          const [say, more] = cut(s.say)
          const papers = new Set(s.members.flatMap((c) => c.papers.map((p) => p.paper_id))).size
          const members = [...s.members].sort((a, b) =>
            Number(s.first.includes(b.key)) - Number(s.first.includes(a.key)) || b.used_by.length - a.used_by.length)
          return (
            <div key={s.key} ref={open ? cur : undefined} className={`crail-stop${open ? ' open' : ''}`} style={{ ['--hue' as string]: s.hue }}>
              <button className="crail-head" aria-expanded={open} onClick={() => onStep(open ? OPENING : i)}>
                <span className="crail-n">{i + 1}</span>
                <span className="crail-title">
                  {s.title}
                  <em>
                    {s.members.length} concept{s.members.length === 1 ? '' : 's'}, {papers} paper{papers === 1 ? '' : 's'}
                    {s.name !== s.title && <> · {s.name}</>}
                  </em>
                </span>
              </button>
              {open && (
                <div className="crail-body">
                  {s.connects && i > 0 && <p className="crail-connects"><b>After {i}</b> {cut(s.connects, 150)[0]}</p>}
                  {say && <p className="crail-say">{say}</p>}
                  <ul className="crail-concepts">
                    {members.map((c) => (
                      <li key={c.key} className={picked === c.key ? 'on' : undefined}>
                        <button className="crail-concept" onClick={() => onPick(picked === c.key ? null : c.key)}>
                          {c.name}{s.first.includes(c.key) && <span className="crail-first">start here</span>}
                        </button>
                        <span className="crail-is">{c.papers[0]?.is}</span>
                        <Source c={c} onOpenPaper={onOpenPaper} />
                      </li>
                    ))}
                  </ul>
                  {(more || s.use || s.watch) && (
                    <details className="crail-more">
                      <summary>More on this step</summary>
                      {more && <p>{more}</p>}
                      {s.use && <p><b>Use it when</b> {s.use}</p>}
                      {s.watch && <p><b>Where it breaks</b> {s.watch}</p>}
                    </details>
                  )}
                  {s.probe && (
                    <details className="crail-more" open={!!notes[s.key]}>
                      <summary>Try a question</summary>
                      <p>{s.probe}</p>
                      <textarea className="input" rows={2} placeholder="one sentence, in your own words" aria-label="Your answer"
                        value={notes[s.key] ?? ''} onChange={(e) => write(s.key, e.target.value)} />
                      {projectId && (notes[s.key] ?? '').trim().length > 3 && (
                        <KeepAsIdea projectId={projectId} probe={s.probe} answer={notes[s.key]} move={s.name} />
                      )}
                    </details>
                  )}
                </div>
              )}
            </div>
          )
        })}
        {(closing || gaps.length > 0) && (
          <div ref={at >= last ? cur : undefined} className={`crail-stop${at >= last ? ' open' : ''}`}>
            <button className="crail-head" aria-expanded={at >= last} onClick={() => onStep(at >= last ? OPENING : last)}>
              <span className="crail-n">◇</span>
              <span className="crail-title">Where it runs out</span>
            </button>
            {at >= last && (
              <div className="crail-body">
                {closing && <p className="crail-say">{cut(closing)[0]}</p>}
                <ul className="crail-concepts">
                  {gaps.map((g) => <li key={g.gap}><b>{g.gap}</b><span className="crail-is">{g.why}</span></li>)}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="crail-foot">
        <button className="btn tiny" onClick={() => step(-1)} disabled={at <= OPENING} aria-label="Previous step">←</button>
        <span className="crail-pos">{at === OPENING ? 'the whole map' : at >= last ? 'the end' : `${at + 1} of ${last}`}</span>
        <button className="btn tiny" onClick={() => step(1)} disabled={at >= last} aria-label="Next step">→</button>
        <div className="topbar-spacer" />
        {foot}
      </div>
    </div>
  )
}

/**
 * Where the papers part company, one question at a time: what the sides share,
 * what each bets, what it buys and how, the concepts it stands on, and what
 * would settle it.
 */
export function DebateRail({ debates, at, onStep, hues, byKey, picked, onPick, onOpenPaper, head }: {
  debates: ConceptDebate[]
  at: number
  onStep: (i: number) => void
  hues: string[]
  byKey: Map<string, ConceptEntry>
  picked: string | null
  onPick: (key: string | null) => void
  onOpenPaper: (id: string, page: number) => void
  head?: ReactNode
}) {
  const last = debates.length
  return (
    <div className="crail">
      {head}
      <div className="crail-stops">
        {debates.map((d, i) => {
          const open = at === i
          return (
            <div key={d.key} className={`crail-stop${open ? ' open' : ''}`} style={{ ['--hue' as string]: 'var(--paper-dim)' }}>
              <button className="crail-head" aria-expanded={open} onClick={() => onStep(open ? OPENING : i)}>
                <span className="crail-n">{i + 1}</span>
                <span className="crail-title">
                  {d.question}
                  <em className="crail-sides">
                    {d.sides.map((s, j) => <span key={s.name}><i style={{ background: hues[j % hues.length] }} aria-hidden />{s.name}</span>)}
                  </em>
                </span>
              </button>
              {open && (
                <div className="crail-body">
                  {d.shared && <p className="crail-connects"><b>All agree</b> {d.shared}</p>}
                  {d.sides.map((s, j) => (
                    <section key={s.name} className="crail-side" style={{ ['--hue' as string]: hues[j % hues.length] }}>
                      <h3>{s.name}</h3>
                      <dl>
                        <dt>Bets</dt><dd>{s.bet}</dd>
                        {s.value && <><dt>Buys</dt><dd>{s.value}</dd></>}
                        {s.how && <><dt>How</dt><dd>{s.how}</dd></>}
                      </dl>
                      <ul className="crail-concepts">
                        {s.members.map((k) => byKey.get(k)).filter((c): c is ConceptEntry => !!c).map((c) => (
                          <li key={c.key} className={picked === c.key ? 'on' : undefined}>
                            <button className="crail-concept" onClick={() => onPick(picked === c.key ? null : c.key)}>{c.name}</button>
                            <Source c={c} onOpenPaper={onOpenPaper} />
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                  {d.crux && <p className="crail-connects"><b>What would settle it</b> {d.crux}</p>}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="crail-foot">
        <button className="btn tiny" onClick={() => onStep(Math.max(OPENING, at - 1))} disabled={at <= OPENING} aria-label="Previous question">←</button>
        <span className="crail-pos">{at === OPENING ? 'the whole map' : `${at + 1} of ${last}`}</span>
        <button className="btn tiny" onClick={() => onStep(Math.min(last - 1, at + 1))} disabled={at >= last - 1} aria-label="Next question">→</button>
      </div>
    </div>
  )
}

/** A question answered well is often the most useful thing an hour produces. */
function KeepAsIdea({ projectId, probe, answer, move }: { projectId: string; probe: string; answer: string; move: string }) {
  const [kept, setKept] = useState(false)
  const [saving, setSaving] = useState(false)
  const toast = useStore((s) => s.toast)
  const keep = async () => {
    setSaving(true)
    const r = await withToast(api.createIdea({
      project_id: projectId,
      title: probe.replace(/\s+/g, ' ').slice(0, 110),
      kind: 'spark',
      hypothesis: answer.trim(),
      body: `From the route through the concept map, at **${move}**.\n\n> ${probe}`,
      tags: ['from-route'],
    }))
    setSaving(false)
    if (r) {
      setKept(true)
      toast('Kept on the idea board', 'ok')
    }
  }
  return (
    <button className={`btn ghost tiny${kept ? ' ok' : ''}`} onClick={keep} disabled={saving || kept}>
      {saving ? <Spinner /> : kept ? 'Kept' : 'Keep as an idea'}
    </button>
  )
}
