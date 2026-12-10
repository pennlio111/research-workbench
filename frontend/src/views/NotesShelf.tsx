import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { plainTitle } from '../plainTitle'
import { useStore, withToast } from '../store'
import type { Thought } from '../types'
import { ago } from '../components/time'
import { NoteFiling, NoteKindSwitch, NoteScopeMark, NoteTags, SCOPE_HINT, isLocal } from '../components/noteParts'
import NewNoteMenu from '../components/NewNoteMenu'

/**
 * Your own notes as first-class things on the shelf, beside the papers —
 * starred (★, kept in front) and anchored (⚓, what the work stands on), and
 * filed under projects the way papers are.
 *
 * Two places: `global` is All notes, every note whatever it is filed under
 * (the notes' version of All papers); without it, one project's notes — Read ›
 * Notes, and the list view of Think › Notebook (which passes its view switch
 * in as `toggle`). Both list, filter and sort the same way.
 *
 * Two kinds, each with its own mark (see noteParts):
 *   ◎ project note — on no paper, or several;
 *   ▤ paper note   — on one paper, and listed under that paper in the library.
 */
type Scope = 'all' | 'global' | 'local' | 'unfiled' | 'starred' | 'anchors'

/** A note's first words as plain text: no heading line (its title), a
 *  diagram said as one, links as their names, no markdown marks. */
const gist = (body: string) => body
  .replace(/^\s*#+\s*.*\n?/, '')
  .replace(/```[\s\S]*?(```|$)/g, ' (diagram) ')
  .replace(/!?\[@?([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#*_`>|]/g, '')
  .replace(/\s+/g, ' ')
  .trim()

/** A paper as a pill names it: the name before the colon when it has one
 *  ("FooNet: Fast Ranking of Bar…" → "FooNet"), else its first words. */
function shortTitle(title: string): string {
  const t = plainTitle(title) || 'untitled'
  const head = t.split(/[:：]/)[0].trim()
  if (head.length >= 2 && head.length <= 28 && head.length < t.length) return head
  if (!/\s/.test(t)) return t.length > 14 ? `${t.slice(0, 13)}…` : t // CJK: no spaces
  let out = ''
  for (const w of t.split(/\s+/)) {
    if ((out + ' ' + w).trim().length > 24) break
    out = (out + ' ' + w).trim()
  }
  if (out.length >= t.length) return t
  // Whole words that say too little ("Exploratory…"): cut by letters instead.
  return out.length >= 12 ? `${out}…` : `${t.slice(0, 22).trim()}…`
}

const KIND_WORD: Record<string, string> = { insight: 'note', question: 'question', summary: 'summary', method: 'method', todo: 'to do' }

export default function NotesShelf({ global = false, toggle }: {
  global?: boolean
  /** Put in the toolbar: the Notebook's cards/list switch, when it shows this. */
  toggle?: ReactNode
}) {
  const projectId = useStore((s) => (global ? '' : s.projectId))
  const projects = useStore((s) => s.projects)
  const project = projects.find((p) => p.id === projectId)
  const [notes, setNotes] = useState<Thought[] | null>(null)
  const [scope, setScope] = useState<Scope>('all')
  const [q, setQ] = useState('')
  const [tag, setTag] = useState('')
  const [inProject, setInProject] = useState('') // All notes: narrow to one project
  const [picked, setPicked] = useState<string[]>([])
  // How the list is ordered: by kind (project notes, then paper notes — the
  // default), last updated, first written, or name. `desc` reverses it.
  const [sort, setSort] = useState<'kind' | 'updated' | 'written' | 'name'>('kind')
  const [desc, setDesc] = useState(false)
  const sortBy = (k: typeof sort) => { if (k === sort) setDesc(!desc); else { setSort(k); setDesc(false) } }
  const arrow = (k: typeof sort) => (sort === k ? (desc ? ' ↑' : ' ↓') : '')
  const [target, setTarget] = useState('')

  const load = useCallback(async () => {
    const r = await api.thoughts(global ? { limit: 1000 } : { project: projectId, limit: 600 }).catch(() => null)
    const mine = (r?.thoughts ?? []).filter((t) => !(t.tags ?? []).includes('verdict'))
    // In a project: the notes filed under it; the unfiled ones are the notebook's.
    setNotes(global ? mine : mine.filter((t) => (t.projects ?? [t.project_id]).includes(projectId)))
  }, [projectId, global])
  useEffect(() => { void load() }, [load])
  useEffect(() => setPicked([]), [scope, tag, inProject, projectId])

  const replace = (t: Thought) => setNotes((ns) => {
    const next = (ns ?? []).map((x) => (x.id === t.id ? t : x))
    // Taken out of the project whose list this is: it leaves the list.
    return global ? next : next.filter((x) => (x.projects ?? []).includes(projectId))
  })

  const filed = (t: Thought) => t.projects ?? (t.project_id ? [t.project_id] : [])
  const base = useMemo(() => (notes ?? []).filter((t) => !inProject || filed(t).includes(inProject)), [notes, inProject])

  const counts = useMemo(() => ({
    all: base.length,
    global: base.filter((t) => !isLocal(t)).length,
    local: base.filter(isLocal).length,
    unfiled: base.filter((t) => filed(t).length === 0).length,
    starred: base.filter((t) => t.starred).length,
    anchors: base.filter((t) => t.anchor).length,
  }), [base])

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase()
    return base
      .filter((t) => scope === 'global' ? !isLocal(t) : scope === 'local' ? isLocal(t)
        : scope === 'unfiled' ? filed(t).length === 0
          : scope === 'starred' ? t.starred : scope === 'anchors' ? t.anchor : true)
      .filter((t) => !tag || (t.tags ?? []).includes(tag))
      .filter((t) => !term || `${t.title} ${t.body} ${(t.tags ?? []).join(' ')}`.toLowerCase().includes(term))
      .sort((a, b) => {
        const name = (x: Thought) => (plainTitle(x.title) || x.body || '').trim().toLowerCase()
        const when = (x: Thought) => (sort === 'written' ? x.created_at : x.updated_at || x.created_at) || ''
        // By kind: project notes, then paper notes; inside each, anchored and
        // starred first, then the most recently touched.
        const kind = sort === 'kind' ? Number(isLocal(a)) - Number(isLocal(b)) : 0
        if (kind) return kind
        const by = sort === 'name' ? name(a).localeCompare(name(b))
          : sort === 'kind' ? (Number(!!b.anchor) - Number(!!a.anchor) || Number(!!b.starred) - Number(!!a.starred)
            || when(b).localeCompare(when(a)))
            : when(b).localeCompare(when(a))
        return desc ? -by : by
      })
  }, [base, scope, q, tag, sort, desc])

  const flip = async (t: Thought, field: 'starred' | 'anchor') => {
    const next = !t[field]
    setNotes((ns) => (ns ?? []).map((x) => (x.id === t.id ? { ...x, [field]: next } : x)))
    const r = await withToast(api.editThought(t.id, { [field]: next }))
    if (!r) void load()
  }

  // Deleting asks once, in the tray itself: the button turns into "delete N?".
  const [arming, setArming] = useState(false)
  useEffect(() => setArming(false), [picked])
  const drop = async () => {
    const ids = [...picked]
    const done = await Promise.all(ids.map((id) => api.dropThought(id).then(() => id).catch(() => '')))
    const gone = done.filter(Boolean)
    useStore.getState().toast(gone.length === ids.length ? `Deleted ${gone.length} note${gone.length === 1 ? '' : 's'}`
      : `Deleted ${gone.length} of ${ids.length} — the rest could not be deleted`, gone.length === ids.length ? 'info' : 'err')
    setNotes((ns) => (ns ?? []).filter((x) => !gone.includes(x.id)))
    setPicked([])
    useStore.getState().touchMembership()
    void useStore.getState().reloadProjects()
  }

  const bulk = async (op: 'add' | 'remove' | 'move', pid: string) => {
    if (!pid || picked.length === 0) return
    const name = projects.find((p) => p.id === pid)?.name ?? 'the project'
    const word = op === 'add' ? `Filed ${picked.length} under ${name}` : op === 'move' ? `Moved ${picked.length} to ${name}` : `Took ${picked.length} out of ${name}`
    const r = await withToast(api.fileThoughts(picked, pid, op), word)
    if (!r) return
    setPicked([])
    useStore.getState().touchMembership()
    void useStore.getState().reloadProjects()
    void load()
  }

  // The same filters in a project as in All notes — but "unfiled", which
  // no note in a project's list is.
  const SCOPES: { key: Scope; label: ReactNode; hint: string }[] = [
    { key: 'all', label: global ? 'all' : 'all notes', hint: global ? 'every note of yours' : 'every note filed under this project' },
    { key: 'global', label: <><NoteScopeMark local={false} /> project notes</>, hint: SCOPE_HINT.global },
    { key: 'local', label: <><NoteScopeMark local /> paper notes</>, hint: SCOPE_HINT.local },
    ...(global ? [
      { key: 'unfiled' as Scope, label: 'unfiled', hint: 'notes filed under no project' },
    ] : []),
    { key: 'starred', label: '★ starred', hint: 'the notes you starred' },
    { key: 'anchors', label: '⚓ anchors', hint: 'the notes the work stands on' },
  ]
  const allPicked = shown.length > 0 && shown.every((t) => picked.includes(t.id))

  return (
    <div className="view">
      {global && (
        <div className="toolbar ns-head">
          <h2 className="ns-h">All notes</h2>
          <span className="faint tiny">every note you wrote, whatever it is filed under — file, move and tag them here</span>
        </div>
      )}
      <div className="toolbar ns-bar">
        {toggle}
        <div className="seg" role="tablist">
          {SCOPES.map((s) => (
            <button key={s.key} className={`seg-btn${scope === s.key ? ' on' : ''}`} onClick={() => setScope(s.key)} title={s.hint}>
              {s.label} <span className="seg-n">{counts[s.key]}</span>
            </button>
          ))}
        </div>
        {global && (
          <select className="input tiny ns-proj" value={inProject} onChange={(e) => setInProject(e.target.value)}
            title="only the notes filed under one project">
            <option value="">any project</option>
            {projects.filter((p) => p.key !== 'tutorial').map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <input className="input ns-find" placeholder="Search your notes…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input tiny ns-sort" value={sort} onChange={(e) => { setSort(e.target.value as typeof sort); setDesc(false) }}
          title="How the list is ordered">
          <option value="kind">by kind</option>
          <option value="updated">last updated</option>
          <option value="written">first written</option>
          <option value="name">by name</option>
        </select>
        {tag && (
          <button className="chip tiny ns-tagfilter" onClick={() => setTag('')} title="stop filtering by this tag">#{tag} ×</button>
        )}
        <div className="topbar-spacer" />
        <NewNoteMenu projectId={projectId} />
      </div>

      {picked.length > 0 && (
        <div className="toolbar ns-tray">
          <span className="tiny">{picked.length} selected</span>
          <select className="input tiny" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">project…</option>
            {projects.filter((p) => p.key !== 'tutorial').map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button className="btn tiny" disabled={!target} onClick={() => void bulk('add', target)}>file under</button>
          <button className="btn tiny" disabled={!target} onClick={() => void bulk('move', target)}>move to</button>
          {!global && (
            <button className="btn tiny" onClick={() => void bulk('remove', projectId)}>take out of {project?.name ?? 'this project'}</button>
          )}
          {arming ? (
            <>
              <button className="btn tiny danger-solid" onClick={() => void drop()}>delete {picked.length} for good</button>
              <button className="btn ghost tiny" onClick={() => setArming(false)}>keep</button>
            </>
          ) : (
            <button className="btn tiny" onClick={() => setArming(true)} title="Delete the selected notes — asks once more">delete</button>
          )}
          <button className="btn ghost tiny" onClick={() => setPicked([])}>clear</button>
        </div>
      )}

      <div className="view-body">
        {notes === null ? (
          <p className="faint tiny ns-empty">loading…</p>
        ) : shown.length === 0 ? (
          <p className="faint tiny ns-empty">
            {scope === 'global' ? 'No project notes yet — a note about no paper, or several, shows here.'
              : scope === 'local' ? 'No paper notes yet — a note written on one paper shows here, and under that paper in the library.'
                : scope === 'unfiled' ? 'Every note is filed under a project.'
                  : scope === 'starred' ? 'Nothing starred yet — ☆ a note to keep it in front.'
                    : scope === 'anchors' ? 'No anchors yet — ⚓ the notes the work stands on.'
                      : global ? 'No notes yet.' : 'No notes in this project yet.'}
          </p>
        ) : (
          <table className="ns-table">
            <thead>
              <tr>
                <th className="ns-ic">
                  <input type="checkbox" checked={allPicked} aria-label="select all shown"
                    onChange={() => setPicked(allPicked ? [] : shown.map((t) => t.id))} />
                </th>
                <th className="ns-ic" title="starred">★</th>
                <th className="ns-ic" title="anchored">⚓</th>
                <th><button className="ns-sorth" onClick={() => sortBy('name')} title="Sort by name">Note{arrow('name')}</button></th>
                <th className="ns-about-h">About</th>
                <th className="ns-proj-h">{global ? 'Projects' : 'Also in'}</th>
                <th className="ns-tags-h">Tags</th>
                <th className="ns-when"><button className="ns-sorth" onClick={() => sortBy('updated')} title="Sort by last updated">Updated{arrow('updated')}</button></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t, n) => {
                const local = isLocal(t)
                // By kind: a heading where project notes give way to paper notes.
                const head = sort === 'kind' && (n === 0 || isLocal(shown[n - 1]) !== local)
                const ps = t.papers ?? (t.paper_ids ?? []).map((id) => ({ id, title: '' }))
                const first = gist(t.body || '')
                return (
                  <Fragment key={t.id}>
                  {head && (
                    <tr className="ns-group"><td colSpan={8}>
                      <NoteScopeMark local={local} withWord /> <span className="tiny faint">{shown.filter((x) => isLocal(x) === local).length}</span>
                    </td></tr>
                  )}
                  <tr className={`ns-row ${local ? 'local' : 'global'}`}>
                    <td className="ns-ic">
                      <input type="checkbox" checked={picked.includes(t.id)} aria-label={`select ${t.title}`}
                        onChange={() => setPicked((s) => (s.includes(t.id) ? s.filter((x) => x !== t.id) : [...s, t.id]))} />
                    </td>
                    <td className="ns-ic">
                      <button className={`ns-flag star${t.starred ? ' on' : ''}`} onClick={() => void flip(t, 'starred')}
                        aria-pressed={!!t.starred} title={t.starred ? 'Unstar' : 'Star: keep it in front'}>{t.starred ? '★' : '☆'}</button>
                    </td>
                    <td className="ns-ic">
                      <button className={`ns-flag anchor${t.anchor ? ' on' : ''}`} onClick={() => void flip(t, 'anchor')}
                        aria-pressed={!!t.anchor} title={t.anchor ? 'Unanchor' : 'Anchor: a note the work stands on'}>⚓</button>
                    </td>
                    <td className="ns-note">
                      <div className="ns-titleline">
                        <NoteKindSwitch note={t} onChanged={replace} />
                        <Link to={`/note/${t.id}`} className="ns-title">{plainTitle(t.title) || 'untitled'}</Link>
                      </div>
                      {t.file?.type === 'pdf'
                        ? <span className="ns-first">PDF · {t.file.pages} page{t.file.pages === 1 ? '' : 's'}{first ? ` · ${first.slice(0, 120)}` : ''}</span>
                        : first && <span className="ns-first">{first.slice(0, 160)}</span>}
                    </td>
                    <td className="ns-about">
                      {ps.length === 0 ? <span className="tiny faint">no paper</span> : (
                        <div className="ns-pills">
                          {ps.slice(0, 3).map((p) => (
                            <Link key={p.id} to={`/paper/${p.id}`} className="ns-pill" title={plainTitle(p.title)}>
                              {shortTitle(p.title)}
                            </Link>
                          ))}
                          {ps.length > 3 && (
                            <span className="ns-pill more" title={ps.slice(3).map((p) => plainTitle(p.title)).join('\n')}>+{ps.length - 3}</span>
                          )}
                        </div>
                      )}
                      {t.kind !== 'insight' && <span className="ns-kind tiny faint">{KIND_WORD[t.kind] ?? t.kind}</span>}
                    </td>
                    <td className="filing-cell">
                      <NoteFiling note={t} here={global ? '' : projectId} onChanged={replace} />
                    </td>
                    <td className="ns-tags"><NoteTags note={t} onChanged={replace} onPick={setTag} /></td>
                    <td className="ns-when tiny faint" title={`written ${t.created_at.slice(0, 10)} · updated ${(t.updated_at || t.created_at).slice(0, 10)}`}>
                      {ago(sort === 'written' ? t.created_at : t.updated_at || t.created_at)}
                    </td>
                  </tr>
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
