import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useStore } from '../store'

/**
 * The papers you have ticked, kept across pages: the working set the Studio
 * and discussions read first. A count with an arrow said none of that — this
 * says what it is, which papers, and lets you use it or let it go.
 */
export default function WorkingSet() {
  const { selection, clearSelection, toggleSelect } = useStore()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const missing = selection.filter((id) => !titles[id]).slice(0, 30)
    if (!missing.length) return
    void Promise.all(missing.map((id) => api.paper(id).then((p) => [id, p.title] as const).catch(() => [id, '(removed)'] as const)))
      .then((rows) => setTitles((t) => ({ ...t, ...Object.fromEntries(rows) })))
  }, [open, selection]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return
    const off = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    window.addEventListener('mousedown', off)
    return () => window.removeEventListener('mousedown', off)
  }, [open])

  if (!selection.length) return null
  return (
    <div className="wset" ref={box}>
      <button className={`btn wset-btn${open ? ' on' : ''}`} onClick={() => setOpen(!open)}
        title="Papers you ticked in a list — your working set. The Studio and discussions read them first. Click to see them">
        📄 {selection.length} paper{selection.length === 1 ? '' : 's'} picked ▾
      </button>
      {open && (
        <div className="wset-pop" role="dialog" aria-label="Working set">
          <div className="wset-head">Your working set</div>
          <div className="wset-sub">Ticked in a library list. The Studio and discussions read these first.</div>
          {selection.map((id) => (
            <div key={id} className="wset-row">
              <button className="wset-title" onClick={() => { setOpen(false); navigate(`/paper/${id}`) }}>{titles[id] ?? '…'}</button>
              <button className="icon-btn" onClick={() => toggleSelect(id)} aria-label="Take it out of the set" title="Take it out of the set">×</button>
            </div>
          ))}
          <div className="wset-acts">
            <button className="btn tiny primary" onClick={() => { setOpen(false); navigate('/studio') }}>Use in Studio →</button>
            <button className="btn tiny ghost" onClick={() => { clearSelection(); setOpen(false) }}>Clear</button>
          </div>
        </div>
      )}
    </div>
  )
}
