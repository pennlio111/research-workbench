import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useStore } from './store'
import {
  useLocation, useNavigate, useNavigationType, useSearchParams,
  type Location, type NavigationType,
} from 'react-router-dom'

/**
 * Going back.
 *
 * The rail moves you between features; nothing moved you back out of one. That
 * is fine while a feature is one screen, and it stops being fine the moment a
 * feature has an inside — a paper open in the library, a node picked on the
 * map, a tab deep in the studio. You arrive somewhere three steps down and the
 * only way up is to remember which rail item you came in through, which is
 * exactly the memory a back button exists to spare you.
 *
 * So: the browser model, because it is the one everybody already has. Every
 * step down is a history entry, back is the last step undone, forward is
 * available until you take a different turn. Two things have to be true for
 * that to work, and the second is the one that takes the code:
 *
 *   1. There is a control. `useNav` below, drawn in the top bar.
 *   2. A step down actually *is* a history entry. It is not, by default: the
 *      depth inside a view lives in `useState`, which the history knows
 *      nothing about. `useUrlState` and `useDrill` move that state into the
 *      URL, which is what makes back mean "up one level" rather than "out of
 *      this feature entirely".
 */

/* ------------------------------------------------------------------------ */

/**
 * Where a project lives.
 *
 * A project used to be a setting rather than a place: the rail held a "current
 * project", and the views under it quietly read whatever it was set to. The
 * address said /library whichever project you were in, so a link could not
 * name one, back could not tell two apart, and the page at / — called the
 * portfolio — opened on whichever project happened to be picked.
 *
 * Now every project has an address, and its screens sit under it:
 * /p/<key> is the project's own page, /p/<key>/library its papers, and so on.
 * The address is the source of truth; the store's `projectId` follows it.
 * The old bare paths still work — they forward into the project you were last
 * in — because suggestions, notes and links throughout the app were written
 * against them.
 */
export const SECTIONS = [
  // Ordered by where the work is headed, not by where it started: the frontier
  // first, then the record of what was tried, then the shelf it all draws on.
  { key: '', label: 'Overview', glyph: '◍', icon: 'overview', group: 'work', hint: 'where it stands, and what would help next' },
  { key: 'studio', label: 'Studio', glyph: '◈', icon: 'studio', group: 'work', hint: 'the frontier: brainstorm the next moves and put them on the roadmap' },
  { key: 'discuss', label: 'Discussion', glyph: '⚖', icon: 'discuss', group: 'work', hint: 'beta — sharpen an idea one element at a time, or audit all six' },
  { key: 'trajectory', label: 'Trajectory', glyph: '⌥', icon: 'trajectory', group: 'work', hint: 'what you tried, as a search tree' },
  { key: 'roadmap', label: 'Roadmap', glyph: '★', icon: 'trajectory', group: 'work', hint: 'the road to the north star, as the repo’s .research/roadmap.json has it: done, active, planned, blocked' },
  { key: 'notebook', label: 'Notebook', glyph: '✎', icon: 'notebook', group: 'shelf', hint: 'what you made of what you read' },
  { key: 'library', label: 'Library', glyph: '≡', icon: 'papers', group: 'shelf', hint: 'the papers filed under it' },
  { key: 'notes', label: 'Notes', glyph: '✎', icon: 'notebook', group: 'shelf', hint: 'the notes filed under it — project notes (◎) and paper notes (▤), starred, anchored, tagged and filed like papers' },
  { key: 'papers-map', label: 'Papers map', glyph: '⑂', icon: 'map', group: 'shelf', hint: 'what sits near what, and what grew out of what over time' },
  { key: 'discover', label: 'Discover', glyph: '✦', icon: 'overview', group: 'work', hint: 'new papers near this project, weekly — keep or dismiss each' },
  { key: 'concepts', label: 'Concept map', glyph: '⬡', icon: 'concepts', group: 'shelf', hint: 'its papers, arranged around the concepts you labelled' },
  { key: 'settings', label: 'Settings', glyph: '⚙', icon: 'settings', group: 'meta', hint: 'how this project is set up: name, README, repo, Discover' },
  { key: 'concept-bank', label: 'Concept bank', glyph: '◆', icon: 'concepts', group: 'shelf', hint: 'every concept you labelled, and the papers it points to' },
] as const

export type SectionKey = (typeof SECTIONS)[number]['key']

/**
 * A project's screens, grouped by the step of the work they serve, in the
 * order it is done: read the papers, think about them, make something of it,
 * track where it stands. Four tabs instead of nine; each opens on the screen
 * you last used in it, the rest a row below.
 */
export const STAGES: { key: string; label: string; icon: string; sections: SectionKey[]; hint: string }[] = [
  { key: 'track', label: 'Track', icon: 'overview', sections: ['', 'roadmap', 'trajectory', 'discover'], hint: 'Where the project stands, the road ahead, what was tried, and what is new near it' },
  { key: 'read', label: 'Read', icon: 'papers', sections: ['library', 'notes', 'papers-map'], hint: 'The papers, your own notes, and the map' },
  { key: 'think', label: 'Think', icon: 'notebook', sections: ['notebook', 'concept-bank', 'concepts'], hint: 'What you made of them: your notes, and the ideas they share' },
  { key: 'make', label: 'Make', icon: 'studio', sections: ['studio', 'discuss'], hint: 'Brainstorm the next move, and sharpen it' },
]

export const stageOf = (section: string) => STAGES.find((s) => s.sections.includes(sectionOf(section).key)) ?? STAGES[0]

/** Paths that are older names for a section. */
const ALIAS: Record<string, SectionKey> = { lineage: 'papers-map', clusters: 'papers-map', log: 'trajectory' }

export const sectionOf = (key: string) =>
  SECTIONS.find((s) => s.key === (ALIAS[key] ?? key)) ?? SECTIONS[0]

/** The address of a project, or of one of its sections. Keyed by the
 *  project's slug, which is what reads well in a link; ids work too. */
export const projectPath = (p: { key?: string; id: string }, section = '') =>
  `/p/${encodeURIComponent(p.key || p.id)}${section ? `/${section}` : ''}`

/**
 * A bare section address, read as "that screen in this project".
 *
 * The server writes its suggestions against the old addresses — `/library`,
 * `/lineage`, `/trajectory` — and one of those is no longer an alias:
 * `/library` is now the whole library, every project's papers. Followed as
 * written, "1 paper captured" on a project's page opened all 160. Anything
 * that is not a section (a paper, settings, the activity log) passes through.
 */
const SECTION_PATHS = new Set(['library', 'papers-map', 'lineage', 'clusters', 'concepts', 'notebook', 'trajectory', 'log', 'studio', 'project'])

export function inProject(route: string, p: { key?: string; id: string }): string {
  const m = /^\/([^/?#]+)\/?(\?.*)?$/.exec(route)
  if (!m || !SECTION_PATHS.has(m[1])) return route
  const section = m[1] === 'project' ? '' : sectionOf(m[1]).key
  return `${projectPath(p, section)}${m[2] ?? ''}`
}

/** Which project, and which of its sections, a path is inside — if any. */
export function projectAt(path: string): { ref: string; section: string } | null {
  const m = /^\/p\/([^/]+)(?:\/([^/?]+))?/.exec(path)
  return m ? { ref: decodeURIComponent(m[1]), section: m[2] ?? '' } : null
}

/** A project named in a URL, by slug or by id. */
export function findProject<P extends { key: string; id: string }>(projects: P[], ref: string): P | undefined {
  return projects.find((p) => p.key === ref) ?? projects.find((p) => p.id === ref)
}

/* ------------------------------------------------------------------------ */

type Entry = { key: string; path: string }

/* Indexed by the history position react-router keeps in `history.state.idx`,
   so the array is the browser's own stack rather than a guess at it. Holes are
   possible — a tab opened straight onto a deep link lands at idx 5 with
   nothing recorded below it — and the readers all tolerate them. */
const trail: Entry[] = []
let cursor = 0
let version = 0

/** Titles a view has claimed for its own URL, e.g. the paper open in the
 *  reader. Keyed by path, because that is what survives a round trip. */
const named = new Map<string, string>()

const subs = new Set<() => void>()
const publish = () => {
  version++
  persist()
  subs.forEach((f) => f())
}
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => void subs.delete(f)
}

/**
 * The trail outlives the page.
 *
 * A reload does not empty the browser's history, so it must not empty ours.
 * It used to: the module reloaded with an empty trail while the browser was
 * still sitting at entry five, and the arrows went blind — nothing ahead, and
 * nothing named behind. `sessionStorage` is the one store whose lifetime is
 * the thing we are mirroring: this tab, this history, gone when it closes.
 *
 * Everything here is best-effort. A trail we cannot read back is a poorer
 * tooltip, not a broken button, so nothing in this file throws over it.
 */
const STORE = 'wb.nav.trail.1'

const persist = () => {
  try {
    sessionStorage.setItem(STORE, JSON.stringify({ trail, cursor, named: [...named] }))
  } catch {
    /* full, or a browser that refuses to keep anything. Carry on. */
  }
}

const restore = () => {
  try {
    const raw = sessionStorage.getItem(STORE)
    if (!raw) return
    const saved = JSON.parse(raw) as {
      trail?: (Entry | null)[]
      cursor?: number
      named?: [string, string][]
    }
    if (!Array.isArray(saved.trail)) return
    /* Length first, then the entries that were really there: the holes have
       to survive the round trip as holes, and JSON writes them as nulls. */
    trail.length = saved.trail.length
    saved.trail.forEach((e, i) => {
      if (e) trail[i] = e
    })
    cursor = typeof saved.cursor === 'number' ? saved.cursor : 0
    saved.named?.forEach(([path, title]) => named.set(path, title))
  } catch {
    /* a shape from an older build, most likely. Start over rather than crash
       the shell on the way up. */
    trail.length = 0
    cursor = 0
  }
}

restore()

const BASE: [string, string][] = [
  ['/library', 'All papers'],
  ['/search', 'Search'],
  ['/reading-time', 'Reading time'],
  ['/settings', 'Settings'],
]

/** What the query string adds, if it is worth a word. The point is a tooltip
 *  that says where back goes, so one word beats an accurate description. */
function detail(search: string): string {
  const p = new URLSearchParams(search)
  const q = p.get('q')
  if (q) return `“${q.length > 24 ? `${q.slice(0, 24)}…` : q}”`
  for (const k of ['tab', 'view', 'mode', 'kind']) {
    const v = p.get(k)
    if (v) return v
  }
  for (const k of ['paper', 'node', 'cluster', 'concept', 'idea']) if (p.get(k)) return 'detail'
  return ''
}

/** Read off the stored path, not stored alongside it: a title claimed after
 *  the visit was recorded should still show up in the tooltip. */
function labelFor(full: string): string {
  const [path, search] = full.split('?')
  const claimed = named.get(path)
  const inside = projectAt(path)
  let base: string
  if (claimed) base = claimed
  else if (path === '/') base = 'Home'
  else if (path.startsWith('/paper/')) base = 'Paper'
  else if (inside) {
    const p = findProject(useStore.getState().projects, inside.ref)
    base = `${p?.name ?? 'Project'} · ${sectionOf(inside.section).label}`
  } else base = BASE.find(([p]) => path === p)?.[1] ?? 'Workbench'
  const more = detail(search ?? '')
  return more ? `${base} · ${more}` : base
}

/** The index the router keeps alongside its own history entries. Absent only
 *  before the first navigation, when 0 is right anyway. */
const posOf = (): number => (window.history.state?.idx as number) ?? 0

/**
 * One visit, filed at the position the browser gave it.
 *
 * Which of the three things just happened is not something to infer from the
 * entry we find sitting in that slot — an unrecorded slot looks exactly like a
 * push, and reading it as one was the bug: press back after a reload and the
 * page you came from was struck off the trail, so forward went dark with the
 * entry still sitting there in the browser. The router knows which it was, so
 * ask it. Only a push unmakes the future.
 */
function record(loc: Location, how: NavigationType) {
  const idx = posOf()

  /* A push drops everything above it from the browser's stack, so it drops
     from ours. Back, forward and replace all leave what is ahead standing —
     which is the whole point of forward. */
  if (how === 'PUSH') trail.length = idx

  trail[idx] = { key: loc.key, path: loc.pathname + loc.search }
  cursor = idx
  publish()
}

/** Let a view put its own name on the URL it is showing — the reader knows the
 *  paper's title, the trail otherwise only knows it is "a paper". */
export function useNavLabel(title: string | null | undefined) {
  const path = useLocation().pathname
  useEffect(() => {
    if (!title) return
    const short = title.length > 40 ? `${title.slice(0, 40)}…` : title
    if (named.get(path) === short) return
    named.set(path, short)
    publish()
  }, [path, title])
}

export interface Nav {
  canBack: boolean
  canFwd: boolean
  backLabel: string
  fwdLabel: string
  /** The title a view claimed for the page you are on, if any. */
  hereLabel: string
  back: () => void
  fwd: () => void
}

/**
 * The back/forward pair, and the state of the trail behind them.
 *
 * Called once, in the shell. It records as a side effect of being mounted,
 * which is why it wants to live somewhere that never unmounts.
 */
export function useNav(): Nav {
  const location = useLocation()
  const how = useNavigationType()
  const navigate = useNavigate()

  useSyncExternalStore(subscribe, () => version)

  useEffect(() => {
    record(location, how)
  }, [location, how])

  const canBack = cursor > 0
  const canFwd = cursor < trail.length - 1

  return {
    canBack,
    canFwd,
    backLabel: trail[cursor - 1] ? labelFor(trail[cursor - 1].path) : 'Back',
    fwdLabel: trail[cursor + 1] ? labelFor(trail[cursor + 1].path) : 'Forward',
    hereLabel: named.get(location.pathname) ?? '',
    back: useCallback(() => {
      if (posOf() > 0) navigate(-1)
    }, [navigate]),
    fwd: useCallback(() => {
      if (posOf() < trail.length - 1) navigate(1)
    }, [navigate]),
  }
}

/* ------------------------------------------------------------------------ */

/**
 * When a view has a smaller step to offer.
 *
 * ⌘[ means "one step back", and inside the reader the honest answer to that is
 * not "leave the paper" — follow a citation down the page and back should put
 * you at the sentence you left. Both handlers listen on the window, so both
 * used to fire: the reader jumped you home and the shell then threw the paper
 * away underneath it, which made the shortcut useless in the one view that had
 * the most use for it.
 *
 * So a view can claim the keys, one direction at a time, for as long as it has
 * somewhere of its own to go. The shell's shortcut stands down while a claim
 * holds. The arrows in the top bar do not stand down — they are the app's own
 * control, and the view's back sits on the page a few inches away from them.
 */
const claimed = { back: false, fwd: false }

export const stepClaimed = (dir: 'back' | 'fwd'): boolean => claimed[dir]

export function useStepClaim(has: { back: boolean; fwd: boolean }) {
  useEffect(() => {
    claimed.back = has.back
    claimed.fwd = has.fwd
    /* Leaving the view gives the keys straight back, whatever it was holding
       when it went. */
    return () => {
      claimed.back = false
      claimed.fwd = false
    }
  }, [has.back, has.fwd])
}

/* ------------------------------------------------------------------------ */

const withParam = (params: URLSearchParams, key: string, value: string) => {
  const next = new URLSearchParams(params)
  if (value) next.set(key, value)
  else next.delete(key)
  return next
}

/**
 * `useState`, but the value lives in the URL and every change is a step you
 * can take back.
 *
 * For the choices that are really pages — which tab of the studio, which of
 * the two maps. Switching one is a move worth undoing, so it pushes; the
 * default value is left out of the URL so the plain path stays the plain path.
 */
export function useUrlState<T extends string>(key: string, fallback: T): [T, (next: T, replace?: boolean) => void] {
  const [params, setParams] = useSearchParams()
  const value = (params.get(key) as T | null) ?? fallback

  const set = useCallback(
    (next: T, replace = false) => {
      setParams((prev) => withParam(prev, key, next === fallback ? '' : next), { replace })
    },
    [key, fallback, setParams],
  )

  return [value, set]
}

/**
 * The other shape depth comes in: something is open, or nothing is.
 *
 * A row picked in the library, a node picked on the map. Opening is a step
 * down — it pushes, so back closes it. Picking a *different* one is a step
 * sideways at the same depth, so it replaces: ten rows read one after another
 * should still be one press of back to get out of the inspector, not ten.
 *
 * Closing pops rather than pushes, when the entry we are standing on is the
 * one the opening made. Otherwise closing would leave a dead forward entry
 * pointing back into the thing you just shut.
 */
export function useDrill(key: string): [string, (next: string, opts?: { replace?: boolean }) => void] {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const value = params.get(key) ?? ''
  const mine = (location.state as { drill?: string } | null)?.drill === key

  const set = useCallback(
    (next: string, opts?: { replace?: boolean }) => {
      if (next === value) return
      if (!next) {
        /* `replace` is for a close nobody asked for — the view clearing itself
           because its context changed. Going back from that would be going
           back from something the reader never did. */
        if (mine && !opts?.replace) navigate(-1)
        else setParams((prev) => withParam(prev, key, ''), { replace: true })
        return
      }
      setParams((prev) => withParam(prev, key, next), {
        replace: opts?.replace ?? Boolean(value),
        /* Only an opening makes the entry ours. Stepping sideways from something
           a link opened leaves it the link's: marked as ours, closing would go
           back past the link, to a different screen or out of the app. */
        state: value ? location.state : { ...(location.state as object | null), drill: key },
      })
    },
    [key, value, mine, location.state, navigate, setParams],
  )

  return [value, set]
}

/** The same, for a value a view models as `string | null`. */
export function useDrillId(
  key: string,
): [string | null, (next: string | null, opts?: { replace?: boolean }) => void] {
  const [value, set] = useDrill(key)
  return [
    value || null,
    useCallback((next: string | null, opts?: { replace?: boolean }) => set(next ?? '', opts), [set]),
  ]
}
