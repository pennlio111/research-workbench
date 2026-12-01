/**
 * The questions you have not answered.
 *
 * Working state, not an archive. An open question is the thing that stays live
 * at the back of your head and makes an unrelated paper suddenly relevant six
 * weeks later — but only if it is somewhere you will see it, which is why this
 * renders both in the notebook and inside the reader.
 *
 * Answering writes a *new* note and keeps the question as its lineage rather
 * than editing the question into an answer. What was worth asking is easier to
 * forget than what turned out to be true, and a question you can still read is
 * the only record of what you did not understand at the time — which is the
 * part that is genuinely hard to reconstruct later.
 */

import { useCallback, useEffect, useState } from 'react'
import { api } from '../../api'
import { withToast } from '../../store'
import type { Thought } from '../../types'

export default function Questions({
  project = '',
  compact = false,
  onChanged,
  onCollide,
}: {
  project?: string
  /** In the reader the panel is narrow and the reader is reading, so the
   *  bodies stay folded until asked for. */
  compact?: boolean
  onChanged?: () => void
  /** "This paper bears on it" — offered only where there is a paper to bear. */
  onCollide?: (q: Thought) => void
}) {
  const [open, setOpen] = useState<Thought[] | null>(null)
  const [answering, setAnswering] = useState('')
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    void api.openQuestions(project).then((r) => setOpen(r.questions)).catch(() => setOpen([]))
  }, [project])

  useEffect(load, [load])

  const answer = async (q: Thought) => {
    if (!draft.trim() || busy) return
    setBusy(true)
    try {
      await withToast(api.answerQuestion(q.id, { body: draft, confidence: 3 }), 'Answered')
      setAnswering('')
      setDraft('')
      load()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  if (open === null) return null

  if (!open.length) {
    return compact ? (
      <p className="hint">
        Nothing open. A question written while reading is the thing most likely to make an unrelated
        paper matter later — press <b>⇧T</b> and pick <b>Question</b>.
      </p>
    ) : null
  }

  return (
    <section className={`questions${compact ? ' compact' : ''}`}>
      {!compact && (
        <div className="questions-head">
          <span className="collide-label">Still open</span>
          <span className="micro dim">
            {open.length} question{open.length === 1 ? '' : 's'} you have not answered
          </span>
        </div>
      )}

      <div className="question-list">
        {open.map((q) => (
          <div key={q.id} className="question">
            <p className="question-title">{q.title || 'untitled'}</p>
            {!compact && q.body && <p className="question-body">{q.body}</p>}

            {answering === q.id ? (
              <div className="question-answer">
                <textarea
                  className="textarea"
                  rows={compact ? 3 : 4}
                  autoFocus
                  placeholder="So what is the answer? In your words — this becomes a note of its own, with the question kept as its lineage."
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <div className="hstack">
                  <button className="btn ghost tiny" onClick={() => { setAnswering(''); setDraft('') }}>
                    Cancel
                  </button>
                  <div className="topbar-spacer" />
                  <button className="btn primary tiny" disabled={busy || !draft.trim()} onClick={() => void answer(q)}>
                    That answers it
                  </button>
                </div>
              </div>
            ) : (
              <div className="question-acts">
                <button className="btn ghost tiny" onClick={() => { setAnswering(q.id); setDraft('') }}>
                  I can answer this
                </button>
                {onCollide && (
                  <button className="btn ghost tiny" onClick={() => onCollide(q)}>
                    This bears on it
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}
