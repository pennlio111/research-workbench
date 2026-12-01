import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import IdeaInspector from '../IdeaInspector'
import RepoIdeas from '../RepoIdeas'
import { When } from '../time'
import { Spinner } from '../ui'
import { useDraft } from '../useDraft'
import { useDrillId } from '../../nav'
import { FrameBar, type Stage } from './Frame'
import { ReviewRoom } from './Review'
import { useStore, withToast } from '../../store'
import type { Idea, Trajectory } from '../../types'
import { GapReportModal, useGapReport } from './Gaps'
import {
  clip, describe, fieldsFor, Guide, ideaMaterial, LENSES, CardDrawer, Pot, Station, useKitchen, useMaterials,
  type Lens, type Material,
} from './Materials'

/**
 * The studio's board, laid out as a kitchen (see Materials for the parts):
 *
 *   pantry        on the left: raw materials
 *   counter       the prep station, where materials become cards you write on,
 *                 beside the stove: the pot, your take, how to cook it
 *   the pass      what came out: sparks and what is being explored, each with
 *                 what it was made from
 */

const LANES = [
  { status: 'seed', label: 'Served', hint: 'Open up: what came out of the pot. ✓ keep the few worth a closer look, ✕ set the rest aside' },
  { status: 'exploring', label: 'Shortlist', hint: 'Narrow down: ⚖ sharpen each against criticism, then ↗ commit the one you will do' },
] as const
type LaneStatus = Idea['status']

/** Served: what was cooked from the pot — by the model, or written at the pass
 *  from what was in it. A highlight from a paper is an ingredient (it sits in
 *  the pantry), not a dish. */
// Served: cooked by the model, or written at the pass. What a discussion
// produces is raw material and sits in the pantry instead.
const cooked = (i: Idea) => i.origin === 'llm' || (i.origin === 'manual' && /(^|\n)Made from:\n/.test(i.body))

/** Everything on a card you might remember a word of. */
const haystack = (i: Idea) =>
  [
    i.title, i.body, i.starts_from, i.hypothesis, i.method, i.expected_signal, i.rationale, i.risk,
    i.promoted_node, ...(i.tags ?? []), ...(i.notes ?? []).map((n) => n.text),
    ...(i.source_papers ?? []).map((p) => p.title),
  ].join('\n').toLowerCase()

/** One line: a summary's bullets read as a run of clauses, not a list. */
const flat = (s: string) =>
  s.replace(/\s*\n+\s*[-*•]?\s*/g, ' · ').replace(/\s+[-–—]\s+[-*•]\s+/g, ' — ').replace(/\s+/g, ' ').trim()


// ---------------------------------------------------------------------------

export default function Board({ projectId, paperIds }: { projectId: string; paperIds: string[] }) {
  const jobs = useStore((s) => s.jobs)
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  const [ideas, setIdeas] = useState<Idea[] | null>(null)
  const [sketch, setSketch] = useDraft(`jot.${projectId}`)
  const [lens, setLens] = useState<Lens>(LENSES[0])
  const [guide, setGuide] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [extra, setExtra] = useState<{ gaps: string[]; contradictions: string[] } | null>(null)
  const [open, setOpen] = useDrillId('idea')
  const [query, setQuery] = useState('')
  const [showDropped, setShowDropped] = useState(false)
  const [over, setOver] = useState<LaneStatus | null>(null)
  const [traj, setTraj] = useState<Trajectory | null | undefined>(undefined)
  const pad = useRef<HTMLTextAreaElement>(null)

  const gap = useGapReport(projectId, paperIds)
  const [gapOpen, setGapOpen] = useState(false)
  const [testing, setTesting] = useState<Idea | null>(null)
  const materials = useMaterials(projectId, traj, ideas, extra, gap.points, paperIds)
  const table = useKitchen(projectId)
  // Note cards prepped before notes had sections take them once the pantry
  // has the notes.
  useEffect(() => {
    table.adopt(materials.all)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [materials.all, table.cards === null])
  /** The card in your hands on the prep station. */
  const [focus, setFocusRaw] = useState<string | null>(null)
  /** The cards opened before this one, from inside a card: ← goes back. */
  const [trail, setTrail] = useState<string[]>([])
  /** Open a card fresh (from the station), or close: no way back needed. */
  const setFocus = useCallback((id: string | null) => {
    setTrail([])
    setFocusRaw(id)
  }, [])
  /** Open a card from inside another (a note under a paper, a pot item):
   *  the one you were on is kept, so you can go back to it. */
  const openFrom = useCallback((id: string) => {
    if (focus && focus !== id) setTrail((t) => [...t, focus])
    setFocusRaw(id)
  }, [focus])
  const back = useCallback(() => {
    setFocusRaw(trail.length ? trail[trail.length - 1] : null)
    setTrail(trail.slice(0, -1))
  }, [trail])
  useEffect(() => setFocus(null), [projectId, setFocus])

  const loadIdeas = useCallback(async () => {
    const r = await withToast(api.ideas(projectId))
    if (r) setIdeas(r)
  }, [projectId])
  const loadTraj = useCallback(async () => {
    setTraj(await api.trajectory(projectId).catch(() => null))
  }, [projectId])
  const load = useCallback(async () => {
    await Promise.all([loadIdeas(), loadTraj()])
  }, [loadIdeas, loadTraj])

  useEffect(() => {
    setIdeas(null)
    setTraj(undefined)
    void load()
  }, [load])


  /** The end of the Studio: an idea graduates to the Work board. */
  const graduate = async (ideaId: string) => {
    const r = await withToast(api.patchIdea(ideaId, { status: 'committed' }))
    if (r) {
      useStore.getState().toast('Committed — it is on the Work board, ready to hang on the trajectory', 'ok')
      await loadIdeas()
    }
  }

  const job = jobs.find((j) => j.id === jobId)
  useEffect(() => {
    if (job?.status === 'done') {
      setExtra({
        gaps: (job.result.gaps as string[]) ?? [],
        contradictions: (job.result.contradictions as string[]) ?? [],
      })
      setJobId(null)
      void load()
    } else if (job?.status === 'error') {
      setJobId(null)
    }
  }, [job?.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const pin = async (): Promise<Idea | null> => {
    const t = sketch.trim()
    if (!t || pinning) return null
    setPinning(true)
    const lines = t.split('\n')
    const head = lines.find((x) => x.trim()) ?? lines[0]
    const rest = lines.filter((x) => x !== head).join('\n').trim()
    // What was on the table goes with it: the idea keeps what it was made of.
    const made = table.items.map((m) => {
      const notes = fieldsFor(m.kind, m).map((f) => m.prep?.[f.key] ?? '').filter((v) => v.trim()).map((v) => `>   ${clip(v.replace(/\s+/g, ' '), 200)}`)
      return [`> ${m.text}${m.from ? ` — *${m.from}*` : ''}`, ...notes].join('\n')
    }).join('\n')
    const r = await withToast(
      api.createIdea({
        project_id: projectId,
        title: head.replace(/^[-*•>]\s*/, '').trim(),
        body: [rest, made && `Made from:\n${made}`].filter(Boolean).join('\n\n'),
        kind: 'spark',
        source_paper_ids: papersOf(table.items),
      }),
      'Served at the pass',
    )
    setPinning(false)
    if (!r) return null
    setSketch('')
    setQuery('')
    await load()
    return r
  }

  /** Put the sketch in front of the reviewers: pinned first, so the review
   *  has an idea to be filed with and its actions something to build on. */
  const stressTest = async () => {
    const idea = await pin()
    if (idea) {
      setFocus(null)
      setTesting(idea)
    }
  }

  /** The papers behind what is on the table, and the working set. */
  const papersOf = (items: Material[]) =>
    [...new Set([...paperIds, ...items.map((m) => m.paperId).filter((x): x is string => !!x)])]

  const brainstorm = async () => {
    const s = sketch.trim()
    const mats = table.items.map(describe)
    const noted = table.items.some((m) => m.prep?.mine?.trim())
    const parts = [
      mats.length > 0 && `Materials I prepared and put in the pot:\n${mats.join('\n')}`,
      noted && 'Where a material carries my comment, weigh it most: it is what I took from it. Its parts — motivation, hypothesis, problem formulation, method, results, limitations — are my reading of the paper; trust them over the abstract.',
      table.items.some((m) => m.part?.length) && 'Some materials are single parts of a paper — its motivation, hypothesis, problem formulation, method, results or limitations, or my reading of it — picked on purpose as parts to recombine: e.g. one paper\'s method under another\'s hypothesis, or one paper\'s method aimed at another\'s limitation. Build from those parts; do not fall back on the rest of the paper.',
      s && `My own take:\n${s}`,
      lens.ask && `How to think: ${lens.ask}`,
      mats.length > 1 && lens.key !== 'combine' && 'Ideas that use more than one of the materials are worth most.',
      s ? 'Build on my framing where it holds, and say plainly where it does not.'
        : mats.length ? 'What do these suggest trying next?' : 'What should I try next?',
    ].filter(Boolean)
    setBusy(true)
    const r = await withToast(api.generateIdeas({ project_id: projectId, paper_ids: papersOf(table.items), ask: parts.join('\n\n') }))
    setBusy(false)
    if (r?.job_id) {
      setJobId(r.job_id)
      // The pass is where they come out: put the open card down to show it.
      setFocus(null)
      useStore.getState().toast('Cooking — new ideas come out at the pass, in Served', 'ok')
    }
  }

  /** The example from the guide, on this project's own materials. */
  const example = () => {
    const all = materials.all ?? []
    // The richest of a kind: a highlight whose note says "todo" makes a poor example.
    const pickOne = (kinds: string[]) => all
      .filter((m) => kinds.includes(m.kind) && !table.has(m.id) && (m.text + (m.quote ?? '')).length > 40)
      .sort((a, b) => (b.text + (b.quote ?? '')).length - (a.text + (a.quote ?? '')).length)[0]
    const a = pickOne(['intuition']) ?? pickOne(['mark']) ?? pickOne(['edge', 'limit'])
    const b = pickOne(['learned', 'state'])
    const picked = [a, b].filter((x): x is Material => !!x)
    if (picked.length) table.putIn(picked)
    if (!sketch.trim()) setSketch('What if the first of these were the way to deal with the second?')
    setLens(LENSES.find((l) => l.key === 'combine') ?? LENSES[0])
    setGuide(false)
    useStore.getState().toast(
      picked.length ? 'Example set up: two materials in the pot, a question, A ∧ B. Press Cook.' :
        'Not enough materials yet to make an example from — read and mark a paper first.', 'ok')
  }

  /** Moving a loose card between lanes. Dropping a planned card back in a lane
   *  takes it off the plan. */
  /**
   * Sparks you have been shown. A spark is 'seen' once it has been on the
   * pass while you were here; new ones say so until your next visit. Seen
   * sparks can be cleared away together — set aside, not deleted: '… set
   * aside' brings them back.
   */
  const seenKey = `workbench.sparks.seen.${projectId}`
  const [seen, setSeen] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(seenKey) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  // What was new when you arrived stays marked new for this visit.
  const [freshNow] = useState(() => new Set<string>())
  useEffect(() => {
    if (!ideas) return
    const sparks = ideas.filter((i) => i.status === 'seed' && cooked(i)).map((i) => i.id)
    const unseen = sparks.filter((id) => !seen.has(id))
    if (!unseen.length) return
    // The very first time, what is already on the pass you have seen before.
    const first = localStorage.getItem(seenKey) === null
    if (!first) unseen.forEach((id) => freshNow.add(id))
    const next = new Set([...seen, ...unseen])
    try {
      localStorage.setItem(seenKey, JSON.stringify([...next].slice(-2000)))
    } catch {
      /* not kept */
    }
    // Recorded now, shown as seen from the next visit.
    setSeen(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ideas])
  const clearSeen = async (ids: string[]) => {
    if (!ids.length) return
    setIdeas((xs) => xs?.map((i) => (ids.includes(i.id) ? { ...i, status: 'dropped' } : i)) ?? xs)
    await Promise.all(ids.map((id) => api.patchIdea(id, { status: 'dropped' }).catch(() => null)))
    useStore.getState().toast(`${ids.length} tasted dish${ids.length > 1 ? 'es' : ''} set aside — '… set aside' brings them back`, 'ok')
    await loadIdeas()
  }

  const move = async (id: string, to: LaneStatus) => {
    const idea = ideas?.find((i) => i.id === id)
    if (!idea || (idea.status === to && !idea.after)) return
    // Shown moved at once; the server's answer replaces it.
    setIdeas((xs) => xs?.map((i) => (i.id === id ? { ...i, status: to, after: '' } : i)) ?? xs)
    await withToast(api.patchIdea(id, { status: to, after: '' }))
    await loadIdeas()
  }

  /** The loose ideas: not planned anywhere yet, and not already done. */
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return (ideas ?? [])
      .filter((i) => !i.after && !i.promoted_node)
      .filter((i) => words.length === 0 || words.every((w) => haystack(i).includes(w)))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }, [ideas, query])

  const thinking = busy || !!jobId
  const lanes = showDropped
    ? [...LANES, { status: 'dropped' as const, label: 'Set aside', hint: 'kept, not pursued' }]
    : LANES
  const dropped = shown.filter((i) => i.status === 'dropped').length
  const side = open ? 'idea' : null

  // Where the brainstorm stands, for the rail: what is in the pot, what was
  // served, what was kept, what was committed.
  // What is in the pot, as the pot shows it: a whole card, a part, a point.
  const inPot = (table.cards ?? []).reduce((n, c) => n + (c.inPot ? 1
    : (c.potSections?.length ?? 0) + (c.potBits ?? []).filter((b) => !c.potSections?.includes(b.key)).length), 0)
  const served = shown.filter((i) => i.status === 'seed' && cooked(i)).length
  const kept = shown.filter((i) => i.status === 'exploring').length
  const committed = (ideas ?? []).filter((i) => i.status === 'committed').length
  // The step to do next: kept ideas wait to be sharpened and committed;
  // served ones to be kept or set aside; a full pot to be cooked.
  const at: Stage = kept > 0 ? 'commit' : served > 0 ? 'test' : inPot > 0 ? 'ideate' : 'gather'
  const go = (st: Stage) => {
    const el = st === 'frame' ? document.querySelector<HTMLTextAreaElement>('.st-frame-input')
      : st === 'gather' ? document.querySelector<HTMLInputElement>('.kc-pantry input, .sb-pantry input')
        : document.getElementById(st === 'ideate' ? 'st-stove' : st === 'test' ? 'st-taste' : 'st-taste')
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.focus()
  }

  return (
    <div className={`split${side ? '' : ' no-inspector'}`}>
      <div className="sb sb-merged">

        <main className="sb-main">
          <FrameBar projectId={projectId} at={at} onGo={go}
            counts={{ frame: '', gather: `${inPot} in pot`, ideate: `${served} served`, test: `${kept} kept`, commit: `${committed} committed` }} />
          <div className={`st-flow${focus ? ' with-card' : ''}`}>
          <div className="kc-counter st-make">
            <Station all={materials.all} kitchen={table} focus={focus} setFocus={setFocus} onHelp={() => setGuide(true)}
              across={{ running: gap.running, has: !!gap.report?.content, run: () => void gap.run(), open: () => setGapOpen(true) }} />

            <section className="kc-station kc-stove" aria-label="The stove" id="st-stove">
              <div className="kc-station-head">
                <span className="kc-step" title="Step 3 · Ideate">3</span>
                <h2 className="kc-station-title">The stove <span className="kc-plain">make an idea from them</span></h2>
              </div>
              <Pot kitchen={table} onOpen={setFocus} />

              <textarea
                ref={pad}
                className="sb-pad kc-take"
                value={sketch}
                aria-label="Your take"
                spellCheck
                placeholder="Your take (optional) — a hunch, a question, half a sentence…"
                onChange={(e) => setSketch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void (e.shiftKey ? pin() : brainstorm())
                  }
                }}
              />

              <div className="sb-think">
                <span className="sb-think-label">Cook it as</span>
                <div className="sb-lenses kc-lenses" role="radiogroup" aria-label="How to cook it">
                  {LENSES.map((l) => (
                    <button key={l.key} role="radio" aria-checked={lens.key === l.key}
                      className={`sb-lens kc-lens${lens.key === l.key ? ' on' : ''}`} onClick={() => setLens(l)}
                      title={`${l.label} — ${l.hint}`}>
                      <span className="kc-sym">{l.sym}</span>
                      <span className="kc-sym-label">{l.label}</span>
                    </button>
                  ))}
                </div>
                <span className="sb-think-hint">{lens.hint}</span>
              </div>

              <div className="sb-board-foot">
                <div className="topbar-spacer" />
                {sketch && (
                  <button className="btn ghost tiny" onClick={() => setSketch('')} title="Wipe your take">wipe</button>
                )}
                <button className="btn" onClick={() => void pin()} disabled={!sketch.trim() || pinning}
                  title="Serve your take as it is: a spark, made from what is in the pot (⌘⇧↵)">
                  {pinning ? <Spinner /> : 'Save as idea'}
                </button>
                <button className="btn" onClick={stressTest} disabled={!sketch.trim() || pinning}
                  title="Agent discussion (beta): save it, then have a panel of critical reviewers attack it, one axis at a time">
                  Stress-test <span className="beta-tag">beta</span>
                </button>
                <button className="btn primary" onClick={brainstorm} disabled={thinking}
                  title="The model cooks ideas from every card in the pot, your notes on them, and your take (⌘↵)">
                  {thinking ? <Spinner label="cooking" /> : `Cook ${lens.sym}`}
                </button>
              </div>
            </section>
          </div>

          {focus && (
            <div className="st-taste st-card-col">
              <CardDrawer inline id={focus} all={materials.all} kitchen={table} onClose={() => setFocus(null)} onOpen={openFrom}
                backTo={trail.length ? materials.all?.find((x) => x.id === trail[trail.length - 1])?.text ?? table.card(trail[trail.length - 1])?.text ?? 'back' : undefined}
                onBack={back} />
            </div>
          )}
          <section className="sb-road st-taste" aria-label="Loose ideas" id="st-taste" hidden={!!focus}>
            <div className="sb-road-head">
              <span className="kc-step" title="Step 4 · Test">4</span>
              <h2 className="sb-road-title">The pass <span className="kc-plain">keep a few, sharpen them</span></h2>
              <div className="topbar-spacer" />
              <input
                className="input sb-find"
                type="search"
                value={query}
                aria-label="Find an idea"
                placeholder="Find…"
                onChange={(e) => setQuery(e.target.value)}
              />
              {dropped > 0 && (
                <button className="btn ghost tiny" onClick={() => setShowDropped((v) => !v)}>
                  {showDropped ? 'hide set aside' : `${dropped} set aside`}
                </button>
              )}
            </div>

            {ideas === null ? (
              <Spinner label="loading board" />
            ) : (
              <div className="sb-lanes st-lanes">
                {lanes.map((lane) => {
                  const cards = shown.filter((i) => i.status === lane.status && (lane.status !== 'seed' || cooked(i)))
                  return (
                    <div
                      key={lane.status}
                      className={`sb-lane ${lane.status}${over === lane.status ? ' over' : ''}`}
                      onDragOver={(e) => {
                        if (!e.dataTransfer.types.includes('text/x-idea')) return
                        e.preventDefault()
                        setOver(lane.status)
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null)
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        setOver(null)
                        const id = e.dataTransfer.getData('text/x-idea')
                        if (id) void move(id, lane.status)
                      }}
                    >
                      <div className="sb-lane-head" title={lane.hint}>
                        <span className="sb-lane-name">{lane.label}</span>
                        <span className="sb-lane-n">{cards.length}</span>
                        {lane.status === 'seed' && (() => {
                          // Tasted and not used: seen before, not back in the pot.
                          const old = cards.filter((i) => !freshNow.has(i.id) && !table.has(ideaMaterial(i).id)).map((i) => i.id)
                          return old.length > 0 && (
                            <button className="btn ghost tiny sb-clear-seen" onClick={() => void clearSeen(old)}
                              title="Set aside every dish you have already seen and not used — new ones and ones back in the pot stay. Nothing is deleted: '… set aside' brings them back.">
                              clear tasted ({old.length})
                            </button>
                          )
                        })()}
                      </div>
                      {cards.length === 0 && (
                        <div className="sb-lane-empty">
                          {lane.status === 'seed'
                            ? 'Nothing served yet — put cards in the pot and cook.'
                            : lane.status === 'exploring' ? 'Keep (✓) the served ideas worth a closer look — they gather here.'
                              : 'Nothing set aside.'}
                        </div>
                      )}
                      {cards.map((i) => (
                        <Sticky
                          key={i.id}
                          idea={i}
                          fresh={lane.status === 'seed' && freshNow.has(i.id)}
                          onTable={table.has(ideaMaterial(i).id)}
                          onToggleTable={() => table.toggle(ideaMaterial(i))}
                          open={open === i.id}
                          onOpen={() => {
                            setOpen(i.id)
                          }}
                          onKeep={lane.status === 'seed' ? () => void move(i.id, 'exploring') : undefined}
                          onDrop={lane.status !== 'dropped' ? () => void move(i.id, 'dropped') : undefined}
                          onRestore={lane.status === 'dropped' ? () => void move(i.id, 'seed') : undefined}
                          onTest={lane.status === 'exploring' ? () => { setFocus(null); setTesting(i) } : undefined}
                          onCommit={lane.status === 'exploring' ? () => void graduate(i.id) : undefined}
                        />
                      ))}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
          </div>

          {project?.repo_path && (
              <div className="sb-repo">
                <RepoIdeas
                  key={project.id}
                  project={project}
                  board={(ideas ?? []).map((i) => i.id)}
                  onCopied={load}
                  onOpen={(id) => setOpen(id)}
                />
              </div>
            )}
        </main>
      </div>

      {guide && <Guide onClose={() => setGuide(false)} onExample={example} />}
      {gapOpen && gap.report && (
        <GapReportModal report={gap.report} detail={gap.last?.detail} onClose={() => setGapOpen(false)} />
      )}
      {testing && (
        <aside className="st-drawer" aria-label={`Test · ${testing.title}`}>
          <header className="st-drawer-head">
            <span className="st-drawer-kicker">⚖ Test</span>
            <span className="st-drawer-title">{testing.title}</span>
            <button className="icon-btn" onClick={() => setTesting(null)} aria-label="Close">×</button>
          </header>
          <div className="st-drawer-body">
            <ReviewRoom projectId={projectId} paperIds={paperIds} idea={testing} onChanged={load} />
          </div>
        </aside>
      )}
      {side === 'idea' && open && (
        <IdeaInspector ideaId={open} onChanged={load} onOpen={setOpen} onClose={() => setOpen(null)} onBoard />
      )}
    </div>
  )
}

function Sticky({
  idea: i,
  fresh = false,
  open,
  onOpen,
  onTable,
  onToggleTable,
  onKeep,
  onDrop,
  onRestore,
  onTest,
  onCommit,
}: {
  idea: Idea
  /** Served since your last visit. */
  fresh?: boolean
  open: boolean
  onOpen: () => void
  onTable: boolean
  onToggleTable: () => void
  onKeep?: () => void
  onDrop?: () => void
  onRestore?: () => void
  onTest?: () => void
  onCommit?: () => void
}) {
  const papers = i.source_papers?.length ?? 0
  // A hunch a paper gave you is marked as one: orange, with where it came from.
  const reading = i.origin === 'reading'
  const sharpened = i.origin === 'discussion' && !!i.rationale?.startsWith('Sharpened')
  // Its journey so far: what it came from, how it was made, where it is.
  const trail = [
    reading ? `💡 ${clip(i.source_papers?.[0]?.title ?? 'a paper', 22)}` : papers ? `${papers} paper${papers === 1 ? '' : 's'}` : 'your words',
    i.origin === 'llm' ? 'cooked' : sharpened ? '⚖ sharpened' : i.origin === 'discussion' ? 'left open' : reading ? '' : 'written',
    (i.entries ?? 0) > 1 ? `${i.entries} edits` : '',
    i.status === 'exploring' ? 'shortlisted' : i.status === 'dropped' ? 'set aside' : '',
  ].filter(Boolean)
  const act = (f?: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation()
    f?.()
  }
  return (
    <article
      className={`sb-sticky ${i.status}${reading ? ' reading' : ''}${open ? ' open' : ''}${onTable ? ' tabled' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/x-idea', i.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onClick={(e) => {
        if (window.getSelection()?.toString()) return
        if ((e.target as HTMLElement).closest('.sb-advance, .sb-table-toggle, .st-act')) return
        onOpen()
      }}
    >
      {fresh && <span className="sb-fresh" title="New since your last visit">new</span>}
      <h3 className="sb-sticky-title">
        <button aria-expanded={open} onClick={(e) => { e.stopPropagation(); onOpen() }}>
          {(i.origin === 'llm' || i.origin === 'discussion') && <span className="kc-ai" title="Written by a model">AI</span>}
          {i.title}
        </button>
      </h3>
      {(i.hypothesis || i.body) && <p className="sb-sticky-body">{clip(flat((i.hypothesis || i.body).replace(/^\s*>\s?/gm, '')), 120)}</p>}
      <div className="st-trail" title={i.source_papers?.map((p) => p.title).join('\n') || undefined}>
        {trail.map((t, k) => <span key={k}>{k > 0 && <i>›</i>}{t}</span>)}
        {i.effort && <span className="st-trail-effort">{i.effort}</span>}
        {i.promoted_node && <span className="sb-tag node">{i.promoted_node}</span>}
        <span className="sb-when"><When at={i.updated_at} /></span>
      </div>
      <div className="st-acts">
        {onKeep && <button className="st-act keep" onClick={act(onKeep)} title="Keep: worth a closer look — onto the shortlist">✓ keep</button>}
        {onTest && <button className="st-act test" onClick={act(onTest)} title="Sharpen it against criticism: a challenger attacks its weakest part, a proposer fixes it, a judge keeps what is better">⚖ sharpen</button>}
        {onCommit && <button className="st-act commit" onClick={act(onCommit)} title="Commit: you will do this — onto the Work board, to hang on the trajectory">↗ commit</button>}
        {onRestore && <button className="st-act" onClick={act(onRestore)} title="Bring it back to Served">↺ restore</button>}
        <div className="topbar-spacer" />
        <button className={`st-act sb-table-toggle${onTable ? ' on' : ''}`} aria-pressed={onTable}
          title={onTable ? 'Take it out of the pot' : 'Back in the pot, to cook with again'} onClick={act(onToggleTable)}>
          {onTable ? '✓ in pot' : '⊕ pot'}
        </button>
        {onDrop && <button className="st-act drop" onClick={act(onDrop)} title="Set aside — kept, not pursued; '… set aside' brings it back">✕</button>}
      </div>
    </article>
  )
}
