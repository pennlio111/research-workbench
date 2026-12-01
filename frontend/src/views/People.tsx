import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Segmented } from '../components/controls'
import BubbleMap, { type MapGroup, type MapHandle, type MapLine, type MapNode } from '../components/map/BubbleMap'
import { arrange } from '../components/map/layout'
import MoreBy from '../components/people/MoreBy'
import { Empty, Spinner, clusterHue } from '../components/ui'
import { useDrillId, useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import type { PaperMap, PaperMapWay, PeopleGraph, PersonNode } from '../types'

/**
 * The library by its people: authors linked by the papers they wrote together,
 * or labs linked by the papers their people did — sized by how many of your
 * papers are theirs, coloured by when they first appear in your library.
 *
 * The year slider is the point: drag it, or press play, and the map grows the
 * way the field did — who arrived when, which groups started writing together.
 * A node shows from its first paper; its size and ties count only papers up to
 * the year shown.
 */

type Kind = 'authors' | 'labs'

/** Old → new, the same scale the proximity map colours years with. */
function yearHue(year: number | null, lo: number, hi: number): string {
  if (!year || hi <= lo) return 'var(--ink-500)'
  const t = (year - lo) / (hi - lo)
  return `hsl(${Math.round(198 - 168 * t)} 62% ${Math.round(44 + 8 * t)}%)`
}

/** The proximity map's sizes: a paper there is 6.5–12.5 across. */
const radius = (n: number) => 6.5 + Math.min(7, n - 1) * 0.85

/** How much of someone's work here has been read: the fill of their mark. */
const READ: Record<string, number> = { read: 1, reading: 0.5, paused: 0.3 }

/**
 * Where each person works, by the paper map's own groups: the direction most
 * of their papers here fall in (the earlier group on a tie). The regions of
 * this map are then the regions of the papers map, same names and colours, and
 * a co-author tie that crosses two of them is a collaboration across directions.
 */
function directionOf(n: PersonNode, groupOf: Map<string, number>): number | null {
  const count = new Map<number, number>()
  for (const p of n.papers) {
    const g = groupOf.get(p)
    if (g !== undefined) count.set(g, (count.get(g) ?? 0) + 1)
  }
  let best: number | null = null
  for (const [g, k] of count) if (best === null || k > count.get(best)! || (k === count.get(best)! && g < best)) best = g
  return best
}

/** Region id for those whose papers are not on the paper map (no abstract yet). */
const OFF_MAP = 9999

/** The second, shorter name tried when the whole one does not fit. */
const shortName = (name: string, kind: Kind) =>
  kind === 'authors' ? name.split(' ').slice(-1)[0] : name.length > 22 ? `${name.slice(0, 21).trimEnd()}…` : name

export default function People({ modeSwitch }: { modeSwitch?: ReactNode }) {
  const { projectId, projects, jobs, refreshJobs } = useStore()
  const navigate = useNavigate()
  const project = projects.find((p) => p.id === projectId)
  const [scope, setScope] = useState<'project' | 'all'>(projectId ? 'project' : 'all')
  const [kind, setKind] = useUrlState<Kind>('who', 'authors')
  const [min, setMin] = useState(2)
  const [data, setData] = useState<PeopleGraph | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [focus, setFocus] = useDrillId('person')
  const [upto, setUpto] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [more, setMore] = useState(false)
  const [colorBy, setColorBy] = useState<'direction' | 'year'>('direction')
  const [way, setWay] = useUrlState<PaperMapWay>('by', 'topic')
  const [pm, setPm] = useState<PaperMap | null>(null)
  const [group, setGroup] = useState<number | null>(null)
  const [hoverLine, setHoverLine] = useState<string | null>(null)
  const graph = useRef<MapHandle>(null)
  const [jobId, setJobId] = useState('')
  const scopeId = scope === 'project' ? projectId : ''

  const load = useCallback(async () => {
    try {
      const d = await api.peopleGraph({ project: scopeId, kind, min_papers: min })
      setData(d)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [scopeId, kind, min])

  useEffect(() => {
    setData(null)
    void load()
  }, [load])

  // The papers map's groups, which the people are placed by.
  useEffect(() => {
    let alive = true
    setPm(null)
    api.paperMap({ project: scopeId }).then((d) => alive && setPm(d), () => alive && setPm(null))
    return () => {
      alive = false
    }
  }, [scopeId])

  // The OpenAlex lookup: reload when it lands.
  const job = jobs.find((j) => j.id === jobId)
  useEffect(() => {
    if (job?.status === 'done' || job?.status === 'error') {
      setJobId('')
      void load()
    }
  }, [job?.status]) // eslint-disable-line react-hooks/exhaustive-deps
  const lookUp = async (again = false) => {
    const r = await withToast(api.peopleEnrich(scopeId, again))
    if (r?.job_id) {
      setJobId(r.job_id)
      void refreshJobs()
    }
  }

  // ---- the years -----------------------------------------------------------

  const years = useMemo(() => {
    const ys = Object.values(data?.papers ?? {}).map((p) => p.year).filter((y): y is number => !!y)
    return ys.length ? { lo: Math.min(...ys), hi: Math.max(...ys) } : null
  }, [data])
  useEffect(() => setUpto(null), [data])
  const year = upto ?? years?.hi ?? null

  useEffect(() => {
    if (!playing || !years) return
    const t = setInterval(() => {
      setUpto((y) => {
        const next = (y ?? years.lo) + 1
        if (next >= years.hi) {
          setPlaying(false)
          return null
        }
        return next
      })
    }, 700)
    return () => clearInterval(t)
  }, [playing, years])

  const inYear = useCallback((pid: string) => {
    if (year === null) return true
    const y = data?.papers[pid]?.year
    return !y || y <= year
  }, [data, year])

  // ---- the layout: once per data, so the slider moves nothing --------------

  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data])
  const directions = useMemo(() => pm?.groupings[way]?.groups ?? [], [pm, way])
  const groupOfPaper = useMemo(() => new Map(directions.flatMap((g) => g.papers.map((p) => [p, g.id] as [string, number]))), [directions])
  const regions = useMemo<MapGroup[]>(() => {
    if (!data?.nodes.length || !pm) return []
    const by = new Map<number, string[]>()
    for (const n of data.nodes) {
      const g = directionOf(n, groupOfPaper) ?? OFF_MAP
      by.set(g, [...(by.get(g) ?? []), n.id])
    }
    const sub = (ids: string[], g: number) => {
      const papers = new Set(ids.flatMap((id) => (byId.get(id)?.papers ?? []).filter((p) => g === OFF_MAP || groupOfPaper.get(p) === g)))
      const who = ids.length === 1 ? (kind === 'labs' ? 'lab' : 'person') : kind === 'labs' ? 'labs' : 'people'
      return `${ids.length} ${who} · ${papers.size} paper${papers.size === 1 ? '' : 's'} here`
    }
    const out: MapGroup[] = directions.filter((g) => by.has(g.id)).map((g) => ({
      id: g.id, members: by.get(g.id)!, name: g.name, hue: clusterHue(g.id), sub: sub(by.get(g.id)!, g.id),
    }))
    if (by.has(OFF_MAP)) {
      out.push({ id: OFF_MAP, members: by.get(OFF_MAP)!, name: 'Not on the paper map yet', hue: 'var(--paper-ghost)', sub: sub(by.get(OFF_MAP)!, OFF_MAP) })
    }
    return out
  }, [data, pm, byId, kind, directions, groupOfPaper])
  const layout = useMemo(() => (regions.length
    ? arrange(regions, (data?.edges ?? []).map((e) => ({ a: e.a, b: e.b, score: Math.min(1, e.w / 4) })), false, true)
    : null), [regions, data])
  const regionOf = useMemo(() => new Map(regions.flatMap((g) => g.members.map((id) => [id, g] as const))), [regions])

  // What is visible at the year shown.
  const shown = useMemo(() => {
    const m = new Map<string, { n: PersonNode; count: number; papers: string[] }>()
    for (const n of data?.nodes ?? []) {
      const ps = n.papers.filter(inYear)
      if (ps.length) m.set(n.id, { n, count: ps.length, papers: ps })
    }
    return m
  }, [data, inYear])
  const ties = useMemo(() => (data?.edges ?? [])
    .map((e) => ({ ...e, w: e.papers.filter(inYear).length }))
    .filter((e) => e.w > 0 && shown.has(e.a) && shown.has(e.b)), [data, inYear, shown])

  const marks = useMemo<MapNode[]>(() => [...shown.values()].map(({ n, count, papers }) => {
    const ps = papers.map((id) => data?.papers[id]).filter(Boolean)
    const read = ps.reduce((s, p) => s + (READ[p!.status] ?? 0), 0) / Math.max(1, ps.length)
    const say = `${count} paper${count === 1 ? '' : 's'}`
    return {
      id: n.id, title: `${n.name} — ${say}${n.first ? `, from ${n.first}` : ''}`,
      text: [[n.name, say], [n.name], [shortName(n.name, kind)]], quiet: true,
      r: radius(count), fill: read, star: ps.some((p) => p!.starred), weight: count * 3,
      hue: colorBy === 'year' ? yearHue(n.first, years?.lo ?? 0, years?.hi ?? 0) : regionOf.get(n.id)?.hue ?? 'var(--ink-500)',
    }
  }), [shown, data, kind, colorBy, years, regionOf])
  const drawnGroups = useMemo(() => regions
    .map((g) => ({ ...g, members: g.members.filter((id) => shown.has(id)) }))
    .filter((g) => g.members.length), [regions, shown])
  const lines = useMemo<MapLine[]>(() => ties.map((e) => ({
    id: `${e.a}|${e.b}`, from: e.a, to: e.b, look: 'dots', hue: 'var(--paper-faint)',
    label: `${e.w} paper${e.w === 1 ? '' : 's'} together`, weight: Math.min(1, e.w / 3) * 0.35,
  })), [ties])
  useEffect(() => setGroup(null), [regions])

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q || !data) return null
    return new Set(data.nodes.filter((n) => n.name.toLowerCase().includes(q)
      || (n.labs ?? []).some((l) => l.toLowerCase().includes(q))).map((n) => n.id))
  }, [query, data])

  // ---- the panel -----------------------------------------------------------

  const focused = focus ? byId.get(focus) ?? null : null
  const worksOn = useMemo(() => {
    if (!focused) return []
    const k = new Map<number, number>()
    for (const p of focused.papers) {
      const g = groupOfPaper.get(p)
      if (g !== undefined) k.set(g, (k.get(g) ?? 0) + 1)
    }
    return directions.filter((g) => k.has(g.id)).map((g) => ({ g, k: k.get(g.id)! })).sort((a, b) => b.k - a.k)
  }, [focused, directions, groupOfPaper])
  const goTo = (id: string) => {
    setFocus(id)
    graph.current?.goTo(id)
  }
  useEffect(() => setMore(false), [focus])
  const partners = useMemo(() => {
    if (!focused || !data) return []
    return ties.filter((e) => e.a === focused.id || e.b === focused.id)
      .map((e) => ({ n: byId.get(e.a === focused.id ? e.b : e.a)!, w: e.w }))
      .filter((x) => x.n).sort((a, b) => b.w - a.w).slice(0, 12)
  }, [focused, ties, data, byId])

  const cov = data?.coverage
  const thin = !!cov && cov.papers > 0 && cov.looked_up < cov.papers * 0.6
  const looking = !!jobId || jobs.some((j) => j.kind === 'people_enrich' && (j.status === 'running' || j.status === 'queued'))

  return (
    <div className="view">
      <div className="toolbar">
        {modeSwitch}
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            { key: 'project', label: project?.name ?? 'project', title: project?.name, disabled: !projectId },
            { key: 'all', label: 'all papers' },
          ]} />
        <Segmented label="Map" value={kind} onChange={(k) => { setFocus(null); setKind(k) }}
          options={[
            { key: 'authors', label: 'authors', title: 'Authors, tied when they wrote a paper together' },
            { key: 'labs', label: 'labs', title: 'Institutions, tied when their people wrote a paper together (needs the OpenAlex lookup)' },
          ]} />
        <Segmented label="Place by" value={way} onChange={(w) => { setGroup(null); setWay(w) }}
          options={[
            { key: 'topic', label: 'by problem', title: 'Each person in the papers map’s problem group most of their papers are in' },
            { key: 'method', label: 'by method', title: 'Each person in the papers map’s method group most of their papers are in' },
          ]} />
        <Segmented label="Colour by" value={colorBy} onChange={setColorBy}
          options={[
            { key: 'direction', label: 'direction', title: 'Colour by the direction they are placed in — the papers map’s colours' },
            { key: 'year', label: 'year', title: 'Colour by the year they first appear in your library' },
          ]} />
        <select className="select" style={{ width: 'auto' }} value={String(min)} onChange={(e) => setMin(Number(e.target.value))}
          aria-label="Fewest papers" title="Only those with at least this many papers here">
          {[1, 2, 3, 4, 5].map((v) => <option key={v} value={v}>{v === 1 ? 'everyone' : `${v}+ papers`}</option>)}
        </select>
        <div className="find-wrap">
          <input className="input map-find" type="search" aria-label="Find on the map"
            placeholder={kind === 'labs' ? 'Find a lab' : 'Find an author or lab'}
            value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && matches?.size) goTo([...matches][0])
              if (e.key === 'Escape') setQuery('')
            }} />
          {matches && <span className={`find-count${matches.size ? '' : ' none'}`} role="status">
            {matches.size ? `${matches.size} found` : 'no match'}</span>}
        </div>
        <div className="topbar-spacer" />
        {looking ? <Spinner label="looking up authors in OpenAlex" /> : (
          <button className={`btn ${thin ? 'primary' : 'ghost'} tiny`} onClick={() => void lookUp(!thin)}
            title="Ask OpenAlex who each author is (so two people with one name stay two) and which labs they were at. Free; about one request per fifty papers.">
            {thin ? 'Look up authors & labs' : 'Look up again'}
          </button>
        )}
        <button className="btn ghost tiny" onClick={() => navigate('/authors')} title="Every author, with their papers">Author list</button>
      </div>

      {thin && !looking && (
        <div className="people-hint tiny">
          {cov!.looked_up} of {cov!.papers} papers have their authors looked up in OpenAlex.
          {kind === 'labs' ? ' Labs come only from those, so this map is thin until you look the rest up.'
            : ' Until then authors are matched by name, so two people sharing one can merge.'}
        </div>
      )}

      <div className="split" style={{ gridTemplateColumns: focused ? 'minmax(0,1fr) 360px' : 'minmax(0,1fr)' }}>
        <div className="pane people-pane">
          {(!data || !pm) && !error ? <div className="pad"><Spinner label={data ? 'placing them by the papers map' : 'reading who wrote what'} /></div>
            : !data?.nodes.length || !layout ? (
              <Empty glyph="◎" title={kind === 'labs' ? 'No labs yet' : 'No one here yet'}>
                {error || (kind === 'labs'
                  ? 'Labs come from the OpenAlex lookup — press “Look up authors & labs”.'
                  : `No author has ${min}+ papers in this scope. Try “everyone”.`)}
              </Empty>
            ) : (
              <>
                <div className="people-canvas">
                  <BubbleMap
                    ref={graph}
                    nodes={marks}
                    groups={drawnGroups}
                    lines={lines}
                    layout={layout}
                    matches={matches && matches.size ? matches : null}
                    focus={focused ? focus : null}
                    on={group === null ? null : new Set([group])}
                    onFocus={(id) => setFocus(id)}
                    onGroup={(id) => setGroup(group === id ? null : id)}
                    hoverLine={hoverLine}
                    onHoverLine={setHoverLine}
                    fitKey={`${scopeId}-${kind}-${min}-${way}-${data.nodes.length}`}
                    exportName={`${scope === 'project' ? project?.key ?? 'project' : 'library'}-${kind}`}
                    legend={
                      <div className="map-legend">
                        <div className="legend-row">
                          <svg width="26" height="8" aria-hidden>
                            <line x1="2" y1="4" x2="24" y2="4" stroke="var(--paper-faint)" strokeWidth="2" strokeLinecap="round" strokeDasharray="0.1 5" />
                          </svg>
                          {kind === 'labs' ? 'their people wrote together' : 'wrote together'}
                        </div>
                        <div className="legend-row">size = papers here · filled = how much you have read</div>
                        {colorBy === 'year' && years ? (
                          <div className="legend-row people-legend">
                            <i style={{ background: yearHue(years.lo, years.lo, years.hi) }} /> first here {years.lo}
                            <i style={{ background: yearHue(years.hi, years.lo, years.hi) }} /> {years.hi}
                          </div>
                        ) : <div className="legend-row">shaded = a direction on the papers map, {way === 'topic' ? 'by problem' : 'by method'}</div>}
                        {pm?.groupings[way]?.source === 'words' && (
                          <div className="legend-row faint">directions are named by keywords until the papers map is read (proximity › Read the map)</div>
                        )}
                      </div>
                    }
                  />
                </div>
                {years && years.hi > years.lo && (
                  <div className="people-years">
                    <button className="btn ghost tiny" onClick={() => { if (!playing && upto === null) setUpto(years.lo); setPlaying(!playing) }}
                      title={playing ? 'Stop' : 'Play the years: watch who arrives and who starts writing together'}>
                      {playing ? '❚❚' : '▶'}
                    </button>
                    <input type="range" min={years.lo} max={years.hi} value={year ?? years.hi}
                      onChange={(e) => { setPlaying(false); const v = Number(e.target.value); setUpto(v >= years.hi ? null : v) }}
                      aria-label="Up to year" />
                    <span className="mono tiny">{upto === null ? `all, to ${years.hi}` : `to ${upto}`}</span>
                  </div>
                )}
              </>
            )}
        </div>

        {focused && (
          <aside className="pane people-side">
            <div className="people-side-head">
              <div className="people-side-name">{focused.name}</div>
              <button className="icon-btn" onClick={() => setFocus(null)} aria-label="Close">×</button>
            </div>
            <div className="tiny faint">
              {focused.count} paper{focused.count === 1 ? '' : 's'} here
              {focused.first ? ` · ${focused.first}${focused.last && focused.last !== focused.first ? `–${focused.last}` : ''}` : ''}
            </div>
            {(focused.labs?.length ?? 0) > 0 && <div className="people-labs">{focused.labs!.map((l) => <span key={l} className="chip dim">{l}</span>)}</div>}
            {(focused.people?.length ?? 0) > 0 && <div className="tiny faint">{focused.people!.join(', ')}</div>}

            {worksOn.length > 0 && (
              <>
                <div className="micro people-sec">Works on</div>
                <div className="people-labs">
                  {worksOn.map(({ g, k }) => (
                    <button key={g.id} className={`chip${group === g.id ? ' on' : ''}`} title={g.about || g.name}
                      onClick={() => setGroup(group === g.id ? null : g.id)}>
                      <i className="people-dot" style={{ background: clusterHue(g.id) }} />{g.name} <span className="faint">{k}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            <div className="micro people-sec">Papers</div>
            {focused.papers.map((pid) => data!.papers[pid]).filter(Boolean)
              .sort((a, b) => (b.year ?? 0) - (a.year ?? 0)).map((p) => (
                <button key={p.id} className={`people-paper${inYear(p.id) ? '' : ' later'}`} onClick={() => navigate(`/paper/${p.id}`)}>
                  <span className="mono tiny faint">{p.year ?? '—'}</span> {p.title}
                </button>
              ))}

            {partners.length > 0 && (
              <>
                <div className="micro people-sec">{kind === 'labs' ? 'Works with' : 'Writes with'}</div>
                <div className="people-labs">
                  {partners.map(({ n, w }) => (
                    <button key={n.id} className="chip" onClick={() => goTo(n.id)} title={`${w} paper${w === 1 ? '' : 's'} together`}>
                      {n.name} <span className="faint">{w}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {kind === 'authors' && (
              <>
                <div className="micro people-sec">Beyond your library</div>
                {more ? <MoreBy author={focused.id} name={focused.name} />
                  : <button className="btn tiny" onClick={() => setMore(true)} title="Their recent work, from OpenAlex">More by {focused.name.split(' ')[0]} ↗</button>}
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}
