import { useEffect, useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { Idea } from '../../types'
import IdeaInspector from '../IdeaInspector'
import { Spinner } from '../ui'
import { anchorFor, type Step } from './model'

/**
 * Planning from a point on the map.
 *
 * The trajectory says what was done; the plan says what comes next, and next is
 * only ever next *from somewhere* — after this result, given what it showed. So
 * a plan is made standing on a step: written by hand, asked of the model (which
 * reads the road that led here first), or a spark from the board hung here.
 * Each comes back as a dashed step after this one, and a plan can have plans
 * after it, so a road ahead can be laid out before any of it is walked.
 */
export function PlanFrom({ step, projectId, ideas, paperIds = [], onChanged }: {
  step: Step
  projectId: string
  /** Every idea of the project — the loose ones can be hung here. */
  ideas: Idea[]
  paperIds?: string[]
  onChanged: () => void
}) {
  const after = anchorFor(step)
  const [title, setTitle] = useState('')
  const [steer, setSteer] = useState('')
  const [saving, setSaving] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const job = useStore((s) => s.jobs.find((j) => j.id === jobId))

  useEffect(() => {
    setTitle('')
    setSteer('')
  }, [after])

  useEffect(() => {
    if (job?.status === 'done' || job?.status === 'error') {
      setJobId(null)
      if (job.status === 'done') onChanged()
    }
  }, [job?.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const add = async () => {
    const t = title.trim()
    if (!t || saving) return
    setSaving(true)
    const r = await withToast(api.createIdea({
      project_id: projectId, title: t, kind: 'spark', status: 'exploring', after, source_paper_ids: paperIds,
    }))
    setSaving(false)
    if (r) {
      setTitle('')
      onChanged()
    }
  }

  const plan = async () => {
    const r = await withToast(api.generateIdeas({
      project_id: projectId, paper_ids: paperIds, after,
      ask: steer.trim() || 'What should come next from here?',
    }))
    if (r?.job_id) {
      setJobId(r.job_id)
      useStore.getState().toast('Planning — the steps appear on the map, dashed, when it is done', 'ok')
    }
  }

  const hang = async (i: Idea) => {
    if (await withToast(api.patchIdea(i.id, { after, status: 'exploring' }))) onChanged()
  }

  const loose = ideas.filter((i) => !i.after && !i.promoted_node && (i.status === 'seed' || i.status === 'exploring'))
  const ahead = step.plan ? 'after this plan' : 'from here'

  return (
    <div className="card plan-from">
      <div className="card-head">
        <span className="card-title">Plan {ahead}</span>
        <span className="card-actions tiny faint">drawn dashed after this step</span>
      </div>

      <div className="hstack">
        <input
          className="input grow"
          value={title}
          placeholder="Next, I would…"
          aria-label="A planned step"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void add()}
        />
        <button className="btn" onClick={add} disabled={!title.trim() || saving}>
          {saving ? <Spinner /> : 'Add'}
        </button>
      </div>

      <div className="plan-ai">
        <textarea
          className="textarea"
          rows={2}
          value={steer}
          aria-label="Steer the model"
          placeholder="Steer the model (optional): aim for something cheap, test the opposite, borrow from…"
          onChange={(e) => setSteer(e.target.value)}
        />
        <div className="hstack" style={{ marginTop: 6 }}>
          <span className="tiny faint">
            It reads the road to this step — what each one tried and showed — before planning past it.
          </span>
          <div className="topbar-spacer" />
          <button className="btn primary" onClick={plan} disabled={!!jobId}>
            {jobId ? <Spinner label="planning" /> : 'Plan with the model'}
          </button>
        </div>
      </div>

      {loose.length > 0 && (
        <details className="plan-loose">
          <summary className="tiny">Hang a spark from the board here · {loose.length}</summary>
          {loose.slice(0, 12).map((i) => (
            <div key={i.id} className="plan-loose-row">
              <span title={i.title}>{i.title}</span>
              <button className="btn ghost tiny" onClick={() => hang(i)}>hang here</button>
            </div>
          ))}
        </details>
      )}
    </div>
  )
}

/** A planned step, picked on the map: what it is, and what can be done with it. */
export function PlanPanel({ step, projectId, ideas, readOnly, paperIds, onChanged, onClose, onGo }: {
  step: Step
  projectId: string
  ideas: Idea[]
  readOnly: boolean
  paperIds?: string[]
  onChanged: () => void
  onClose: () => void
  onGo: (id: string) => void
}) {
  const idea = step.plan!
  const before = step.parent

  const unplan = async () => {
    if (await withToast(api.patchIdea(idea.id, { after: '' }))) {
      onChanged()
      onClose()
    }
  }

  return (
    <div className="plan-panel">
      <div className="plan-panel-bar">
        <span className="chip" style={{ color: 'var(--accent)', borderStyle: 'dashed' }}>planned</span>
        {before && (
          <button className="btn ghost tiny" onClick={() => onGo(before)} title="What it comes after">
            ← after
          </button>
        )}
        <div className="topbar-spacer" />
        <button className="btn ghost tiny" onClick={unplan} title="Back to the board as a loose spark">
          off the roadmap
        </button>
      </div>
      {readOnly && (
        <div className="tiny faint plan-panel-note">
          This trajectory is written in its repo. Run the step there; once it is logged, this plan can be
          deleted or kept as the note of why it was tried.
        </div>
      )}
      <div className="plan-panel-body">
        <IdeaInspector ideaId={idea.id} onChanged={onChanged} onClose={onClose} onBoard />
        <div style={{ padding: '0 16px 16px' }}>
          <PlanFrom step={step} projectId={projectId} ideas={ideas} paperIds={paperIds} onChanged={onChanged} />
        </div>
      </div>
    </div>
  )
}
