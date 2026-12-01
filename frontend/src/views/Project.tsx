import { ProjectFeedCard } from '../components/home/Discover'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { inProject, projectPath } from '../nav'
import { api } from '../api'
import PreCapture from '../components/PreCapture'
import ReadingBoard from '../components/ReadingBoard'
import Tour from '../components/Tour'
import { RepoAlerts, RepoDocs, repoChanged, useResearch, WorkBoard } from '../components/RepoStatus'
import { When } from '../components/time'
import WhatsNew from '../components/WhatsNew'
import { Markdown, Spinner } from '../components/ui'
import { MdField } from '../components/MdField'
import { useStore, withToast } from '../store'
import type { Digest, Idea, Paper, PaperStatus, Project } from '../types'
import { DeleteProject } from './Dashboard'

/** Identity of a suggestion, stable while its wording and counts change. */

/**
 * One project, from the top: where it stands in the arc, what would help most,
 * what to read next, and what is still open.
 *
 * It is the project's home, at /p/<key>: the project's name, what it is
 * about and where its repo is, then a door into each of its screens, then how
 * it is doing. Everything you do to the project itself — rename it, point it
 * at a repo folder, find it papers, delete it — is done from here, and nothing
 * here starts a different project: that belongs to the portfolio.
 *
 * Every suggestion is answerable two ways: go and do it, or hand it to a model
 * and let it report back. Neither is the default.
 */
export default function ProjectView() {
  const { projects, projectId, reloadProjects, jobsActive } = useStore()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [digest, setDigest] = useState<Digest | null>(null)
  const [digestError, setDigestError] = useState('')
  /** Still waiting after a moment: say why, rather than spin in silence. */
  const [slow, setSlow] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [watching, setWatching] = useState(false)
  const [ideas, setIdeas] = useState<Idea[]>([])
  const [papers, setPapers] = useState<Paper[]>([])
  const [allQuestions, setAllQuestions] = useState(false)
  // ?precapture=1 arrives with a project made a moment ago: it opens on the
  // offer of a first reading list.
  const precapturing = params.get('precapture') === '1'
  const setPrecapturing = (on: boolean) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      if (on) next.set('precapture', '1')
      else next.delete('precapture')
      return next
    }, { replace: true })

  const project = projects.find((p) => p.id === projectId)
  const research = useResearch(project ?? ({ id: projectId, repo_path: '' } as Project))
  const repo = project?.repo_path && research.data && research.data.source !== 'none' ? research.data : null

  // A board worked out from the trajectory already lists its open questions.
  // and one the record itself marks resolved is not open, whatever list it is on.
  const open = (digest?.loose_ends ?? []).filter(
    (l) => !(repo?.source === 'derived' && l.kind === 'question' && l.route === '/trajectory')
      && !/^\s*\[?\s*resolved\b/i.test(l.text))

  const load = useCallback(async () => {
    if (!projectId) {
      setDigest(null)
      return
    }
    // Each part lands as it arrives: one slow answer — the server busy with a
    // background job — holds up its own section, not the whole page.
    void api.ideas(projectId).then(setIdeas).catch(() => {})
    void api.papers({ project: projectId }).then((r) => setPapers(r.papers)).catch(() => {})
    try {
      setDigest(await api.digest(projectId))
      setDigestError('')
    } catch (e) {
      setDigest(null)
      setDigestError(e instanceof Error ? e.message : String(e))
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    setSlow(false)
    if (digest) return
    const t = window.setTimeout(() => setSlow(true), 1500)
    return () => window.clearTimeout(t)
  }, [digest, projectId])

  // The counts on this page are made of work that happens elsewhere. When the
  // queue empties, they are stale — so they are re-read rather than left for
  // you to wonder about.
  const wasBusy = useRef(0)
  useEffect(() => {
    if (wasBusy.current > 0 && jobsActive === 0) {
      void load()
      void reloadProjects()
    }
    wasBusy.current = jobsActive
  }, [jobsActive, load, reloadProjects])

  // Reading the nudge takes you to the screen where you would do it yourself;
  // the button beside it hands the same work to a model instead.
  const openNudge = (route: string) => {
    if (route && project) navigate(inProject(route, project))
  }

  // `ProjectScope` renders nothing until the project in the address is the
  // project in the store, so this is a moment's gap, not a state to design.
  if (!project) return null

  // Papers on the board in the order the reading queue ranks them, so the top
  // of "To do" is what to read next; the rest by when they were last touched.
  const queueRank = new Map((digest?.up_next?.queue ?? []).map((q, i) => [q.paper_id, i]))
  const boardPapers = [...papers].sort((a, b) =>
    (queueRank.get(a.id) ?? 999) - (queueRank.get(b.id) ?? 999))

  // Undecided papers are not on the board — they wait in the library to be
  // chosen or passed over — so the library's number says how many there are.
  const undecided = papers.filter((p) => p.status === 'unread').length

  /** A paper dragged to another column: where its reading stands now. */
  const movePaper = async (id: string, status: PaperStatus) => {
    setPapers((ps) => ps.map((p) => (p.id === id ? { ...p, status } : p)))
    await withToast(api.patchPaper(id, { status }))
    void load()
  }

  const stage = (k: string) => digest?.stages.find((x) => x.key === k)
  const paperCount = stage('capture')?.metric ?? project.paper_count ?? 0
  // Graduated from the Studio: the only ideas that count as work to do.
  const planned = ideas.filter((i) => (i.status === 'committed' || i.after) && !i.promoted_node && i.status !== 'dropped')
  const loose = ideas.filter((i) => !i.after && !i.promoted_node && (i.status === 'seed' || i.status === 'exploring'))
  const week = digest?.since
  // Newest first: a question raised at S60 is likelier still to matter than one from S6.
  const stepNo = (src: string) => (STEP_ID.test(src) ? Number(src.slice(1)) : -1)
  // The same question is often written on a state and on its observation; once is enough.
  const ranked = [...open].sort((a, b) => stepNo(b.source) - stepNo(a.source))
    .filter((l, i, all) => all.findIndex((x) => headline(x.text) === headline(l.text)) === i)
  const shownQs = allQuestions ? ranked : ranked.slice(0, 5)
  const line = repo?.one_line || project.description
  const changed = repo ? repoChanged(repo) : ''

  return (
    <div className="view">
      <div className="view-body pad">
        {!digest ? (
          <div className="ovp-wait">
            {digestError ? (
              <>
                <span className="tiny bad">Could not load the overview — {digestError}</span>
                <button className="btn tiny" onClick={() => void load()}>Try again</button>
              </>
            ) : (
              <>
                <Spinner />
                {slow && (
                  <span className="tiny faint">
                    {jobsActive > 0
                      ? `The server is busy with ${jobsActive} background job${jobsActive === 1 ? '' : 's'} — the overview will appear as soon as it answers.`
                      : 'Still loading…'}
                  </span>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="ovp">
            {/* --- the brief: what it is, where it stands, what it is on --- */}
            <header className="ovp-brief">
              <div className="ovp-brief-top">
                {/* The status is the chip in the header, once. */}
                <span className="ovp-at">
                  at step <Link className="mono" to={projectPath(project, 'trajectory')}
                    title="Where the project stands: its current step on the trajectory">{project.current_state || '—'}</Link>
                  {changed && <> · updated <When at={changed} /></>}
                  {!changed && project.last_active && <> · active <When at={project.last_active} /></>}
                </span>
              </div>
              <p className="ovp-line">{line || <span className="faint">No description yet — add one in <Link to={projectPath(project, 'settings')}>Settings</Link>.</span>}</p>
              {repo?.focus && (
                <p className="ovp-focus"><span>Focus</span>{repo.focus}</p>
              )}
            </header>

            {project.readme && <ReadmeCard project={project} />}

            {repo && <RepoAlerts data={repo} project={project} onReloaded={research.reload} />}

            {project.key === 'tutorial' && (
              <Tour project={project} papers={papers} ideas={ideas} onDelete={() => setDeleting(true)} />
            )}

            {/* --- the numbers, each a door ---------------------------------- */}
            <nav className="ovp-kpis" aria-label="At a glance">
              <Kpi to={projectPath(project, 'trajectory')} label="Trajectory" value={project.step_count ?? 0} unit="steps"
                sub={week?.steps_logged ? `+${week.steps_logged} this week` : 'none logged this week'} warn={!week?.steps_logged} />
              <Kpi to={projectPath(project, 'studio')} label="Studio" value={planned.length} unit="graduated"
                sub={`${loose.length} idea${loose.length === 1 ? '' : 's'} on the board`} />
              <Kpi to={projectPath(project, 'library')} label="Library" value={paperCount} unit="papers"
                sub={paperCount ? (undecided ? `${undecided} undecided — not on the board yet` : 'every one sorted') : 'nothing filed yet'} warn={undecided > 0} />
            </nav>

            <div className="ovp-grid">
              <main className="ovp-main">
                {/* --- the work: the repo's tasks ------------------------- */}
                {repo && (
                  <section className="ovp-sec">
                    <SecHead title="Work" hint={repo.source === 'derived'
                      ? 'worked out from the trajectory' : 'from the repo’s .research/project.json'}
                      link={{ to: projectPath(project, 'trajectory') + '?view=list', label: 'Log' }} />
                    <WorkBoard data={repo} project={project} max={4} />
                  </section>
                )}

                {/* --- the reading: papers, by where the reading stands -----
                    Not drawn with no papers: the Library tile says so once. */}
                {paperCount > 0 && <section className="ovp-sec">
                  <SecHead title="Reading" count={boardPapers.filter((p) => p.status !== 'unread').length}
                    hint="drag a card to move it"
                    link={{ to: projectPath(project, 'library'), label: 'Library' }} />
                  <ReadingBoard papers={boardPapers} onMove={(id, st) => void movePaper(id, st)} />
                </section>}

                {!repo && planned.length > 0 && (
                  <section className="ovp-sec">
                    <SecHead title="Graduated" hint="ideas the Studio sent to work"
                      link={{ to: projectPath(project, 'studio'), label: 'Studio' }} />
                    <ul className="ovp-rows">
                      {planned.slice(0, 5).map((i) => (
                        <li key={i.id}>
                          <Link className="ovp-row" to={`${projectPath(project, 'studio')}?idea=${i.id}`}>
                            <span className="ovp-row-main">{i.title}</span>
                            {i.hypothesis && <span className="ovp-row-sub">{i.hypothesis}</span>}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div>
                  {/* --- what is open ----------------------------------- */}
                  <section className="ovp-sec" id="ovp-questions">
                    <SecHead title="Open questions" count={ranked.length} />
                    {open.length === 0 ? (
                      <p className="ov-empty">None open.</p>
                    ) : (
                      <>
                        <ul className="ovp-rows">
                          {shownQs.map((l, i) => (
                            <li key={i}>
                              <button
                                className="ovp-row ovp-q"
                                title={`${l.text}\n\n${STEP_ID.test(l.source) ? `Open ${l.source} on the trajectory` : `From ${l.source}`}`}
                                onClick={() => STEP_ID.test(l.source)
                                  ? navigate(`${projectPath(project, 'trajectory')}?node=${l.source}`)
                                  : openNudge(l.route)}
                              >
                                <span className={`ovp-q-kind is-${l.kind}`} aria-label={l.kind} />
                                <span className="ovp-row-main">{headline(l.text)}</span>
                                <span className="ovp-q-src mono">{l.source}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                        {ranked.length > 5 && (
                          <button className="btn ghost tiny" onClick={() => setAllQuestions(!allQuestions)}>
                            {allQuestions ? 'fewer' : `all ${ranked.length}`}
                          </button>
                        )}
                      </>
                    )}
                  </section>
                </div>
              </main>

              <aside className="ovp-side">
                {/* --- new near this project: the weekly feed ------------- */}
                {/* The feed needs papers to steer by; with none it has nothing to say. */}
                {paperCount > 0 && project.discover !== false && (
                  <section className="ovp-card">
                    <SecHead title="New near it" hint="weekly" />
                    <ProjectFeedCard projectId={project.id} projectKey={project.key} />
                  </section>
                )}

                {repo && (repo.notes.length > 0 || repo.links.length > 0) && (
                  <section className="ovp-card">
                    <SecHead title="Notes & links" hint="from the repo, read-only" />
                    <RepoDocs data={repo} project={project} />
                  </section>
                )}

                {/* Repo, export, usage and the rest live in Settings (the header). */}
                <section className="ovp-card">
                  <SecHead title="Papers" />
                  <div className="ov-actions">
                    <button className="btn" onClick={() => setWatching(true)}
                      title="The last 6–12 months on this topic from top venues, top labs, or already well cited">
                      What’s new
                    </button>
                    <button className="btn" onClick={() => setPrecapturing(true)}
                      title={`Find key, recent and popular papers for ${project.name}`}>
                      Key papers
                    </button>
                  </div>
                </section>
              </aside>
            </div>
          </div>
        )}
      </div>

      {precapturing && (
        <PreCapture
          projectId={project.id}
          initialIdea={project.description || project.name}
          onClose={async () => {
            setPrecapturing(false)
            await reloadProjects()
            void load()
          }}
        />
      )}
      {watching && (
        <WhatsNew
          projectId={project.id}
          projectName={project.name}
          onClose={() => {
            setWatching(false)
            void load()
          }}
        />
      )}
      {deleting && (
        <DeleteProject
          project={project}
          onCancel={() => setDeleting(false)}
          onDone={async () => {
            setDeleting(false)
            navigate('/', { replace: true })
            await reloadProjects()
          }}
        />
      )}
    </div>
  )
}

/** A trajectory record id: what a question can be opened on. */
const STEP_ID = /^[SAO]\d+$/

/** The point of a long note, before its evidence: up to the first dash,
 *  colon or full stop that leaves a phrase worth reading on its own. */
function headline(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim()
  const cut = t.search(/\s[—–]\s|:\s|\.\s|;\s/)
  let head = cut >= 24 ? t.slice(0, cut) : t
  // Never stop inside a bracket: drop the half-open aside instead.
  const open = head.lastIndexOf('(')
  if (open > head.lastIndexOf(')')) head = head.slice(0, open).trimEnd()
  return head || t
}


/** One number that matters, what it counts, and the screen it opens. */
function Kpi({ to, href, label, value, unit, sub, warn }: {
  to?: string
  href?: string
  label: string
  value: number
  unit: string
  sub: string
  warn?: boolean
}) {
  const body = (
    <>
      <span className="ovp-kpi-label">{label}</span>
      <span className="ovp-kpi-value">{value}<small>{unit}</small></span>
      <span className={`ovp-kpi-sub${warn ? ' warn' : ''}`}>{sub}</span>
      <span className="ovp-kpi-go" aria-hidden>→</span>
    </>
  )
  return to ? <Link className="ovp-kpi" to={to}>{body}</Link> : (
    <a className="ovp-kpi" href={href} onClick={(e) => {
      e.preventDefault()
      document.querySelector(href ?? '')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }}>{body}</a>
  )
}

/** A section's heading, one line: what it is, how many, a hint, and where to go for all of it. */
function SecHead({ title, count, hint, link }: {
  title: string
  count?: number
  hint?: string
  link?: { to: string; label: string }
}) {
  // The hint is a tooltip: how a section works is a second-look detail.
  return (
    <div className="ovp-head" title={hint}>
      <h2>{title}</h2>
      {count !== undefined && <span className="ov-count">{count}</span>}
      {link && <Link className="ovp-head-link" to={link.to}>{link.label} →</Link>}
    </div>
  )
}





/**
 * The project's README on its Overview: a few lines folded, the whole of it a
 * click away, edited in place.
 */
function ReadmeCard({ project }: { project: Project }) {
  const reloadProjects = useStore((s) => s.reloadProjects)
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const save = async () => {
    if (editing === null) return
    const ok = await withToast(api.patchProject(project.id, { readme: editing }), 'README saved')
    if (!ok) return
    setEditing(null)
    await reloadProjects()
  }
  return (
    <section className={`ovp-readme${open ? ' open' : ''}`}>
      <div className="ovp-readme-head">
        <span className="ovp-readme-title">README</span>
        <div className="topbar-spacer" />
        {editing === null ? (
          <>
            <button className="btn ghost tiny" onClick={() => setEditing(project.readme ?? '')}>Edit</button>
            <button className="btn ghost tiny" onClick={() => setOpen(!open)}>{open ? 'Fold' : 'Read all'}</button>
          </>
        ) : (
          <>
            <button className="btn ghost tiny" onClick={() => setEditing(null)}>Cancel</button>
            <button className="btn primary tiny" onClick={() => void save()}>Save</button>
          </>
        )}
      </div>
      {editing !== null ? (
        <MdField value={editing} onChange={setEditing} rows={14} />
      ) : (
        <div className="ovp-readme-body" onClick={() => !open && setOpen(true)}>
          <Markdown>{project.readme ?? ''}</Markdown>
        </div>
      )}
    </section>
  )
}
