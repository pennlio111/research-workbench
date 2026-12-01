import { useEffect, useState } from 'react'
import { api } from '../../api'
import { parseTake, type Row } from './take'

/** Said by the take card whenever a take is read or saved, so the stamp on the
 *  cover follows it without a second fetch. */
export const TAKE_EVENT = 'wb-take'
export const announceTake = (paperId: string, body: string, date: string) =>
  window.dispatchEvent(new CustomEvent(TAKE_EVENT, { detail: { paperId, body, date } }))

/** Green good, yellow OK, red not good. */
type Word = { word: string; tone: 'good' | 'ok' | 'bad' | 'open' }

/** One word for how the paper came out, from how its claims and challenges did. */
function verdictOf(rows: Row[]): Word {
  const n = (s: string) => rows.filter((r) => r.status === s).length
  const good = n('holds') + n('survives')
  const bad = n('fails') + n('falls')
  const mid = n('partly')
  if (!good && !bad && !mid) return { word: 'Not judged', tone: 'open' }
  if (bad > good) return { word: 'Doesn’t hold', tone: 'bad' }
  if (!bad && !mid) return { word: 'Holds up', tone: 'good' }
  if (good >= (bad + mid) * 2) return { word: 'Mostly holds', tone: 'ok' }
  return { word: 'Mixed', tone: 'ok' }
}

const plain = (s: string) =>
  s.replace(/\[@[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()

/**
 * Your take, stamped on the cover page: the one word for how it came out, inked
 * green, yellow or red; the count; a pro and a con — what you will see first when you come back to the
 * paper. Click it to open the take. The full take stays in the Guide.
 */
export default function CoverStamp({ paperId, onOpen }: { paperId: string; onOpen: () => void }) {
  const [body, setBody] = useState<string | null>(null)
  const [date, setDate] = useState('')
  /** The take condensed by the app's model, for the take it was made from. */
  const [short, setShort] = useState<{ for: string; points: { sign: string; text: string }[] } | null>(null)

  useEffect(() => {
    let live = true
    setBody(null)
    void api.thoughts({ target_kind: 'paper', target_id: paperId, tag: 'verdict', limit: 1 })
      .then((r) => {
        if (!live) return
        const t = r.thoughts[0]
        setBody(t?.body ?? null)
        setDate((t?.updated_at || t?.created_at || '').slice(0, 10))
      })
      .catch(() => {})
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { paperId: string; body: string; date: string }
      if (d.paperId !== paperId) return
      setBody(d.body || null)
      setDate(d.date.slice(0, 10))
    }
    window.addEventListener(TAKE_EVENT, on)
    return () => {
      live = false
      window.removeEventListener(TAKE_EVENT, on)
    }
  }, [paperId])

  // Ask for the condensed points once the take has settled; the server keeps
  // them per take, so asking again for the same take costs nothing.
  useEffect(() => {
    if (!body || short?.for === body) return
    const h = window.setTimeout(() => {
      void api.takeStamp(paperId, body)
        .then((r) => setShort({ for: body, points: r.points }))
        .catch(() => setShort({ for: body, points: [] }))
    }, 600)
    return () => window.clearTimeout(h)
  }, [paperId, body, short?.for])

  if (!body) return null
  const t = parseTake(body)
  const claims = t.rows.filter((r) => r.kind === 'claim')
  const chall = t.rows.filter((r) => r.kind === 'challenge')
  const v = verdictOf(t.rows)
  const firstLine = (md: string) => plain((md.split('\n').find((l) => l.trim()) ?? '').replace(/^\s*([-*]|\d+\.)\s*/, ''))
  const said = (r: Row) => plain(r.text.split('\n')[0] ?? '') || plain(r.label.replace(/^@(Claim|Challenge):\s*/, '')).split(/[:.]/)[0]
  const pick = (ok: string[]) => t.rows.find((r) => ok.includes(r.status) && r.text.trim()) ?? t.rows.find((r) => ok.includes(r.status))
  // Pros: your first + note, or the best-argued claim that held. Cons: your
  // first − note, or what did not hold.
  const good = pick(['holds', 'survives'])
  const poor = pick(['fails', 'falls']) ?? pick(['partly'])
  const noted = (g: string) => firstLine(t.notes.find((n) => n.sign === g)?.text ?? '')
  const pro = noted('+') || (good ? said(good) : '')
  const con = noted('-') || (poor ? said(poor) : '')
  if (v.tone === 'open' && !pro && !con) return null
  const count = (rows: Row[], st: string) => rows.filter((r) => r.status === st).length
  const clip = (x: string, n: number) => (x.length > n ? `${x.slice(0, n - 1)}…` : x)
  const dot = (tone: string, n: number, word: string) => n > 0 && <span className={`cs-dot ${tone}`}><i />{n} {word}</span>

  return (
    <button type="button" className={`cover-stamp ${v.tone}`} onClick={onOpen} onPointerDown={(e) => e.stopPropagation()}
      title="Your take — click to open it">
      <span className="cs-eyebrow">My take{date && ` · ${date}`}</span>
      <span className="cs-word">{v.word}</span>
      <span className="cs-count">
        {claims.length > 0 && (
          <span className="cs-row">
            <b>Claims</b>
            {dot('good', count(claims, 'holds'), 'hold')}
            {dot('ok', count(claims, 'partly'), 'partly')}
            {dot('bad', count(claims, 'fails'), 'fail')}
          </span>
        )}
        {chall.length > 0 && (
          <span className="cs-row">
            <b>Challenges</b>
            {dot('good', count(chall, 'survives'), 'survived')}
            {dot('ok', count(chall, 'partly'), 'partly')}
            {dot('bad', count(chall, 'falls'), 'fell')}
          </span>
        )}
      </span>
      {short?.for === body && short.points.length > 0 ? (
        short.points.map((p, i) => (
          <span key={i} className={`cs-pc ${p.sign === '+' ? 'pro' : p.sign === '-' ? 'con' : 'meh'}`}>
            <b>{p.sign === '+' ? '＋' : p.sign === '-' ? '−' : '＝'}</b>{p.text}
          </span>
        ))
      ) : (
        <>
          {pro && <span className="cs-pc pro"><b>＋</b>{clip(pro, 110)}</span>}
          {con && <span className="cs-pc con"><b>−</b>{clip(con, 110)}</span>}
        </>
      )}
    </button>
  )
}
