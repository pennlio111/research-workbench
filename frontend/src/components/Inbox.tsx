/**
 * The inbox: what the workbench did while you were away, and what it is
 * waiting to do.
 *
 * Off-peak work (DeepSeek at half price: weekdays outside 01–04 and 06–10 UTC,
 * and all weekend) runs at night and on weekends, when a toast is a toast
 * nobody sees. So it reports here instead:
 *
 * - Notices — a batch let go when off-peak hours began, the batch landing
 *   (what finished, what failed), what a sweep found and queued.
 * - Scheduled — every job held for off-peak, with when it starts; run any of
 *   it now (at peak price) or cancel it. And the sweep: when it last ran, when
 *   it runs next, and a button to run it now.
 *
 * Also here: the question asked when you start costly work at peak hours.
 */

import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { clockAt, peakPref, setPeakPref, usePeakQuestion, type PeakPref } from '../offpeak'
import { useStore, withToast } from '../store'
import type { Notice, OffpeakState } from '../types'
import Icon from './Icon'
import { agoFine as ago } from './time'


const EVERY_LABEL: Record<string, string> = { off: 'off', daily: 'daily', weekly: 'weekly', biweekly: 'every two weeks' }

export default function Inbox() {
  const navigate = useNavigate()
  const inbox = useStore((s) => s.inbox)
  const refreshJobs = useStore((s) => s.refreshJobs)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'notices' | 'scheduled'>('notices')
  const [notices, setNotices] = useState<Notice[] | null>(null)
  const [st, setSt] = useState<OffpeakState | null>(null)
  const [pref, setPref] = useState<PeakPref>(peakPref)
  const root = useRef<HTMLDivElement>(null)

  const load = async () => {
    const [n, o] = await Promise.all([api.notices().catch(() => null), api.offpeak().catch(() => null)])
    setNotices(n?.notices ?? [])
    setSt(o)
  }

  // Opened: load, and what you have now seen is read.
  useEffect(() => {
    if (!open) return
    void load().then(async () => {
      if (useStore.getState().inbox.unread) {
        await api.readNotices().catch(() => null)
        void refreshJobs()
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  // While open, keep the schedule current as jobs move.
  useEffect(() => {
    if (open) void api.offpeak().then(setSt).catch(() => null)
  }, [open, inbox.held])

  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])

  const go = (link: string) => {
    if (!link) return
    navigate(link)
    setOpen(false)
  }
  const act = async (p: Promise<unknown>) => {
    await withToast(p)
    await refreshJobs()
    setSt(await api.offpeak().catch(() => null))
  }

  // Held jobs, grouped by when they start.
  const groups = new Map<string, OffpeakState['held']>()
  for (const j of st?.held ?? []) {
    const k = j.run_after || ''
    groups.set(k, [...(groups.get(k) ?? []), j])
  }
  const sw = st?.sweep
  const say = [inbox.unread && `${inbox.unread} new`, inbox.held && `${inbox.held} scheduled for off-peak`]
    .filter(Boolean).join(', ') || 'nothing new'

  return (
    <div className="jobs inbox" ref={root}>
      <button className={`icon-btn jobs-btn${open ? ' on' : ''}`} onClick={() => setOpen(!open)}
        aria-label={`Inbox: ${say}`} aria-expanded={open} title={`Inbox: ${say}`}>
        <Icon name="bell" />
        {inbox.unread > 0 && <span className="jobs-n">{inbox.unread}</span>}
        {!inbox.unread && inbox.held > 0 && <i className="inbox-held" aria-hidden />}
      </button>
      {open && (
        <div className="jobs-panel inbox-panel" role="dialog" aria-label="Inbox">
          <div className="jobs-head">
            <div className="seg" role="tablist">
              <button className={`seg-btn${tab === 'notices' ? ' on' : ''}`} onClick={() => setTab('notices')}>Notices</button>
              <button className={`seg-btn${tab === 'scheduled' ? ' on' : ''}`} onClick={() => setTab('scheduled')}>
                Scheduled{inbox.held ? ` · ${inbox.held}` : ''}
              </button>
            </div>
            <div className="topbar-spacer" />
          </div>

          {tab === 'notices' && (
            <div className="inbox-list">
              {notices === null && <p className="ov-empty">…</p>}
              {notices?.length === 0 && (
                <p className="ov-empty">
                  Nothing yet. Work held for off-peak hours and scheduled sweeps report here when they start and when they land.
                </p>
              )}
              {notices?.map((n) => (
                <div key={n.id} className={`notice${n.read ? '' : ' unread'}`}>
                  <div className="hstack">
                    <span className={`notice-dot k-${n.kind}`} aria-hidden />
                    <span className="notice-title">{n.title}</span>
                    <div className="topbar-spacer" />
                    <span className="tiny faint">{ago(n.created_at)}</span>
                  </div>
                  {n.body && <div className="notice-body">{n.body}</div>}
                  {n.items.length > 0 && (
                    <details className="notice-items">
                      <summary>{n.items.length} item{n.items.length === 1 ? '' : 's'}</summary>
                      {n.items.map((it, i) => (
                        <button key={i} className={`notice-item s-${it.status}`} onClick={() => go(it.link)} disabled={!it.link}>
                          <span className="notice-item-label">{it.label}</span>
                          {it.status === 'error' && <span className="notice-bad">failed</span>}
                          {it.detail && it.status !== 'queued' && <span className="notice-item-detail">{it.detail}</span>}
                        </button>
                      ))}
                    </details>
                  )}
                </div>
              ))}
            </div>
          )}

          {tab === 'scheduled' && st && (
            <div className="inbox-list">
              <div className="sched-sweep">
                <div className="hstack">
                  <b>Off-peak sweep</b>
                  <span className="tiny faint">{EVERY_LABEL[sw?.every ?? 'off']}</span>
                  <div className="topbar-spacer" />
                  <button className="btn ghost tiny" onClick={() => { navigate('/settings?tab=automation'); setOpen(false) }}>
                    schedule…
                  </button>
                </div>
                <div className="tiny dim">
                  {sw?.running ? 'looking over the library now…'
                    : sw?.last ? `Last ${ago(sw.last.created_at)}: ${sw.last.detail || sw.last.status}` : 'Never run.'}
                  {sw && sw.every !== 'off' && sw.next_at && !sw.running
                    ? ` Next: ${Date.parse(sw.next_at) <= Date.now() ? 'at the next off-peak hour' : clockAt(sw.next_at)}.` : ''}
                </div>
                <div className="hstack" style={{ marginTop: 6, gap: 6 }}>
                  <button className="btn tiny" disabled={sw?.running} onClick={() => void act(api.sweep(true))}
                    title="Find what is behind — maps the library has outgrown, never-read papers if switched on — and only count it">Check what is behind</button>
                  <button className="btn tiny" disabled={sw?.running} onClick={() => void act(api.sweep(false))}
                    title="Find what is behind and queue it for off-peak hours">Sweep now</button>
                </div>
              </div>

              {groups.size === 0 && <p className="ov-empty">Nothing is waiting for off-peak hours.</p>}
              {[...groups.entries()].map(([at, js]) => (
                <div key={at} className="sched-group">
                  <div className="sched-when">
                    starts {clockAt(at)} · {js.length} job{js.length === 1 ? '' : 's'}
                  </div>
                  {js.map((j) => (
                    <div key={j.id} className="job job-queued">
                      <div className="hstack">
                        <span className="job-dot queued" aria-hidden />
                        <button className="job-title link-btn" title={j.label} onClick={() => j.paper_id && go(`/paper/${j.paper_id}`)}>
                          {j.label || j.kind}
                        </button>
                        <div className="topbar-spacer" />
                        <button className="btn tiny" onClick={() => void act(api.runJobNow(j.id))}
                          title="Run it now, at peak price">now</button>
                        <button className="icon-btn job-dismiss" aria-label="Cancel" title="Cancel — nothing has been spent on it"
                          onClick={() => void act(api.cancelJob(j.id))}>×</button>
                      </div>
                    </div>
                  ))}
                </div>
              ))}
              {groups.size > 0 && (
                <div className="hstack" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn ghost tiny" onClick={() => void act(api.runHeldNow())}>Run all now</button>
                </div>
              )}

              <label className="sched-pref">
                <span>At peak hours, when I start costly work</span>
                <select className="input tiny" value={pref} onChange={(e) => {
                  const v = e.target.value as PeakPref
                  setPeakPref(v)
                  setPref(v)
                }}>
                  <option value="ask">ask me</option>
                  <option value="offpeak">wait for off-peak</option>
                  <option value="now">run now</option>
                </select>
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** The question put when you start costly work at peak hours. */
export function PeakAsk() {
  const q = usePeakQuestion()
  const [remember, setRemember] = useState(false)
  useEffect(() => setRemember(false), [q])
  useEffect(() => {
    if (!q) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && q.answer(null)
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [q])
  if (!q) return null
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && q.answer(null)}>
      <div className="modal peak-ask" role="dialog" aria-label="Peak hours">
        <div className="modal-body">
          <p className="peak-ask-lead"><b>{q.what}</b> — it is DeepSeek&rsquo;s peak hours, at double the price.</p>
          <p className="tiny dim">Half price from {clockAt(q.until)}. Waiting puts it in the inbox under Scheduled; it starts on its own, and you can run it from there any time.</p>
          <label className="check tiny" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>always do this, don&rsquo;t ask (change it in the inbox)</span>
          </label>
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={() => q.answer(null)}>Cancel</button>
          <div className="topbar-spacer" />
          <button className="btn" onClick={() => q.answer('now', remember)}>Run now</button>
          <button className="btn primary" autoFocus onClick={() => q.answer('offpeak', remember)}>
            Wait — {clockAt(q.until)}
          </button>
        </div>
      </div>
    </div>
  )
}


/**
 * Peak or off-peak, on the top bar of every page: what the next model call
 * costs. Asked of the server once a minute — it knows the holidays and which
 * provider is in use — and shown only for a provider that prices by the hour.
 */
export function PeakChip() {
  const [st, setSt] = useState<Pick<OffpeakState, 'peak' | 'offpeak_at' | 'peak_at' | 'priced'> | null>(null)
  useEffect(() => {
    let live = true
    const load = () => api.offpeak().then((o) => live && setSt(o)).catch(() => null)
    void load()
    const t = window.setInterval(load, 60_000)
    return () => {
      live = false
      window.clearInterval(t)
    }
  }, [])
  if (!st?.priced) return null
  return (
    <span className={`peak-chip${st.peak ? ' peak' : ''}`}
      title={st.peak
        ? `DeepSeek peak hours: double price until ${clockAt(st.offpeak_at)}. Automatic work waits; costly work you start asks first.`
        : `DeepSeek off-peak: half price${st.peak_at ? ` until ${clockAt(st.peak_at)}` : ''}. Peak (double price) is weekdays 09–12 and 14–18 Beijing time (01–04 and 06–10 UTC); weekends and Chinese holidays are off-peak all day.`}>
      <i aria-hidden />
      {st.peak ? `peak · half price from ${clockAt(st.offpeak_at)}` : `half price${st.peak_at ? ` until ${clockAt(st.peak_at)}` : ''}`}
    </span>
  )
}
