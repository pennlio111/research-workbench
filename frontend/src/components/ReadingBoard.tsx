import { useState } from 'react'
import { Link } from 'react-router-dom'
import { READING_LABEL, type Paper, type PaperStatus } from '../types'

/**
 * The reading, as a board of its own.
 *
 * Papers you chose to read, are reading, put down, or finished — in that order,
 * left to right. Undecided papers stay in the library until you pick them. A
 * card opens the paper; dragging it to another column is changing where the
 * reading stands. It sits apart from the work board on purpose: reading and
 * doing move at different speeds, and one list of both hid each in the other.
 */

const COLUMNS: { status: PaperStatus; label: string; empty: string }[] = [
  { status: 'to_read', label: 'To read', empty: 'Mark a paper “to read” in the library.' },
  { status: 'reading', label: 'Reading', empty: 'Nothing in hand.' },
  { status: 'paused', label: 'Paused', empty: 'None put down.' },
  { status: 'read', label: 'Read', empty: 'None finished yet.' },
]

const FILL: Partial<Record<PaperStatus, number>> = { to_read: 10, reading: 50, paused: 50, read: 100 }

export default function ReadingBoard({ papers, max = 4, onMove }: {
  /** Ordered as they should appear: the first "to read" is the one to read next. */
  papers: Paper[]
  max?: number
  onMove: (id: string, status: PaperStatus) => void
}) {
  return (
    <div className="rboard">
      {COLUMNS.map((c) => (
        <Column key={c.status} col={c} max={max} onMove={onMove}
          papers={papers.filter((p) => p.status === c.status)} />
      ))}
    </div>
  )
}

function Column({ col, papers, max, onMove }: {
  col: (typeof COLUMNS)[number]
  papers: Paper[]
  max: number
  onMove: (id: string, status: PaperStatus) => void
}) {
  const [all, setAll] = useState(false)
  const [over, setOver] = useState(false)
  return (
    <div
      className={`rboard-col ${col.status}${papers.length === 0 ? ' none' : ''}${over ? ' over' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('text/x-paper')) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        const id = e.dataTransfer.getData('text/x-paper')
        if (id) onMove(id, col.status)
      }}
    >
      <div className="rboard-head">
        <span className={`read-pip ${col.status}`} style={{ ['--fill' as string]: `${FILL[col.status] ?? 0}%` }} aria-hidden />
        {col.label}
        <span className="ov-count">{papers.length}</span>
      </div>
      {papers.length === 0 && <p className="ov-empty">{col.empty}</p>}
      {(all ? papers : papers.slice(0, max)).map((p) => (
        <Link
          key={p.id}
          to={`/paper/${p.id}`}
          className="rboard-card"
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('text/x-paper', p.id)
            e.dataTransfer.effectAllowed = 'move'
          }}
          title={`${p.title}\n\n${READING_LABEL[p.status as PaperStatus] ?? p.status} · open to read · drag to another column to move it`}
        >
          <span className="rboard-title">{p.title}</span>
          <span className="rboard-meta">{[p.authors?.[0]?.split(',')[0], p.year].filter(Boolean).join(', ')}</span>
        </Link>
      ))}
      {papers.length > max && (
        <button className="btn ghost tiny" onClick={() => setAll(!all)}>
          {all ? 'fewer' : `all ${papers.length}`}
        </button>
      )}
    </div>
  )
}
