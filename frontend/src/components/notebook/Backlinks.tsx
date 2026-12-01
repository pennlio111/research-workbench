/**
 * What you made of this, wherever "this" is.
 *
 * The reason to put this on a paper rather than only in the notebook: six
 * months later you will not remember that you wrote anything. You will open
 * the paper, because the paper is the thing you can name. Whatever you worked
 * out about it has to be waiting there, or it may as well not exist — a note
 * you have to remember having written is not a note, it is a bet.
 */

import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../api'
import type { Backlink, TargetKind } from '../../types'
import { forward, inverse, TARGET_NOUN } from './AnchorPicker'

export default function Backlinks({
  kind,
  id = '',
  label = '',
  onWrite,
}: {
  kind: TargetKind
  id?: string
  label?: string
  onWrite?: () => void
}) {
  const [found, setFound] = useState<Backlink[] | null>(null)

  useEffect(() => {
    let alive = true
    setFound(null)
    api
      .backlinks(kind, id, label)
      .then((r) => alive && setFound(r.thoughts))
      .catch(() => alive && setFound([]))
    return () => {
      alive = false
    }
  }, [kind, id, label])

  if (found === null) return null

  return (
    <div className="backlinks">
      <div className="card-head">
        <span className="card-title">What you made of it</span>
        <div className="topbar-spacer" />
        {onWrite && (
          <button className="btn ghost tiny" onClick={onWrite}>＋ write one</button>
        )}
      </div>

      {found.length === 0 ? (
        <p className="hint">
          Nothing yet. Opening the reader and pressing <b>⇧T</b> on a passage starts one with the
          quote already in it.
        </p>
      ) : (
        <div className="backlink-list">
          {found.map((t) => (
            <Link key={t.id} className="backlink" to={`/notebook?t=${t.id}`}>
              <span className="backlink-title">{t.title || 'untitled'}</span>
              {/*
                Read from where you are standing. Found as the claim's object,
                the sentence has to be inverted — "X is a wider case of this" —
                or the page states the opposite of what was written. Found as
                its subject it reads forwards, and the far end gets named,
                because it is no longer the thing you are looking at.
              */}
              <span className="backlink-rel">
                {t.side === 'object' ? (
                  <>
                    {t.via.from_kind ? <b>{t.via.from_label}</b> : 'this note'}{' '}
                    {inverse(t.via.relation)}
                  </>
                ) : (
                  <>
                    {forward(t.via.relation)} <b>{t.via.label}</b>{' '}
                    <span className="anchor-kind">{TARGET_NOUN[t.via.target_kind]}</span>
                  </>
                )}
              </span>
              {t.via.why && <span className="backlink-why">{t.via.why}</span>}
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
