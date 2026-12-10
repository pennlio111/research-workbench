/**
 * A note's place, drawn the same way wherever notes are listed.
 *
 * Two kinds of note, told apart at a glance by glyph and colour:
 *
 *   ▤ local   — on one paper. It is that paper's own note and is listed under
 *               the paper in the library, wherever the paper is filed.
 *   ◎ global  — on no paper, or several: a note at the level of the work,
 *               filed under projects the way a paper is.
 *
 * Filing is the papers' filing: a note can sit under several projects, be
 * moved to one, or be taken out of all of them and stay in "All notes".
 */
import { useEffect, useState, type CSSProperties } from 'react'
import { api } from '../api'
import { plainTitle } from '../plainTitle'
import { useStore, withToast } from '../store'
import type { Paper, Thought } from '../types'
import { accentVar, useAnchored } from './Filing'
import { Modal, Spinner } from './ui'

type Scoped = Pick<Thought, 'paper_ids' | 'scope' | 'home_paper' | 'home_paper_id'>

/** The paper whose own note this is, or "" for a project note — as the
 *  server says (`home_paper_id`), else worked out the same way it does:
 *  "global" pins a project note, "paper" a paper note on `home_paper`, and
 *  otherwise one paper makes it that paper's note. */
export function homePaper(t: Scoped): string {
  if (t.home_paper_id !== undefined) return t.home_paper_id
  const ps = t.paper_ids ?? []
  if (t.scope === 'global') return ''
  if (t.scope === 'paper') return t.home_paper && ps.includes(t.home_paper) ? t.home_paper : ps[0] ?? ''
  return ps.length === 1 ? ps[0] : ''
}

export const isLocal = (t: Scoped) => homePaper(t) !== ''

export const SCOPE_HINT = {
  local: 'Paper note — on one paper; listed under that paper in the library',
  global: 'Project note — on no paper, or on several; filed under projects like a paper',
}

/** ▤ or ◎, in the kind's own colour. */
export function NoteScopeMark({ local, withWord = false }: { local: boolean; withWord?: boolean }) {
  return (
    <span className={`nscope ${local ? 'local' : 'global'}`} title={local ? SCOPE_HINT.local : SCOPE_HINT.global}>
      <span className="nscope-glyph" aria-hidden>{local ? '▤' : '◎'}</span>
      {withWord && <span className="nscope-word">{local ? 'paper note' : 'project note'}</span>}
    </span>
  )
}

/**
 * ▤ or ◎ as a control: what kind of note this is, and the way to change it —
 * a paper note made a project note, or a project note made the own note of
 * one of its papers (or of another paper, which it is then linked to).
 * The same in a list of notes and on the note itself.
 */
export function NoteKindSwitch({ note, withWord = false, onChanged }: {
  note: Thought
  withWord?: boolean
  onChanged: (t: Thought) => void
}) {
  const local = isLocal(note)
  const home = homePaper(note)
  const papers = note.papers ?? (note.paper_ids ?? []).map((id) => ({ id, title: '' }))
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(280)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)

  const set = async (scope: 'global' | 'paper', paper = '') => {
    setBusy(true)
    const r = await withToast(api.editThought(note.id, { scope, home_paper: paper }),
      scope === 'global' ? 'Now a project note' : 'Now a paper note')
    setBusy(false)
    if (!r) return
    hide()
    setPicking(false)
    onChanged(r)
  }
  const name = (p: { id: string; title: string }) => plainTitle(p.title).slice(0, 60) || 'its paper'

  return (
    <>
      <button ref={anchor} className={`nkind-btn${open ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); e.preventDefault(); toggle() }}
        title={`${local ? SCOPE_HINT.local : SCOPE_HINT.global} — click to change`}>
        <NoteScopeMark local={local} withWord={withWord} />
      </button>
      {open && at && (
        <div ref={pop} className="picker" style={{ left: at.left, top: at.top }} role="menu"
          onClick={(e) => e.stopPropagation()}>
          <div className="picker-head micro">{local ? 'a paper note' : 'a project note'}</div>
          {local && (
            <button className="picker-row" role="menuitem" disabled={busy} onClick={() => void set('global')}
              title="A note at the level of the work: no longer listed under its paper; the paper stays linked">
              <span className="tick"><NoteScopeMark local={false} /></span>
              <span className="ellipsis">Make it a project note</span>
            </button>
          )}
          {papers.filter((p) => p.id !== home).slice(0, 6).map((p) => (
            <button key={p.id} className="picker-row" role="menuitem" disabled={busy} onClick={() => void set('paper', p.id)}
              title={`Listed under this paper in the library: ${plainTitle(p.title)}`}>
              <span className="tick"><NoteScopeMark local /></span>
              <span className="ellipsis">{local ? 'Move it to' : 'Paper note on'} {name(p)}</span>
            </button>
          ))}
          <button className="picker-row" role="menuitem" disabled={busy} onClick={() => { hide(); setPicking(true) }}
            title="Pick a paper — the note is linked to it and listed under it">
            <span className="tick"><NoteScopeMark local /></span>
            <span className="ellipsis">{papers.length ? 'Paper note on another paper…' : 'Paper note on a paper…'}</span>
          </button>
          <div className="picker-foot tiny faint" style={{ display: 'block' }}>
            A ▤ paper note is listed under its paper; a ◎ project note sits at the level of the work. The papers stay linked either way.
          </div>
        </div>
      )}
      {picking && (
        <PaperPick title="Make it a paper note on…" onClose={() => setPicking(false)}
          onPick={(p) => void set('paper', p.id)} />
      )}
    </>
  )
}

/** Pick a paper: a project's (or the whole library's), found by its title. */
export function PaperPick({ projectId = '', title, onClose, onPick }: {
  projectId?: string; title: string; onClose: () => void; onPick: (p: Paper) => void
}) {
  const [q, setQ] = useState('')
  const [papers, setPapers] = useState<Paper[] | null>(null)
  useEffect(() => {
    const t = window.setTimeout(() => {
      void api.papers({ project: projectId || undefined, q: q.trim() || undefined })
        .then((r) => setPapers(r.papers.slice(0, 60))).catch(() => setPapers([]))
    }, q ? 200 : 0)
    return () => window.clearTimeout(t)
  }, [q, projectId])
  return (
    <Modal title={title} onClose={onClose}
      footer={<button className="btn" onClick={onClose}>Cancel</button>}>
      <input className="input" autoFocus placeholder="Find a paper by its title…" value={q}
        onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 8 }} />
      {papers === null ? <Spinner /> : papers.length === 0 ? <p className="tiny faint">No paper matches.</p> : (
        <div className="np-folders">
          {papers.map((p) => (
            <button key={p.id} className="np-folder" style={{ gridTemplateColumns: '1fr auto' }} onClick={() => onPick(p)}>
              <span className="np-folder-name">{plainTitle(p.title)}</span>
              <span className="np-folder-path tiny faint">{[p.author_line, p.year].filter(Boolean).join(' · ')}</span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  )
}

/**
 * Which projects a note is filed under, as chips, and the picker that changes
 * it: tick to file it under a project too, untick to take it out, "move" to
 * make that project its only one.
 */
export function NoteFiling({ note, here = '', onChanged }: {
  note: Thought
  /** The project whose list this is; its chip is left off. "" for all notes. */
  here?: string
  onChanged: (t: Thought) => void
}) {
  const all = useStore((s) => s.projects)
  // The tutorial is hidden from the rail; it is not somewhere to file a note.
  const projects = all.filter((p) => p.key !== 'tutorial')
  const filed = note.projects ?? (note.project_id ? [note.project_id] : [])
  const byId = new Map(all.map((p) => [p.id, p]))
  const shown = filed.filter((id) => id !== here && byId.has(id))
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(260)
  const [busy, setBusy] = useState('')

  const act = async (pid: string, op: 'add' | 'remove' | 'move') => {
    const p = byId.get(pid)
    setBusy(pid)
    const word = op === 'add' ? `Filed under ${p?.name}` : op === 'move' ? `Moved to ${p?.name}` : `Taken out of ${p?.name}`
    const r = await withToast(api.fileThoughts([note.id], pid, op), word)
    setBusy('')
    if (!r) return
    useStore.getState().touchMembership()
    void useStore.getState().reloadProjects()
    onChanged(r.thoughts[0])
    if (op === 'move') hide()
  }

  return (
    <>
      <button ref={anchor} className={`filing${open ? ' on' : ''}`}
        onClick={(e) => { e.stopPropagation(); toggle() }}
        title="which projects this note is filed under — click to file, move or take out">
        {shown.length === 0 ? (
          <span className={`chip ${filed.length === 0 ? 'unfiled' : 'dim'}`}>
            {filed.length === 0 ? 'unfiled' : 'this project only'}
          </span>
        ) : (
          <>
            {shown.slice(0, 2).map((id) => {
              const p = byId.get(id)!
              return (
                <span key={id} className="chip proj" style={{ '--proj': accentVar(p.accent) } as CSSProperties}
                  title={`filed under ${p.name}`}>{p.name}</span>
              )
            })}
            {shown.length > 2 && <span className="chip dim">+{shown.length - 2}</span>}
          </>
        )}
      </button>
      {open && at && (
        <div ref={pop} className="picker" style={{ left: at.left, top: at.top }} role="menu"
          onClick={(e) => e.stopPropagation()}>
          <div className="picker-head micro">filed under</div>
          {projects.length === 0 ? (
            <div className="picker-blank tiny dim">No projects yet.</div>
          ) : projects.map((p) => {
            const on = filed.includes(p.id)
            return (
              <div key={p.id} className="picker-row-wrap">
                <button className={`picker-row${on ? ' on' : ''}`} role="menuitemcheckbox" aria-checked={on}
                  disabled={busy !== ''} onClick={() => void act(p.id, on ? 'remove' : 'add')}
                  title={on ? `take it out of ${p.name}` : `file it under ${p.name} too`}>
                  <span className="tick" style={{ color: accentVar(p.accent) }}>{busy === p.id ? '·' : on ? '✓' : ''}</span>
                  <span className="ellipsis">{p.name}</span>
                </button>
                {!(on && filed.length === 1) && (
                  <button className="picker-move tiny" disabled={busy !== ''} onClick={() => void act(p.id, 'move')}
                    title={`move it to ${p.name} only`}>move</button>
                )}
              </div>
            )
          })}
          <div className="picker-foot tiny faint" style={{ display: 'block' }}>
            Tick to file it under more than one project; “move” makes that one its only project.
            A note in none stays in All notes.
          </div>
          <button className="picker-row" role="menuitem" onClick={hide} style={{ marginTop: 2 }}>
            <span className="tick" /><span className="ellipsis dim">done</span>
          </button>
        </div>
      )}
    </>
  )
}

/** A note's tags, editable in place: × takes one off, + adds. */
export function NoteTags({ note, onChanged, onPick }: {
  note: Thought
  onChanged: (t: Thought) => void
  /** Clicking a tag filters by it. */
  onPick?: (tag: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const [word, setWord] = useState('')
  const tags = note.tags ?? []

  const save = async (next: string[]) => {
    const r = await withToast(api.editThought(note.id, { tags: next }))
    if (r) onChanged(r)
  }

  return (
    <div className="ntags" onClick={(e) => e.stopPropagation()}>
      {tags.map((g) => (
        <span key={g} className="chip dim tiny ntag">
          <button className="ntag-name" onClick={() => onPick?.(g)} title={`show notes tagged ${g}`}>{g}</button>
          <button className="ntag-x" onClick={() => void save(tags.filter((x) => x !== g))} aria-label={`remove tag ${g}`}>×</button>
        </span>
      ))}
      {adding ? (
        <input className="input tiny ntag-input" autoFocus value={word} placeholder="tag"
          onChange={(e) => setWord(e.target.value)}
          onBlur={() => { setAdding(false); setWord('') }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setAdding(false); setWord('') }
            if (e.key === 'Enter') {
              const w = word.trim()
              setAdding(false); setWord('')
              if (w && !tags.includes(w)) void save([...tags, w])
            }
          }} />
      ) : (
        <button className="ntag-add tiny" onClick={() => setAdding(true)} title="add a tag">＋</button>
      )}
    </div>
  )
}
