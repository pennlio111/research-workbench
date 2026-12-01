import { Fragment, useEffect, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { findProject, projectAt, projectPath, sectionOf, stepClaimed, useNav } from '../nav'
import { attend, startTracking } from '../track'
import { isTyping, textOwnsChord } from '../keys'
import { useNarrow } from '../viewport'
import { useDrawer } from './useDrawer'
import { useStore } from '../store'
import Capture from './Capture'
import WorkingSet from './WorkingSet'
import ModelStatus from './ModelStatus'
import Mentions from './Mentions'
import Palette from './Palette'
import Grep from './Grep'
import { isPaperDrag, movePapers, PAPER_MIME } from './membership'
import { fmtTokens, fmtUsd } from './Spend'
import { Toasts } from './ui'
import Icon from './Icon'
import { accentVar } from './Filing'
import type { Project } from '../types'
import Jobs from './Jobs'
import Inbox, { PeakAsk, PeakChip } from './Inbox'
import { nestProjects } from '../nest'
import { closeAllPanes, closePane, deskTabs, patchPane, setActiveView, tabFor, useActiveView, useSplit, viewColor, visit as visitTab } from '../desk'
import { SplitPane, WindowRail } from './SplitPane'
import AppTabs from './reader/Tabs'
import Rewrite from './Rewrite'
import { StateLight, stateOf } from './projectState'

/** A search tree that has already backtracked once: the mark states the thesis. */
function Mark() {
  return (
    <svg className="rail-mark" viewBox="0 0 20 20" fill="none" aria-hidden>
      <path d="M10 3v4M10 7L5.5 11M10 7l4.5 4M5.5 11v3M14.5 11v3" stroke="var(--ink-500)" strokeWidth="1.2" />
      <circle cx="10" cy="3" r="1.7" fill="var(--paper-faint)" />
      <circle cx="5.5" cy="11" r="1.7" fill="var(--hl-red)" opacity="0.7" />
      <circle cx="14.5" cy="11" r="1.7" fill="var(--hl-cyan)" />
      <circle cx="14.5" cy="16" r="1.7" fill="var(--hl-cyan)" />
      <path d="M14.5 14v0.5" stroke="var(--hl-cyan)" strokeWidth="1.2" />
    </svg>
  )
}

type Rec = Record<string, number>


const GLOBAL_TITLE: Record<string, string> = {
  '/library': 'All papers',
  '/notes': 'All notes',
  '/authors': 'Authors',
  '/search': 'Search',
  '/reading-time': 'Reading time',
  '/settings': 'Settings',
}

/** Which screen a path is, in the trace's words. */
function surfaceOf(path: string): string {
  if (path === '/') return 'portfolio'
  if (path.startsWith('/paper/')) return 'reader'
  const inside = projectAt(path)
  if (inside) {
    const key = sectionOf(inside.section).key
    return ({ '': 'project', 'papers-map': 'map' } as Record<string, string>)[key] ?? key
  }
  return GLOBAL_TITLE[path]?.toLowerCase().replace('all papers', 'library').replace('reading time', 'activity') ?? 'app'
}

/** The rail's shelves of projects, by status. "done" is shown as Archived. */
const SHELVES = [
  { key: 'active', label: 'Projects', hint: '' },
  { key: 'parked', label: 'Paused', hint: 'On hold — paused in its Settings, or its repo says so' },
  { key: 'done', label: 'Archived', hint: 'Done and put away — still all there, just out of the way' },
]
const SHELF_KEY = 'workbench.rail.shelves'

export default function Shell() {
  const { boot, booted, projects, projectId, health, watchJobs, jobsActive,
    usage, theme, setTheme } = useStore()
  const location = useLocation()
  const navigate = useNavigate()
  const nav = useNav()
  // Which folded shelves (parked, archived) are open; remembered.
  const [railOpen_, setRailOpen_] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(SHELF_KEY) ?? '{}') } catch { return {} }
  })
  const setShelfOpen = (key: string, on: boolean) => setRailOpen_((m) => {
    const next = { ...m, [key]: on }
    try { localStorage.setItem(SHELF_KEY, JSON.stringify(next)) } catch { /* not remembered */ }
    return next
  })
  const split = useSplit()
  const activeView = useActiveView()
  const [capturing, setCapturing] = useState<false | string>(false)
  const [models, setModels] = useState(false)
  const [finding, setFinding] = useState(false)
  /* Below `--rail-drawer` the rail stops being a column and becomes a drawer.
     Which of the two it is at any moment is decided entirely in CSS; this only
     says whether the drawer is out, and on a wide screen nothing reads it. */
  const [railOpen, setRailOpen] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const narrow = useNarrow()
  /* On a wide screen the rail can be put away entirely — the tabs and the
     projects menu in the top bar get you anywhere — and that is remembered. */
  const [railGone, setRailGone] = useState(() => localStorage.getItem('workbench.rail.gone') === '1')
  const flipRail = () => {
    if (narrow) {
      setRailOpen((o) => !o)
      return
    }
    setRailGone((g) => {
      localStorage.setItem('workbench.rail.gone', g ? '0' : '1')
      return !g
    })
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        flipRail()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow])
  // Pull it out from the edge, throw it back. Only where it is a drawer at all.
  useDrawer(shellRef, railOpen, setRailOpen, narrow)
  const drag = useStore((s) => s.drag)
  const endDrag = useStore((s) => s.endDrag)
  const [over, setOver] = useState('')

  useEffect(() => {
    void boot()
    watchJobs()
    startTracking()
  }, [boot, watchJobs])

  /* Time on a screen, attributed to the screen it was spent on.
   *
   * The reader is left out on purpose: it keeps a far finer clock of its own,
   * per page, and this would only overwrite it with one coarse number. Every
   * other route change banks whatever was accruing and starts a fresh slice,
   * so there is no cleanup to run here — arriving anywhere closes wherever you
   * came from. */
  useEffect(() => {
    const surface = surfaceOf(location.pathname)
    if (surface === 'reader') return
    attend('visit', { surface, project_id: projectId })
  }, [location.pathname, projectId])

  // Two shortcuts, for the two things you do constantly: get something in, and
  // find something already in.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (textOwnsChord(e)) return
      const typing = isTyping(e.target)
      // ⌘K went to the corpus search, then to the palette — which is the same
      // promise widened, not a different one: it is still "the way in when you
      // do not know where the thing is", and it now also finds notes, open
      // questions and views. Asking the library outright is the palette's
      // first row whenever you have typed anything, so ⌘K → question → ⏎
      // still does exactly what it used to. ⌘⇧K remains the table filter.
      // The palette's own handler is further down.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && e.shiftKey) {
        e.preventDefault()
        navigate('/library')
        setTimeout(() => document.querySelector<HTMLInputElement>('#library-search')?.focus(), 40)
      }
      // ⌥N adds a paper from anywhere, even mid-sentence in a note. ⌘N is
      // kept for the installed app, but a browser tab never sees it: the
      // browser takes it for a new window. By the key, not the character: on
      // a Mac ⌥N types a dead-key tilde.
      // The models at a glance, from anywhere — by the key, as ⌥N.
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyM') {
        e.preventDefault()
        setModels((v) => !v)
      }
      if ((e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyN')
        || ((e.metaKey || e.ctrlKey) && e.key === 'n' && !typing)) {
        e.preventDefault()
        setCapturing('')
      }
      // The keys every browser uses for this, both spellings, so whichever one
      // is in your fingers is the one that works. A view with an inside of its
      // own gets first refusal — see `useStepClaim`.
      // Not while typing: in a text box ⌥← / ⌥→ move by word, and that is
      // the reflex the keys are for there.
      if (typing) return
      if (((e.metaKey || e.ctrlKey) && e.key === '[') || (e.altKey && e.key === 'ArrowLeft')) {
        if (stepClaimed('back')) return
        e.preventDefault()
        nav.back()
      }
      if (((e.metaKey || e.ctrlKey) && e.key === ']') || (e.altKey && e.key === 'ArrowRight')) {
        if (stepClaimed('fwd')) return
        e.preventDefault()
        nav.fwd()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate, nav.back, nav.fwd])

  const readingId = location.pathname.startsWith('/paper/') || location.pathname.startsWith('/note/')
    ? decodeURIComponent(location.pathname.slice('/paper/'.length).split('/')[0])
    : ''

  // A link can open the Add paper box too — /?add=<words> — so a hotkey
  // outside the browser (Raycast, Alfred, a macOS Shortcut) can start a search.
  // The parameter is taken off the address once read.
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    if (!q.has('add')) return
    setCapturing(q.get('add') ?? '')
    q.delete('add')
    navigate({ pathname: location.pathname, search: q.toString() ? `?${q}` : '' }, { replace: true })
  }, [location.search]) // eslint-disable-line react-hooks/exhaustive-deps

  // Anything can ask for the Add paper box with text in it — the reader does,
  // for a reference that names no id. See `addPaperFrom`.
  useEffect(() => {
    const open = (e: Event) => setCapturing(String((e as CustomEvent).detail ?? ''))
    window.addEventListener('wb:add-paper', open)
    return () => window.removeEventListener('wb:add-paper', open)
  }, [])

  const counts: Rec = health?.counts ?? {}
  const providerOk = health?.any_provider ?? false

  /* The project the address is inside, if any. This, not the store's
     `projectId`, is what the rail unfolds and the crumb names: the store keeps
     the last project for the old addresses to forward into, but a screen that
     is not a project's should not look like one. */
  const inside = projectAt(location.pathname)
  const here = inside ? findProject(projects, inside.ref) : undefined
  const section = inside ? sectionOf(inside.section) : undefined
  // Every page belongs to a tab — its paper's, its project's, or home's — and
  // showing it opens that tab or brings it forward onto this page (desk.ts).
  useEffect(() => {
    const path = location.pathname + location.search
    // No name yet (still loading, or gone): the tab keeps the one it had —
    // desk.visit falls back to 'Paper' / 'Note' only for a tab it has never named.
    if (readingId) visitTab(path, nav.hereLabel || '')
    else if (inside) visitTab(path, here?.name ?? inside.ref, section?.key ? section.label : 'Overview')
    else visitTab(path, 'Home', location.pathname === '/' ? '' : GLOBAL_TITLE[location.pathname] ?? '')
  }, [location.pathname, location.search, readingId, nav.hereLabel, here?.name, section?.key]) // eslint-disable-line react-hooks/exhaustive-deps

  // A project is a place: picking one goes to its own page.
  // Its tab, where that tab was left — the papers map you were on, not the
  // overview again — or the project's front page when it has no tab yet.
  /* A project in the rail is the way to its home page — Overview — wherever
     in it you last were (its tab still remembers that; the rail does not). */
  const pick = (p: Project) => navigate(projectPath(p))

  /* The rail is the only place that shows every project at once, which makes it
     the one place a paper you have picked up can be put down. A project takes
     the drop only if the drop would change something: not the project the
     papers are already on, and not a drag carrying anything else. */
  const takes = (p: Project) => drag !== null && drag.from !== p.id

  const drop = async (e: ReactDragEvent, to: Project) => {
    e.preventDefault()
    const copy = e.altKey // read now: the event is gone after the first await
    const raw = e.dataTransfer.getData(PAPER_MIME)
    setOver('')
    endDrag()
    if (!raw) return
    try {
      const { ids, from } = JSON.parse(raw) as { ids: string[]; from: string }
      await movePapers({ ids, to, from, copy })
    } catch {
      /* Something else's drag wearing our type. Nothing to move. */
    }
  }

  // A drag abandoned mid-air — released over nothing, cancelled with Escape —
  // never reaches a drop, and the project it was last over would stay lit.
  useEffect(() => {
    if (!drag) setOver('')
  }, [drag])

  /* Going somewhere is the whole reason the drawer was opened, so arriving
     closes it. Keyed on the full location rather than the pathname: picking a
     different project from the drawer changes only the query. */
  useEffect(() => {
    setRailOpen(false)
  }, [location.key])

  /* ⌘F finds a string in everything (see Grep). In the reader ⌘F stays
     find-in-this-paper; ⌘⇧F opens this from anywhere. A selection, when
     there is one, is what it looks for. */
  const [grepping, setGrepping] = useState<string | null>(null)
  /** What the Go to side opens holding — what was typed in Text, on a switch back. */
  const [findQ, setFindQ] = useState('')
  const onPaper = location.pathname.startsWith('/paper/')
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'f' || !(e.metaKey || e.ctrlKey) || e.altKey || textOwnsChord(e)) return
      if (onPaper && !e.shiftKey) return
      e.preventDefault()
      const sel = (window.getSelection()?.toString() ?? '').trim()
      setFinding(false)
      setGrepping((g) => (g === null ? (sel.length <= 120 ? sel : '') : null))
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onPaper])

  /* ⌘K collapses "which view holds this?" into "what is it called?" — the
     question you can actually answer about a paper you read in March. */
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.metaKey || e.ctrlKey) || textOwnsChord(e)) return
      e.preventDefault()
      // One Find box: ⌘K closes it in either mode, and opens it on Go to.
      if (grepping !== null) return setGrepping(null)
      setFindQ('')
      setFinding((f) => !f)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [grepping])

  useEffect(() => {
    if (!railOpen) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setRailOpen(false)
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [railOpen])

  /**
   * Added to the Home Screen, this app has no address bar and no back button.
   * A plain link to arxiv.org therefore does not open a web page — it replaces
   * the workbench with one, permanently, and the only way back is to quit and
   * reopen. Every such link is handed to the browser instead, which is where a
   * paper's own page belongs anyway.
   *
   * Only in standalone. In a tab there is a back button and nothing to fix.
   */
  useEffect(() => {
    const standalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as { standalone?: boolean }).standalone === true
    if (!standalone) return

    const leave = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a')
      if (!a || e.defaultPrevented || a.getAttribute('target')) return
      const href = a.getAttribute('href') ?? ''
      if (!/^https?:/i.test(href)) return
      try {
        // `window`-qualified: `location` in this component is the router's.
        if (new URL(href, window.location.href).origin === window.location.origin) return
      } catch {
        return // not a URL we can reason about; leave it alone
      }
      e.preventDefault()
      window.open(href, '_blank', 'noopener,noreferrer')
    }

    document.addEventListener('click', leave)
    return () => document.removeEventListener('click', leave)
  }, [])

  const railLink = ({ isActive }: { isActive: boolean }) => `rail-item${isActive ? ' active' : ''}`

  return (
    <div className={`shell${railOpen ? ' rail-out' : ''}${railGone && !narrow ? ' rail-gone' : ''}`} ref={shellRef}>
      {/* Only ever hit when the rail is a drawer; on a wide screen CSS keeps it
          out of the layout and out of the tab order. */}
      <button
        className="rail-scrim"
        aria-label="Close the menu"
        tabIndex={railOpen ? 0 : -1}
        onClick={() => setRailOpen(false)}
      />
      {/* The rail holds places, never depth. Workspace-wide screens on top,
          then every project as one row. A project's own screens are tabs on
          the project's page, so the rail never changes shape under you and
          the highlighted row always answers "which project am I in". */}
      <nav className="rail" aria-label="Workspace">
        <div className="rail-brand">
          <Mark />
          <div className="rail-wordmark">Research Workbench</div>
        </div>

        <div className="rail-nav">
          <NavLink to="/" end className={railLink}>
            <Icon name="home" />
            Home
          </NavLink>
          <NavLink to="/library" className={railLink}>
            <Icon name="papers" />
            All papers
            <span className="count">{counts.papers ?? 0}</span>
          </NavLink>
          <NavLink to="/notes" className={railLink}>
            <Icon name="notebook" />
            All notes
            <span className="count">{counts.thoughts ?? 0}</span>
          </NavLink>
          <NavLink to="/authors" className={railLink}>
            <Icon name="concepts" />
            Authors
          </NavLink>
          <NavLink to="/search" className={railLink}>
            <Icon name="search" />
            Search
          </NavLink>
          <NavLink to="/reading-time" className={railLink}>
            <Icon name="activity" />
            Reading time
          </NavLink>

          {/* Three shelves, by status: the work in hand, what is parked, and
              what is done (archived). The last two fold away; archived starts
              folded, unless the project you are in is on it. */}
          {(() => {
            const mine = projects.filter((p) => p.key !== 'tutorial')
            if (mine.length === 0) {
              return (
                <>
                  <div className="rail-group with-action"><span>Projects</span><span className="rail-group-count">0</span></div>
                  <div className="rail-projects">
                    <button className="rail-blank" onClick={() => navigate('/?new=1')}>Create your first project</button>
                  </div>
                </>
              )
            }
            const shelf = (st: string) => mine.filter((p) => stateOf(p) === st)
            const row = (p: Project, depth: number) => {
                const open = here?.id === p.id
              return (
                <Fragment key={p.id}>
                <button
                  className={`rail-proj${depth ? ' child' : ''}${open ? ' active' : ''}${takes(p) ? ' droppable' : ''}${
                    over === p.id ? ' dropping' : ''
                  }`}
                  style={depth ? { paddingLeft: 10 + 16 * depth } : undefined}
                  onClick={() => pick(p)}
                  aria-current={open ? 'page' : undefined}
                  onDragOver={(e) => {
                    /* Asked of the store, not of this render's `drag`. The
                       first dragover can land in the same task as the
                       dragstart, before React has re-rendered holding the
                       drag — and a handler that has not caught up would
                       accept a drop onto the project the papers are
                       already in. */
                    const held = useStore.getState().drag
                    if (!isPaperDrag(e) || held?.from === p.id) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = e.altKey || !held?.from ? 'copy' : 'move'
                    if (over !== p.id) setOver(p.id)
                  }}
                  onDragLeave={() => setOver((o) => (o === p.id ? '' : o))}
                  onDrop={(e) => void drop(e, p)}
                  title={
                    takes(p) && drag
                      ? drag.from
                        ? `Move ${drag.ids.length} here — hold ⌥ to leave a copy behind`
                        : `Add ${drag.ids.length} here`
                      : `${p.name} — ${p.paper_count ?? 0} papers · ${p.step_count ?? 0} steps · ${
                          p.open_ideas ?? 0
                        } open ideas`
                  }
                >
                  <span className="rail-dot" style={{ background: accentVar(p.accent) }} aria-hidden />
                  <span className="ellipsis">{p.name}</span>
                  <StateLight p={p} />
                </button>
                </Fragment>
              )
            }
            return SHELVES.map((sh) => {
              const list = shelf(sh.key)
              if (!list.length) return null
              const folded = sh.key !== 'active' && !(railOpen_[sh.key] ?? sh.key === 'parked') && !list.some((p) => p.id === here?.id)
              return (
                <Fragment key={sh.key}>
                  {sh.key === 'active' ? (
                    <div className="rail-group with-action">
                      <span>{sh.label}</span>
                      <span className="rail-group-count">{list.length}</span>
                    </div>
                  ) : (
                    <button className={`rail-group rail-shelf ${sh.key}`} aria-expanded={!folded}
                      onClick={() => setShelfOpen(sh.key, folded)} title={sh.hint}>
                      <span className="rail-shelf-caret" aria-hidden>{folded ? '▸' : '▾'}</span>
                      <span>{sh.label}</span>
                      <span className="rail-group-count">{list.length}</span>
                    </button>
                  )}
                  {!folded && (
                    <div className={`rail-projects shelf-${sh.key}`}>
                      {nestProjects(list).map(({ p, depth }) => row(p, depth))}
                    </div>
                  )}
                </Fragment>
              )
            })
          })()}
        </div>

        <div className="rail-bottom">
          <NavLink to="/settings" className={railLink}>
            <Icon name="settings" />
            Settings
          </NavLink>
          {/* Which model is answering, and what it has cost. One click to the
              full breakdown. */}
          <button className="rail-foot" onClick={() => setModels((v) => !v)} title="Models: what does what, and whether each is up  ⌥M">
            <span className="rail-foot-line">
              <span className={`status-dot ${providerOk ? 'on' : 'off'}`} />
              <span className="ellipsis">{health?.chat_provider ?? 'no model'}</span>
              {usage && usage.total.calls > 0 && (
                <span className="rail-foot-cost">{fmtUsd(usage.cloud.cost_usd)}</span>
              )}
            </span>
            {usage?.local_model && (
              <span className={`rail-foot-line${jobsActive > 0 ? ' live' : ''}`}>
                <i className="spend-dot local" />
                <span className="ellipsis">{usage.local_model.model}</span>
                {usage.total.calls > 0 && (
                  <span className="rail-foot-cost">{fmtTokens(usage.local.total_tokens)} free</span>
                )}
              </span>
            )}
          </button>
          {models && <ModelStatus onClose={() => setModels(false)} />}
        </div>
      </nav>

      <div className="main">
        <header className="topbar">
          <button
            className="rail-toggle"
            onClick={flipRail}
            aria-label={narrow ? (railOpen ? 'Close the menu' : 'Open the menu') : railGone ? 'Show the sidebar' : 'Hide the sidebar'}
            title={narrow ? 'Menu' : `${railGone ? 'Show' : 'Hide'} the sidebar  ⌘⇧B`}
            aria-expanded={narrow ? railOpen : !railGone}
          >
            <Icon name="menu" />
          </button>
          {/* Where you were. The rail gets you into a feature; going a few
              steps down inside one used to be a one-way trip. */}
          <div className="navpair">
            <button
              className="navstep"
              onClick={nav.back}
              disabled={!nav.canBack}
              aria-label="Back"
              title={nav.canBack ? `Back to ${nav.backLabel}  ⌘[` : 'Nothing behind you yet'}
            >
              <Icon name="back" />
            </button>
            <button
              className="navstep"
              onClick={nav.fwd}
              disabled={!nav.canFwd}
              aria-label="Forward"
              title={nav.canFwd ? `Forward to ${nav.fwdLabel}  ⌘]` : 'Nothing ahead'}
            >
              <Icon name="fwd" />
            </button>
          </div>

          {/* No project path up here: a paper or a note is a tab of its own,
              not a place inside a project. Projects are in the sidebar. */}

          <div className="topbar-spacer" />

          {/* The way in when you do not know where something is. Drawn as a
              field because that is what people look for. */}
          <button
            className="top-search"
            onClick={() => setFinding(true)}
            title="Find anything — papers, your notes, your open questions (⌘K)"
          >
            <Icon name="search" size={14} />
            <span className="top-search-text">Search papers, notes, questions…</span>
            <kbd>⌘K</kbd>
          </button>

          <WorkingSet />

          <PeakChip />
          <Inbox />
          <Jobs />

          {/* Kept in the bar rather than buried in settings: which theme suits
              depends on the light in the room, which changes during a day at
              the desk. */}
          <button
            className="icon-btn"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
          </button>

          <button className="btn btn-capture" onClick={() => setCapturing('')} title="Add a paper from anywhere: an arXiv id, DOI or link, a title or reference, or a few words about it (⌥N)">
            <Icon name="plus" size={14} />
            <span className="btn-word">Add paper</span>
          </button>
        </header>

        {!booted ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : (
          /* A different paper, or a different project, is a different screen
             from the ground up. Nothing else is keyed: the portfolio and the
             global screens do not change with the project. */
          <AppTabs hereKey={tabFor(location.pathname).key} />
        )}
        {booted && (
          /* The page, and — when a split is open — a second page beside or
             under it (desk.ts). Without one, the work area is just the page. */
          <div className={`work${split ? ` split ${split.dir}` : ''}`}>
            {split && (
              <WindowRail n={1} active={activeView === 0} onToggle={() => setActiveView(activeView === 0 ? null : 0)} title={deskTabs().find((t) => t.key === tabFor(location.pathname).key)?.title ?? 'Page'}
                kind={tabFor(location.pathname).kind} dir={split.dir}
                onRight={() => {
                  // Trade places with window 2.
                  const p = split.panes[0]
                  const here = location.pathname + location.search
                  patchPane(p.id, { path: here, title: deskTabs().find((t) => t.key === tabFor(location.pathname).key)?.title ?? 'Page', kind: tabFor(here).kind })
                  navigate(p.path)
                }}
                onClose={() => {
                  // Window 2 takes its place; its tab stays in the bar.
                  const p = split.panes[0]
                  closePane(p.id)
                  navigate(p.path)
                }}
                onOnly={closeAllPanes} />
            )}
            <div className={`work-main${split && activeView === 0 ? ' active' : ''}`}
              style={split ? ({ '--view': viewColor(1) } as CSSProperties) : undefined}
              onPointerDownCapture={() => split && setActiveView(0)}>
              <Outlet
                key={location.pathname.startsWith('/paper/') || location.pathname.startsWith('/note/') ? location.pathname : here ? `p:${projectId}` : 'global'}
              />
            </div>
            {split?.panes.map((p, i) => (
              <Fragment key={p.id}>
                <SplitPane pane={p} dir={split.dir} index={i} last={i === split.panes.length - 1} />
              </Fragment>
            ))}
          </div>
        )}
      </div>

      {capturing !== false && <Capture initial={capturing || ''} onClose={() => setCapturing(false)} />}
      {/* @ in any note box links to a paper, idea, note or project. */}
      <Mentions />
      {finding && <Palette initial={findQ} onClose={() => setFinding(false)}
        onSwitch={(q) => { setFinding(false); setGrepping(q) }} />}
      {grepping !== null && <Grep initial={grepping} onClose={() => setGrepping(null)}
        onSwitch={(q) => { setGrepping(null); setFindQ(q); setFinding(true) }} />}
      <Toasts />
      <Rewrite />
      <PeakAsk />
    </div>
  )
}
