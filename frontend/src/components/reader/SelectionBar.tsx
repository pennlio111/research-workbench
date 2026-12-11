import { useLayoutEffect, useRef, useState } from 'react'
import ToolIcon from './ToolIcon'
import type { PageSelection, ReadSelection } from './selection'
import type { HighlightColor, MarkKind, PopFocus } from '../../types'

/**
 * What a selection can become.
 *
 * Nothing is written until one of these is pressed — selecting text is just
 * selecting text, and the bar is the moment the reader decides otherwise.
 *
 * It hangs off the selection in viewport coordinates and knows nothing about
 * which stack the text was dragged in, which is why the compare pane can raise
 * the same bar over its own pages: the only thing that differs between the two
 * windows is the pen in `color` and the paper the marks land in, and both of
 * those are the caller's business.
 */
const ROLES = [
  { role: 'claim', glyph: '◆', word: 'Claim', key: '1', hint: 'A claim the paper makes — it joins your take, to judge' },
  { role: 'challenge', glyph: '?', word: 'Critic', key: '2', hint: 'A critique: a gap or weakness in the paper — it joins your take' },
  { role: 'dig', glyph: '⇄', word: 'Compare', key: '3', hint: 'Compare with another paper or passage' },
  { role: 'example', glyph: '▤', word: 'Example', key: '4', hint: 'An example or a result — what the paper shows' },
] as const

export default function SelectionBar({
  sel,
  color,
  onMark,
  onDismiss,
  onAsk,
  onThink,
  onLink,
  linkTo,
  onIdea,
  onAddPaper,
  onConcept,
  onRole,
}: {
  sel: ReadSelection
  color: HighlightColor
  onMark: (pages: PageSelection[], kind: MarkKind, focus?: PopFocus) => void
  onDismiss: () => void
  /** Absent when there is nothing to ask — the assistant is pointed at the
   *  paper being *read*, and a passage from the pane's second paper is not it. */
  onAsk?: () => void
  /** Write something of your own about this passage. Sits beside `onAsk` on
   *  purpose: the two are the fork this whole app turns on — have it explained
   *  to you, or work it out and say so. */
  onThink?: () => void
  /** Tie the passage to a linked note: the one in hand, or whichever the new
   *  mark's bubble is then asked for. */
  onLink?: () => void
  /** The note in hand, named on the button so pressing it is never a guess. */
  linkTo?: string
  /** It gave you an idea: send the passage to the Studio's idea bank. */
  onIdea?: () => void
  /** The selection reads like a reference: add the paper it names to the library. */
  onAddPaper?: () => void
  /** Make the selected words a concept of your own, for the concept map. */
  onConcept?: () => void
  /** Label the passage: claim, challenge, compare or example. */
  onRole?: (role: 'claim' | 'challenge' | 'dig' | 'example') => void
}) {
  void onThink // a note of your own is + note, linked with @ inside it; ⇧T still does it
  void onLink
  void linkTo
  // Sized by its buttons, not by a guess at them (a guess is what cropped
  // "copy"); centred on the selection from its measured width, kept on screen.
  const bar = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const got = bar.current?.offsetWidth ?? 0
    if (got && got !== w) setW(got)
  })
  const est = w || 360
  const left = Math.max(10, Math.min(window.innerWidth - est - 10, sel.anchor.x - est / 2))
  const flip = sel.anchor.y > window.innerHeight - 90
  const top = flip ? sel.anchor.y - 78 : sel.anchor.y + 10

  return (
    <div ref={bar} className="sel-bar" style={{ left, top, visibility: w ? undefined : 'hidden' }} onMouseDown={(e) => e.preventDefault()}>
      {/* What you most often say about a passage comes first: its label,
          one click — the mark is made in the label's colour, underlined, with
          its note open. Then the plain pens; a bare note is the rare case. */}
      {onRole && ROLES.map((r) => (
        <button key={r.role} className={`sel-role ${r.role}`} onClick={() => onRole(r.role)} title={`${r.hint} (${r.key})`}>
          <span className="sel-role-dot" aria-hidden>{r.glyph}</span>{r.word}
        </button>
      ))}
      {onConcept && (
        <button className="sel-role concept" onClick={onConcept}
          title="Make these words a concept of your own: it joins the concept map, with this passage and the papers you link it to">
          <span className="sel-role-dot" aria-hidden>◆</span>Concept
        </button>
      )}
      <span className="tool-sep" />
      <button className={`sel-act ${color}`} onClick={() => onMark(sel.pages, 'highlight')} title="highlight (H)">
        <ToolIcon tool="highlight" />
      </button>
      <button className="sel-act" onClick={() => onMark(sel.pages, 'underline')} title="underline (U)">
        <ToolIcon tool="underline" />
      </button>
      <button className="sel-act" onClick={() => onMark(sel.pages, 'strike')} title="strike (S)">
        <ToolIcon tool="strike" />
      </button>
      <button className="sel-act sel-note" onClick={() => onMark(sel.pages, 'highlight', 'note')}
        title="highlight and write a note on it, with no label (W)" aria-label="note">
        ✎
      </button>
      <button className="sel-act" onClick={() => onMark(sel.pages, 'highlight', 'tag')}
        title="highlight and tag it (T)" aria-label="tag">
        #
      </button>
      <span className="tool-sep" />
      {onAddPaper && (
        <button className="btn ghost tiny sel-add" onClick={onAddPaper}
          title="Add the paper this reference names to the library — straight away when it carries an arXiv id or DOI, otherwise by looking it up">
          + paper
        </button>
      )}
      {onIdea && (
        <button className="btn ghost tiny sel-idea" onClick={onIdea}
          title="it gave you an idea: send the passage to the Studio’s idea bank as an intuition (I)">
          💡 idea
        </button>
      )}
      {onAsk && (
        <button className="btn ghost tiny ai" onClick={onAsk} title="ask about this passage (⌘J)">
          ask ✦
        </button>
      )}
      <button
        className="btn ghost tiny"
        onClick={() => {
          navigator.clipboard?.writeText(sel.text)
          onDismiss()
        }}
        title="copy the quote"
      >
        copy
      </button>
    </div>
  )
}
