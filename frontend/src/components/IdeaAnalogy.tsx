import type { IdeaAnalogy as Analogy } from '../types'
import { Spinner } from './ui'
import { shortTitle } from './time'

/**
 * How an idea was reached, drawn as the analogy it is.
 *
 * After Hofstadter's *Analogy as the Core of Cognition*: an idea taken from a
 * paper is the paper's situation seen as the project's. So the picture has
 * the same parts the argument does — the source on the left, this project on
 * the right, the essence the two share where their lines meet, the
 * correspondences that make the analogy work one row each, and what slips
 * (does not carry over) at the foot, where a weak analogy shows itself.
 */

const MOVE_LABEL: Record<Analogy['move'], { label: string; title: string }> = {
  transfer: { label: 'transfer', title: 'Same essence, carried into a new setting' },
  combine: { label: 'combine', title: 'Two sources’ essences joined' },
  invert: { label: 'invert', title: 'The opposite of what the source did' },
  extend: { label: 'extend', title: 'The source’s essence pushed past where it stopped' },
}

/** An idea made before analogies were recorded carries `{}`. */
export const hasAnalogy = (a: unknown): a is Analogy =>
  !!a && typeof a === 'object' && typeof (a as Analogy).essence === 'string' && (a as Analogy).essence !== ''

const short = (t: string) => shortTitle(t, 40)

export default function IdeaAnalogy({
  analogy,
  project,
  onOpenPaper,
}: {
  analogy: Analogy
  project: string
  onOpenPaper: (id: string) => void
}) {
  const move = MOVE_LABEL[analogy.move] ?? MOVE_LABEL.transfer
  return (
    <section className="card analogy">
      <div className="card-head">
        <span className="card-title">How it was reached</span>
        <span className="chip dim analogy-move" title={move.title}>
          {move.label}
        </span>
        <span className="tiny faint analogy-cite" title="Hofstadter & Sander, Surfaces and Essences: Analogy as the Fuel and Fire of Thinking (2013); Hofstadter, Analogy as the Core of Cognition (2001)">
          by analogy
        </span>
      </div>

      <div className="analogy-ends">
        <div className="analogy-side source">
          <div className="analogy-side-label">In the paper</div>
          {analogy.sources.map((s) =>
            s.paper_id ? (
              <button key={s.title} className="analogy-paper" onClick={() => onOpenPaper(s.paper_id)} title={`Open ${s.title}`}>
                {short(s.title)} <span aria-hidden>↗</span>
              </button>
            ) : (
              <span key={s.title} className="analogy-paper off" title="not in your library">
                {short(s.title)}
              </span>
            ),
          )}
          {analogy.sources.map((s) => s.situation && <div key={`${s.title}-s`} className="analogy-situation">{s.situation}</div>)}
        </div>
        <div className="analogy-side target">
          <div className="analogy-side-label">Here</div>
          <span className="analogy-project">{project}</span>
          {analogy.target && <div className="analogy-situation">{analogy.target}</div>}
        </div>
      </div>

      {/* Two lines leave the two situations and meet at what they share. */}
      <svg className="analogy-funnel" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden>
        <path d="M25 0 C25 14, 50 10, 50 24" />
        <path d="M75 0 C75 14, 50 10, 50 24" />
      </svg>
      <div className="analogy-essence">
        <span className="analogy-essence-label">the shared essence</span>
        {analogy.essence}
      </div>

      {analogy.mapping.length > 0 && (
        <div className="analogy-map">
          <div className="analogy-map-head">
            <span>paper</span>
            <span />
            <span>here</span>
          </div>
          {analogy.mapping.map((m, i) => (
            <div key={i} className="analogy-row">
              <span className="analogy-term source">{m.from}</span>
              <svg className="analogy-link" viewBox="0 0 40 10" preserveAspectRatio="none" aria-hidden>
                <line x1="0" y1="5" x2="40" y2="5" />
                <circle cx="20" cy="5" r="2.2" />
              </svg>
              <span className="analogy-term target">{m.to}</span>
            </div>
          ))}
        </div>
      )}

      {analogy.slips && (
        <div className="analogy-slips">
          <span className="analogy-slips-label">What slips</span>
          {analogy.slips}
        </div>
      )}
    </section>
  )
}

/** For an idea made before ideas carried their analogy. */
export function TraceAnalogy({ busy, onTrace }: { busy: boolean; onTrace: () => void }) {
  return (
    <div className="analogy-missing">
      <span className="tiny faint">
        Made before ideas recorded how they were reached. Trace the analogy: which paper it borrows from,
        the essence they share, what maps to what, and what does not carry over.
      </span>
      <button className="btn tiny" onClick={onTrace} disabled={busy}>
        {busy ? <Spinner /> : 'Trace it'}
      </button>
    </div>
  )
}
