import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import { openSplit } from '../../desk'
import { useStore, withToast } from '../../store'
import type { Annotation, Thought } from '../../types'
import ChipEditor, { type ChipEditorHandle } from '../ChipEditor'
import { Markdown } from '../ui'
import TakeEditor from './TakeEditor'
import { announceTake } from './CoverStamp'
import TakeNotes from './TakeNotes'
export { TakeNotes }
import {
  CHALLENGE_STATES, CLAIM_STATES, MARK, emptyTake, fullText, markIdOf, parseTake, withClaims, writeTake,
  type Row, type Status, type Take,
} from './take'

/**
 * Your take on a paper: the one note that says what you believe now that you
 * have read it.
 *
 * Reading leaves two kinds of writing. The margin holds evidence — what a
 * passage says and what you thought right there. The take holds judgement:
 * whether the abstract's claims hold and the paper survives its challenges,
 * what it amounts to, where it is weak, what you will do with it. Each answer
 * cites its evidence with @, so judgement rests on the margin.
 *
 * It is a Notebook note tagged `verdict` and tied to the paper, kept as plain
 * Markdown (see take.ts); here it is read as a card, answered row by row in
 * place, and written in a form of its elements (TakeEditor).
 */

export const VERDICT_TAG = 'verdict'

/** The marks a note cites, by their ids. */
export function citedMarks(body: string): string[] {
  return [...new Set([...body.matchAll(/[?&]mark=([A-Za-z0-9_]+)/g)].map((m) => m[1]))]
}

export default function VerdictCard({ paperId, paperTitle, claims = [], tick = 0, projectId = '', writable = false, onCited }: {
  paperId: string
  paperTitle: string
  /** The AI read's Claim and Challenge notes on the abstract. */
  claims?: Annotation[]
  /** Bumped to look again. */
  tick?: number
  projectId?: string
  /** In the reader a paper with no take offers to write one; elsewhere it shows nothing. */
  writable?: boolean
  onCited?: (ids: string[]) => void
}) {
  const [verdict, setVerdict] = useState<Thought | null | undefined>(undefined)
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    let live = true
    setEditing(false)
    void api.thoughts({ target_kind: 'paper', target_id: paperId, tag: VERDICT_TAG, limit: 5 })
      .then((r) => live && setVerdict(r.thoughts[0] ?? null))
      .catch(() => live && setVerdict(null))
    return () => {
      live = false
    }
  }, [paperId, tick])

  const body = verdict?.body ?? ''
  // Asked from elsewhere (a take clicked in the notes list): open the editor.
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent).detail?.paperId === paperId) setEditing(true)
    }
    window.addEventListener('wb-edit-take', on)
    return () => window.removeEventListener('wb-edit-take', on)
  }, [paperId])
  // The stamp on the cover page follows the take.
  useEffect(() => {
    if (verdict !== undefined) announceTake(paperId, body, verdict?.updated_at || verdict?.created_at || '')
  }, [paperId, body, verdict])
  const cited = useMemo(() => citedMarks(body), [body])
  useEffect(() => {
    onCited?.(cited)
    return () => onCited?.([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cited.join(',')])

  if (verdict === undefined) return null

  /** Save the whole take: a new note the first time, an edit after. */
  const saveAll = async (markdown: string): Promise<boolean> => {
    const title = markdown.split('\n')[0].replace(/^#+\s*/, '').slice(0, 90)
    if (verdict) {
      const r = await withToast(api.editThought(verdict.id, { body: markdown, title }), 'Your take is saved')
      if (r) setVerdict(r)
      return !!r
    }
    const r = await withToast(api.writeThought({
      title, body: markdown, kind: 'synthesis', project_id: projectId, tags: [VERDICT_TAG],
      anchors: [{ target_kind: 'paper', target_id: paperId, label: paperTitle, relation: 'about', why: 'verdict' }],
    }), 'Your take is saved')
    if (r) setVerdict(r)
    return !!r
  }

  const editor = editing && (
    <TakeEditor paperId={paperId} body={verdict ? body : writeTake(emptyTake(paperTitle, claims))} claims={claims}
      onSave={saveAll} onClose={() => setEditing(false)} />
  )

  if (!verdict) {
    if (!writable) return null
    return (
      <div className="card verdict-card take empty">
        <div className="verdict-head">
          <span className="take-eyebrow">Your take</span>
          <span className="take-date">not written yet</span>
        </div>
        <button className="take-headline empty" onClick={() => setEditing(true)}
          title="Your notes, one point per bullet (+ good, = so-so, − not good), and whether each of the abstract's claims holds">
          Notes — + good · = so-so · − not good ✎
        </button>
        <p className="take-hint">
          Note what is good, so-so and not good{claims.length ? `, and judge the abstract’s ${claims.length} claims and challenges` : ''}. Cite anything on this paper with @.
        </p>
        {editor}
      </div>
    )
  }

  // Every claim and challenge on the paper, judged or still to judge — yours
  // included as soon as you mark one.
  const take = withClaims(parseTake(body), claims)
  const score = tally(take.rows)
  // Still to do: a claim or challenge not judged, a comparison not answered.
  const todo = (r: Row) => (r.kind === 'compare' ? !(r.similar?.trim() || r.different?.trim()) : !r.status)
  const open = take.rows.some(todo)
  const nCompare = take.rows.filter((r) => r.kind === 'compare').length

  // One row answered in place: the take is rewritten around it and saved.
  const saveRow = async (i: number, row: Row) => {
    const next: Take = { ...take, rows: take.rows.map((r, j) => (j === i ? row : r)) }
    const r = await api.editThought(verdict.id, { body: writeTake(next) }).catch(() => null)
    if (r) setVerdict(r)
    else useStore.getState().toast('Couldn’t save that answer', 'err')
  }

  return (
    <div className="card verdict-card take">
      <div className="verdict-head">
        <span className="take-eyebrow">Your take</span>
        <span className="take-date">{(verdict.updated_at || verdict.created_at).slice(0, 10)}</span>
        {cited.length > 0 && (
          <span className="take-date" title="The margin comments it cites are ringed on the page">· cites {cited.length}</span>
        )}
        <div className="topbar-spacer" />
        <button className="btn ghost tiny" onClick={() => openSplit(`/note/${verdict.id}`, `Your take — ${paperTitle}`)}
          title="Open the note beside the paper">↗</button>
        <button className="btn ghost tiny" onClick={() => setEditing(true)}>edit</button>
      </div>
      <Scoreline score={score} />
      {take.notes.length > 0 ? (
        <TakeNotes notes={take.notes} />
      ) : (
        <button className="take-headline empty" onClick={() => setEditing(true)}
          title="Your notes on the paper, one point per bullet: + good, = so-so, − not good">
          Notes — + good · = so-so · − not good ✎
        </button>
      )}
      {take.rows.length > 0 && (
        // Folded: the card is your + / = / − points; the claims, challenges
        // and comparisons are one click away, with what is left to do on the fold.
        <details className="take-board">
          <summary>Claims &amp; challenges {take.rows.length - nCompare}{nCompare ? ` · comparisons ${nCompare}` : ''}{open ? ` · ${take.rows.filter(todo).length} to do` : ''}</summary>
          <ClaimBoard rows={take.rows} claims={claims} onChange={(i, row) => void saveRow(i, row)} />
        </details>
      )}
      {editor}
    </div>
  )
}

// ---- the claims, answered one by one in place -----------------------------

function ClaimBoard({ rows, claims, onChange }: { rows: Row[]; claims: Annotation[]; onChange: (i: number, row: Row) => void }) {
  const byId = new Map(claims.map((m) => [m.id, m]))
  const said = (r: Row) => {
    const m = byId.get(markIdOf(r))
    return m ? fullText(m) : r.label.replace(/^@(Claim|Challenge|Compare):\s*/, '')
  }
  const whole = (r: Row): Row => {
    const m = byId.get(markIdOf(r))
    return m ? { ...r, label: `@${r.kind === 'challenge' ? 'Challenge' : r.kind === 'compare' ? 'Compare' : 'Claim'}: ${fullText(m)}` } : r
  }
  const asked = rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'claim')
  const challenges = rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'challenge')
  const compares = rows.map((r, i) => ({ r, i })).filter((x) => x.r.kind === 'compare')
  // One row open for answering at a time; the rest read as finished text.
  const [open, setOpen] = useState<number | null>(null)

  const row = (r: Row, i: number, choices: readonly Exclude<Status, ''>[], ask: string) => {
    if (open !== i) {
      return (
        <div key={r.href} className={`claim-line ${r.kind} ${r.status || 'open'}`} role="button" tabIndex={0}
          title="Click to answer" onClick={() => setOpen(i)}
          onKeyDown={(e) => e.key === 'Enter' && setOpen(i)}>
          <span className={`claim-chip ${r.status || 'open'}`}>{r.status ? MARK[r.status] : 'judge'}</span>
          <div className="claim-body">
            <span className="claim-text">{said(r)}</span>
            {r.gone && <span className="claim-gone" title="This claim was removed from the paper; your answer to it is kept">no longer on the paper</span>}
            {r.text.trim() && <div className="claim-reason"><Markdown>{r.text}</Markdown></div>}
          </div>
        </div>
      )
    }
    return (
      <div key={r.href} className={`claim-row ${r.kind} ${r.status || 'open'}`}>
        <a className="claim-cite" href={r.href} title="Go to it in the abstract">{said(r)}</a>
        {r.gone && <span className="claim-gone" title="This claim was removed from the paper; your answer to it is kept">no longer on the paper</span>}
        <div className="claim-acts">
          {choices.map((st) => (
            <button key={st} className={`claim-st ${st}${r.status === st ? ' on' : ''}`}
              onClick={() => onChange(i, { ...whole(r), status: r.status === st ? '' : st })}>
              {MARK[st]}
            </button>
          ))}
          <div className="topbar-spacer" />
          <button className="btn ghost tiny" onClick={() => setOpen(null)}>done</button>
        </div>
        <Reason value={r.text} placeholder={ask} autoFocus
          onSave={(t) => onChange(i, { ...whole(r), text: t })} onDone={() => setOpen(null)} />
      </div>
    )
  }

  return (
    <div className="claim-board">
      {asked.length > 0 && (
        <div className="claim-head micro">Does it hold? <span className="faint">{asked.filter((x) => x.r.status).length} of {asked.length}</span></div>
      )}
      {asked.map(({ r, i }) => row(r, i, CLAIM_STATES, 'because… (@ to cite a comment)'))}
      {challenges.length > 0 && (
        <div className="claim-head micro">Does it survive the challenges? <span className="faint">{challenges.filter((x) => x.r.status).length} of {challenges.length}</span></div>
      )}
      {challenges.map(({ r, i }) => row(r, i, CHALLENGE_STATES, 'my answer… (@ to cite a comment)'))}
      {compares.length > 0 && (
        <div className="claim-head micro">How it compares <span className="faint">{compares.filter((x) => x.r.similar?.trim() || x.r.different?.trim()).length} of {compares.length}</span></div>
      )}
      {compares.map(({ r, i }) => (
        <div key={r.href} className={`compare-row${open === i ? ' open' : ''}`}>
          <div className="compare-top">
            <a className="claim-cite" href={r.href} title="Go to it on the page">{said(r)}</a>
            {r.gone && <span className="claim-gone">no longer on the paper</span>}
          </div>
          {r.versus && (
            <a className="chip-ref compare-vs" href={r.versus.href} title={`Open ${r.versus.title}`}>⇄ {r.versus.title}</a>
          )}
          {open === i ? (
            <div className="compare-edit">
              <label className="compare-k sim">≈ Similar</label>
              <Reason value={r.similar ?? ''} placeholder="what the two share…" autoFocus
                onSave={(t) => onChange(i, { ...whole(r), similar: t })} />
              <label className="compare-k dif">≠ Different</label>
              <Reason value={r.different ?? ''} placeholder="where they part…"
                onSave={(t) => onChange(i, { ...whole(r), different: t })} onDone={() => setOpen(null)} />
              <div className="claim-acts"><div className="topbar-spacer" /><button className="btn ghost tiny" onClick={() => setOpen(null)}>done</button></div>
            </div>
          ) : (
            <div className="compare-read" role="button" tabIndex={0} title="Click to say what is similar and what differs"
              onClick={() => setOpen(i)} onKeyDown={(e) => e.key === 'Enter' && setOpen(i)}>
              <div className="compare-line sim"><b>≈</b>{r.similar?.trim() ? <Markdown>{r.similar}</Markdown> : <span className="faint">similar — ✎</span>}</div>
              <div className="compare-line dif"><b>≠</b>{r.different?.trim() ? <Markdown>{r.different}</Markdown> : <span className="faint">different — ✎</span>}</div>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/** A short answer, in place: takes @, saves when you leave it or press ⏎.
 *  For a long one, with Markdown, there is the editor. */
function Reason({ value, placeholder, onSave, autoFocus = false, onDone }: {
  value: string; placeholder: string; onSave: (text: string) => void; autoFocus?: boolean; onDone?: () => void
}) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const box = useRef<ChipEditorHandle>(null)
  useEffect(() => {
    if (autoFocus) box.current?.focus()
  }, [autoFocus])
  const commit = () => {
    const t = text.trim()
    if (t !== value.trim()) onSave(t)
  }
  return (
    <ChipEditor ref={box} className="claim-why" value={text} onChange={setText} placeholder={placeholder} onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation()
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Escape') {
          e.preventDefault()
          commit()
          onDone?.()
        }
      }} />
  )
}

// ---- the score ---------------------------------------------------------------

interface Score { holds: number; fails: number; halfway: number; claims: number; survives: number; partly: number; falls: number; challenges: number }

function tally(rows: Row[]): Score {
  const n = (st: Status, kind: Row['kind']) => rows.filter((r) => r.kind === kind && r.status === st).length
  return {
    holds: n('holds', 'claim'), fails: n('fails', 'claim'), halfway: n('partly', 'claim'), claims: rows.filter((r) => r.kind === 'claim').length,
    survives: n('survives', 'challenge'), partly: n('partly', 'challenge'), falls: n('falls', 'challenge'), challenges: rows.filter((r) => r.kind === 'challenge').length,
  }
}

/** The take at a glance: how the claims and the challenges came out. */
export function Scoreline({ score }: { score: Score }) {
  if (!score.claims && !score.challenges) return null
  const dots = (k: string, n: number, word: string) => n > 0 && <span key={k} className={`take-dot ${k}`}><i />{n} {word}</span>
  return (
    <div className="take-score">
      {score.claims > 0 && (
        <span className="take-group">
          <b>Claims</b>
          {dots('holds', score.holds, 'hold')}
          {dots('partly', score.halfway, 'partly')}
          {dots('fails', score.fails, 'don’t')}
          {score.holds + score.fails + score.halfway === 0 && <span className="faint">not judged</span>}
        </span>
      )}
      {score.challenges > 0 && (
        <span className="take-group">
          <b>Challenges</b>
          {dots('survives', score.survives, 'survived')}
          {dots('partly', score.partly, 'partly')}
          {dots('falls', score.falls, 'fell')}
          {score.survives + score.partly + score.falls === 0 && <span className="faint">not judged</span>}
        </span>
      )}
    </div>
  )
}

/**
 * Your verdict as one number out of 5: every claim you judged and every
 * challenge you put to it, a full point where it held or survived, half where
 * it partly did, none where it failed or fell. Null until something is judged.
 */
export function takeScore(body: string): { value: number; judged: number; says: string } | null {
  const s = tally(parseTake(body).rows)
  const judged = s.holds + s.halfway + s.fails + s.survives + s.partly + s.falls
  if (!judged) return null
  const value = (5 * (s.holds + s.survives + 0.5 * (s.halfway + s.partly))) / judged
  const part = (n: number, w: string) => (n ? `${n} ${w}` : '')
  const claims = [part(s.holds, 'held'), part(s.halfway, 'partly'), part(s.fails, 'failed')].filter(Boolean).join(', ')
  const challenges = [part(s.survives, 'survived'), part(s.partly, 'partly'), part(s.falls, 'fell')].filter(Boolean).join(', ')
  const says = [claims && `claims: ${claims}`, challenges && `challenges: ${challenges}`].filter(Boolean).join(' · ')
  return { value: Math.round(value * 10) / 10, judged, says }
}

/** The score as a small figure, coloured by how it came out. */
export function ScoreBadge({ body }: { body?: string }) {
  const t = body ? takeScore(body) : null
  if (!t) return <span className="faint">—</span>
  const tone = t.value >= 4 ? 'good' : t.value >= 2.5 ? 'mid' : 'low'
  return (
    <span className={`my-score ${tone}`} title={`Your score from your verdict, out of 5 — ${t.says}`}>
      {t.value.toFixed(1)}
    </span>
  )
}

/** A take, folded to a line for lists: its headline and its score. */
export function takeSummary(body: string): { remember: string; score: Score } {
  const t = parseTake(body)
  const lead = t.notes.find((n) => n.sign === '+') ?? t.notes[0]
  const remember = lead ? `${lead.sign === '-' ? '−' : lead.sign} ${lead.text.replace(/\[(@?[^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').split('\n')[0]}` : ''
  return { remember, score: tally(t.rows) }
}

