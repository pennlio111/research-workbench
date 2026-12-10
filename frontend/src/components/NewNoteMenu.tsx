import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { projectPath } from '../nav'
import { useStore, withToast } from '../store'
import { useAnchored } from './Filing'
import { PaperPick } from './noteParts'

/**
 * ＋ New note, three ways — the notes pages' one button:
 *
 *   Write one            the notebook's composer
 *   Import a file        markdown/text as it is; PDF, EPUB, Word, ODT and
 *                        HTML read for their text (services/note_import);
 *                        its first heading becomes the title
 *   From a paper         a ◎ project note started from a paper: the paper
 *                        linked, then your take, its advance, the app's brief
 *
 * Whatever is made here is filed under the project whose page this is (none
 * on All notes) and is a project note. Turning a note of one kind into the
 * other is an edit of the note (its ▤/◎ mark — noteParts' NoteKindSwitch),
 * in the lists and on the note itself, not a way to make a new one.
 */
/** What "Import a file" offers in the picker (services/note_import.ACCEPT). */
const IMPORTABLE = '.md,.markdown,.txt,.text,.rst,.org,.tex,.csv,.tsv,.json,.yaml,.yml,.log,.adoc,.textile,.pdf,.epub,.docx,.odt,.html,.htm,.png,.jpg,.jpeg,.gif,.webp,text/*'

export default function NewNoteMenu({ projectId }: {
  /** The project whose notes page this is; "" on All notes. */
  projectId: string
}) {
  const navigate = useNavigate()
  const project = useStore((s) => s.projects.find((p) => p.id === projectId))
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(250)
  const file = useRef<HTMLInputElement>(null)
  const [picking, setPicking] = useState(false)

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
          <button className="picker-row" role="menuitem" onClick={() => { hide(); setPicking(true) }}
            title="A project note started from a paper: the paper linked, your take, its advance and the app's brief, to edit">
            <span className="tick">◎</span><span className="ellipsis">From a paper…</span>
          </button>
          <div className="picker-foot tiny faint" style={{ display: 'block' }}>
            Made here, it is a ◎ project note{project ? `, filed under ${project.name}` : ''}.
          </div>
        </div>
      )}
      {picking && (
        <PaperPick projectId={projectId} title="Start a project note from a paper" onClose={() => setPicking(false)}
          onPick={async (p) => {
            const t = await withToast(api.noteFromPaper(p.id, projectId), 'Started a project note from it')
            setPicking(false)
            if (t) navigate(`/note/${t.id}`)
          }} />
      )}
    </>
  )
}
