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
import { useState, type CSSProperties } from 'react'
import { api } from '../api'
import { useStore, withToast } from '../store'
import type { Thought } from '../types'
import { accentVar, useAnchored } from './Filing'

export const isLocal = (t: Pick<Thought, 'paper_ids' | 'scope'>) =>
  (t.paper_ids ?? []).length === 1 && t.scope !== 'global'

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
