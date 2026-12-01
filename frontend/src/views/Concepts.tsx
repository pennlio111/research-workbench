import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import ConceptRail, { DebateRail, OPENING, Source, type Stop } from '../components/ConceptRail'
import { FilterChip, Segmented } from '../components/controls'
import BubbleMap, { type MapGroup, type MapHandle, type MapLine, type MapNode } from '../components/map/BubbleMap'
import { arrange, arrangeForks } from '../components/map/layout'
import ModelPicker, { useModelChoice } from '../components/ModelPicker'
import { callName, twoLines } from '../components/papers/model'
import { clusterHue, Empty, Spinner, useEscape } from '../components/ui'
import { useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import type { ConceptContrast, ConceptEntry, ConceptPattern, ConceptTour as Tour, CoreEntry, CoreMap, CoreTakes, RecallItem } from '../types'

type Mode = 'map' | 'recall'
type Way = 'core' | 'idea' | 'contrast' | 'paper'

/** The sides of a question, told apart the same way in all of them. */
const SIDES = ['var(--hl-cyan)', 'var(--hl-orange)', 'var(--hl-violet)', 'var(--hl-green)']

/**
 * The project's concepts, rather than its papers.
 *
 * They are called concepts everywhere the reader can see, and never ideas: the
 * Studio board next door is where *your* ideas live.
 *
 * A library organised by paper answers "what have I read". It cannot answer
 * "what do I now know", because an idea does not live in one paper. Here each
 * concept is a mark with the paper it can be read in under its name, gathered
 * into the moves the papers keep making, and the moves are numbered in the order
 * they build on one another: the map is read along a line, not stared at.
 *
 * What is alike is half of it. By contrast, the same concepts are laid out by
 * where the papers part: a question, the sides that answer it, what each bets,
 * buys and does, and what would settle it.
 *
 * Gathering is free. The grouping, the words on the steps and the contrasts are
 * the app's own model's, read together as one job and kept; until then, or
 * whenever it is wanted, the concepts are gathered by paper, oldest first.
 */
export default function Concepts() {
  const navigate = useNavigate()
  const { projectId, projects, jobs, refreshJobs } = useStore()
  const [mode, setMode] = useUrlState<Mode>('view', 'map')
  const [way, setWay] = useUrlState<Way>('by', 'core')
  const [chunks, setConcepts] = useState<ConceptEntry[] | null>(null)
  const [core, setCore] = useState<CoreMap | null>(null)
  const [patterns, setPatterns] = useState<ConceptPattern[]>([])
  const [order, setOrder] = useState<string[]>([])
  const [newer, setNewer] = useState(0)
  const [same, setSame] = useState(false)
  const [contrast, setContrast] = useState<ConceptContrast | null>(null)
  const [showContrasts, setShowContrasts] = useState(true)
  const [scope, setScope] = useState<'project' | 'all'>('project')
  const [tour, setTour] = useState<Tour | null>(null)
  const [jobId, setJobId] = useState('')
  const [at, setAt] = useState(OPENING)
  const [picked, setPicked] = useState<string | null>(null)
  const [face, setFace] = useState<'route' | 'index'>('route')
  const [filter, setFilter] = useState('')
  const [showRoute, setShowRoute] = useState(true)
  const graph = useRef<MapHandle>(null)

  // Which model writes the route is a standing preference, and a different one
  // from which model reads a paper for you — so it gets its own slot.
  const { choice, setChoice, provider, model } = useModelChoice('concepts')

  const project = projects.find((p) => p.id === projectId)
  const scopeId = scope === 'project' ? projectId : ''
  const current = useRef(scopeId)
  current.current = scopeId

  const load = useCallback(async (fresh = true) => {
    if (fresh) {
      setConcepts(null)
      setCore(null)
      setPicked(null)
      setAt(OPENING)
    }
    const [r, c] = await Promise.all([withToast(api.concepts(scopeId)), api.coreConcepts(scopeId).catch(() => null)])
    setCore(c)
    /* A route that has never been laid is the normal case, not an error. */
    const t = await api.conceptTour(scopeId).catch(() => null)
    if (current.current !== scopeId) return
    setTour(t && t.stops?.length ? t : null)
    if (r) {
      setConcepts(r.concepts)
      setPatterns(r.patterns)
      setOrder(r.order)
      setNewer(r.fresh)
      setSame(false)
      setContrast(r.contrast)
    }
  }, [scopeId])

  useEffect(() => {
    void load()
  }, [load])

  // ---- core concepts: the shared vocabulary ---------------------------------
  // By core concept (the default once papers have been read for them), each
  // node is one idea in the library's shared vocabulary, and the regions are
  // the threads: concepts papers keep resting on together.
  // Only once papers have been read for them: your ◆ concepts alone are not a map.
  const coreOn = way === 'core' && !!core?.read && !!core?.concepts.length
  const coreById = useMemo(() => new Map((core?.concepts ?? []).map((c) => [c.id, c])), [core])
  const coreEntries = useMemo<ConceptEntry[]>(() => (core?.concepts ?? []).map((c) => ({
    key: c.id, name: c.name, count: c.count, links: [], used_by: [], mine: c.mine,
    papers: c.papers.map((p) => ({ paper_id: p.paper_id, title: p.title, year: p.year, name: c.name, is: p.here || c.gist,
      page: Math.max(0, p.page - 1), mine: p.role === 'mine', mark_id: p.mark_id })),
  })), [core])
  const concepts = coreOn ? coreEntries : chunks

  // ?c=<id>: arrived from a cited concept — open on it. Not in this project's
  // map: look across the whole library; on no map at all (cited only in
  // notes so far), say so.
  const [askedConcept, setAskedConcept] = useUrlState<string>('c', '')
  useEffect(() => {
    if (!askedConcept || !core) return
    if (way !== 'core') {
      setWay('core')
      return
    }
    if (coreById.has(askedConcept)) {
      setPicked(askedConcept)
      setAskedConcept('')
    } else if (scope === 'project') {
      setScope('all')
    } else {
      useStore.getState().toast('That concept is not on the map yet — cite it in a comment on a paper and it joins', 'ok')
      setAskedConcept('')
    }
  }, [askedConcept, core, coreById, way, scope]) // eslint-disable-line react-hooks/exhaustive-deps
  const coreJob = jobs.find((j) => j.kind === 'core_concepts' && (j.status === 'running' || j.status === 'queued'))
  const coreBusy = !!coreJob || core?.job?.status === 'running' || core?.job?.status === 'queued'
  const coreWas = useRef(false)
  useEffect(() => {
    if (coreWas.current && !coreBusy) void load(false)
    coreWas.current = coreBusy
  }, [coreBusy, load])
  const findCore = async (again = false) => {
    const r = await withToast(api.runCoreConcepts({ project: scopeId, again, provider, model }))
    if (r) await refreshJobs()
  }

  // ---- the reading: the app's model, as a job ------------------------------

  const job = jobs.find((j) => (jobId ? j.id === jobId : j.kind === 'concept_reading' && j.project_id === scopeId
    && (j.status === 'running' || (j.status === 'queued' && !j.run_after))))
  const reading = job?.status === 'running' || job?.status === 'queued'
  const was = useRef(false)
  useEffect(() => {
    if (was.current && !reading) void load(false)
    was.current = reading
  }, [reading, load])
  // Asked of the same model with nothing changed, it is not asked at all.
  useEffect(() => setSame(false), [provider, model, scopeId])
  const read = async (again: boolean) => {
    const r = await withToast(api.readConcepts({ project: scopeId, provider, model, again }))
    if (!r) return
    setSame(!!r.unchanged)
    if (r.unchanged) return
    setJobId(r.job_id)
    await refreshJobs()
  }

  // ---- the regions, in order ------------------------------------------------

  const byKey = useMemo(() => new Map((concepts ?? []).map((c) => [c.key, c])), [concepts])
  const debates = useMemo(() => contrast?.debates ?? [], [contrast])
  const versus = !coreOn && way === 'contrast' && debates.length > 0
  const ideas = !versus && !coreOn && way !== 'paper' && patterns.length > 0

  const stops = useMemo<Stop[]>(() => {
    const list = concepts ?? []
    if (coreOn && core) {
      const byId = new Map(list.map((c) => [c.key, c]))
      return core.threads.map((t, i) => ({
        key: `t${t.id}`, id: t.id, hue: clusterHue(i), name: t.name, title: t.name,
        connects: '', say: `${t.members.length} concept${t.members.length === 1 ? '' : 's'} · ${t.papers} paper${t.papers === 1 ? '' : 's'}`,
        use: '', watch: '', probe: '', first: [],
        members: t.members.map((k) => byId.get(k)).filter((c): c is ConceptEntry => !!c),
      }))
    }
    if (!ideas) {
      const papers = new Map<string, { title: string; year: number | null; members: ConceptEntry[] }>()
      for (const c of list) {
        const p = c.papers[0]
        if (!p) continue
        if (!papers.has(p.paper_id)) papers.set(p.paper_id, { title: p.title, year: p.year, members: [] })
        papers.get(p.paper_id)!.members.push(c)
      }
      return [...papers.entries()]
        .sort(([, a], [, b]) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title))
        .map(([key, p], i) => ({
          key, id: i, hue: clusterHue(i), name: `${callName(p.title)}${p.year ? ` (${p.year})` : ''}`,
          title: p.title, connects: '', say: '', use: '', watch: '', probe: '', members: p.members, first: [],
        }))
    }
    const toured = new Map((tour?.stops ?? []).map((s, i) => [s.pattern, { s, i }]))
    const rank = (k: string) => (k === 'unsorted' ? 1e6 : toured.get(k)?.i ?? 1e3 + order.indexOf(k))
    const grouped = [...patterns].sort((a, b) => rank(a.key) - rank(b.key)).map((p, i) => {
      const s = toured.get(p.key)?.s
      return {
        key: p.key, id: i, hue: clusterHue(i), name: p.name, title: s?.title || p.name,
        connects: s?.connects ?? '', say: s?.say || p.is, use: s?.use ?? '', watch: s?.watch_out || p.tension,
        probe: s?.probe ?? '', first: s?.look_at.map((l) => l.key) ?? [],
        members: p.members.map((k) => byKey.get(k)).filter((c): c is ConceptEntry => !!c),
      }
    })
    // Concepts you made since the ideas were last grouped have no group yet;
    // they get one of their own rather than vanishing until the next reading.
    const placed = new Set(grouped.flatMap((g) => g.members.map((c) => c.key)))
    const yours = list.filter((c) => c.mine && !placed.has(c.key))
    if (yours.length) {
      const i = grouped.length
      grouped.push({
        key: 'mine', id: i, hue: 'var(--hl-violet)', name: '◆ Your concepts', title: 'Your concepts',
        connects: '', say: 'Concepts you marked while reading, not yet grouped with the rest.', use: '', watch: '',
        probe: '', first: [], members: yours,
      })
    }
    return grouped
  }, [concepts, patterns, order, tour, byKey, ideas, coreOn, core])

  /* By contrast, a concept can argue in more than one question, so a mark there
     is the concept on one side of one of them. */
  const sides = useMemo(() => debates.flatMap((d, i) => d.sides.map((s, j) => ({
    id: i * 10 + j, debate: i, hue: SIDES[j % SIDES.length], s,
    members: s.members.filter((k) => byKey.has(k)).map((k) => `${i * 10 + j}|${k}`),
  }))), [debates, byKey])
  const bare = (id: string) => (versus ? id.slice(id.indexOf('|') + 1) : id)

  const regions = useMemo<MapGroup[]>(() => (versus
    ? sides.map((x) => ({ id: x.id, members: x.members, name: x.s.name, sub: x.s.bet, hue: x.hue }))
    : stops.map((s, i) => ({
      id: s.id, members: s.members.map((c) => c.key), name: s.name,
      sub: `${s.members.length} concept${s.members.length === 1 ? '' : 's'}`, hue: s.hue, step: i + 1,
    }))), [stops, versus, sides])
  const ties = useMemo(() => (coreOn
    ? (core?.ties ?? []).filter((t) => byKey.has(t.a) && byKey.has(t.b)).map((t) => ({ from: t.a, to: t.b, w: t.w }))
    : (concepts ?? []).flatMap((c) => c.links.filter((k) => byKey.has(k)).map((k) => ({ from: k, to: c.key, w: 0.3 })))), [concepts, byKey, coreOn, core])
  const forked = useMemo(() => (versus ? arrangeForks(debates.map((d, i) => ({
    key: d.key, sides: sides.filter((x) => x.debate === i).map((x) => ({ id: x.id, members: x.members })),
  }))) : null), [versus, debates, sides])
  const layout = useMemo(
    () => forked ?? (regions.length ? arrange(regions, ties.map((t) => ({ a: t.from, b: t.to, score: Math.min(1, t.w) })), !coreOn) : null),
    [forked, regions, ties, coreOn])
  const hueOf = useMemo(() => new Map(stops.flatMap((s) => s.members.map((c) => [c.key, s.hue] as [string, string]))), [stops])
  const regionOf = useMemo(() => new Map(stops.flatMap((s) => s.members.map((c) => [c.key, s.id] as [string, number]))), [stops])

  const nodes = useMemo<MapNode[]>(() => {
    const mark = (c: ConceptEntry, id: string, hue: string): MapNode => {
      const p = c.papers[0]
      const from = (ideas || versus) && p ? [`${callName(p.title)}${p.year ? `, ${p.year}` : ''}`] : []
      return {
        id, title: `${c.mine ? '◆ ' : ''}${c.name}${p ? `, from ${p.title}` : ''}`,
        text: [[...twoLines(`${c.mine ? '◆ ' : ''}${c.name}`, 24), ...from], twoLines(`${c.mine ? '◆ ' : ''}${c.name}`, 24), [callName(c.name)]], quiet: ideas || versus,
        r: 5.5 + Math.min(6, c.used_by.length * 1.2 + (c.count - 1) * 1.5), hue, fill: c.used_by.length ? 0.9 : 0.35,
        weight: c.used_by.length * 4 + c.count * 2,
      }
    }
    if (coreOn) {
      // Sized by how many papers rest on it; solid where a paper here invented it.
      return (concepts ?? []).filter((c) => hueOf.has(c.key)).map((c): MapNode => {
        const e = coreById.get(c.key)
        const invented = e?.papers.some((p) => p.role === 'invented')
        const label = `${c.mine ? '◆ ' : ''}${c.name}`
        return {
          id: c.key, title: `${label} — ${c.count} paper${c.count === 1 ? '' : 's'}`,
          text: [[...twoLines(label, 24), `${c.count} paper${c.count === 1 ? '' : 's'}`], twoLines(label, 24), [callName(c.name)]], quiet: true,
          r: 5 + Math.min(9, (c.count - 1) * 2.2), hue: hueOf.get(c.key)!, fill: invented ? 0.9 : c.count > 1 ? 0.55 : 0.25,
          weight: c.count * 4,
        }
      })
    }
    if (versus) return sides.flatMap((x) => x.members.map((id) => mark(byKey.get(bare(id))!, id, x.hue)))
    return (concepts ?? []).filter((c) => hueOf.has(c.key)).map((c) => mark(c, c.key, hueOf.get(c.key)!))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [concepts, hueOf, ideas, versus, sides, byKey, coreOn, coreById])
  const lines = useMemo<MapLine[]>(() => {
    const against = showContrasts ? (contrast?.contrasts ?? []).filter((c) => byKey.has(c.a) && byKey.has(c.b)) : []
    if (versus) {
      // Within one question, between its sides: across questions it says nothing.
      return against.flatMap((c) => {
        const as = sides.filter((x) => x.s.members.includes(c.a))
        const bs = sides.filter((x) => x.s.members.includes(c.b))
        return as.flatMap((x) => bs.filter((y) => y.debate === x.debate && y.id !== x.id).map((y): MapLine => ({
          id: `${x.id}|${c.a}!${y.id}|${c.b}`, from: `${x.id}|${c.a}`, to: `${y.id}|${c.b}`, look: 'dashes', hue: 'var(--hl-red)',
          label: c.about, weight: 0.4,
        })))
      })
    }
    if (coreOn) {
      // Only the ties more than one paper makes: one paper's concepts are
      // already together in their thread.
      return ties.filter((t) => t.w >= 0.45).map((t): MapLine => ({
        id: `${t.from}~${t.to}`, from: t.from, to: t.to, look: 'dots',
        hue: regionOf.get(t.from) !== regionOf.get(t.to) ? 'var(--accent)' : 'var(--paper-faint)', label: '', weight: Math.min(0.6, t.w / 3),
      }))
    }
    return [
      ...ties.map((t): MapLine => {
        const across = regionOf.get(t.from) !== regionOf.get(t.to)
        return { id: `${t.from}>${t.to}`, ...t, look: 'arrow', hue: across ? 'var(--accent)' : 'var(--paper-faint)', label: '', weight: across ? 0.25 : 0.05 }
      }),
      ...against.map((c): MapLine => ({
        id: `${c.a}!${c.b}`, from: c.a, to: c.b, look: 'dashes', hue: 'var(--hl-red)', label: c.about, weight: 0.3,
      })),
    ]
  }, [ties, regionOf, contrast, showContrasts, versus, sides, byKey, coreOn])

  const here = !versus && at >= 0 && at < stops.length ? stops[at] : null
  const spot = useMemo(() => new Set(here?.first ?? []), [here])
  const says = useMemo(() => {
    const of = new Map((tour?.stops ?? []).map((s) => [s.pattern, s.link ?? '']))
    return stops.map((s) => of.get(s.key) ?? '')
  }, [stops, tour])

  /* Going there is the information: seeing the camera travel from one step to
     the next is how the order is remembered. */
  const goTo = (i: number) => {
    setAt(i)
    setPicked(null)
    if (versus) {
      const f = forked?.forks[i]
      if (f) graph.current?.goToBox(f.cell)
      else graph.current?.fit()
      return
    }
    const s = stops[i]
    if (s) graph.current?.goToGroup(s.id)
    else graph.current?.fit()
  }
  /** The mark a concept has here: in the question being read, if it is in it. */
  const markOf = (key: string | null) => {
    if (!key || !versus) return key
    const on = sides.filter((x) => x.s.members.includes(key))
    const x = on.find((y) => y.debate === at) ?? on[0]
    return x ? `${x.id}|${key}` : null
  }
  const pick = (key: string | null) => {
    setPicked(key)
    const id = markOf(key)
    if (id) graph.current?.goTo(id)
  }
  const openPaper = (id: string, page: number) => navigate(`/paper/${id}?page=${page}`)

  const chosen = picked ? byKey.get(picked) : undefined
  // Spotlight: every word typed must appear in the concept's name, what it
  // is, or a paper it is read in; narrowed to yours or the AI read's.
  const hit = filter.trim().toLowerCase()
  const [who, setWho] = useUrlState<'all' | 'mine' | 'ai'>('who', 'all')
  const matches = useMemo(() => {
    if (!hit && who === 'all') return null
    const words = hit.split(/\s+/).filter(Boolean)
    return new Set((concepts ?? []).filter((c) => {
      if (who === 'mine' && !c.mine) return false
      if (who === 'ai' && c.mine) return false
      const text = `${c.name} ${c.papers.map((p) => `${p.name} ${p.is} ${p.title}`).join(' ')}`.toLowerCase()
      return words.every((w) => text.includes(w))
    }).map((c) => c.key))
  }, [hit, who, concepts])
  const mineCount = useMemo(() => (concepts ?? []).filter((c) => c.mine).length, [concepts])

  const switcher = (
    <div className="crail-top">
      <Segmented label="List" value={face} onChange={setFace}
        options={[{ key: 'route', label: coreOn ? 'Threads' : 'Step by step', title: coreOn ? 'The concepts as threads of ideas that run through several papers' : 'The concepts in the order to learn them' }, { key: 'index', label: 'All', count: concepts?.length, title: 'Every concept, A to Z' }]} />
      <div className="topbar-spacer" />
      {tour?.model && <span className="tiny faint" title={`Read by ${tour.model}, ${tour.at.slice(0, 10)}`}>{tour.model}</span>}
    </div>
  )

  return (
    <div className="view">
      <div className="toolbar">
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            { key: 'project', label: project?.name ?? 'project', title: project?.name, disabled: !projectId },
            { key: 'all', label: 'everything' },
          ]} />
        <Segmented label="View" value={mode} onChange={setMode}
          options={[
            { key: 'map', label: 'Concept map', count: concepts?.length, title: 'The ideas these papers share, as a map' },
            { key: 'recall', label: 'Recall', title: 'Test yourself: what each concept is, from memory, before you look' },
          ]} />
        {mode === 'map' && !!concepts?.length && (
          <>
            <Segmented label="Group by" value={coreOn || way === 'core' ? 'core' : versus ? 'contrast' : ideas ? 'idea' : 'paper'}
              onChange={(w) => {
                setAt(OPENING)
                setPicked(null)
                setWay(w)
              }}
              options={[
                { key: 'core', label: 'by core concept', count: core?.shared || undefined,
                  title: core?.concepts.length ? `The library's shared concepts: ${core.shared} rest under more than one paper here` : 'Find the papers’ core concepts first' },
                { key: 'idea', label: 'by idea', disabled: patterns.length === 0,
                  title: patterns.length ? 'What the papers have in common, in the order it builds up' : 'Read the concepts first' },
                { key: 'contrast', label: 'by contrast', disabled: debates.length === 0, count: debates.length,
                  title: debates.length ? 'Where the papers part: hypothesis, value and method of each side' : 'Read the concepts first' },
                { key: 'paper', label: 'by paper', title: 'Each paper’s own concepts, oldest paper first' },
              ]} />
            <input className="input cmap-find" type="search" placeholder="Spotlight concepts…" aria-label="Spotlight concepts"
              title="Lights up the concepts whose name, meaning or paper has every word you type"
              value={filter} onChange={(e) => setFilter(e.target.value)} />
            <Segmented label="Whose" value={who} onChange={setWho}
              options={[
                { key: 'all', label: 'all' },
                { key: 'mine', label: '◆ mine', count: mineCount, disabled: mineCount === 0, title: 'Concepts you marked yourself' },
                { key: 'ai', label: 'AI read', title: 'Concepts the AI read of each paper named' },
              ]} />
            {matches && <span className="tiny faint" role="status">{matches.size} of {concepts.length}</span>}
            {!versus && !coreOn && <FilterChip on={showRoute} onClick={() => setShowRoute(!showRoute)} title="The numbered way through">route</FilterChip>}
            {!coreOn && !!contrast?.contrasts.length && (
              <FilterChip on={showContrasts} dot="var(--hl-red)" count={contrast.contrasts.length} onClick={() => setShowContrasts(!showContrasts)}
                title="Concepts of different papers that pull in opposite directions">
                contrasts
              </FilterChip>
            )}
          </>
        )}
        <div className="topbar-spacer" />
        {mode === 'map' && way === 'core' && (
          <>
            {core && core.read > 0 && (
              <span className="tiny faint" title="Papers read for their core concepts, of those in view">
                {core.read} of {core.papers} papers read
              </span>
            )}
            <ModelPicker value={choice} onChange={setChoice} className="tiny model-pick" />
            {coreBusy ? (
              <Spinner label={coreJob?.detail || core?.job?.detail || 'finding core concepts'} />
            ) : (
              <button className={`btn${!core || core.read < core.papers ? ' primary' : ' ghost tiny'}`}
                onClick={() => void findCore(!!core && core.read >= core.papers)}
                title="The app’s model names the 3–5 core concepts each paper rests on, reusing the library’s shared names, then merges names that turn out to be one idea">
                {!core || core.read === 0 ? 'Find core concepts' : core.read < core.papers ? `Find for ${core.papers - core.read} more` : 'Read again'}
              </button>
            )}
          </>
        )}
        {mode === 'map' && way !== 'core' && !!concepts?.length && (
          <>
            {newer > 0 && patterns.length > 0 && !reading && (
              <span className="tiny faint" title="Named by papers read since. Until they are read in, each sits with its paper’s other concepts">
                {newer} new since
              </span>
            )}
            <ModelPicker value={choice} onChange={setChoice} className="tiny model-pick" />
            {same && !reading && <span className="tiny faint" role="status">Nothing has changed since it was read</span>}
            {reading ? <Spinner label="reading the concepts" /> : (
              <button className={`btn${patterns.length === 0 || (debates.length === 0 && concepts.length >= 4) ? ' primary' : newer > 0 ? '' : ' ghost tiny'}`}
                onClick={() => read(same)} disabled={concepts.length < 4}
                title="The app’s model groups the concepts, orders them, and finds where the papers differ. Kept afterwards">
                {same ? 'Ask anyway' : patterns.length === 0 || debates.length === 0 ? 'Read the concepts' : newer > 0 ? 'Read what’s new' : 'Read again'}
              </button>
            )}
          </>
        )}
      </div>

      {mode === 'recall' ? (
        <div className="view-body pad"><RecallDrill projectId={scopeId} onGo={(pid) => navigate(`/paper/${pid}`)} /></div>
      ) : concepts === null ? (
        <div className="view-body pad"><Spinner label="gathering" /></div>
      ) : !layout ? (
        <div className="view-body pad">
          <Empty glyph="◈" title="No concepts yet">
            Concepts come from guided reads. Open a paper and run <b>Read it for me</b>; what it names appears here,
            each with the page it is on.
          </Empty>
        </div>
      ) : (
        <div className="cmap">
          <aside className="cmap-rail">
            {face === 'route' && versus ? (
              <DebateRail debates={debates} at={at} onStep={goTo} hues={SIDES} byKey={byKey} picked={picked} onPick={pick}
                onOpenPaper={openPaper} head={switcher} />
            ) : face === 'route' ? (
              <ConceptRail
                stops={stops}
                opening={ideas ? tour?.opening ?? '' : ''}
                closing={ideas ? tour?.closing ?? '' : ''}
                gaps={ideas ? tour?.gaps ?? [] : []}
                at={at}
                onStep={goTo}
                picked={picked}
                onPick={pick}
                onOpenPaper={openPaper}
                head={switcher}
                scopeKey={scopeId || 'library'}
                projectId={scope === 'project' ? projectId : ''}
              />
            ) : (
              <div className="crail">
                {switcher}
                <input className="input" type="search" placeholder={`Find among ${concepts.length} concepts`} aria-label="Find a concept"
                  value={filter} onChange={(e) => setFilter(e.target.value)} />
                <div className="crail-stops">
                  {stops.map((s, i) => {
                    const rows = s.members.filter((c) => !matches || matches.has(c.key))
                    return rows.length === 0 ? null : (
                      <div key={s.key} className="crail-group" style={{ ['--hue' as string]: s.hue }}>
                        <h3><span className="crail-n">{i + 1}</span>{s.name}</h3>
                        {rows.map((c) => (
                          <button key={c.key} className={`crail-row${picked === c.key ? ' on' : ''}`} onClick={() => pick(c.key)}>
                            {c.name}
                          </button>
                        ))}
                      </div>
                    )
                  })}
                  {matches?.size === 0 && <p className="tiny faint">Nothing matches “{filter}”.</p>}
                </div>
              </div>
            )}
          </aside>
          <div className="pane cmap-map">
            <BubbleMap
              ref={graph}
              nodes={nodes}
              groups={regions}
              lines={lines}
              layout={layout}
              matches={matches?.size ? (versus ? new Set(nodes.filter((n) => matches.has(bare(n.id))).map((n) => n.id)) : matches) : null}
              spot={spot}
              focus={markOf(picked)}
              on={versus ? (forked?.forks[at] ? new Set(forked.forks[at].to) : null) : here ? new Set([here.id]) : null}
              onFocus={(id) => setPicked(id === null ? null : bare(id))}
              onGroup={(id) => {
                const i = versus ? Math.floor(id / 10) : stops.findIndex((s) => s.id === id)
                setFace('route')
                goTo(i === at ? OPENING : i)
              }}
              forks={versus ? forked?.forks.map((f, i) => ({ ...f, question: `${i + 1}. ${debates[i].question}`, shared: debates[i].shared, hue: 'var(--paper)' })) : undefined}
              route={showRoute && !versus && !coreOn ? { ids: stops.map((s) => s.id), at, says } : null}
              fitKey={`${scopeId}-${versus}-${ideas}-${stops.length}-${nodes.length}`}
              exportName={`${scope === 'project' ? project?.key ?? 'project' : 'library'}-concepts`}
              legend={
                <div className="map-legend">
                  {versus ? (
                    <div className="legend-row">a question, forking to the sides that answer it</div>
                  ) : (
                    <>
                      <div className="legend-row"><svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--paper-faint)" strokeWidth="2.6" /></svg> the way through, in order</div>
                      <div className="legend-row"><svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--accent)" strokeWidth="2" strokeDasharray="6 4" /></svg> built on, arrow to the newer</div>
                    </>
                  )}
                  {!!contrast?.contrasts.length && (
                    <div className="legend-row"><svg width="26" height="8" aria-hidden><line x1="2" y1="4" x2="24" y2="4" stroke="var(--hl-red)" strokeWidth="2" strokeDasharray="6 4" /></svg> pulls the other way</div>
                  )}
                  <div className="legend-row"><i className="dot-swatch" /> others build on it <i className="dot-swatch hollow" /> none yet</div>
                </div>
              }
            />
            {chosen && coreOn && coreById.get(chosen.key) && (
              <CoreDetail c={coreById.get(chosen.key)!} project={scopeId} ties={ties} byKey={byKey} hueOf={hueOf} onPick={pick}
                onOpenPaper={openPaper} onClose={() => setPicked(null)} />
            )}
            {chosen && !coreOn && (
              <aside className="concept-detail" aria-label={chosen.name}>
                <div className="hstack">
                  <h3>{chosen.name}</h3>
                  <div className="topbar-spacer" />
                  <button className="btn ghost tiny" onClick={() => setPicked(null)} aria-label="Close">✕</button>
                </div>
                <p>{chosen.papers[0]?.is}</p>
                <Source c={chosen} onOpenPaper={openPaper} />
                <Chips label="Built on" keys={chosen.links} byKey={byKey} hueOf={hueOf} onPick={pick} />
                {(contrast?.contrasts ?? []).filter((c) => c.a === picked || c.b === picked).map((c) => {
                  const other = byKey.get(c.a === picked ? c.b : c.a)
                  return other && (
                    <p key={other.key} className="concept-against">
                      <b>Against</b> <button className="linkish" onClick={() => pick(other.key)}>{other.name}</button>: {c.about}
                    </p>
                  )
                })}
                <Chips label="Others build on it" keys={chosen.used_by} byKey={byKey} hueOf={hueOf} onPick={pick} />
              </aside>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function Chips({ label, keys, byKey, hueOf, onPick }: {
  label: string
  keys: string[]
  byKey: Map<string, ConceptEntry>
  hueOf: Map<string, string>
  onPick: (key: string) => void
}) {
  const known = keys.filter((k) => byKey.has(k))
  if (known.length === 0) return null
  return (
    <div className="concept-links">
      <span className="micro">{label}</span>
      {known.map((k) => (
        <button key={k} className="fchip" onClick={() => onPick(k)}>
          <i style={{ background: hueOf.get(k) }} aria-hidden />{byKey.get(k)!.name}
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------

/**
 * Retrieval practice over the project's chunks.
 *
 * The name comes up alone and you produce the rest before anything is revealed.
 * That order is the whole design: with the answer on screen it is impossible to
 * tell what you knew from what you recognised, and recognition is what makes
 * re-reading feel so much more productive than it is.
 *
 * Questions are interleaved across papers by the server, so which chunk applies
 * is part of the exercise rather than something the context gives away.
 */
export function RecallDrill({ projectId, onGo }: { projectId: string; onGo: (paperId: string) => void }) {
  const [items, setItems] = useState<RecallItem[] | null>(null)
  const [at, setAt] = useState(0)
  const [shown, setShown] = useState(false)
  const [tally, setTally] = useState({ got: 0, missed: 0 })

  const load = useCallback(async () => {
    setItems(null)
    setAt(0)
    setShown(false)
    setTally({ got: 0, missed: 0 })
    const r = await withToast(api.recallSet({ project: projectId, limit: 12 }))
    if (r) setItems(r.items)
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  if (items === null) return <Spinner label="picking" />
  if (items.length === 0) {
    return (
      <Empty glyph="◇" title="Nothing to practise yet">
        Run a guided read on a paper or two first. Their chunks become the questions here — mixed
        across papers on purpose, so that choosing the right idea is part of the exercise.
      </Empty>
    )
  }

  const done = at >= items.length
  if (done) {
    return (
      <div className="recall-done">
        <h2>{tally.got} of {tally.got + tally.missed} came back</h2>
        <p className="tiny dim" style={{ lineHeight: 1.7, maxWidth: 520 }}>
          The ones you could not produce are queued to come round sooner. That gap — between what you
          could write and what was there — is the only honest read on what you know; a page you have
          just re-read always feels understood.
        </p>
        <button className="btn primary" onClick={load}>
          Another set
        </button>
      </div>
    )
  }

  const c = items[at]
  const answer = async (got: boolean) => {
    void api.markRecalled({ paper_id: c.paper_id, key: c.key, got_it: got }).catch(() => {})
    setTally((t) => ({ got: t.got + (got ? 1 : 0), missed: t.missed + (got ? 0 : 1) }))
    setShown(false)
    setAt((i) => i + 1)
  }

  return (
    <div className="recall">
      <div className="recall-progress">
        <span className="micro">
          {at + 1} / {items.length}
        </span>
        <span className="recall-track">
          <i style={{ width: `${(at / items.length) * 100}%` }} />
        </span>
        {c.last_recalled && <span className="tiny faint">last recalled {c.last_recalled.slice(0, 10)}</span>}
      </div>

      <div className="recall-card">
        <div className="recall-name">{c.name}</div>
        <div className="recall-ask">
          What is it, why does it exist, and <b>when would you reach for it</b>?
        </div>
        <button className="btn ghost tiny recall-src" onClick={() => onGo(c.paper_id)}>
          from {c.paper_title.slice(0, 54)} ↗
        </button>

        {!shown ? (
          <div className="recall-actions">
            <p className="tiny faint" style={{ maxWidth: 460, lineHeight: 1.6 }}>
              Say it out loud or write it down first — properly, not "yeah I know that one". Then check.
            </p>
            <button className="btn primary" onClick={() => setShown(true)}>
              Show me
            </button>
          </div>
        ) : (
          <>
            <div className="recall-answer">
              <p>
                <b>Is.</b> {c.is}
              </p>
              {c.why && (
                <p>
                  <b>Why.</b> {c.why}
                </p>
              )}
              {c.when && (
                <p>
                  <b>Reach for it</b> {c.when}
                </p>
              )}
              {c.not_when && (
                <p>
                  <b>Not when</b> {c.not_when}
                </p>
              )}
              {c.like && <p className="chunk-like">{c.like}</p>}
            </div>
            <div className="recall-actions">
              <button className="btn" onClick={() => answer(false)}>
                Didn’t have it
              </button>
              <button className="btn primary" onClick={() => answer(true)}>
                Had it
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}


const ROLE_LABEL: Record<string, string> = { invented: 'Invented in', extended: 'Extended in', adopted: 'Adopted by', mine: 'You marked it in' }

/** A core concept: what it is, every paper resting on it by how, and the
 *  concepts papers rest on with it. */
function CoreDetail({ c, project, ties, byKey, hueOf, onPick, onOpenPaper, onClose }: {
  c: CoreEntry
  project: string
  ties: { from: string; to: string; w: number }[]
  byKey: Map<string, ConceptEntry>
  hueOf: Map<string, string>
  onPick: (key: string) => void
  onOpenPaper: (id: string, page: number) => void
  onClose: () => void
}) {
  useEscape(onClose)
  const [takes, setTakes] = useState<CoreTakes | null>(null)
  useEffect(() => {
    let live = true
    setTakes(null)
    void api.coreTakes(c.id, project).then((t) => live && setTakes(t)).catch(() => {})
    return () => {
      live = false
    }
  }, [c.id, project])
  const takeCount = takes ? takes.verdicts.length + takes.comments.length + takes.notes.length : 0
  const withIt = ties.filter((t) => t.from === c.id || t.to === c.id)
    .sort((a, b) => b.w - a.w).map((t) => (t.from === c.id ? t.to : t.from)).slice(0, 8)
  return (
    <aside className="concept-detail core-detail" aria-label={c.name}>
      <div className="hstack">
        <h3>{c.mine ? '◆ ' : ''}{c.name}</h3>
        <div className="topbar-spacer" />
        <button className="btn ghost tiny" onClick={onClose} aria-label="Close">✕</button>
      </div>
      {c.gist && <p>{c.gist}</p>}
      {c.aliases.length > 0 && <p className="tiny faint">also called: {c.aliases.slice(0, 5).join(', ')}</p>}
      {(['invented', 'extended', 'adopted', 'mine'] as const).map((role) => {
        const ps = c.papers.filter((p) => p.role === role)
        return ps.length === 0 ? null : (
          <div key={role} className="core-role">
            <span className={`micro core-role-${role}`}>{ROLE_LABEL[role]} · {ps.length}</span>
            {ps.map((p) => (
              <button key={`${p.paper_id}${p.mark_id ?? ''}`} className="core-paper" onClick={() => onOpenPaper(p.paper_id, Math.max(0, p.page - 1))}
                title={`Open ${p.title}${p.page ? ` at page ${p.page}` : ''}`}>
                <b>{callName(p.title)}{p.year ? ` · ${p.year}` : ''}</b>
                {p.here && <span>{p.here}</span>}
                {p.parts.length > 0 && <span className="core-parts">{p.parts.join(' · ')}</span>}
              </button>
            ))}
          </div>
        )
      })}
      <Chips label="Rests with" keys={withIt} byKey={byKey} hueOf={hueOf} onPick={onPick} />
      {/* What you have written about it, wherever you wrote it — found, not filed. */}
      {takeCount > 0 && takes && (
        <div className="core-takes">
          <span className="micro core-role-mine">Your takes · {takeCount}</span>
          {takes.verdicts.map((v) => (
            <a key={v.thought_id} className="core-take verdict" href={`#/paper/${v.paper_id}`} title="Your verdict on this paper — open it">
              <b>Verdict · {callName(v.title)}{v.year ? ` · ${v.year}` : ''}</b>
              <span>{v.line}</span>
            </a>
          ))}
          {takes.comments.map((m) => (
            <a key={m.mark_id} className="core-take" href={`#/paper/${m.paper_id}?mark=${m.mark_id}`} title="Your comment — open it on its page">
              <b>✎ {callName(m.title)} · p{m.page}</b>
              <span>{m.text}</span>
            </a>
          ))}
          {takes.notes.map((n) => (
            <a key={n.thought_id} className="core-take" href={`#/notebook?t=${n.thought_id}`} title="Your note — open it in the Notebook">
              <b>◇ {n.title}</b>
              {n.snippet && <span>{n.snippet}</span>}
            </a>
          ))}
        </div>
      )}
    </aside>
  )
}
