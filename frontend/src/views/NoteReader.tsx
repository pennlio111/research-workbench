import { exportNotePdf } from '../notePdf'
import PdfPages from '../components/PdfPages'
import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { closeTab, openSplit } from '../desk'
import { api } from '../api'
import { withToast } from '../store'
import { useNavLabel } from '../nav'
import type { Thought } from '../types'
import { Markdown, Spinner, hasDrawingMark } from '../components/ui'
import Composer from '../components/notebook/Composer'
import { AnchorLine } from '../components/notebook/ThoughtCard'
import { NoteFiling, NoteScopeMark, NoteTags, isLocal } from '../components/noteParts'
import { DrawingView, hasDrawing, withoutOutline } from '../components/notebook/Drawing'

/**
 * A note, read like a paper.
 *
 * The Notebook lists notes as cards; this is where one is *read*: alone, large
 * and centred, its drawing full width, what it is tied to underneath. And
 * because a note is usually about papers, any paper it cites or is tied to —
 * or any other paper or note — can be held beside it to check it against.
 *
 * The thing beside is the app's split: the real page (the reader, or another
 * note) beside or under this one, bare in a frame.
 */
type Beside = { kind: 'paper' | 'note'; id: string; title: string }

export default function NoteReader() {
  const { id = '' } = useParams()
  const [params] = useSearchParams()
  const bare = params.has('bare')
  const navigate = useNavigate()
  const [t, setT] = useState<Thought | null | undefined>(undefined)
  const [composing, setComposing] = useState<false | { draw: boolean }>(false)

  const load = useCallback(async () => {
    const r = await api.thought(id).catch(() => null)
    setT(r)
  }, [id])
  useEffect(() => {
    void load()
  }, [load])
  useNavLabel(t?.title || (t === null ? 'Note not found' : ''))

  // Another window beside this note: the paper or note as its own page.
  const holdBeside = (b: Beside) => openSplit(`/${b.kind}/${b.id}`, b.title)


  const drop = async () => {
    if (!t) return
    const ok = await withToast(api.dropThought(t.id), 'Removed')
    if (ok === undefined) return
    // Its tab goes with it, and you land where you opened it from.
    if (bare) navigate('/notebook')
    else closeTab(`note:${t.id}`, navigate)
  }
  const untie = async (aid: string) => {
    await withToast(api.dropAnchor(aid), 'Untied')
    void load()
  }
  if (t === undefined) return <div className="view"><div className="pad"><Spinner label="opening the note" /></div></div>
  if (t === null) {
    return (
      <div className="view">
        <div className="empty"><span className="glyph">✎</span><h3>This note is not here</h3><p><Link to="/notebook">Back to the Notebook</Link></p></div>
      </div>
    )
  }

  const body = withoutOutline(t.body)
  const date = (t.updated_at || t.created_at).slice(0, 10)

  return (
    <div className={`view note-read${bare ? ' bare' : ''}`}>
      {/* In a window beside a paper too: a note is written against what it is
          about, so it is edited there as well (only the way back to the
          notebook is left to the main window). */}
      {(
        <div className="note-read-bar">
          {!bare && <Link className="btn ghost tiny" to="/notebook" title="All your notes">← Notebook</Link>}
          <NoteScopeMark local={isLocal(t)} withWord />
          <span className="note-read-meta">{t.kind} · {date}</span>
          {!bare && <NoteFiling note={t} onChanged={(n) => setT({ ...t, ...n })} />}
          {bare ? t.tags.map((g) => <span key={g} className="chip dim tiny">{g}</span>)
            : <NoteTags note={t} onChanged={(n) => setT({ ...t, ...n })} />}
          <div className="topbar-spacer" />
          <button className="btn tiny" onClick={() => setComposing({ draw: false })}>Edit</button>
          <button className="btn ghost tiny" onClick={() => setComposing({ draw: true })}>✎ {hasDrawing(t.sketch) ? 'drawing' : 'draw'}</button>
          {t.file?.type === 'pdf' ? (
            <a className="btn ghost tiny" href={`/api/notebook/thoughts/${t.id}/file?download=1`}
              title={`The original file, as it was imported: ${t.file.name ?? ''}`}>⤓ original</a>
          ) : (
            <button className="btn ghost tiny" title="Save as a PDF — links to papers point to arXiv / DOI, and the papers linked are listed at the end"
              onClick={() => {
                const sheet = document.querySelector<HTMLElement>('.note-read .note-sheet')
                if (sheet) void exportNotePdf(sheet, t.title || 'Note', [...new Set([t.kind, date, ...t.tags].filter(Boolean))].join(' · '))
              }}>⤓ PDF</button>
          )}
          <button className="btn ghost tiny danger" onClick={() => void drop()}>Delete</button>
        </div>
      )}

      <div className="note-read-row">
        <div className="note-read-scroll">
          {/* An imported PDF is the note's content, shown as it is — its
              pages, its layout — with your own words, if any, under it. */}
          {t.file?.type === 'pdf' && (
            <div className="note-file">
              <div className="note-file-head tiny faint">
                {t.file.name} · {t.file.pages} page{t.file.pages === 1 ? '' : 's'}
              </div>
              <PdfPages url={`/api/notebook/thoughts/${t.id}/file`} />
            </div>
          )}
          {!(t.file?.type === 'pdf' && !t.body.trim() && !hasDrawing(t.sketch) && !(t.anchors?.length)) && (
          <article className="note-sheet" onDoubleClick={() => setComposing({ draw: false })}>
            {/* The drawing stands where the note puts it (`![drawing](#drawing)`);
                a note with no such line keeps it at the end, as before. */}
            <Markdown drawing={hasDrawing(t.sketch) ? (
              <span className="note-sheet-drawing inline">
                <DrawingView light value={t.sketch} onOpen={() => setComposing({ draw: true })} />
              </span>
            ) : undefined}>{body || (t.file?.type === 'pdf' ? '' : '*nothing written yet*')}</Markdown>
            {hasDrawing(t.sketch) && !hasDrawingMark(body) && (
              <div className="note-sheet-drawing">
                <DrawingView light value={t.sketch} onOpen={() => setComposing({ draw: true })} />
              </div>
            )}
            {/* What the note links to. Links are made in the text, with @. */}
            {(t.anchors?.length ?? 0) > 0 && (
              <section className="note-sheet-ties">
                <h4>Links</h4>
                {(t.anchors ?? []).map((a) => (
                  <div key={a.id} className="note-tie">
                    <AnchorLine a={a} subject={`This ${t.kind}`} onDrop={() => void untie(a.id)} />
                    {!bare && (a.target_kind === 'paper' || a.target_kind === 'thought') && a.target_id && (
                      <button className="btn ghost tiny" title="Hold it beside this note"
                        onClick={() => holdBeside({ kind: a.target_kind === 'paper' ? 'paper' : 'note', id: a.target_id, title: a.label })}>
                        ⇄ beside
                      </button>
                    )}
                  </div>
                ))}
              </section>
            )}
          </article>
          )}
        </div>

      </div>

      {composing && (
        <Composer
          seed={{ body: t.body, tags: t.tags, kind: t.kind, edit: t.id, draw: composing.draw }}
          onClose={() => setComposing(false)}
          onSaved={() => {
            setComposing(false)
            void load()
          }}
        />
      )}
    </div>
  )
}
