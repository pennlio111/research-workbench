import { useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import { PART } from '../paperParts'
import type { Predecessor } from '../../types'
import { Spinner } from '../ui'

const RELATION: Record<string, string> = {
  extends: 'extends', advances: 'advances past', contradicts: 'argues against',
  applies: 'applies', compares: 'compares with', cites: 'leans on',
}

/**
 * The papers this one grew out of — the three to read it against.
 *
 * Picked from what the AI parse names as its predecessors and how often the
 * paper's own text cites each (services/predecessors.py). Each one can be
 * held beside this paper when it is in the library, added when it is not, and
 * found in this paper's reference list either way.
 */
export default function SparkedBy({ items, projectId, onBeside, onOpen, onRef, onAdded, inline = false }: {
  items: Predecessor[]
  /** As the first stop of the Guide's story: chips, one opened at a time. */
  inline?: boolean
  projectId: string
  onBeside: (paperId: string) => void
  onOpen: (paperId: string) => void
  /** Jump to the reference entry in this paper. */
  onRef: (r: NonNullable<Predecessor['ref']>) => void
  onAdded: () => void
}) {
  const [adding, setAdding] = useState('')
  const [picked, setPicked] = useState(-1)
  if (!items.length) return null

  const add = async (p: Predecessor) => {
    setAdding(p.title)
    // A title goes through the same lookup as the Add paper box, and only a
    // close match is taken: adding the wrong paper is worse than asking.
    const r = await withToast(api.lookup(p.title, projectId))
    const hit = r?.results.find((h) => h.title && similar(h.title, p.title))
    if (!hit) {
      setAdding('')
      useStore.getState().toast(`Could not find “${p.title.slice(0, 60)}” — try Add paper with its arXiv id`, 'err')
      return
    }
    const res = await withToast(api.addPaper({ ref: hit.ref, project_id: projectId }))
    setAdding('')
    if (res) {
      useStore.getState().toast(`Added “${res.paper.title.slice(0, 50)}” — reading it now`, 'ok')
      onAdded()
    }
  }

  const acts = (p: Predecessor) => (
    <div className="sparked-acts">
      {p.cited > 0 && <span className="tiny faint">cited {p.cited}×</span>}
      {p.ref && (
        <button className="btn ghost tiny" onClick={() => onRef(p.ref!)} title="Show its entry in this paper's references">
          ref p{p.ref.page + 1}
        </button>
      )}
      {p.in_library ? (
        <>
          <button className="btn ghost tiny" onClick={() => onBeside(p.paper_id)} title="Read it beside this one">⧉ beside</button>
          <button className="btn ghost tiny" onClick={() => onOpen(p.paper_id)} title="Open it">open ↗</button>
        </>
      ) : (
        <button className="btn tiny" disabled={!!adding} onClick={() => void add(p)} title="Find it and add it to the project">
          {adding === p.title ? <Spinner /> : '+ add'}
        </button>
      )}
    </div>
  )

  if (inline) {
    const p = items[picked]
    return (
      <div className="sparked-inline">
        <div className="sparked-chips">
          {items.map((x, i) => (
            <button key={x.title} className={`sparked-chip${x.in_library ? '' : ' ghost'}${picked === i ? ' on' : ''}`}
              onClick={() => setPicked(picked === i ? -1 : i)} aria-expanded={picked === i}
              title={`${x.title}${x.in_library ? '' : ' — not in your library'}`}>
              {shortTitle(x.title)}{x.year ? <span className="sparked-chip-y"> ’{String(x.year).slice(2)}</span> : null}
              {!x.in_library && <span className="sparked-chip-mark" aria-hidden> +</span>}
            </button>
          ))}
        </div>
        {p && (
          <div className="sparked-pick">
            <span className="sparked-rel">{RELATION[p.relation] ?? p.relation}</span>
            {p.part && PART[p.part] && <span className="sparked-part" style={{ borderColor: PART[p.part].hue, color: PART[p.part].hue }}>{PART[p.part].label.toLowerCase()}</span>}
            {p.delta && <span> — {p.delta}</span>}
            {acts(p)}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="card sparked">
      <div className="card-head">
        <span className="card-title">Sparked by</span>
        <span className="tiny faint" title="Named by the AI parse as what this paper builds on, weighed by how often its text cites each">
          what to read it against
        </span>
      </div>
      {items.map((p) => (
        <div key={p.title} className={`sparked-row${p.in_library ? '' : ' ghost'}`}>
          <div className="sparked-head">
            {p.in_library ? (
              <button className="linkish sparked-title" onClick={() => onOpen(p.paper_id)} title="Open it">{p.title}</button>
            ) : (
              <span className="sparked-title" title="Not in your library">{p.title}</span>
            )}
            {p.year && <span className="tiny faint">{p.year}</span>}
          </div>
          <div className="sparked-why">
            <span className="sparked-rel">{RELATION[p.relation] ?? p.relation}</span>
            {p.part && PART[p.part] && (
              <span className="sparked-part" style={{ borderColor: PART[p.part].hue, color: PART[p.part].hue }}>
                {PART[p.part].label.toLowerCase()}
              </span>
            )}
            {p.delta && <span> — {p.delta}</span>}
          </div>
          {acts(p)}
        </div>
      ))}
    </div>
  )
}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2))
function similar(a: string, b: string): boolean {
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return false
  let both = 0
  x.forEach((w) => { if (y.has(w)) both += 1 })
  return both / Math.min(x.size, y.size) >= 0.75
}

/** What a paper is called in passing: "DSPy: Compiling…" is DSPy. */
function shortTitle(t: string): string {
  const head = t.split(':')[0].trim()
  return head.length <= 30 ? head : `${head.slice(0, 28).trimEnd()}…`
}
