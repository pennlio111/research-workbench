/**
 * A note's link, as a sentence: what the note is to the thing it links.
 */

import { Link } from 'react-router-dom'
import type { Anchor, TargetKind } from '../../types'
import { forward, TARGET_NOUN } from './AnchorPicker'

/**
 * One claim, as a sentence you can read out loud.
 *
 * The subject is always drawn. This used to render as
 * `[PAPER] generalises [Paper A]`, which the eye parses left to right —
 * so the category badge sat exactly where the subject belongs and the real
 * subject appeared nowhere on the line. For a symmetric-looking verb that
 * merely read oddly. For a directional one it said the opposite of what was
 * meant, and there was no way to tell.
 *
 * So the line is subject, predicate, object, in that order, and the category
 * is demoted to a tag *after* the name it describes — where it is a fact about
 * the thing, not the thing doing the generalising.
 */
export function AnchorLine({
  a,
  subject = 'This',
  onDrop,
}: {
  a: Anchor
  /** What the sentence is about when the claim has no subject of its own —
   *  "This insight", "This metaphor". */
  subject?: string
  onDrop?: () => void
}) {
  const end = (kind: TargetKind, id: string, label: string) => {
    const noun = TARGET_NOUN[kind] ?? kind
    const name = (
      <>
        <b className={`anchor-name ${kind}`}>{label || '—'}</b>
        {noun && <span className="anchor-kind">{noun}</span>}
      </>
    )
    if (kind === 'paper' && id) return <Link className="anchor-end" to={`/paper/${id}`}>{name}</Link>
    if (kind === 'thought' && id) return <Link className="anchor-end" to={`/notebook?t=${id}`}>{name}</Link>
    return <span className="anchor-end">{name}</span>
  }

  const named = Boolean(a.from_kind)

  return (
    <div
      className={`anchor-line${
        a.target_kind === 'outside' || a.from_kind === 'outside' ? ' outside' : ''
      }`}
    >
      <p className="anchor-claim">
        {named ? (
          end(a.from_kind as TargetKind, a.from_id, a.from_label)
        ) : (
          <span className="anchor-subject">{subject}</span>
        )}{' '}
        <span className="rel">{forward(a.relation)}</span>{' '}
        {end(a.target_kind, a.target_id, a.label)}
      </p>
      {a.why && <p className="anchor-why">{a.why}</p>}
      {onDrop && (
        <button className="anchor-x" onClick={onDrop} aria-label="untie">✕</button>
      )}
    </div>
  )
}
