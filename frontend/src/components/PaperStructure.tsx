import { useState } from 'react'
import { PART, type PaperPart } from './paperParts'

/**
 * A paper in the app's six parts — motivation, hypothesis, problem, method,
 * results, limitations — one line each, the details a click away.
 *
 * The same parts, in the same order and colours, as the reader's AI read and a
 * Studio card, so a paper looks like itself wherever it is opened.
 */
export default function PaperStructure({ parts, title = 'The paper in six parts' }: { parts: PaperPart[]; title?: string }) {
  const [open, setOpen] = useState<string | null>(null)
  const known = parts.filter((p) => p.headline)
  if (!known.length) return null
  const fromParse = known.some((p) => p.source === 'parse')
  return (
    <div className="card paper-parts">
      <div className="card-head">
        <span className="card-title">{title}</span>
        {fromParse && <span className="tiny faint" title="Parts the AI read has not written yet are filled from the parse">part parse</span>}
      </div>
      {parts.map((p) => {
        const spec = PART[p.key]
        const more = p.points.length > 0
        return (
          <div key={p.key} className={`paper-part${p.headline ? '' : ' empty'}`} style={{ borderLeftColor: spec?.hue }}>
            <button
              type="button"
              className="paper-part-head"
              onClick={() => more && setOpen(open === p.key ? null : p.key)}
              aria-expanded={more ? open === p.key : undefined}
              title={spec?.hint}
            >
              <span className="paper-part-label">{spec?.label ?? p.label}</span>
              <span className="paper-part-text">{p.headline || '—'}</span>
              {more && <span className="paper-part-more">{open === p.key ? '−' : `+${p.points.length}`}</span>}
            </button>
            {open === p.key && (
              <ul className="bullets">{p.points.map((x, i) => <li key={i}>{x}</li>)}</ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
