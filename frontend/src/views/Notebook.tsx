/**
 * The notebook.
 *
 * Everything else in this app is about consuming something — a paper, a
 * summary, a model's answer. This is the one surface whose entire content is
 * produced by you, and it is built around that in three ways worth naming,
 * because each of them is a thing the app deliberately does *not* do here.
 *
 * It never writes for you. There is no "expand this", no autocomplete on the
 * body, no suggested phrasing. The effect this feature exists to exploit — you
 * remember what you generated far better than what you read — evaporates the
 * moment something else finishes the sentence.
 *
 * It asks for the relation, not just the link. The composer's second field is
 * always "and why", because "these two are related" is a filing decision and
 * teaches nobody anything, while "both are breadth-limited search without a
 * value estimate" is the understanding itself.
 *
 * It asks how well you have it, and then comes back to check. The confidence
 * you give a thought sets when it returns; what happens when it returns is
 * that you restate it from memory before seeing what you wrote.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { RELATIONS } from '../components/notebook/AnchorPicker'
import Composer from '../components/notebook/Composer'
import Questions from '../components/notebook/Questions'
import NoteThumb from '../components/notebook/NoteThumb'
import { Spinner } from '../components/ui'
import { useStore } from '../store'
import type { Thought } from '../types'
import { FilterChip, Segmented } from '../components/controls'
import NotesShelf from './NotesShelf'

type View = 'cards' | 'list'
const VIEW_KEY = 'workbench.notebook.view'

/** Cards or the list — the list is the one All notes has, for this project. */
function ViewSwitch({ view, onChange }: { view: View; onChange: (v: View) => void }) {
  return (
    <div className="seg" role="tablist" aria-label="Show notes as">
      <button className={`seg-btn${view === 'cards' ? ' on' : ''}`} onClick={() => onChange('cards')} title="Notes as cards">▦ cards</button>
      <button className={`seg-btn${view === 'list' ? ' on' : ''}`} onClick={() => onChange('list')}
        title="Notes as a list, like All notes: filter by kind, sort, star, file, tag, and change a note's kind">☰ list</button>
    </div>
  )
}

/** The tags a note is found by: what the composer offers in one click.
 *  Other tags you use often follow. (Your verdict on a paper is not a note:
 *  it lives with the paper, in its Guide and the library.) */
const TAGS: { key: string; label: string; hint: string }[] = [
  { key: '', label: 'everything', hint: '' },
  { key: 'insight', label: 'insight', hint: 'something clicked' },
  { key: 'limitation', label: 'limitation', hint: 'where a paper or an idea stops working' },
  { key: 'critique', label: 'critique', hint: 'what you do not believe' },
  { key: 'open question', label: 'open question', hint: 'something still to find out' },
]

export default function Notebook() {
  const projectId = useStore((s) => s.projectId)
  const [params] = useSearchParams()

  const [thoughts, setThoughts] = useState<Thought[] | null>(null)
  const [tag, setTag] = useState('')
  const [q, setQ] = useState('')
  const [mine, setMine] = useState(false)
  const [writing, setWriting] = useState(false)
  const [view, setViewState] = useState<View>(() => (localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'cards'))
  /** Bumped when a note is written from the list, so the list reloads. */
  const [saved, setSaved] = useState(0)
  const setView = (v: View) => { localStorage.setItem(VIEW_KEY, v); setViewState(v) }
  const navigate = useNavigate()
  // A link to one note (?t=…) now opens it to read, in its own tab.
  const asked = params.get('t')
  useEffect(() => {
    if (asked) navigate(`/note/${asked}`, { replace: true })
  }, [asked, navigate])

  const load = useCallback(async () => {
    const list = await api.thoughts({ q, project: mine ? undefined : projectId || undefined, limit: 300 })
    setThoughts(list.thoughts)
  }, [q, projectId, mine])

  useEffect(() => {
    const t = window.setTimeout(() => void load(), q ? 200 : 0)
    return () => window.clearTimeout(t)
  }, [load, q])


  /* The palette can ask for this by name, so arriving from ⌘K
     lands you in the thing you asked for rather than beside it. */
  useEffect(() => {
    if (params.get('write')) setWriting(true)
  }, [params])

  /* Keys, because this is a surface you work in rather than visit: `n` to
     write, `/` to search. Never while typing — a notebook
     whose shortcuts fire inside its own textareas is unusable. */
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as Element | null
      if (el?.closest?.('input, textarea, [contenteditable]')) return
      if (e.key === 'n') { e.preventDefault(); setWriting(true) }
      if (e.key === '/') {
        e.preventDefault()
        document.querySelector<HTMLInputElement>('.nb-bar .input')?.focus()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])

  const all = useMemo(() => thoughts ?? [], [thoughts])
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const t of all) for (const g of t.tags ?? []) c[g] = (c[g] ?? 0) + 1
    return c
  }, [all])
  // The tags you use besides the standing ones, most used first.
  const more = useMemo(() => Object.entries(counts)
    .filter(([g]) => !TAGS.some((t) => t.key === g)).sort((a, b) => b[1] - a[1]).slice(0, 6), [counts])
  const shown = useMemo(() => (tag ? all.filter((t) => (t.tags ?? []).includes(tag)) : all), [all, tag])


  const composer = writing && (
    <Composer
      fileUnder={params.has('under') ? params.get('under') ?? '' : undefined}
      onClose={() => setWriting(false)}
      onSaved={() => {
        setWriting(false)
        setSaved((n) => n + 1)
        void load()
      }}
    />
  )

  if (view === 'list') {
    return (
      <>
        <NotesShelf key={saved} toggle={<ViewSwitch view={view} onChange={setView} />} />
        {composer}
      </>
    )
  }

  return (
    <div className="view">
      <div className="toolbar">
        <ViewSwitch view={view} onChange={setView} />
        <button className="btn primary" onClick={() => setWriting(true)}>
          ＋ Write one
        </button>

        <input
          className="input grow"
          placeholder="search what you wrote…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />

        <FilterChip on={mine} onClick={() => setMine(!mine)}
          title="Thoughts filed under no project — the ones that are yours rather than a project's">
          all projects
        </FilterChip>
      </div>

      <div className="toolbar">
        <Segmented label="Tag" value={tag} onChange={setTag}
          options={[
            ...TAGS.map((k) => ({ key: k.key, label: k.label, title: k.hint, count: k.key ? counts[k.key] : undefined })),
            ...more.map(([g, n]) => ({ key: g, label: `#${g}`, title: `tagged ${g}`, count: n })),
          ]} />
      </div>

      <div className="view-body">
        {/* Above the pile, because an open question is only useful when it is
            in front of you — nobody goes looking for one. */}
        {!q && !tag && <Questions project={projectId} onChanged={load} />}

        {thoughts === null ? (
          <div className="pad"><Spinner label="opening the notebook" /></div>
        ) : shown.length === 0 ? (
          <Blank onWrite={() => setWriting(true)} searching={Boolean(q)} />
        ) : (
          <div className="nb-grid">
            {shown.map((t) => <NoteThumb key={t.id} thought={t} />)}
          </div>
        )}
      </div>

      {composer}

    </div>
  )
}

function Blank({ onWrite, searching }: { onWrite: () => void; searching: boolean }) {
  if (searching) {
    return (
      <div className="empty">
        <span className="glyph">⌕</span>
        <h3>Nothing matches</h3>
      </div>
    )
  }
  return (
    <div className="empty nb-blank">
      <span className="glyph">✎</span>
      <h3>Nothing written down yet</h3>
      <p>
        This is the other half of reading. A paper you understood and did not write down is a paper
        you will read again in a year — and the writing is not admin, it is the part that does the
        learning.
      </p>
      <p>
        The most useful thing to write is rarely a summary. It is what the thing reminded you of:
        the mechanism you have seen before under another name, the case where it would break, the
        step you would not have taken. Every one of those has somewhere to go here.
      </p>
      <button className="btn primary" onClick={onWrite}>Write the first one</button>
      <p className="micro dim" style={{ marginTop: 14 }}>
        You can also start one from the reader — select a passage and press <b>⇧T</b>.
      </p>
    </div>
  )
}

/** Shared with the reader's own compact rendering. */
export { RELATIONS }
