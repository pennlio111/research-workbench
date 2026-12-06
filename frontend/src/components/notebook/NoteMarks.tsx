import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { Thought } from '../../types'
import ChipEditor, { type ChipEditorHandle } from '../ChipEditor'
import { useEscape } from '../ui'
import {
  MARKERS, commentText, markAt, markEdit, oneLine, sourceRange, unmarkEdit, withComment,
  type Chosen, type Marker,
} from '../noteEditing'

/**
 * Marking a note while reading it, as on a paper.
 *
 * Choose words on the sheet and the pens come up over them: a colour, ◆ for a
 * concept, ⌫ to take a mark off, 💬 to say something about them. Click a mark
 * and its comment box opens under it — the same box a paper's mark has: your
 * words, @ to link a paper, a note or a concept, saved as you type.
 *
 * Everything is written into the note's own Markdown. A comment is a footnote
 * on its mark (`=={pink}words==[^c1]`, then `[^c1]: …` after the note's
 * words), so the note stays a plain document anywhere else it is read.
 */
type Pens = { x: number; y: number; chosen: Chosen[]; from: number }
type Bubble = { x: number; y: number; start: number }

export default function NoteMarks({ note, sheet, onSaved }: {
  note: Thought
  sheet: RefObject<HTMLElement | null>
  onSaved: (t: Thought) => void
}) {
  const [pens, setPens] = useState<Pens | null>(null)
  const [bubble, setBubble] = useState<Bubble | null>(null)
  const [draft, setDraft] = useState('')
  const [saved, setSaved] = useState('')
  const body = useRef(note.body)
  body.current = note.body
  const toast = (m: string) => useStore.getState().toast(m, 'err')

  const write = useCallback(async (next: string) => {
    if (next === body.current) return true
    body.current = next
    const t = await withToast(api.editThought(note.id, { body: next }))
    if (t) onSaved(t)
    return !!t
  }, [note.id, onSaved])

  // --- choosing words -------------------------------------------------------
  useEffect(() => {
    const el = sheet.current
    if (!el) return
    const up = () => window.setTimeout(() => {
      const sel = window.getSelection()
      const md = el.querySelector('.markdown')
      if (!sel || sel.isCollapsed || !sel.rangeCount || !md) return setPens(null)
      const r = sel.getRangeAt(0).cloneRange()
      if (!md.contains(r.commonAncestorContainer)) return setPens(null)
      const chosen = chosenIn(r)
      if (!chosen) return setPens(null)
      const box = r.getBoundingClientRect()
      const from = Number((startEl(r)?.closest('[data-sp]') as HTMLElement | null)?.dataset.sp ?? 0)
      setBubble(null)
      setPens({ x: Math.max(8, box.left + box.width / 2 - 130), y: Math.max(8, box.top - 42), chosen, from })
    }, 0)
    // A click on a mark, with nothing chosen: its comment.
    const click = (e: MouseEvent) => {
      const m = (e.target as HTMLElement).closest?.('mark[data-sp]') as HTMLElement | null
      if (!m || !window.getSelection()?.isCollapsed) return
      const start = Number(m.dataset.sp)
      if (!markAt(body.current, start)) return
      openBubble(start, m.getBoundingClientRect())
    }
    el.addEventListener('mouseup', up)
    el.addEventListener('click', click)
    return () => { el.removeEventListener('mouseup', up); el.removeEventListener('click', click) }
  })

  useEffect(() => {
    if (!pens && !bubble) return
    const away = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.('.note-pens, .note-bubble, .mention-pop, .mentions, .picker')) close()
    }
    const scrolled = (e: Event) => { if (!(e.target as HTMLElement).closest?.('.note-bubble')) close() }
    document.addEventListener('mousedown', away)
    document.addEventListener('scroll', scrolled, true)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('scroll', scrolled, true) }
  })

  const located = (): [number, number] | null => (pens ? sourceRange(body.current, pens.chosen, pens.from) : null)

  const mark = async (pen: Marker | 'concept' | null) => {
    const at = located()
    const v = at && pen ? oneLine(body.current, at[0], at[1]) : body.current
    const e = at && (pen ? markEdit(v, at[0], at[1], pen) : unmarkEdit(v, at[0], at[1]))
    setPens(null)
    window.getSelection()?.removeAllRanges()
    if (!e) return toast(at ? 'Nothing to take off there' : 'Choose words within one paragraph, inside or outside a mark — not across one')
    await write(v.slice(0, e.from) + e.text + v.slice(e.to))
  }

  /** 💬 on chosen words: marked (yellow, unless they are already), then their comment. */
  const comment = async () => {
    const at = located()
    const rect = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0).getBoundingClientRect() : null
    setPens(null)
    window.getSelection()?.removeAllRanges()
    if (!at) return toast('Choose words within one paragraph, inside or outside a mark — not across one')
    let start = at[0]
    const v = oneLine(body.current, at[0], at[1])
    // Already a mark: its own `==` sits just before the words.
    const open = /==(?:\{\w+\}[ \t]*)?$/.exec(v.slice(0, at[0]))
    if (open && markAt(v, at[0] - open[0].length)) start = at[0] - open[0].length
    else {
      const e = markEdit(v, at[0], at[1], 'yellow')
      if (!e) return
      if (!(await write(v.slice(0, e.from) + e.text + v.slice(e.to)))) return
      start = e.from
    }
    openBubble(start, rect)
  }

  const openBubble = (start: number, rect: DOMRect | null) => {
    const m = markAt(body.current, start)
    const text = m?.comment ? commentText(body.current, m.comment) : ''
    setDraft(text)
    setSaved(text)
    const r = rect ?? new DOMRect(window.innerWidth / 2 - 150, 120, 0, 0)
    const x = Math.max(8, Math.min(r.left, window.innerWidth - 348))
    const below = r.bottom + 8
    setBubble({ x, y: below + 220 > window.innerHeight ? Math.max(8, r.top - 228) : below, start })
  }

  // --- the comment, saved as you type --------------------------------------
  const timer = useRef<number | undefined>(undefined)
  const keep = useCallback(async (text: string, start: number) => {
    window.clearTimeout(timer.current)
    if (text.trim() === saved.trim()) return
    if (await write(withComment(body.current, start, text))) setSaved(text)
  }, [saved, write])
  const type = (text: string) => {
    setDraft(text)
    if (!bubble) return
    const start = bubble.start
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void keep(text, start), 700)
  }

  const recolour = async (pen: Marker | 'concept' | null) => {
    if (!bubble) return
    const v = body.current
    const m = markAt(v, bubble.start)
    if (!m) return
    const open = /^==(?:\{\w+\}[ \t]*)?/.exec(v.slice(bubble.start))?.[0].length ?? 2
    const a = bubble.start + open
    const b = m.end - 2
    if (pen === null) {
      // Taking the mark off takes its comment with it.
      const plain = m.comment ? withComment(v, bubble.start, '') : v
      const e = unmarkEdit(plain, a, b)
      setBubble(null)
      if (e) await write(plain.slice(0, e.from) + e.text + plain.slice(e.to))
      return
    }
    const cur = /^==\{(\w+)\}/.exec(v.slice(bubble.start))?.[1] ?? 'yellow'
    if (cur === pen) return
    const e = markEdit(v, a, b, pen)
    if (e) await write(v.slice(0, e.from) + e.text + v.slice(e.to))
  }

  const close = () => {
    if (bubble) void keep(draft, bubble.start)
    setBubble(null)
    setPens(null)
  }
  useEscape(() => { close(); window.getSelection()?.removeAllRanges() }, !!(pens || bubble))

  const editor = useRef<ChipEditorHandle>(null)
  useEffect(() => { if (bubble) window.setTimeout(() => editor.current?.focus(), 0) }, [bubble?.start])  // eslint-disable-line react-hooks/exhaustive-deps

  const pen = bubble ? (/^==\{(\w+)\}/.exec(body.current.slice(bubble.start))?.[1] ?? 'yellow') : ''

  return (
    <>
      {pens && (
        <div className="note-pens" role="toolbar" aria-label="mark" style={{ left: pens.x, top: pens.y }}
          onMouseDown={(e) => e.preventDefault()}>
          {MARKERS.map((m) => (
            <button key={m} className="nt-btn" title={`Highlight in ${m} — again to take it off`} onClick={() => void mark(m)}>
              <span className={`nt-pen hl-${m}`} />
            </button>
          ))}
          <button className="nt-btn" title="Concept — the chosen words name a concept of yours; it joins the concept bank" onClick={() => void mark('concept')}>
            <span className="nt-concept">◆</span>
          </button>
          <button className="nt-btn" title="Take the mark off" onClick={() => void mark(null)}>⌫</button>
          <span className="note-pens-gap" />
          <button className="nt-btn" title="Comment — say something about these words (they are marked, if they are not yet)" onClick={() => void comment()}>💬</button>
        </div>
      )}
      {bubble && (
        <div className="note-bubble" style={{ left: bubble.x, top: bubble.y }}>
          <div className="note-bubble-pens" onMouseDown={(e) => e.preventDefault()}>
            {MARKERS.map((m) => (
              <button key={m} className={`nt-btn${pen === m ? ' on' : ''}`} title={`Recolour ${m}`} onClick={() => void recolour(m)}>
                <span className={`nt-pen hl-${m}`} />
              </button>
            ))}
            <button className={`nt-btn${pen === 'concept' ? ' on' : ''}`} title="A concept of yours" onClick={() => void recolour('concept')}>
              <span className="nt-concept">◆</span>
            </button>
            <button className="nt-btn" title="Take the mark off, and its comment" onClick={() => void recolour(null)}>⌫</button>
          </div>
          <div className={`pop-note${draft.trim() ? ' has' : ''}`}>
            <ChipEditor
              ref={editor}
              className="pop-note-input"
              placeholder="Your note — why does this matter? What does it make you think? Type @ to link a paper or cite a concept."
              value={draft}
              onChange={type}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
                  e.preventDefault()
                  close()
                }
              }}
            />
            <div className="pop-note-foot">
              <span className={`pop-saved${draft.trim() === saved.trim() ? '' : ' pending'}`}>
                {draft.trim() === saved.trim() ? (draft.trim() ? '✓ saved' : 'saves as you type') : 'saving…'}
              </span>
              <span className="faint">⌘⏎ done · Esc close</span>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/** The element a range starts in. */
const startEl = (r: Range) => (r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement)

/**
 * What a range on the page holds, as the note's source would say it: text as
 * text, and a formula — grown to the whole of it, when the choice starts or
 * ends inside one — by the TeX KaTeX keeps beside its drawing. Null for a
 * choice that takes in a displayed formula, which stands on its own lines.
 */
function chosenIn(r: Range): Chosen[] | null {
  const inMath = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest('.katex') ?? null
  const s = inMath(r.startContainer)
  if (s) r.setStartBefore(s)
  const e = inMath(r.endContainer)
  if (e) r.setEndAfter(e)
  const frag = r.cloneContents()
  if (frag.querySelector('.katex-display') || startEl(r)?.closest('.katex-display')) return null
  const out: Chosen[] = []
  const add = (text: string) => {
    const last = out[out.length - 1]
    if (last && 'text' in last) last.text += text
    else out.push({ text })
  }
  const visit = (n: Node) => {
    if (n instanceof Element && n.classList.contains('katex')) {
      const tex = n.querySelector('annotation[encoding="application/x-tex"]')?.textContent
      if (tex) out.push({ tex })
      return
    }
    if (n.nodeType === Node.TEXT_NODE) return add(n.textContent ?? '')
    n.childNodes.forEach(visit)
  }
  frag.childNodes.forEach(visit)
  return out.some((p) => ('tex' in p) || p.text.trim()) ? out : null
}
