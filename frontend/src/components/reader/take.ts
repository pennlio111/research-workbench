import type { Annotation } from '../../types'

/**
 * Your take on a paper, as parts — and as the Markdown note it is saved as.
 *
 * The note stays plain Markdown in the Notebook, readable anywhere. Here it is
 * read into its defined elements (the abstract's claims and challenges, each
 * judged and argued; the takeaway; weak spots; next step; anything else) so it
 * can be edited as a form, and written back in the same shape.
 *
 *   Verdict — <paper>
 *
 *   **Does it hold?** — the abstract's claims
 *   - [@Claim: …](#/paper/…?mark=…) → ✓ holds — because <reason>
 *     <more lines of the reason, indented>
 *
 *   **The challenges, answered**
 *   - [@Challenge: …](…) → ◐ partly — my answer: <answer>
 *
 *   **Notes**
 *   + what is good about it               (green)
 *   = what is so-so, or simply so         (yellow)
 *   - what is not good                    (red)
 *     <more lines of a note, indented>
 */

/** A claim holds, partly holds or does not; a challenge is survived, partly, or not.
 *  (Older takes said '? unclear' for a claim; it reads as partly.) */
export type Status = '' | 'holds' | 'fails' | 'survives' | 'partly' | 'falls'
export interface Row {
  kind: 'claim' | 'challenge' | 'compare'; label: string; href: string; status: Status; text: string
  /** Its mark is no longer on the paper (removed), but you had answered it. */
  gone?: boolean
  /** A comparison: the other paper, and what the two share and where they part. */
  versus?: { title: string; href: string }
  similar?: string
  different?: string
}
/** A note on the paper, signed: + good, = so-so, - not good. */
export type Sign = '+' | '=' | '-'
export interface Note { sign: Sign; text: string }
export interface Take { title: string; rows: Row[]; notes: Note[] }
export const SIGN_WORD: Record<Sign, string> = { '+': 'good', '=': 'so-so', '-': 'not good' }

export const MARK: Record<Exclude<Status, ''>, string> = {
  holds: '✓ holds', fails: '✗ doesn’t hold',
  survives: '✓ survives', partly: '◐ partly', falls: '✗ falls',
}
export const CLAIM_STATES = ['holds', 'partly', 'fails'] as const
export const CHALLENGE_STATES = ['survives', 'partly', 'falls'] as const

const ROW = /^- \[(@(Claim|Challenge|Compare):[^\]]*)\]\(([^)\s]+)\)\s*→\s*(.*)$/
const HEADS = /^\*\*(Does it hold\?|The challenges, answered|How it compares)\*\*|^\*\*Notes:?\*\*:?\s*$/
// Older takes had sections; their lines read as notes of a sign: weak spots are
// what is not good, the rest is so-so until you say otherwise.
const OLD: [RegExp, Sign][] = [
  [/^\*\*(Takeaway|Remember):?\*\*:?\s*/i, '='],
  [/^\*\*Weak spots:?\*\*:?\s*/i, '-'],
  [/^\*\*(Next step|For my work):?\*\*:?\s*/i, '='],
]
const NOTE = /^([+=]|-|−|\*|\d+\.)\s+(.*)$/

function rowFrom(label: string, word: string, href: string, tail: string): Row {
  if (word === 'Compare') {
    const vs = /vs\s+\[([^\]]*)\]\(([^)\s]*)\)/.exec(tail)
    return { kind: 'compare', label, href, status: '', text: '', similar: '', different: '',
      ...(vs ? { versus: { title: vs[1], href: vs[2] } } : {}) }
  }
  const t = tail.trim()
  if (word === 'Challenge') {
    const st: Status = /^✓/.test(t) ? 'survives' : /^◐/.test(t) ? 'partly' : /^✗/.test(t) ? 'falls' : ''
    const ans = /my answer:\s*(.*)$/i.exec(t)
    return { kind: 'challenge', label, href, status: st, text: ans ? ans[1] : st ? t.replace(/^\S+\s+\S+\s*—?\s*/, '') : t }
  }
  // "✓ holds", or the template with all but one mark struck: "holds? ✓".
  const one = /^holds\?\s*(✓|✗|\?|◐)\s*(—|$)/.exec(t)?.[1]
  const st: Status = /^✓/.test(t) || one === '✓' ? 'holds' : /^✗/.test(t) || one === '✗' ? 'fails'
    : /^◐/.test(t) || /^\?\s*(unclear|—)/.test(t) || one === '?' || one === '◐' ? 'partly' : ''
  const because = /because\s*(.*)$/.exec(t)
  return { kind: 'claim', label, href, status: st, text: because ? because[1] : '' }
}

export function parseTake(body: string): Take {
  const lines = body.split('\n')
  const title = lines[0] ?? ''
  const rows: Row[] = []
  const rest: string[] = []
  let inRow = false
  let field: 'similar' | 'different' = 'similar'
  for (const raw of lines.slice(1)) {
    const m = ROW.exec(raw)
    if (m) {
      rows.push(rowFrom(m[1], m[2], m[3], m[4]))
      field = 'similar'
      inRow = true
      continue
    }
    // An indented line straight after a claim carries on its reason; after a
    // comparison, it is what the two share (≈) or where they part (≠).
    if (inRow && /^ {2,}\S/.test(raw)) {
      const r = rows[rows.length - 1]
      const line = raw.trim()
      if (r.kind === 'compare') {
        const sim = /^≈\s*similar:\s*(.*)$/i.exec(line)
        const dif = /^≠\s*different:\s*(.*)$/i.exec(line)
        if (sim) { r.similar = sim[1]; field = 'similar' }
        else if (dif) { r.different = dif[1]; field = 'different' }
        else r[field] = r[field] ? `${r[field]}\n${line}` : line
        continue
      }
      r.text = r.text ? `${r.text}\n${line}` : line
      continue
    }
    inRow = false
    if (!HEADS.test(raw)) rest.push(raw)
  }
  const notes: Note[] = []
  let sign: Sign = '='
  let last: Note | null = null
  for (const raw of rest) {
    const line = raw.trim()
    if (!line) {
      last = null
      continue
    }
    const old = OLD.find(([re]) => re.test(line))
    if (old) {
      sign = old[1]
      last = null
      const after = line.replace(old[0], '').trim()
      if (after) notes.push((last = { sign, text: after }))
      continue
    }
    const m = NOTE.exec(line)
    if (m) {
      const mark = m[1]
      const s: Sign = mark === '+' || mark === '=' ? mark : mark === '-' || mark === '−' ? '-' : sign
      notes.push((last = { sign: s, text: m[2] }))
      continue
    }
    // A line that carries on the note above it, or a note of its own.
    if (last && /^\s{2,}/.test(raw)) last.text += `\n${line}`
    else notes.push((last = { sign, text: line }))
  }
  return { title, rows, notes: notes.filter((n) => n.text.trim()) }
}

export function lineOf(r: Row): string {
  const cite = `- [${r.label}](${r.href}) → `
  if (r.kind === 'compare') {
    const more = (sign: string, word: string, v?: string) => {
      const [first, ...rest] = (v ?? '').trim().split('\n')
      return [`  ${sign} ${word}: ${first ?? ''}`.trimEnd(), ...rest.map((l) => `    ${l.trim()}`)]
    }
    return [`${cite}vs ${r.versus ? `[${r.versus.title}](${r.versus.href})` : 'another paper'}`,
      ...more('≈', 'similar', r.similar), ...more('≠', 'different', r.different)].join('\n')
  }
  const [first, ...more] = r.text.trim().split('\n')
  const head = r.kind === 'challenge'
    ? `${cite}${r.status ? `${MARK[r.status]} — ` : ''}my answer: ${first ?? ''}`
    : `${cite}${r.status ? MARK[r.status] : 'holds? ✓ / ◐ / ✗'} — because ${first ?? ''}`
  return [head.trimEnd(), ...more.map((l) => `  ${l}`)].join('\n')
}

export function writeTake(t: Take): string {
  const claims = t.rows.filter((r) => r.kind === 'claim')
  const challenges = t.rows.filter((r) => r.kind === 'challenge')
  const compares = t.rows.filter((r) => r.kind === 'compare')
  const notes = t.notes.filter((n) => n.text.trim()).map((n) => {
    const [first, ...more] = n.text.trim().split('\n')
    return [`${n.sign} ${first}`, ...more.map((l) => `  ${l.trim()}`)].join('\n')
  })
  return [
    t.title, '',
    ...(notes.length ? ['**Notes**', ...notes, ''] : []),
    ...(claims.length ? ['**Does it hold?** — the abstract’s claims', ...claims.map(lineOf), ''] : []),
    ...(challenges.length ? ['**The challenges, answered**', ...challenges.map(lineOf), ''] : []),
    ...(compares.length ? ['**How it compares** — with other papers', ...compares.map(lineOf), ''] : []),
  ].join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

/** Notes as the one box shows them: a bullet per line, its sign first; a line
 *  without a sign carries on the bullet above. */
export function notesToText(notes: Note[]): string {
  return notes.map((n) => `${n.sign} ${n.text.trim()}`).join('\n')
}
export function textToNotes(text: string): Note[] {
  const notes: Note[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const m = /^([+=]|-|−)\s*(.*)$/.exec(line)
    if (m) notes.push({ sign: m[1] === '−' ? '-' : (m[1] as Sign), text: m[2] })
    else if (notes.length) notes[notes.length - 1].text += `\n${line}`
    else notes.push({ sign: '=', text: line })
  }
  return notes.filter((n) => n.text.trim())
}
/** How a line in the notes box is coloured: by its sign, or as the line above. */
export function signClass(line: string): string | null {
  const m = /^\s*([+=]|-|−)/.exec(line)
  return m ? (m[1] === '+' ? 'sgood' : m[1] === '=' ? 'sok' : 'sbad') : null
}

/** A claim's whole note, fit to sit inside a link's label. */
export function fullText(m: Annotation): string {
  // A link in it keeps its name, not its address.
  return (m.comment || m.quote).replace(/\[@?([^\]]+)\]\([^)]*\)/g, '$1').replace(/[[\]()]/g, '').replace(/\s+/g, ' ').trim()
}

export const markIdOf = (r: Row) => /mark=([A-Za-z0-9_]+)/.exec(r.href)?.[1] ?? ''

/** The abstract's claims a take does not have a row for yet, as new rows —
 *  so a take always offers every claim to judge. */
const WORD: Record<Row['kind'], string> = { claim: 'Claim', challenge: 'Challenge', compare: 'Compare' }

/** The paper a comparison is with: the one its note links (the AI's ⇄), or the
 *  first paper @-cited in your own note. */
export function versusOf(m: Annotation): Row['versus'] {
  const ref = (m.refs ?? []).find((r) => r.paper_id)
  if (ref) return { title: ref.title.replace(/[[\]()]/g, ''), href: `#/paper/${ref.paper_id}` }
  const at = /\[@([^\]]+)\]\((#\/paper\/[^?)\s]+)\)/.exec(m.comment || '')
  return at ? { title: at[1].replace(/[[\]()]/g, ''), href: at[2] } : undefined
}

export function withClaims(t: Take, claims: Annotation[]): Take {
  const have = new Set(t.rows.map(markIdOf))
  const byId = new Map(claims.map((m) => [m.id, m]))
  // Kept in step with the paper: a claim or challenge removed from it leaves
  // the take too — unless you had judged or argued it, which is kept, marked
  // as gone. With no marks known yet (still loading), nothing is pruned.
  const known = claims.length > 0
  const rows = t.rows.flatMap((r) => {
    const m = byId.get(markIdOf(r))
    if (m) return [{ ...r, gone: false, label: `@${WORD[r.kind]}: ${fullText(m)}`, ...(r.kind === 'compare' ? { versus: versusOf(m) ?? r.versus } : {}) }]
    if (!known) return [r]
    return r.status || r.text.trim() || r.similar?.trim() || r.different?.trim() ? [{ ...r, gone: true }] : []
  })
  for (const m of claims) {
    if (have.has(m.id)) continue
    const kind: Row['kind'] = m.role === 'challenge' ? 'challenge' : m.role === 'dig' ? 'compare' : 'claim'
    rows.push({
      kind, label: `@${WORD[kind]}: ${fullText(m)}`,
      href: `#/paper/${m.paper_id}?mark=${m.id}`, status: '', text: '',
      ...(kind === 'compare' ? { versus: versusOf(m), similar: '', different: '' } : {}),
    })
  }
  // Claims, then challenges, then comparisons, each in reading order.
  const order = new Map(claims.map((m, i) => [m.id, i]))
  const rank = { claim: 0, challenge: 1, compare: 2 }
  rows.sort((a, b) => (a.kind === b.kind ? (order.get(markIdOf(a)) ?? 99) - (order.get(markIdOf(b)) ?? 99) : rank[a.kind] - rank[b.kind]))
  return { ...t, rows }
}

export function emptyTake(paperTitle: string, claims: Annotation[]): Take {
  const short = paperTitle.split(':')[0].trim().slice(0, 60)
  return withClaims({ title: `Verdict — ${short}`, rows: [], notes: [] }, claims)
}
