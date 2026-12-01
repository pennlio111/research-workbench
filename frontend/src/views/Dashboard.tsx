import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { Empty, Field, Modal, Spinner } from '../components/ui'
import { projectPath } from '../nav'
import { useStore, withToast } from '../store'
import type { HomeData, Project } from '../types'
import { nestProjects } from '../nest'
import { PageHead, Segmented } from '../components/controls'
import { KindPicker, kindChip, kindLabel } from '../components/ProjectKind'
import { STATE_WORD, StateLight, stateOf, stateWhy } from '../components/projectState'
import { MdField, roadmapCount } from '../components/MdField'
import { ago } from '../components/time'
import Discover from '../components/home/Discover'

type Scan = {
  repo_path: string
  name: string
  is_git: boolean
  has_trajectory: boolean
  states: number
  actions: number
  observations: number
  already_imported: boolean
  bound_project: { id: string; key: string; name: string } | null
}


/**
 * Home: the one screen above every project, read in a glance.
 *
 *   the week       time read (with the fortnight behind it), marks, ideas,
 *                  papers added, model spend — each a door to its page
 *   pick up        the papers you were in the middle of
 *   projects       where each stands: its current state, last step, the open
 *                  idea most worth a look, and its fortnight's rhythm
 *   waiting        the workbench (running, held for off-peak, notices), new
 *                  papers, your latest writing, open questions, and the
 *                  library's loose ends
 *
 * Every list is short and points to where the rest lives (api/home.py).
 */
export default function Dashboard() {
  const { projects: all, reloadProjects, health, jobsActive } = useStore()
  // The tutorial is made up: it has its own page (Tutorial, top right), not a
  // place among your projects.
  const projects = all.filter((p) => p.key !== 'tutorial')
  const demo = all.find((p) => p.key === 'tutorial')
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  // ?new=1 is how the rail's ＋ and the palette ask for a new project.
  const showNew = params.get('new') === '1'
  const setShowNew = (on: boolean) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      if (on) next.set('new', '1')
      else next.delete('new')
      return next
    }, { replace: true })

  // The counts on the cards are made of work that happens elsewhere. When the
  // queue empties they are stale, so they are re-read.
  const wasBusy = useRef(0)
  useEffect(() => {
    if (wasBusy.current > 0 && jobsActive === 0) void reloadProjects()
    wasBusy.current = jobsActive
  }, [jobsActive, reloadProjects])

  const needsKey = !health?.any_provider

  /** Load the walk-through project (or find it) and open it. */
  const tutorial = async () => {
    if (demo) return navigate(projectPath(demo, ''))
    const r = await withToast(api.loadTutorial())
    if (!r) return
    await reloadProjects()
    navigate(projectPath(r, ''))
  }

  // What the page shows beyond the project list: one request, read again
  // when background work settles.
  const [home, setHome] = useState<HomeData | null>(null)
  // Loaded at once — waiting for the queue to empty left the page on '—' for
  // as long as anything ran in the background — and again each time the
  // queue settles, since what finished may have changed the numbers.
  useEffect(() => {
    if (jobsActive === 0 || home === null) void api.home().then(setHome).catch(() => {})
  }, [jobsActive, projects.length]) // eslint-disable-line react-hooks/exhaustive-deps
  // Your library, not the tutorial's made-up papers.
  const papers = home?.library.papers ?? health?.counts.papers ?? 0

  return (
    <div className="view">
      <PageHead
        title="Home"
        actions={
          <>
            <button className="btn ghost" onClick={() => void tutorial()}
              title="A small made-up project with a walk-through, to learn the workbench on — kept apart from your own work">
              Tutorial{demo ? ' ↗' : ''}
            </button>
            <button className="btn primary" onClick={() => setShowNew(true)}
              title="Start a line of work — with a new code repo, one you already have, or none for now">
              New project
            </button>
          </>
        }
      >
        {projects.length === 0
          ? 'Every project is a search tree. The literature is the ground it searches over.'
          : `${projects.length} project${projects.length === 1 ? '' : 's'} · ${papers} paper${
              papers === 1 ? '' : 's'
            } in the library`}
      </PageHead>

      {needsKey && (
        <div className="toolbar" style={{ background: 'var(--ink-800)' }}>
          <span className="status-dot off" />
          <span className="tiny dim">No model is connected yet — add your own API key in Settings to turn on summaries, parsing and review.</span>
          <button className="btn tiny" onClick={() => navigate('/settings')}>
            Settings
          </button>
        </div>
      )}

      <div className="view-body pad">
        {projects.length === 0 ? (
          <Empty
            glyph="◍"
            title="No projects yet"
            action={
              <div className="hstack" style={{ justifyContent: 'center' }}>
                <button className="btn primary" onClick={() => setShowNew(true)}>
                  New project
                </button>
                <button className="btn" onClick={() => void tutorial()}
                  title="A small made-up project with a walk-through, to learn the workbench on">
                  Try the tutorial
                </button>
              </div>
            }
          >
            A project holds one line of work: the trajectory of what you tried, the papers behind it,
            and the ideas still open. A project can start a new code repo, use one you already have,
            or have none.
          </Empty>
        ) : (
          <div className="hm">
            <Continue home={home} projects={projects} />
            <WeekLine home={home} />
            <Discover />

            <section className="hm-sec">
              <h2 className="hm-h">Projects <span className="hm-sub">most recently worked on first</span></h2>
              <div className="hm-projects">
                {nestProjects(projects.filter((p) => stateOf(p) !== 'done')).map(({ p, depth }) => (
                  <ProjectCard key={p.id} project={p} extra={home?.projects.find((x) => x.id === p.id)}
                    parentName={depth ? projects.find((q) => q.key === p.parent)?.name : undefined} />
                ))}
              </div>
              {/* Archived work is kept, not shown as cards: one line of names. */}
              {projects.some((p) => stateOf(p) === 'done') && (
                <p className="hm-archived tiny faint">
                  Archived:{' '}
                  {projects.filter((p) => stateOf(p) === 'done').map((p, i) => (
                    <span key={p.id}>{i > 0 && ' · '}<Link to={projectPath(p)}>{p.name}</Link></span>
                  ))}
                </p>
              )}
            </section>

            <section className="hm-sec">
              <h2 className="hm-h">Library & notes <span className="hm-sub">what came in, what is waiting, what you wrote</span></h2>
              <div className="hm-four">
                <NewPapers home={home} />
                <LibraryHealth home={home} papers={papers} />
                <Writing home={home} />
                <Questions home={home} />
              </div>
            </section>

            <footer className="hm-foot">
              <Workbench home={home} />
            </footer>
          </div>
        )}
      </div>

      {showNew && (
        <NewProject
          parent={params.get('parent') ?? ''}
          onClose={() => setShowNew(false)}
          onCreated={async (p, history) => {
            await reloadProjects()
            // A repo with history opens on that history; anything else goes
            // straight in, offering it a first reading list.
            navigate(history ? projectPath(p, 'trajectory') : `${projectPath(p)}?precapture=1`)
          }}
        />
      )}
    </div>
  )
}

/** Hours and minutes, the way a week of reading is said. */
const hm = (ms: number) => {
  const m = Math.round(ms / 60000)
  if (ms > 0 && m < 1) return '<1m'
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** A strip of single-series bars — one hue, no legend, each bar says its value
 *  on hover. Empty days are drawn as a baseline tick, so gaps read as gaps. */
function Bars({ values, labels, unit, height = 34 }: { values: number[]; labels: string[]; unit: (v: number) => string; height?: number }) {
  const max = Math.max(1, ...values)
  return (
    <div className="hm-bars" style={{ height }} role="img" aria-label={`last ${values.length} days`}>
      {values.map((v, i) => (
        <span key={i} className={`hm-bar${v ? '' : ' none'}${i === values.length - 1 ? ' today' : ''}`}
          title={`${labels[i]} — ${unit(v)}`}>
          <i style={{ height: v ? `${Math.max(8, (v / max) * 100)}%` : undefined }} />
        </span>
      ))}
    </div>
  )
}

const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })

/**
 * Home opens on carrying on: the paper you were in, the next few to read, and
 * the project you last worked on — the three things a return to the app is
 * for. Everything else on the page is a step further down.
 */
function Continue({ home, projects }: { home: HomeData | null; projects: Project[] }) {
  const queue = home ? home.queue.map((q) => ({ id: q.paper_id, title: q.title, status: q.status, starred: q.starred })) : null
  // The paper you are reading, not merely the last one glanced at.
  const first = continueOf(home)
  const resumeIds = new Set(first ? [first.paper_id] : [])
  const others = (home?.resume ?? []).filter((r) => r.paper_id !== first?.paper_id).slice(0, 3)
  const next = (queue ?? []).filter((p) => !resumeIds.has(p.id)).slice(0, 3)
  const last = projects[0]
  return (
    <section className="hm-continue" aria-label="Continue">
      <div className="hm-c hm-c-paper">
        <Link className="hm-c-main" to={first ? `/paper/${first.paper_id}` : '/library'}>
          <span className="hm-c-k">Continue reading</span>
          {first ? (
            <>
              <span className="hm-c-title">{first.starred && <span className="hm-star">★</span>}{first.title}</span>
              <span className="hm-c-meta">{first.status.replace('_', ' ')} · {hm(first.ms)} read · {first.marks} mark{first.marks === 1 ? '' : 's'} · {ago(first.last)}</span>
              <span className="hm-c-go">Open where you left off →</span>
            </>
          ) : !home ? <Spinner /> : <span className="hm-c-meta">Nothing in progress — pick a paper from the library.</span>}
        </Link>
        {others.length > 0 && (
          <div className="hm-c-also">
            <span className="hm-c-k">Also in progress</span>
            {others.map((r) => (
              <Link key={r.paper_id} className="hm-c-row" to={`/paper/${r.paper_id}`} title={r.title}>
                <span className={`read-word ${r.status}`}>{r.status.replace('_', ' ')}</span>
                <span className="hm-c-row-t">{r.title}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
      <div className="hm-c hm-c-next">
        <span className="hm-c-k">Up next</span>
        {queue === null ? <Spinner /> : next.length === 0 ? (
          <span className="hm-c-meta">No papers marked to read. Mark some in the library.</span>
        ) : next.map((p) => (
          <Link key={p.id} className="hm-c-row" to={`/paper/${p.id}`} title={p.title}>
            <span className={`read-word ${p.status}`}>{p.status === 'reading' ? 'reading' : 'to read'}</span>
            <span className="hm-c-row-t">{p.title}</span>
          </Link>
        ))}
        {(home?.queue_total ?? 0) > 3 && <Link className="hm-c-more" to="/library">{home!.queue_total} in your queue →</Link>}
      </div>
      {last && (
        <div className="hm-c hm-c-proj">
          <span className="hm-c-k">Last worked on</span>
          <Link className="hm-c-title" to={projectPath(last)}>{last.name}</Link>
          {/* Where it stands is on its card in Projects, below — not said twice. */}
          <span className="hm-c-links">
            <Link to={projectPath(last, 'library')}>Read</Link>
            <Link to={projectPath(last, 'studio')}>Make</Link>
            <Link to={projectPath(last, 'trajectory')}>Track</Link>
          </span>
        </div>
      )}
    </section>
  )
}

const continueOf = (home: HomeData | null) =>
  home?.resume?.find((r) => r.status === 'reading') ?? home?.resume?.[0]

/** This week, in one line: the numbers, each a door to where they came from. */
function WeekLine({ home }: { home: HomeData | null }) {
  const w = home?.week
  const s = home?.system
  if (!w) return null
  return (
    <div className="hm-weekline">
      <span className="hm-wl-k">This week</span>
      <Link to="/reading-time" title="Where the hours went">{hm(w.read_ms)} reading · {w.papers} papers</Link>
      <span>{w.marks} marks · {w.asks} questions</span>
      <span>{w.ideas} ideas · {w.steps} steps</span>
      <Link to="/library">{w.added} added</Link>
      {s && <Link to="/settings?tab=spend">${s.spend_week.toFixed(2)} model spend</Link>}
    </div>
  )
}

/** One project: where it stands, what was last done, the idea most worth a
 *  look, and its fortnight. The whole card is the door to its page. */
function ProjectCard({ project: p, parentName, extra }: { project: Project; parentName?: string; extra?: HomeData['projects'][number] }) {
  const n = (v: number | undefined, one: string, many = `${one}s`) => `${v ?? 0} ${(v ?? 0) === 1 ? one : many}`
  const days = extra?.rhythm ?? []
  const labels = days.map((_, i) => dayLabel(new Date(Date.now() - (days.length - 1 - i) * 86_400_000).toISOString().slice(0, 10)))
  return (
    <Link className={`hm-pcard${parentName ? ' child' : ''}`} to={projectPath(p)} title={`Open ${p.name}`}>
      {parentName && <div className="pcard-parent">↳ sub-project of {parentName}</div>}
      <header className="pcard-head">
        <span className="pcard-name">{p.name}</span>
        {p.kind && <span className="chip dim" title={kindLabel(p.kind)}>{kindChip(p.kind)}</span>}
        {stateOf(p) !== 'active' && <span className={`chip state-chip ${stateOf(p)}`} title={stateWhy(p)}><StateLight p={p} />{STATE_WORD[stateOf(p)]}</span>}
        <span className="pcard-when">{p.last_active ? ago(p.last_active) : ''}</span>
      </header>
      {extra?.state ? (
        <div className="hm-pc-line state" title="Where the project is: its trajectory's current state">
          <span className="mono">{extra.state.id}</span> {extra.state.title}
        </div>
      ) : p.description ? <p className="pcard-desc">{p.description}</p> : null}
      {extra?.last_step && (
        <div className="hm-pc-line" title="The last step logged">
          <span className="hm-pc-k">last</span><span className="mono">{extra.last_step.id}</span> {extra.last_step.title}
          <span className="hm-pc-when"> · {ago(extra.last_step.at)}</span>
        </div>
      )}
      {extra?.idea && (
        <div className="hm-pc-line" title={`An open idea (${extra.idea.status})`}>
          <span className="hm-pc-k">💡</span> {extra.idea.title}
        </div>
      )}
      <footer className="hm-pc-foot">
        <span className="pcard-stats">
          {n(p.paper_count, 'paper')}{extra?.new_papers ? <b className="hm-new"> +{extra.new_papers}</b> : null} · {n(p.step_count, 'step')} · {n(p.open_ideas, 'open idea')}
        </span>
        {days.length > 0 && <Bars values={days} labels={labels} unit={(v) => `${v} action${v === 1 ? '' : 's'}`} height={18} />}
      </footer>
    </Link>
  )
}

/** The workbench itself: what is running, held for off-peak, and new in the inbox. */
function Workbench({ home }: { home: HomeData | null }) {
  const s = home?.system
  if (!s) return null
  const clock = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return (
    <section className="hm-card">
      <h3 className="hm-h3">Workbench</h3>
      <ul className="hm-kv">
        <li><span>running now</span><b>{s.running || '—'}</b></li>
        <li title="Work waiting for DeepSeek's off-peak hours — see the inbox (bell)"><span>scheduled for off-peak</span><b>{s.held || '—'}</b></li>
        <li><span>next sweep</span><b>{s.sweep.every === 'off' ? 'off' : s.sweep.next_at ? clock(s.sweep.next_at) : '—'}</b></li>
        <li><span>unread notices</span><b>{s.unread || '—'}</b></li>
      </ul>
      {s.latest_notice && <div className="hm-note-line" title={s.latest_notice.title}>{s.latest_notice.title} · {ago(s.latest_notice.at)}</div>}
    </section>
  )
}

function NewPapers({ home }: { home: HomeData | null }) {
  const rows = home?.added ?? []
  if (!rows.length) return null
  return (
    <section className="hm-card">
      <h3 className="hm-h3">New in the library <Link className="hm-all" to="/library">all →</Link></h3>
      {rows.slice(0, 5).map((r) => (
        <Link key={r.paper_id} className="hm-row" to={`/paper/${r.paper_id}`}>
          <span className="hm-row-t">{r.title}</span>
          <span className="hm-row-m">
            {ago(r.added_at)}{r.projects.length ? ` · ${r.projects.join(', ')}` : ' · no project'}
            {r.read ? ' · ✦ read' : ''}
          </span>
        </Link>
      ))}
    </section>
  )
}

const ROLE_GLYPH: Record<string, string> = { claim: '◆', challenge: '?', dig: '⇄', example: '▤' }

function Writing({ home }: { home: HomeData | null }) {
  const rows = home?.writing ?? []
  if (!rows.length) return null
  return (
    <section className="hm-card">
      <h3 className="hm-h3">Your latest writing <Link className="hm-all" to="/notebook">notebook →</Link></h3>
      {rows.map((w) => (
        <Link key={`${w.kind}-${w.id}`} className="hm-row" to={w.kind === 'mark' ? `/paper/${w.paper_id}?mark=${w.id}` : `/note/${w.id}`}>
          <span className="hm-row-t">
            <span className={`hm-glyph r-${w.role || w.kind}`}>{w.kind === 'note' ? '✎' : ROLE_GLYPH[w.role ?? ''] ?? '✎'}</span>
            {w.text.replace(/\[(@?[^\]]+)\]\([^)]*\)/g, '$1')}
          </span>
          <span className="hm-row-m">{w.kind === 'mark' ? `on ${w.paper}` : 'note'} · {ago(w.at)}</span>
        </Link>
      ))}
    </section>
  )
}

function Questions({ home }: { home: HomeData | null }) {
  const rows = home?.questions ?? []
  if (!rows.length) return null
  return (
    <section className="hm-card">
      <h3 className="hm-h3">Open questions</h3>
      {rows.map((q) => (
        <Link key={q.id} className="hm-row" to={`/note/${q.id}`}><span className="hm-row-t">? {q.title}</span></Link>
      ))}
    </section>
  )
}

/** The library's loose ends, each a door to the papers it counts. */
function LibraryHealth({ home, papers }: { home: HomeData | null; papers: number }) {
  const l = home?.library
  const cell = (n: number | undefined, label: string, warn = false, title = '') => (
    <Link className={`hm-lib-cell${warn && n ? ' warn' : ''}`} to="/library" title={title || undefined}>
      <b>{n ?? '—'}</b><span>{label}</span>
    </Link>
  )
  return (
    <section className="hm-card">
      <h3 className="hm-h3">Library <Link className="hm-all" to="/library">{papers} papers →</Link></h3>
      <div className="hm-lib">
        {cell(l?.reading, 'reading')}
        {cell(l?.to_read, 'to read')}
        {cell(l?.read, 'read')}
        {cell(l?.unfiled, 'in no project', true, 'Papers not filed under any project — easy to lose track of')}
        {cell(l?.unread_ai, 'no AI guide yet', true, 'Papers the model has not read yet: they open without a guide, a story or beacons')}
        {cell(l?.no_pdf, 'no PDF', true, 'Papers with no file to open — the library can look for a free copy')}
      </div>
    </section>
  )
}

/**
 * Deleting a project removes its trajectory, ideas and discussions. Its papers,
 * notes and thoughts stay — the papers in the library, the rest unfiled — so
 * the dialog says which is which rather than asking "are you sure?".
 */
export function DeleteProject({ project, onCancel, onDone }: {
  project: Project
  onCancel: () => void
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    const r = await withToast(api.deleteProject(project.id), `Deleted ${project.name}`)
    setBusy(false)
    if (r) onDone()
  }
  const nodes = project.node_count ?? 0
  const ideas = project.open_ideas ?? 0
  const papers = project.paper_count ?? 0
  return (
    <Modal
      title={`Delete ${project.name}?`}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn danger-solid" onClick={run} disabled={busy}>
            {busy ? <Spinner /> : 'Delete project'}
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>
        Its trajectory ({nodes} node{nodes === 1 ? '' : 's'}), its ideas{ideas ? ` (${ideas} open)` : ''} and
        its discussions are deleted. This cannot be undone.
      </p>
      <p className="dim">
        Kept: {papers ? `its ${papers} paper${papers === 1 ? '' : 's'} stay in your library, and ` : ''}any notes
        or thoughts filed under it become unfiled. A bound repo&apos;s <span className="mono">.ai_trajectory.json</span> is
        not touched.
      </p>
    </Modal>
  )
}

/**
 * A new project, and — as one choice inside it — its code repo.
 *
 * There used to be two doors: "New project" (with a bare path field) and
 * "Start from a repo" (a folder scan that also made a project). Both made a
 * project; they differed only in where the code lived. So the repo is now a
 * question this dialog asks, with three answers:
 *
 *   none for now   — a reading or thinking project; connect one later in
 *                    the project's settings
 *   a folder I have — picked from a scan; any history it keeps is imported,
 *                    else its opening state is read from its README
 *   a new repo     — the folder is made, `git init`, a README saying what the
 *                    project is
 */
type RepoChoice = 'none' | 'existing' | 'new'

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)

function NewProject({ onClose, onCreated, parent: askedParent = '' }: {
  /** Start as a sub-project of this one (its key) — "＋ New sub-project". */
  parent?: string
  onClose: () => void
  /** `history`: it came from a folder that already keeps a trajectory. */
  onCreated: (p: Project, history: boolean) => void
}) {
  const { toast } = useStore()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [kind, setKind] = useState('research')
  const [startTitle, setStartTitle] = useState('')
  const [startSummary, setStartSummary] = useState('')
  const [issues, setIssues] = useState('')
  const [busy, setBusy] = useState(false)

  const [parent, setParent] = useState(askedParent)
  const allProjects = useStore((s) => s.projects).filter((q) => q.key !== 'tutorial')
  const [readme, setReadme] = useState('')
  const [roadmap, setRoadmap] = useState('')
  const [doc, setDoc] = useState<'readme' | 'roadmap'>('readme')
  const steps = roadmapCount(roadmap)

  const [repoChoice, setRepoChoice] = useState<RepoChoice>('none')
  const [hook, setHook] = useState(true)
  // A new repo: where it goes. Follows the name until you edit it.
  const [newPath, setNewPath] = useState('')
  const [pathEdited, setPathEdited] = useState(false)
  const suggested = `~/GitHub/${slug(name) || 'my-project'}`
  const target = pathEdited ? newPath : suggested
  // A folder you have: picked from a scan.
  const [root, setRoot] = useState('~/GitHub')
  const [q, setQ] = useState('')
  const [found, setFound] = useState<Scan[] | null>(null)
  const [picked, setPicked] = useState<Scan | null>(null)

  const scan = async (r: string) => {
    setFound(null)
    const res = await withToast(api.scanRepos(r))
    setFound(res?.found ?? [])
  }
  useEffect(() => {
    if (repoChoice === 'existing' && found === null) void scan(root)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoChoice])

  const rows = (found ?? []).filter((f) => !q
    || `${f.name} ${f.repo_path}`.toLowerCase().includes(q.toLowerCase()))
  const fromFolder = repoChoice === 'existing'
  const ready = fromFolder ? !!picked : !!name.trim() && (repoChoice !== 'new' || !!target.trim())

  const submit = async () => {
    if (!ready) return
    setBusy(true)
    if (fromFolder && picked) {
      const res = await withToast(api.adopt({
        repo_path: picked.repo_path, name: name.trim() || picked.name, kind, hook, description, readme, roadmap,
      }))
      setBusy(false)
      if (!res) return
      if (parent) await api.patchProject(res.project.id, { parent }).catch(() => null)
      toast(`${res.project.name} — ${[
        picked.has_trajectory ? 'history imported' : res.from_readme ? 'opening state from its README' : 'created',
        res.hook?.startsWith('installed') ? 'commits will fold in' : '',
        res.planned ? `${res.planned} roadmap step${res.planned === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' · ')}`)
      onCreated(res.project, picked.has_trajectory)
      return
    }
    const p = await withToast(api.createProject({
      name, description, kind,
      repo_path: repoChoice === 'new' ? target.trim() : '',
      new_repo: repoChoice === 'new',
      hook: repoChoice === 'new' && hook,
      readme, roadmap, parent,
      start_title: startTitle,
      start_summary: startSummary,
      known_issues: issues.split('\n').map((s) => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean),
    }))
    setBusy(false)
    if (!p) return
    const said = [repoChoice === 'new' ? `new repo at ${target.trim()}` : '',
      p.planned ? `${p.planned} roadmap step${p.planned === 1 ? '' : 's'}` : ''].filter(Boolean)
    if (said.length) toast(`${p.name} — ${said.join(' · ')}`)
    onCreated(p, false)
  }

  return (
    <Modal
      title="New project"
      wide={fromFolder}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={!ready || busy}>
            {busy ? <Spinner /> : 'Create project'}
          </button>
        </>
      }
    >
      <Field label="Name" hint={fromFolder ? 'Leave blank to use the folder’s name.' : undefined}>
        <input className="input" value={name} autoFocus
          placeholder={fromFolder && picked ? picked.name : 'Counting coral from drone video'}
          onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="What is this project trying to do?"
        hint="Fed to the model as context for every idea and review. Worth writing properly.">
        <textarea className="textarea" rows={3} value={description}
          placeholder="Beat the hand-counted baseline on reef survey video using a small detector rather than a bigger model."
          onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field label="Kind">
        <KindPicker value={kind} onChange={setKind} />
      </Field>
      <Field label="Part of" hint="Optional: make it a sub-project — it sits under that project in the rail.">
        <select className="select" style={{ maxWidth: 320 }} value={parent} onChange={(e) => setParent(e.target.value)}>
          <option value="">— its own project —</option>
          {allProjects.map((q) => <option key={q.id} value={q.key}>{q.name}</option>)}
        </select>
      </Field>

      <div className="card np-repo">
        <div className="card-head">
          <span className="card-title">Code repo</span>
        </div>
        <Segmented label="Code repo" value={repoChoice} onChange={setRepoChoice} options={[
          { key: 'none', label: 'None for now', title: 'A project without code — connect a repo later in its settings' },
          { key: 'existing', label: 'Use a folder I have', title: 'Pick a folder; its history is imported, or its README read' },
          { key: 'new', label: 'Start a new repo', title: 'Make the folder, git init, and a README' },
        ]} />

        {repoChoice === 'none' && (
          <p className="hint np-repo-hint">You can connect one later from the project’s settings.</p>
        )}

        {repoChoice === 'new' && (
          <div className="np-repo-body">
            <Field label="Where" hint="A new folder: git init, and a README with the name and what it is trying to do.">
              <input className="input mono" value={target}
                onChange={(e) => { setPathEdited(true); setNewPath(e.target.value) }} />
            </Field>
          </div>
        )}

        {repoChoice === 'existing' && (
          <div className="np-repo-body">
            <div className="hstack" style={{ marginBottom: 8 }}>
              <input className="input mono" style={{ width: 200 }} value={root}
                onChange={(e) => setRoot(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void scan(root)} />
              <button className="btn tiny" onClick={() => void scan(root)}>Scan</button>
              <input className="input grow" value={q} placeholder="filter…" onChange={(e) => setQ(e.target.value)} />
            </div>
            {found === null ? <Spinner label="scanning" /> : rows.length === 0 ? (
              <p className="tiny dim">Nothing under {root}. Try another path.</p>
            ) : (
              <div className="np-folders">
                {rows.map((f) => {
                  const taken = f.bound_project
                  const on = picked?.repo_path === f.repo_path
                  return (
                    <button key={f.repo_path} type="button" disabled={!!taken}
                      className={`np-folder${on ? ' on' : ''}`} onClick={() => setPicked(on ? null : f)}
                      title={taken ? `Already the repo of ${taken.name}` : f.repo_path}>
                      <span className="np-folder-tick">{on ? '●' : '○'}</span>
                      <span className="np-folder-name">
                        {f.name}
                        {!f.is_git && <span className="chip dim tiny">no git</span>}
                      </span>
                      <span className="np-folder-path mono tiny faint">{f.repo_path.replace(/^\/Users\/[^/]+/, '~')}</span>
                      <span className="np-folder-what tiny">
                        {taken ? <span className="faint">in {taken.name}</span>
                          : f.has_trajectory ? <span style={{ color: 'var(--ok)' }}>history {f.states}S · {f.actions}A · {f.observations}O</span>
                            : <span className="faint">README</span>}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
            <p className="hint np-repo-hint">
              {picked?.has_trajectory ? 'Its history is imported as the project’s trajectory.'
                : 'Its opening state is read from its README; nothing in the folder is changed.'}
            </p>
          </div>
        )}

        {repoChoice !== 'none' && (
          <label className="hstack tiny" style={{ marginTop: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={hook} onChange={(e) => setHook(e.target.checked)} />
            Keep the log in step with commits
            <span className="dim">— a post-commit hook, one entry per 3 commits</span>
          </label>
        )}
      </div>

      <details className="card np-start" open={!!(readme || roadmap) || undefined}>
        <summary className="card-title">README &amp; roadmap <span className="faint tiny">optional · markdown</span></summary>
        <div style={{ marginTop: 10 }}>
          <Segmented label="Document" value={doc} onChange={setDoc} options={[
            { key: 'readme', label: `README${readme ? ' ✓' : ''}`, title: 'What the project is, in your words — shown on its Overview' },
            { key: 'roadmap', label: `Roadmap${steps ? ` · ${steps}` : ''}`, title: 'The planned steps — each becomes a step on the roadmap' },
          ]} />
        </div>
        {doc === 'readme' ? (
          <>
            <MdField value={readme} onChange={setReadme} placeholder={'# Project name\n\nWhat it is for, how it will be judged, what is out of scope.'} />
            <p className="hint np-repo-hint">
              Kept with the project and shown on its Overview.
              {repoChoice === 'new' && ' The new repo gets it as its README.md.'}
              {repoChoice === 'existing' && ' Left blank, the folder’s own README.md is used (the folder is not changed).'}
            </p>
          </>
        ) : (
          <>
            <MdField value={roadmap} onChange={setRoadmap} placeholder={'## Reproduce the baseline\n## Ablate the search depth\n- depths 1, 2, 4\n## Write it up'} />
            <p className="hint np-repo-hint">
              Each heading — or, with none, each top-level bullet — becomes a step on the roadmap, in order,
              after where the project starts; the lines under it are its notes.
              {steps > 0 && <b> {steps} step{steps === 1 ? '' : 's'}.</b>}
              {repoChoice === 'new' && ' The new repo also gets it as ROADMAP.md.'}
            </p>
          </>
        )}
      </details>

      {!fromFolder && (
        <details className="card np-start">
          <summary className="card-title">Where does this start from? <span className="faint tiny">optional</span></summary>
          <p className="hint" style={{ marginTop: 8, marginBottom: 10 }}>
            Almost nothing starts at zero. Describing what already works — and what it cannot do — gives
            you something honest to branch from. Skip it and the first state is just called “Start”.
          </p>
          <Field label="The state today">
            <input className="input" value={startTitle} placeholder="Reef counter, calibrated and shipped"
              onChange={(e) => setStartTitle(e.target.value)} />
          </Field>
          <Field label="What works right now">
            <textarea className="textarea" rows={3} value={startSummary}
              placeholder="What it is about, in a line or two — the question, the approach, how it will be measured."
              onChange={(e) => setStartSummary(e.target.value)} />
          </Field>
          <Field label="What it cannot do" hint="One per line. These become the project's loose ends immediately.">
            <textarea className="textarea" rows={3} value={issues}
              placeholder={'Only works where a long labelled history exists\nNo text evidence in the loop\nBatch, not streaming'}
              onChange={(e) => setIssues(e.target.value)} />
          </Field>
        </details>
      )}
    </Modal>
  )
}
