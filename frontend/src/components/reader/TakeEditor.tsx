import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Annotation } from '../../types'
import { Markdown, useEscape } from '../ui'
import { api } from '../../api'
import { useStore } from '../../store'
import ChipEditor, { type ChipEditorHandle } from '../ChipEditor'
import { CHALLENGE_STATES, CLAIM_STATES, MARK, markIdOf, notesToText, parseTake, signClass, textToNotes, writeTake, withClaims, fullText, type Row, type Take } from './take'
import TakeNotes from './TakeNotes'

/**
 * Writing your take on a paper: a form of its defined elements, not a page of
 * Markdown to keep in shape by hand.
 *
 * Your notes first, in one box: a bullet per line, started with + good
 * (green), = so-so (yellow) or - not good (red), each line coloured as typed. Then each of the abstract's claims and challenges as a
 * card — its words in full, one click for how it came out, and a box for why.
 * @ works in every box, and citations show as pills. The whole can still be edited as raw Markdown, for the times a
 * form is in the way. Saved as the same Markdown note.
 */
export default function TakeEditor({ body, claims, onSave, onClose, paperId = '' }: {
  body: string
  /** The paper the take is on — context for ✦ tighten. */
  paperId?: string
  claims: Annotation[]
  onSave: (markdown: string) => Promise<boolean>
  onClose: () => void
}) {
  useEscape(onClose)
  const [take, setTake] = useState<Take>(() => withClaims(parseTake(body), claims))
  const [raw, setRaw] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  // The notes are typed as one text; they become bullets when saved.
  const [notes, setNotes] = useState(() => notesToText(take.notes))
  const first = useRef<ChipEditorHandle>(null)
  // ✦ tighten: each point rewritten by the app's model, the list's shape and
  // its + / = / - signs kept. Shown beside yours; taken only if you choose it.
  const [tight, setTight] = useState<{ text: string; model: string } | null>(null)
  const [tightening, setTightening] = useState(false)
  const tighten = async () => {
    if (!notes.trim() || tightening) return
    setTightening(true)
    setTight(null)
    try {
      setTight(await api.tightenLines(notes, paperId))
    } catch (e) {
      useStore.getState().toast(`Couldn’t rewrite it: ${e instanceof Error ? e.message : e}`, 'err')
    } finally {
      setTightening(false)
    }
  }
  useEffect(() => first.current?.focus(), [])
  const whole = (): Take => ({ ...take, notes: textToNotes(notes) })

  const byId = new Map(claims.map((m) => [m.id, m]))
  const said = (r: Row) => {
    const m = byId.get(markIdOf(r))
    return m ? fullText(m) : r.label.replace(/^@(Claim|Challenge|Compare):\s*/, '')
  }
  const setRow = (i: number, patch: Partial<Row>) => setTake((t) => ({ ...t, rows: t.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) }))
  const markdown = () => (raw ?? writeTake(whole()))

  const save = async () => {
    if (busy) return
    setBusy(true)
    const ok = await onSave(markdown())
    setBusy(false)
    if (ok) onClose()
  }

  // Raw ↔ form keeps one source: leaving raw reads the Markdown back in.
  const toRaw = () => setRaw(writeTake(whole()))
  const toForm = () => {
    if (raw !== null) {
      const t = withClaims(parseTake(raw), claims)
      setTake(t)
      setNotes(notesToText(t.notes))
    }
    setRaw(null)
  }

  const keys = (e: React.KeyboardEvent) => {
    e.stopPropagation()
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      void save()
    }
  }

  const claimRows = take.rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'claim')
  const challengeRows = take.rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'challenge')
  const compareRows = take.rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'compare')
  /**
   * Each claim, challenge and comparison is one row of a review form: what
   * was said on the left with its verdict under it, your answer on the right
   * at full width. Rows line up down the page, so the answers read as one
   * column instead of boxes scattered across a grid of uneven cards.
   */
  const answer = (value: string, placeholder: string, onChange: (v: string) => void) => (
    preview ? (
      value.trim() ? <div className="te-preview small"><Markdown>{value}</Markdown></div> : <span className="faint">—</span>
    ) : (
      <ChipEditor className="textarea te-box small" value={value} placeholder={placeholder} onChange={onChange} onKeyDown={keys} />
    )
  )
  /** A comparison: the note and the other paper on the left; similar and different side by side. */
  const compareCard = (r: Row, i: number, n: number) => (
    <div key={r.href} className="te-claim compare">
      <div className="te-q">
        <div className="te-claim-text"><span className="te-n">{n}</span>{said(r)}{r.gone && <span className="claim-gone"> · no longer on the paper</span>}</div>
        {r.versus && <a className="chip-ref compare-vs" href={r.versus.href} target="_blank" rel="noreferrer">⇄ {r.versus.title}</a>}
      </div>
      <div className="te-a two">
        <div>
          <label className="compare-k sim">≈ Similar</label>
          {answer(r.similar ?? '', 'what the two share… (@ to cite)', (similar) => setRow(i, { similar }))}
        </div>
        <div>
          <label className="compare-k dif">≠ Different</label>
          {answer(r.different ?? '', 'where they part… (@ to cite)', (different) => setRow(i, { different }))}
        </div>
      </div>
    </div>
  )
  const card = (r: Row, i: number, n: number) => (
    <div key={r.href} className={`te-claim ${r.kind} ${r.status || 'open'}`}>
      <div className="te-q">
        <div className="te-claim-text"><span className="te-n">{n}</span>{said(r)}{r.gone && <span className="claim-gone"> · no longer on the paper</span>}</div>
        <div className="te-claim-acts">
          {(r.kind === 'claim' ? CLAIM_STATES : CHALLENGE_STATES).map((st) => (
            <button key={st} type="button" className={`claim-st ${st}${r.status === st ? ' on' : ''}`}
              onClick={() => setRow(i, { status: r.status === st ? '' : st })}>{MARK[st]}</button>
          ))}
        </div>
      </div>
      <div className="te-a">
        {answer(r.text, r.kind === 'claim' ? 'because… (Markdown, @ to cite)' : 'my answer… (Markdown, @ to cite)', (text) => setRow(i, { text }))}
      </div>
    </div>
  )

  return createPortal(
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal take-editor" role="dialog" aria-label="Your take">
        <div className="modal-head">
          <span className="take-eyebrow">Your take</span>
          <span className="te-title">{take.title.replace(/^Verdict —\s*/, '')}</span>
          <div className="topbar-spacer" />
          {raw === null && (
            <button className={`btn ghost tiny${preview ? ' on' : ''}`} onClick={() => setPreview((v) => !v)}>
              {preview ? '✎ edit' : '◧ preview'}
            </button>
          )}
          <button className="btn ghost tiny" onClick={() => (raw === null ? toRaw() : toForm())}
            title="Edit the whole take as the Markdown it is saved as">
            {raw === null ? 'raw Markdown' : 'back to the form'}
          </button>
          <button className="btn ghost tiny" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="modal-body te-body">
          {raw !== null ? (
            <textarea className="textarea te-raw" value={raw} onChange={(e) => setRaw(e.target.value)} onKeyDown={keys} />
          ) : (
            <>
              <section className="te-section">
                <h4>Notes <span className="te-hint">a line per point, started with + good, = so-so or - not good · @ to cite</span></h4>
                {preview ? (
                  textToNotes(notes).length ? <TakeNotes notes={textToNotes(notes)} /> : <span className="faint">—</span>
                ) : (
                  <ChipEditor ref={first} className="textarea te-box te-notes-box" value={notes} onChange={setNotes} onKeyDown={keys}
                    lineClass={signClass} placeholder={'+ what is good about it\n= what is so-so\n- what is not good'} />
                )}
                {!preview && (
                  <div className="te-tighten">
                    <button className="pop-tighten" onMouseDown={(e) => e.preventDefault()} onClick={() => void tighten()}
                      disabled={tightening || !notes.trim()}
                      title="Rewrite each point with the app's model: tighter, typos fixed — same points, same order, same + / = / - signs. You choose whether to use it.">
                      {tightening ? 'rewriting…' : '✦ tighten'}
                    </button>
                  </div>
                )}
                {tight && !preview && (
                  <div className="pop-tight te-tight">
                    <TakeNotes notes={textToNotes(tight.text)} />
                    <div className="pop-tight-acts">
                      <button className="btn tiny" onClick={() => { setNotes(tight.text); setTight(null) }}>use it</button>
                      <button className="btn ghost tiny" onClick={() => setTight(null)}>keep mine</button>
                      <span className="faint tiny">{tight.model}</span>
                    </div>
                  </div>
                )}
              </section>
              {claimRows.length > 0 && (
                <section className="te-section">
                  <h4>Does it hold? <span className="te-hint">{claimRows.filter((x) => x.r.status).length} of {claimRows.length} judged</span></h4>
                  <div className="te-grid">{claimRows.map(({ r, i }, k) => card(r, i, k + 1))}</div>
                </section>
              )}
              {challengeRows.length > 0 && (
                <section className="te-section">
                  <h4>Does it survive the challenges? <span className="te-hint">{challengeRows.filter((x) => x.r.status).length} of {challengeRows.length} judged</span></h4>
                  <div className="te-grid">{challengeRows.map(({ r, i }, k) => card(r, i, k + 1))}</div>
                </section>
              )}
              {compareRows.length > 0 && (
                <section className="te-section">
                  <h4>How does it compare? <span className="te-hint">{compareRows.filter((x) => x.r.similar?.trim() || x.r.different?.trim()).length} of {compareRows.length} answered · what is similar, what is different</span></h4>
                  <div className="te-grid">{compareRows.map(({ r, i }, k) => compareCard(r, i, k + 1))}</div>
                </section>
              )}
            </>
          )}
        </div>

        <div className="modal-foot">
          <span className="tiny faint">⌘⏎ save · Esc close</span>
          <div className="topbar-spacer" />
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={() => void save()} disabled={busy}>{busy ? 'saving…' : 'Save take'}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
