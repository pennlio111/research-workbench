/**
 * ⌘F — find in everything.
 *
 * ⌘K finds a *thing* by its name. This finds a *string* wherever it occurs:
 * every line of every paper's pages, every abstract, mark, note, idea and
 * parsed record that contains it, with the line around each match and one
 * keystroke to go there. It is grep, not search: exact, exhaustive, substrings
 * and Chinese included, and it can be case-sensitive, whole-word or a regex.
 *
 * Keys: ↑ ↓ move, ⏎ opens, ⌘⏎ opens beside, ⌥C / ⌥W / ⌥R flip case, word,
 * regex, Esc closes. In the reader ⌘F stays find-in-this-paper, and ⌘⇧F opens
 * this from anywhere.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { openPage, openSplit } from '../desk'
import { useStore } from '../store'
import type { GrepGroup, GrepKind, GrepResult } from '../types'
import { Spinner } from './ui'
import FindModes from './FindModes'

const KIND_LABEL: Record<GrepKind, string> = {
  title: 'title',
  page: 'page',
  abstract: 'abstract',
  mark: 'your mark',
  note: 'paper note',
  thought: 'your note',
  idea: 'idea',
  advance: 'parsed',
}
const KIND_ORDER: GrepKind[] = ['page', 'title', 'abstract', 'mark', 'thought', 'note', 'idea', 'advance']

const LAST = 'workbench.grep'
type Opts = { regex: boolean; case: boolean; word: boolean; here: boolean }
const loadOpts = (): Opts => {
  try {
    return { regex: false, case: false, word: false, here: false, ...JSON.parse(localStorage.getItem(LAST) ?? '{}') }
  } catch {
    return { regex: false, case: false, word: false, here: false }
  }
}

/** Where a hit lives. A page opens the reader on that page with the find box
 *  already holding the string, so the match is lit when it lands. */
function hrefOf(g: GrepGroup, q: string, regex: boolean): { path: string; title: string } {
  const find = regex ? '' : `&find=${encodeURIComponent(q)}`
  switch (g.kind) {
    case 'thought':
      return { path: `/note/${g.ref_id}`, title: g.title || 'Note' }
    case 'idea':
      return { path: `/studio?idea=${g.ref_id}`, title: g.title || 'Idea' }
    case 'mark':
      return { path: `/paper/${g.paper_id}?mark=${g.ref_id}`, title: g.title }
    case 'page':
      return { path: `/paper/${g.paper_id}?page=${g.page}${find}`, title: g.title }
    default:
      return { path: `/paper/${g.paper_id}?${find.slice(1)}`, title: g.title }
  }
}

export default function Grep({ onClose, initial = '', onSwitch }: {
  onClose: () => void
  initial?: string
  /** Over to Go to, with what is typed. */
  onSwitch?: (q: string) => void
}) {
  const navigate = useNavigate()
  const projectId = useStore((s) => s.projectId)
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId))
  const [q, setQ] = useState(initial || sessionStorage.getItem(LAST) || '')
  const [opts, setOpts] = useState<Opts>(loadOpts)
  const [kind, setKind] = useState<GrepKind | ''>('')
  const [res, setRes] = useState<GrepResult | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [at, setAt] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  useEffect(() => {
    input.current?.select()
  }, [])
  useEffect(() => {
    localStorage.setItem(LAST, JSON.stringify(opts))
  }, [opts])
  useEffect(() => {
    sessionStorage.setItem(LAST, q)
  }, [q])

  // Ask on every keystroke, a beat after typing stops; only the latest answer lands.
  const seq = useRef(0)
  useEffect(() => {
    const term = q
    if (!term.trim()) {
      setRes(null)
      setErr('')
      return
    }
    const n = ++seq.current
    const h = window.setTimeout(() => {
      setBusy(true)
      api.grep({ q: term, regex: opts.regex, case: opts.case, word: opts.word,
        project: opts.here ? projectId : '', kind })
        .then((r) => {
          if (n !== seq.current) return
          setRes(r)
          setErr('')
          setAt(0)
        })
        .catch((e: Error) => n === seq.current && setErr(e.message.replace(/^\d+\s*/, '')))
        .finally(() => n === seq.current && setBusy(false))
    }, 140)
    return () => window.clearTimeout(h)
  }, [q, opts, kind, projectId])

  /** Every line, in order, for the arrow keys. */
  const rows = useMemo(() => (res?.groups ?? []).flatMap((g, gi) => g.lines.map((_, li) => ({ gi, li }))), [res])

  const open = (gi: number, beside = false) => {
    const g = res?.groups[gi]
    if (!g) return
    const { path, title } = hrefOf(g, q, opts.regex)
    if (beside) openSplit(path, title)
    else if (g.kind === 'page' || g.kind === 'mark' || g.kind === 'title' || g.kind === 'abstract' || g.kind === 'advance')
      // A paper: never over the one being read, nor into a pinned window.
      void (openPage(path, title, navigate) || useStore.getState().toast('Every window is pinned — unpin one (📌 on its tab) to open this', 'err'))
    else navigate(path)
    onClose()
  }

  useEffect(() => {
    list.current?.querySelector('.grep-line.on')?.scrollIntoView({ block: 'nearest' })
  }, [at])

  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose() }
    else if (e.key === 'Tab' && !e.shiftKey && onSwitch) { e.preventDefault(); e.stopPropagation(); onSwitch(q) }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(rows.length - 1, i + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)) }
    else if (e.key === 'Enter' && rows[at]) { e.preventDefault(); open(rows[at].gi, e.metaKey || e.ctrlKey) }
    else if (e.altKey && ['c', 'w', 'r', 'ç', '∑', '®'].includes(e.key.toLowerCase())) {
      e.preventDefault()
      const k = { c: 'case', 'ç': 'case', w: 'word', '∑': 'word', r: 'regex', '®': 'regex' }[e.key.toLowerCase()] as keyof Opts
      setOpts((o) => ({ ...o, [k]: !o[k] }))
    }
  }

  const counts = res?.counts ?? {}
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  let row = -1

  return (
    <div className="backdrop grep-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="grep" role="dialog" aria-label="Find in everything">
        {onSwitch && <FindModes mode="text" onSwitch={() => onSwitch(q)} />}
        <div className="grep-bar">
          <span className="grep-glyph" aria-hidden>⌕</span>
          <input ref={input} className="grep-input" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key}
            placeholder="Find in every paper, mark, note and idea…" spellCheck={false} autoComplete="off" />
          {busy && <Spinner />}
          <div className="grep-toggles">
            <button className={opts.case ? 'on' : ''} onClick={() => setOpts((o) => ({ ...o, case: !o.case }))} title="Match case (⌥C)">Aa</button>
            <button className={opts.word ? 'on' : ''} onClick={() => setOpts((o) => ({ ...o, word: !o.word }))} title="Whole word (⌥W)"><u>ab</u></button>
            <button className={opts.regex ? 'on' : ''} onClick={() => setOpts((o) => ({ ...o, regex: !o.regex }))} title="Regular expression (⌥R)">.*</button>
          </div>
        </div>

        <div className="grep-filters">
          <button className={`grep-kind${kind === '' ? ' on' : ''}`} onClick={() => setKind('')}>
            all{total ? <span className="grep-n">{total.toLocaleString()}</span> : null}
          </button>
          {KIND_ORDER.filter((k) => counts[k]).map((k) => (
            <button key={k} className={`grep-kind${kind === k ? ' on' : ''}`} onClick={() => setKind(kind === k ? '' : k)}>
              {KIND_LABEL[k]}<span className="grep-n">{counts[k]!.toLocaleString()}</span>
            </button>
          ))}
          <div className="topbar-spacer" />
          {project && (
            <button className={`grep-kind${opts.here ? ' on' : ''}`} onClick={() => setOpts((o) => ({ ...o, here: !o.here }))}
              title="Only this project's papers, notes and ideas">
              {opts.here ? `in ${project.name}` : 'everywhere'}
            </button>
          )}
        </div>

        <div className="grep-list" ref={list}>
          {err && <div className="grep-empty err">{err}</div>}
          {!err && res && res.groups.length === 0 && <div className="grep-empty">No match{opts.here ? ` in ${project?.name}` : ''}.</div>}
          {!err && !res && <div className="grep-empty">Exact text, anywhere — a phrase, a number, a symbol, Chinese, or a regex with .*</div>}
          {res?.groups.map((g, gi) => {
            const head = (
              <div className="grep-head" onClick={() => open(gi)} title="Open">
                <span className={`grep-tag k-${g.kind}`}>{KIND_LABEL[g.kind]}</span>
                <span className="grep-title">{g.title || 'untitled'}</span>
                {g.kind === 'page' && <span className="grep-page">p.{g.page}</span>}
                <span className="grep-count">{g.n > g.lines.length ? `${g.lines.length} of ${g.n}` : g.n}</span>
              </div>
            )
            return (
              <div key={`${g.kind}-${g.paper_id}-${g.ref_id}`} className="grep-group">
                {head}
                {g.lines.map((l, li) => {
                  row++
                  const me = row
                  return (
                    <div key={li} className={`grep-line${me === at ? ' on' : ''}`}
                      onMouseEnter={() => setAt(me)} onClick={(e) => open(gi, e.metaKey || e.ctrlKey)}>
                      {l.head && '…'}{l.text.slice(0, l.at)}<mark>{l.text.slice(l.at, l.at + l.len)}</mark>{l.text.slice(l.at + l.len)}{l.tail && '…'}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>

        <div className="grep-foot">
          {res && (
            <span>
              {res.matches.toLocaleString()} match{res.matches === 1 ? '' : 'es'} in {res.places.toLocaleString()} place{res.places === 1 ? '' : 's'}
              {res.truncated ? ' — showing the first; narrow it down' : ''} · {res.ms} ms
              {res.indexing ? ' · still indexing some papers' : ''}
            </span>
          )}
          <div className="topbar-spacer" />
          <span><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>⏎</kbd> open · <kbd>⌘⏎</kbd> beside · <kbd>esc</kbd></span>
        </div>
      </div>
    </div>
  )
}
