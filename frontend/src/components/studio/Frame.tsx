import { useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import { withToast } from '../../store'
import type { StudioFrame } from '../../types'
import { Spinner } from '../ui'

/**
 * The top of the Studio: the question the brainstorm is aimed at, and where
 * you are in it.
 *
 * Service design starts a session with a framed question — "How might we …?"
 * — and moves through it in a rhythm of opening up and narrowing down. Here
 * that is: frame the question; gather what to work from; ideate (open up);
 * test the few worth it (narrow down); commit one to the trajectory. The rail
 * says which step you are on and takes you to it; the frame steers every model
 * call in the Studio, from cooking to the discussion's challenger.
 */

export type Stage = 'frame' | 'gather' | 'ideate' | 'test' | 'commit'

export const STAGES: { key: Stage; label: string; hint: string; next: string }[] = [
  { key: 'frame', label: 'Frame', hint: 'The question you are brainstorming on',
    next: 'Write the question you are brainstorming on — or draft one.' },
  { key: 'gather', label: 'Gather', hint: 'Pick what to work from: papers, notes, findings — into the pot',
    next: 'Put what you want to work from in the pot: click a card to pick its parts, or → pot for all of it.' },
  { key: 'ideate', label: 'Ideate', hint: 'Open up: cook many ideas from the pot, from several angles',
    next: 'Choose an angle and press Cook — the ideas come out in The pass, on the right.' },
  { key: 'test', label: 'Test', hint: 'Narrow down: keep the few worth it, sharpen them against criticism',
    next: 'In The pass: ✓ keep the ideas worth a closer look, ⚖ sharpen the ones you kept.' },
  { key: 'commit', label: 'Commit', hint: 'Put the one you will do on the trajectory',
    next: 'In the Shortlist: ⚖ sharpen what you kept, then ↗ commit the one you will do — it goes onto the Work board.' },
]

export function FrameBar({ projectId, counts, at: given, onGo }: {
  projectId: string
  /** What each step holds, in words: '3 in the pot', '2 kept'. */
  counts: Record<Stage, string>
  /** The step to do next. */
  at: Stage
  onGo: (s: Stage) => void
}) {
  const [frame, setFrame] = useState<StudioFrame | null>(null)
  const [text, setText] = useState('')
  const [drafting, setDrafting] = useState(false)
  const askedFor = useRef('')

  const draft = async () => {
    setDrafting(true)
    const f = await withToast(api.draftFrame(projectId))
    setDrafting(false)
    if (f) {
      setFrame(f)
      setText(f.text)
    }
  }

  useEffect(() => {
    let alive = true
    setFrame(null)
    api.frame(projectId).then((f) => {
      if (!alive) return
      setFrame(f)
      setText(f.text)
      // Prefilled: a project without a question gets one drafted, once per visit.
      if (!f.text.replace(/^how might we\s*/i, '').trim() && askedFor.current !== projectId) {
        askedFor.current = projectId
        void draft()
      }
    }, () => alive && setFrame({ text: '', why: '', drafted: false, at: '' }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  // What follows 'How might we' — the question itself. 'How might we' alone
  // is no question: it was saved that way when the box was cleared, and
  // counted as one.
  const asked = (t?: string) => (t ?? '').replace(/^how might we\s*/i, '').replace(/^[.…\s]+$/, '').trim()
  const isSet = !!asked(frame?.text)
  // No question yet: that is the step to do first.
  const at: Stage = frame && !isSet && !drafting ? 'frame' : given

  const save = async () => {
    const body = asked(text)
    const next = body ? `How might we ${body}` : ''
    if (!frame || next === frame.text) return
    const f = await withToast(api.setFrame(projectId, next))
    if (f) setFrame(f)
  }

  return (
    <header className="st-frame">
      <div className="st-frame-q">
        <span className="st-frame-label" title="The question this brainstorm is aimed at. Cooking and the discussion both read it.">How might we</span>
        <textarea
          rows={1}
          className="st-frame-input"
          value={text.replace(/^how might we\s*/i, '')}
          placeholder={drafting ? 'drafting from where the project stands…' : '… a question to brainstorm on?'}
          onChange={(e) => setText(`How might we ${e.target.value.replace(/^how might we\s*/i, '')}`)}
          onBlur={() => void save()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            }
          }}
          aria-label="How might we"
        />
        {drafting ? <Spinner /> : (
          <button className="btn ghost tiny" onClick={() => void draft()}
            title={frame?.why ? `Drafted because: ${frame.why}\nClick to draft another from where the project stands` : 'Draft one from where the project stands'}>
            {frame?.drafted ? '✦ redraft' : '✦ draft'}
          </button>
        )}
      </div>
      <nav className="st-rail" aria-label="Brainstorm steps">
        {STAGES.map((s, i) => (
          <button key={s.key} className={`st-step${s.key === at ? ' at' : ''}${STAGES.findIndex((x) => x.key === at) > i ? ' done' : ''}`}
            onClick={() => onGo(s.key)} title={s.hint}>
            <span className="st-step-n">{i + 1}</span>
            {s.label}
            {(s.key === 'frame' || counts[s.key]) && (
              <span className="st-step-c">{s.key === 'frame' ? (isSet ? '✓' : 'not set') : counts[s.key]}</span>
            )}
          </button>
        ))}
      </nav>
      <div className="st-next"><b>Next</b> {STAGES.find((s) => s.key === at)?.next}</div>
    </header>
  )
}
