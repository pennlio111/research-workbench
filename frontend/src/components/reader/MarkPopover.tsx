import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { api } from '../../api'
import ChipEditor, { type ChipEditorHandle } from '../ChipEditor'
import ConceptCites from '../ConceptCites'
import { useStore } from '../../store'
import { sendToBank } from '../studio/Materials'
import type { Annotation, FindHit, HighlightColor, MarkKind, MarkPatch, MarkTag, PatchOpts, PopFocus, Rect } from '../../types'
import { MARK_GLYPH, PENS } from './tools'

const TEXT_KINDS: MarkKind[] = ['highlight', 'underline', 'strike']

/** Clearance between the popover and the edge of the sheet, in px. */
const POP_EDGE = 8

/**
 * Where a mark's popover sits on the page.
 *
 * Below the mark, unless that would put it through the edge of the sheet. A
 * page is a painted box — `contain: paint`, which is what keeps a stack of five
 * hundred of them cheap to scroll — so a popover hanging past the edge is not
 * merely off the paper, it is *cut in half*: mark the last line of a page and
 * the colour row is all you get, with the tag you are typing sliced through the
 * middle.
 *
 * Measured, not guessed at a fraction of the page. Both terms move: the
 * popover's height depends on what is in it — a comment, a list of tag
 * suggestions that grows as you type — and the page's height depends on the
 * zoom. A rule like "flip it in the bottom third" is correct at one zoom and
 * wrong at the next. The same arithmetic does the horizontal edge, which the
 * old clamp to 58% of the page could only approximate: 58% of a page zoomed
 * small is not far enough left to fit 270px of popover.
 *
 * The observer earns its place on the second point above — the popover grows
 * *while it is open*, so the moment it stops fitting is usually a keystroke
 * after it was placed.
 */
export function MarkPopAnchor({ box, children }: { box: Rect; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [placed, setPlaced] = useState<CSSProperties | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    const page = el?.closest<HTMLElement>('.page')
    if (!el || !page) return

    const place = () => {
      const pw = page.clientWidth
      const ph = page.clientHeight
      const left = Math.max(POP_EDGE, Math.min(box.x * pw, pw - el.offsetWidth - POP_EDGE))
      const below = (1 - box.y - box.h) * ph
      const above = box.y * ph
      // Flip only when there is somewhere better to go: a popover taller than
      // the whole page is going to be clipped either way, and flipping it then
      // just moves which half you lose.
      const flip = el.offsetHeight + POP_EDGE > below && above > below
      setPlaced(flip ? { left, bottom: (1 - box.y) * ph } : { left, top: (box.y + box.h) * ph })
    }

    place()
    // Its own size for the growing content, the page's for a zoom underneath it.
    const ro = new ResizeObserver(place)
    ro.observe(el)
    ro.observe(page)
    return () => ro.disconnect()
  }, [box.x, box.y, box.h])

  return (
    <div
      ref={ref}
      className={`mark-pop-anchor${placed?.bottom !== undefined ? ' up' : ''}`}
      // Until it has been measured it goes where it always went, so the first
      // paint is never in the wrong place — the layout effect corrects it
      // before the frame is shown.
      style={placed ?? { left: `${Math.min(box.x, 0.58) * 100}%`, top: `${(box.y + box.h) * 100}%` }}
    >
      {children}
    </div>
  )
}

/** A mark's place in the linked notes: which it is in, and which it could join.
 *  Absent where there are none to offer — the compare pane's second paper. */
export interface PopLinks {
  /** The notes this mark is already in. */
  mine: { id: string; title: string; held: boolean }[]
  /** Every note it could join, best first: the one in hand, this paper's, then
   *  the ones most recently linked into anywhere. */
  offer: { id: string; title: string; n: number }[]
  /** The note in hand, which ⏎ on an empty field links to. */
  held: { id: string; title: string } | null
  /** By id when the note is known, and otherwise by name — an existing note
   *  with that name, or a new one. */
  onLink: (to: { id?: string; title: string }) => void
  onUnlink: (noteId: string) => void
  onHold: (noteId: string) => void
}

/** How long the typing has to stop before the note is written. Long enough that
 *  a sentence is one save rather than six, short enough that whatever closed the
 *  bubble unexpectedly took at most this much with it. */
const SAVE_IDLE_MS = 600

/**
 * The editor that opens on a mark.
 *
 * It exists so that tagging and annotating never costs a trip to the sidebar:
 * a mark is made, the bubble is already open on it, and the tag field already
 * has focus. Reading is the expensive part — recording what you found should
 * be three keystrokes.
 */
/** What a note of yours can do, as the AI's notes on the abstract do — for
 *  the points the AI missed. A claim or challenge joins your take. */
/** The colour a role paints its mark in — the same hue as its pill. */
const ROLE_COLOR = { claim: 'yellow', challenge: 'magenta', dig: 'cyan', example: 'green' } as const

const YOUR_ROLES = [
  { role: 'claim', glyph: '◆', word: 'Claim', hint: 'A claim the paper makes — it joins your take, to judge',
    ph: 'What does it claim? Does it hold? Type @ to link a paper or cite a concept.' },
  { role: 'challenge', glyph: '?', word: 'Critic', hint: 'A critique: a gap or weakness in the paper — it joins your take',
    ph: 'What is missing or weak — what would have to be true? Type @ to link a paper or cite a concept.' },
  { role: 'dig', glyph: '⇄', word: 'Compare', hint: 'Compare with another paper or passage',
    ph: 'Compare with what? Type @ to link the paper or passage, or cite a concept.' },
  { role: 'example', glyph: '▤', word: 'Example', hint: 'An example or a result — what the paper shows, not what it says',
    ph: 'What does this example or result show? Type @ to link a paper or cite a concept.' },
] as const

export default function MarkPopover({
  mark,
  tags,
  focus,
  onPatch,
  onDelete,
  onClose,
  onRecall,
  links,
  onTagPaper,
  paperTags,
}: {
  mark: Annotation
  tags: MarkTag[]
  /** Which field opens with the cursor in it, if any. */
  focus: PopFocus
  onPatch: (patch: MarkPatch, opts?: PatchOpts) => void
  onDelete: () => void
  onClose: () => void
  onRecall: (tag: string) => void
  links?: PopLinks
  /** Tag the paper itself with this mark's tag — offered beside each tag chip
   *  when the paper does not carry it yet. Absent in the compare pane. */
  onTagPaper?: (name: string) => void
  paperTags?: string[]
}) {
  const [draft, setDraft] = useState('')
  const [showTag, setShowTag] = useState(focus === 'tag')
  const [showLink, setShowLink] = useState(focus === 'link')
  const [note, setNote] = useState(mark.comment)
  /** One click (or ⌥1–3) says what the note does; the same again takes it off. */
  const setRole = (role: 'claim' | 'challenge' | 'dig' | 'example') =>
    // One kind per note: choosing a role puts down Concept too, and the mark
    // takes the role's own colour — the pill and the ink match, so a page
    // reads by colour: yellow claims, magenta challenges, cyan comparisons,
    // green examples, violet concepts. Taking the role off leaves the colour.
    onPatch(mark.role === role ? { role: '' }
      : { role, tags: mark.tags.filter((t) => !t.startsWith('concept:')),
          ...(mark.kind === 'bookmark' ? {} : { color: ROLE_COLOR[role] }) })
  /** Concept is a kind like the others — the name is the marked words (as
   *  ◆ concept on a selection names it), and it is a tag the concept map reads. */
  const conceptTag = mark.tags.find((t) => t.startsWith('concept:'))
  const toggleConcept = () => {
    if (conceptTag) return onPatch({ tags: mark.tags.filter((t) => t !== conceptTag) })
    const name = (mark.quote || mark.comment || '').replace(/\s+/g, ' ').replace(/[.,;:]+$/, '').trim().slice(0, 120)
    if (!name) return
    onPatch({ role: '', color: 'violet', tags: [...mark.tags.filter((t) => !t.startsWith('concept:')), `concept:${name}`] })
  }
  const tagRef = useRef<HTMLInputElement>(null)
  const linkRef = useRef<HTMLInputElement>(null)
  const noteRef = useRef<ChipEditorHandle>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  /**
   * The note being written, held where it can still be written down after the
   * bubble is gone.
   *
   * The box used to save on blur alone, and a bubble has more ways out than it
   * has blurs: Escape and ✕ close it, a click anywhere on the page closes it,
   * picking another mark hands it to that one, and none of those run a blur
   * handler on a textarea that is being removed from the page in the same tick.
   * A note typed and then dismissed was simply gone — and if an earlier blur had
   * happened to save the first clause, what came back was that clause, which
   * reads as the note being *truncated* rather than lost.
   *
   * So the text lives in a ref beside the state, and every exit writes it. The
   * patch lives here too, because the prop is rebound to the new mark the
   * instant another one is picked, and the words still in the box belong to the
   * old one.
   */
  const edit = useRef({
    id: mark.id,
    /** What is in the box. */
    text: mark.comment,
    /** What has been written to the server. */
    saved: mark.comment,
    /** What was in the box when this sitting began — the undo point. */
    base: mark.comment,
    patch: onPatch,
  })
  const timer = useRef<number | undefined>(undefined)

  /**
   * Write the note down.
   *
   * `final` marks the end of a sitting rather than a pause in one: the saves
   * along the way are quiet, and the last one carries the note as it stood
   * before any of them so the whole paragraph undoes as one action instead of
   * one clause at a time. It costs one redundant PATCH per note, which is the
   * cheapest part of this.
   */
  // ✦ tighten: the app's model rewrites the note — shown beside it, taken
  // only if you choose it.
  const [tight, setTight] = useState<{ text: string; model: string } | null>(null)
  const [tightening, setTightening] = useState(false)
  useEffect(() => setTight(null), [mark.id])
  const tighten = async () => {
    const text = edit.current.text.trim()
    if (!text || tightening) return
    setTightening(true)
    setTight(null)
    try {
      setTight(await api.tightenAnnotation(mark.id, text))
    } catch (e) {
      useStore.getState().toast(`Couldn’t rewrite it: ${e instanceof Error ? e.message : e}`, 'err')
    } finally {
      setTightening(false)
    }
  }

  const save = useCallback((final: boolean) => {
    window.clearTimeout(timer.current)
    const e = edit.current
    if (e.text === (final ? e.base : e.saved)) return
    const before = e.base
    e.saved = e.text
    if (final) e.base = e.text
    e.patch({ comment: e.text }, final ? { before: { comment: before } } : { quiet: true })
  }, [])

  const close = useCallback(() => {
    save(true)
    onClose()
  }, [onClose, save])

  const write = (v: string) => {
    setNote(v)
    edit.current.text = v
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => save(false), SAVE_IDLE_MS)
  }

  useEffect(() => {
    const e = edit.current
    if (e.id !== mark.id) {
      // The bubble is being handed to another mark without unmounting, which is
      // what happens whenever the next mark is on the same page. Write the last
      // one's note with the last one's patch before letting go of it.
      save(true)
      edit.current = { id: mark.id, text: mark.comment, saved: mark.comment, base: mark.comment, patch: onPatch }
      setNote(mark.comment)
      return
    }
    e.patch = onPatch
    // The note changed somewhere else — the marks list, an undo — and there is
    // nothing unsaved here to lose, so show theirs. With unsaved text in the box
    // it stays: nothing the reader can see gets replaced by something they did
    // not type.
    if (mark.comment !== e.saved && e.text === e.saved) {
      e.saved = mark.comment
      e.base = mark.comment
      e.text = mark.comment
      setNote(mark.comment)
    }
  }, [mark.id, mark.comment, onPatch, save])

  // The last word on it: whatever removed the bubble — Escape, the page
  // scrolling it out of existence, the reader leaving the paper — the note is
  // written on the way out.
  useEffect(() => () => save(true), [save])

  useEffect(() => {
    if (focus === 'tag') setShowTag(true)
    if (focus === 'link') setShowLink(true)
  }, [focus, mark.id])
  useEffect(() => {
    if (focus === 'tag') tagRef.current?.focus()
    else if (focus === 'note') noteRef.current?.focus()
    else if (focus === 'link') linkRef.current?.focus()
  }, [focus, mark.id])

  /** The click-away listener is attached once and reads the current close
   *  through this, rather than being torn down and rebuilt on every render. */
  const closeRef = useRef(close)
  closeRef.current = close

  // Clicking away commits whatever is half-typed rather than discarding it —
  // losing a note to a stray click is the fastest way to stop taking notes.
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) closeRef.current()
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [])

  const addTag = (raw: string) => {
    const typed = raw.trim()
    if (!typed) return
    // The library's spelling wins, so "rl" and "RL" stay one thread.
    const t = tags.find((x) => x.name.toLowerCase() === typed.toLowerCase())?.name ?? typed
    if (!mark.tags.some((x) => x.toLowerCase() === t.toLowerCase())) {
      onPatch({ tags: [...mark.tags, t] })
    }
    setDraft('')
  }

  const suggestions = tags
    .filter((t) => !mark.tags.some((x) => x.toLowerCase() === t.name.toLowerCase()))
    .slice(0, 40)
  /** The ones shown as chips under the field: your own tags (not ◆ concepts,
   *  not the AI read's), the ones already used in this paper first. */
  const offered = (() => {
    const q = draft.trim().toLowerCase()
    return suggestions
      .filter((t) => !t.name.startsWith('concept:') && !t.name.startsWith('ai:') && (!q || t.name.toLowerCase().includes(q)))
      .sort((a, b) => b.here - a.here || b.count - a.count)
      .slice(0, 6)
  })()
  const onPaper = (t: string) => (paperTags ?? []).some((x) => x.toLowerCase() === t.toLowerCase())

  /** The note in hand, when this mark is not in it yet — what ⏎ on an empty
   *  link field means, so linking the next passage costs one key. */
  const heldFree = links?.held && !links.mine.some((n) => n.id === links.held?.id) ? links.held : null
  return (
    <div
      className="mark-pop"
      ref={rootRef}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="pop-row">
        {/* Only a text mark can be restyled as another text mark. Ink, a
            region, a pin and a text box are each the one thing they are. */}
        {TEXT_KINDS.includes(mark.kind) && (
          <div className="seg">
            {TEXT_KINDS.map((k) => (
              <button
                key={k}
                className={`seg-btn${mark.kind === k ? ' on' : ''}`}
                title={k}
                onClick={() => onPatch({ kind: k })}
              >
                {MARK_GLYPH[k]}
              </button>
            ))}
          </div>
        )}

        <div className="pen-bar">
          {PENS.map((c) => (
            <button
              key={c}
              className={`pen ${c}${mark.color === c ? ' on' : ''}`}
              style={{ width: 14, height: 14 }}
              onClick={() => onPatch({ color: c as HighlightColor })}
              aria-label={c}
              title={c}
            />
          ))}
        </div>

        {/* Its number on this paper: what @#n cites. A click copies a link to it. */}
        {!!mark.seq && mark.origin !== 'ai' && (
          <button className="pop-id" title={`Your mark #${mark.seq} on this paper — type @#${mark.seq} in any note to cite it. Click to copy a link.`}
            onClick={() => {
              const label = (mark.comment || mark.quote).replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/[[\]()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
              void navigator.clipboard?.writeText(`[@#${mark.seq} ${label}](#/paper/${mark.paper_id}?mark=${mark.id})`)
              useStore.getState().toast(`Copied a link to #${mark.seq} — paste it into any note`, 'ok')
            }}>
            #{mark.seq}
          </button>
        )}
        <div className="topbar-spacer" />
        {/* It gave you an idea: keep it in the Studio's bank, with the note as
            it stands in the box right now, saved or not. */}
        {mark.refs?.some((r) => r.idea_id) ? (
          // Already an idea: go to it, rather than offer to send it again.
          <a
            className="btn ghost tiny sel-idea"
            href={(() => {
              const r = mark.refs!.find((x) => x.idea_id)!
              return `#/p/${r.project_key}/studio?idea=${r.idea_id}`
            })()}
            title={`This passage became an idea: ${mark.refs!.find((x) => x.idea_id)!.title}. Open it in the Studio.`}
          >
            💡 in Studio ↗
          </a>
        ) : (mark.quote || note.trim()) && (
          <button
            className="btn ghost tiny sel-idea"
            onClick={() => {
              save(true)
              // The server ties the passage to its new idea; the bubble and the
              // margin take that in now, so the button turns into "in Studio ↗"
              // and the pin into ✦ Idea without a reload.
              void sendToBank({ paper_id: mark.paper_id, mark_id: mark.id, quote: mark.quote, comment: edit.current.text, page: mark.page })
                .then((r) => {
                  if (!r) return
                  const ref = { title: r.idea.title, paper_id: '', idea_id: r.idea.id, project_key: r.project.key }
                  onPatch({
                    tags: [...(mark.tags ?? []).filter((t) => t !== 'idea'), 'idea'],
                    refs: [...(mark.refs ?? []).filter((x) => x.idea_id !== r.idea.id), ref],
                  })
                })
            }}
            title="send this highlight (and your note on it) to the Studio’s idea bank as an intuition"
          >
            💡 idea
          </button>
        )}
        {/* Two exits, because they are two different intentions. ✕ closes every
            other panel in the app, so letting it delete the mark here meant
            dismissing the bubble cost you the highlight. Removing the mark is
            its own button now, and it is the one that turns red. */}
        <button
          className="btn ghost tiny danger"
          onClick={() => {
            // The mark is going; the note goes with it. Forgetting it here is
            // what stops the flush on the way out from writing to a mark the
            // server has already dropped.
            window.clearTimeout(timer.current)
            edit.current.text = edit.current.saved = edit.current.base = mark.comment
            onDelete()
          }}
          title="delete mark (⌫)"
          aria-label="delete mark"
        >
          ⌫
        </button>
        <button className="btn ghost tiny" onClick={close} title="close (Esc)" aria-label="close">
          ✕
        </button>
      </div>

      {/* The note comes first: it is what a mark is for. Tags and links are
          optional, so they wait behind two small buttons and show only what
          is already attached. */}
      {mark.kind !== 'bookmark' && mark.origin !== 'ai' && (
        <div className="pop-roles" role="group" aria-label="What this note does">
          {YOUR_ROLES.map((r, i) => (
            <button key={r.role} type="button"
              className={`pop-role front-${r.role}${mark.role === r.role && !conceptTag ? ' on' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setRole(r.role)}
              title={`${r.hint} (⌥${i + 1})`}>
              <span className="front-glyph">{r.glyph}</span>{r.word}
            </button>
          ))}
          <button type="button" className={`pop-role front-concept${conceptTag ? ' on' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleConcept}
            title="A concept of yours — named by the marked words, it joins the concept map with every passage and paper on it (⌥5)">
            <span className="front-glyph">◆</span>Concept
          </button>
          {conceptTag && (
            <button type="button" className="pop-concept-name" onClick={() => onRecall(conceptTag)}
              title="See this concept everywhere it turns up">
              {conceptTag.slice(8)}
            </button>
          )}
        </div>
      )}
      <div className={`pop-note${note.trim() ? ' has' : ''}`}>
        <ChipEditor
          ref={noteRef}
          className="pop-note-input"
          placeholder={mark.kind === 'bookmark' ? 'Name this place…'
            : YOUR_ROLES.find((r) => r.role === mark.role)?.ph
              ?? 'Your note — why does this matter? What does it make you think? Type @ to link a paper or cite a concept.'}
          value={note}
          onChange={write}
          onBlur={() => save(true)}
          onKeyDown={(e) => {
            e.stopPropagation()
            const n = e.altKey && !e.metaKey && !e.ctrlKey ? ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'].indexOf(e.code) : -1
            if (n >= 0 && mark.origin !== 'ai') {
              // ⌥1 claim · ⌥2 critic · ⌥3 compare, without leaving the note.
              e.preventDefault()
              if (n === 4) toggleConcept()
              else setRole(YOUR_ROLES[n].role)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              close()
            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              close()
            }
          }}
        />
        <div className="pop-note-foot">
          <span className={`pop-saved${note.trim() && note.trim() === (mark.comment || '').trim() ? '' : ' pending'}`}>
            {note.trim() === (mark.comment || '').trim() ? (note.trim() ? '✓ saved' : 'saves as you type') : 'saving…'}
          </span>
          {note.trim() && mark.kind !== 'bookmark' && (
            <button className="pop-tighten" onMouseDown={(e) => e.preventDefault()} onClick={() => void tighten()} disabled={tightening}
              title="Rewrite this note with the app's model: concise, to the point, about the passage it is on. You choose whether to use it.">
              {tightening ? 'rewriting…' : '✦ tighten'}
            </button>
          )}
          <span className="faint">⌘⏎ done · Esc close</span>
        </div>
        {tight && (
          <div className="pop-tight">
            <div className="pop-tight-text">{tight.text.replace(/\[(@?[^\]]+)\]\([^)\s]+\)/g, '$1')}</div>
            <div className="pop-tight-acts">
              <button className="btn tiny" onMouseDown={(e) => e.preventDefault()} onClick={() => {
                write(tight.text)
                save(true)
                setTight(null)
              }}>use it</button>
              <button className="btn ghost tiny" onMouseDown={(e) => e.preventDefault()} onClick={() => setTight(null)}>keep mine</button>
              <span className="faint tiny">{tight.model}</span>
            </div>
          </div>
        )}
        <ConceptCites text={note} markId={mark.id} onGo={close} />
      </div>

      {(mark.tags.some((t) => !t.startsWith('ai:') && !t.startsWith('concept:')) || mark.origin === 'ai' || (links?.mine.length ?? 0) > 0 || (mark.refs?.length ?? 0) > 0) && (
        <div className="chip-row pop-attached">
          {/* What the AI read wrote, said once — not as the tags it is
              filed under (ai:guide, ai:front, ai:claim). */}
          {(mark.origin === 'ai' || mark.tags.some((t) => t.startsWith('ai:'))) && (
            <span className="chip ai-badge" title="Written by the AI read of this paper — edit it freely; it is yours once you do">✦ AI note</span>
          )}
          {mark.tags.filter((t) => !t.startsWith('ai:') && !t.startsWith('concept:')).map((t) => (
            <span key={`t-${t}`} className={`chip tag-chip${t.startsWith('concept:') ? ' concept-chip' : ''}`}>
              <button className="tag-jump" onClick={() => onRecall(t)}
                title={t.startsWith('concept:') ? 'A concept of yours — it is on the concept map, with every passage and paper linked to it' : `recall everything tagged “${t}”`}>
                {t.startsWith('concept:') ? `◆ ${t.slice(8)}` : `# ${t}`}
              </button>
              {onTagPaper && !onPaper(t) && (
                <button className="tag-up" onClick={() => onTagPaper(t)} title={`also tag the paper “${t}”`}>↑ paper</button>
              )}
              <button onClick={() => onPatch({ tags: mark.tags.filter((x) => x !== t) })} title="remove tag">×</button>
            </span>
          ))}
          {links?.mine.map((n) => (
            <span key={`n-${n.id}`} className={`chip tag-chip link-chip${n.held ? ' on' : ''}`}>
              <button className="tag-jump" onClick={() => links.onHold(n.id)}
                title="hold this note: its passages light up, and K links more to it">
                ⛓ {n.title || 'untitled'}
              </button>
              <button onClick={() => links.onUnlink(n.id)} title="unlink: the mark stays">×</button>
            </span>
          ))}
          {(mark.refs ?? []).filter((r) => !r.idea_id || r.url || r.paper_id || r.mark_id).map((r, i) => (
            <span key={`r-${i}`} className="chip tag-chip ref-chip">
              <a className="tag-jump" href={refHref(r)} target={r.url ? '_blank' : undefined} rel="noreferrer"
                title={r.url ? r.url : r.mark_id ? `Go to this passage: ${r.title}` : r.paper_id ? `Open ${r.title}` : r.title}>
                {r.url ? '🔗' : r.mark_id ? '◆' : '📄'} {r.title.length > 40 ? `${r.title.slice(0, 38)}…` : r.title}
              </a>
              <button onClick={() => onPatch({ refs: (mark.refs ?? []).filter((x) => x !== r) })} title="remove link">×</button>
            </span>
          ))}
        </div>
      )}

      <div className="pop-actions">
        <button className={`btn ghost tiny${showTag ? ' on' : ''}`} onClick={() => { setShowTag(!showTag); setShowLink(false) }}
          title="Tag it (T) — a tag gathers every passage that carries it, across papers">
          # tag
        </button>
        <button className={`btn ghost tiny${showLink ? ' on' : ''}`} onClick={() => { setShowLink(!showLink); setShowTag(false) }}
          title="Link it to a note, a paper, an idea or a web page">
          ⛓ link
        </button>
      </div>

      {showTag && (
        <>
          <input
            ref={tagRef}
            className="input tiny-input"
            list={`tags-${mark.id}`}
            placeholder="tag name  ⏎"
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                addTag(draft)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setShowTag(false)
              }
            }}
          />
          <datalist id={`tags-${mark.id}`}>
            {suggestions.map((t) => (
              <option key={t.name} value={t.name}>
                {t.count} mark{t.count === 1 ? '' : 's'}
              </option>
            ))}
          </datalist>
          {offered.length > 0 && (
            <div className="chip-row" style={{ marginTop: 6 }}>
              {offered.map((t) => (
                <button key={t.name} className="chip suggest" title={t.name} onClick={() => addTag(t.name)}>
                  <span className="chip-name">{t.name}</span>
                  <span className="hint">{t.here > 0 ? 'here' : t.count}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {showLink && (
        <LinkPicker
          inputRef={linkRef}
          paperId={mark.paper_id}
          markId={mark.id}
          links={links}
          heldFree={heldFree}
          taken={mark.refs ?? []}
          onNote={(to) => {
            links?.onLink(to)
            setShowLink(false)
          }}
          onRef={(r) => {
            onPatch({ refs: [...(mark.refs ?? []), r] })
            setShowLink(false)
          }}
          onCancel={() => setShowLink(false)}
        />
      )}

      {mark.quote && <div className="pop-quote">{mark.quote.slice(0, 240)}</div>}
    </div>
  )
}


type Ref = NonNullable<Annotation['refs']>[number]

/** Where a link on a mark goes. */
function refHref(r: Ref): string {
  if (r.url) return r.url
  if (r.mark_id) return `#/paper/${r.paper_id}?mark=${r.mark_id}`
  if (r.idea_id) return `#/p/${r.project_key ?? ''}/studio?idea=${r.idea_id}`
  return `#/paper/${r.paper_id}`
}

type Pick =
  | { kind: 'note'; id?: string; title: string; sub: string }
  | { kind: 'paper'; id: string; title: string; sub: string }
  | { kind: 'idea'; id: string; title: string; sub: string; project_key: string }
  | { kind: 'url'; title: string; url: string; sub: string }
  | { kind: 'mark'; id: string; paperId: string; title: string; sub: string }

/**
 * One box for everything a passage can point at.
 *
 * A linked note (the notebook's — its passages light up together), a paper in
 * the library, an idea in the Studio, or a web page. Type to search all of
 * them at once; ⏎ takes the first, ↑↓ pick another. An empty box with a note
 * in hand links to that note, as it always has.
 */
function LinkPicker({ inputRef, paperId, markId, links, heldFree, taken, onNote, onRef, onCancel }: {
  inputRef: RefObject<HTMLInputElement>
  paperId: string
  /** The mark being linked — never offered as its own link. */
  markId: string
  links?: PopLinks
  heldFree: { id: string; title: string } | null
  taken: Ref[]
  onNote: (to: { id?: string; title: string }) => void
  onRef: (r: Ref) => void
  onCancel: () => void
}) {
  const projectId = useStore((st) => st.projectId)
  const projects = useStore((st) => st.projects)
  const [q, setQ] = useState('')
  const [found, setFound] = useState<FindHit[]>([])
  const [at, setAt] = useState(0)

  // One ranked search over your marks, notes, papers and ideas — as typed,
  // type-ahead, pinyin or fuzzy (backend/services/findany.py).
  useEffect(() => {
    // The same scopes as @: /p papers, /n notes, /c comments, /i ideas.
    const sc = /^\/([pnci])\s*(.*)$/.exec(q.trim())
    const t = sc ? sc[2] : q.trim()
    if ((!t && !sc) || /^https?:\/\//i.test(t)) {
      setFound([])
      return
    }
    const kinds = sc ? ({ p: 'paper', n: 'note', c: 'mark', i: 'idea' } as Record<string, string>)[sc[1]] : 'mark,note,paper,idea'
    let live = true
    const h = window.setTimeout(() => {
      // Ranked nearest this paper and newest first.
      void api.find(t, { kinds, project: projectId, exclude: markId, limit: 10, near: paperId })
        .then((r) => live && setFound(r.results)).catch(() => {})
    }, 140)
    return () => {
      live = false
      window.clearTimeout(h)
    }
  }, [q, projectId, markId])

  const t = q.trim().replace(/^\/[pnci]\s*/, '').toLowerCase()
  const has = (r: Partial<Ref>) => taken.some((x) => (r.paper_id && x.paper_id === r.paper_id) || (r.idea_id && x.idea_id === r.idea_id)
    || (r.url && x.url === r.url) || (r.mark_id && x.mark_id === r.mark_id))
  const key = projects.find((p) => p.id === projectId)?.key ?? ''
  const picks: Pick[] = []
  if (/^https?:\/\/\S+$/i.test(q.trim())) {
    picks.push({ kind: 'url', title: q.trim().replace(/^https?:\/\//, '').slice(0, 60), url: q.trim(), sub: 'web link' })
  } else if (!t) {
    // Nothing typed: the notes this mark could most likely join.
    ;(links?.offer ?? []).filter((o) => !links?.mine.some((n) => n.id === o.id)).slice(0, 3)
      .forEach((o) => picks.push({ kind: 'note', id: o.id, title: o.title, sub: `note · ${o.n} passage${o.n === 1 ? '' : 's'}` }))
  } else {
    for (const h of found) {
      if (h.kind === 'mark' && !has({ mark_id: h.id })) picks.push({ kind: 'mark', id: h.id, paperId: h.paper_id ?? '', title: h.title, sub: h.sub })
      else if (h.kind === 'paper' && h.id !== paperId && !has({ paper_id: h.id })) picks.push({ kind: 'paper', id: h.id, title: h.title, sub: `paper · ${h.sub}` })
      else if (h.kind === 'idea' && !has({ idea_id: h.id })) picks.push({ kind: 'idea', id: h.id, title: h.title, sub: 'idea in the Studio', project_key: key })
      else if (h.kind === 'note' && links && !links.mine.some((n) => n.id === h.id)) picks.push({ kind: 'note', id: h.id, title: h.title, sub: 'note' })
    }
    if (links && !picks.some((p) => p.kind === 'note' && p.title.toLowerCase() === t)) {
      picks.push({ kind: 'note', title: q.trim().replace(/^\/[pnci]\s*/, ''), sub: 'new linked note' })
    }
  }
  const take = (p?: Pick) => {
    if (!p) {
      if (!q.trim() && heldFree) onNote(heldFree)
      return
    }
    if (p.kind === 'note') onNote(p.id ? { id: p.id, title: p.title } : { title: p.title })
    else if (p.kind === 'paper') onRef({ title: p.title, paper_id: p.id })
    else if (p.kind === 'idea') onRef({ title: p.title, paper_id: '', idea_id: p.id, project_key: p.project_key })
    else if (p.kind === 'mark') onRef({ title: p.title.slice(0, 120), paper_id: p.paperId, mark_id: p.id })
    else onRef({ title: p.title, paper_id: '', url: p.url })
  }
  const glyph = { note: '⛓', paper: '📄', idea: '💡', url: '🔗', mark: '◆' } as const
  return (
    <div className="link-picker">
      <input
        ref={inputRef}
        className="input tiny-input"
        autoFocus
        placeholder={heldFree ? `⏎ links to “${heldFree.title}” — or search (/p papers, /n notes, /c comments, /i ideas), paste a URL` : 'Search — /p papers, /n notes, /c comments, /i ideas — or paste a URL'}
        value={q}
        onChange={(e) => {
          setQ(e.target.value)
          setAt(0)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') {
            e.preventDefault()
            take(q.trim() ? picks[at] : undefined)
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            setAt((i) => Math.min(picks.length - 1, i + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setAt((i) => Math.max(0, i - 1))
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
      />
      {picks.length > 0 && (
        <div className="link-picks" role="listbox">
          {picks.map((p, i) => (
            <button key={`${p.kind}-${'id' in p ? p.id : ''}-${p.title}`} role="option" aria-selected={i === at}
              className={`link-pick${i === at ? ' on' : ''}`} onMouseEnter={() => setAt(i)} onClick={() => take(p)}>
              <span className="link-pick-glyph">{glyph[p.kind]}</span>
              <span className="link-pick-text">
                <span className="link-pick-title">{p.title}</span>
                <span className="link-pick-sub">{p.sub}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
