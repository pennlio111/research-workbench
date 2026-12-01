import { hierarchy, tree } from 'd3-hierarchy'
import type { Idea, Trajectory, TrajNode } from '../../types'

/**
 * The trajectory as steps.
 *
 * A step is what was tried, what it showed and where that led: an action, its
 * observation and the state it reached. The file keeps them as three records,
 * and drawing three boxes for one thought is most of why the map was hard to
 * read. Here one step is one mark, and its colour is what came of it.
 */

/**
 * What came of a step.
 *
 * A failed idea and an abandoned branch are not the same thing. The record says
 * `dead_end` of an observation when the idea did not hold; whether work stopped
 * there is told by what came after. `ruled` is an idea that failed and was
 * worth it — something later came of it — and `dead` is where it did stop.
 */
export type Outcome = 'success' | 'insight' | 'ruled' | 'dead' | 'running' | 'open' | 'planned'

export const OUTCOMES: { key: Outcome; label: string; color: string }[] = [
  { key: 'success', label: 'worked', color: 'var(--ok)' },
  { key: 'insight', label: 'insight', color: 'var(--insight)' },
  { key: 'ruled', label: 'ruled out', color: 'color-mix(in srgb, var(--bad) 55%, var(--ink-600))' },
  { key: 'dead', label: 'dead end', color: 'var(--bad)' },
  { key: 'running', label: 'running', color: 'var(--hl-yellow)' },
  { key: 'open', label: 'neutral', color: 'var(--ink-500)' },
  { key: 'planned', label: 'planned', color: 'var(--accent)' },
]
export const HUE = Object.fromEntries(OUTCOMES.map((o) => [o.key, o.color])) as Record<Outcome, string>
export const SAID = Object.fromEntries(OUTCOMES.map((o) => [o.key, o.label])) as Record<Outcome, string>

function outcomeOf(status: string): Outcome {
  if (status === 'success') return 'success'
  if (status === 'dead_end' || status === 'failed') return 'dead'
  if (status === 'insight') return 'insight'
  if (status === 'in_progress' || status === 'pending') return 'running'
  return 'open'
}

export interface Step {
  id: string
  action?: TrajNode
  obs: TrajNode[]
  state?: TrajNode
  parent: string | null
  outcome: Outcome
  /** What the record says of the branch, which is its own question. */
  branch: '' | 'paused' | 'abandoned'
  title: string
  /** What it showed, in a line. */
  result: string
  /** The one number, when the step has one. */
  metric: string
  metricName: string
  /** Hours that were recorded. A key that is missing was not; null — neither was. */
  spent: { human?: number; agent?: number; machine?: number } | null
  /** When it was done, if the record says so apart from when it was logged. */
  happened: { at: string; to: string; note: string } | null
  at: string
  seq: number
  questions: string[]
  tags: string[]
  papers: number
  /** Every record id this step stands for: A20, O20, S21. */
  ids: string[]
  text: string
  /** Set on a step that has not been taken yet: the idea it is planned as. */
  plan?: Idea
}

export interface Model {
  /** What was done, in the order it was done. */
  steps: Step[]
  /** What is planned, hung after the steps (or plans) it follows. In the tree,
   *  not in the timeline: it has not happened. */
  plans: Step[]
  byId: Map<string, Step>
  /** Any record id to the step it is part of. */
  stepOf: Map<string, string>
  children: Map<string, string[]>
  roots: string[]
  /** The line that reached where the project is now. */
  main: Set<string>
  here: string | null
  topics: { tag: string; n: number }[]
  /** Links across the tree: uses, amends, depends. */
  cross: { src: string; dst: string; kind: string }[]
}

const num = (s: string) => Number(s.match(/\d+/)?.[0] ?? 0)
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

function spentOf(a: TrajNode | undefined): Step['spent'] {
  const v = a?.payload?.spent as { human_h?: unknown; agent_h?: unknown; machine_h?: unknown } | undefined
  const hours = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined)
  const human = hours(v?.human_h), agent = hours(v?.agent_h), machine = hours(v?.machine_h)
  return human === undefined && agent === undefined && machine === undefined ? null : { human, agent, machine }
}

function happenedOf(a: TrajNode | undefined): Step['happened'] {
  const h = a?.payload?.happened as { at?: unknown; to?: unknown; note?: unknown } | undefined
  const s = (v: unknown) => (typeof v === 'string' ? v : '')
  return /^20\d\d-\d\d/.test(s(h?.at)) ? { at: s(h?.at), to: s(h?.to), note: s(h?.note) } : null
}

/** Hours as they are said: 0.5 h, 3 h, 120 h. */
export const hrs = (n: number) => `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10} h`

export const spentText = (s: Step['spent']) =>
  s ? [s.human !== undefined && `${hrs(s.human)} human`, s.agent !== undefined && `${hrs(s.agent)} agent`, s.machine !== undefined && `${hrs(s.machine)} machine`]
    .filter(Boolean).join(' · ') : ''

function metricOf(nodes: TrajNode[]): [string, string] {
  for (const n of nodes) {
    const m = n.payload?.primary_metric as { name?: unknown; value?: unknown; unit?: unknown } | string | undefined
    if (!m) continue
    if (typeof m === 'string') return [m, '']
    if (m.value === undefined || m.value === null) continue
    const v = typeof m.value === 'number' ? String(Math.round(m.value * 1000) / 1000) : String(m.value)
    const unit = typeof m.unit === 'string' ? m.unit : ''
    return [`${v}${/^[%/a-z]?$|^[%/]/.test(unit) ? unit : unit && ` ${unit}`}`, typeof m.name === 'string' ? m.name.replace(/_/g, ' ') : '']
  }
  return ['', '']
}

export function buildModel(data: Trajectory, ideas: Idea[] = []): Model {
  const all = data.nodes
  const index = new Map(all.map((n) => [n.node_id, n]))
  const obsOf = new Map<string, TrajNode[]>()
  const statesOf = new Map<string, TrajNode[]>()
  for (const n of all) {
    const into = n.kind === 'observation' ? obsOf : n.kind === 'state' ? statesOf : null
    if (into && n.parent) into.set(n.parent, [...(into.get(n.parent) ?? []), n])
  }

  const steps: Step[] = []
  const stepOf = new Map<string, string>()
  const make = (id: string, action: TrajNode | undefined, obs: TrajNode[], state: TrajNode | undefined, parentRecord: string) => {
    const parts = [action, ...obs, state].filter((n): n is TrajNode => !!n)
    for (const n of parts) stepOf.set(n.node_id, id)
    const last = obs[obs.length - 1]
    const [metric, metricName] = metricOf([...obs].reverse())
    const questions = parts.flatMap((n) => list(n.payload?.open_questions))
    const tags = [...new Set(parts.flatMap((n) => list(n.payload?.tags)))]
    steps.push({
      id, action, obs, state, parent: parentRecord || null,
      outcome: outcomeOf((last ?? action ?? state)?.status ?? ''),
      branch: state?.status === 'dead_end' ? 'abandoned' : state?.status === 'paused' ? 'paused' : '',
      title: (action ?? state)?.title ?? id,
      result: last?.title ?? (action && state ? state.title : ''),
      metric, metricName, spent: spentOf(action), happened: happenedOf(action),
      at: happenedOf(action)?.at ?? (action ?? state)?.created_at ?? '', seq: 0, questions, tags,
      papers: new Set(parts.flatMap((n) => n.paper_ids)).size,
      ids: parts.map((n) => n.node_id),
      text: parts.flatMap((n) => [n.node_id, n.title, n.summary, String(n.payload?.hypothesis ?? '')])
        .concat(questions, tags).join('\n').toLowerCase(),
    })
  }

  for (const n of all) {
    if (n.kind === 'action') {
      const led = [...(statesOf.get(n.node_id) ?? [])].sort((a, b) => num(a.node_id) - num(b.node_id))
      make(n.node_id, n, obsOf.get(n.node_id) ?? [], led[0], n.parent)
      for (const extra of led.slice(1)) make(extra.node_id, undefined, [], extra, n.node_id)
    } else if (n.kind === 'state' && index.get(n.parent)?.kind !== 'action') {
      make(n.node_id, undefined, [], n, n.parent)
    } else if (n.kind === 'observation' && index.get(n.parent)?.kind !== 'action') {
      make(n.node_id, undefined, [n], undefined, n.parent)
    }
  }

  // Records refer to records; from here on, steps refer to steps.
  const byId = new Map(steps.map((s) => [s.id, s]))
  for (const s of steps) {
    const p = s.parent ? stepOf.get(s.parent) ?? null : null
    s.parent = p === s.id ? null : p
  }
  // A file can say anything; a loop must not hang the page that shows it.
  for (const s of steps) {
    const seen = new Set<string>()
    for (let c: Step | undefined = s; c; c = c.parent ? byId.get(c.parent) : undefined) {
      if (seen.has(c.id)) {
        s.parent = null
        break
      }
      seen.add(c.id)
    }
  }
  steps.sort((a, b) => a.at.localeCompare(b.at) || num(a.id) - num(b.id))
  steps.forEach((s, i) => (s.seq = i))

  // The roadmap: plans not yet taken, hung after a step or after another plan.
  // A plan that was committed is a step now, and is drawn as one.
  const pending = new Map(ideas.filter((i) => i.after && !i.promoted_node && i.status !== 'dropped').map((i) => [i.id, i]))
  const promoted = new Map(ideas.filter((i) => i.promoted_node).map((i) => [i.id, i.promoted_node]))
  const anchorOf = (after: string, own: string): string | null => {
    if (stepOf.has(after)) return stepOf.get(after)!
    if (promoted.has(after)) return stepOf.get(promoted.get(after)!) ?? null
    if (pending.has(after) && after !== own) return `plan:${after}`
    return null
  }
  const plans: Step[] = []
  for (const i of pending.values()) {
    const parent = anchorOf(i.after, i.id)
    if (!parent) continue
    const id = `plan:${i.id}`
    stepOf.set(id, id)
    plans.push({
      id, parent, plan: i, obs: [], outcome: 'planned', branch: '', title: i.title,
      result: i.hypothesis || i.expected_signal || '', metric: '', metricName: '', spent: null, happened: null,
      at: i.created_at, seq: steps.length + plans.length, questions: [], tags: i.tags ?? [], papers: i.source_paper_ids?.length ?? 0,
      ids: [], text: [i.title, i.body, i.hypothesis, i.method].join('\n').toLowerCase(),
    })
  }
  // A plan whose anchor is a plan that did not make it in hangs nowhere.
  const placedPlans = new Set(plans.map((p) => p.id))
  for (let changed = true; changed;) {
    changed = false
    for (const p of plans) {
      if (placedPlans.has(p.id) && p.parent?.startsWith('plan:') && !placedPlans.has(p.parent)) {
        placedPlans.delete(p.id)
        changed = true
      }
    }
  }
  const kept = plans.filter((p) => placedPlans.has(p.id))
  for (const p of kept) byId.set(p.id, p)

  const children = new Map<string, string[]>()
  const roots: string[] = []
  for (const s of [...steps, ...kept]) {
    if (s.parent) children.set(s.parent, [...(children.get(s.parent) ?? []), s.id])
    else roots.push(s.id)
  }

  // Did anything live come of it? Asked from the leaves up, so that a failed
  // idea followed only by more failures is still the end of its line.
  const lives = new Map<string, boolean>()
  const live = (id: string): boolean => {
    const known = lives.get(id)
    if (known !== undefined) return known
    // Only what was done counts: a plan hung after a dead end has not revived it.
    const after = (children.get(id) ?? []).filter((c) => !byId.get(c)?.plan).map(live).some(Boolean)
    const step = byId.get(id)!
    if (step.outcome === 'dead' && after) step.outcome = 'ruled'
    const is = step.outcome !== 'dead'
    lives.set(id, is)
    return is
  }
  roots.forEach(live)

  const here = stepOf.get(data.project.current_state) ?? null
  const main = new Set<string>()
  for (let c = here; c; c = byId.get(c)?.parent ?? null) main.add(c)

  const tally = new Map<string, number>()
  for (const s of steps) for (const t of s.tags) tally.set(t, (tally.get(t) ?? 0) + 1)
  const topics = [...tally].map(([tag, n]) => ({ tag, n })).filter((t) => t.n > 1)
    .sort((a, b) => Number(b.tag.startsWith('cat:')) - Number(a.tag.startsWith('cat:')) || b.n - a.n)
    .slice(0, 24)

  const spine = new Set(['executes', 'yields', 'transitions'])
  const seen = new Set<string>()
  const cross = data.edges.flatMap((e) => {
    const src = stepOf.get(e.src), dst = stepOf.get(e.dst)
    const key = `${src}>${dst}`
    // An observation's transition to its state is the spine; a state's
    // transition to an action is a cross-link: it used something from there.
    const link = e.kind === 'transitions' && index.get(e.src)?.kind === 'state' && index.get(e.dst)?.kind === 'action'
    if (!src || !dst || src === dst || (spine.has(e.kind) && !link) || seen.has(key)) return []
    if (byId.get(dst)?.parent === src || byId.get(src)?.parent === dst) return []
    seen.add(key)
    return [{ src, dst, kind: !link ? e.kind : e.note === 'informed by' ? e.note : `uses something from${e.note ? ` — ${e.note}` : ''}` }]
  })

  return { steps, plans: kept, byId, stepOf, children, roots, main, here, topics, cross }
}

// ---------------------------------------------------------------------------
// asking of it

export interface Query {
  outcomes: Set<Outcome>
  words: string
  topic: string
  questions: boolean
  mainOnly: boolean
  range: [number, number] | null
}

export const ANY: Query = { outcomes: new Set(), words: '', topic: '', questions: false, mainOnly: false, range: null }

export const asked = (q: Query) =>
  q.outcomes.size > 0 || !!q.words.trim() || !!q.topic || q.questions || q.mainOnly || !!q.range

export function matching(m: Model, q: Query): Set<string> {
  const words = q.words.toLowerCase().split(/\s+/).filter(Boolean)
  return new Set([...m.steps, ...m.plans].filter((s) =>
    (q.outcomes.size === 0 || q.outcomes.has(s.outcome))
    && words.every((w) => s.text.includes(w))
    && (!q.topic || s.tags.includes(q.topic))
    && (!q.questions || s.questions.length > 0)
    && (!q.mainOnly || m.main.has(s.id))
    && (!q.range || (s.seq >= q.range[0] && s.seq <= q.range[1])),
  ).map((s) => s.id))
}

/** Everything a step came from and everything that came of it. */
export function lineage(m: Model, id: string): Set<string> {
  const out = new Set<string>()
  for (let c: string | null = id; c; c = m.byId.get(c)?.parent ?? null) out.add(c)
  const down = [id]
  while (down.length) {
    const c = down.pop()!
    out.add(c)
    down.push(...(m.children.get(c) ?? []))
  }
  return out
}

export const pathTo = (m: Model, id: string): Step[] => {
  const out: Step[] = []
  for (let c: string | null = id; c; c = m.byId.get(c)?.parent ?? null) out.unshift(m.byId.get(c)!)
  return out
}

// ---------------------------------------------------------------------------
// laying it out

export type Orientation = 'horizontal' | 'vertical'
export const CARD_W = 240
export const CARD_H = 84
/** Width over height of the space a map usually has. */
const WINDOW = 2.4

export interface Placed {
  step: Step
  /** The card's top-left corner. */
  x: number
  y: number
  depth: number
  kids: number
  /** Steps inside this one when it is folded. */
  folded: number
}

export interface Link {
  src: string
  dst: string
  /** Steps between the two that a filter has taken out. */
  skipped: number
}

export interface Layout {
  placed: Placed[]
  at: Map<string, Placed>
  links: Link[]
  width: number
  height: number
}

interface Item {
  id: string
  kids: Item[]
}

/**
 * A tidy tree. With `only`, steps that do not match are taken out and the ones
 * that do are joined to the nearest one above, so a filter makes the map
 * smaller instead of just paler.
 */
export function layout(m: Model, orientation: Orientation, folded: Set<string>, only: Set<string> | null): Layout {
  const keep = (id: string) => !only || only.has(id)
  const skippedOf = new Map<string, number>()
  const inside = new Map<string, number>()

  const grow = (id: string, gap: number): Item[] => {
    const kids = m.children.get(id) ?? []
    if (keep(id)) {
      skippedOf.set(id, gap)
      if (folded.has(id)) {
        inside.set(id, lineage(m, id).size - pathTo(m, id).length)
        return [{ id, kids: [] }]
      }
      return [{ id, kids: kids.flatMap((k) => grow(k, 0)) }]
    }
    return kids.flatMap((k) => grow(k, gap + 1))
  }
  const top: Item = { id: '', kids: m.roots.flatMap((r) => grow(r, 0)) }
  if (top.kids.length === 0) return { placed: [], at: new Map(), links: [], width: CARD_W, height: CARD_H }

  const flat = orientation === 'horizontal'
  const root = tree<Item>()
    .nodeSize(flat ? [CARD_H + 14, CARD_W + 64] : [CARD_W + 18, CARD_H + 46])
    .separation((a, b) => (a.parent === b.parent ? 1 : 1.12))(hierarchy(top, (d) => d.kids))

  const real = root.descendants().filter((d) => d.data.id)
  const pts = real.map((d) => (flat ? { x: d.y, y: d.x } : { x: d.x, y: d.y }))
  const minX = Math.min(...pts.map((p) => p.x)), minY = Math.min(...pts.map((p) => p.y))
  // A search that mostly went straight on is a thread. Let its branches spread
  // until the whole has about the shape of the window it is drawn in.
  const w = Math.max(...pts.map((p) => p.x)) - minX + CARD_W, h = Math.max(...pts.map((p) => p.y)) - minY + CARD_H
  const spread = (want: number, have: number) => Math.min(3.2, Math.max(1, want / have))
  const sx = flat ? 1 : spread(h * WINDOW, w), sy = flat ? spread(w / WINDOW, h) : 1
  const placed = real.map((d, i): Placed => ({
    step: m.byId.get(d.data.id)!, x: (pts[i].x - minX) * sx, y: (pts[i].y - minY) * sy, depth: d.depth - 1,
    kids: (m.children.get(d.data.id) ?? []).length, folded: inside.get(d.data.id) ?? 0,
  }))
  const links = real.filter((d) => d.parent?.data.id)
    .map((d) => ({ src: d.parent!.data.id, dst: d.data.id, skipped: skippedOf.get(d.data.id) ?? 0 }))
  return {
    placed, at: new Map(placed.map((p) => [p.step.id, p])), links,
    width: Math.max(...placed.map((p) => p.x)) + CARD_W,
    height: Math.max(...placed.map((p) => p.y)) + CARD_H,
  }
}

// ---------------------------------------------------------------------------
// words that fit

const wide = /[⺀-鿿가-힯＀-｠]/
const widthOf = (s: string) => [...s].reduce((n, c) => n + (wide.test(c) ? 1.8 : 1), 0)

/** Break text to `max` characters a line, counting CJK as nearly two. */
export function wrapText(text: string, max: number, lines: number): string[] {
  const out: string[] = []
  let cur = ''
  const words = text.split(/\s+/).flatMap((w) => (widthOf(w) > max || wide.test(w) ? w.match(/[\x21-\x7e]+|./gu) ?? [w] : [w]))
  for (const w of words) {
    const gap = cur && !wide.test(w[0]) && !wide.test(cur[cur.length - 1]) ? ' ' : ''
    if (cur && widthOf(cur + gap + w) > max) {
      out.push(cur)
      cur = w
    } else cur += gap + w
  }
  if (cur) out.push(cur)
  const cut = (s: string) => {
    let t = s
    while (t && widthOf(t) > max - 1) t = t.slice(0, -1)
    return `${t.trimEnd()}…`
  }
  const shown = out.slice(0, lines).map((l) => (widthOf(l) > max ? cut(l) : l))
  if (out.length > lines && shown.length) shown[shown.length - 1] = cut(`${shown[shown.length - 1]} ${out[lines]}`)
  return shown
}

/** The record a plan should hang after when it is placed after this step:
 *  where the step left the project, if it says, else its last record. A plan
 *  hangs after a plan by the plan's idea id. */
export const anchorFor = (s: Step): string =>
  s.plan ? s.plan.id : s.state?.node_id ?? s.ids[s.ids.length - 1] ?? s.id
