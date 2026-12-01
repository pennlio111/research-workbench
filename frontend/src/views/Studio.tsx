import { useEffect, useState } from 'react'
import { api } from '../api'
import Board from '../components/studio/Board'
import { Empty } from '../components/ui'
import { useStore } from '../store'
import type { Paper } from '../types'

/**
 * The studio: one page, where the next move gets made.
 *
 * Its AI features used to be three tabs — ideas, a review room, a gap analysis
 * — and nothing said when to use which, or what one had to do with another.
 * Now each sits where it is used, and each feeds the next:
 *
 *   find openings   reading across the papers fills the clue rail
 *   generate        the whiteboard, and the model riffing on it
 *   stress-test     a review of one idea, filed with it; its actions come back
 *                   as ideas built on it
 *   plan            hang the survivors on the roadmap, after a step
 */
export default function Studio() {
  const { projectId, selection, clearSelection, toggleSelect } = useStore()
  const [setPapers, setSetPapers] = useState<Paper[]>([])

  useEffect(() => {
    if (selection.length === 0) {
      setSetPapers([])
      return
    }
    Promise.all(selection.map((id) => api.paper(id).catch(() => null)))
      .then((ps) => setSetPapers(ps.filter(Boolean) as Paper[]))
      .catch(() => setSetPapers([]))
  }, [selection])

  if (!projectId) {
    return (
      <div className="view">
        <Empty glyph="◈" title="No project selected">
          Studio works against a project — its trajectory is the context every idea is judged in.
        </Empty>
      </div>
    )
  }

  const unparsed = setPapers.filter((p) => !p.analyzed).length

  return (
    <div className="view">
      {/* The papers you picked (☐ in the library, '2 papers picked' up top):
          listed first among the ingredients and always handed to the cook.
          Nothing picked, nothing to say: the strip is not shown. */}
      {setPapers.length > 0 && (
      <div className="selection-tray">
        <span className="micro" title="Papers you picked in the library: listed first in Ingredients and always given to the model when you cook">Picked papers</span>
          <>
            {setPapers.map((p) => (
              <span key={p.id} className="chip" title={p.title}>
                {p.title.slice(0, 34)}
                {p.title.length > 34 ? '…' : ''}
                <button onClick={() => toggleSelect(p.id)} aria-label="remove">
                  ×
                </button>
              </span>
            ))}
            <button className="btn ghost tiny" onClick={clearSelection}>
              clear
            </button>
          </>
        <div className="topbar-spacer" />
        {unparsed > 0 && (
          <span className="tiny" style={{ color: 'var(--warn)' }}>
            {unparsed} not parsed — the model will see raw abstracts for those
          </span>
        )}
      </div>
      )}

      <div className="view-body">
        <Board projectId={projectId} paperIds={selection} />
      </div>
    </div>
  )
}

