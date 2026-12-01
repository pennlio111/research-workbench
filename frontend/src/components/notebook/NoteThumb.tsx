import { Link } from 'react-router-dom'
import type { Thought } from '../../types'
import { forward } from './AnchorPicker'
import { DrawingView, hasDrawing, withoutOutline } from './Drawing'
import { ago } from '../time'
import { NoteScopeMark, isLocal } from '../noteParts'

const GLYPH: Record<string, string> = { insight: '✦', question: '?', metaphor: '≈', synthesis: '⊕', objection: '⊘' }

/** A note's text as a few plain lines: no Markdown marks, @-links by name. */
function gist(body: string, title: string): string {
  const lines = withoutOutline(body)
    .replace(/!\[drawing\]\(#drawing\)/g, '')
    .replace(/\[@?([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>~=]+/g, '')
    .split('\n').map((l) => l.trim()).filter(Boolean)
  // The first line is the title, already shown above.
  if (lines[0] && lines[0].replace(/^-\s*/, '') === title.replace(/^#+\s*/, '').trim()) lines.shift()
  return lines.join(' · ')
}


/**
 * A note in the Notebook, as a card: its title, a few lines, its drawing as a
 * thumbnail, what it is tied to. Opening it reads it — large and centred, in
 * its own tab, with papers to hold beside it.
 */
export default function NoteThumb({ thought: t }: { thought: Thought }) {
  const text = gist(t.body, t.title)
  return (
    <Link className={`nb-thumb ${isLocal(t) ? 'local' : 'global'}${hasDrawing(t.sketch) ? ' drawn' : ''}`} to={`/note/${t.id}`} title="Read this note">
      <div className="nb-thumb-head">
        {t.paper_ids && <NoteScopeMark local={isLocal(t)} />}
        <span className={`nb-glyph ${t.kind}`}>{GLYPH[t.kind] ?? '✦'}</span>
        <span className="nb-thumb-title">{t.title.replace(/^#+\s*/, '') || 'untitled'}</span>
      </div>
      {t.file?.type === 'pdf' && <p className="nb-thumb-text">PDF · {t.file.pages} pages — {t.file.name}</p>}
      {text && <p className="nb-thumb-text">{text}</p>}
      {hasDrawing(t.sketch) && (
        <div className="nb-thumb-drawing" aria-hidden>
          <DrawingView light value={t.sketch} />
        </div>
      )}
      <div className="nb-thumb-foot">
        {(t.anchors ?? []).slice(0, 2).map((a) => (
          <span key={a.id} className="nb-thumb-tie">{forward(a.relation)} <b>{a.label}</b></span>
        ))}
        {(t.anchors?.length ?? 0) > 2 && <span className="faint">+{t.anchors!.length - 2}</span>}
        <span className="nb-thumb-date">{ago(t.updated_at || t.created_at)}</span>
      </div>
    </Link>
  )
}
