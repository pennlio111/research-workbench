import { openPage } from '../../desk'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import { HaveMark } from '../WhatsNew'
import { Spinner } from '../ui'
import type { AskTool, PaperHit } from '../../types'

/**
 * The Ask box's slash commands: the things a reading companion should be able
 * to do that a model answering from one paper cannot.
 *
 * A command is typed where a question is typed, because that is where the need
 * arrives — "find me that paper" comes up halfway through a conversation about
 * this one. Its result lands in the same thread, as cards you can act on, and
 * goes back to the model as text, so the next question can be about it.
 */
export const COMMANDS = [
  { name: 'search', args: '<title, topic, DOI or arXiv id>', hint: 'Find papers outside this one' },
  { name: 'related', args: '', hint: 'Papers that cite this one, most cited first' },
  { name: 'library', args: '<words>', hint: 'Search your own library' },
  { name: 'diagram', args: '<what to draw>', hint: 'Draw a diagram of part of this paper' },
] as const

/** Commands the model answers itself, with the paper in front of it, rather
 *  than ones the panel runs against an index. */
export const MODEL_COMMANDS: Record<string, string> = { diagram: 'diagram' }


/** `/search foo` → { name: 'search', arg: 'foo' }. Null for anything else;
 *  an unknown `/word` comes back with `known: false` so it can be explained. */
export function parseCommand(text: string): { name: string; arg: string; known: boolean } | null {
  const m = /^\/([a-z-]+)\b\s*([\s\S]*)$/i.exec(text.trim())
  if (!m) return null
  const name = m[1].toLowerCase()
  return { name, arg: m[2].trim(), known: COMMANDS.some((c) => c.name === name) }
}

/** The commands that start with what has been typed after the slash. */
export function matchCommands(draft: string) {
  const m = /^\/([a-z-]*)$/i.exec(draft)
  if (!m) return []
  return COMMANDS.filter((c) => c.name.startsWith(m[1].toLowerCase()))
}

/** Commands the model wrote into an answer, in backticks, ready to run. */
export function suggestedCommands(answer: string): string[] {
  const out: string[] = []
  for (const m of answer.matchAll(/`(\/(?:search|related|library|diagram)\b[^`\n]*)`/g)) {
    const cmd = m[1].trim()
    // A command mentioned in passing ("`/search` only queries papers") is not
    // one to run: only offer it when it carries what it needs.
    const parsed = parseCommand(cmd)
    const needs = COMMANDS.find((c) => c.name === parsed?.name)?.args
    if (needs && !parsed?.arg) continue
    if (!out.includes(cmd)) out.push(cmd)
  }
  return out.slice(0, 3)
}

/** Run one. `library` is answered from the library itself, the others by the
 *  server, which checks every hit against the library before returning it. */
export async function runCommand(
  name: string,
  arg: string,
  ctx: { paperId: string; projectId: string },
): Promise<Omit<AskTool, 'command' | 'query' | 'pending'>> {
  if (name === 'related') {
    const r = await api.related(ctx.paperId, ctx.projectId)
    return { hits: r.results, total: r.total, error: r.error }
  }
  if (name === 'library') {
    const r = await api.papers({ q: arg })
    return {
      hits: r.papers.slice(0, 10).map((p) => ({
        ref: p.id,
        title: p.title,
        authors: p.authors ?? [],
        year: p.year ?? null,
        venue: p.venue ?? '',
        citation_count: p.citation_count ?? 0,
        abstract: '',
        url: '',
        in_library: p.id,
      })),
      total: r.total,
    }
  }
  const r = await api.lookup(arg, ctx.projectId)
  return { hits: r.results, error: r.error, note: r.note }
}

/** What the model is told a command returned — numbered, so "the second one"
 *  means something in the next question. */
export function summarize(tool: AskTool): string {
  const head =
    tool.command === 'related'
      ? `[papers citing this one]${tool.total ? ` ${tool.total} in all, most cited shown` : ''}`
      : tool.command === 'library'
        ? `[library results] for "${tool.query}"`
        : `[search results] for "${tool.query}"`
  if (tool.error) return `${head}\n${tool.error}`
  if (!tool.hits.length) return `${head}\nNothing found.`
  const lines = tool.hits.map((h, i) => {
    const bits = [
      h.year ?? 'n.d.',
      h.venue,
      h.citation_count ? `${h.citation_count} citations` : '',
      h.in_library ? 'already in the library' : '',
    ].filter(Boolean)
    return `${i + 1}. ${h.title} (${bits.join(', ')})${h.url ? ` — ${h.url}` : ''}`
  })
  return `${head}\n${lines.join('\n')}`
}

const LABEL: Record<string, string> = {
  search: 'Search results',
  related: 'Papers citing this one',
  library: 'In your library',
}

/** A command's result in the thread: a short list of papers you can open or add. */
export function ToolResult({ tool, onAdded }: { tool: AskTool; onAdded: (i: number, paperId: string) => void }) {
  return (
    <div className="ask-tool">
      <div className="ask-tool-head">
        <span>{LABEL[tool.command] ?? tool.command}</span>
        {tool.query && tool.command !== 'related' && <span className="ask-tool-q">“{tool.query}”</span>}
        {tool.total && tool.total > tool.hits.length ? (
          <span className="ask-tool-n">{tool.hits.length} of {tool.total.toLocaleString()}</span>
        ) : null}
      </div>
      {tool.pending ? (
        <div className="ask-tool-wait">
          <Spinner /> {tool.command === 'library' ? 'Searching your library…' : tool.command === 'related' ? 'Looking up who cites it…' : 'Searching paper indexes…'}
        </div>
      ) : tool.error ? (
        <div className="ask-tool-empty">{tool.error}</div>
      ) : tool.hits.length === 0 ? (
        <div className="ask-tool-empty">Nothing found. Try the exact title, or a DOI or arXiv id.</div>
      ) : (
        <>
        {tool.note && <div className="ask-tool-note">{tool.note}</div>}
        <ol className="ask-hits">
          {tool.hits.map((h, i) => (
            <Hit key={`${h.ref}-${i}`} h={h} onAdded={(id) => onAdded(i, id)} />
          ))}
        </ol>
        </>
      )}
    </div>
  )
}

function Hit({ h, onAdded }: { h: PaperHit; onAdded: (paperId: string) => void }) {
  const navigate = useNavigate()
  const { projectId, projects, reloadProjects } = useStore()
  const project = projects.find((p) => p.id === projectId)
  const [adding, setAdding] = useState(false)

  const add = async () => {
    setAdding(true)
    // The server's duplicate check decides: a paper already in the library is
    // filed, never fetched twice.
    const r = await withToast(
      api.addPaper({ ref: h.ref, project_id: projectId || undefined, with_pdf: true }),
      project ? `Added to ${project.name}` : 'Added to library',
    )
    setAdding(false)
    if (r) {
      onAdded(r.paper.id)
      void reloadProjects()
    }
  }

  const meta = [
    h.authors.slice(0, 2).join(', ') + (h.authors.length > 2 ? ' et al.' : ''),
    h.year,
    h.top_venue || h.venue,
    h.citation_count ? `${h.citation_count.toLocaleString()} cited` : '',
  ].filter(Boolean)

  return (
    <li className="ask-hit">
      <div className="ask-hit-title">
        {h.url ? (
          <a href={h.url} target="_blank" rel="noreferrer" title="Open the paper's page">
            {h.title}
          </a>
        ) : (
          h.title
        )}
      </div>
      <div className="ask-hit-meta">{meta.join(' · ')}</div>
      <div className="ask-hit-acts">
        <HaveMark p={h} />
        <span className="ask-acts-gap" />
        {h.in_library ? (
          <button className="ask-act" onClick={() => openPage(`/paper/${h.in_library}`, h.title || 'Paper', navigate)} title="Open it in the reader">
            open
          </button>
        ) : (
          <button
            className="ask-act strong"
            onClick={() => void add()}
            disabled={adding}
            title={project ? `Add to the library and file under ${project.name}` : 'Add to the library'}
          >
            {adding ? 'adding…' : '+ add'}
          </button>
        )}
      </div>
    </li>
  )
}
