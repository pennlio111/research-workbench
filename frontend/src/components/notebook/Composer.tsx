/**
 * Writing one down.
 *
 * The order of the fields is the argument of the whole feature, so it is worth
 * saying why it is this order and not the obvious one.
 *
 * A note-taking form usually opens with a title. This one opens with the
 * *move* — insight, question, metaphor, synthesis, objection — because naming
 * what you are doing before you do it is most of the difference between "some
 * thoughts about MCTS" and a thing you can find and use later. It is also the
 * cheapest metadata there is: you already know which one you are making.
 *
 * Then the words, then what it is tied to, and only then how well you have it.
 * Confidence goes last on purpose — asked first it is a guess, asked after you
 * have tried to write the thing down it is an observation, and often a
 * humbling one. It is also the field that decides when this comes back.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { AnchorRelation, Sketch, TargetKind, ThoughtKind } from '../../types'
import { type Picked } from './AnchorPicker'
import { DrawingEditor, DrawingView, hasDrawing as hasSketch, withOutline, withoutOutline } from './Drawing'
import { NoteTools, noteKey } from '../NotePad'
import { imagesIn, putImages } from '../noteEditing'
import { DRAWING_MARK, Markdown, hasDrawingMark, useEscape } from '../ui'
import ConceptCites from '../ConceptCites'


// Not 'idea': an idea is something in the Studio's bank (💡), never a tag.
const QUICK_TAGS = ['insight', 'limitation', 'critique', 'open question']

export default function Composer({
  onClose,
  onSaved,
  seed,
  fileUnder,
}: {
  onClose: () => void
  onSaved: (id: string) => void
  /** The project a new note is filed under; "" for none. Left out, it is the
   *  project you are in — shown in the footer either way, so you can change it. */
  fileUnder?: string
  /** A thought started from somewhere else — the reader, usually — arrives
   *  with its first anchor already made and often with the quote in the body. */
  seed?: {
    body?: string
    anchor?: Picked
    kind?: ThoughtKind
    /** More ties made in the same breath — a note about two things arrives
     *  with both ends, and asking for the second separately is asking twice. */
    extraAnchors?: Picked[]
    /** Tags it starts with — a verdict arrives tagged `verdict`. */
    tags?: string[]
    /** An existing note to edit, by id: saved over it, not as a new one. */
    edit?: string
    /** Open with the drawing out. */
    draw?: boolean
    /** Where in the text to put the cursor — where the note was double-clicked. */
    at?: number
  }
}) {
  useEscape(onClose)
  const here = useStore((s) => s.projectId)
  const projects = useStore((s) => s.projects)
  const [projectId, setProjectId] = useState(fileUnder ?? here)
  // No kinds or recall to choose: a note is a note (the seed may still say what it is).
  const kind: ThoughtKind = seed?.kind ?? 'insight'
  const title = ''  // the first line is the title
  const [body, setBody] = useState(withoutOutline(seed?.body ?? ''))
  const [tags, setTags] = useState((seed?.tags ?? []).join(', '))
  const confidence = 0
  const [anchors, setAnchors] = useState<Picked[]>(
    [...(seed?.anchor ? [seed.anchor] : []), ...(seed?.extraAnchors ?? [])],
  )
  /** Started on a paper (the reader: a passage, a kept answer): a ▤ paper
   *  note on it by default, even when it goes on to cite other papers —
   *  which alone would make it a project note. One switch makes it a ◎
   *  project note instead. */
  const seedPaper = useMemo(() => {
    if (seed?.edit) return null
    const on = [...(seed?.anchor ? [seed.anchor] : []), ...(seed?.extraAnchors ?? [])]
      .find((a) => a.target_kind === 'paper' || a.target_kind === 'mark')
    return on ? { id: on.target_kind === 'paper' ? on.target_id : '' } : null
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps
  const [paperNote, setPaperNote] = useState(true)
  /** Which box on the canvas is being tied, if the picker was opened from it. */
  const [drawing, setDrawing] = useState(!!seed?.draw)
  const [sketch, setSketch] = useState<Sketch>({})
  /** Bumped when a saved drawing arrives, so the editor opens on it. */
  const [drawn, setDrawn] = useState(0)
  /** Put the drawing's place-mark (`![drawing](#drawing)`) at the cursor —
   *  or move it there, if the note already has one. */
  const placeDrawing = () => {
    const el = first.current
    const at0 = el ? el.selectionStart ?? body.length : body.length
    const had = body.indexOf(DRAWING_MARK)
    let text = body
    let at = at0
    if (had >= 0) {
      text = body.slice(0, had) + body.slice(had + DRAWING_MARK.length)
      if (at0 > had) at = Math.max(had, at0 - DRAWING_MARK.length)
    }
    // At the start of the cursor's line, so a line (an indented list item) is
    // never split down the middle.
    at = text.lastIndexOf('\n', at - 1) + 1
    const before = text.slice(0, at)
    const after = text.slice(at)
    const pre = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const post = !after || after.startsWith('\n') ? '' : '\n\n'
    setBody(`${before}${pre}${DRAWING_MARK}${post}${after}`.replace(/\n{3,}/g, '\n\n'))
  }
  /** Whether the drawing was loaded or touched here — only then is it saved
   *  back, so an edit made before a slow load cannot wipe it. */
  const sketchMine = useRef(!seed?.edit)
  const [busy, setBusy] = useState(false)
  // Markdown beside its rendering, live as you type — the default; or the
  // Markdown alone, for a narrow window or a long draft.
  const [previewing, setPreviewing] = useState(() => localStorage.getItem('workbench.compose.split') !== '0')
  const first = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    const el = first.current
    if (!el) return
    const at = seed?.at
    if (at === undefined || at < 0 || at > el.value.length) {
      if (window.matchMedia?.('(hover: hover)').matches) el.focus()
      return
    }
    // The cursor where you double-clicked, and that line in view — measured
    // by the height the text above it takes up, a third of the way down.
    el.focus({ preventScroll: true })
    el.setSelectionRange(at, at)
    const full = el.value
    el.value = full.slice(0, at)
    const above = el.scrollHeight
    el.value = full
    el.setSelectionRange(at, at)
    el.scrollTop = Math.max(0, above - el.clientHeight / 3)
  }, [])  // eslint-disable-line react-hooks/exhaustive-deps


  /** Editing: what the note is tied to already, so only new ties are added. */
  const had = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!seed?.edit) return
    void api.thought(seed.edit).then((t) => {
      had.current = new Set((t.anchors ?? []).map((a) => a.target_id))
      sketchMine.current = true
      if (t.sketch && hasSketch(t.sketch as Sketch)) {
        setSketch(t.sketch as Sketch)
        // Kept, and shown in the preview where it is placed; the editor
        // opens only when asked for (✎ draw).
        setDrawn((n) => n + 1)
      }
    }).catch(() => {})
  }, [seed?.edit])

  const saveEdit = async (id: string) => {
    const ties = [...anchors, ...inlineTies(body).filter((t) => !anchors.some((a) => a.target_id === t.target_id))]
      .filter((a) => !had.current.has(a.target_id))
    const done = await withToast(api.editThought(id, {
      title: body.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 90),
      body: withOutline(body, sketchMine.current ? sketch : undefined),
      tags: tags.split(',').map((s) => s.trim()).filter(Boolean),
      ...(sketchMine.current ? { sketch: hasSketch(sketch) ? sketch : {} } : {}),
    }), 'Saved')
    if (!done) return
    for (const a of ties) {
      await api.anchor(id, {
        from_kind: a.from_kind ?? '', from_id: a.from_id ?? '', from_label: a.from_label ?? '',
        target_kind: a.target_kind as TargetKind, target_id: a.target_id, label: a.label,
        relation: a.relation as AnchorRelation, why: a.why,
      }).catch(() => {})
    }
    onSaved(id)
  }

  const save = async () => {
    if (busy) return
    if (!title.trim() && !body.trim() && !hasSketch(sketch)) return
    setBusy(true)
    if (seed?.edit) {
      try {
        await saveEdit(seed.edit)
      } finally {
        setBusy(false)
      }
      return
    }
    try {
      const made = await withToast(
        api.writeThought({
          title: title.trim() || body.trim().split('\n')[0].slice(0, 90),
          body: withOutline(body, sketch),
          kind,
          project_id: projectId,
          ...(seedPaper ? { scope: paperNote ? 'paper' as const : 'global' as const, home_paper: seedPaper.id } : {}),
          confidence,
          tags: tags.split(',').map((s) => s.trim()).filter(Boolean),
          sketch: hasSketch(sketch) ? sketch : {},
          // Copied whole rather than field by field: the subject travels on
          // the same object, and rebuilding it by hand is how it got dropped.
          anchors: [...anchors, ...inlineTies(body).filter((t) => !anchors.some((a) => a.target_id === t.target_id))].map((a) => ({
            from_kind: a.from_kind ?? '',
            from_id: a.from_id ?? '',
            from_label: a.from_label ?? '',
            target_kind: a.target_kind as TargetKind,
            target_id: a.target_id,
            label: a.label,
            relation: a.relation as AnchorRelation,
            why: a.why,
          })),
        }),
        'Written down',
      )
      if (made) onSaved(made.id)
    } finally {
      setBusy(false)
    }
  }

  /** The ties a body's own @-links make: every [@name](#/…) written into the
   *  note is a tie too, so linking inline and tying are one act, not two. */
  const inlineTies = (text: string): Picked[] => {
    const out: Picked[] = []
    for (const m of text.matchAll(/\[@([^\]]+)\]\(#\/([^)\s]+)\)/g)) {
      const [label, href] = [m[1], m[2]]
      const mark = /^paper\/[^?]+\?(?:.*&)?mark=([^&]+)/.exec(href)
      const paper = /^paper\/([^?/]+)/.exec(href)
      const idea = /[?&]idea=([^&]+)/.exec(href)
      const note = /[?&]t=([^&]+)/.exec(href)
      const t = mark ? { target_kind: 'mark', target_id: mark[1] }
        : idea ? { target_kind: 'idea', target_id: idea[1] }
        : note ? { target_kind: 'thought', target_id: note[1] }
        : paper ? { target_kind: 'paper', target_id: paper[1] } : null
      if (t && !out.some((x) => x.target_id === t.target_id)) {
        out.push({ ...t, label, relation: 'about', why: '' } as Picked)
      }
    }
    return out
  }


  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal compose${previewing ? ' compose-wide' : ''}${drawing ? ' compose-drawing' : ''}`} role="dialog" aria-label="Write a note">
        <div className="modal-head">
          <span className="card-title">{seed?.edit ? 'Edit note' : 'New note'}</span>
          <div className="topbar-spacer" />
          <button className="btn ghost tiny" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="modal-body compose-body">
          {/* Write freely, in Markdown. The first line is the title; @ links
              anything in the workbench, and every link is also a tie. */}
          <div className="compose-tools">
            <NoteTools sheet={first} here={0} />
            <button className={`btn ghost tiny compose-preview-btn${previewing ? ' on' : ''}`}
              onMouseDown={(e) => e.preventDefault()} onClick={() => setPreviewing((v) => {
                localStorage.setItem('workbench.compose.split', v ? '0' : '1')
                return !v
              })}
              title="Show it rendered beside the Markdown, live as you type — formulas, lists, highlights">
              {previewing ? '◧ hide preview' : '◧ live preview'}
            </button>
          </div>
          <div className={`compose-panes${previewing ? ' two' : ''}`}>
          <textarea
            ref={first}
            className="textarea compose-main"
            rows={drawing ? 6 : 16}
            placeholder={'Write freely — Markdown works: # heading, **bold**, ==marked==, - lists, $formulas$.\n\nThe first line is the title. Type @ to link a paper or a note, or to cite a concept (@/k for concepts; a new name makes a new one).'}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onPaste={(e) => {
              const pics = imagesIn(e.clipboardData?.files)
              if (!pics.length) return
              e.preventDefault()
              void putImages(e.currentTarget, pics, (m) => useStore.getState().toast(m, 'err'))
            }}
            onDragOver={(e) => { if ([...e.dataTransfer.items].some((i) => i.type.startsWith('image/'))) e.preventDefault() }}
            onDrop={(e) => {
              const pics = imagesIn(e.dataTransfer?.files)
              if (!pics.length) return
              e.preventDefault()
              void putImages(e.currentTarget, pics, (m) => useStore.getState().toast(m, 'err'))
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              noteKey(e, () => void save())
            }}
          />
          {previewing && (
            <div className="compose-preview" onClick={() => first.current?.focus()} title="Rendered as you type">
              {body.trim() ? <Markdown drawing={hasSketch(sketch) ? <DrawingView value={sketch} /> : undefined}>{body}</Markdown> : <span className="faint">It renders here as you write.</span>}
            </div>
          )}
          </div>

          {drawing && (
            <div className="compose-sketch" data-keeps-keys>
              <div className="compose-sketch-head">
                <span className="compose-sketch-title">Drawing</span>
                <button type="button" className="nt-btn" onClick={placeDrawing} onMouseDown={(e) => e.preventDefault()}
                  title="Put the drawing at the cursor in your note (it shows there when the note is read)">⤓ place at cursor</button>
                <span className="compose-sketch-hint">shapes, lines, arrows, fill and colour are in its bar · scroll or pinch to move and zoom · saved with a description in words, so the AI can read it</span>
                <button type="button" className="nt-btn" onClick={() => setDrawing(false)} title="Put the drawing away (it is kept)">✕</button>
              </div>
              <DrawingEditor key={drawn} value={sketch} onChange={(s) => { sketchMine.current = true; setSketch(s) }} />
            </div>
          )}

          <ConceptCites text={body} thoughtId={seed?.edit ?? ''} onGo={onClose} />
          {/* What the note links to: its @-links, and any link it arrived
              with (a passage, a paper it was written from). */}
          {(anchors.length > 0 || inlineTies(body).length > 0) && (
            <div className="compose-ties">
              {[...anchors, ...inlineTies(body).filter((t) => !anchors.some((a) => a.target_id === t.target_id))].map((a, i) => (
                <span className="tie-chip" key={`${a.target_id}-${i}`}>
                  <b>@{a.label}</b>
                  {i < anchors.length && (
                    <button className="anchor-x" onClick={() => setAnchors(anchors.filter((_, j) => j !== i))} aria-label="remove link">✕</button>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Organising, kept quiet: what kind of note, tags, how well you have
            it (it sets when the note comes back to you), a drawing. */}
        <div className="modal-foot compose-foot">
          <input className="input compose-small compose-tags" placeholder="# tags" value={tags} onChange={(e) => setTags(e.target.value)} />
          {/* What it is, in one click: the tags a note is found by later. */}
          {QUICK_TAGS.map((t) => {
            const list = tags.split(',').map((x) => x.trim()).filter(Boolean)
            const on = list.includes(t)
            return (
              <button key={t} type="button" className={`fchip compose-qtag${on ? ' on' : ''}`}
                onClick={() => setTags((on ? list.filter((x) => x !== t) : [...list, t]).join(', '))}>
                {t}
              </button>
            )
          })}
          <button className={`btn ghost tiny${drawing ? ' on' : ''}`} onClick={() => {
            // Opening the drawing marks its place in the note at the cursor —
            // a line `![drawing](#drawing)` you can move like any other.
            if (!drawing && !hasDrawingMark(body)) placeDrawing()
            setDrawing((d) => !d)
          }}
            title="Some things are three circles and two arrows, not a sentence">✎ draw</button>
          <div className="topbar-spacer" />
          {seedPaper && (
            <select className="input tiny compose-kind" value={paperNote ? 'paper' : 'project'}
              onChange={(e) => setPaperNote(e.target.value === 'paper')}
              title="A paper note is listed under the paper it was written on, even if it cites others; a project note sits at the level of the work">
              <option value="paper">▤ a paper note</option>
              <option value="project">◎ a project note</option>
            </select>
          )}
          {!seed?.edit && (
            <select className="input tiny compose-under" value={projectId} onChange={(e) => setProjectId(e.target.value)}
              title="The project this note is filed under">
              <option value="">filed under no project</option>
              {projects.filter((p) => p.key !== 'tutorial' || p.id === projectId).map((p) => (
                <option key={p.id} value={p.id}>filed under {p.name}</option>
              ))}
            </select>
          )}
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy || (!title.trim() && !body.trim() && !hasSketch(sketch))} onClick={save}
            title="⌘⏎">
            {busy ? <span className="spin" /> : 'Save note'}
          </button>
        </div>
      </div>

    </div>
  )
}


