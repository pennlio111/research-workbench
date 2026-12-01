import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, stream } from '../api'
import { Empty, Markdown, Spinner, useDebounced } from '../components/ui'
import { useStore } from '../store'
import { track } from '../track'
import type { CorpusHit, CorpusResult, CorpusSearch, Source } from '../types'
import { FilterChip, PageHead, Segmented } from '../components/controls'

/**
 * The library asked as one thing.
 *
 * Two halves of the same question, deliberately on one screen. The left is
 * lookup — every place in every paper that mentions this, with the page it is
 * on. The right is an answer, written from those passages and citing them.
 *
 * They belong together because the honest failure mode of the right-hand side
 * is answering confidently from four irrelevant papers, and the only cheap
 * defence is having the retrieved passages visible beside the answer while it
 * is being written.
 */

const KIND_LABEL: Record<CorpusHit['kind'], string> = {
  page: 'page',
  abstract: 'abstract',
  note: 'your note',
  mark: 'your highlight',
  advance: 'parsed record',
}

/** `<<matched>>` from FTS5's snippet(), turned into something to look at. */
function Snippet({ text }: { text: string }) {
  const parts = useMemo(() => {
    const out: { text: string; hit: boolean }[] = []
    const re = /<<(.*?)>>/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false })
      out.push({ text: m[1], hit: true })
      last = m.index + m[0].length
    }
    if (last < text.length) out.push({ text: text.slice(last), hit: false })
    return out
  }, [text])
  return (
    <span className="snip">
      {parts.map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </span>
  )
}

function hitHref(paperId: string, hit: CorpusHit) {
  // A hit that knows its page opens the reader there. One that does not — a
  // note, a parsed record — opens the paper and lets the panel take it from
  // there, which is where those live.
  return hit.page ? `/#/paper/${paperId}?page=${hit.page}` : `/#/paper/${paperId}`
}

function Result({ row }: { row: CorpusResult }) {
  const [open, setOpen] = useState(false)
  const shown = open ? row.hits : row.hits.slice(0, 2)
  return (
    <li className="sr-row">
      <div className="sr-head">
        <Link className="sr-title" to={`/paper/${row.paper_id}`}>{row.title}</Link>
        <span className="sr-meta">
          {row.author_line}{row.year ? `, ${row.year}` : ''}
          {row.venue ? ` · ${row.venue}` : ''}
        </span>
      </div>
      <ul className="sr-hits">
        {shown.map((h, i) => (
          <li key={`${h.ref_id}-${i}`}>
            <a className={`sr-where k-${h.kind}`} href={hitHref(row.paper_id, h)}>
              {h.kind === 'page' ? `p${h.page}` : KIND_LABEL[h.kind]}
            </a>
            <Snippet text={h.snippet} />
          </li>
        ))}
      </ul>
      {row.n_hits > 2 && (
        <button className="btn ghost tiny" onClick={() => setOpen((v) => !v)}>
          {open ? 'fewer' : `${row.n_hits - 2} more in this paper`}
        </button>
      )}
    </li>
  )
}

/** The answer half: a question put to the whole library, cited back. */
function AskLibrary({ q, project }: { q: string; project: string }) {
  const [answer, setAnswer] = useState('')
  const [sources, setSources] = useState<Source[]>([])
  const [cited, setCited] = useState<Source[]>([])
  const [running, setRunning] = useState(false)
  const [writing, setWriting] = useState(false)
  const [wrote, setWrote] = useState<{ note_id: string; paper_id: string } | null>(null)
  const [error, setError] = useState('')
  const abort = useRef<AbortController | null>(null)

  const run = useCallback(async () => {
    if (!q.trim()) return
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setAnswer(''); setSources([]); setCited([]); setError(''); setWrote(null); setRunning(true)
    /* How long the question was and how many words it had, never the question.
       What you are searching for is the most identifying thing you type into
       this app, and the trace is written to a folder meant to be shareable. */
    track('search', {
      project_id: project,
      surface: 'search',
      meta: { chars: q.length, words: q.trim().split(/\s+/).length },
    })
    try {
      await stream('/ask', { messages: [{ role: 'user', content: q }], project_id: project },
        (e) => {
          if (e.type === 'sources') setSources(e.sources ?? [])
          else if (e.type === 'delta') setAnswer((a) => a + e.text)
          else if (e.type === 'done') setCited(e.cited ?? [])
          else if (e.type === 'error') setError(e.error)
        }, ctrl.signal)
    } catch (err) {
      if (!ctrl.signal.aborted) setError(String(err))
    } finally {
      if (!ctrl.signal.aborted) setRunning(false)
    }
  }, [q, project])

  useEffect(() => () => abort.current?.abort(), [])

  /**
   * The same question, asked with more patience.
   *
   * An answer is read once and closed; a synthesis is the thing you were going
   * to write out of the library anyway — organised by idea, ending in what the
   * papers disagree about — so it is filed as a note rather than printed here
   * and lost. From there it is ordinary markdown you own and can correct.
   */
  const write = useCallback(async () => {
    if (!q.trim()) return
    setWriting(true); setError(''); setWrote(null)
    try {
      const out = await api.synthesis({ question: q, project_id: project, limit: 40 })
      if (!out.markdown) { setError(out.detail || 'nothing matched'); return }
      setAnswer(out.markdown)
      setCited(out.sources)
      setWrote({ note_id: out.note_id, paper_id: out.sources[0]?.paper_id ?? '' })
    } catch (err) {
      setError(String(err))
    } finally {
      setWriting(false)
    }
  }, [q, project])

  const list = cited.length ? cited : sources
  return (
    <div className="ask-lib">
      <div className="ask-lib-top">
        <h3>Answer</h3>
        {running ? (
          <button className="btn tiny" onClick={() => { abort.current?.abort(); setRunning(false) }}>stop</button>
        ) : (
          <div className="ask-lib-btns">
            <button className="btn tiny" onClick={write} disabled={!q.trim() || writing}
                    title="A cited literature section, organised by idea, saved as a note">
              {writing ? 'writing…' : 'write it up'}
            </button>
            <button className="btn tiny primary" onClick={run} disabled={!q.trim() || writing}>
              {answer ? 'ask again' : 'ask the library'}
            </button>
          </div>
        )}
      </div>

      {!answer && !running && !error && (
        <p className="dim tiny">
          Search finds where a thing is written down. This reads the passages on the left and
          answers from them, citing each one — so every sentence can be followed back to a page.
        </p>
      )}

      {sources.length > 0 && (
        <p className="dim tiny">
          reading {sources.length} passages from {new Set(sources.map((s) => s.paper_id)).size} papers
        </p>
      )}
      {error && <p className="search-err tiny">{error}</p>}
      {wrote && (
        <p className="dim tiny">
          Saved as a note{wrote.paper_id ? <> on <a href={`/#/paper/${wrote.paper_id}`}>the first paper it cites</a></> : null} — edit it there.
        </p>
      )}
      {writing && <Spinner label="reading the library and writing" />}
      {answer && <div className="ask-lib-body"><Markdown>{answer}</Markdown></div>}
      {running && !answer && <Spinner label="reading" />}

      {list.length > 0 && !running && (
        <div className="ask-lib-src">
          <h4>{cited.length ? 'Cited' : 'Retrieved'}</h4>
          <ol>
            {list.map((s) => (
              <li key={s.tag}>
                <span className="tag">[{s.tag}]</span>
                <a href={s.page ? `/#/paper/${s.paper_id}?page=${s.page}` : `/#/paper/${s.paper_id}`}>
                  {s.title}
                </a>
                <span className="dim"> {s.page ? `p${s.page}` : KIND_LABEL[s.kind]}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}

const KINDS: { key: string; label: string }[] = [
  { key: '', label: 'everything' },
  { key: 'page', label: 'paper text' },
  { key: 'note,mark', label: 'my notes & marks' },
  { key: 'advance,abstract', label: 'summaries' },
]

export default function SearchView() {
  const [params, setParams] = useSearchParams()
  const projectId = useStore((s) => s.projectId)
  const [q, setQ] = useState(params.get('q') ?? '')
  const [kind, setKind] = useState('')
  const [scoped, setScoped] = useState(true)
  const [res, setRes] = useState<CorpusSearch | null>(null)
  const [busy, setBusy] = useState(false)
  const debounced = useDebounced(q, 220)
  const box = useRef<HTMLInputElement>(null)

  useEffect(() => { box.current?.focus() }, [])

  useEffect(() => {
    let live = true
    if (!debounced.trim()) { setRes(null); return }
    setBusy(true)
    api.searchLibrary(debounced, { project: scoped ? projectId : '', kind, limit: 40 })
      .then((r) => { if (live) setRes(r) })
      .finally(() => { if (live) setBusy(false) })
    return () => { live = false }
  }, [debounced, kind, scoped, projectId])

  useEffect(() => {
    const next = new URLSearchParams(params)
    if (q) next.set('q', q); else next.delete('q')
    setParams(next, { replace: true })
    // `params` is deliberately not a dependency: it changes identity on every
    // render and would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])

  const asking = Boolean(q.trim())

  return (
    // The app's own shape: a head that stays, a body that scrolls. Without it
    // the results column sets the width of the page and pushes the answer
    // beside it off the screen.
    <div className="view search-view">
      <PageHead title="Search">Every page of every stored paper, and everything you wrote about them.</PageHead>
      <div className="search-head">
        <input
          id="library-search-all"
          ref={box}
          className="search-input"
          value={q}
          placeholder="What does my library say about…"
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="search-filters">
          <Segmented label="Where to look" value={kind} onChange={setKind} options={KINDS} />
          {projectId && (
            <FilterChip on={scoped} onClick={() => setScoped((v) => !v)}>this project only</FilterChip>
          )}
          {res && (
            <span className="search-count dim">
              {res.total} paper{res.total === 1 ? '' : 's'}
              {res.matched === 'any' && ' · loosened to any of those words'}
              {res.total > res.shown ? ` · showing ${res.shown}` : ''}
              {res.remaining ? ` · ${res.remaining} still being indexed` : ''}
            </span>
          )}
        </div>
      </div>

      <div className={`view-body search-cols${asking ? '' : ' alone'}`}>
        <div className="search-results">
          {busy && !res && <Spinner label="searching" />}
          {!q.trim() && (
            <Empty glyph="⌕" title="Ask the whole library">
              Every page of every paper you have stored, plus your own notes, highlights and the
              parsed records — not just titles and abstracts. The thing you half-remember reading
              is usually in section 5. Ask it as a question and it will answer from those
              passages, citing each one.
            </Empty>
          )}
          {res && res.papers.length === 0 && q.trim() && !busy && (
            <Empty glyph="⌕" title={`Nothing matches “${q}”`}>
              Try fewer words, or different ones. If the paper is not in your library yet, the
              Library view can go and find it.
            </Empty>
          )}
          <ul className="sr-list">
            {res?.papers.map((row) => <Result key={row.paper_id} row={row} />)}
          </ul>
        </div>
        {/* An answer needs a question. Standing the panel there empty put a
            second explanation of the same feature beside the first one, with
            two buttons that could not be pressed, on a screen that had nothing
            on it yet. */}
        {asking && (
          <aside className="search-aside">
            <AskLibrary q={debounced} project={scoped ? projectId : ''} />
          </aside>
        )}
      </div>
    </div>
  )
}
