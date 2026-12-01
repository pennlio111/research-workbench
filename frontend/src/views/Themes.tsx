import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { FilterChip, Segmented } from '../components/controls'
import BubbleMap, { ReadingBadge, type MapGroup, type MapHandle, type MapLine, type MapNode } from '../components/map/BubbleMap'
import { arrange } from '../components/map/layout'
import { callName, lineOf, radius, TIE_HUE, TIES, twoLines, type Line, type Tie } from '../components/papers/model'
import PaperInspector from '../components/PaperInspector'
import { Empty, Spinner, clusterHue } from '../components/ui'
import { useDrill, useDrillId, useUrlState } from '../nav'
import { useStore, withToast } from '../store'
import { READING_LABEL, type PaperMap, type PaperMapNode, type PaperMapWay } from '../types'

/**
 * The proximity map.
 *
 * The lineage forest can only draw an edge where a parsed reference resolved to
 * another paper in the project, which for a real reading list is a handful.
 * This draws what is actually there: which papers belong together, by what they
 * work on or by the method they build on, and what each line between two of
 * them stands for, in a few words.
 *
 * Nearness is arithmetic and free. The names and the words on the lines are a
 * model's, asked for once and kept; until then the concepts the papers name in
 * common stand in for them.
 */

type ColorBy = 'group' | 'state' | 'year'

const READING_HUE: Record<string, string> = {
  read: 'var(--ok)',
  reading: 'var(--hl-yellow)',
  paused: 'var(--slate)',
  to_read: 'var(--hl-cyan)',
  unread: 'var(--ink-500)',
}

export default function Themes({ modeSwitch }: { modeSwitch?: ReactNode }) {
  const { projectId, projects, selection, toggleSelect, jobs, refreshJobs } = useStore()
  const navigate = useNavigate()
  const [scope, setScope] = useState<'project' | 'all'>('project')
  const [knn, setKnn] = useState(3)
  const [way, setWay] = useUrlState<PaperMapWay>('by', 'topic')
  const [colorBy, setColorBy] = useState<ColorBy>('group')
  const [kinds, setKinds] = useState<Set<Tie>>(() => new Set<Tie>(['develops', 'shares', 'contrasts']))
  const [query, setQuery] = useState('')
  const [data, setData] = useState<PaperMap | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [jobId, setJobId] = useState('')

  const [focus, setFocus] = useDrillId('paper')
  const [groupParam, setGroupParam] = useDrill('theme')
  const [line, setLine] = useState<string | null>(null)
  const [hoverLine, setHoverLine] = useState<string | null>(null)
  const graph = useRef<MapHandle>(null)

  const project = projects.find((p) => p.id === projectId)
  const scopeId = scope === 'project' ? projectId : ''
  const current = useRef('')
  current.current = `${scopeId}|${knn}`

  const load = useCallback(async () => {
    const asked = `${scopeId}|${knn}`
    setLoading(true)
    try {
      const d = await api.paperMap({ project: scopeId, knn })
      if (current.current !== asked) return
      setData(d)
      setError('')
    } catch (e) {
      if (current.current !== asked) return
      setData(null)
      setError(e instanceof Error ? e.message : String(e))
    }
    setLoading(false)
  }, [scopeId, knn])

  useEffect(() => {
    void load()
  }, [load])

  // ---- the reading ---------------------------------------------------------

  const job = jobs.find((j) => (jobId ? j.id === jobId : j.kind === 'map_reading' && j.project_id === projectId
    && (j.status === 'running' || j.status === 'queued')))
  const reading = job?.status === 'running' || job?.status === 'queued'
  const was = useRef(false)
  useEffect(() => {
    if (was.current && !reading) void load()
    was.current = reading
  }, [reading, load])

  const [same, setSame] = useState(false)
  useEffect(() => setSame(false), [data])
  const read = async (again: boolean) => {
    const r = await withToast(api.readMap(projectId, again))
    if (!r) return
    setSame(!!r.unchanged)
    if (r.unchanged) return
    setJobId(r.job_id)
    await refreshJobs()
  }

  // ---- the picture ---------------------------------------------------------

  const grouping = data?.groupings[way]
  const groups = useMemo(() => grouping?.groups ?? [], [grouping])
  const nodes = useMemo(() => data?.nodes ?? [], [data])
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const groupOf = useMemo(() => new Map(groups.flatMap((g) => g.papers.map((p) => [p, g.id] as [string, number]))), [groups])
  const regions = useMemo<MapGroup[]>(() => groups.map((g) => ({
    id: g.id, members: g.papers, name: g.name, hue: clusterHue(g.id),
    sub: `${g.papers.length} paper${g.papers.length === 1 ? '' : 's'}`,
  })), [groups])
  const layout = useMemo(() => (regions.length ? arrange(regions, data?.edges ?? []) : null), [regions, data])
  const all = useMemo(() => (data?.edges ?? []).map(lineOf), [data])
  const lines = useMemo(() => all.filter((l) => kinds.has(l.kind)), [all, kinds])
  const group = groupParam === '' || !groups.some((g) => g.id === Number(groupParam)) ? null : Number(groupParam)

  const links = useMemo(() => {
    const m = new Map<string, { line: Line; other: PaperMapNode }[]>()
    const add = (id: string, l: Line, o?: PaperMapNode) => {
      if (!o) return
      if (!m.has(id)) m.set(id, [])
      m.get(id)!.push({ line: l, other: o })
    }
    for (const l of lines) {
      add(l.from, l, byId.get(l.to))
      add(l.to, l, byId.get(l.from))
    }
    for (const v of m.values()) v.sort((x, y) => y.line.e.score - x.line.e.score)
    return m
  }, [lines, byId])

  /** The papers that tie the most groups together, by this grouping. */
  const bridges = useMemo(() => {
    const reach = nodes.map((n) => ({
      n, k: new Set((links.get(n.id) ?? []).map((x) => groupOf.get(x.other.id)).filter((g) => g !== groupOf.get(n.id))).size,
    })).filter((x) => x.k >= 2).sort((a, b) => b.k - a.k || b.n.degree - a.n.degree || a.n.title.localeCompare(b.n.title))
    return reach.slice(0, Math.max(2, Math.round(nodes.length * 0.1)))
  }, [nodes, links, groupOf])
  const bridgeIds = useMemo(() => new Set(bridges.map((b) => b.n.id)), [bridges])

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    return new Set(nodes.filter((n) =>
      `${n.title} ${n.author_line} ${n.year ?? ''} ${n.concepts.join(' ')} ${n.key_advance}`.toLowerCase().includes(q)).map((n) => n.id))
  }, [query, nodes])

  const hueOf = useCallback((n: PaperMapNode) => {
    if (colorBy === 'state') return READING_HUE[n.status] ?? 'var(--ink-500)'
    if (colorBy === 'year') {
      const years = nodes.map((x) => x.year ?? 0).filter(Boolean)
      const lo = Math.min(...years)
      const hi = Math.max(...years)
      if (!n.year || hi <= lo) return 'var(--ink-500)'
      const t = (n.year - lo) / (hi - lo)
      return `hsl(${Math.round(198 - 168 * t)} 62% ${Math.round(44 + 8 * t)}%)`
    }
    return clusterHue(groupOf.get(n.id) ?? -1)
  }, [colorBy, nodes, groupOf])

  const marks = useMemo<MapNode[]>(() => nodes.map((n) => ({
    id: n.id, title: n.title, text: [twoLines(n.title), [callName(n.title)]], r: radius(n), hue: hueOf(n),
    fill: n.status === 'unread' ? 0 : n.status === 'read' ? 1 : 0.55, ring: bridgeIds.has(n.id), star: n.starred,
    reading: n.status === 'unread' ? undefined : n.status as MapNode['reading'],
    weight: n.degree * 3 + (n.starred ? 8 : 0) + (bridgeIds.has(n.id) ? 6 : 0),
  })), [nodes, hueOf, bridgeIds])
  const drawn = useMemo<MapLine[]>(() => lines.map((l) => ({
    id: l.id, from: l.from, to: l.to, label: l.concept, hue: TIE_HUE[l.kind], weight: l.e.score,
    look: l.kind === 'develops' ? 'arrow' : l.kind === 'contrasts' ? 'dashes' : 'dots',
  })), [lines])

  const goTo = (id: string) => {
    setFocus(id)
    graph.current?.goTo(id)
  }
  const pickGroup = (id: number) => {
    const next = group === id ? '' : String(id)
    setGroupParam(next)
    if (next) graph.current?.goToGroup(id)
  }

  const focusNode = focus ? byId.get(focus) : undefined
  const shown = all.find((l) => l.id === (hoverLine ?? line))
  const unread = (data?.reading.unread ?? 0) + (data?.reading.late ?? 0)

  return (
    <div className="view">
      <div className="toolbar">
        {modeSwitch}
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            { key: 'project', label: project?.name ?? 'project', title: project?.name, disabled: !projectId },
            { key: 'all', label: 'all papers' },
          ]} />
        <Segmented label="Group by" value={way}
          onChange={(w) => {
            setGroupParam('', { replace: true })
            setWay(w)
          }}
          options={[
            { key: 'topic', label: 'by problem', title: 'Grouped by each paper’s Problem formulation part (its Motivation and Hypothesis as context): papers posing the same problem' },
            { key: 'method', label: 'by method', title: 'Grouped by each paper’s Method part: papers building on the same mechanism' },
          ]} />
        {TIES.map((t) => {
          const n = all.filter((l) => l.kind === t.key).length
          return (
            <FilterChip key={t.key} on={kinds.has(t.key)} dot={t.hue} count={n} title={t.hint} disabled={n === 0}
              onClick={() => setKinds((prev) => {
                const next = new Set(prev)
                if (!next.delete(t.key)) next.add(t.key)
                return next
              })}>
              {t.label}
            </FilterChip>
          )
        })}
        <div className="find-wrap">
          <input
            className="input map-find"
            type="search"
            aria-label="Find on the map"
            placeholder="Find a paper, author, concept"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && matches?.size) goTo([...matches][0])
              if (e.key === 'Escape') setQuery('')
            }}
          />
          {/* A search that matched nothing has to say so. */}
          {matches && (
            <span className={`find-count${matches.size ? '' : ' none'}`} role="status">
              {matches.size ? `${matches.size} found` : 'no match'}
            </span>
          )}
        </div>
        <select className="select" value={String(knn)} onChange={(e) => setKnn(Number(e.target.value))}
          aria-label="Links per paper" title="How many neighbours each paper proposes">
          {[2, 3, 4, 5, 6].map((v) => <option key={v} value={v}>{v} links each</option>)}
        </select>
        <select className="select" value={colorBy} onChange={(e) => setColorBy(e.target.value as ColorBy)} aria-label="Colour">
          <option value="group">colour by group</option>
          <option value="state">colour by reading state</option>
          <option value="year">colour by year</option>
        </select>
        <div className="topbar-spacer" />
        {data && scope === 'project' && (
          reading ? <Spinner label="reading the map" />
            : !data.reading.model ? (
              <button className="btn primary" onClick={() => read(false)}
                title="A model groups the papers by topic and by method, and says what links each pair. Kept afterwards">
                Read the map
              </button>
            ) : unread > 0 ? (
              <button className="btn" onClick={() => read(false)}
                title={`${data.reading.late} papers and ${data.reading.unread} links have not been read yet`}>
                Read what’s new
              </button>
            ) : (
              <>
                {same && <span className="tiny faint" role="status">Nothing has changed since it was read</span>}
                <button className="btn ghost tiny" onClick={() => read(same)} title={`Read by ${data.reading.model}`}>
                  {same ? 'Ask anyway' : 'Read again'}
                </button>
              </>
            )
        )}
        {(focus || group !== null || query) && (
          <button className="btn tiny" onClick={() => {
            setFocus(null)
            setGroupParam('')
            setQuery('')
            setLine(null)
          }}>
            Clear
          </button>
        )}
      </div>

      <div className="split" style={{ gridTemplateColumns: focus ? 'minmax(0,1fr) 296px 384px' : 'minmax(0,1fr) 320px' }}>
        <div className="pane" style={{ overflow: 'hidden', position: 'relative' }}>
          {loading && !data ? (
            <div className="pad"><Spinner label="reading the library for what sits near what" /></div>
          ) : !data || !layout ? (
            <Empty glyph="⁘" title="No map yet">
              {error || 'This scope needs at least three papers with abstracts.'}
            </Empty>
          ) : (
            <BubbleMap
              ref={graph}
              nodes={marks}
              groups={regions}
              lines={drawn}
              layout={layout}
              matches={matches && matches.size ? matches : null}
              focus={focusNode ? focus : null}
              on={group === null ? null : new Set([group])}
              line={line}
              inSet={selection}
              onFocus={(id, add) => {
                if (add && id) toggleSelect(id)
                else setFocus(id)
                setLine(null)
              }}
              onGroup={pickGroup}
              onLine={setLine}
              hoverLine={hoverLine}
              onHoverLine={setHoverLine}
              fitKey={`${scopeId}-${knn}-${way}-${nodes.length}-${grouping?.source}-${data.reading.at}`}
              exportName={`${scope === 'project' ? project?.key ?? 'project' : 'library'}-papers-by-${way}`}
              legend={
                <div className="map-legend">
                  {TIES.map((x) => (
                    <div key={x.key} className="legend-row" title={x.hint}>
                      <svg width="26" height="8" aria-hidden>
                        <line x1="2" y1="4" x2="24" y2="4" stroke={x.hue} strokeWidth="2" strokeLinecap="round"
                          strokeDasharray={x.key === 'shares' ? '0.1 5' : '6 4'} />
                      </svg>
                      {x.label}{x.key === 'develops' ? ', arrow to the later paper' : ''}
                    </div>
                  ))}
                  <div className="legend-row"><span className="bridge-swatch" /> ties several groups</div>
                  <div className="legend-row legend-reading">
                    <i className="dot-swatch hollow" /> unread
                    {(['to_read', 'reading', 'paused', 'read'] as const).map((s) => (
                      <span key={s}>
                        <svg width="14" height="14" viewBox="-7 -7 14 14" aria-hidden><ReadingBadge state={s} /></svg>
                        {READING_LABEL[s]}
                      </span>
                    ))}
                  </div>
                </div>
              }
            />
          )}
          {shown && <LineNote l={shown} byId={byId} pinned={shown.id === line} onClose={() => setLine(null)}
            onRead={(id) => navigate(`/paper/${id}`)} />}
        </div>

        <div className="pane map-side">
          {data && (
            <>
              {focusNode && (
                <Connections n={focusNode} links={links.get(focusNode.id) ?? []} onPick={goTo} onHoverLine={setHoverLine} />
              )}
              <div className="inspector-head">
                <div className="card-title">{way === 'topic' ? 'Problem formulations' : 'Methods'}</div>
                <div className="tiny faint">
                  {grouping?.source === 'model' ? `Grouped by ${data.reading.model}.`
                    : scope === 'project' ? 'Grouped by shared wording until the map is read.' : 'Grouped by shared wording.'}
                </div>
              </div>
              <div className="cluster-list">
                {groups.map((g) => (
                  <button key={g.id} className={`cluster-row${group === g.id ? ' active' : ''}`} aria-pressed={group === g.id}
                    onClick={() => pickGroup(g.id)}>
                    <span className="head">
                      <span className="cluster-swatch" style={{ background: clusterHue(g.id) }} />
                      <span className="cluster-name">{g.name}</span>
                      <span className="cluster-n">{g.papers.length}</span>
                    </span>
                    {g.about && <span className="cluster-about">{g.about}</span>}
                  </button>
                ))}
              </div>
              {!focusNode && bridges.length > 0 && (
                <>
                  <div className="inspector-head">
                    <div className="card-title">Where groups meet</div>
                    <div className="tiny faint">Tied to papers in several other groups.</div>
                  </div>
                  {bridges.map(({ n, k }) => (
                    <button key={n.id} className="near-row" onClick={() => goTo(n.id)}>
                      <span className="near-head">
                        <span className="cluster-swatch" style={{ background: hueOf(n) }} />
                        <span className="near-title ellipsis-2">{n.title}</span>
                        <span className="near-score">{k} groups</span>
                      </span>
                    </button>
                  ))}
                </>
              )}
            </>
          )}
        </div>

        {focus && <PaperInspector paperId={focus} />}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------

/** What one line stands for. Pinned over the canvas, and no longer than a glance. */
function LineNote({ l, byId, pinned, onClose, onRead }: {
  l: Line
  byId: Map<string, PaperMapNode>
  pinned: boolean
  onClose: () => void
  onRead: (id: string) => void
}) {
  const a = byId.get(l.from)
  const b = byId.get(l.to)
  if (!a || !b) return null
  const also = l.e.shared.filter((s) => s.toLowerCase() !== l.concept.toLowerCase()).slice(0, 4)
  return (
    <div className="edge-note" role="status">
      <div className="edge-note-head">
        <span className="edge-swatch" style={{ background: TIE_HUE[l.kind] }} />
        <span className="edge-note-kind">{TIES.find((t) => t.key === l.kind)!.label}</span>
        <b className="edge-note-concept">{l.concept || 'similar wording'}</b>
        <div className="topbar-spacer" />
        {pinned && <button className="btn tiny ghost" onClick={onClose} aria-label="Close">×</button>}
      </div>
      <div className="edge-note-pair">
        <button className="linkish" onClick={() => onRead(a.id)} title={`Read ${a.title}`}>{callName(a.title)}{a.year ? ` (${a.year})` : ''}</button>
        <span className="edge-note-arrow">{l.kind === 'develops' ? '→' : l.kind === 'contrasts' ? '≠' : '·'}</span>
        <button className="linkish" onClick={() => onRead(b.id)} title={`Read ${b.title}`}>{callName(b.title)}{b.year ? ` (${b.year})` : ''}</button>
      </div>
      {l.parts && <p><span>Part by part</span> {l.parts}</p>}
      {l.developed && <p><span>Developed</span> {l.developed}</p>}
      {l.differs && <p><span>Differs</span> {l.differs}</p>}
      {!l.concept && l.e.terms.length > 0 && <p>{l.e.terms.slice(0, 4).join(', ')}</p>}
      {also.length > 0 && <p><span>Also both</span> {also.join(', ')}</p>}
    </div>
  )
}

/** The focused paper's neighbours, as a list you can walk. */
function Connections({ n, links, onPick, onHoverLine }: {
  n: PaperMapNode
  links: { line: Line; other: PaperMapNode }[]
  onPick: (id: string) => void
  onHoverLine: (id: string | null) => void
}) {
  useEffect(() => () => onHoverLine(null), [onHoverLine])
  return (
    <div className="map-connections">
      <div className="inspector-head">
        <div className="card-title">Nearest to this</div>
        <div className="tiny faint">{callName(n.title)}</div>
      </div>
      {links.length === 0 && <div className="pad tiny dim">Nothing links to it under the current filters.</div>}
      {links.map(({ line, other }) => (
        <button key={line.id} className="near-row" onClick={() => onPick(other.id)}
          onPointerEnter={() => onHoverLine(line.id)} onPointerLeave={() => onHoverLine(null)}>
          <span className="near-head">
            <span className="edge-swatch" style={{ background: TIE_HUE[line.kind] }} />
            <span className="near-title ellipsis-2">{other.title}</span>
          </span>
          <span className="near-why">
            <b>{line.kind === 'develops' ? (line.to === n.id ? 'built on it: ' : 'took it further: ') : line.kind === 'contrasts' ? 'contrasts on ' : line.concept ? 'shares ' : 'similar wording: '}</b>
            {line.concept || line.e.terms.slice(0, 3).join(', ')}{line.differs || line.developed ? `. ${line.developed || line.differs}` : ''}
          </span>
          {line.parts && <span className="near-why tiny faint">{line.parts}</span>}
        </button>
      ))}
    </div>
  )
}
