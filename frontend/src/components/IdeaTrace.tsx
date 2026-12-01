import { useState } from 'react'
import { api } from '../api'
import { Markdown, Spinner, VERDICT_HUE } from './ui'
import { When } from './time'
import { useDraft } from './useDraft'
import { useStore, withToast } from '../store'
import type { IdeaDetail, IdeaEntry } from '../types'

const FIELD_LABEL: Record<string, string> = {
  title: 'title',
  body: 'notes',
  starts_from: 'starts from',
  hypothesis: 'what it tests',
  method: 'what to run',
  expected_signal: 'what it would mean',
  rationale: 'why it follows',
  risk: 'why it might fail',
  effort: 'effort',
}

const HOW: Record<string, string> = {
  llm: 'proposed by the model',
  discussion: 'came out of a review',
  import: 'imported',
}

/**
 * How the idea got here, newest first, with a place to say what just changed.
 *
 * Nothing in the list can be edited. A trace you can rewrite is a description
 * of where you ended up, and that is what the idea itself is for.
 */
export default function IdeaTrace({
  idea,
  onChanged,
  onOpen,
}: {
  idea: IdeaDetail
  onChanged: () => Promise<void> | void
  onOpen?: (id: string) => void
}) {
  const [text, setText] = useDraft(`note.${idea.id}`)
  const [busy, setBusy] = useState(false)
  const toast = useStore((s) => s.toast)

  const note = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    const r = await withToast(api.noteIdea(idea.id, text.trim()))
    if (r) {
      setText('')
      await onChanged()
    }
    setBusy(false)
  }

  const branch = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    const [first, ...rest] = text.trim().split('\n')
    const r = await withToast(
      api.createIdea({
        project_id: idea.project_id,
        title: first,
        body: rest.join('\n').trim(),
        kind: 'spark',
        parent_id: idea.id,
        source_paper_ids: idea.source_paper_ids,
      }),
    )
    if (r) {
      setText('')
      toast('Branched into a new idea', 'ok')
      await onChanged()
      onOpen?.(r.id)
    }
    setBusy(false)
  }

  return (
    <>
      <div className="card">
        <textarea
          className="textarea"
          rows={2}
          aria-label="Add a note to this idea"
          placeholder="What changed? A result, a doubt, a sharper way to say it."
          value={text}
          readOnly={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void note()
            }
          }}
        />
        <div className="hstack" style={{ marginTop: 8, gap: 6 }}>
          <span className="tiny faint">Dated when you save it · ⌘↵</span>
          <div className="topbar-spacer" />
          <button
            className="btn ghost tiny"
            onClick={branch}
            disabled={!text.trim() || busy}
            title="Make this a new idea that builds on this one"
          >
            Branch as new idea
          </button>
          <button className="btn primary tiny" onClick={note} disabled={!text.trim() || busy}>
            {busy ? <Spinner /> : 'Add note'}
          </button>
        </div>
      </div>

      <ol className="trace">
        {[...idea.trace].reverse().map((e) => (
          <li key={`${e.kind}-${e.id}`} className={`trace-entry ${e.kind}`}>
            <div className="trace-at">
              <When at={e.at} />
              {e.inferred && (
                <span title="This idea is older than the trace, so this date was worked out from what was still stored.">
                  {' '}
                  · reconstructed
                </span>
              )}
            </div>
            <Entry e={e} idea={idea} onOpen={onOpen} />
          </li>
        ))}
      </ol>
    </>
  )
}

function Entry({ e, idea, onOpen }: { e: IdeaEntry; idea: IdeaDetail; onOpen?: (id: string) => void }) {
  if (e.kind === 'note') return <Markdown>{e.text}</Markdown>

  if (e.kind === 'captured')
    return <div className="trace-what">Written down{HOW[idea.origin] ? `, ${HOW[idea.origin]}` : ''}</div>

  if (e.kind === 'status') {
    const s = e.changes.status
    const node = e.changes.promoted_node?.to
    return (
      <div className="trace-what">
        {s ? (
          <>
            {s.from && <span className="faint">{s.from} → </span>}
            <b>{s.to}</b>
          </>
        ) : (
          'On the trajectory'
        )}
        {node && <span className="mono"> as {node}</span>}
      </div>
    )
  }

  if (e.kind === 'edited')
    return (
      <div className="trace-what">
        Reworded {Object.keys(e.changes).map((f) => FIELD_LABEL[f] ?? f).join(', ')}
        <details className="trace-diff">
          <summary className="tiny faint">what it said before</summary>
          {Object.entries(e.changes).map(([f, c]) => (
            <div key={f}>
              <div className="sao-label">{FIELD_LABEL[f] ?? f}</div>
              <div className="trace-was">{c.from || <span className="faint">blank</span>}</div>
            </div>
          ))}
        </details>
      </div>
    )

  if (e.kind === 'branched')
    return (
      <div className="trace-what">
        Branched into{' '}
        {onOpen && e.ref ? (
          <button className="linkish" onClick={() => onOpen(e.ref!)}>
            {e.text}
          </button>
        ) : (
          e.text
        )}
      </div>
    )

  return (
    <div className="trace-what">
      Result <span className="mono">{e.ref}</span>
      {e.status && <span style={{ color: VERDICT_HUE[e.status] }}> {e.status}</span>}: {e.text}
    </div>
  )
}
