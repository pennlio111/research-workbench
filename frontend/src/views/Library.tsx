import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, stream } from '../api'
import AddPapers from '../components/AddPapers'
import ConfirmDelete from '../components/ConfirmDelete'
import FilingCell, { accentVar, useAnchored } from '../components/Filing'
import { movePapers, startPaperDrag } from '../components/membership'
import PaperInspector from '../components/PaperInspector'
import { StandingCell } from '../components/Standing'
import ShareModal from '../components/Share'
import { startResize } from '../components/reader/drag'
import { Empty, Modal, Progress, Spinner, StreamLog, useDebounced } from '../components/ui'
import { useDrillId } from '../nav'
import { useStore, withToast } from '../store'
import { track } from '../track'
import { READING_LABEL, type AiState, type Paper, type PaperStatus, type Project } from '../types'
import { FilterChip, PageHead, Segmented } from '../components/controls'
import { ScoreBadge, Scoreline, takeScore, takeSummary } from '../components/reader/Verdict'
import { plainTitle } from '../plainTitle'
import { NoteScopeMark } from '../components/noteParts'
import { ago } from '../components/time'
import type { PaperNote } from '../types'

type Sort = 'added' | 'year' | 'title' | 'rating' | 'cited' | 'state' | 'ply' | 'marks' | 'tags' | 'star' | 'standing' | 'score'

/**
 * What this machine calls the key that adds one row to a selection without
 * disturbing the rest. The table answers to both, always — only the hint in
 * the tray has to pick a name, and a hint that names the wrong key is worse
 * than no hint.
 *
 * Spelled out rather than drawn: ⌘ and ⇧ are not in the mono face the hint is
 * set in, and at the size it is set at the substitute glyphs are a smudge and
 * a comma.
 */
const MOD = /Mac|iPod|iPhone|iPad/.test(navigator.userAgent) ? 'cmd' : 'ctrl'

/**
 * Which way a column runs the first time you click it — the same table the
 * server keeps. Most of a library table is most-first: newest year, deepest
 * lineage, most marks, most tags. The two that read as a list you work *down*
 * are not. Title runs A→Z, and State opens with what is left — untouched and
 * unread at the top, finished at the bottom — because that is the question a
 * library list is usually asked.
 */
const SORT_DESC: Record<Sort, boolean> = {
  standing: true,
  score: true,
  star: true,
  added: true,
  year: true,
  title: false,
  rating: true,
  cited: true,
  state: false,
  ply: true,
  marks: true,
  tags: true,
}

/**
 * The columns of the library table, in the order they are drawn.
 *
 * Written down rather than left implicit in the markup, because three separate
 * things now have to agree about them: the `<colgroup>` the browser lays the
 * table out from, the widths the reader has set, and the grips that set them.
 * A column list that lives only in the JSX cannot be measured, and a table that
 * cannot be measured cannot be resized.
 */
const COLS = [
  'pick', 'star', 'anchor', 'state', 'title', 'tldr', 'score',
  'year', 'standing', 'added', 'ply', 'marks', 'projects', 'tags',
] as const
type Col = (typeof COLS)[number]

/** The columns that also rank the list — every sortable header is a column, but
 *  not every sort is (rating and cited are asked for from elsewhere). */
type ColSort = Extract<Sort, Col>

/**
 * Where each column starts out, in pixels.
 *
 * Only a starting point: every one of them except the boxes and the last is
 * draggable, and what the reader sets is remembered. Tags is deliberately
 * absent from the layout — it is the elastic one, the column that takes up
 * whatever the others leave, so the table always meets the right-hand edge
 * however the rest have been pulled about.
 */
const COL_W: Record<Col, number> = {
  pick: 32,
  star: 44,
  anchor: 36,
  state: 104,
  title: 300,
  tldr: 330,
  score: 82,
  year: 70,
  standing: 168,
  added: 74,
  ply: 62,
  marks: 76,
  projects: 132,
  tags: 190,
}

/**
 * How narrow each column may be pulled.
 *
 * Not a uniform floor: what a column has to keep showing differs. Year has to
 * hold four digits, Ply a bar, Tags one chip — and TL;DR is allowed down to
 * something close to useless on purpose, because "put that column away" is a
 * real thing to want from a table and pulling it shut is the gesture already
 * to hand. Nothing is allowed to reach zero: a column dragged to nothing has
 * no grip left to drag it back out with.
 */
const COL_MIN: Record<Col, number> = {
  pick: 32,
  star: 32,
  anchor: 30,
  state: 62,
  title: 130,
  tldr: 72,
  score: 48,
  year: 44,
  standing: 56,
  added: 50,
  ply: 44,
  marks: 52,
  projects: 62,
  tags: 90,
}

/** Where the widths are remembered. Per browser, not per project: the shape of
 *  the table is a fact about how this reader works, not about what they are
 *  reading. */
const COLS_KEY = 'workbench.library.cols'

/** Lists whose missing standing has been asked for this session. */
const askedStanding = new Set<string>()

/**
 * The first sentence or so of an abstract, for a paper nothing has read yet.
 *
 * A stand-in for the advance, and never a substitute: an abstract opens on the
 * state of the field about as often as it opens on the paper, which is exactly
 * why the cell that draws this says where it came from. Cut on a sentence end
 * where there is one in range so it reads as a sentence rather than as a
 * paragraph that ran out of room.
 */
function abstractLead(abstract: string): string {
  const text = (abstract || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (text.length <= 200) return text
  const stop = text.slice(0, 200).lastIndexOf('. ')
  return stop > 80 ? text.slice(0, stop + 1) : `${text.slice(0, 197).trimEnd()}\u2026`
}

/**
 * How long a paper has been in the list you are looking at. The column is read
 * as freshness — what came in this week, what has been sitting here since the
 * start — so it says the age in the coarse unit the question is asked in, and
 * only falls back to a calendar month once a year has passed and "1y" would
 * stop telling two rows apart. The exact stamp is a hover away.
 */
function age(iso: string): string {
  const t = Date.parse(iso)
  if (!t) return '—'
  const days = Math.floor((Date.now() - t) / 86_400_000)
  if (days < 1) return 'today'
  if (days < 7) return `${days}d`
  if (days < 56) return `${Math.round(days / 7)}w`
  if (days < 365) return `${Math.round(days / 30)}mo`
  return new Date(t).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
}

/**
 * Which slice of the library is on screen.
 *
 * `unfiled` is not a project, but it is asked for in the same breath as one —
 * "what is in this project" and "what is in no project" are the same question
 * about the same column — so it sits in the same row of buttons rather than
 * hiding in a filter. It is the pile that grows on its own: capture is one
 * click and filing was, until now, a different screen.
 *
 * `starred` is the other slice that cuts across projects: the shelf you put a
 * paper on when you want it back tomorrow. It belongs beside the others for
 * the same reason — it is one more answer to "which papers", not a mode.
 *
 * `project-starred` is that same shelf standing inside one project. The star
 * is not a per-project mark — a paper you starred is starred wherever it is
 * filed — so this is not a second shelf: it is the one shelf asked about one
 * project. It earns a scope of its own because once you have starred across
 * several projects, the whole-corpus shelf stops answering "what did I keep
 * within reach *here*", which is the question you have while you are working
 * in a project. It narrows the project button it sits beside, which is why it
 * sits there rather than next to ★ starred.
 */
type Scope = 'project' | 'project-starred' | 'all' | 'unfiled' | 'starred' | 'anchors'

/**
 * `global` is the library outside any project — every paper, whatever it is
 * filed under. Inside a project it opens on that project's papers, with the
 * wider scopes a click away; outside one there is no project to narrow to, so
 * the project's own scopes are not offered.
 */
export default function Library({ global = false }: { global?: boolean }) {
  const navigate = useNavigate()
  const { projectId, projects, selection, select, clearSelection, reloadHealth, reloadProjects } =
    useStore()
  const membershipStamp = useStore((s) => s.membershipStamp)
  const endDrag = useStore((s) => s.endDrag)
  const health = useStore((s) => s.health)
  // Your verdicts, by paper: a paper you have judged shows your take first.
  const [takes, setTakes] = useState<Record<string, { id: string; body: string }>>({})
  useEffect(() => {
    void api.verdicts().then(setTakes).catch(() => {})
  }, [])
  // Each paper's own notes (on it and no other paper), always listed under it.
  const [paperNotes, setPaperNotes] = useState<Record<string, PaperNote[]>>({})
  useEffect(() => {
    void api.notesByPaper().then(setPaperNotes).catch(() => {})
  }, [membershipStamp])

  const [scope, setScope] = useState<Scope>(global ? 'all' : 'project')
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [tag, setTag] = useState('')
  const [sort, setSort] = useState<Sort>('added')
  const [desc, setDesc] = useState(SORT_DESC.added)
  const [onlyUnparsed, setOnlyUnparsed] = useState(false)

  /**
   * How wide each column is, and which grip is being held.
   *
   * Read out of storage once, and clamped on the way in: a width written by an
   * older build, or by a hand in the console, or against a floor that has since
   * moved, must not be able to leave the table in a shape no gesture on screen
   * can undo.
   */
  const [colW, setColW] = useState<Record<Col, number>>(() => {
    const out = { ...COL_W }
    try {
      const saved = JSON.parse(localStorage.getItem(COLS_KEY) || 'null')
      if (saved && typeof saved === 'object') {
        for (const c of COLS) {
          const v = Number((saved as Record<string, unknown>)[c])
          if (Number.isFinite(v) && v > 0) out[c] = Math.max(COL_MIN[c], Math.round(v))
        }
      }
    } catch {
      /* a remembered width is not worth failing over */
    }
    return out
  })
  const [gripping, setGripping] = useState<Col | null>(null)

  useEffect(() => {
    try {
      localStorage.setItem(COLS_KEY, JSON.stringify(colW))
    } catch {
      /* nothing here is worth failing over */
    }
  }, [colW])

  /**
   * Drag a column's right edge.
   *
   * Measured from where the header actually is rather than from what state says
   * it should be, so a drag that starts on a column the layout has stretched
   * begins from the width under the pointer and not from a number somewhere
   * else — the first pixel of movement never jumps.
   */
  const grabCol = useCallback(
    (col: Col) => (e: React.PointerEvent) => {
      // The grip lives inside a header that sorts when clicked. Neither this
      // press nor the click that follows it is a click on the header.
      e.stopPropagation()
      const x0 = e.clientX
      const w0 = e.currentTarget.parentElement?.getBoundingClientRect().width ?? COL_W[col]
      setGripping(col)
      startResize(
        e,
        'col',
        (ev) =>
          setColW((cur) => {
            const next = Math.max(COL_MIN[col], Math.round(w0 + (ev.clientX - x0)))
            return cur[col] === next ? cur : { ...cur, [col]: next }
          }),
        () => setGripping(null),
      )
    },
    [],
  )

  const resetCol = useCallback((col: Col) => {
    setColW((cur) => (cur[col] === COL_W[col] ? cur : { ...cur, [col]: COL_W[col] }))
  }, [])

  /* What the table may not be squeezed below. Everything the reader has set,
     plus a floor for the elastic column — so a pane too narrow to hold them
     scrolls sideways rather than quietly handing back the widths that were
     asked for. */
  const tableMin = useMemo(
    () => COLS.reduce((n, c) => n + (c === 'tags' ? COL_MIN.tags : colW[c]), 0),
    [colW],
  )

  const [papers, setPapers] = useState<Paper[] | null>(null)
  const [total, setTotal] = useState(0)
  /* The open paper is in the URL, which makes opening the inspector a step
     back can undo — and reading down a list of rows one step, not one per
     row: the first pick pushes, the rest replace. */
  const [active, setActive] = useDrillId('paper')
  const [tags, setTags] = useState<{ name: string; count: number }[]>([])
  const [adding, setAdding] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  /* Bumped when this view changes a paper the inspector is already showing —
     a star pressed on the row behind it — so the panel re-reads instead of
     going on drawing the fact it loaded with. */
  const [inspectorStamp, setInspectorStamp] = useState(0)
  const [sharing, setSharing] = useState(false)

  const debouncedQ = useDebounced(q, 220)
  const project = projects.find((p) => p.id === projectId)
  /* Both project-shaped scopes. The rows on screen are one project's papers in
     either, so everything that files, unfiles, drags out of, or dates against a
     project holds on the shelf exactly as it does on the full list — and the
     two used to be told apart by the same test in nine places. */
  const inProject = scope === 'project' || scope === 'project-starred'

  // The counts in the tag picker are only true as of the last read, and a tag
  // can vanish outright once the last paper wearing it is retagged or deleted.
  // Re-read the whole list rather than trying to keep a running tally in sync.
  const loadTags = useCallback(async () => {
    const rows = await api.tags().catch(() => [])
    setTags(rows)
    // If the tag being filtered by is one of the ones that just went away,
    // leaving it selected pins the table to an empty result with nothing in
    // the menu to explain why. Fall back to "any tag".
    setTag((cur) => (cur && !rows.some((t) => t.name === cur) ? '' : cur))
  }, [])

  const load = useCallback(async () => {
    const res = await withToast(
      api.papers({
        project: inProject ? projectId : scope === 'unfiled' ? 'unfiled' : undefined,
        q: debouncedQ || undefined,
        status: status && status !== 'nopdf' ? status : undefined,
        has_pdf: status === 'nopdf' ? false : undefined,
        tag: tag || undefined,
        starred: scope === 'starred' || scope === 'project-starred' ? true : undefined,
        anchor: scope === 'anchors' ? true : undefined,
        analyzed: onlyUnparsed ? false : undefined,
        // Your score lives in your verdict notes, not the papers table: that
        // order is put on here, over the list as it comes.
        sort: sort === 'score' ? 'added' : sort,
        desc,
      }),
    )
    if (res) {
      setPapers(res.papers)
      setTotal(res.total)
    }
    // Every edit that can move a count — a retag, a delete, an import, a
    // parse — comes back through here, so this is the one place that has to
    // remember to ask again.
    void loadTags()
  }, [scope, inProject, projectId, debouncedQ, status, tag, sort, desc, onlyUnparsed, loadTags])

  useEffect(() => {
    setPapers(null)
    void load()
  }, [load])

  /* Standing is looked up in the background, once per list, for the papers
     that have none — the library predates it — and the rows are read again as
     each batch lands. */
  const anyUnknown = !!papers?.some((p) => !p.standing)
  const fillScope = inProject ? projectId : ''
  useEffect(() => {
    if (!anyUnknown || askedStanding.has(fillScope)) return
    askedStanding.add(fillScope)
    api.fillStanding(fillScope).catch(() => {})
  }, [anyUnknown, fillScope])
  const standingDone = useStore((st) => st.jobs.filter((j) => j.kind === 'standing' && j.status === 'done').length)
  const lastStandingDone = useRef(standingDone)
  useEffect(() => {
    if (standingDone > lastStandingDone.current) void load()
    lastStandingDone.current = standingDone
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [standingDone])

  /* Filing a paper moves three numbers that are read from three different
     routes: this list, the rail's per-project counts, and the unfiled tally in
     the toolbar. All three have to be asked again. Reloading one and trusting
     the rest to follow is how the rail came to go on printing what it read at
     boot while papers moved out from under it. */
  const refreshMembership = useCallback(async () => {
    await Promise.all([reloadProjects(), reloadHealth()])
    void load()
  }, [reloadProjects, reloadHealth, load])

  /* A paper dropped on a project in the rail leaves this list, and the drop
     happened somewhere this view cannot see. Reload — but without blanking the
     table first, the way a filter change does: the rows on screen are still
     true, one of them is simply on its way out. */
  useEffect(() => {
    if (membershipStamp > 0) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membershipStamp])

  const maxDepth = useMemo(() => Math.max(1, ...(papers ?? []).map((p) => p.depth ?? 0)), [papers])
  const checked = papers?.filter((p) => selection.includes(p.id)) ?? []
  const empty = selection.length === 0
  const allStarred = checked.length > 0 && checked.every((p) => p.starred)
  const allAnchored = checked.length > 0 && checked.every((p) => p.anchor)

  /**
   * Which row a range is measured from.
   *
   * Shift-click means "from the last row I picked to this one", so the table
   * has to remember which row that was. It is the row you last picked on its
   * own — never one swept up by a range — so successive shift-clicks all
   * measure from the same end. Moving the anchor to wherever a range happened
   * to finish makes the second shift-click measure from the end of the first,
   * and the run walks off down the list a screen at a time.
   */
  const anchor = useRef<string | null>(null)

  /**
   * A run of boxes being drawn through with the button down. Null between
   * gestures; while one is running it holds where the run started, which way
   * it is going, and the working set as it stood before the run began.
   *
   * The last of those three is what makes a sweep a sweep rather than a spray
   * of toggles. Every move recomputes the whole run from that starting set, so
   * the run is exactly the rows between where the button went down and where
   * the pointer is now — dragging back up puts the overshoot back, and a fast
   * drag, which reaches the browser as a handful of far-apart points, still
   * fills in every row it flew over. Toggling row by row as the pointer
   * arrived left gaps: a quick sweep down six rows ticked the first, the third
   * and the sixth.
   */
  const sweep = useRef<{ from: number; on: boolean; base: string[] } | null>(null)
  useEffect(() => {
    const stop = () => {
      sweep.current = null
    }
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    // Released outside the window, or the window taken away mid-sweep: either
    // way the button is no longer down, and a sweep left running would tick
    // every row the pointer later happened to cross.
    window.addEventListener('blur', stop)
    return () => {
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      window.removeEventListener('blur', stop)
    }
  }, [])

  /**
   * Put rows into the working set, or take them out, leaving the rest of it
   * alone.
   *
   * The set is assembled across scopes and filters — that is the whole point of
   * keeping it outside this view — so nothing here may speak for papers that are
   * not on screen. Read through the store rather than the render's copy: a
   * sweep fires faster than React redraws, and the second row of a sweep must
   * see what the first one did.
   */
  const setPicked = useCallback(
    (ids: string[], on: boolean) => {
      const sel = useStore.getState().selection
      select(on ? [...sel, ...ids.filter((id) => !sel.includes(id))] : sel.filter((id) => !ids.includes(id)))
    },
    [select],
  )

  /**
   * The run has reached this row: lay it out from where it started to here.
   *
   * Also where a run begins — one row long — so the press and every move after
   * it go through the same arithmetic and cannot disagree about what the run
   * covers.
   */
  const sweepTo = useCallback(
    (index: number) => {
      const run = sweep.current
      const rows = papers ?? []
      if (!run || index < 0 || index >= rows.length) return
      const [a, b] = run.from < index ? [run.from, index] : [index, run.from]
      const ids = rows.slice(a, b + 1).map((r) => r.id)
      select(
        run.on
          ? [...run.base, ...ids.filter((id) => !run.base.includes(id))]
          : run.base.filter((id) => !ids.includes(id)),
      )
      anchor.current = rows[index].id
    },
    [papers, select],
  )

  /**
   * One row, picked with the mouse.
   *
   * Plain, it toggles, and becomes the end a later range is measured from.
   * With shift, every row between the anchor and this one takes the state this
   * row was heading for — on if it was off, off if it was on — so the same
   * gesture both extends a run and takes one back out: shift-click the far end
   * of a run you have already picked and the whole run clears. The anchor does
   * not move, so a run can be re-measured from the same end as many times as
   * it takes.
   *
   * With no anchor yet, or a range whose other end has since been filtered off
   * the screen, shift is simply a click: there is no run to extend, and
   * guessing at one would tick rows nobody pointed at.
   */
  const pick = useCallback(
    (id: string, range: boolean) => {
      const rows = papers ?? []
      const on = !useStore.getState().selection.includes(id)
      const to = rows.findIndex((p) => p.id === id)
      const from = range && anchor.current ? rows.findIndex((p) => p.id === anchor.current) : -1
      if (from >= 0 && to >= 0) {
        const [a, b] = from < to ? [from, to] : [to, from]
        setPicked(
          rows.slice(a, b + 1).map((p) => p.id),
          on,
        )
        return
      }
      setPicked([id], on)
      anchor.current = id
    },
    [papers, setPicked],
  )

  /**
   * Put papers on the star shelf, or take them off.
   *
   * A run of rows has to move in one direction, and the only one that never
   * surprises is: star them all, unless they are already all starred, in which
   * case clear them. Flipping each row on its own turns "star these" into a
   * half-on, half-off set nobody asked for.
   *
   * The rows redraw before the server answers. A star is a checkbox in every
   * way that matters, and a checkbox that waits on a round trip feels broken —
   * so it is drawn now and put right by a reload if the call fails.
   */
  /** Anchor papers: ones you know well. New papers are explained through them. */
  const markAnchor = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      const on = !ids.every((id) => (papers ?? []).find((p) => p.id === id)?.anchor)
      setPapers((rows) => rows && rows.map((p) => (ids.includes(p.id) ? { ...p, anchor: on } : p)))
      const r = await withToast(api.anchorPapers(ids, on))
      if (!r) return void load()
      void reloadHealth()
      useStore.getState().toast(
        on
          ? `${ids.length} paper${ids.length === 1 ? '' : 's'} marked as anchor${ids.length === 1 ? '' : 's'} — new reads are explained through them`
          : `${ids.length} anchor${ids.length === 1 ? '' : 's'} removed`,
        'ok',
      )
      if (scope === 'anchors' && !on) void load()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [papers, load, scope],
  )

  const star = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      const on = !ids.every((id) => (papers ?? []).find((p) => p.id === id)?.starred)
      setPapers((rows) => rows && rows.map((p) => (ids.includes(p.id) ? { ...p, starred: on } : p)))
      const r = await withToast(api.starPapers(ids, on))
      track('star', { surface: 'library', meta: { mode: on ? 'on' : 'off' } }, 0, ids.length)
      if (!r) {
        void load() // the optimistic rows are a lie now — go and ask
        return
      }
      // Two counts are the shelf's size: the whole of it on the toolbar, and
      // this project's share of it on the button beside the project. Both just
      // changed, and they are read from different routes.
      void reloadHealth()
      void reloadProjects()
      // A star is its own feedback on one row. On a set of them the rows are
      // scattered down a list you may not be able to see all of, so say it.
      if (ids.length > 1) {
        useStore.getState().toast(`${ids.length} papers ${on ? 'starred' : 'unstarred'}`, 'ok')
      }
      // Standing on the shelf, an unstarred paper is no longer part of this
      // list. Re-read so it leaves rather than sitting there as an empty star.
      if ((scope === 'starred' || scope === 'project-starred') && !on) void load()
      // The inspector is showing one of these and holds its own copy.
      setInspectorStamp((n) => n + 1)
    },
    [papers, load, reloadHealth, reloadProjects, scope],
  )

  /* Opening a paper that has no file yet. Most papers added by DOI arrive
   * without one even when a free copy sits on arXiv or the ACL Anthology, and
   * a double-click that did nothing at all was indistinguishable from a broken
   * list. So it goes and looks first, and says so when there is nothing. */
  const [fetching, setFetching] = useState('')
  // What the list is called in the reader's "Up next".
  const listLabel = scope === 'starred' || scope === 'project-starred' ? `★ starred${inProject ? ` · ${project?.name ?? ''}` : ''}`
    : scope === 'anchors' ? 'anchor papers' : scope === 'unfiled' ? 'unfiled papers'
      : inProject ? `${project?.name ?? 'project'} · library` : 'all papers'
  const openPaper = useCallback(
    async (p: Paper) => {
      if (p.has_pdf) return navigate(`/paper/${p.id}`)
      if (fetching) return
      setFetching(p.id)
      const { toast } = useStore.getState()
      toast(`Looking for a free PDF of ${p.title.slice(0, 60)}…`)
      try {
        await api.fetchPdf(p.id)
        navigate(`/paper/${p.id}`)
      } catch (e) {
        toast(`${(e as Error).message}${p.url ? ' — the publisher page is linked in the details panel' : ''}`, 'err')
        setActive(p.id)
        void load()
      } finally {
        setFetching('')
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetching, load, navigate, listLabel, papers, sort, desc],
  )

  /* A PDF dropped from the desktop onto a row with no file: stored on that
   * paper. The answer to a paper it cannot fetch, without opening the panel.
   * Only a drag carrying files counts — a row dragged onto a row is a paper
   * being filed, and passes through untouched. */
  const [fileOver, setFileOver] = useState('')
  const [attaching, setAttaching] = useState('')
  const carriesFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files')
  const attachDropped = useCallback(
    async (p: Paper, files: FileList) => {
      const file = Array.from(files).find((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name))
      const { toast } = useStore.getState()
      if (!file) return toast('Drop a PDF file to attach it', 'err')
      setAttaching(p.id)
      const r = await withToast(api.attachPdf(p.id, file))
      setAttaching('')
      if (r) {
        toast(`PDF attached to ${p.title.slice(0, 60)} · ${r.page_count} pages`, 'ok')
        setInspectorStamp((n) => n + 1)
        void load()
        void reloadHealth()
      }
    },
    [load, reloadHealth],
  )

  /* `S` is the shelf, from the keyboard.
   *
   * It acts on the row the inspector is showing — the one you are looking at —
   * and, when that row is in the working set, on the whole set with it. That is
   * the rule a drag already follows: gesture at something in the set and the
   * set comes too. With nothing open it takes the set on its own, so rows
   * ticked from the keyboard can be shelved without reaching for the mouse. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 's' || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (['INPUT', 'TEXTAREA'].includes(el.tagName) || el.isContentEditable)) return
      // A dialog is open over the table — the delete confirmation, the parse
      // run. A bare letter belongs to whatever is in front, and silently
      // starring rows behind a modal is the kind of thing you only find out
      // about later.
      if (document.querySelector('[role="dialog"]')) return
      const ids = active ? (selection.includes(active) ? selection : [active]) : selection
      if (ids.length === 0) return
      e.preventDefault()
      void star(ids)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, selection, star])

  /**
   * The hover on an age cell: the stamp itself, and — since the same paper can
   * have arrived on different days in different projects — which list this is
   * the date for.
   */
  const arrivedOn = (p: Paper) => {
    const t = Date.parse(p.added_here ?? p.added_at)
    if (!t) return ''
    const when = new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    return inProject
      ? `Added to ${project?.name ?? 'this project'} on ${when}`
      : `Added to the library on ${when}`
  }

  /**
   * A sortable header. Clicking the column you are already in turns it around
   * rather than doing nothing — for a column like State both ends are a real
   * question ("what have I not got to" / "what is finished"), and a rank you
   * cannot reverse only answers one of them. The caret keeps its place in the
   * row whether or not this is the sorted column, so no header changes width
   * under the pointer on the way to a click.
   */
  /**
   * A column's right-hand edge, widened into something a pointer can catch.
   *
   * Every column carries one except the boxes, which are the width of a
   * checkbox and nothing else, and Tags, whose right edge is the table's own —
   * it is the column that absorbs the slack, so there is no width of its own to
   * set. The same gesture as the reader's rails, and the same helper behind it,
   * which is what guarantees the drag ends when it ends rather than leaving the
   * document unselectable.
   */
  const grip = (col: Col) =>
    col === 'pick' || col === 'tags' ? null : (
      <span
        className={`col-grip${gripping === col ? ' on' : ''}`}
        title="drag to set this column's width · double-click to put it back"
        onPointerDown={grabCol(col)}
        /* The header sorts on click, and a drag that ends where it started is
           still a click. Neither the press nor the release belongs to it. */
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => {
          e.stopPropagation()
          resetCol(col)
        }}
      />
    )

  const shownPapers = useMemo(() => {
    if (sort !== 'score' || !papers) return papers
    const v = (id: string) => (takes[id] ? takeScore(takes[id].body)?.value ?? -1 : -1)
    return [...papers].sort((a, b) => (desc ? v(b.id) - v(a.id) : v(a.id) - v(b.id)))
  }, [papers, sort, desc, takes])

  const sortBtn = (
    key: ColSort,
    label: string,
    opts: { className?: string; title?: string } = {},
  ) => (
    <th
      className={`sortable${sort === key ? ' sorted' : ''}${opts.className ? ` ${opts.className}` : ''}`}
      title={opts.title}
      aria-sort={sort === key ? (desc ? 'descending' : 'ascending') : 'none'}
      onClick={() => {
        if (sort === key) setDesc((d) => !d)
        else {
          setSort(key)
          setDesc(SORT_DESC[key])
        }
      }}
    >
      {label}
      {/* On the sorted column the caret is the direction the list is in; on any
          other it is the direction that column would open in, so the hint you
          get on hover is the one the click honours. */}
      <span className={`sort-caret${sort === key ? ' on' : ''}`} aria-hidden>
        {(sort === key ? desc : SORT_DESC[key]) ? '▼' : '▲'}
      </span>
      {grip(key)}
    </th>
  )

  return (
    <div className="view">
      {global && (
        <PageHead title="All papers">
          Every paper in the library, whichever project it is filed under.
        </PageHead>
      )}
      <div className="toolbar">
        {/* ★ here is offered the way `unfiled` is — only when there is something
            in it — because a button that is always there and usually empty
            teaches you to stop reading it. It stays while it is the scope you
            are in, so taking the last star off does not delete the way out.
            ★ starred is always here: the first star needs a visible place to
            land. */}
        <Segmented label="Which papers" value={scope} onChange={setScope}
          options={[
            ...(global ? [] : [{
              key: 'project' as const, label: project?.name ?? 'project', title: project?.name, disabled: !projectId,
            }]),
            ...(!global && projectId && ((project?.starred_count ?? 0) > 0 || scope === 'project-starred') ? [{
              key: 'project-starred' as const, label: '★ here', count: project?.starred_count,
              title: `the star shelf, narrowed to ${project?.name ?? 'this project'} — the same stars, this project's share of them`,
            }] : []),
            { key: 'all' as const, label: 'all papers' },
            ...((health?.counts.unfiled ?? 0) > 0 ? [{
              key: 'unfiled' as const, label: 'unfiled', count: health?.counts.unfiled,
              title: 'papers no project has claimed — file them from here, or drag them onto a project',
            }] : []),
            {
              key: 'starred' as const, label: '★ starred', count: health?.counts.starred,
              title: 'the star shelf — papers kept within reach, whichever project they are filed under',
            },
            ...((health?.counts.anchors ?? 0) > 0 || scope === 'anchors' ? [{
              key: 'anchors' as const, label: '⚓ anchors', count: health?.counts.anchors,
              title: 'papers you know well — new papers are explained through the ones most like them',
            }] : []),
          ]} />

        <input
          id="library-search"
          className="input grow"
          value={q}
          placeholder="Search titles, abstracts, venues…    ⌘K"
          onChange={(e) => setQ(e.target.value)}
          style={{ maxWidth: 340 }}
        />

        <select className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">any state</option>
          <option value="unread">unread</option>
          <option value="to_read">to read</option>
          <option value="reading">reading</option>
          <option value="paused">paused</option>
          <option value="read">read</option>
          <option value="nopdf">no PDF</option>
        </select>

        <select className="select" value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">any tag</option>
          {tags.map((t) => (
            <option key={t.name} value={t.name}>
              {t.name} ({t.count})
            </option>
          ))}
        </select>

        <FilterChip on={onlyUnparsed} onClick={() => setOnlyUnparsed(!onlyUnparsed)}
          title="Only papers the model has not yet read into an advance record (what each paper started from, did, and found)">not AI-parsed</FilterChip>

        <div className="topbar-spacer" />

        <button className="btn primary" onClick={() => setAdding(true)}>
          Add papers
        </button>
        <button className="btn" onClick={() => setParsing(true)} disabled={(papers?.length ?? 0) === 0}
          title="Have the model read papers into advance records — what each started from, what it did, what it found. Feeds the maps and the Studio">
          AI-parse papers
        </button>
      </div>

      {/* Always mounted, never conditional. Ticking the first checkbox used to
          bring this row into existence and shove the table down by its height,
          so the row you were aiming at moved out from under the pointer at the
          moment you hit it — the one moment a list must not move. It costs a
          strip of chrome to hold the space; it buys a list that never jumps,
          and somewhere for "what does selecting do?" to be answered before
          anything is selected. */}
      {sharing && (
        <ShareModal
          ids={selection}
          defaultIntro={inProject && project ? `Papers on ${project.name}:` : ''}
          onClose={() => setSharing(false)}
        />
      )}
      <div className={`selection-tray${empty ? ' idle' : ''}`}>
          <span className="micro">Working set</span>
          <span className="chip">
            {empty ? 'nothing selected' : `${selection.length} paper${selection.length === 1 ? '' : 's'}`}
          </span>
          <button className="btn tiny" disabled={empty} onClick={() => navigate('/studio')}
            title="Brainstorm from the ticked papers: the Studio reads them first">
            Use in Studio →
          </button>
          <button
            className="btn tiny"
            disabled={empty}
            onClick={() => setSharing(true)}
            title="Copy the working set to send outside — each paper's title, link and a one-line description"
          >
            ↗ Share
          </button>
          {/* The keypress is faster once you know it exists, and nothing about
              a row of stars says a whole set can move at once. Same act, said
              out loud — and the label tells you which way it will go. */}
          <button
            className="btn tiny"
            disabled={empty}
            title={`${allStarred ? 'take the working set off' : 'put the working set on'} the star shelf — or press S`}
            onClick={() => void star(selection)}
          >
            {allStarred ? '☆ Unstar' : '★ Star'}
          </button>
          <button
            className="btn tiny"
            disabled={empty}
            title={`${allAnchored ? 'stop using these as anchors' : 'mark as anchors — papers you know well; new papers are explained through the ones most like them'}`}
            onClick={() => void markAnchor(selection)}
          >
            {allAnchored ? '⚓ Unanchor' : '⚓ Anchor'}
          </button>
          <MoveTo
            ids={selection}
            from={inProject ? projectId : ''}
            disabled={empty}
            onDone={load}
          />
          {projectId && !inProject && !global && (
            <button
              className="btn tiny"
              disabled={empty}
              onClick={async () => {
                await withToast(api.addToProject(projectId, selection), `Filed under ${project?.name}`)
                await refreshMembership()
              }}
            >
              File under <span className="ellipsis" style={{ maxWidth: 120 }}>{project?.name}</span>
            </button>
          )}
          {projectId && inProject && (
            <button
              className="btn tiny"
              disabled={empty}
              title="take these out of this project — they stay in the library"
              onClick={async () => {
                /* Count what actually happened. This used to swallow every
                   error and then report the length of the selection, so a
                   removal that failed outright still read as a removal — the
                   same lie as a count that will not move. */
                const done: string[] = []
                for (const id of selection) {
                  if (await api.removeFromProject(projectId, id).then(() => true, () => false))
                    done.push(id)
                }
                const { toast } = useStore.getState()
                if (done.length === selection.length) {
                  toast(`Removed ${done.length} from ${project?.name}`, 'ok')
                } else {
                  toast(
                    `Removed ${done.length} of ${selection.length} — ${
                      selection.length - done.length
                    } could not be taken out`,
                    done.length ? 'info' : 'err',
                  )
                }
                clearSelection()
                await refreshMembership()
              }}
            >
              Remove from project
            </button>
          )}
          <button className="btn tiny danger" disabled={empty} onClick={() => setDeleting(true)}>
            Delete…
          </button>
          <button className="btn ghost tiny" disabled={empty} onClick={clearSelection}>
            clear
          </button>
          {/* The row already exists to answer "what does picking do?" before
              anything is picked. While it has nothing to act on, it can answer
              the question under that one too — how to pick more than one — and
              then get out of the way the moment there is a set to act on. */}
          {empty && (
            <span className="tray-hint micro">
              drag down the boxes · <b>shift</b>-click to extend · <b>{MOD}</b>-click a row
            </span>
          )}
      </div>

      <div className={`split${active ? '' : ' no-inspector'}`}>
        <div className="pane">
          {papers === null ? (
            <div className="pad">
              <Spinner label="loading library" />
            </div>
          ) : papers.length === 0 ? (
            scope === 'unfiled' && !q && !status && !tag ? (
              // Reaching the bottom of this pile is worth saying plainly, and
              // it is the one empty list in the app that is good news.
              <Empty glyph="◍" title="Everything is filed">
                No paper in the library is sitting outside a project.
              </Empty>
            ) : scope === 'project-starred' && !q && !status && !tag ? (
              // Reachable by taking the last star off while standing here, or
              // by carrying the scope to a project that has none.
              <Empty glyph="☆" title={`Nothing starred in ${project?.name ?? 'this project'}`}>
                Star a paper filed here — the ☆ at the head of its row, or <b>S</b> — and it lands
                on this shelf and on the library-wide ★ one, which is the same shelf.
              </Empty>
            ) : scope === 'starred' && !q && !status && !tag ? (
              // An empty shelf is not a failed search — it is a shelf nobody
              // has put anything on yet, so it says how to.
              <Empty glyph="☆" title="Nothing is starred yet">
                Star a paper — the ☆ at the head of its row, or <b>S</b> on the row you have open —
                and it lands here, whichever project it is filed under.
              </Empty>
            ) : (
              <Empty
                glyph="≡"
                title={q || status || tag ? 'Nothing matches those filters' : 'The library is empty'}
                action={
                  <button className="btn primary" onClick={() => setAdding(true)}>
                    Add papers
                  </button>
                }
              >
                {q || status || tag
                  ? 'Loosen a filter, or search all papers rather than this project.'
                  : 'Paste an arXiv id or DOI, drop in a PDF, or import a Zotero library.'}
              </Empty>
            )
          ) : (
            <table className="table" style={{ minWidth: tableMin }}>
              {/* Fixed layout, from here and nowhere else. It is what makes a
                  width the reader set the width they get — without it the
                  browser re-measures every column against its contents on every
                  filter, and a table that re-shapes itself under a drag cannot
                  be dragged. Tags takes no width: it is the elastic one, and
                  gets whatever the rest leave. */}
              <colgroup>
                {COLS.map((c) => (
                  <col key={c} style={c === 'tags' ? undefined : { width: colW[c] }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {/* The whole cell is the switch, here as in every row below
                      it — and it now says which of the three things it is: none
                      of this list picked, some of it, all of it. Half-ticked is
                      not decoration: without it, picking four rows out of forty
                      left this box looking exactly as it does when nothing is
                      picked at all.

                      Clearing it takes only the rows on screen back out. It
                      used to empty the working set outright, which quietly
                      threw away everything picked under another filter — the
                      one thing a set assembled across scopes must never do. */}
                  <th
                    className="pick"
                    title={
                      checked.length === papers.length
                        ? 'take this list back out of the working set'
                        : 'put every row on this list into the working set'
                    }
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      e.preventDefault()
                      setPicked(papers.map((p) => p.id), checked.length < papers.length)
                      anchor.current = null
                    }}
                  >
                    <input
                      type="checkbox"
                      ref={(el) => {
                        if (el) el.indeterminate = checked.length > 0 && checked.length < papers.length
                      }}
                      checked={checked.length === papers.length && papers.length > 0}
                      onChange={(e) => setPicked(papers.map((p) => p.id), e.target.checked)}
                      aria-label="select all"
                    />
                  </th>
                  {/* Narrow, and first: the shelf mark is the one thing in the
                      row you set rather than read, and it belongs where the eye
                      already stops on its way in from the checkbox. */}
                  {sortBtn('star', '★', {
                    className: 'star-col',
                    title: 'The star shelf — starred first. Click a star to shelve a paper, or press S',
                  })}
                  <th className="star-col anchor-col" title="Anchors — papers you know well; new papers are explained through the ones most like them. Click a row's ⚓ to make it one">
                    ⚓
                  </th>
                  {sortBtn('state', 'State', {
                    title: 'Where you are with it, and how far a machine has got — ranks least read first',
                  })}
                  {sortBtn('title', 'Paper', { title: 'The title it was published under — ranks A→Z' })}
                  {/* Not sortable, and next to the title rather than off at the
                      end: it is the second half of the same sentence. A title
                      says what a paper is called and this says what it did, and
                      the pair is what makes a list of forty rows readable
                      without opening any of them.

                      There is no order in a sentence to rank on. What you would
                      reach for — "which of these has been read?" — is the mark
                      in the Marks column, and it already ranks. */}
                  <th title="What the paper did, in the one line its parse wrote down — hover a cell for the whole of it">
                    TL;DR
                    {grip('tldr')}
                  </th>
                  {sortBtn('score', 'Score', {
                    className: 'num',
                    title: 'Your score out of 5, from your verdict: claims that held and challenges the paper survived — highest first. Blank until you have judged something',
                  })}
                  {sortBtn('year', 'Year', { title: 'The year it was published — newest first' })}
                  {sortBtn('standing', 'Standing', {
                    title:
                      'What the field says before you read it: top venue, top lab, citations and well-known authors, from OpenAlex — strongest first. A prior, not a verdict',
                  })}
                  {sortBtn('added', 'Added', {
                    className: 'num',
                    title:
                      inProject
                        ? `How long it has been in ${project?.name ?? 'this project'} — newest first. A paper keeps its own arrival date in each project it belongs to`
                        : 'How long it has been in the library — newest first',
                  })}
                  {sortBtn('ply', 'Ply', {
                    className: 'num',
                    title: 'How many advances deep this sits in the lineage — deepest first',
                  })}
                  {sortBtn('marks', 'Marks', {
                    title: 'What the margin holds — highlights, notes, and whether the advance record is parsed. Most marked first',
                  })}
                  {/* Not sortable: filing is a set, not a quantity, and ranking
                      rows by how many projects claim them answers no question
                      anybody asks of a library. */}
                  <th
                    title={
                      inProject
                        ? 'the other projects each paper is also filed under — click a cell to change it'
                        : 'which projects each paper is filed under — click a cell to change it'
                    }
                  >
                    Projects
                    {grip('projects')}
                  </th>
                  {sortBtn('tags', 'Tags', { title: 'How many tags the paper wears — most tagged first' })}
                </tr>
              </thead>
              <tbody>
                {shownPapers!.map((p, i) => (
                  <Fragment key={p.id}>
                  <tr
                    className={`${active === p.id ? 'selected' : ''} ${selection.includes(p.id) ? 'checked' : ''}${fileOver === p.id ? ' file-over' : ''}`}
                    /* A bare click opens the paper; held down, the two keys
                       every list on this machine already answers to pick it
                       instead. That matters more than a shortcut usually does
                       here, because even a widened box is a small target at
                       the far left of a wide row — with a modifier held, the
                       target is the whole row. Neither one moves the open paper: you are building
                       a set, not reading. */
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey) return pick(p.id, false)
                      if (e.shiftKey) return pick(p.id, true)
                      setActive(p.id)
                    }}
                    /* Shift-clicking inside a table is also how the browser is
                       told to select the text between two points. Left alone,
                       every range pick came with a blue smear across half the
                       list. */
                    onMouseDown={(e) => {
                      if (e.shiftKey) e.preventDefault()
                    }}
                    onDoubleClick={() => void openPaper(p)}
                    draggable
                    /* Drag a row that is in the working set and the whole set
                       comes with it — that is what a working set is for. Drag
                       one that is not and only that row travels, leaving the
                       set you had assembled untouched. */
                    onDragStart={(e) =>
                      startPaperDrag(
                        e,
                        selection.includes(p.id) ? selection : [p.id],
                        inProject ? projectId : '',
                      )
                    }
                    onDragEnd={endDrag}
                    onDragOver={(e) => {
                      if (p.has_pdf || !carriesFiles(e)) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = 'copy'
                      if (fileOver !== p.id) setFileOver(p.id)
                    }}
                    onDragLeave={(e) => {
                      if (fileOver === p.id && !e.currentTarget.contains(e.relatedTarget as Node)) setFileOver('')
                    }}
                    onDrop={(e) => {
                      if (p.has_pdf || !carriesFiles(e)) return
                      e.preventDefault()
                      e.stopPropagation()
                      setFileOver('')
                      void attachDropped(p, e.dataTransfer.files)
                    }}
                  >
                    {/* The cell is the target, not the box inside it. A near
                        miss on the checkbox used to land on the row and open
                        the paper — the one thing a miss must not do, since it
                        moves the inspector and the list under the pointer. The
                        box gives up the pointer (the cell takes it whole) and
                        keeps the keyboard: space still ticks a focused row.

                        Held down, the pointer sweeps: press on one box, drag
                        down the column, and the run takes what the first box
                        took. `draggable={false}` keeps that gesture from being
                        read as the start of a drag to a project — which is
                        what the rest of the row does with a held button. */}
                    <td
                      className="pick"
                      draggable={false}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return
                        e.preventDefault()
                        // Touch captures the pointer to the element it started
                        // on, which would make a sweep a one-row gesture.
                        if (e.currentTarget.hasPointerCapture?.(e.pointerId))
                          e.currentTarget.releasePointerCapture(e.pointerId)
                        if (e.shiftKey) {
                          sweep.current = null
                          pick(p.id, true)
                          return
                        }
                        sweep.current = {
                          from: i,
                          on: !selection.includes(p.id),
                          base: useStore.getState().selection,
                        }
                        sweepTo(i)
                      }}
                      onPointerEnter={() => sweepTo(i)}
                    >
                      <input
                        type="checkbox"
                        checked={selection.includes(p.id)}
                        onChange={() => pick(p.id, false)}
                        aria-label={`select ${p.title}`}
                      />
                    </td>
                    {/* Its own toggle, like the checkbox beside it: a click
                        here is about this row, even when a dozen others are
                        ticked. The set moves by the button in the tray, or by
                        the key — gestures that are already about a set. */}
                    <td onClick={(e) => e.stopPropagation()}>
                      <button
                        className={`star-btn${p.starred ? ' on' : ''}`}
                        onClick={() => void star([p.id])}
                        aria-pressed={p.starred}
                        aria-label={`${p.starred ? 'unstar' : 'star'} ${p.title}`}
                        title={
                          p.starred
                            ? 'on the star shelf — click to take it off'
                            : 'keep this within reach — it joins the ★ starred list'
                        }
                      >
                        {p.starred ? '★' : '☆'}
                      </button>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <button
                        className={`star-btn anchor-btn${p.anchor ? ' on' : ''}`}
                        onClick={() => void markAnchor([p.id])}
                        aria-pressed={!!p.anchor}
                        aria-label={`${p.anchor ? 'stop using as an anchor' : 'make an anchor'}: ${p.title}`}
                        title={p.anchor ? 'an anchor — a paper you know well; click to stop' : 'make it an anchor — a paper you know well, that new ones are explained through'}
                      >
                        ⚓
                      </button>
                    </td>
                    <td>
                      <PaperState status={p.status} ai={p.ai ?? ''} pdf={p.has_pdf} attaching={attaching === p.id} dropping={fileOver === p.id} />
                    </td>
                    <td>
                      <div className="cell-title">
                        {plainTitle(p.title)}
                      </div>
                      <div className="cell-sub">
                        {p.author_line}
                        {p.venue ? ` · ${p.venue}` : ''}
                      </div>
                    </td>
                    <td>
                      {/* Your take first, when you have one: it is the paper as you now see it. */}
                      {takes[p.id] && <TakeLine body={takes[p.id].body} />}
                      <Tldr paper={p} />
                    </td>
                    <td className="num"><ScoreBadge body={takes[p.id]?.body} /></td>
                    <td className="num">{p.year ?? '—'}</td>
                    <td className="standing-td">
                      <StandingCell s={p.standing} />
                    </td>
                    <td className="num" title={arrivedOn(p)}>
                      {age(p.added_here ?? p.added_at)}
                    </td>
                    <td className="num">
                      <span className="plybar" title={`depth ${p.depth ?? 0}`}>
                        {Array.from({ length: Math.min(6, maxDepth) }, (_, i) => (
                          <i
                            key={i}
                            className={i < (p.depth ?? 0) ? 'on' : ''}
                            style={{ height: `${4 + i * 1.6}px` }}
                          />
                        ))}
                      </span>
                    </td>
                    <td>
                      <span className="cell-marks tiny faint mono">
                        {p.analyzed ? <span style={{ color: 'var(--accent)' }} title="advance record parsed">⑂</span> : '·'}
                        {p.annotation_count > 0 ? `✎${p.annotation_count}` : ''}
                        {p.note_count > 0 ? ` ✱${p.note_count}` : ''}
                      </span>
                    </td>
                    <td className="filing-cell" onClick={(e) => e.stopPropagation()}>
                      <FilingCell
                        paper={p}
                        here={inProject ? projectId : ''}
                        onChanged={refreshMembership}
                      />
                    </td>
                    <td className="tags-cell">
                      <div className="chip-row">
                        {p.tags.slice(0, 3).map((t) => (
                          <span key={t} className="chip dim" title={t}>
                            {t}
                          </span>
                        ))}
                        {/* The row draws at most three chips. Now that the column
                            ranks on how many a paper wears, the ones it cannot
                            show still have to be counted somewhere, or the order
                            looks arbitrary among rows that all show three. */}
                        {p.tags.length > 3 && (
                          <span className="chip dim" title={p.tags.join(', ')}>
                            +{p.tags.length - 3}
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                  {paperNotes[p.id]?.length ? (
                    <PaperNotesRow notes={paperNotes[p.id]} span={COLS.length - 4} />
                  ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
          {papers && papers.length > 0 && (
            <div className="pad micro">
              {papers.length} of {total} shown
            </div>
          )}
        </div>

        {active && (
          <PaperInspector
            paperId={active}
            refresh={inspectorStamp}
            onChanged={load}
            onDeleted={() => {
              setActive(null)
              void load()
              void reloadHealth()
            }}
          />
        )}
      </div>

      {adding && (
        <AddPapers
          projectId={inProject ? projectId : ''}
          onClose={() => setAdding(false)}
          onDone={() => {
            void load()
            void reloadHealth()
          }}
        />
      )}
      {deleting && (
        <ConfirmDelete
          ids={selection}
          known={papers ?? []}
          onCancel={() => setDeleting(false)}
          onDone={() => {
            setDeleting(false)
            if (active && selection.includes(active)) setActive(null)
            clearSelection()
            void load()
            void reloadHealth()
          }}
        />
      )}
      {parsing && (
        <ParseRun
          projectId={inProject ? projectId : ''}
          paperIds={selection}
          onClose={() => {
            setParsing(false)
            void load()
            void reloadHealth()
          }}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

/**
 * Send the working set to another project.
 *
 * The drag onto the rail is the faster gesture once you know it is there, and
 * nothing about a table of papers announces that its rows can be picked up. So
 * the same move is also a button, which is where anyone will look for it, and
 * which is the only one of the two that works from the keyboard.
 *
 * The list here is *other* projects. Moving something to where it already is is
 * not an act, and in `all` scope the neighbouring button already covers the
 * current project in one click.
 */
function MoveTo({
  ids,
  from,
  disabled,
  onDone,
}: {
  ids: string[]
  /** The project these papers are being taken out of, "" when the list is not
   *  a project's — then this can only add, never move. */
  from: string
  disabled: boolean
  onDone: () => void
}) {
  const { projects, projectId } = useStore()
  const [keep, setKeep] = useState(false)
  /* Same panel machinery as the per-row filing chips, so the two agree about
     where a menu opens and what closes it. */
  const { open, at, anchor: btn, pop, hide, toggle } = useAnchored<HTMLButtonElement>(240)

  const here = from || projectId
  const others = projects.filter((p) => p.id !== here)
  const source = projects.find((p) => p.id === from)
  const moving = Boolean(from) && !keep

  const pick = async (to: Project) => {
    hide()
    if (await movePapers({ ids, to, from, copy: keep })) onDone()
  }

  return (
    <span className="picker-anchor">
      <button
        ref={btn}
        className={`btn tiny${open ? ' on' : ''}`}
        disabled={disabled}
        title={
          from
            ? 'send them to another project — or drag rows onto one in the rail'
            : 'put them on a project’s desk — or drag rows onto one in the rail'
        }
        onClick={toggle}
      >
        {from ? 'Move to' : 'File under'} …
      </button>

      {open && at && (
        <div ref={pop} className="picker" style={{ left: at.left, top: at.top }} role="menu">
          <div className="picker-head micro">
            {moving ? 'move' : 'file'} {ids.length} paper{ids.length === 1 ? '' : 's'} under
          </div>
          {others.length === 0 ? (
            <div className="picker-blank tiny dim">
              There is only one project. Papers move between projects, so there is nowhere to send
              these yet.
            </div>
          ) : (
            others.map((p) => (
              <button key={p.id} className="picker-row" role="menuitem" onClick={() => void pick(p)}>
                <span className="tick" style={{ color: accentVar(p.accent) }} />
                <span className="ellipsis">{p.name}</span>
                <span className="count" title={`${p.paper_count ?? 0} papers`}>
                  {p.paper_count ?? 0}
                </span>
              </button>
            ))
          )}
          {from && others.length > 0 && (
            <label className="check picker-foot" title="a paper can sit on more than one desk">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              keep {ids.length === 1 ? 'it' : 'them'} in{' '}
              <span className="ellipsis" style={{ maxWidth: 110 }}>
                {source?.name ?? 'this project'}
              </span>
            </label>
          )}
        </div>
      )}
    </span>
  )
}

// ---------------------------------------------------------------------------

function ParseRun({
  projectId,
  paperIds,
  onClose,
}: {
  projectId: string
  paperIds: string[]
  onClose: () => void
}) {
  const [onlyMissing, setOnlyMissing] = useState(true)
  const [useSelection, setUseSelection] = useState(paperIds.length > 0)
  const [running, setRunning] = useState(false)
  const [log, setLog] = useState<{ text: string; tone?: 'ok' | 'err' }[]>([])
  const [done, setDone] = useState(0)
  const [total, setTotal] = useState(0)

  const run = async () => {
    setRunning(true)
    setLog([])
    setDone(0)
    setTotal(0)
    try {
      await stream(
        '/papers/analyze-batch',
        {
          paper_ids: useSelection ? paperIds : [],
          project_id: projectId,
          only_missing: onlyMissing,
        },
        (e) => {
          if (e.type === 'start') setTotal(e.total)
          if (e.type === 'item') {
            setDone(e.i)
            setLog((l) => [
              ...l,
              e.ok
                ? { text: `${String(e.i).padStart(3)} ✓ ${e.title.slice(0, 68)}`, tone: 'ok' as const }
                : { text: `${String(e.i).padStart(3)} ✕ ${e.title.slice(0, 40)} — ${e.error}`, tone: 'err' as const },
            ])
          }
          if (e.type === 'done') {
            setLog((l) => [...l, { text: `finished · ${e.relinked} reference(s) newly resolved into the map` }])
          }
        },
      )
    } catch (err) {
      useStore.getState().toast((err as Error).message, 'err')
    }
    setRunning(false)
  }

  return (
    <Modal
      title="Parse advance records"
      wide
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={running}>
            {running ? 'Running…' : 'Close'}
          </button>
          <button className="btn primary" onClick={run} disabled={running}>
            {running ? <Spinner /> : 'Start'}
          </button>
        </>
      }
    >
      <p className="tiny dim" style={{ lineHeight: 1.6, marginTop: 0 }}>
        Each paper is read as one move in the search — the state of the field before it, what it did, what
        it observed — and the works it advances past are matched against the library. This is what draws
        the lineage map. One model call per paper.
      </p>

      <label className="check" style={{ display: 'flex', marginBottom: 8 }}>
        <input type="checkbox" checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)} />
        Skip papers already parsed
      </label>
      {paperIds.length > 0 && (
        <label className="check" style={{ display: 'flex', marginBottom: 14 }}>
          <input type="checkbox" checked={useSelection} onChange={(e) => setUseSelection(e.target.checked)} />
          Only the {paperIds.length} papers in the working set
        </label>
      )}

      {total > 0 && (
        <div style={{ marginBottom: 10 }}>
          <div className="hstack micro" style={{ marginBottom: 4 }}>
            <span>
              {done} / {total}
            </span>
          </div>
          <Progress value={done} total={total} />
        </div>
      )}
      {log.length > 0 && <StreamLog lines={log} />}
    </Modal>
  )
}


/**
 * Where you are with a paper, and how far a machine has got with it.
 *
 * Two independent facts, and the old cell told neither: one grey dot for the
 * reading status, and the machine's work buried in a run of mono glyphs that
 * had to be decoded. They are the two questions asked of a library list —
 * "have I read this" and "is there anything to open" — so both are said in
 * words, and colour carries the answer rather than decorating it.
 *
 * The pip fills as the reading does: empty for untouched, a quarter for
 * skimmed, half for in progress, solid when read. Filling by *progress* rather
 * than by category means a column of them reads as a bar chart of what is left
 * to do without anyone having to learn the code.
 */
const STATUS_FILL: Record<PaperStatus, number> = {
  unread: 0,
  to_read: 0.1,
  reading: 0.5,
  paused: 0.5,
  read: 1,
}

const AI_LABEL: Record<AiState, string> = {
  '': 'not read by a model — nothing to open yet',
  partial: 'read, but the argument walk failed — the margin is empty',
  read: 'read: story, route and beacons are there',
}

/**
 * What the paper did, in one line.
 *
 * Nothing is written here and nothing is summarised here: this is the advance
 * the parse already wrote down, shown where the question is actually asked —
 * going down a list deciding what to open. Two lines, clamped to the same
 * height the title beside it takes, so adding the column did not make every
 * row taller; the whole sentence is a hover away.
 *
 * A paper nothing has read yet has no advance, and the cell borrows the head
 * of the abstract rather than sitting empty — a column of dashes teaches you
 * to stop looking at the column. It is set apart when it does, because an
 * abstract's first sentence is as likely to be about the field as about the
 * paper, and a borrowed line that reads like a parsed one is worse than a
 * blank.
 */
function Tldr({ paper }: { paper: Paper }) {
  const advance = (paper.tldr ?? '').trim()
  if (advance) return <div className="cell-tldr" title={advance}>{advance}</div>

  const lead = abstractLead(paper.abstract)
  if (!lead) return <span className="cell-tldr none">—</span>
  return (
    <div
      className="cell-tldr borrowed"
      title={`No advance parsed yet — this is the opening of the abstract.\n\n${lead}`}
    >
      {lead}
    </div>
  )
}

function PaperState({ status, ai, pdf, attaching = false, dropping = false }: {
  status: PaperStatus
  ai: AiState
  pdf: boolean
  attaching?: boolean
  dropping?: boolean
}) {
  const fill = STATUS_FILL[status] ?? 0
  return (
    <div className="state-cell">
      <span
        className={`read-pip ${status}${pdf ? '' : ' no-pdf'}`}
        style={{ ['--fill' as string]: `${fill * 100}%` }}
        title={pdf ? status : `${status} · no PDF stored`}
      />
      {/* Said in the row, not only on hover: without a file the reader has
          nothing to open, and a double-click is the moment that matters. */}
      {pdf ? (
        <span className={`read-word ${status}`}>{READING_LABEL[status] ?? status}</span>
      ) : (
        <span
          className="read-word no-pdf"
          title={`${status} · no PDF stored — double-click to look for a free copy, or drop a PDF on this row (or Upload PDF in the details panel)`}
        >
          {attaching ? <Spinner /> : dropping ? 'drop pdf' : 'no pdf'}
        </span>
      )}
      <span className={`ai-badge ${ai || 'none'}`} title={AI_LABEL[ai]}>
        ✦
      </span>
    </div>
  )
}


/** Your verdict on a paper, folded to a line: what to remember, and the score. */
function TakeLine({ body }: { body: string }) {
  const t = takeSummary(body)
  return (
    <div className="take-line" title="Your take on this paper — from your verdict">
      <span className="take-line-mark">Your take</span>
      {t.remember ? <span className="take-line-text">{t.remember}</span> : <span className="faint">no headline yet</span>}
      <Scoreline score={t.score} />
    </div>
  )
}


/**
 * A paper's own notes, under its row — always, wherever the paper is listed,
 * since a note on one paper belongs with that paper. Three at most, the rest
 * counted; anchored and starred ones first.
 */
function PaperNotesRow({ notes, span }: { notes: PaperNote[]; span: number }) {
  const [all, setAll] = useState(false)
  const shown = all ? notes : notes.slice(0, 3)
  return (
    <tr className="paper-notes-row" onClick={(e) => e.stopPropagation()}>
      <td colSpan={4} />
      <td colSpan={span}>
        <ul className="pnotes">
          {shown.map((n) => (
            <li key={n.id} className="pnote">
              <NoteScopeMark local />
              {n.anchor && <span className="pnote-flag" title="anchored">⚓</span>}
              {n.starred && <span className="pnote-flag star" title="starred">★</span>}
              <Link to={`/note/${n.id}`} className="pnote-title">{plainTitle(n.title) || n.gist.slice(0, 80) || 'untitled'}</Link>
              {n.tags.slice(0, 2).map((g) => <span key={g} className="chip dim tiny">{g}</span>)}
              <span className="pnote-when micro faint">{ago(n.updated_at)}</span>
            </li>
          ))}
          {notes.length > 3 && (
            <li><button className="pnote-more micro" onClick={() => setAll(!all)}>
              {all ? 'fewer' : `+${notes.length - 3} more notes`}
            </button></li>
          )}
        </ul>
      </td>
    </tr>
  )
}
