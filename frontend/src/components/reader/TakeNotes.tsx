import { Markdown } from '../ui'
import { SIGN_WORD, type Note, type Sign } from './take'

const RANK: Record<Sign, number> = { '+': 0, '=': 1, '-': 2 }

/** Your notes, one point per bullet, each coloured by its sign. */
export default function TakeNotes({ notes }: { notes: Note[] }) {
  return (
    <ul className="take-notes">
      {/* Good first, then so-so, then not good — whatever order they were written in. */}
      {[...notes].sort((a, b) => RANK[a.sign] - RANK[b.sign]).map((n, i) => (
        <li key={i} className={`take-note s${n.sign === '+' ? 'good' : n.sign === '=' ? 'ok' : 'bad'}`} title={SIGN_WORD[n.sign]}>
          <b className="take-sign">{n.sign === '-' ? '−' : n.sign}</b>
          <div className="take-note-text"><Markdown>{n.text}</Markdown></div>
        </li>
      ))}
    </ul>
  )
}
