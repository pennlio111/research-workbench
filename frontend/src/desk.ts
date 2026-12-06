import { useSyncExternalStore } from 'react'
import { plainTitle } from './plainTitle'

/**
 * The tabs: the app's working canvas.
 *
 * Research happens across several things at once — a paper being read, the
 * project's papers map beside it, another project's trajectory — and moving
 * between them used to mean navigating away and back. Each of those is a tab,
 * as in a browser, so switching is one click (or ⌥] / ⌥[) and nothing is lost.
 *
 * A tab is *about* something, and that decides which tab a page belongs to:
 *
 *   paper:<id>     one paper — the reader, in either edition
 *   project:<ref>  one project — whichever of its screens you were last on
 *   home           everything not inside a project or a paper
 *
 * So the tabs are never opened by hand: going to a page opens the tab it
 * belongs to, or brings that tab forward and moves it to the page. Reading a
 * paper and clicking "Project A → Papers map" brings up the Project A tab and leaves the
 * paper where it was. Kept in the order opened, like a browser, so ⌥2 always
 * means the same tab; what was visited last is kept apart for ⌥`.
 *
 * Persisted in localStorage, so the desk is still set out tomorrow.
 */

export type TabKind = 'paper' | 'note' | 'project' | 'home'
export type Tab = { key: string; kind: TabKind; path: string; title: string; sub?: string
  /** Pinned: never dropped from the bar, and the window showing it is locked —
   *  found pages open elsewhere, so it keeps its window (and its colour). */
  pinned?: boolean
  /** For a paper or note: the page it was opened from, where closing it (or
   *  deleting the note) goes back to — the list you were working through,
   *  not whichever tab happens to sit beside it. */
  from?: string }

const KEY = 'workbench.tabs'
const OLD_KEY = 'workbench.rail.desk'
const RECENT = 'workbench.tabs.recent'
/** Past this, the tab left longest is closed to make room. */
export const DESK_MAX = 12

const read = <T,>(key: string, fallback: T): T => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null')
    return v ?? fallback
  } catch {
    return fallback
  }
}
const write = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* a forgotten desk is not worth failing over */
  }
}

/** Which tab a path belongs to. */
export function tabFor(path: string): { key: string; kind: TabKind } {
  const paper = /^\/paper\/([^/?#]+)/.exec(path)
  if (paper) return { key: `paper:${decodeURIComponent(paper[1])}`, kind: 'paper' }
  const note = /^\/note\/([^/?#]+)/.exec(path)
  if (note) return { key: `note:${decodeURIComponent(note[1])}`, kind: 'note' }
  const project = /^\/p\/([^/?#]+)/.exec(path)
  if (project) return { key: `project:${decodeURIComponent(project[1])}`, kind: 'project' }
  return { key: 'home', kind: 'home' }
}

function load(): Tab[] {
  const now = read<Tab[] | null>(KEY, null)
  if (Array.isArray(now)) return now.filter((t) => t && typeof t.key === 'string' && typeof t.path === 'string')
  // The papers-only desk this replaced: each becomes a paper tab.
  const old = read<{ id: string; title: string }[]>(OLD_KEY, [])
  return (Array.isArray(old) ? old : []).filter((x) => x && typeof x.id === 'string')
    .map((x) => ({ key: `paper:${x.id}`, kind: 'paper' as const, path: `/paper/${x.id}`, title: x.title || 'Paper' }))
}

/**
 * Zones, left to right: the app's own pages (one tab, Home, always there and
 * always first), then projects, then papers and notes. A tab stays in its
 * zone; pinned tabs lead their own zone; otherwise a zone keeps the order its
 * tabs were opened in (or dragged into). A zone with no tabs takes no room.
 */
export const zoneOf = (t: Pick<Tab, 'kind'>): number => (t.kind === 'home' ? 0 : t.kind === 'project' ? 1 : 2)
const HOME_TAB: Tab = { key: 'home', kind: 'home', path: '/', title: 'Home' }
/** Only papers and notes pin. Home and a project are places you move about
 *  in, and a pin locks its window — which would lock you out of them. */
export const pinnable = (t: Pick<Tab, 'kind'>) => t.kind === 'paper' || t.kind === 'note'
function arrange(list: Tab[]): Tab[] {
  const withHome = (list.some((t) => t.key === 'home') ? list : [HOME_TAB, ...list])
    .map((t) => (t.pinned && !pinnable(t) ? { ...t, pinned: false } : t))
  // Stable: within a zone and a pin state, the existing order stands.
  return [...withHome].sort((a, b) => zoneOf(a) - zoneOf(b) || Number(!!b.pinned) - Number(!!a.pinned))
}

let tabs: Tab[] = arrange(load().slice(0, DESK_MAX).map((t) => ({ ...t, title: plainTitle(t.title) })))
/** Keys, most recently visited first. */
let recent: string[] = read<string[]>(RECENT, []).filter((k) => tabs.some((t) => t.key === k))
/** The tab of the page in window 1 (the address). */
let mainKey = ''
/** The page in window 1, for the next tab to remember as where it came from. */
let mainPath = ''
const LAST_PROJECT = 'workbench.tabs.lastProject'
/** The project you were last in: where closing the last tab goes back to. */
let lastProject = read<string>(LAST_PROJECT, '')
const listeners = new Set<() => void>()
const publish = () => {
  tabs = arrange(tabs)
  write(KEY, tabs)
  write(RECENT, recent)
  listeners.forEach((l) => l())
}

/**
 * A page to go back to, without the one-shot asks in its address: the
 * Notebook's `?t=<note>` opens that note, and `?write=1` the composer, so
 * going back to either would open the note just closed (or a blank note) again.
 */
function backTo(path: string): string {
  const q = path.indexOf('?')
  if (q < 0) return path
  const params = new URLSearchParams(path.slice(q + 1))
  for (const k of ['t', 'write', 'under']) params.delete(k)
  const rest = params.toString()
  return path.slice(0, q) + (rest ? `?${rest}` : '')
}

/** The page being shown: open its tab if there is none, move the tab to this
 *  page, keep its name current, and mark it visited. */
export function visit(path: string, title: string, sub = '') {
  // `/notebook?t=<note>` only passes you on to the note: not a page you were
  // on, so it is neither a tab's place nor where the note came from.
  if (/^\/(?:p\/[^/?#]+\/)?notebook\?(?:.*&)?t=/.test(path)) return
  title = plainTitle(title)
  const { key, kind } = tabFor(path)
  const opener = mainPath && tabFor(mainPath).key !== key ? backTo(mainPath) : ''
  mainKey = key
  mainPath = path
  const proj = /^\/p\/([^/?#]+)/.exec(path)
  if (proj && proj[1] !== lastProject) {
    lastProject = proj[1]
    write(LAST_PROJECT, lastProject)
  }
  const had = tabs.find((t) => t.key === key)
  const next: Tab = { key, kind, path: backTo(path), title: title || had?.title || (kind === 'home' ? 'Home' : kind === 'paper' ? 'Paper' : kind === 'note' ? 'Note' : 'Project'), sub,
    ...(had?.pinned ? { pinned: true } : {}),
    // Set when the tab opens, and kept while you move about inside it.
    ...((had ? had.from : (kind === 'paper' || kind === 'note') && opener) ? { from: had ? had.from : opener } : {}) }
  if (had) {
    if (had.path === next.path && had.title === next.title && had.sub === next.sub && had.from === next.from && recent[0] === key) return
    tabs = tabs.map((t) => (t.key === key ? next : t))
  } else {
    tabs = trim([...tabs, next], key)
  }
  recent = [key, ...recent.filter((r) => r !== key && tabs.some((t) => t.key === r))]
  publish()
}

/** Past DESK_MAX, drop the tab visited longest ago — never `keep`, and never
 *  one on screen in a window: a page you are looking at keeps its tab. */
function trim(list: Tab[], keep: string): Tab[] {
  const onScreen = new Set(['home', keep, mainKey, ...(split?.panes ?? []).map((p) => tabFor(p.path).key),
    ...list.filter((t) => t.pinned).map((t) => t.key)])
  while (list.length > DESK_MAX) {
    const free = list.filter((t) => !onScreen.has(t.key))
    if (!free.length) break
    // Papers and notes make room before projects do: there are many more of
    // them, and a project tab is where you go back to.
    const pool = free.some((t) => zoneOf(t) === 2) ? free.filter((t) => zoneOf(t) === 2) : free
    const stale = [...recent].reverse().find((r) => pool.some((t) => t.key === r)) ?? pool[0].key
    list = list.filter((t) => t.key !== stale)
  }
  return list
}

/** Close a tab. Returns the tab to show instead when the closed one was in
 *  front: its right-hand neighbour, else its left — as a browser does. */
export function close(key: string): Tab | null {
  const i = tabs.findIndex((t) => t.key === key)
  // Home is the first tab for good: the way back to every app-level page.
  if (i < 0 || key === 'home') return null
  const next = tabs[i + 1] ?? tabs[i - 1] ?? null
  tabs = tabs.filter((t) => t.key !== key)
  recent = recent.filter((r) => r !== key)
  publish()
  return next
}

/** Move a tab to another place in the strip — within its own zone and pin
 *  state; a drop past either end of that stretch lands at the end of it. */
export function move(key: string, to: number) {
  const from = tabs.findIndex((t) => t.key === key)
  if (from < 0) return
  const target = tabs[to]
  if (!target || zoneOf(target) !== zoneOf(tabs[from]) || !!target.pinned !== !!tabs[from].pinned) return
  const next = [...tabs]
  const [t] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(to, next.length)), 0, t)
  tabs = next
  publish()
}

/** The tab `step` places from `key`, wrapping round. */
export const neighbour = (key: string, step: number): Tab | null => {
  if (!tabs.length) return null
  const i = tabs.findIndex((t) => t.key === key)
  return tabs[(((i < 0 ? 0 : i) + step) % tabs.length + tabs.length) % tabs.length]
}

/** The tab visited before this one. */
export const previous = (key: string): Tab | null => {
  const other = recent.find((r) => r !== key)
  return tabs.find((t) => t.key === other) ?? null
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
export const useDesk = (): Tab[] => useSyncExternalStore(subscribe, () => tabs)
export const deskTabs = () => tabs

/** Pin a tab, or unpin it. */
export function togglePin(key: string) {
  const t = tabs.find((x) => x.key === key)
  if (!t) return
  if (!pinnable(t)) return
  // Pinned, it goes after the tabs pinned before it in its zone; unpinned, it
  // joins its zone's others right after the pinned ones — so the pinned order
  // never shifts. (`arrange` puts each zone back together.)
  const rest = tabs.filter((x) => x.key !== key)
  const pinned = rest.filter((x) => x.pinned)
  tabs = [...pinned, { ...t, pinned: !t.pinned }, ...rest.filter((x) => !x.pinned)]
  publish()
}
const pinnedKey = (key: string) => tabs.some((t) => t.key === key && t.pinned)
/** Whether a window (0 = window 1) shows a pinned tab, and so is not to be
 *  replaced by a page opened from elsewhere. */
export function windowLocked(w: number): boolean {
  if (w === 0) return pinnedKey(mainKey)
  const p = split?.panes.find((x) => x.id === w)
  return !!p && pinnedKey(tabFor(p.path).key)
}

/* ------------------------------------------------------------------------
 * Two pages at once.
 *
 * The page you are on fills the main pane; a split holds a second page — any
 * tab, paper, note or project screen — beside it (side by side) or under it
 * (stacked). The second page is the real page, shown bare in a frame (see
 * `BareShell`), so everything works in it as it does in the main pane.
 * ------------------------------------------------------------------------ */

export type SplitDir = 'row' | 'col'
/** One more window beside the main page: what it shows, and its own id so
 *  its frame is kept while links are followed inside it. */
export type Pane = { id: number; path: string; title: string; kind: TabKind }
export type Split = { dir: SplitDir; panes: Pane[] }
/** Each window's colour, 1 to 4 — on its tab and along its edge, so the two
 *  are matched at a glance. */
export const VIEW_COLORS = ['#4d7fd6', '#c8902f', '#3c9f68', '#c25a8c']
export const viewColor = (n: number) => VIEW_COLORS[(n - 1) % VIEW_COLORS.length]
/** Past this many extra windows, a new one takes the last one's place. */
export const MAX_PANES = 2  // three windows in all
const SPLIT = 'workbench.views'
let split: Split | null = (() => {
  const v = read<Split | null>(SPLIT, null)
  return v && Array.isArray(v.panes) && v.panes.length ? v : null
})()
let paneSeq = Math.max(0, ...(split?.panes ?? []).map((p) => p.id))
const splitChanged = () => {
  write(SPLIT, split)
  listeners.forEach((l) => l())
}

/** Open a page in another window, beside (or under) the main page — only
 *  when asked for on purpose (`again`): ⧉ compare, or ⌘-click on a tab.
 *  Without it, the page opens as a tab, as a browser's links do. */
export function openSplit(path: string, title: string, dir?: SplitDir, again = false) {
  // Asked from inside one of the windows: it is the main window that opens it.
  if (typeof window !== 'undefined' && window.self !== window.top) {
    const top = window.top as unknown as { wbOpenSplit?: typeof openSplit }
    try {
      top.wbOpenSplit?.(path, title, dir, again)
    } catch {
      /* not our window */
    }
    return
  }
  // A tab on screen already is pointed at, not opened twice — unless asked
  // for on purpose (the reader's "this paper again", to hold two places).
  const showing = windowsOf(tabFor(path).key)
  if (showing.length && !again) {
    if (showing[0] !== 0) flashPane(showing[0])
    setActiveView(showing[0])
    return
  }
  // Another page is another tab, as in a browser: a window beside is only
  // ever this page again, to read it in two places at once.
  if (!again) {
    intoActive(path, title, (to) => { window.location.hash = `#${to}` })
    return
  }
  const pane: Pane = { id: ++paneSeq, path, title: title || 'Page', kind: tabFor(path).kind }
  // A page in a window is an open page: it has its tab, like any other. A
  // second window onto the same tab leaves the tab's name as it was.
  keepTab(path, again && tabs.some((t) => t.key === tabFor(path).key) ? '' : pane.title)
  const panes = [...(split?.panes ?? [])]
  if (panes.length >= MAX_PANES) {
    // Full: the last window not pinned makes room.
    const free = [...panes].reverse().find((p) => !pinnedKey(tabFor(p.path).key))
    if (!free) return
    panes.splice(panes.indexOf(free), 1)
  }
  split = { dir: dir ?? split?.dir ?? 'row', panes: [...panes, pane] }
  splitChanged()
}
export function patchPane(id: number, patch: Partial<Omit<Pane, 'id'>>) {
  if (!split) return
  if (patch.path) keepTab(patch.path, patch.title ?? split.panes.find((p) => p.id === id)?.title ?? '')
  split = { ...split, panes: split.panes.map((p) => (p.id === id ? { ...p, ...patch } : p)) }
  splitChanged()
}
export function closePane(id: number) {
  if (!split) return
  if (active === id) active = null
  const panes = split.panes.filter((p) => p.id !== id)
  split = panes.length ? { ...split, panes } : null
  splitChanged()
}
/** Back to one window: every window beside the main page closes. Their tabs
 *  stay in the bar. */
export function closeAllPanes() {
  if (!split) return
  active = null
  split = null
  splitChanged()
}
/** Move a window one place along the row (or column). */
export function movePane(id: number, step: -1 | 1) {
  if (!split) return
  const i = split.panes.findIndex((p) => p.id === id)
  const j = i + step
  if (i < 0 || j < 0 || j >= split.panes.length) return
  const panes = [...split.panes]
  ;[panes[i], panes[j]] = [panes[j], panes[i]]
  split = { ...split, panes }
  splitChanged()
}
export function setSplitDir(dir: SplitDir) {
  if (!split) return
  split = { ...split, dir }
  splitChanged()
}
export const useSplit = (): Split | null => useSyncExternalStore(subscribe, () => split)

/**
 * The window that is active — the one you last clicked into: 0 for window 1
 * (the page the address holds), a pane's id for the others, null for none.
 * A tab clicked while one is active is shown in it; with none active, it opens
 * a new window (up to three in all).
 */
let active: number | null = null
/** Windows in the order they were last active, most recent first (0 = window 1). */
let used: number[] = [0]
export function setActiveView(v: number | null) {
  if (typeof window !== 'undefined' && window.self !== window.top) return
  if (v !== null) used = [v, ...used.filter((x) => x !== v)]
  if (active === v) return
  active = v
  listeners.forEach((l) => l())
}

/**
 * Open a page found by searching (⌘K, ⌘F, a search result) without losing the
 * one you are reading.
 *
 * One window: it opens there, as a link does. With windows open, the page you
 * are on stays put: already on screen, its window is pointed at; under three
 * windows, it gets a new one; at three, it takes over the window used longest
 * ago — whose page keeps its tab, one click away.
 */
export function openPage(path: string, title: string, navigate: (to: string) => void): boolean {
  // On screen already: point at its window.
  const on = windowsOf(tabFor(path).key)
  if (on.length) {
    if (on[0] !== 0) flashPane(on[0])
    if (split) setActiveView(on[0])
    return true
  }
  return intoActive(path, title, navigate)
}

/**
 * Show a page in the active window — the one you last clicked into (blue,
 * yellow, green…), window 1 when none is or with one window. A pinned window
 * keeps its page: the next window not pinned takes it. False when every
 * window is pinned.
 */
function intoActive(path: string, title: string, navigate: (to: string) => void): boolean {
  const order = split ? [active ?? 0, 0, ...split.panes.map((p) => p.id)] : [0]
  // Every window pinned: a page you asked for still opens, in the active
  // window — a pin keeps pages found elsewhere out, it never locks you out.
  const into = order.find((w) => !windowLocked(w)) ?? (split ? active ?? 0 : 0)
  if (into === 0) navigate(path)
  else {
    patchPane(into, { path, title: title || 'Page', kind: tabFor(path).kind })
    flashPane(into)
  }
  if (split) setActiveView(into)
  return true
}
export const useActiveView = (): number | null => useSyncExternalStore(subscribe, () => (split ? active : null))

/** Open (or rename) the tab for a page without making it the one in front —
 *  what a window needs: its page listed with the others, the main page kept. */
function keepTab(path: string, title: string) {
  const { key, kind } = tabFor(path)
  if (kind === 'home') return
  const had = tabs.find((t) => t.key === key)
  const t: Tab = { key, kind, path, title: plainTitle(title) || had?.title || 'Page', sub: had?.sub, ...(had?.pinned ? { pinned: true } : {}) }
  // A page put in a window is one you are using: it counts as visited.
  recent = [key, ...recent.filter((r) => r !== key)]
  tabs = had ? tabs.map((x) => (x.key === key ? t : x)) : trim([...tabs, t], key)
  publish()
}

/** Every window showing a tab: 0 for window 1, a pane's id for the others. */
export function windowsOf(key: string): number[] {
  return [...(mainKey === key ? [0] : []), ...(split?.panes ?? []).filter((p) => tabFor(p.path).key === key).map((p) => p.id)]
}

/** A paper or note to go back to is still open; a page of the app always is. */
function cameFromOpen(from: string): boolean {
  const { key, kind } = tabFor(from)
  return !(kind === 'paper' || kind === 'note') || tabs.some((t) => t.key === key)
}

/**
 * Close a tab, as a browser does with split views:
 *
 * - every window showing it closes with it;
 * - if window 1 showed it, the next window moves up into its place; with no
 *   other window, the neighbouring tab takes over — or Home, with none left.
 *
 * So a window never goes on showing a page whose tab is gone.
 */
export function closeTab(key: string, navigate: (to: string) => void) {
  for (const id of windowsOf(key).filter((w) => w !== 0)) closePane(id)
  const inMain = mainKey === key
  const had = tabs.find((t) => t.key === key)?.from
  const from = had ? backTo(had) : undefined
  const next = close(key)
  if (!inMain) return
  const up = split?.panes[0]
  if (up) {
    closePane(up.id)
    navigate(up.path)
  } else if (from && tabFor(from).key !== key && cameFromOpen(from)) {
    // A paper or note goes back to the page it was opened from.
    navigate(from)
  } else {
    // The last tab closed: back to the project you were in, else Home.
    navigate(next ? backTo(next.path) : lastProject ? `/p/${lastProject}` : '/')
  }
}

/**
 * Bring a tab to the front, as clicking it in a browser does: on screen
 * already, its window is pointed at; otherwise it is shown in the active
 * window (window 1 when none is), unless that window is pinned — then it
 * goes where openPage puts a page. New windows come only from the split
 * button or ⌘-click.
 */
export function showTab(t: Tab, navigate: (to: string) => void): boolean {
  const on = windowsOf(t.key)
  if (on.length) {
    if (on[0] !== 0) flashPane(on[0])
    setActiveView(split ? on[0] : null)
    return true
  }
  return intoActive(backTo(t.path), t.title, navigate)
}

/** Point at a window: it flashes, so you can find it among the others. */
export const flashPane = (id: number) => window.dispatchEvent(new CustomEvent('wb-flash-pane', { detail: id }))
export const splitNow = (): Split | null => split

// The main window answers a window's request to open one (see openSplit).
if (typeof window !== 'undefined' && window.self === window.top) {
  ;(window as unknown as { wbOpenSplit?: typeof openSplit }).wbOpenSplit = openSplit
}
