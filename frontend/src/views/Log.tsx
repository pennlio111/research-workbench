import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { RepoMarkdown, usePoll } from '../components/RepoStatus'
import { Empty, Modal, Spinner } from '../components/ui'
import { projectPath } from '../nav'
import { useStore, withToast } from '../store'
import type { LogEntry, ResearchNote } from '../types'
import { FilterChip } from '../components/controls'

const SOURCES: { key: LogEntry['source']; label: string; hint: string }[] = [
  { key: 'step', label: 'steps', hint: 'Actions on the trajectory, with what they showed' },
  { key: 'decision', label: 'decisions', hint: 'Dated rows of the decisions note' },
  { key: 'note', label: 'notes', hint: 'Dated headings and lines of the other notes' },
  { key: 'commit', label: 'commits', hint: 'The latest commits of the branch checked out' },
]

const dayOnly = (at: string) => !at.includes('T')
/** The reader's own day, for a moment; the record's, for a day. */
const dayOf = (e: LogEntry) => {
  if (dayOnly(e.at)) return e.at
  const d = new Date(e.at)
  return Number.isNaN(d.getTime())
    ? e.at.slice(0, 10)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const clock = (e: LogEntry) =>
  dayOnly(e.at) ? '' : new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const heading = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d || 1).toLocaleDateString(undefined,
    d ? { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' } : { year: 'numeric', month: 'long' })
}
/** A text with the changes it states picked out. */
function Marked({ text, spans }: { text: string; spans: string[] }) {
  const out: (string | JSX.Element)[] = []
  let rest = text
  for (const [i, s] of spans.entries()) {
    const at = rest.indexOf(s)
    if (at < 0) continue
    out.push(rest.slice(0, at), <mark key={i}>{s}</mark>)
    rest = rest.slice(at + s.length)
  }
  return <>{out}{rest}</>
}
const figure = (n: number) => String(Math.round(n * 10000) / 10000)
const worth = (unit = '') => (/^[%/]/.test(unit) ? unit : unit && ` ${unit}`)

/** Sortable: a moment by the clock, a day after the moments in it. */
const rank = (e: LogEntry) => `${dayOf(e)}|${dayOnly(e.at) ? '99' : String(new Date(e.at).getTime()).padStart(15, '0')}`

/**
 * What was done here, and when: a plain list, out of the repo's own record.
 *
 * Nothing is written on this page and nothing is summarised. A time is shown
 * only when the record gives one; a day when it gives a day; and a step whose
 * only date is when it was written down says that.
 */
export default function LogView({ viewSwitch }: { viewSwitch?: ReactNode } = {}) {
  const { projectId, projects } = useStore()
  const project = projects.find((p) => p.id === projectId)
  const [data, setData] = useState<{ entries: LogEntry[]; bound: boolean; commit_limit: number } | null>(null)
  const [failed, setFailed] = useState('')
  const [on, setOn] = useState<Set<LogEntry['source']>>(new Set(['step', 'decision', 'note']))
  const [words, setWords] = useState('')
  const [oldest, setOldest] = useState(false)
  const [gains, setGains] = useState(false)
  const [note, setNote] = useState<ResearchNote | null>(null)
  const current = useRef(projectId)
  current.current = projectId

  const load = useCallback(async () => {
    if (!projectId) return
    try {
      const d = await api.projectLog(projectId)
      if (current.current !== projectId) return
      setData(d)
      setFailed('')
    } catch (e) {
      if (current.current === projectId) setFailed(e instanceof Error ? e.message : String(e))
    }
  }, [projectId])

  useEffect(() => {
    setData(null)
    setNote(null)
    void load()
  }, [load])
  usePoll(!!data?.bound, load)

  const shown = useMemo(() => {
    const ask = words.toLowerCase().split(/\s+/).filter(Boolean)
    const rows = (data?.entries ?? []).filter((e) => {
      if (gains ? !e.gain : !on.has(e.source)) return false
      const hay = `${e.text} ${e.detail} ${e.refs.join(' ')} ${e.path} ${e.title ?? ''}`.toLowerCase()
      return ask.every((w) => hay.includes(w))
    }).sort((a, b) => rank(a).localeCompare(rank(b)) || a.line - b.line)
    if (!oldest) rows.reverse()
    const days: { day: string; rows: LogEntry[] }[] = []
    for (const e of rows) {
      const day = dayOf(e)
      const last = days[days.length - 1]
      if (last?.day === day) last.rows.push(e)
      else days.push({ day, rows: [e] })
    }
    return { days, n: rows.length }
  }, [data, on, words, oldest, gains])

  if (!project) return null
  if (!data) return <div className="view"><div className="pad">{failed ? <p className="ov-empty">The log could not be read: {failed}</p> : <Spinner label="reading the log" />}</div></div>

  const count = (s: LogEntry['source']) => data.entries.filter((e) => e.source === s).length
  const asText = () =>
    shown.days.map((d) => [d.day, ...d.rows.map((e) =>
      `  ${(clock(e) || '--:--').padEnd(6)}${e.when === 'logged' ? '(logged) ' : ''}${e.refs.length ? `${e.refs.join(' ')} ` : ''}${e.text}${e.detail ? ` — ${e.detail}` : ''}${e.gain?.kind === 'measured' ? ` [gain: ${e.gain.name} ${figure(e.gain.from!)} -> ${figure(e.gain.to!)}${worth(e.gain.unit)}]` : ''}  [${e.source}${e.path ? ` ${e.path}` : ''}]`)].join('\n')).join('\n\n')
  const copy = () => withToast(navigator.clipboard.writeText(asText()), `Copied ${shown.n} lines`)
  // What is on the page, as a file: the same lines Copy puts on the clipboard.
  const download = () => {
    const url = URL.createObjectURL(new Blob([`# ${project.name}: log\n\n${shown.days.length ? asText().replace(/^(?=\S)/gm, '## ').replace(/^ {2}/gm, '- ') : ''}\n`], { type: 'text/markdown' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${project.key || project.id}-log.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="view">
      <div className="toolbar">
        {viewSwitch}
        {SOURCES.map((s) => (
          <FilterChip key={s.key} on={on.has(s.key)} title={s.hint} disabled={count(s.key) === 0}
            count={`${count(s.key)}${s.key === 'commit' && count(s.key) >= data.commit_limit ? '+' : ''}`}
            onClick={() => setOn((was) => {
              const next = new Set(was)
              if (!next.delete(s.key)) next.add(s.key)
              return next
            })}>
            {s.label}
          </FilterChip>
        ))}
        <FilterChip on={gains} tone="ok" count={data.entries.filter((e) => e.gain).length}
          disabled={!data.entries.some((e) => e.gain)}
          title="Steps whose key metric beat the one before it on their line, or that worked and say what changed"
          onClick={() => setGains(!gains)}>
          gains
        </FilterChip>
        <input className="input tq-search" type="search" placeholder="Search the log" aria-label="Search the log"
          value={words} onChange={(e) => setWords(e.target.value)} />
        <div className="topbar-spacer" />
        <span className="tq-found"><b>{shown.n}</b> lines</span>
        <button className="btn tiny" onClick={() => setOldest(!oldest)}>{oldest ? 'oldest first' : 'newest first'}</button>
        <button className="btn tiny" onClick={copy} disabled={shown.n === 0}>Copy</button>
        <button className="btn tiny" onClick={download} disabled={shown.n === 0}>Download .md</button>
      </div>

      <div className="view-body pad">
        {failed && <div className="repo-notice bad" role="status"><span>The log could not be read again: {failed}. Showing the last one.</span></div>}
        {shown.n === 0 ? (
          <Empty glyph="☰" title={data.entries.length === 0 ? 'Nothing dated yet' : 'Nothing matches'}>
            {data.entries.length > 0 ? 'Turn on another source, or clear the search.'
              : data.bound ? 'The log is read from the trajectory, the dated lines of the notes in .research/project.json, and the commits.'
                : 'Steps logged on the trajectory appear here. With a repo bound in the settings, so do its notes and commits.'}
          </Empty>
        ) : (
          <div className="rlog">
            {shown.days.map((d) => (
              <section key={d.day}>
                <h2>{heading(d.day)}</h2>
                <ol>
                  {d.rows.map((e, i) => (
                    <li key={[e.source, e.at, e.path, e.line, e.refs.join(), e.text, i].join('|')} className={e.gain ? 'gained' : undefined}>
                      <time dateTime={e.at} title={e.when === 'logged' ? 'When it was written down; the record does not say when it happened' : e.note || undefined}>
                        {clock(e) || '—'}{e.when === 'logged' && <i>logged</i>}
                      </time>
                      <span className={`rlog-src ${e.source}`}>{e.source}</span>
                      <span className="rlog-text">
                        {e.refs.map((r) => (
                          <Link key={r} className="mono" to={`${projectPath(project, 'trajectory')}?node=${encodeURIComponent(r)}`}>{r}</Link>
                        ))}
                        {e.text}
                        {e.detail && <span className="rlog-detail"> — <Marked text={e.detail} spans={e.gain?.spans ?? []} /></span>}
                        {e.gain?.kind === 'measured' && (
                          <span className="rlog-gain" title={`Against ${e.gain.vs}, the last step on its line with this metric`}>
                            {e.gain.name} {figure(e.gain.from!)} → <b>{figure(e.gain.to!)}{worth(e.gain.unit)}</b>
                          </span>
                        )}
                        {e.note && <span className="rlog-detail"> ({e.note})</span>}
                        {e.source === 'commit' && <span className="rlog-from mono">{e.path}</span>}
                        {(e.source === 'note' || e.source === 'decision') && (
                          <button className="rlog-from" title={`${e.path}, line ${e.line}`}
                            onClick={async () => {
                              const r = await withToast(api.researchNote(projectId, e.path))
                              if (r && current.current === projectId) setNote(r)
                            }}>
                            {e.title}
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
      </div>

      {note && (
        <Modal title={note.title} wide onClose={() => setNote(null)}
          footer={<button className="btn" onClick={() => setNote(null)}>Close</button>}>
          <div className="tiny faint mono">{note.path} · read-only</div>
          <RepoMarkdown text={note.text} nodeIds={note.node_ids} project={project} />
        </Modal>
      )}
    </div>
  )
}
