import { useState } from 'react'
import { api } from '../../api'
import { Empty, Spinner } from '../ui'
import type { RecallHit, RecallResult } from '../../types'
import { inkPath, markBox } from './ink'
import { isBroad, MarkShape } from './PageView'

/**
 * Recall — the document collapsed down to one idea.
 *
 * A tag is not a label you attach and forget; it is a question you can ask the
 * library later. Asking it here shrinks fifty pages to the dozen passages that
 * actually answer it, and shows them as *passages* — the real page, cropped,
 * with the ink still on it — because a stripped-out string of text loses the
 * table it sat next to and the sentence that qualified it.
 *
 * Scope is the other half: the same tag reaches across every paper you have
 * read, so "baseline" gathers what six authors each called a baseline.
 */
export default function Recall({
  result,
  loading,
  paperId,
  onExit,
  onDropTag,
  onSetMode,
  onSetScope,
  onJump,
  onOpenPaper,
  onOpenBeside,
}: {
  result: RecallResult | null
  loading: boolean
  paperId: string
  onExit: () => void
  onDropTag: (tag: string) => void
  onSetMode: (m: 'any' | 'all') => void
  onSetScope: (s: 'paper' | 'library') => void
  onJump: (hit: RecallHit) => void
  onOpenPaper: (hit: RecallHit) => void
  /** Leave the recall and bring this paper up alongside the one being read.
   *  Recall answers "who else said this"; the answer is worth reading against
   *  the paper you asked it from, not instead of it. */
  onOpenBeside: (hit: RecallHit) => void
}) {
  const tags = result?.tags ?? []
  const hits = result?.hits ?? []

  // In library scope the paper is the unit that matters; inside one paper it is
  // just a list in reading order.
  const groups: { key: string; label: string; sub: string; hits: RecallHit[] }[] = []
  for (const h of hits) {
    const key = result?.scope === 'library' ? h.paper_id : 'one'
    let g = groups.find((x) => x.key === key)
    if (!g) {
      g = {
        key,
        label: result?.scope === 'library' ? h.paper.title : 'in this paper',
        sub: result?.scope === 'library' ? [h.paper.author_line, h.paper.year].filter(Boolean).join(' · ') : '',
        hits: [],
      }
      groups.push(g)
    }
    g.hits.push(h)
  }

  return (
    <div className="recall">
      <div className="recall-head">
        <button className="btn ghost tiny" onClick={onExit} title="back to the pages (Esc)">
          ← pages
        </button>

        <div className="chip-row">
          {tags.map((t) => (
            <span key={t} className="chip tag-chip on">
              {t}
              <button onClick={() => onDropTag(t)} title="stop recalling this tag">
                ×
              </button>
            </span>
          ))}
        </div>

        {tags.length > 1 && (
          <div className="seg">
            <button className={`seg-btn${result?.mode === 'any' ? ' on' : ''}`} onClick={() => onSetMode('any')}>
              any
            </button>
            <button className={`seg-btn${result?.mode === 'all' ? ' on' : ''}`} onClick={() => onSetMode('all')}>
              all
            </button>
          </div>
        )}

        <div className="seg">
          <button className={`seg-btn${result?.scope === 'paper' ? ' on' : ''}`} onClick={() => onSetScope('paper')}>
            this paper
          </button>
          <button className={`seg-btn${result?.scope === 'library' ? ' on' : ''}`} onClick={() => onSetScope('library')}>
            library
          </button>
        </div>

        <div className="topbar-spacer" />
        <span className="micro">
          {loading ? <Spinner /> : `${hits.length} recalled`}
        </span>
      </div>

      <div className="recall-body">
        {!loading && hits.length === 0 && (
          <div className="pad">
            <Empty glyph="◇" title="Nothing carries these tags yet">
              Tag a mark and it turns into a thread you can pull — here, and in every other paper.
            </Empty>
          </div>
        )}

        {groups.map((g, gi) => (
          <section key={g.key} className="recall-group">
            <header className="recall-group-head">
              <h3>{g.label}</h3>
              {g.sub && <span className="tiny faint">{g.sub}</span>}
              <span className="chip dim">{g.hits.length}</span>
              {result?.scope === 'library' && g.hits[0].paper_id !== paperId && (
                <>
                  <button
                    className="btn ghost tiny"
                    onClick={() => onOpenBeside(g.hits[0])}
                    title="hold it open beside the paper you are reading"
                  >
                    ⧉ beside
                  </button>
                  <button className="btn ghost tiny" onClick={() => onOpenPaper(g.hits[0])}>
                    open paper →
                  </button>
                </>
              )}
            </header>

            <div className="recall-cards">
              {g.hits.map((h, i) => (
                <Excerpt
                  key={h.id}
                  hit={h}
                  delay={Math.min(360, (gi * 3 + i) * 26)}
                  samePaper={h.paper_id === paperId}
                  onJump={() => onJump(h)}
                  onOpenPaper={() => onOpenPaper(h)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}

/** Letter portrait, until the rendered page reports its own proportions. */
const DEFAULT_ASPECT = 1.294

/**
 * One recalled passage, cropped out of its page.
 *
 * The crop is a window onto the full page image rather than a separate render:
 * the same normalised rects that draw the mark on the page draw it here, so an
 * excerpt can never drift out of register with the highlight it is showing.
 */
function Excerpt({
  hit,
  delay,
  samePaper,
  onJump,
  onOpenPaper,
}: {
  hit: RecallHit
  delay: number
  samePaper: boolean
  onJump: () => void
  onOpenPaper: () => void
}) {
  const [aspect, setAspect] = useState(DEFAULT_ASPECT)
  const box = markBox(hit)

  // Enough of the column to read the passage in context, and a little air above
  // and below — a highlight cropped to its own rect is a floating fragment.
  const cw = Math.min(1, Math.max(box.w + 0.07, 0.68))
  const cx = Math.min(1 - cw, Math.max(0, box.x + box.w / 2 - cw / 2))
  const ch = Math.min(1, Math.max(box.h + 0.04, 0.05))
  const cy = Math.min(1 - ch, Math.max(0, box.y + box.h / 2 - ch / 2))

  return (
    <article className="excerpt" style={{ animationDelay: `${delay}ms` }}>
      <div className="excerpt-crop" style={{ aspectRatio: `${cw} / ${ch * aspect}` }}>
        <div
          className="excerpt-page"
          style={{ width: `${100 / cw}%`, transform: `translate(${-cx * 100}%, ${-cy * 100}%)` }}
        >
          <img
            src={api.pageUrl(hit.paper_id, hit.page, 2)}
            alt=""
            loading="lazy"
            onLoad={(e) => {
              const img = e.currentTarget
              if (img.naturalWidth > 0) setAspect(img.naturalHeight / img.naturalWidth)
            }}
          />
          <div className="mark-layer">
            {hit.kind !== 'ink' && <MarkShape mark={hit} active={false} />}
          </div>
          {hit.kind === 'ink' && (
            <svg className="ink-layer" viewBox={`0 0 1000 ${1000 * aspect}`} preserveAspectRatio="none">
              {(hit.strokes ?? []).map((s, i) => (
                <path
                  key={i}
                  className={`ink-stroke ${isBroad(hit.width) ? 'broad' : 'fine'}`}
                  d={inkPath(s, 1000, 1000 * aspect)}
                  stroke={`var(--pen-${hit.color}${isBroad(hit.width) ? '' : '-line'})`}
                  strokeWidth={(hit.width || 0.004) * 1000}
                />
              ))}
            </svg>
          )}
        </div>
      </div>

      <div className="excerpt-foot">
        <button className="btn ghost tiny" onClick={samePaper ? onJump : onOpenPaper} title="go to this passage">
          <span className="mono">p{hit.page + 1}</span> ↗
        </button>
        {hit.comment && <div className="excerpt-note">{hit.comment}</div>}
        <div className="chip-row">
          {hit.tags.map((t) => (
            <span key={t} className="chip">
              {t}
            </span>
          ))}
        </div>
      </div>
    </article>
  )
}
