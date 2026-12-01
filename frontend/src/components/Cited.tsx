import { useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { PaperCite, Source } from '../types'

/** Where one tag points: a paper, and a page within it when there is one. */
interface Target {
  tag: string
  paper_id: string
  title: string
  /** 1-based page, or 0 when the passage is not a page of a PDF. */
  page: number
  /** Human phrase for the tooltip and the key — "p7", "abstract", "your note". */
  where: string
}

const KIND_WHERE: Record<string, string> = {
  note: 'your note',
  mark: 'your highlight',
  advance: 'parsed record',
  abstract: 'abstract',
  paper: 'whole paper',
}

function targetsOf(sources: Source[], papers: PaperCite[]): Map<string, Target> {
  const out = new Map<string, Target>()
  for (const s of sources) {
    out.set(s.tag, {
      tag: s.tag,
      paper_id: s.paper_id,
      title: s.title,
      page: s.page || 0,
      where: s.page ? `p${s.page}` : KIND_WHERE[s.kind] ?? s.kind,
    })
  }
  // Papers second. The two vocabularies do not collide — [S..] is a passage,
  // [P..] a whole paper — but the passage is the more precise of the two and
  // nothing here should be able to overwrite one.
  for (const p of papers) {
    if (!out.has(p.tag)) {
      out.set(p.tag, {
        tag: p.tag,
        paper_id: p.paper_id,
        title: p.title,
        page: 0,
        where: KIND_WHERE.paper,
      })
    }
  }
  return out
}

function hrefFor(t: Target): string {
  return t.page ? `/#/paper/${t.paper_id}?page=${t.page}` : `/#/paper/${t.paper_id}`
}

// [S17], the bracket that carries several at once — [S3, S12], [P6; P7] — and
// the same group in parentheses, which is what the model reaches for when it
// is naming a cluster of papers rather than sourcing one sentence.
// `(?!\()` leaves an ordinary markdown link's `[text](url)` alone.
const TAGS = /([[(])([SP]\d{1,3}(?:\s*[,;]\s*[SP]\d{1,3})*)([\])])(?!\()/g

const CLOSES: Record<string, string> = { '[': ']', '(': ')' }

function splitTags(inner: string): string[] {
  return inner.split(/\s*[,;]\s*/)
}

/**
 * Rewrite every known tag into a markdown link, leaving unknown ones alone.
 *
 * Rewriting rather than splitting the prose into pieces and rendering each:
 * every piece would be its own markdown document, so a paragraph reassembled
 * from a dozen of them loses the spaces at the seams and any list it was
 * sitting in. One pass through the renderer keeps it whole.
 *
 * The outer brackets stay literal — `[[S3](#wb-cite-S3)]` reads as `[S3]` with
 * only the tag itself clickable, which is what is already on the page.
 */
function linkTags(text: string, targets: Map<string, Target>): string {
  const rewrite = (chunk: string) =>
    chunk.replace(TAGS, (whole, open: string, inner: string, close: string) => {
      if (CLOSES[open] !== close) return whole
      const tags = splitTags(inner)
      // A bracket is unambiguously a citation, so one known tag is enough to
      // link it. A parenthesis is ordinary punctuation that happens to be
      // holding tags, so it has to be tags all the way through.
      const enough = open === '[' ? tags.some((t) => targets.has(t)) : tags.every((t) => targets.has(t))
      if (!enough) return whole
      const parts = tags.map((t) => (targets.has(t) ? `[${t}](#wb-cite-${t})` : t))
      return `${open}${parts.join(', ')}${close}`
    })
  // A fenced block is quoted, not written: a tag inside one is something the
  // model is showing you, and linking it would be a claim about it.
  return text
    .split(/(```[\s\S]*?```)/g)
    .map((chunk, i) => (i % 2 === 1 ? chunk : rewrite(chunk)))
    .join('')
}

/**
 * Markdown whose `[S17]` and `[P6]` citations you can click.
 *
 * A cross-paper answer is the kind a reader cannot check from memory — the
 * more papers a claim spans, the less able they are to say whether it holds.
 * The tags were always in the prose; landing them on the page they came from
 * is what turns a map of the corpus into something checkable.
 */
export function CitedMarkdown({
  children,
  sources = [],
  papers = [],
}: {
  children: string
  sources?: Source[]
  papers?: PaperCite[]
}) {
  const targets = useMemo(() => targetsOf(sources, papers), [sources, papers])
  const linked = useMemo(() => linkTags(children, targets), [children, targets])
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a({ href, children: kids }) {
            const m = /^#wb-cite-([SP]\d{1,3})$/.exec(href ?? '')
            const t = m ? targets.get(m[1]) : undefined
            if (!t) {
              return (
                <a href={href} target="_blank" rel="noreferrer">
                  {kids}
                </a>
              )
            }
            return (
              <a className="cite" href={hrefFor(t)} title={`${t.title} — ${t.where}`}>
                {kids}
              </a>
            )
          },
        }}
      >
        {linked}
      </ReactMarkdown>
    </div>
  )
}

/** Which tags a piece of prose actually used. */
function citedTags(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(TAGS)) {
    if (CLOSES[m[1]] !== m[3]) continue
    for (const t of splitTags(m[2])) out.add(t)
  }
  return out
}

/**
 * The key to the tags, under the prose.
 *
 * The inline link answers "where did this come from" one claim at a time; the
 * key answers "what was it reading" in one glance, and is where you notice
 * that eighteen passages produced four citations.
 */
export function CitationKey({
  text,
  sources = [],
  papers = [],
}: {
  text: string
  sources?: Source[]
  papers?: PaperCite[]
}) {
  const used = useMemo(() => citedTags(text), [text])
  const targets = useMemo(() => targetsOf(sources, papers), [sources, papers])
  const rows = useMemo(
    () =>
      [...targets.values()]
        .filter((t) => used.has(t.tag))
        .sort((a, b) => a.tag.localeCompare(b.tag, undefined, { numeric: true })),
    [targets, used],
  )
  if (rows.length === 0) return null
  return (
    <div className="cite-key">
      <h4>Cited</h4>
      <ol>
        {rows.map((t) => (
          <li key={t.tag}>
            <span className="tag">[{t.tag}]</span>
            <a href={hrefFor(t)}>{t.title}</a>
            <span className="dim">{t.where}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}
