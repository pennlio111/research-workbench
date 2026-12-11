import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Standing } from '../types'
import { Spinner } from './ui'

/**
 * A paper's standing — what the field says about it before you have read it.
 *
 * Venue, labs, citations and well-known authors, read off OpenAlex. A prior,
 * not a verdict: a low score on a fresh preprint means "nobody has weighed in
 * yet" as often as it means "weak", and the card says what each part is so the
 * reader can tell which.
 */

const TIER_LABEL: Record<Standing['tier'], string> = {
  strong: 'Strong signal',
  solid: 'Solid signal',
  some: 'Some signal',
  little: 'Little signal yet',
}
const TIER_BARS: Record<Standing['tier'], number> = { strong: 4, solid: 3, some: 2, little: 1 }

export function citations(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

/** The one-line why, for a hover. */
export function standingWhy(s: Standing): string {
  return [
    `${TIER_LABEL[s.tier]} · ${s.score}`,
    s.venue && `venue: ${s.venue}`,
    s.labs.length > 0 && `labs: ${s.labs.join(', ')}${s.labs_via === 'authors' ? ' (authors’ current affiliation)' : ''}`,
    `${s.citations.toLocaleString()} citations`,
    s.notable.length > 0 && `known authors: ${s.notable.map((a) => `${a.name} (h ${a.h_index})`).join(', ')}`,
    !s.found && s.fetched_at && 'not on OpenAlex yet',
  ]
    .filter(Boolean)
    .join('\n')
}

/** For a table row: a four-step meter, then the venue and every top lab —
 *  wrapping inside the cell rather than keeping only the first. With neither,
 *  the citation count stands in. */
export function StandingCell({ s }: { s?: Standing | null }) {
  if (!s) return <span className="faint tiny" title="not looked up yet">·</span>
  const labs = s.labs.filter((l) => l && l !== s.venue)
  const cited = !s.venue && labs.length === 0 && s.citations >= 50 ? `${citations(s.citations)} cited` : ''
  return (
    <span className={`standing-cell tier-${s.tier}`} title={standingWhy(s)}>
      <span className="standing-bars" aria-label={TIER_LABEL[s.tier]}>
        {[0, 1, 2, 3].map((i) => (
          <i key={i} className={i < TIER_BARS[s.tier] ? 'on' : ''} />
        ))}
      </span>
      {(s.venue || labs.length > 0 || cited) && (
        <span className="standing-lead">
          {s.venue && <span className="standing-venue">{s.venue}</span>}
          {labs.map((l) => (
            <span key={l} className="standing-lab">{l}</span>
          ))}
          {cited && <span>{cited}</span>}
        </span>
      )}
    </span>
  )
}

/** For the details panel and the reader: every part, and where it came from. */
export function StandingCard({ paperId, compact = false }: { paperId: string; compact?: boolean }) {
  const [s, setS] = useState<Standing | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(true)
  /* In the reader it is one line until asked: the signal is a glance, and the
     panel's room belongs to the paper. The choice is kept across papers. */
  const [open, setOpen] = useState(() => !compact || localStorage.getItem('workbench.standing.open') === '1')
  const flip = () =>
    setOpen((o) => {
      try {
        localStorage.setItem('workbench.standing.open', o ? '0' : '1')
      } catch {
        /* not worth failing over */
      }
      return !o
    })

  const load = (refresh = false) => {
    setBusy(true)
    api
      .standing(paperId, refresh)
      .then((r) => {
        setS(r.standing)
        setErr(r.error)
      })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setBusy(false))
  }
  useEffect(() => {
    setS(null)
    setErr('')
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paperId])

  // Nothing to show — not looked up yet, or OpenAlex out of quota: one quiet
  // line with a retry, never a card holding only an apology.
  if (compact && !s && !busy) {
    const quota = /quota|busy/i.test(err)
    return (
      <div className="standing-line empty" title={err || 'OpenAlex has nothing on this paper yet'}>
        <span className="standing-line-head">Standing</span>
        <span className="standing-line-rest">
          {quota ? 'OpenAlex and Semantic Scholar busy — try ↻ later' : err ? 'unavailable' : 'not listed on OpenAlex or Semantic Scholar yet'}
        </span>
        <button className="btn ghost tiny" onClick={() => load(true)} title="Look it up again">↻</button>
      </div>
    )
  }

  if (compact && !open) {
    return (
      <button className="standing-line" onClick={flip} aria-expanded={false} title="Show where the standing comes from">
        <span className="standing-line-head">Standing</span>
        {s ? (
          <>
            <StandingCell s={s} />
            <span className={`standing-tier tier-${s.tier}`}>{TIER_LABEL[s.tier]}</span>
            <span className="standing-line-rest">
              {[s.published ? whenOut(s.published).replace(/^\d+ /, '') : '', s.venue ? '' : s.venue_name, s.citations ? `${s.citations.toLocaleString()} cites` : '', s.labs.slice(0, 2).join(', ')]
                .filter(Boolean).join(' · ')}
            </span>
          </>
        ) : (
          <span className="standing-line-rest">{busy ? '…' : err ? 'unavailable' : 'unknown'}</span>
        )}
        <span className="standing-line-fold" aria-hidden>▸</span>
      </button>
    )
  }

  return (
    <div className={`card standing-card${compact ? ' compact' : ''}`}>
      <div className="card-head">
        {compact ? (
          <button className="card-title standing-fold" onClick={flip} aria-expanded title="Fold it to one line">
            ▾ Standing
          </button>
        ) : (
          <span className="card-title">Standing</span>
        )}
        {s && <StandingCell s={s} />}
        <span style={{ flex: 1 }} />
        {busy ? (
          <Spinner />
        ) : (
          <button className="btn ghost tiny" onClick={() => load(true)} title="look it up on OpenAlex again">
            refresh
          </button>
        )}
      </div>
      {s ? (
        <>
          <div className={`standing-tier tier-${s.tier}`}>
            {TIER_LABEL[s.tier]}
            <span className="faint"> · {s.score} of 12.5</span>
          </div>
          <dl className="kv">
            {s.published && (
              <>
                <dt>Published</dt>
                <dd>
                  {whenOut(s.published)}
                  <span className="faint tiny"> · {ago(s.published)}</span>
                </dd>
              </>
            )}
            <dt>Venue</dt>
            <dd>
              {s.venue ? <b>{s.venue}</b> : <span className="faint">not a top venue{s.venue_name ? '' : ' (preprint)'}</span>}
              {s.venue_name && s.venue_name !== s.venue && <span className="faint tiny"> · {s.venue_name}</span>}
            </dd>
            <dt>Labs</dt>
            <dd>
              {s.labs.length ? s.labs.join(', ') : <span className="faint">none of the top labs</span>}
              {s.labs_via === 'authors' && (
                <span className="faint tiny" title="The paper's record carries no affiliations, so these are where its authors are now">
                  {' '}
                  · via authors
                </span>
              )}
            </dd>
            <dt>Citations</dt>
            <dd>{s.citations.toLocaleString()}</dd>
            <dt>Known authors</dt>
            <dd>
              {s.notable.length ? (
                s.notable.map((a, i) => (
                  <span key={a.name}>
                    {i > 0 && ', '}
                    {a.name} <span className="faint tiny">h{a.h_index}</span>
                  </span>
                ))
              ) : s.top_authors.length ? (
                <span className="faint">
                  none widely cited · most: {s.top_authors[0].name} h{s.top_authors[0].h_index}
                </span>
              ) : (
                <span className="faint">unknown</span>
              )}
            </dd>
          </dl>
          {!s.found && s.fetched_at && (
            <div className="faint tiny" style={{ marginTop: 6 }}>
              OpenAlex does not list this paper yet — new preprints take a few days.
            </div>
          )}
        </>
      ) : (
        !busy && <div className="faint tiny">{err ? '' : 'Nothing known about it yet.'}</div>
      )}
      {err && <div className="faint tiny" style={{ marginTop: 6 }}>{err}</div>}
      {s?.source === 'semantic_scholar' && (
        <div className="faint tiny" style={{ marginTop: 6 }}>
          From Semantic Scholar, standing in while OpenAlex could not answer — labs fill in when it is asked again.
        </div>
      )}
      {!compact && s && s.source !== 'semantic_scholar' && (
        <div className="faint tiny" style={{ marginTop: 6 }}>
          From OpenAlex. A prior, not a verdict: new work scores low until the field catches up.
        </div>
      )}
    </div>
  )
}


const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2025-03-04" → "4 Mar 2025"; "2025-03" → "Mar 2025"; "2025" → "2025". */
function whenOut(d: string): string {
  const [y, m, day] = d.split('-')
  if (!m) return y
  const mon = MONTHS[Number(m) - 1] ?? ''
  return day ? `${Number(day)} ${mon} ${y}` : `${mon} ${y}`
}

/** How long ago, to the month: "1 yr 8 mo ago", "5 mo ago", "this month". */
function ago(d: string): string {
  const [y, m] = d.split('-').map(Number)
  const now = new Date()
  if (!m) {
    const yrs = now.getFullYear() - y
    return yrs <= 0 ? 'this year' : `${yrs} yr${yrs > 1 ? 's' : ''} ago`
  }
  const months = (now.getFullYear() - y) * 12 + (now.getMonth() + 1 - m)
  if (months <= 0) return 'this month'
  const yrs = Math.floor(months / 12)
  const mo = months % 12
  return `${yrs ? `${yrs} yr${yrs > 1 ? 's' : ''} ` : ''}${mo ? `${mo} mo ` : ''}ago`
}
