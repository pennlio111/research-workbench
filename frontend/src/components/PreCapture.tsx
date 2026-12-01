import { useState } from 'react'
import { api, stream } from '../api'
import { Field, Modal, Progress, Spinner, StreamLog } from './ui'
import { useStore, withToast } from '../store'
import type { Precapture, PrecapturePick } from '../types'
import { HaveMark } from './WhatsNew'

const PILES: { key: 'key' | 'recent' | 'popular'; label: string; hint: string }[] = [
  { key: 'key', label: 'Key', hint: 'what the idea is built on' },
  { key: 'recent', label: 'Recent', hint: 'where the frontier is now' },
  { key: 'popular', label: 'Popular', hint: 'what everyone cites and uses' },
]

/**
 * Pre-capture: the first papers for a project that has none.
 *
 * Opened straight after a project is created, because that is when the library
 * has nothing to offer and the idea is freshest in your head. The model plans
 * the search and chooses from what the indexes return; it never names a paper
 * itself, so everything listed here is real and resolvable.
 */
export default function PreCapture({ projectId, initialIdea, onClose }: {
  projectId: string
  initialIdea: string
  onClose: () => void
}) {
  const [idea, setIdea] = useState(initialIdea)
  const [busy, setBusy] = useState(false)
  const [found, setFound] = useState<Precapture | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState(false)
  const [log, setLog] = useState<{ text: string; tone?: 'ok' | 'err' }[]>([])
  const [done, setDone] = useState(0)

  const all = found ? PILES.flatMap((p) => found[p.key]) : []
  const chosen = all.filter((p) => picked.has(p.ref))

  const search = async () => {
    setBusy(true)
    const r = await withToast(api.precapture(idea, projectId))
    setBusy(false)
    if (!r) return
    setFound(r)
    setPicked(new Set(PILES.flatMap((p) => r[p.key]).map((p) => p.ref)))
  }

  const toggle = (ref: string) =>
    setPicked((s) => {
      const n = new Set(s)
      n.has(ref) ? n.delete(ref) : n.add(ref)
      return n
    })

  const add = async () => {
    setAdding(true)
    setLog([])
    setDone(0)
    // Papers already in the library are filed, not fetched again.
    const have = chosen.filter((p) => p.in_library)
    const fresh = chosen.filter((p) => !p.in_library)
    if (have.length) {
      await withToast(api.addToProject(projectId, have.map((p) => p.in_library)))
      setDone(have.length)
      setLog(have.map((p) => ({ text: `   · ${p.title.slice(0, 70)}  (already in library)` })))
    }
    if (fresh.length) {
      try {
        await stream('/papers/add-batch', { refs: fresh.map((p) => p.ref), project_id: projectId, with_pdf: true }, (e) => {
          if (e.type === 'item') {
            setDone(have.length + e.i)
            setLog((l) => [
              ...l,
              e.ok
                ? { text: `${String(e.i).padStart(2)} ✓ ${e.paper.title.slice(0, 70)}${e.pdf ? '  [pdf]' : ''}`, tone: 'ok' as const }
                : { text: `${String(e.i).padStart(2)} ✕ ${e.ref} — ${e.error}`, tone: 'err' as const },
            ])
          }
        })
      } catch (err) {
        useStore.getState().toast((err as Error).message, 'err')
      }
    }
    setAdding(false)
    setAdded(true)
  }

  const footer = added ? (
    <button className="btn primary" onClick={onClose}>Done</button>
  ) : found ? (
    <>
      <button className="btn" onClick={() => setFound(null)} disabled={adding}>Search again</button>
      <div className="topbar-spacer" />
      <button className="btn" onClick={onClose} disabled={adding}>Skip</button>
      <button className="btn primary" onClick={add} disabled={adding || chosen.length === 0}>
        {adding ? <Spinner /> : `Add ${chosen.length} to project`}
      </button>
    </>
  ) : (
    <>
      <button className="btn" onClick={onClose}>Skip</button>
      <button className="btn primary" onClick={search} disabled={busy || idea.trim().length < 8}>
        {busy ? <Spinner /> : 'Find papers'}
      </button>
    </>
  )

  return (
    <Modal title="Pre-capture" wide onClose={adding ? () => {} : onClose} footer={footer}>
      {!found && (
        <>
          <Field
            label="What are you setting out to do?"
            hint="Rough is fine — the problem, the approach you have in mind, what you would compare against. A model turns it into searches over OpenAlex and arXiv, then picks the key, recent and popular papers from what comes back."
          >
            <textarea
              className="textarea"
              rows={6}
              autoFocus
              value={idea}
              placeholder="Use tree search at inference time to make a small model reason as well as a large one on maths word problems. Compare against self-consistency and best-of-n."
              onChange={(e) => setIdea(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !busy && search()}
            />
          </Field>
          {busy && <p className="tiny dim">Planning the search, then reading OpenAlex and arXiv — usually under a minute.</p>}
        </>
      )}

      {found && !added && (
        <>
          {found.reading && <p className="dim" style={{ marginTop: 0 }}>{found.reading}</p>}
          <div className="tiny faint" style={{ marginBottom: 12 }}>
            {found.candidates} candidates from {found.queries.map((q) => `“${q}”`).join(', ')}
            {found.model ? ` · chosen by ${found.model}` : ' · no model answered, so these are sorted by citations and date alone'}
          </div>
          {all.length === 0 && <p className="tiny dim">Nothing came back. Try describing the idea in the field's own terms.</p>}
          <div style={{ maxHeight: 460, overflowY: 'auto' }}>
            {PILES.map((pile) =>
              found[pile.key].length === 0 ? null : (
                <div key={pile.key} style={{ marginBottom: 14 }}>
                  <div className="card-head">
                    <span className="card-title">{pile.label}</span>
                    <span className="tiny faint">{pile.hint}</span>
                  </div>
                  {found[pile.key].map((p) => <Pick key={p.ref} p={p} on={picked.has(p.ref)} toggle={() => toggle(p.ref)} />)}
                </div>
              ),
            )}
          </div>
        </>
      )}

      {(adding || added) && (
        <>
          <Progress value={done} total={chosen.length} />
          <div style={{ marginTop: 10 }}><StreamLog lines={log} /></div>
          {added && <p className="tiny dim">New papers are read in the background; they fill in as each one is parsed.</p>}
        </>
      )}
    </Modal>
  )
}

function Pick({ p, on, toggle }: { p: PrecapturePick; on: boolean; toggle: () => void }) {
  return (
    <label className="card" style={{ display: 'flex', gap: 10, cursor: 'pointer', opacity: on ? 1 : 0.55 }}>
      <input type="checkbox" checked={on} onChange={toggle} style={{ marginTop: 3 }} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontFamily: 'var(--font-text)', marginBottom: 3 }}>
          {p.title}
          <span style={{ marginLeft: 6 }}><HaveMark p={p} /></span>
        </div>
        <div className="tiny faint" style={{ marginBottom: p.why ? 5 : 0 }}>
          {p.authors.slice(0, 3).join('; ')}
          {p.authors.length > 3 ? ' et al.' : ''} · {p.year ?? 'n.d.'}
          {p.venue ? ` · ${p.venue}` : ''}
          {p.citation_count ? ` · ${p.citation_count.toLocaleString()} citations` : ''}
        </div>
        {p.why && <div className="tiny dim" style={{ lineHeight: 1.5 }}>{p.why}</div>}
      </div>
    </label>
  )
}
