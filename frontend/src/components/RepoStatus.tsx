import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { projectPath } from '../nav'
import { useStore, withToast } from '../store'
import type { BoardItem, Project, RepoSides, RepoState, Research, ResearchNote } from '../types'
import { When } from './time'
import { Markdown, Modal, Spinner } from './ui'

/**
 * Where a project stands, as its own repo tells it.
 *
 * The repo holds the record and this displays it, so nothing here is editable:
 * the board, the focus and the notes are whatever `.research/project.json`
 * says, and the board is worked out from the trajectory when there is no such
 * file. It is re-read while you look, because the thing that writes it is
 * usually an agent in another window.
 */

const EVERY = 15_000

/** Ask again every so often, but only while the page is being looked at. */
export function usePoll(on: boolean, ask: () => Promise<unknown>) {
  const latest = useRef(ask)
  latest.current = ask
  useEffect(() => {
    if (!on) return
    // A missed check is not news: the next one is moments away, and the page
    // still shows the last good copy.
    const go = () => {
      if (document.visibilityState === 'visible') latest.current().catch(() => undefined)
    }
    const t = setInterval(go, EVERY)
    document.addEventListener('visibilitychange', go)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', go)
    }
  }, [on])
}

const stepPath = (project: Project, id: string) =>
  `${projectPath(project, 'trajectory')}?node=${encodeURIComponent(id)}`

const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~')

/** What is wrong, or undecided, between the repo and the copy on screen. */
export function RepoNotice({ projectId, sync, onReloaded }: {
  projectId: string
  sync: RepoState
  onReloaded: () => void | Promise<void>
}) {
  const [sides, setSides] = useState<RepoSides | null>(null)
  const [busy, setBusy] = useState(false)
  const both = sync.state === 'both_changed'

  useEffect(() => {
    if (!both) setSides(null)
  }, [both])

  const reload = async () => {
    setBusy(true)
    const r = await withToast(api.repoReload(projectId), 'Loaded the repo’s version; this one is in backups')
    setBusy(false)
    if (r) {
      setSides(null)
      await onReloaded()
    }
  }

  if (!sync.error && !both && sync.state !== 'workbench_changed') return null
  return (
    <div className={`repo-notice${sync.error ? ' bad' : ''}`} role="status">
      {sync.error && (
        <span>
          {home(sync.trajectory_path)}: {sync.error}.{' '}
          {sync.loaded_at
            ? <>Showing the last good copy, loaded <When at={sync.loaded_at} />.</>
            : 'Nothing has been loaded from it yet.'}
        </span>
      )}
      {both && (
        <>
          <span>The repo’s trajectory changed, and steps were logged here that are not in it. Nothing was reloaded.</span>
          <button
            className="btn tiny"
            onClick={async () => setSides((await withToast(api.repoStatus(projectId)))?.sides ?? null)}
          >
            Compare
          </button>
        </>
      )}
      {sync.state === 'workbench_changed' && (
        <span>Steps logged here are not in the repo yet{sync.allow_export ? ' — export to put them there' : ''}.</span>
      )}
      {sides && (
        <Modal
          title="Two versions of this trajectory"
          wide
          onClose={() => setSides(null)}
          footer={
            <>
              <button className="btn" onClick={() => setSides(null)}>Leave as is</button>
              <button className="btn primary" onClick={reload} disabled={busy}>
                {busy ? <Spinner /> : 'Load the repo’s version'}
              </button>
            </>
          }
        >
          <p className="repo-said">
            Loading the repo’s version replaces what is here. This version is saved to
            ~/.research-workbench/backups/trajectory first.
          </p>
          <SidesTable sides={sides} />
        </Modal>
      )}
    </div>
  )
}

export function SidesTable({ sides }: { sides: RepoSides }) {
  const row = (label: string, s: RepoSides['file'], only: string[], problem = '') => (
    <tr>
      <th scope="row">{label}</th>
      {s ? (
        <>
          <td>{s.states}</td>
          <td>{s.actions}</td>
          <td>{s.observations}</td>
        </>
      ) : (
        <td colSpan={3}>{problem || 'cannot be read'}</td>
      )}
      <td className="mono">{only.length ? only.slice(0, 12).join(' ') + (only.length > 12 ? ` +${only.length - 12}` : '') : '—'}</td>
    </tr>
  )
  return (
    <table className="repo-sides">
      <thead>
        <tr>
          <th />
          <th>States</th>
          <th>Actions</th>
          <th>Observations</th>
          <th>Only here</th>
        </tr>
      </thead>
      <tbody>
        {row('Repo file', sides.file, sides.only_in_file, sides.file_problem)}
        {row('Workbench', sides.workbench, sides.only_in_workbench)}
      </tbody>
    </table>
  )
}

const COLUMNS: { key: BoardItem['state']; label: string }[] = [
  { key: 'doing', label: 'Doing' },
  { key: 'todo', label: 'To do' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'done', label: 'Done' },
]
const SHOWN = 6

function Column({ state, label, items, project, max = SHOWN }: {
  state: BoardItem['state']
  label: string
  items: BoardItem[]
  project: Project
  max?: number
}) {
  const [all, setAll] = useState(false)
  return (
    <div className={`board-col ${state}${items.length === 0 ? ' none' : ''}`}>
      <div className="board-head">
        <i aria-hidden /> {label} <span className="ov-count">{items.length}</span>
      </div>
      {items.length === 0 && <p className="ov-empty">None</p>}
      {(all ? items : items.slice(0, max)).map((b) => (
        <div key={b.id} className={`board-item${b.verdict === 'dead_end' ? ' dead_end' : ''}`}>
          <div className="board-text">{b.text}</div>
          {b.state === 'blocked' && <div className="board-why">{b.why || 'no reason given'}</div>}
          {(b.who || b.ref || b.idea || b.verdict === 'dead_end') && (
            <div className="board-meta">
              {b.idea && (
                <Link className="board-from-studio" to={`${projectPath(project, 'studio')}?idea=${b.idea}`}
                  title="Graduated from the Studio — open the idea">
                  from the Studio
                </Link>
              )}
              {b.who && <span className={`board-who${b.who === 'user' ? ' user' : ''}`}>{b.who}</span>}
              {b.verdict === 'dead_end' && <span className="board-dead">dead end</span>}
              {b.ref && (
                <Link className="mono" to={stepPath(project, b.ref)}>
                  {b.ref}
                </Link>
              )}
            </div>
          )}
        </div>
      ))}
      {items.length > max && (
        <button className="btn ghost tiny" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </div>
  )
}

interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
}

const STEP = '#step-'

/** Make the steps a text names into links, wherever it is prose. */
const linkSteps = (ids: string[]) => () => (tree: MdNode) => {
  const known = new Set(ids)
  const walk = (node: MdNode) => {
    if (!node.children || node.type === 'link') return
    node.children = node.children.flatMap((c) => {
      if (c.type !== 'text' || !c.value) {
        walk(c)
        return [c]
      }
      return c.value.split(/\b([SAO]\d+)\b/).filter(Boolean).map((s): MdNode =>
        known.has(s) ? { type: 'link', url: STEP + s, children: [{ type: 'text', value: s }] } : { type: 'text', value: s })
    })
  }
  walk(tree)
}

/**
 * Markdown out of a repo, read-only. A link in it goes to a step, or to an
 * address; a path that means something in the repo means nothing here.
 */
export function RepoMarkdown({ text, nodeIds, project }: { text: string; nodeIds: string[]; project: Project }) {
  const navigate = useNavigate()
  const onClick = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a')
    if (!a) return
    e.preventDefault()
    const href = a.getAttribute('href') ?? ''
    if (href.startsWith(STEP)) navigate(stepPath(project, href.slice(STEP.length)))
    else if (/^https?:\/\//i.test(href)) window.open(href, '_blank', 'noopener,noreferrer')
  }
  const plugins = useMemo(() => [linkSteps(nodeIds)], [nodeIds])
  return (
    <div onClick={onClick}>
      <Markdown plugins={plugins}>{text}</Markdown>
    </div>
  )
}

/** Kinds of note worth a glance from the front page; the Log has the rest. */
const FIRST = ['decisions', 'reflection', 'ideas']
const FEW = 3

/**
 * The repo's own account of the project, re-read while it is looked at (the
 * thing that writes it is usually an agent in another window). Null until the
 * first read; `failed` says why a read did not work.
 */
export function useResearch(project: Project) {
  const reloadProjects = useStore((s) => s.reloadProjects)
  const [data, setData] = useState<Research | null>(null)
  const [failed, setFailed] = useState('')
  const id = project.id
  const current = useRef(id)
  current.current = id

  const load = useCallback(async () => {
    try {
      const d = await api.research(id)
      if (current.current !== id) return   // you moved on while it was asked
      setData(d)
      setFailed('')
    } catch (e) {
      if (current.current === id) setFailed(e instanceof Error ? e.message : String(e))
      throw e
    }
  }, [id])

  useEffect(() => {
    setData(null)
    load().catch(() => undefined)
  }, [load])
  usePoll(!!project.repo_path, load)

  // A reload changes the counts the rail and the header draw.
  const loadedAt = data?.sync?.loaded_at
  const seen = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (seen.current !== undefined && loadedAt && loadedAt !== seen.current) void reloadProjects()
    if (loadedAt !== undefined) seen.current = loadedAt
  }, [loadedAt, reloadProjects])

  const reload = useCallback(async () => {
    await load().catch(() => undefined)
    await reloadProjects()
  }, [load, reloadProjects])

  return { data, failed, reload }
}

/** When the repo's record changed last: the trajectory, or the card. */
export const repoChanged = (d: Research) =>
  [d.sync?.trajectory_mtime, d.card_mtime].filter(Boolean).sort().pop() ?? ''

/** What is wrong with reading the repo, said once, above everything. */
export function RepoAlerts({ data, project, onReloaded }: { data: Research; project: Project; onReloaded: () => void }) {
  return (
    <>
      {!data.repo_exists && (
        <div className="repo-notice bad" role="status">
          <span>{home(data.repo_path)} is not there. Showing the last good copy.</span>
        </div>
      )}
      {data.card_error && (
        <div className="repo-notice bad" role="status">
          <span>
            .research/project.json: {data.card_error}.
            {data.card_loaded_at && <> Showing the last good copy, loaded <When at={data.card_loaded_at} />.</>}
          </span>
        </div>
      )}
      {data.sync && <RepoNotice projectId={project.id} sync={data.sync} onReloaded={onReloaded} />}
    </>
  )
}

/** The work, as the repo's board has it: doing, to do, blocked, done. */
export function WorkBoard({ data, project, max }: { data: Research; project: Project; max?: number }) {
  if (data.source === 'text') return <pre className="repo-text">{data.text}</pre>
  // Empty columns say nothing; only the ones with cards are drawn (to do
  // always, so an empty board still says so once).
  const cols = COLUMNS.filter((c) => c.key === 'todo' || data.board.some((b) => b.state === c.key))
  return (
    <div className="board">
      {cols.map((c) => (
        <Column key={c.key} state={c.key} label={c.label} project={project} max={max}
          items={data.board.filter((b) => b.state === c.key)} />
      ))}
    </div>
  )
}

/** The repo's notes and links, as a short list; each note opens in place. */
export function RepoDocs({ data, project }: { data: Research; project: Project }) {
  const [note, setNote] = useState<ResearchNote | null>(null)
  const [allNotes, setAllNotes] = useState(false)
  if (data.notes.length === 0 && data.links.length === 0) return null
  const rank = (k: string) => (FIRST.indexOf(k) + 1) || FIRST.length + 1
  const notes = allNotes || data.notes.length <= FEW ? data.notes
    : [...data.notes].sort((a, b) => rank(a.kind) - rank(b.kind)).slice(0, FEW)
  return (
    <>
      {data.notes.length > 0 && (
        <ul className="ov-docs">
          {notes.map((n, i) => (
            <li key={`${n.path}-${i}`}>
              <button
                className="ov-doc"
                disabled={!n.available}
                title={n.path}
                onClick={async () => {
                  const r = await withToast(api.researchNote(project.id, n.path))
                  if (r) setNote(r)
                }}
              >
                <span className="ov-doc-title">{n.title}</span>
                <span className="ov-doc-when">{n.available ? n.mtime && <When at={n.mtime} /> : 'missing'}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {data.notes.length > FEW && (
        <button className="btn ghost tiny" onClick={() => setAllNotes(!allNotes)}>
          {allNotes ? 'fewer' : `all ${data.notes.length} notes`}
        </button>
      )}
      {data.links.length > 0 && (
        <div className="ov-linkrow">
          {data.links.map((l, i) => (
            <a key={i} href={l.url} target="_blank" rel="noopener noreferrer">{l.title} ↗</a>
          ))}
        </div>
      )}
      {note && (
        <Modal title={note.title} wide onClose={() => setNote(null)}
          footer={<button className="btn" onClick={() => setNote(null)}>Close</button>}>
          <div className="tiny faint mono">{note.path} · read-only{note.truncated ? ' · cut off, the file is long' : ''}</div>
          <RepoMarkdown text={note.text} nodeIds={note.node_ids} project={project} />
        </Modal>
      )}
    </>
  )
}
