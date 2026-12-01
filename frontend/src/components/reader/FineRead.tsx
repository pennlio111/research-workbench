import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { FineRead } from '../../types'
import { Markdown, Spinner } from '../ui'
import { clockAt, whenToRun } from '../../offpeak'

/**
 * The fine read: the paper retold as a short story, in its own order.
 *
 * Section by section, as the paper is laid out, each paragraph boiled down to
 * the sentence that carries it, and written to be read start to end as one
 * argument. The paper's key concepts are in bold where they first appear.
 * Each heading leads to the page the section starts on.
 *
 * Made on request — one click, about half a minute in the background — and
 * kept with the paper, so it is written once.
 */
export default function FineReadPanel({ paperId, onJumpPage, onPages }: {
  paperId: string
  /** Zero-based page. */
  onJumpPage: (page: number) => void
  /** Read it on pages in the reader — zoom, highlights, comments. Absent
   *  when it is already on the pages. */
  onPages?: () => void
}) {
  const [read, setRead] = useState<FineRead | null | undefined>(undefined)
  const [head, setHead] = useState<{ title: string; authors: string; venue: string } | null>(null)
  /** The job asked for from here, until it lands. */
  const [waiting, setWaiting] = useState('')

  const load = useCallback(async () => {
    const r = await api.fineRead(paperId).catch(() => null)
    setRead(r?.fine_read ?? null)
    setHead(r?.paper ?? null)
  }, [paperId])
  useEffect(() => {
    setRead(undefined)
    void load()
  }, [load])

  const jobs = useStore((s) => s.jobs)
  const job = useMemo(() => jobs.find((j) => j.kind === 'fine_read' && j.paper_id === paperId) ?? null, [jobs, paperId])
  const busy = !!waiting || (job?.status === 'queued' && !job.run_after) || job?.status === 'running'

  // A job that has finished — the one asked for here, or one already running
  // when the panel opened: show what it wrote. A failure is announced by the
  // activity feed.
  const seen = useRef<string | null>(null)
  useEffect(() => {
    if (!job) return
    const done = job.status !== 'queued' && job.status !== 'running'
    if (seen.current === null) seen.current = done ? job.id : '' // finished before we looked: nothing to land
    if (!done || seen.current === job.id) return
    if (waiting && job.id !== waiting) return
    seen.current = job.id
    setWaiting('')
    void load()
  }, [job, waiting, load])

  const held = job?.status === 'queued' && job.run_after ? job.run_after : ''
  const run = async (now = false) => {
    const when = now ? 'now' : await whenToRun('Fine read')
    if (!when) return
    setWaiting('…')
    const r = await withToast(api.makeFineRead(paperId, { offpeak: when === 'offpeak' }),
      when === 'offpeak' ? 'Fine read scheduled for off-peak hours — see the inbox' : 'Fine read under way — about half a minute')
    if (!r || r.held_until) setWaiting('')
    else setWaiting(r.job_id || job?.id || '…')
    void useStore.getState().refreshJobs()
  }

  if (read === undefined) return <div className="fine-read"><Spinner label="opening" /></div>

  if (!read) {
    return (
      <div className="fine-read empty-fine">
        <p className="fine-lead">
          The paper retold as a short story, section by section in its own order — each paragraph boiled down
          to the sentence that carries it, in plain words, with its key concepts in bold.
        </p>
        {held && !busy ? (
          <button className="btn" onClick={() => void run(true)} title="Waiting for off-peak hours (half price). Click to run it now instead.">
            ◷ scheduled for {clockAt(held)} — run now
          </button>
        ) : (
          <button className="btn primary" disabled={busy} onClick={() => void run()}>
            {busy ? <Spinner label="reading the paper" /> : 'Fine read'}
          </button>
        )}
      </div>
    )
  }

  const date = new Date(read.created_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  const minutes = Math.max(1, Math.round(read.words / 220))
  // The abstract is typeset as one, apart; the rest are numbered sections.
  const abstract = read.sections.find((s) => /^abstract$/i.test(s.heading.trim()))
  const rest = read.sections.filter((s) => s !== abstract)
  const split = (h: string) => {
    const m = /^((?:[A-Z]|\d+)(?:\.\d+)*\.?)\s+(.+)$/.exec(h.trim())
    return m ? [m[1].replace(/\.$/, ''), m[2]] : ['', h.trim()]
  }
  const pageRef = (page: number) => page > 0 && (
    <button className="fp-page" title={`Go to page ${page} of the paper`} onClick={() => onJumpPage(page - 1)}>p.{page}</button>
  )

  return (
    <div className="fine-read">
      <div className="fine-bar">
        <span className="fine-meta">{read.words.toLocaleString()} words · {minutes} min · {read.model}</span>
        <div className="topbar-spacer" />
        {onPages && (
          <button className="btn tiny" onClick={onPages}
            title="Read it on pages, as a paper: zoom, highlight, comment and cite concepts as on the original. Its marks are kept with the fine read.">
            ⤢ read on pages
          </button>
        )}
        <a className="btn ghost tiny" href={api.fineReadPdfUrl(paperId)} target="_blank" rel="noreferrer"
          title="Typeset as a short paper (LaTeX when installed) and kept beside the paper's PDF — opens in a new tab">
          ⇩ PDF
        </a>
        <button className="btn ghost tiny" disabled={busy} onClick={() => void run()}
          title="Write it again, replacing this one">
          {busy ? <Spinner label="rewriting" /> : '↻ again'}
        </button>
      </div>
      <article className="fp-sheet" lang="en">
        <header className="fp-title">
          <h1>{head?.title || 'Fine read'}</h1>
          {head?.authors && <div className="fp-authors">{head.authors}</div>}
          {head?.venue && <div className="fp-venue">{head.venue}</div>}
          <div className="fp-note">A fine read — the paper retold in its own order · {date}</div>
        </header>
        {abstract?.text && (
          <section className="fp-abstract">
            <h2>Abstract {pageRef(abstract.page)}</h2>
            <Markdown>{abstract.text}</Markdown>
          </section>
        )}
        {rest.map((s, i) => {
          const [num, name] = split(s.heading)
          const H = s.level === 1 ? 'h2' : 'h3'
          return (
            <section key={i} className={`fp-sec l${s.level}`}>
              <H>
                {num && <span className="fp-num">{num}</span>}
                <span className="fp-name">{name}</span>
                {pageRef(s.page)}
              </H>
              {s.text && <div className="fp-text"><Markdown>{s.text}</Markdown></div>}
            </section>
          )
        })}
      </article>
    </div>
  )
}
