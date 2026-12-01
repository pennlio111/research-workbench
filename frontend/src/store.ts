import { create } from 'zustand'
import { api } from './api'
import type { AxisKey, Config, Health, Job, Persona, Project, ReviewAxis, UsageSummary } from './types'

/** The paper selection is deliberately global: you pick papers in the Library
 *  or on the Lineage map and act on them in Studio. It survives navigation and
 *  reloads, because assembling a reading set is itself work. */
const SEL_KEY = 'workbench.selection'
const PROJ_KEY = 'workbench.project'
const THEME_KEY = 'workbench.theme'

export type Theme = 'dark' | 'light'

/**
 * Which theme to open in.
 *
 * A stored choice wins, and there is none until the reader makes one — so the
 * first run follows the machine rather than imposing the dark theme on someone
 * whose desk is in daylight.
 */
const readTheme = (): Theme => {
  const saved = localStorage.getItem(THEME_KEY)
  if (saved === 'light' || saved === 'dark') return saved
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

/** What iOS paints the status bar with when this is on a Home Screen, and
 *  what Android tints its own chrome with. Read off the theme rather than off
 *  the system, because the reader is allowed to disagree with the system and
 *  a status bar that follows the wrong one of the two is the one thing on
 *  screen that is visibly not part of the app. */
const BAR: Record<Theme, string> = { dark: '#0e131b', light: '#faf9f6' }

/** Set on the root element, which is where every token override hangs off. */
export const applyTheme = (theme: Theme) => {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
  document.getElementById('theme-color')?.setAttribute('content', BAR[theme])
}

const bootTheme = readTheme()
applyTheme(bootTheme)

const readSel = (): string[] => {
  try {
    const raw = localStorage.getItem(SEL_KEY)
    return raw ? (JSON.parse(raw) as string[]) : []
  } catch {
    return []
  }
}

export interface Toast {
  id: number
  text: string
  tone: 'ok' | 'err' | 'info'
}

/** Papers in mid-air, between picking them up in a list and dropping them on a
 *  project in the rail. */
export interface PaperDrag {
  ids: string[]
  /** The project they are being dragged out of — "" when the list they came
   *  from was not a project's, in which case the drop can only add. */
  from: string
}

interface State {
  projects: Project[]
  projectId: string
  health: Health | null
  config: Config | null
  personas: Persona[]
  axes: ReviewAxis[]
  defaultAxes: AxisKey[]
  selection: string[]
  booted: boolean

  theme: Theme
  setTheme: (theme: Theme) => void

  boot: () => Promise<void>
  reloadProjects: () => Promise<void>
  reloadHealth: () => Promise<void>
  setProject: (id: string) => void
  activeProject: () => Project | undefined

  toggleSelect: (id: string) => void
  select: (ids: string[]) => void
  clearSelection: () => void
  isSelected: (id: string) => boolean

  /** A drag has to be legible to its target before it lands: `dataTransfer`
   *  stays sealed until the drop, so the rail cannot ask what is coming while
   *  it is deciding whether to light up. The drag says so here instead. */
  drag: PaperDrag | null
  beginDrag: (drag: PaperDrag) => void
  endDrag: () => void

  /** Bumped whenever a paper changes hands between projects. A list showing one
   *  project's papers is stale the moment that happens, and the drop that did
   *  it happened in the rail, out of that list's sight. */
  membershipStamp: number
  touchMembership: () => void

  toasts: Toast[]
  toast: (text: string, tone?: Toast['tone']) => void
  dismiss: (id: number) => void

  /** Back-stage work, surfaced. */
  jobs: Job[]
  /** Unread notices, and jobs held for off-peak hours — the top bar's inbox. */
  inbox: { unread: number; held: number }
  jobsActive: number
  watchJobs: () => void
  refreshJobs: () => Promise<void>
  /** What the models have cost, refreshed alongside the job poll. */
  usage: UsageSummary | null
  reloadUsage: () => Promise<void>
}

let toastSeq = 0

export const useStore = create<State>((set, get) => ({
  projects: [],
  projectId: localStorage.getItem(PROJ_KEY) ?? '',
  health: null,
  config: null,
  personas: [],
  axes: [],
  defaultAxes: [],
  selection: readSel(),
  booted: false,
  toasts: [],

  theme: bootTheme,
  setTheme: (theme) => {
    localStorage.setItem(THEME_KEY, theme)
    applyTheme(theme)
    set({ theme })
  },

  boot: async () => {
    try {
      const [projects, health, config, prompts] = await Promise.all([
        api.projects(),
        api.health(),
        api.config(),
        api.prompts(),
      ])
      const stored = get().projectId
      const valid = projects.some((p) => p.id === stored)
      const projectId = valid ? stored : (projects[0]?.id ?? '')
      if (projectId !== stored) localStorage.setItem(PROJ_KEY, projectId)
      set({
        projects, health, config, projectId, booted: true,
        personas: prompts.personas,
        axes: prompts.axes ?? [],
        defaultAxes: prompts.default_axes ?? [],
      })
    } catch (e) {
      set({ booted: true })
      get().toast(`Cannot reach the API — is it running? (${(e as Error).message})`, 'err')
    }
  },

  reloadProjects: async () => {
    const projects = await api.projects()
    const { projectId } = get()
    const stillThere = projects.some((p) => p.id === projectId)
    set({ projects, projectId: stillThere ? projectId : (projects[0]?.id ?? '') })
  },

  reloadHealth: async () => {
    try {
      const [health, config] = await Promise.all([api.health(), api.config()])
      set({ health, config })
    } catch {
      /* the banner already says the API is unreachable */
    }
  },

  setProject: (id) => {
    localStorage.setItem(PROJ_KEY, id)
    set({ projectId: id })
  },

  activeProject: () => get().projects.find((p) => p.id === get().projectId),

  toggleSelect: (id) => {
    const next = get().selection.includes(id)
      ? get().selection.filter((x) => x !== id)
      : [...get().selection, id]
    localStorage.setItem(SEL_KEY, JSON.stringify(next))
    set({ selection: next })
  },

  select: (ids) => {
    localStorage.setItem(SEL_KEY, JSON.stringify(ids))
    set({ selection: ids })
  },

  clearSelection: () => {
    localStorage.removeItem(SEL_KEY)
    set({ selection: [] })
  },

  isSelected: (id) => get().selection.includes(id),

  drag: null,
  beginDrag: (drag) => set({ drag }),
  endDrag: () => set({ drag: null }),

  membershipStamp: 0,
  touchMembership: () => set({ membershipStamp: get().membershipStamp + 1 }),

  toast: (text, tone = 'info') => {
    const id = ++toastSeq
    set({ toasts: [...get().toasts, { id, text, tone }] })
    setTimeout(() => get().dismiss(id), tone === 'err' ? 8000 : 3800)
  },

  dismiss: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  jobs: [],
  inbox: { unread: 0, held: 0 },
  jobsActive: 0,
  usage: null,

  reloadUsage: async () => {
    try {
      set({ usage: await api.usage() })
    } catch {
      /* accounting is never worth interrupting the work for */
    }
  },

  /**
   * One poller for the whole app. It leans in while work is running and backs
   * off when idle, so the activity indicator is live without being a load.
   *
   * It does three jobs: drive the activity indicator, announce work that
   * finished while you were looking elsewhere, and notice when the world
   * changed outside this tab — the `wb` CLI and a second window both write to
   * the same database, and a project list cached at page load would never show
   * it.
   */
  /**
   * Read the queue now, rather than waiting for the next poll.
   *
   * Anything that starts work calls this, so the thing you just set off shows
   * as running immediately instead of a beat later. It also drops the poller
   * into its fast cadence while work is in flight.
   */
  refreshJobs: async () => {
    try {
      const r = await api.jobs('', 40)
      const before = get().jobsActive
      const prev = seenJobs
      seenJobs = new Map(r.jobs.map((j) => [j.id, j.status]))
      const unreadBefore = get().inbox.unread
      set({ jobs: r.jobs, jobsActive: r.active, inbox: { unread: r.unread ?? 0, held: r.held ?? 0 } })
      if (prev.size > 0 && (r.unread ?? 0) > unreadBefore) get().toast('Off-peak work: a new notice in the inbox', 'ok')

      // Announce completions, but never on the very first poll — otherwise
      // opening the app replays every job it has ever run.
      if (prev.size > 0) {
        for (const j of r.jobs) {
          const was = prev.get(j.id)
          if (!was || was === j.status) continue
          // Off-peak work arrives as a batch, often at night: it is announced
          // once, as a notice in the inbox, not with a toast for every paper.
          if (j.batch) continue
          if (j.status === 'done') {
            get().toast(`${j.label}${j.detail ? ` — ${j.detail}` : ''}`, 'ok')
          } else if (j.status === 'error') {
            get().toast(`${j.label} failed — ${j.detail}`, 'err')
          }
        }
      }

      if (before > 0 && r.active === 0) void get().reloadHealth()
      // Spend only moves when a model runs, so poll it while work is in
      // flight and once more after the last job lands.
      if (get().usage === null || before > 0 || r.active > 0) void get().reloadUsage()
      reschedule()
    } catch {
      /* the API being briefly unreachable is not worth a toast */
    }
  },

  /**
   * One poller for the whole app. It leans in while work is running and backs
   * off when idle, so the activity indicator is live without being a load.
   *
   * It does three jobs: drive the activity indicator, announce work that
   * finished while you were looking elsewhere, and notice when the world
   * changed outside this tab — the `wb` CLI and a second window both write to
   * the same database, and a project list cached at page load would never show
   * it.
   */
  watchJobs: () => {
    if (watching) return
    watching = true

    tick = async () => {
      jobTimer = null
      await get().refreshJobs()

      // Cheap consistency check against the server's own counts.
      try {
        const h = await api.health()
        set({ health: h })
        if ((h.counts.projects ?? 0) !== get().projects.length) await get().reloadProjects()
      } catch {
        /* same */
      }

      reschedule()
    }

    jobTimer = window.setTimeout(tick, 300)

    // A hidden tab is not watching anything, so it should not be asking. The
    // moment it is looked at again it catches up in full — which is also the
    // moment you most expect it to be current.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (jobTimer !== null) window.clearTimeout(jobTimer)
        jobTimer = null
        return
      }
      catchUp()
    })
    window.addEventListener('focus', catchUp)
  },
}))

/** Everything a tab that has been away needs to bring itself up to date. */
function catchUp() {
  if (!watching || document.hidden) return
  void useStore.getState().reloadProjects().catch(() => undefined)
  void useStore.getState().reloadUsage()
  if (jobTimer !== null) window.clearTimeout(jobTimer)
  jobTimer = null
  if (tick !== null) jobTimer = window.setTimeout(tick, 0)
}

let jobTimer: number | null = null
let watching = false
let seenJobs = new Map<string, string>()
let tick: (() => Promise<void>) | null = null

/**
 * Next poll: close behind running work, far behind an idle queue — and not at
 * all while nobody is looking.
 *
 * The activity indicator has to feel live, so the poll used to simply never
 * stop: two requests every twelve seconds, for as long as a tab was open. Left
 * open across a working day that was the overwhelming majority of everything
 * this app ever did, and all of it against a tab in the background, on battery,
 * for an indicator nobody could see. A hidden tab schedules nothing; showing it
 * again polls immediately, so what you see on returning is current either way.
 */
function reschedule() {
  if (tick === null) return
  if (jobTimer !== null) window.clearTimeout(jobTimer)
  jobTimer = null
  if (document.hidden) return
  jobTimer = window.setTimeout(tick, useStore.getState().jobsActive > 0 ? 2500 : 12000)
}

/** Uniform error reporting for anything a view kicks off. */
export function withToast<T>(p: Promise<T>, okText?: string): Promise<T | undefined> {
  const { toast } = useStore.getState()
  return p
    .then((v) => {
      if (okText) toast(okText, 'ok')
      return v
    })
    .catch((e: Error) => {
      toast(e.message, 'err')
      return undefined
    })
}
