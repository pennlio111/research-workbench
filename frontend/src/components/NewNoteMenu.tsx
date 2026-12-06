import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { projectPath } from '../nav'
import { plainTitle } from '../plainTitle'
import { useStore, withToast } from '../store'
import type { Paper, Thought } from '../types'
import { useAnchored } from './Filing'
import { Modal, Spinner } from './ui'
import { NoteScopeMark, isLocal } from './noteParts'

/**
 * ＋ New note, four ways — the notes pages' one button:
 *
 *   Write one            the notebook's composer
 *   Import a file        markdown/text as it is; PDF, EPUB, Word, ODT and
 *                        HTML read for their text (services/note_import);
 *                        its first heading becomes the title
 *   From a paper         a ◎ project note started from a paper: the paper
 *                        linked, then your take, its advance, the app's brief
 *   From a paper note    a ▤ paper note made a ◎ project note (the paper
 *                        stays linked in it)
 *
 * Whatever is made here is filed under the project whose page this is (none
 * on All notes) and is a project note.
 */
/** What "Import a file" offers in the picker (services/note_import.ACCEPT). */
const IMPORTABLE = '.md,.markdown,.txt,.text,.rst,.org,.tex,.csv,.tsv,.json,.yaml,.yml,.log,.adoc,.textile,.pdf,.epub,.docx,.odt,.html,.htm,.png,.jpg,.jpeg,.gif,.webp,text/*'

export default function NewNoteMenu({ projectId, notes, onChanged }: {
  /** The project whose notes page this is; "" on All notes. */
  projectId: string
  /** The notes on the page, for "from a paper note". */
  notes: Thought[]
  onChanged: () => void
}) {
  const navigate = useNavigate()
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(250)
  const file = useRef<HTMLInputElement>(null)
  const [picking, setPicking] = useState<'' | 'paper' | 'note'>('')

  const write = () => {
    hide()
    // Filed under this page's project, and none on All notes — never the
    // project last visited, which is what the composer falls back to.
    navigate(project ? `${projectPath(project, 'notebook')}?write=1&under=${project.id}` : '/notebook?write=1&under=')
  }
  // Read on the server: text as it is; PDF, Word, HTML… for their words.
  const importFile = async (f: File | undefined) => {
    if (!f) return
    const fd = new FormData()
    fd.append('file', f)
    fd.append('project_id', projectId)
    try {
      const res = await fetch('/api/notebook/import', { method: 'POST', body: fd })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.detail ?? res.statusText)
      useStore.getState().toast(`Imported ${f.name}`)
      navigate(`/note/${body.id}`)
    } catch (e) {
      useStore.getState().toast(`Could not import ${f.name} — ${(e as Error).message}`, 'err')
    }
  }

  return (
    <>
      <button ref={anchor} className="btn primary tiny" onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
        ＋ New note ▾
      </button>
      <input ref={file} type="file" hidden accept={IMPORTABLE}
        onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = '' }} />
      {open && at && (
        <div ref={pop} className="picker" style={{ left: at.left, top: at.top }} role="menu">
          <button className="picker-row" role="menuitem" onClick={write}>
            <span className="tick">✎</span><span className="ellipsis">Write one</span>
          </button>
          <button className="picker-row" role="menuitem" onClick={() => { hide(); file.current?.click() }}>
            <span className="tick">⤓</span><span className="ellipsis" title="Markdown or text as it is; PDF, Word, EPUB, OpenDocument and HTML read for their text; a picture (PNG, JPEG, GIF, WebP) as a note that shows it">Import a file…</span>
          </button>
          <button className="picker-row" role="menuitem" onClick={() => { hide(); setPicking('paper') }}
            title="A project note started from a paper: the paper linked, your take, its advance and the app's brief, to edit">
            <span className="tick">◎</span><span className="ellipsis">From a paper…</span>
          </button>
          <button className="picker-row" role="menuitem" onClick={() => { hide(); setPicking('note') }}
            title="Turn a paper note into a project note — the paper stays linked in it">
            <span className="tick">▤</span><span className="ellipsis">From a paper note…</span>
          </button>
          <div className="picker-foot tiny faint" style={{ display: 'block' }}>
            Made here, it is a ◎ project note{project ? `, filed under ${project.name}` : ''}.
          </div>
        </div>
      )}
      {picking === 'paper' && (
        <PaperPick projectId={projectId} onClose={() => setPicking('')}
          onPick={async (p) => {
            const t = await withToast(api.noteFromPaper(p.id, projectId), 'Started a project note from it')
            setPicking('')
            if (t) navigate(`/note/${t.id}`)
          }} />
      )}
      {picking === 'note' && (
        <Modal title="Make a paper note a project note" onClose={() => setPicking('')}
          footer={<button className="btn" onClick={() => setPicking('')}>Close</button>}>
          <p className="hint" style={{ marginTop: 0 }}>It stops being listed under its paper; the paper stays linked in it.</p>
          {notes.filter(isLocal).length === 0 ? <p className="tiny faint">No paper notes here.</p> : (
            <div className="np-folders">
              {notes.filter(isLocal).map((n) => (
                <button key={n.id} className="np-folder" style={{ gridTemplateColumns: '18px 1fr auto' }}
                  onClick={async () => {
                    if (await withToast(api.editThought(n.id, { scope: 'global' }), 'Now a project note')) {
                      setPicking('')
                      onChanged()
                    }
                  }}>
                  <NoteScopeMark local />
                  <span className="np-folder-name">{plainTitle(n.title) || 'untitled'}</span>
                  <span className="np-folder-path tiny faint">{plainTitle(n.papers?.[0]?.title ?? '').slice(0, 40)}</span>
                </button>
              ))}
            </div>
          )}
        </Modal>
      )}
    </>
  )
}

/** Pick a paper: this project's (or the whole library's), found by its title. */
function PaperPick({ projectId, onClose, onPick }: {
  projectId: string; onClose: () => void; onPick: (p: Paper) => void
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
    <Modal title="Start a project note from a paper" onClose={onClose}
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
