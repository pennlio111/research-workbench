import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Annotation, LinkedNote, LinkedPassage, MarkRole } from '../../types'
import { ROLE_HUE } from './Guide'
import { markBox } from './ink'
import { markHue } from './Minimap'
import { markStandIn } from './tools'
import { Markdown } from '../ui'

/**
 * Linked notes: one idea, tied to every passage it turns up in.
 *
 * A mark's note belongs to one place. What a careful reader actually writes in
 * a margin is as often "same trick as on p3" or "this is what §5 quietly
 * contradicts" — a note whose whole content is that several places belong
 * together. A tag can gather passages but has nothing to say about them; a
 * mark's note can say something, but only about itself. A linked note is both:
 * a name and your words, held by as many passages as turn out to share it, in
 * this paper and in others.
 *
 * It is not a new kind of object. It is a notebook thought whose anchors land
 * on marks, so the graph, the revisits and the backlinks all treat it like any
 * other thought, and nothing written here is stranded in the reader.
 *
 * The panel is where you work on a note. The paper does the rest: every passage
 * a note holds shows the note's name in the margin, so a passage you come back
 * to tells you what it belongs to.
 */

/** What a passage says, for a list: its own words, the note written on it, or
 *  failing both the words it was linked with. */
export const passageText = (p: LinkedPassage) =>
  (p.quote || p.comment || p.label || (p.kind ? markStandIn(p.kind) : 'a passage')).replace(/\s+/g, ' ').trim()

/** The words a link keeps, so a passage whose mark is later deleted is still
 *  something you can read rather than an id. */
export const markLabel = (m: Annotation) =>
  (m.quote || m.comment || markStandIn(m.kind)).replace(/\s+/g, ' ').trim().slice(0, 180)

/** A passage's hue away from the page, read on the same scale as `markHue`. */
const passageHue = (p: LinkedPassage) =>
  p.origin === 'ai' ? ROLE_HUE[(p.role || 'method') as MarkRole] : `var(--pen-${p.color || 'yellow'}-ui)`

interface Here {
  p: LinkedPassage
  mark: Annotation
}

interface Elsewhere {
  paperId: string
  title: string
  rows: LinkedPassage[]
}

/**
 * Where a note's passages are, seen from the paper being read.
 *
 * For this paper the live marks decide, not the server's copy of them: a
 * passage deleted a second ago shows as gone, and one brought back by undo is
 * back at once, without anyone asking the server again.
 */
export function placePassages(note: LinkedNote, paperId: string, byId: Map<string, Annotation>) {
  const here: Here[] = []
  const away = new Map<string, Elsewhere>()
  const gone: LinkedPassage[] = []
  for (const p of note.passages) {
    const mark = byId.get(p.mark_id)
    if (mark) here.push({ p, mark })
    else if (!p.alive || p.paper_id === paperId) gone.push(p)
    else {
      const slot = away.get(p.paper_id) ?? { paperId: p.paper_id, title: p.paper_title || 'another paper', rows: [] }
      slot.rows.push(p)
      away.set(p.paper_id, slot)
    }
  }
  here.sort((a, b) => a.mark.page - b.mark.page || markBox(a.mark).y - markBox(b.mark).y)
  return { here, away: [...away.values()], gone }
}

type Patch = { title?: string; body?: string }

interface Handlers {
  onHold: (n: LinkedNote | null) => void
  onJump: (page: number, y: number) => void
  /** Hold one passage in the second view, beside the one being read. */
  onSecond: (page: number, y: number) => void
  onOpenPaper: (paperId: string, page: number) => void
  onOpenBeside: (paperId: string, page: number, y: number) => void
  onUnlink: (noteId: string, markId: string) => void
  onEdit: (noteId: string, patch: Patch) => void
  onDelete: (noteId: string) => void
  onAsk: (n: LinkedNote) => void
  onNotebook: (n: LinkedNote) => void
  onStep: (dir: 1 | -1) => void
  /** Open the note in the full editor (the composer, or the take editor for a take). */
  onOpenEditor?: (n: LinkedNote) => void
}

/**
 * Every linked note that reaches into this paper.
 *
 * Opening a note and holding it are one gesture, the way following a tag
 * thread is. The note you are reading about is the one whose passages light up
 * on the page and the map, and the one the next passage you link will join.
 */
export function LinkPanel({
  notes,
  held,
  paperId,
  marks,
  ...on
}: {
  /** Every note holding a passage in this paper. */
  notes: LinkedNote[]
  /** The note in hand, shown first and open. It may hold nothing here yet:
   *  picked up in another paper, it is how a note reaches this one. */
  held: LinkedNote | null
  paperId: string
  /** Every mark in this paper, beacons included, as it stands now. */
  marks: Annotation[]
} & Handlers) {
  const byId = useMemo(() => new Map(marks.map((m) => [m.id, m])), [marks])
  const shown = useMemo(
    () => (held && !notes.some((n) => n.id === held.id) ? [held, ...notes] : notes),
    [held, notes],
  )

  if (shown.length === 0) {
    return (
      <p className="tiny dim" style={{ lineHeight: 1.65 }}>
        No notes on this paper yet. Write one with <b>✎ new note on this paper</b> above, or tie an
        idea (a concept, a pattern, a question) to every passage it turns up in. Select a passage and press <kbd>K</kbd>, or{' '}
        <b>⛓ link</b> in the bar, and name the note. You then hold it, so every passage you link
        after that joins it with one key, here or in another paper. Its passages carry its name in
        the margin and light up on the map while you hold it, and <kbd>{'{'}</kbd>{' '}
        <kbd>{'}'}</kbd> step between them.
      </p>
    )
  }

  return (
    <>
      <div className="micro" style={{ marginBottom: 8 }}>
        {notes.length} note{notes.length === 1 ? '' : 's'} on this paper
      </div>
      {shown.map((n) => (
        <LinkCard key={n.id} note={n} open={n.id === held?.id} paperId={paperId} byId={byId} {...on} />
      ))}
    </>
  )
}

function LinkCard({
  note,
  open,
  paperId,
  byId,
  onHold,
  onJump,
  onSecond,
  onOpenPaper,
  onOpenBeside,
  onUnlink,
  onEdit,
  onDelete,
  onAsk,
  onNotebook,
  onStep,
  onOpenEditor,
}: { note: LinkedNote; open: boolean; paperId: string; byId: Map<string, Annotation> } & Handlers) {
  const { here, away, gone } = useMemo(() => placePassages(note, paperId, byId), [note, paperId, byId])
  const elsewhere = away.reduce((n, a) => n + a.rows.length, 0)
  const [armed, setArmed] = useState(false)
  /** The name is in the head already, so its field only appears when asked
   *  for — or when there is no name to show. */
  const [naming, setNaming] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // Picked up from the margin, the card comes into view: the slip you clicked
  // and the note it names should both be on screen. Put down, it forgets a
  // half-made rename or decision to delete it.
  useEffect(() => {
    if (open) {
      ref.current?.scrollIntoView({ block: 'nearest' })
      if (!note.title.trim()) setNaming(true)
    } else {
      setArmed(false)
      setNaming(false)
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`link-card${open ? ' on' : ''}`} ref={ref}>
      <button
        className="link-head"
        onClick={() => onHold(open ? null : note)}
        title={open ? 'put this note down' : 'hold this note: its passages light up, and K links more to it'}
      >
        <span className="link-glyph" aria-hidden="true">⛓</span>
        <span className="link-name">{note.title || 'untitled'}</span>
        <span
          className="link-count mono"
          title={`${here.length} here${elsewhere ? `, ${elsewhere} in ${away.length} other paper${away.length === 1 ? '' : 's'}` : ''}`}
        >
          {here.length}
          {elsewhere > 0 && <i> +{elsewhere}</i>}
        </span>
      </button>
      {!open && note.body.trim() && <p className="link-gist">{note.body.trim()}</p>}

      {open && (
        <div className="link-open">
          <NoteFields note={note} naming={naming} onNamed={() => setNaming(false)} onEdit={onEdit} onOpenEditor={onOpenEditor} />

          {here.length === 0 && (
            <p className="tiny dim" style={{ margin: '6px 0' }}>
              Nothing in this paper yet. Select a passage and press <kbd>K</kbd> to link it here.
            </p>
          )}
          {here.length > 0 && (
            <div className="link-rows">
              {here.map(({ p, mark }) => {
                const y = markBox(mark).y
                return (
                  <div key={p.anchor_id} className="link-row">
                    <button
                      className="thread-mark"
                      onClick={() => onJump(mark.page, y)}
                      title="go to this passage (hold ⌥ to open it in the second view instead)"
                    >
                      <i className="thread-swatch" style={{ background: markHue(mark) }} />
                      <span className="mono faint">p{mark.page + 1}</span>
                      <span className="thread-snip">
                        {(mark.quote || mark.comment || p.label || markStandIn(mark.kind)).replace(/\s+/g, ' ')}
                      </span>
                    </button>
                    <button
                      className="link-act"
                      onClick={() => onSecond(mark.page, y)}
                      title="open this passage in the second view, next to the one you are reading"
                    >
                      ⊟
                    </button>
                    <button
                      className="link-act"
                      onClick={() => onUnlink(note.id, mark.id)}
                      title="unlink: the mark stays, it just leaves this note"
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {away.length > 0 && (
            <>
              <div className="thread-sub micro">in other papers</div>
              {away.map((a) => (
                <div key={a.paperId} className="link-away">
                  <div className="link-away-title">{a.title}</div>
                  {a.rows.map((p) => (
                    <div key={p.anchor_id} className="link-row">
                      <button
                        className="thread-mark"
                        onClick={() => onOpenPaper(p.paper_id, p.page)}
                        title="open that paper at this passage"
                      >
                        <i className="thread-swatch" style={{ background: passageHue(p) }} />
                        <span className="mono faint">p{p.page + 1}</span>
                        <span className="thread-snip">{passageText(p)}</span>
                      </button>
                      <button
                        className="link-act"
                        onClick={() => onOpenBeside(p.paper_id, p.page, p.y)}
                        title="open that paper beside this one, at this passage"
                      >
                        ⧉
                      </button>
                      <button
                        className="link-act"
                        onClick={() => onUnlink(note.id, p.mark_id)}
                        title="unlink: the mark stays, it just leaves this note"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </>
          )}

          {gone.length > 0 && (
            <>
              <div className="thread-sub micro">marks since deleted</div>
              {gone.map((p) => (
                <div key={p.anchor_id} className="link-row gone">
                  <span className="thread-mark">
                    <span className="thread-snip">{passageText(p)}</span>
                  </span>
                  <button className="link-act" onClick={() => onUnlink(note.id, p.mark_id)} title="let go of it">
                    ×
                  </button>
                </div>
              ))}
              <p className="tiny faint" style={{ margin: '2px 0 0', lineHeight: 1.5 }}>
                Undo, while it still can, brings a deleted mark back, and it is still linked.
              </p>
            </>
          )}

          <div className="thread-acts">
            {here.length > 1 && (
              <div className="seg">
                <button className="seg-btn" onClick={() => onStep(-1)} title="previous passage ({)">
                  ‹
                </button>
                <button className="seg-btn" onClick={() => onStep(1)} title="next passage (})">
                  ›
                </button>
              </div>
            )}
            {here.length + elsewhere >= 2 && (
              <button
                className="btn ghost tiny ai"
                onClick={() => onAsk(note)}
                title="hand every passage to Ask, and ask what they have in common"
              >
                in common? ✦
              </button>
            )}
            <div className="topbar-spacer" />
            <button className={`btn ghost tiny${naming ? ' on' : ''}`} onClick={() => setNaming((v) => !v)}>
              rename
            </button>
            <button className="btn ghost tiny" onClick={() => onNotebook(note)} title="open it in the Notebook">
              notebook ↗
            </button>
            <button className="btn ghost tiny danger" onClick={() => setArmed((v) => !v)}>
              delete
            </button>
          </div>

          {armed && (
            <div className="thread-manage">
              <p className="tiny" style={{ margin: 0, lineHeight: 1.55 }}>
                Delete “{note.title || 'untitled'}”? The passages and their marks stay; only this note
                and its links go, here and in the Notebook. It cannot be undone.
              </p>
              <div className="hstack">
                <button className="btn tiny danger" onClick={() => onDelete(note.id)}>
                  Delete the note
                </button>
                <button className="btn tiny" onClick={() => setArmed(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** How long the typing has to stop before it is written — the same pause a
 *  mark's note waits for. */
const SAVE_IDLE_MS = 700

/**
 * The note's name and your words about it.
 *
 * Saved as you pause and on the way out, like a mark's note: a card closes when
 * the note is put down, another is picked up or the paper is left, and none of
 * those should cost the sentence being typed.
 */
function NoteFields({
  note,
  naming,
  onNamed,
  onEdit,
  onOpenEditor,
}: {
  note: LinkedNote
  /** Whether the name's field is showing. */
  naming: boolean
  onNamed: () => void
  onEdit: (id: string, patch: Patch) => void
  onOpenEditor?: (n: LinkedNote) => void
}) {
  const [title, setTitle] = useState(note.title)
  const [body, setBody] = useState(note.body)
  /** What is in the boxes, and what has been written — held apart from state
   *  so the save on the way out reads the words, not a stale render. */
  const cur = useRef({ title: note.title, body: note.body })
  const base = useRef({ title: note.title, body: note.body })
  const timer = useRef<number | undefined>(undefined)
  const editRef = useRef(onEdit)
  editRef.current = onEdit

  const flush = useCallback(() => {
    window.clearTimeout(timer.current)
    const patch: Patch = {}
    const t = cur.current.title.trim()
    if (t !== base.current.title) patch.title = t
    if (cur.current.body !== base.current.body) patch.body = cur.current.body
    if (patch.title === undefined && patch.body === undefined) return
    base.current = { title: patch.title ?? base.current.title, body: patch.body ?? base.current.body }
    editRef.current(note.id, patch)
  }, [note.id])

  useEffect(() => () => flush(), [flush])

  // Changed somewhere else with nothing unsaved here: show theirs. Our own save
  // coming back is not a change, and re-setting the box from it would eat the
  // space you had just typed after a word.
  useEffect(() => {
    const b = base.current
    if (note.title === b.title && note.body === b.body) return
    const c = cur.current
    if (c.title.trim() !== b.title || c.body !== b.body) return
    base.current = { title: note.title, body: note.body }
    cur.current = { title: note.title, body: note.body }
    setTitle(note.title)
    setBody(note.body)
  }, [note.title, note.body])

  const [editing, setEditing] = useState(false)
  /** Editing is the full editor — Markdown tools, preview, tags, ties — when
   *  there is one to open; the box in place otherwise. */
  const open = () => {
    if (!onOpenEditor) return setEditing(true)
    flush()
    onOpenEditor({ ...note, title: cur.current.title, body: cur.current.body })
  }
  const later = () => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, SAVE_IDLE_MS)
  }

  return (
    <>
      {naming && (
        <input
          className="input link-title"
          value={title}
          placeholder="name the idea"
          autoFocus
          onChange={(e) => {
            setTitle(e.target.value)
            cur.current.title = e.target.value
            later()
          }}
          onBlur={() => {
            flush()
            onNamed()
          }}
          // Kept from the reader: ⌘Z in here is the box's own undo, not the page's.
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter' || e.key === 'Escape') {
              e.preventDefault()
              e.currentTarget.blur()
            }
          }}
        />
      )}
      {/* Read as what it is — headings, lists, formulas — and written as
          Markdown only while you are writing: a click opens the text. */}
      {!editing && body.trim() ? (
        <div className="link-body-view" role="button" tabIndex={0} title="Click to edit it in the full editor"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('a')) return
            open()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              open()
            }
          }}>
          <Markdown>{body}</Markdown>
        </div>
      ) : (
        <textarea
          className="textarea link-body"
          rows={Math.min(24, Math.max(3, body.split('\n').length + 1))}
          value={body}
          autoFocus={editing}
          placeholder="what ties these together?"
          onChange={(e) => {
            setBody(e.target.value)
            cur.current.body = e.target.value
            later()
          }}
          onBlur={() => {
            flush()
            setEditing(false)
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Escape') e.currentTarget.blur()
          }}
        />
      )}
    </>
  )
}
