/**
 * ⌘K — one bar over everything.
 *
 * This app has grown eleven views, and the cost of that is not that any one of
 * them is hard to use; it is that finding the right one is a decision you make
 * before you can start. A palette collapses "which view holds this?" into
 * "what is it called?", which is the question you can actually answer about a
 * paper you read in March.
 *
 * Two rules keep it useful rather than decorative.
 *
 * It searches *across* the boundaries the navigation draws. Papers, your own
 * notes and your open questions come back in one list, because at the moment
 * of asking you do not know — and should not have to know — whether what you
 * are reaching for is something you read or something you wrote.
 *
 * Actions rank last but are always reachable by typing. A palette that ranks
 * commands above content becomes a menu you scroll, and the content is the
 * part that is hard to find.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { openPage } from '../desk'
import FindModes from './FindModes'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { projectPath, SECTIONS } from '../nav'
import { useStore } from '../store'
import type { Project, Thought } from '../types'

type Row =
  | { kind: 'paper'; id: string; label: string; hint: string }
  | { kind: 'note'; id: string; label: string; hint: string }
  | { kind: 'question'; id: string; label: string; hint: string }
  | { kind: 'concept'; id: string; label: string; hint: string }
  | { kind: 'project'; id: string; label: string; hint: string }
  | { kind: 'action'; id: string; label: string; hint: string; run: () => void }

const KIND_LABEL: Record<Row['kind'], string> = {
  paper: 'paper',
  note: 'note',
  question: 'open question',
  concept: '◆ concept',
  project: 'project',
  action: '',
}

export default function Palette({ onClose, initial = '', onSwitch }: {
  onClose: () => void
  initial?: string
  /** Over to Text everywhere, with what is typed. */
  onSwitch?: (q: string) => void
}) {
  const navigate = useNavigate()
  const { projects, projectId } = useStore()
  const current = projects.find((p) => p.id === projectId)
  const [q, setQ] = useState(initial)
  const [at, setAt] = useState(0)
  const [papers, setPapers] = useState<{ id: string; title: string; year: string }[]>([])
  const [notes, setNotes] = useState<Thought[]>([])
  const [questions, setQuestions] = useState<Thought[]>([])
  const [concepts, setConcepts] = useState<{ key: string; name: string; hint: string }[]>([])
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const term = q.trim()
    if (!term) {
      setPapers([]); setNotes([]); setQuestions([]); setConcepts([])
      return
    }
    const t = window.setTimeout(() => {
      // Ranked: how well the title names it (as typed, type-ahead, pinyin,
      // fuzzy), then papers whose abstract has the word; ties to the one you
      // were in most recently.
      void api.find(term, { kinds: 'paper', limit: 6, deep: true })
        .then((r) => setPapers(r.results.map((h) => ({ id: h.id, title: h.title, year: h.sub }))))
        .catch(() => setPapers([]))
      // Your ◆ concepts — labelled on a paper or marked in a note.
      void api.findMyConcepts(term).then((r) => setConcepts(r.concepts.slice(0, 4).map((c) => {
        const n = c.marks.length + (c.notes?.length ?? 0)
        return { key: c.key, name: c.name, hint: `${n} place${n === 1 ? '' : 's'}` }
      }))).catch(() => setConcepts([]))
      void api.thoughts({ q: term, limit: 6 }).then((r) => setNotes(r.thoughts)).catch(() => setNotes([]))
      void api.openQuestions().then((r) =>
        setQuestions(r.questions.filter((x) => x.title.toLowerCase().includes(term.toLowerCase())).slice(0, 4)),
      ).catch(() => setQuestions([]))
    }, 140)
    return () => window.clearTimeout(t)
  }, [q])

  const go = useCallback((to: string) => { navigate(to); onClose() }, [navigate, onClose])

  /* A section is always some project's, so its action says whose. With no
     project yet there is nothing to open but the portfolio. */
  const actions = useMemo<Row[]>(() => [
    ...(current
      ? [
          { kind: 'action' as const, id: 'write', label: 'Write a thought', hint: 'notebook',
            run: () => go(`${projectPath(current, 'notebook')}?write=1`) },
          ...SECTIONS.map((x) => ({
            kind: 'action' as const,
            id: `section-${x.key}`,
            label: `${current.name} › ${x.label}`,
            hint: x.key || 'project',
            run: () => go(projectPath(current, x.key)),
          })),
        ]
      : []),
    { kind: 'action', id: 'portfolio', label: 'Home — every project', hint: '', run: () => go('/') },
    { kind: 'action', id: 'new-project', label: 'New project', hint: 'portfolio', run: () => go('/?new=1') },
    { kind: 'action', id: 'library', label: 'All papers', hint: 'library', run: () => go('/library') },
    { kind: 'action', id: 'authors', label: 'Authors', hint: 'people', run: () => go('/authors') },
    { kind: 'action', id: 'reading-time', label: 'Reading time', hint: 'where the hours went', run: () => go('/reading-time') },
    { kind: 'action', id: 'settings', label: 'Settings', hint: '', run: () => go('/settings') },
  ], [go, current])

  const rows = useMemo<Row[]>(() => {
    const term = q.trim().toLowerCase()
    const out: Row[] = []

    /*
      Asking the library outright leads, whenever anything has been typed.
      ⌘K used to go straight to that search, and a palette that demoted it
      would have taken a working habit away in exchange for a longer list —
      here the habit is unchanged: ⌘K, the question, Enter.
    */
    if (q.trim()) {
      out.push({
        kind: 'action',
        id: 'ask',
        label: `Ask the whole library: “${q.trim()}”`,
        hint: 'search',
        run: () => go(`/search?q=${encodeURIComponent(q.trim())}`),
      })
    }

    // Then content — the half that is hard to find.
    for (const c of concepts) out.push({ kind: 'concept', id: c.name, label: c.name, hint: c.hint })
    for (const p of papers) out.push({ kind: 'paper', id: p.id, label: p.title, hint: String(p.year || '') })
    for (const t of questions) out.push({ kind: 'question', id: t.id, label: t.title || 'untitled', hint: '' })
    for (const t of notes) {
      if (questions.some((x) => x.id === t.id)) continue
      out.push({ kind: 'note', id: t.id, label: t.title || 'untitled', hint: t.kind })
    }
    for (const p of projects as Project[]) {
      if (term && !p.name.toLowerCase().includes(term)) continue
      if (p.id === projectId) continue
      out.push({ kind: 'project', id: p.id, label: p.name, hint: 'open' })
    }
    for (const a of actions) {
      if (!term || a.label.toLowerCase().includes(term) || a.hint.includes(term)) out.push(a)
    }
    return out.slice(0, 24)
  }, [q, papers, notes, questions, concepts, projects, projectId, actions])

  useEffect(() => setAt(0), [q])

  const choose = useCallback((row: Row) => {
    if (row.kind === 'action') return row.run()
    // A paper found here goes into the active window — the one you last
    // clicked into — as a tab does (desk.openPage).
    if (row.kind === 'paper') {
      if (!openPage(`/paper/${row.id}`, row.label, navigate))
        useStore.getState().toast('Every window is pinned — unpin one (📌 on its tab) to open this', 'err')
      return onClose()
    }
    if (row.kind === 'concept') {
      // The bank, across everything, found down to this concept.
      const p = current ?? projects[0]
      if (p) return go(`${projectPath(p, 'concept-bank')}?scope=everything&q=${encodeURIComponent(row.id)}`)
      return onClose()
    }
    if (row.kind === 'project') {
      const p = projects.find((x) => x.id === row.id)
      return go(p ? projectPath(p) : '/')
    }
    go(`/notebook?t=${row.id}`)
  }, [go, projects, current, navigate, onClose])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onClose()
      if (e.key === 'Tab' && !e.shiftKey && onSwitch) { e.preventDefault(); return onSwitch(q) }
      if (e.key === 'ArrowDown') { e.preventDefault(); setAt((n) => Math.min(rows.length - 1, n + 1)) }
      if (e.key === 'ArrowUp') { e.preventDefault(); setAt((n) => Math.max(0, n - 1)) }
      if (e.key === 'Enter' && rows[at]) { e.preventDefault(); choose(rows[at]) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [rows, at, choose, onClose, onSwitch, q])

  useEffect(() => {
    list.current?.querySelector('.pal-row.on')?.scrollIntoView({ block: 'nearest' })
  }, [at])

  return (
    <div className="backdrop pal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Find anything">
        {onSwitch && <FindModes mode="go" onSwitch={() => onSwitch(q)} />}
        <input
          className="pal-input"
          autoFocus
          value={q}
          placeholder="Find a paper, a note, a question — or type what you want to do"
          onChange={(e) => setQ(e.target.value)}
          aria-label="Find anything"
        />
        <div className="pal-list" ref={list}>
          {rows.map((r, i) => (
            <button
              key={`${r.kind}-${r.id}`}
              className={`pal-row${i === at ? ' on' : ''} ${r.kind}`}
              onMouseEnter={() => setAt(i)}
              onClick={() => choose(r)}
            >
              <span className="pal-label">{r.label}</span>
              <span className="pal-kind">{KIND_LABEL[r.kind] || r.hint}</span>
            </button>
          ))}
          {!rows.length && (
            <p className="hint" style={{ padding: '14px 16px' }}>
              {q.trim() ? <>Nothing by that name — <kbd>⇥</kbd> to look for it as text everywhere.</> : 'Papers, your notes, your open questions and every view — in one place. ⇥ for exact text everywhere.'}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
