import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import type { Paper } from '../types'

/** A tag offered under the paper's tag box. `hint` is the small second line:
 *  "in your marks" for one you have used on this paper's marks, a count for one
 *  that lives in the library. */
interface Offer {
  name: string
  hint: string
  create?: boolean
}

/**
 * Tag a paper itself, not a mark on it.
 *
 * Paper tags are shared across the whole library, so the suggestions reach
 * wider than the paper: the marks you have tagged here ("in your marks"), the
 * tags other papers already carry (most-used first), then the rest of your
 * mark tags. Names starting `concept:` or `ai:` are the machine's, not yours,
 * and are never offered.
 *
 * Writes are serialised: a tag name is unique library-wide and is created on
 * first use, so two quick clicks that both invent the same new tag would race
 * to insert the same row. One at a time, and the chips stop answering while a
 * save is in flight.
 */
export default function PaperTagPicker({
  paper,
  onSave,
  markTags,
}: {
  paper: Paper
  onSave: (tags: string[]) => Promise<unknown> | void
  markTags?: { name: string; here: number; count: number }[]
}) {
  const [draft, setDraft] = useState('')
  const [known, setKnown] = useState<{ id: string; name: string; color: string; count: number }[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    api.tags().then((r) => live && setKnown(r)).catch(() => {})
    return () => {
      live = false
    }
  }, [])

  const paperLc = useMemo(() => new Set(paper.tags.map((t) => t.toLowerCase())), [paper.tags])

  /** Every tag the picker knows, lower-case name → the spelling to store. */
  const knownNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const k of known) map.set(k.name.toLowerCase(), k.name)
    for (const t of markTags ?? []) if (!map.has(t.name.toLowerCase())) map.set(t.name.toLowerCase(), t.name)
    return map
  }, [known, markTags])

  /** Recommendations, ranked: marks here first, then library tags, then other
   *  mark tags. All already-on-paper and machine names are dropped. */
  const recs = useMemo<Offer[]>(() => {
    const seen = new Set<string>()
    const out: Offer[] = []
    const push = (name: string, hint: string) => {
      const k = name.toLowerCase()
      if (seen.has(k) || paperLc.has(k)) return
      if (name.startsWith('concept:') || name.startsWith('ai:')) return
      seen.add(k)
      out.push({ name, hint })
    }
    const marks = markTags ?? []
    marks
      .filter((t) => t.here > 0)
      .sort((a, b) => b.here - a.here || b.count - a.count || a.name.localeCompare(b.name))
      .forEach((t) => push(t.name, 'in your marks'))
    // Library tags whose words turn up in this paper's title or abstract come
    // before the merely popular ones: a tag on 40 papers is not a suggestion
    // for this one unless the paper is about it.
    const text = `${paper.title ?? ''} ${paper.abstract ?? ''}`.toLowerCase()
    const fits = (name: string) => {
      const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
      return words.length > 0 && words.every((w) => text.includes(w))
    }
    const byCount = known.slice().sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    byCount.filter((t) => fits(t.name)).forEach((t) => push(t.name, 'fits'))
    byCount.forEach((t) => push(t.name, String(t.count)))
    marks
      .filter((t) => t.here === 0)
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .forEach((t) => push(t.name, String(t.count)))
    return out
  }, [known, markTags, paperLc, paper.title, paper.abstract])

  const visible = useMemo<Offer[]>(() => {
    const q = draft.trim()
    if (!q) return recs.slice(0, 8)
    const ql = q.toLowerCase()
    const filtered = recs.filter((r) => r.name.toLowerCase().includes(ql))
    if (knownNames.has(ql)) return filtered.slice(0, 8)
    return [{ name: q, hint: '', create: true }, ...filtered].slice(0, 8)
  }, [draft, recs, knownNames])

  const save = async (tags: string[]) => {
    if (busy) return
    setBusy(true)
    try {
      await onSave(tags)
    } finally {
      setBusy(false)
      void api.tags().then(setKnown).catch(() => {})
    }
  }

  const add = (raw: string) => {
    const name = raw.trim()
    if (!name || busy) return
    const stored = knownNames.get(name.toLowerCase()) ?? name
    if (paper.tags.some((t) => t.toLowerCase() === stored.toLowerCase())) {
      setDraft('')
      return
    }
    void save([...paper.tags, stored])
    setDraft('')
  }

  return (
    <div className="paper-tags">
      <div className="chip-row" style={{ marginBottom: 8 }}>
        {paper.tags.map((t) => (
          <span key={t} className="chip" title={t}>
            <span className="chip-name">{t}</span>
            <button onClick={() => void save(paper.tags.filter((x) => x !== t))} aria-label={`remove ${t}`}>
              ×
            </button>
          </span>
        ))}
        {paper.tags.length === 0 && <span className="tiny faint">none</span>}
      </div>
      <input
        className="input"
        value={draft}
        placeholder="tag this paper — type, ⏎"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            add(draft)
          } else if (e.key === 'Tab' && draft.trim() && visible.length > 0) {
            e.preventDefault()
            add(visible[0].name)
          }
        }}
      />
      {visible.length > 0 && (
        <div className="chip-row" style={{ marginTop: 6 }}>
          {visible.map((s) => (
            <button
              key={s.create ? `create-${s.name}` : s.name}
              className="chip suggest"
              title={s.name}
              onClick={() => add(s.name)}
            >
              <span className="chip-name">{s.create ? `+ create “${s.name}”` : s.name}</span>
              {!s.create && s.hint && <span className="hint">{s.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
