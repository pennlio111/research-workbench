import { useEffect, useRef, useState } from 'react'

import { api } from '../api'
import { useStore, withToast } from '../store'
import type { Job } from '../types'
import Icon from './Icon'
import { clockAt } from './time'

/** A failure older than this drops out of the panel. */
const STALE = 24 * 3600

const seconds = (from: string) => {
  const at = Date.parse(from)
  return Number.isNaN(at) ? 0 : Math.max(0, Math.round((Date.now() - at) / 1000))
}

/** A failure's first line. The rest is often a whole model reply, and is there
 *  for whoever wants it. */
function Detail({ job }: { job: Job }) {
  const first = job.detail.split('\n')[0]
  if (job.status !== 'error' || job.detail.length <= 140) return <div className="job-detail">{job.detail}</div>
  return (
    <details className="job-detail">
      <summary>{first.length > 140 ? `${first.slice(0, 140)}…` : first}</summary>
      <pre>{job.detail}</pre>
    </details>
  )
}

/**
 * The queue: what is being worked on for you, what is waiting, what failed.
 *
 * It is not history and not a page. It is a thing you glance at from wherever
 * you are, so it hangs off the top bar.
 */
export default function Jobs() {
  const { jobs, refreshJobs, toast } = useStore()
  const [retrying, setRetrying] = useState('')
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  const live = jobs.filter((j) => j.status === 'running' || j.status === 'queued')
  // A failure that the same work has since got past is not one any more, and
  // one a day old is not news: if it mattered it was retried. It is still on
  // the job's own record; the panel is for what needs you now.
  const work = (j: Job) => `${j.kind}|${j.paper_id}|${j.project_id}|${j.label}`
  const failed = jobs.filter((j) => j.status === 'error'
    && seconds(j.finished_at || j.created_at) < STALE
    && !jobs.some((k) => k.status === 'done' && work(k) === work(j) && k.created_at > j.created_at))

  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  const say = live.length || failed.length
    ? [live.length && `${live.length} in progress`, failed.length && `${failed.length} failed`].filter(Boolean).join(', ')
    : 'nothing running'

  return (
    <div className="jobs" ref={root}>
      <button
        ref={button}
        className={`icon-btn jobs-btn${open ? ' on' : ''}`}
        onClick={() => setOpen(!open)}
        aria-label={`Jobs: ${say}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={`Jobs: ${say}`}
      >
        {live.some((j) => j.status === 'running') ? <span className="spin" style={{ width: 12, height: 12 }} /> : <Icon name="jobs" />}
        {live.length > 0 && <span className="jobs-n">{live.length}</span>}
        {failed.length > 0 && <i className="jobs-bad" aria-hidden />}
      </button>
      {open && (
        <div className="jobs-panel" role="dialog" aria-label="Jobs">
          <div className="jobs-head">
            <h2>Jobs</h2>
            <span className="tiny faint">{say}</span>
            <div className="topbar-spacer" />
            {jobs.some((j) => j.status !== 'running' && j.status !== 'queued') && (
              <button
                className="btn ghost tiny"
                onClick={async () => {
                  await withToast(api.clearJobs())
                  await refreshJobs()
                }}
              >
                Clear finished
              </button>
            )}
          </div>
          {live.length + failed.length === 0 && (
            <p className="ov-empty">Nothing is running. Work you hand to a model shows up here.</p>
          )}
          {[...live, ...failed].map((j) => (
            <div key={j.id} className={`job job-${j.status}`}>
              <div className="hstack">
                <span className={`job-dot ${j.status}`} aria-hidden />
                <span className="job-title" title={j.label || j.kind}>{j.label || j.kind}</span>
                <div className="topbar-spacer" />
                <span className="tiny faint">
                  {j.status === 'running'
                    ? `${seconds(j.started_at || j.created_at)}s`
                    : j.status === 'error'
                      ? 'failed'
                      : j.run_after
                        ? `off-peak, ${clockAt(j.run_after)}`
                        : 'waiting for a slot'}
                </span>
                {j.status === 'error' && (
                  <button
                    className="btn tiny"
                    disabled={retrying === j.id}
                    onClick={async () => {
                      setRetrying(j.id)
                      const r = await withToast(api.retryJob(j.id))
                      if (r) toast(r.queued ? 'Trying it again' : 'Already under way', 'ok')
                      await refreshJobs()
                      setRetrying('')
                    }}
                  >
                    Retry
                  </button>
                )}
                {j.status === 'error' && (
                  <button
                    className="icon-btn job-dismiss"
                    aria-label="Dismiss this failure"
                    title="Dismiss — remove it from the list without retrying"
                    onClick={async () => {
                      await withToast(api.dismissJob(j.id))
                      await refreshJobs()
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
              {j.detail && <Detail job={j} />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
