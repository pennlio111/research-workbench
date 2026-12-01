import { useMemo, useState } from 'react'
import { LinkedText } from '../Mentions'
import type { Annotation, MarkPatch, MarkTag } from '../../types'
import { MARK_GLYPH, markStandIn, PENS } from './tools'

/**
 * The marks you have made, as a working index rather than a log.
 *
 * The filter searches quote, note *and* tags at once: in practice you remember
 * one of the three and not which, so making the reader choose a field first is
 * a tax on every lookup.
 */
export default function MarkList({
  marks,
  tags,
  active,
  onPick,
  onPatch,
  onDelete,
  onRecall,
}: {
  marks: Annotation[]
  tags: MarkTag[]
  active: string | null
  onPick: (m: Annotation) => void
  onPatch: (id: string, patch: MarkPatch) => void
  onDelete: (id: string) => void
  onRecall: (tag: string) => void
}) {
  const [q, setQ] = useState('')
  const [pen, setPen] = useState<string>('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [tagDraft, setTagDraft] = useState('')

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return [...marks]
      .filter((m) => (pen ? m.color === pen : true))
      .filter((m) =>
        !needle
          ? true
          : m.quote.toLowerCase().includes(needle) ||
            m.comment.toLowerCase().includes(needle) ||
            m.tags.some((t) => t.toLowerCase().includes(needle)),
      )
      .sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0))
  }, [marks, q, pen])

  if (marks.length === 0) {
    return (
      <p className="tiny dim" style={{ lineHeight: 1.65 }}>
        Nothing marked yet. Select text and the action bar offers a pen; or pick a tool with{' '}
        <kbd>H</kbd> <kbd>A</kbd> <kbd>P</kbd> to mark as you go, and <kbd>B</kbd> bookmarks the line
        you are reading. Quoted text goes into the paper's context when you ask the model about it.
      </p>
    )
  }

  return (
    <>
      <input
        className="input"
        placeholder="filter quotes, notes, tags"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        style={{ marginBottom: 7 }}
      />
      <div className="hstack" style={{ marginBottom: 10 }}>
        <div className="pen-bar">
          {PENS.map((c) => (
            <button
              key={c}
              className={`pen ${c}${pen === c ? ' on' : ''}`}
              style={{ width: 13, height: 13 }}
              onClick={() => setPen(pen === c ? '' : c)}
              aria-label={`only ${c}`}
              title={`only ${c}`}
            />
          ))}
        </div>
        <span className="tiny faint">
          {shown.length}
          {shown.length !== marks.length ? ` / ${marks.length}` : ''}
        </span>
      </div>

      {shown.map((m) => (
        <div
          key={m.id}
          className={`mark-item ${m.color}${active === m.id ? ' active' : ''}`}
          onClick={() => onPick(m)}
        >
          <div className="mark-page">
            <span className="mono">p{m.page + 1}</span>
            <span className="mark-kind" title={m.kind}>
              {MARK_GLYPH[m.kind]}
            </span>
          </div>

          {m.quote ? (
            <div className="mark-quote">{m.quote.slice(0, 320)}</div>
          ) : (
            <div className="mark-quote faint">{markStandIn(m.kind)}</div>
          )}

          {m.tags.length > 0 && (
            <div className="chip-row" style={{ marginTop: 6 }} onClick={(e) => e.stopPropagation()}>
              {m.tags.filter((t) => !t.startsWith('ai:')).map((t) => (
                <button key={t} className="chip tag-chip clickable" onClick={() => onRecall(t)} title={`recall “${t}”`}>
                  {t}
                </button>
              ))}
            </div>
          )}

          {editing === m.id ? (
            <div onClick={(e) => e.stopPropagation()} style={{ marginTop: 7 }}>
              <input
                className="input"
                placeholder="add a tag  ⏎"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  e.preventDefault()
                  const t = tagDraft.trim()
                  if (t && !m.tags.some((x) => x.toLowerCase() === t.toLowerCase())) {
                    onPatch(m.id, { tags: [...m.tags, t] })
                  }
                  setTagDraft('')
                }}
                list="mark-tag-options"
              />
              <textarea
                className="textarea"
                rows={3}
                autoFocus
                value={draft}
                placeholder="why does this matter?"
                onChange={(e) => setDraft(e.target.value)}
                style={{ marginTop: 6 }}
              />
              <div className="hstack" style={{ marginTop: 6 }}>
                <button
                  className="btn primary tiny"
                  onClick={() => {
                    onPatch(m.id, { comment: draft })
                    setEditing(null)
                  }}
                >
                  Save
                </button>
                <button className="btn tiny" onClick={() => setEditing(null)}>
                  Cancel
                </button>
                {m.tags.length > 0 && (
                  <button
                    className="btn ghost tiny"
                    onClick={() => onPatch(m.id, { tags: m.tags.slice(0, -1) })}
                    title="remove the last tag"
                  >
                    − tag
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {m.comment && <div className="mark-note"><LinkedText text={m.comment} /></div>}
              <div className="hstack" style={{ marginTop: 7 }} onClick={(e) => e.stopPropagation()}>
                <div className="pen-bar">
                  {PENS.map((c) => (
                    <button
                      key={c}
                      className={`pen ${c}${m.color === c ? ' on' : ''}`}
                      style={{ width: 12, height: 12 }}
                      onClick={() => onPatch(m.id, { color: c })}
                      aria-label={`recolour ${c}`}
                    />
                  ))}
                </div>
                <button
                  className="btn ghost tiny"
                  onClick={() => {
                    setEditing(m.id)
                    setDraft(m.comment)
                    setTagDraft('')
                  }}
                >
                  {m.comment ? 'edit' : '+ note'}
                </button>
                <button className="btn ghost tiny danger" onClick={() => onDelete(m.id)}>
                  delete
                </button>
              </div>
            </>
          )}
        </div>
      ))}

      <datalist id="mark-tag-options">
        {tags.map((t) => (
          <option key={t.name} value={t.name} />
        ))}
      </datalist>
    </>
  )
}
