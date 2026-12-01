import { useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import BubbleMap, { type MapGroup, type MapHandle, type MapLine, type MapNode } from '../components/map/BubbleMap'
import { arrange } from '../components/map/layout'
import { twoLines } from '../components/papers/model'
import { clusterHue } from '../components/ui'
import { projectPath } from '../nav'
import { plainTitle } from '../plainTitle'
import { useStore } from '../store'
import type { MyConcepts } from '../types'
import { ConceptCard, LABEL_HINT, ScopeSwitch, useMyConcepts } from './ConceptBank'

/**
 * Think › Concept map: the papers, arranged around the concepts you labelled —
 * drawn as the papers map is (the same regions, marks and lines), so the two
 * read alike.
 *
 * A region is a group of your concepts close in meaning (embedded locally —
 * services/concept_space), and the papers they point to follow them: the concepts
 * (ringed ◆ marks) and the papers they point to sit inside it, joined by a
 * dotted line where you marked or linked the concept there. A dashed line is
 * weaker — the paper only names it — and may run between regions. With no
 * concept labelled there is no map, only how to make one.
 */
const READ_FILL: Record<string, number> = { read: 1, reading: 0.66, paused: 0.5, to_read: 0.33 }

function build(data: MyConcepts) {
  // Groups are the concepts' meanings (services/concept_space); each paper
  // goes where the concepts that point to it most are.
  const concept = new Map(data.concepts.map((c) => [c.key, c]))
  const groupsOfKeys = data.space?.groups?.length ? data.space.groups : [data.concepts.map((c) => c.key)]
  const paperGroup = data.space?.paper_group ?? {}
  const members = groupsOfKeys.map((keys) => keys.map((k) => `c:${k}`))
  for (const [pid, g] of Object.entries(paperGroup)) members[g]?.push(`p:${pid}`)
  const regions: MapGroup[] = members.map((ids, i) => {
    const cs = groupsOfKeys[i].map((k) => concept.get(k)!).filter(Boolean)
    const papers = ids.length - cs.length
    return {
      id: i, members: ids, hue: clusterHue(i),
      // Every concept named while three fit; past that, the two nearest its
      // centre and how many more (all of them are in the region, and on hover).
      name: cs.length <= 3 ? cs.map((c) => c.name).join(' · ')
        : `${cs.slice(0, 2).map((c) => c.name).join(' · ')} · +${cs.length - 2} more concept${cs.length - 2 === 1 ? '' : 's'}`,
      sub: `${cs.length} concept${cs.length === 1 ? '' : 's'} · ${papers} paper${papers === 1 ? '' : 's'}`,
    }
  })
  const hueOf = new Map(regions.flatMap((g) => g.members.map((id) => [id, g.hue] as const)))

  const nodes: MapNode[] = []
  for (const c of data.concepts) {
    const n = c.marked.length + c.linked.length + c.names.length
    nodes.push({
      id: `c:${c.key}`, title: `◆ ${c.name} — ${n} paper${n === 1 ? '' : 's'}`,
      text: [[`◆ ${c.name}`, `${n} paper${n === 1 ? '' : 's'}`], [`◆ ${c.name}`], twoLines(`◆ ${c.name}`, 18)],
      quiet: true, r: 8 + Math.min(6, n) * 1.2, hue: hueOf.get(`c:${c.key}`) ?? 'var(--pen-violet-line)', fill: 1, ring: true, weight: 10 + n * 3,
    })
  }
  const counted = new Map<string, number>()
  for (const c of data.concepts) for (const pid of [...c.marked, ...c.linked, ...c.names]) counted.set(pid, (counted.get(pid) ?? 0) + 1)
  for (const [pid, k] of counted) {
    const p = data.papers[pid]
    const title = plainTitle(p?.title ?? '') || 'a paper'
    nodes.push({
      id: `p:${pid}`, title: `${title}${p?.year ? ` (${p.year})` : ''}`,
      text: [[...twoLines(title), String(p?.year ?? '')], twoLines(title), [twoLines(title)[0]]],
      quiet: true, r: 6 + Math.min(5, k) * 0.9, hue: hueOf.get(`p:${pid}`) ?? 'var(--ink-500)',
      fill: READ_FILL[p?.status ?? ''] ?? 0, star: !!p?.starred, weight: k,
      reading: (['to_read', 'reading', 'paused', 'read'] as const).find((s) => s === p?.status),
    })
  }

  const lines: MapLine[] = []
  const ties: { a: string; b: string; score: number }[] = []
  for (const c of data.concepts) {
    for (const pid of [...c.marked, ...c.linked]) {
      lines.push({ id: `${c.key}|${pid}`, from: `c:${c.key}`, to: `p:${pid}`, look: 'dots', hue: 'var(--pen-violet-line)',
        label: c.marked.includes(pid) ? `you marked “${c.name}” here` : `your note on “${c.name}” links here`, weight: 0.5 })
      ties.push({ a: `c:${c.key}`, b: `p:${pid}`, score: 1 })
    }
    for (const pid of c.names) {
      lines.push({ id: `${c.key}~${pid}`, from: `c:${c.key}`, to: `p:${pid}`, look: 'dashes', hue: 'var(--paper-faint)',
        label: `names “${c.name}”`, weight: 0.25 })
      ties.push({ a: `c:${c.key}`, b: `p:${pid}`, score: 0.4 })
    }
  }
  for (const [a, b, sim] of data.space?.near ?? []) ties.push({ a: `c:${a}`, b: `c:${b}`, score: sim })
  return { regions, nodes, lines, layout: arrange(regions, ties, false, true) }
}

export default function ConceptMap() {
  const navigate = useNavigate()
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId))
  const [scope, setScope] = useState<'here' | 'everything'>('here')
  const data = useMyConcepts(scope)
  const graph = useRef<MapHandle>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [group, setGroup] = useState<number | null>(null)
  const [hoverLine, setHoverLine] = useState<string | null>(null)
  const built = useMemo(() => (data && data.concepts.length ? build(data) : null), [data])
  const concept = focus?.startsWith('c:') ? data?.concepts.find((c) => `c:${c.key}` === focus) : undefined

  return (
    <div className="view">
      <div className="toolbar cm-bar">
        <ScopeSwitch scope={scope} setScope={setScope} />
        <span className="tiny faint">
          {data ? `${data.concepts.length} of your concepts · ${Object.keys(data.papers).length} papers · grouped by ${data.space?.by_meaning ? 'meaning' : 'shared papers (the embedding model is not reachable)'}` : ''}
        </span>
      </div>
      <div className="view-body cm-body">
        {!data ? (
          <p className="faint tiny cm-empty">loading…</p>
        ) : !built ? (
          <div className="cm-empty">
            <p className="cm-empty-t">No map yet — it is drawn from the concepts you label.</p>
            <p className="tiny faint">{LABEL_HINT}</p>
            <p className="tiny faint">Each concept you label becomes a ringed mark here, with the papers it points to around it.</p>
            <button className="btn tiny" onClick={() => navigate(projectPath(project ?? { id: '' }, 'library'))}>open the papers →</button>
          </div>
        ) : (
          <div className="people-canvas cm-canvas">
            <BubbleMap
              ref={graph}
              nodes={built.nodes}
              groups={built.regions}
              lines={built.lines}
              layout={built.layout}
              focus={focus}
              on={group === null ? null : new Set([group])}
              onFocus={(id) => {
                if (id?.startsWith('p:') && focus === id) return navigate(`/paper/${id.slice(2)}`)
                setFocus(id)
              }}
              onGroup={(id) => setGroup(group === id ? null : id)}
              hoverLine={hoverLine}
              onHoverLine={setHoverLine}
              fitKey={`${scope}-${project?.id ?? ''}-${data.concepts.length}`}
              exportName={`${scope === 'here' ? project?.key ?? 'project' : 'library'}-concepts`}
              legend={
                <div className="map-legend">
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden>
                      <line x1="2" y1="4" x2="24" y2="4" stroke="var(--pen-violet-line)" strokeWidth="2" strokeLinecap="round" strokeDasharray="0.1 5" />
                    </svg>
                    you marked or linked it there
                  </div>
                  <div className="legend-row">
                    <svg width="26" height="8" aria-hidden>
                      <line x1="2" y1="4" x2="24" y2="4" stroke="var(--paper-faint)" strokeWidth="1.5" strokeDasharray="4 3" />
                    </svg>
                    the paper names it
                  </div>
                  <div className="legend-row tiny faint">ringed: your concept · dot: a paper, filled as far as you read it</div>
                </div>
              }
            />
            {concept && data && (
              <aside className="cm-side">
                <button className="icon-btn cm-close" onClick={() => setFocus(null)} aria-label="Close">×</button>
                <ConceptCard c={concept} papers={data.papers} />
              </aside>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
