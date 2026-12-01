/**
 * Marking a paper — the whole of it, for one paper, wherever it is shown.
 *
 * This used to live inside the reader, which was fine for exactly as long as
 * the reader was the only place a page could be marked. It is not: the compare
 * pane holds a second document open, and a second document you can only *read*
 * is half a desk. So the machinery moved out here, and the two windows each
 * take an instance of it.
 *
 * What one instance owns is one paper's marks: the list itself, the writes that
 * change it, and the undo stack over those writes. What it deliberately does
 * *not* own is anything about the window doing the marking — which pen is in
 * hand, which mark has its bubble open, what is selected. Those are per-window
 * by definition, which is the entire point of being able to mark in two places
 * at once, and they stay with the window.
 *
 * The consequence worth stating: when the pane is holding the paper you are
 * already reading, both windows share one instance. There is one list of marks,
 * one undo stack, and ink laid down in the pane appears in the main stack
 * before the server has been told — because it is the same paper, and two
 * copies of the same paper's marks is not a feature, it is a bug waiting for
 * you to look away.
 */

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { api, type Edition } from '../../api'
import { withToast } from '../../store'
import { isInkTool, PENCIL_WIDTH, type Tool } from './tools'
import { useUndo, type MarkOp } from './useUndo'
import type { Annotation, HighlightColor, MarkDraft, MarkPatch, PatchOpts } from '../../types'

/** Ink laid down inside this gap is one mark: a written word is five strokes,
 *  and undoing it a stroke at a time is nobody's idea of undo. */
const INK_SETTLE_MS = 900
/** Same idea for the eraser — one sweep is one action. */
const ERASE_SETTLE_MS = 500

/**
 * A mark's identity, decided here rather than by the server.
 *
 * It is what lets a mark be drawn, selected and tagged in the same frame the
 * reader asked for it, with the POST that follows acting as confirmation rather
 * than as permission.
 *
 * `getRandomValues` rather than `randomUUID`: the same twelve hex digits the
 * server would have generated, and available over plain http, which
 * `randomUUID` is not — this app is also read across a tailnet.
 */
export const newMarkId = () =>
  `ann_${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')}`

/** The mark as it is about to exist, filled in with what the server would have
 *  supplied. Only the timestamps are guesses, and nothing on the page reads
 *  them; everything that is drawn came from the draft. */
export const asMark = (paperId: string, d: MarkDraft): Annotation => {
  const now = new Date().toISOString()
  return {
    id: d.id ?? newMarkId(),
    paper_id: paperId,
    page: d.page,
    kind: d.kind,
    origin: 'human',
    role: d.role ?? '',
    rects: d.rects ?? [],
    strokes: d.strokes ?? [],
    width: d.width ?? 0.004,
    color: d.color,
    quote: d.quote ?? '',
    comment: d.comment ?? '',
    tags: d.tags ?? [],
    created_at: now,
    updated_at: now,
  }
}

export const draftFrom = (a: Annotation): MarkDraft => ({
  id: a.id,
  page: a.page,
  kind: a.kind,
  rects: a.rects,
  strokes: a.strokes,
  width: a.width,
  color: a.color,
  quote: a.quote,
  comment: a.comment,
  tags: a.tags,
  edition: a.edition ?? '',
})

export interface Marking {
  /** Whose marks these are. A window carrying this bundle never has to ask its
   *  parent which paper it is writing to — which is what stops a pane filing
   *  the second paper's highlights under the first one. */
  paperId: string
  marks: Annotation[]
  setMarks: Dispatch<SetStateAction<Annotation[]>>
  /** Create; resolves to the first mark made, so the window that asked can open
   *  its own bubble on it. Null when there was nothing to make. */
  add: (drafts: MarkDraft[]) => Promise<Annotation | null>
  patch: (id: string, patch: MarkPatch, opts?: PatchOpts) => void
  remove: (ids: string[]) => Promise<Annotation[]>
  /** The eraser: painted now, batched into one undoable sweep. */
  erase: (ids: string[]) => void
  /** Every write started here has landed. */
  settle: () => Promise<void>
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  canUndo: boolean
  canRedo: boolean
  clearUndo: () => void
}

/**
 * @param paperId  the paper being marked; `null` for a window holding nothing.
 * @param load     fetch this paper's marks here. The reader already asks for
 *                 them alongside the record and the page boxes, so it says no;
 *                 a pane holding a second paper has nobody else to ask.
 * @param onTagsChanged  a write moved a tag count somewhere.
 */
export function useMarking(
  paperId: string | null,
  { load = false, onTagsChanged, edition }: { load?: boolean; onTagsChanged?: () => void; edition?: Edition } = {},
): Marking {
  const id = paperId ?? ''
  const [marks, setMarks] = useState<Annotation[]>([])

  const tagsRef = useRef(onTagsChanged)
  useEffect(() => {
    tagsRef.current = onTagsChanged
  }, [onTagsChanged])
  /** Stable, so a parent that rebuilds its tag-refresher does not rebuild every
   *  mutation below it and re-render a hundred pages with it. */
  const bumpTags = useCallback(() => tagsRef.current?.(), [])

  useEffect(() => {
    if (!load) return
    if (!id) {
      setMarks([])
      return
    }
    let alive = true
    setMarks([])
    api.annotations(id, edition).then((a) => alive && setMarks(a)).catch(() => {})
    return () => {
      alive = false
    }
    // Which edition's marks: the reader's own, or — in the compare pane — the
    // other edition of the same paper, held beside it.
  }, [id, load, edition])

  // ---- undo ---------------------------------------------------------------

  const applyOps = useCallback(
    async (ops: MarkOp[], dir: 'undo' | 'redo') => {
      const seq = dir === 'undo' ? [...ops].reverse() : ops
      for (const op of seq) {
        const removing = (op.t === 'add') === (dir === 'undo')
        if (op.t === 'edit') {
          const updated = await api.patchAnnotation(op.id, dir === 'undo' ? op.before : op.after)
          setMarks((m) => m.map((x) => (x.id === op.id ? updated : x)))
        } else if (removing) {
          await api.deleteAnnotation(op.ann.id)
          setMarks((m) => m.filter((x) => x.id !== op.ann.id))
        } else {
          const restored = await api.addAnnotation(op.ann.paper_id, draftFrom(op.ann))
          setMarks((m) => (m.some((x) => x.id === restored.id) ? m : [...m, restored]))
        }
      }
      bumpTags()
    },
    [bumpTags],
  )

  const { record, undo, redo, clear: clearUndo, canUndo, canRedo } = useUndo(applyOps)
  useEffect(() => clearUndo(), [id, clearUndo])

  // ---- mutations ----------------------------------------------------------

  /**
   * The marks as they are right now, for the callbacks that mutate them.
   *
   * Reading the state variable instead would put `marks` in every one of their
   * dependency lists, and those callbacks are props on a hundred pages: a new
   * `erase` on every mark is a hundred pages re-rendered for one highlight,
   * which is exactly the cost the optimistic writes below exist to remove. The
   * ref is a commit behind at most, and every caller here is a user gesture —
   * React has flushed the effect long before the next click.
   */
  const marksRef = useRef(marks)
  /** For each mark field, the write that last set it (see `patch`). */
  const writeSeq = useRef(0)
  const lastWrite = useRef<Record<string, number>>({})
  useEffect(() => {
    marksRef.current = marks
  }, [marks])

  /**
   * The queue of writes the server has not answered yet.
   *
   * A queue rather than a set of parallel requests, and that is about
   * correctness rather than politeness. Because a mark is on the page before
   * the server has seen it, it can be tagged, recoloured or deleted in the same
   * breath it was made — and a DELETE that overtakes the POST creating the mark
   * it names deletes nothing and then reports a mark that does not exist.
   * Ordering the writes makes that impossible. Nothing waits on the queue to
   * *draw*, so its depth is never something the reader feels; the requests
   * within one call still go out together, which is what a selection spanning a
   * page break needs.
   *
   * Undo waits on the tail of it. The undo entry for a mark cannot be recorded
   * until the server has accepted it, so ⌘Z in that window would otherwise take
   * back the *previous* action while the new mark sat there looking permanent —
   * the same hazard, and the same answer, as ink still in the buffer.
   */
  const writes = useRef<Promise<unknown>>(Promise.resolve())
  const track = useCallback((run: () => Promise<unknown>) => {
    writes.current = writes.current.then(run).catch(() => {})
  }, [])

  /**
   * Marks appear the moment they are asked for.
   *
   * Nothing here waits on the network before painting: the id is ours, so the
   * mark drawn now and the mark the server stores are the same mark, and the
   * bubble can open on it and be tagged while the POST is still in flight. The
   * requests go out together rather than in turn — a selection dragged across a
   * page break is several drafts, and one round trip each in sequence is the
   * difference between a highlight and a pause.
   *
   * The undo entry is recorded afterwards and only over what the server kept.
   * An op for a mark that was rejected undoes something that was never written,
   * and an undo stack that disagrees with the server is worse than no undo
   * stack at all.
   */
  const add = useCallback(
    async (drafts: MarkDraft[]) => {
      if (!id || drafts.length === 0) return null
      const sending = drafts.map((d) => ({ ...d, id: d.id ?? newMarkId() }))
      const shown = sending.map((d) => asMark(id, d))
      setMarks((m) => [...m, ...shown])

      track(() =>
        Promise.all(sending.map((d) => withToast(api.addAnnotation(id, edition === undefined ? d : { ...d, edition: d.edition ?? edition })))).then((saved) => {
          const kept = saved.filter((a): a is Annotation => !!a)
          const lost = new Set(shown.filter((_, i) => !saved[i]).map((s) => s.id))
          // The server's copy replaces the drawn one even when they agree: it
          // is the one that has been through the tag cleaner and carries the
          // real timestamps, and holding anything else invites a later edit to
          // be written against a mark that does not quite exist.
          const byId = new Map(kept.map((a) => [a.id, a]))
          setMarks((m) => m.flatMap((x) => (lost.has(x.id) ? [] : [byId.get(x.id) ?? x])))
          if (kept.length) record(kept.map((ann) => ({ t: 'add', ann }) as MarkOp))
        }),
      )
      return shown[0]
    },
    [edition, id, record, track],
  )

  const patch = useCallback(
    (aid: string, fields: MarkPatch, opts: PatchOpts = {}) => {
      const before = marksRef.current.find((m) => m.id === aid)
      if (!before) return
      const prev: MarkPatch = {}
      for (const k of Object.keys(fields) as (keyof MarkPatch)[]) {
        // Snapshot only the fields actually changing, so undo restores exactly
        // what this edit touched and nothing it did not.
        ;(prev as Record<string, unknown>)[k] = before[k as keyof Annotation]
      }
      // Shown first. Recolouring is one click and tagging is three keystrokes;
      // either one spent watching the wire is the reason people stop annotating.
      setMarks((m) => m.map((x) => (x.id === aid ? { ...x, ...fields } : x)))
      // Which write each field last went out in. A note saves as it is typed,
      // so two saves of it are often in flight at once, and their replies can
      // land after the newer text is on screen: a reply only speaks for the
      // fields no later write has touched. (Taking the older reply whole put
      // the half-typed note back into the box while you were still typing,
      // and left an @-search pointing at text that was no longer there.)
      const n = ++writeSeq.current
      const keys = Object.keys(fields) as (keyof MarkPatch)[]
      for (const k of keys) lastWrite.current[`${aid}:${k}`] = n
      const stale = () => keys.filter((k) => lastWrite.current[`${aid}:${k}`] !== n)
      track(() =>
        withToast(api.patchAnnotation(aid, fields)).then((updated) => {
          // Rolled back to the snapshot rather than left showing an edit the
          // server refused — and recorded only if there was an edit to undo.
          const newer = stale()
          setMarks((m) => m.map((x) => {
            if (x.id !== aid) return x
            const next: Annotation = updated ?? { ...x, ...prev }
            if (!newer.length) return next
            const keep: Record<string, unknown> = {}
            for (const k of newer) keep[k] = x[k as keyof Annotation]
            return { ...next, ...keep }
          }))
          if (!updated) return
          // `prev` is what this write replaced; `opts.before` is what the whole
          // edit replaced, which for anything saved as it was typed are two
          // different things. Undo wants the second one.
          if (!opts.quiet) record({ t: 'edit', id: aid, before: opts.before ?? prev, after: fields })
          if (fields.tags) bumpTags()
        }),
      )
    },
    [bumpTags, record, track],
  )

  /** Delete and record the undo entry in one place. Callers that recorded it
   *  themselves used to drift apart — one captured the mark before the await,
   *  another after — and an undo stack that disagrees with the server is worse
   *  than no undo stack. Same bargain as the eraser, which has always painted
   *  the removal first: the marks are captured here, before they leave state,
   *  so there is still something to hand undo when the round trip returns. */
  const remove = useCallback(
    async (ids: string[]) => {
      const gone = marksRef.current.filter((m) => ids.includes(m.id))
      if (gone.length === 0) return []
      setMarks((cur) => cur.filter((x) => !ids.includes(x.id)))
      // The ref is normally a commit behind, which is harmless for everything
      // that reads it — except a mark that has just been deleted, where an edit
      // arriving in the same commit (a bubble writing its note as it unmounts)
      // would be sent to the server for a mark that is no longer there.
      marksRef.current = marksRef.current.filter((x) => !ids.includes(x.id))
      track(() =>
        Promise.all(gone.map((m) => withToast(api.deleteAnnotation(m.id)))).then((res) => {
          const removed = gone.filter((_, i) => res[i] !== undefined)
          const refused = gone.filter((_, i) => res[i] === undefined)
          // A mark the server would not part with is still on disk and would be
          // back on the next open, so it comes back now instead of leaving the
          // page and the paper telling different stories.
          if (refused.length) setMarks((cur) => [...cur, ...refused])
          if (removed.length) record(removed.map((ann) => ({ t: 'del', ann }) as MarkOp))
          if (removed.some((m) => m.tags.length > 0)) bumpTags()
        }),
      )
      return gone
    },
    [bumpTags, record, track],
  )

  // ---- eraser: one sweep is one undo --------------------------------------

  // The buffer holds the marks themselves, captured at the moment the eraser
  // touched them. It has to: the removal is painted optimistically, so by the
  // time the sweep settles they are already gone from state and there would be
  // nothing left to hand undo.
  const eraseBuf = useRef<Annotation[]>([])
  const eraseTimer = useRef<number | undefined>(undefined)

  const erase = useCallback(
    (ids: string[]) => {
      const hit = marksRef.current.filter(
        (m) => ids.includes(m.id) && !eraseBuf.current.some((b) => b.id === m.id),
      )
      if (hit.length === 0) return
      // Paint the removal immediately; the round-trip and the undo entry follow
      // when the sweep settles, so erasing never stutters against the network.
      setMarks((cur) => cur.filter((x) => !ids.includes(x.id)))
      eraseBuf.current.push(...hit)
      window.clearTimeout(eraseTimer.current)
      eraseTimer.current = window.setTimeout(() => {
        const batch = eraseBuf.current
        eraseBuf.current = []
        track(() =>
          Promise.all(batch.map((m) => withToast(api.deleteAnnotation(m.id)))).then((res) => {
            const gone = batch.filter((_, i) => res[i] !== undefined)
            if (gone.length) record(gone.map((ann) => ({ t: 'del', ann }) as MarkOp))
            if (gone.some((m) => m.tags.length > 0)) bumpTags()
          }),
        )
      }, ERASE_SETTLE_MS)
    },
    [bumpTags, record, track],
  )

  useEffect(() => () => window.clearTimeout(eraseTimer.current), [])

  const settle = useCallback(async () => {
    await writes.current
  }, [])

  return { paperId: id, marks, setMarks, add, patch, remove, erase, settle, undo, redo, canUndo, canRedo, clearUndo }
}

export interface Inking {
  /** Nib width as a fraction of page width, so a stroke keeps its weight
   *  relative to the text at every zoom. */
  width: number
  /** Strokes drawn but not yet written, and the page they are on. */
  draft: { page: number; strokes: number[][] } | null
  onStroke: (page: number, pts: number[]) => void
  /** Write whatever is still in hand. */
  flush: () => Promise<void>
}

/**
 * The pen, which belongs to the window and not to the paper.
 *
 * Strokes gather into one mark until the pen rests, so a written word undoes as
 * a word. That buffer is per-window on purpose: the two views can hold
 * different pens at different widths, and a buffer shared between them would
 * either merge two hands into one mark or flush every time you crossed from one
 * window to the other.
 *
 * `commit` is the window's own create — the one that also opens the bubble on
 * what it made — rather than the raw engine call, so ink behaves like every
 * other mark that window makes.
 */
export function useInk(
  commit: (drafts: MarkDraft[]) => Promise<unknown>,
  tool: Tool,
  color: HighlightColor,
  scale: number,
): Inking {
  // One ink tool now, so the nib control is the only thing that sets width —
  // which is what it always looked like it did. `BRUSH_WIDTH` stays as the top
  // of the range the nib scales through.
  const width = PENCIL_WIDTH * scale

  const buf = useRef<{ page: number; color: HighlightColor; width: number; strokes: number[][] } | null>(null)
  const [draft, setDraft] = useState<{ page: number; strokes: number[][] } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const flushRef = useRef<() => Promise<void>>(async () => {})

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current)
    const held = buf.current
    buf.current = null
    setDraft(null)
    if (!held || held.strokes.length === 0) return
    await commit([
      { page: held.page, kind: 'ink', strokes: held.strokes, width: held.width, color: held.color },
    ])
  }, [commit])
  flushRef.current = flush

  const onStroke = useCallback(
    (page: number, pts: number[]) => {
      const held = buf.current
      // A change of page, pen or nib starts a new mark — those are deliberate
      // acts, and lumping them together would make one undo throw away two.
      if (held && (held.page !== page || held.color !== color || held.width !== width)) flushRef.current()
      const cur = buf.current ?? (buf.current = { page, color, width, strokes: [] })
      cur.strokes.push(pts)
      setDraft({ page, strokes: [...cur.strokes] })
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => flushRef.current(), INK_SETTLE_MS)
    },
    [color, width],
  )

  // Switching away from a pen, or leaving the paper entirely, commits whatever
  // is still buffered — unwritten ink is the one thing here that cannot be
  // recovered.
  useEffect(() => {
    if (!isInkTool(tool)) void flushRef.current()
  }, [tool])
  useEffect(
    () => () => {
      void flushRef.current()
    },
    [],
  )

  return { width, draft, onStroke, flush }
}
