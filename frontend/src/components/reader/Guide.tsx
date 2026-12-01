import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { api } from '../../api'
import { Empty, Spinner } from '../ui'
import { LinkedText } from '../Mentions'
import { openPage } from '../../desk'
import { useNavigate } from 'react-router-dom'
import type {
  Anchor, AnchorView, Annotation, Chunk, ConceptEntry, Guide, KeyFigure, MarkRole, PaperKind, SkeletonPart, Takeaway,
} from '../../types'
import { isFront } from '../../types'

/**
 * Reading order, not alphabetical: this is the shape of the argument — and
 * there are two shapes.
 *
 * A paper that contributes something argues in one line: here is the trouble,
 * here is what I claim, here is how I did it, here is what happened. A survey
 * does not. It has no method of its own and no single hypothesis, and forcing
 * one into that frame files somebody else's method under this paper's name and
 * turns a comparison table into a result the authors never produced. What a
 * survey has instead is several formulations, the families of approach each
 * attracted, and a verdict across them.
 */
export const ROLE_SETS: Record<PaperKind, MarkRole[]> = {
  // The app's six parts, in the app's order — see components/paperParts.ts.
  innovation: ['motivation', 'hypothesis', 'problem', 'method', 'result', 'limitation'],
  survey: ['motivation', 'hypothesis', 'problem', 'approach', 'pattern', 'comparison', 'limitation'],
}

/** A slot keeps its hue across both kinds: cyan is always "how the work is
 *  done", green always "what came out of it". */
export const ROLE_HUE: Record<MarkRole, string> = {
  motivation: 'var(--pen-violet-ui)',
  problem: 'var(--pen-orange-ui)',
  hypothesis: 'var(--pen-yellow-ui)',
  method: 'var(--pen-cyan-ui)',
  result: 'var(--pen-green-ui)',
  limitation: 'var(--pen-magenta-ui)',
  approach: 'var(--pen-cyan-ui)',
  pattern: 'var(--pen-lime-ui)',
  comparison: 'var(--pen-green-ui)',
}

/** Named as the parts of a paper rather than as tags, since they are headings
 *  now — and plural in a survey, because there is never only one. */
export const ROLE_LABEL: Record<PaperKind, Record<MarkRole, string>> = {
  innovation: {
    motivation: 'Motivation',
    problem: 'Problem formulation',
    hypothesis: 'Hypothesis',
    method: 'Method',
    result: 'Results',
    limitation: 'Limitations',
    approach: 'Approaches taken',
    pattern: 'History & common patterns',
    comparison: 'Results compared',
  },
  survey: {
    motivation: 'Motivation',
    problem: 'Problem formulations',
    hypothesis: 'Key hypotheses',
    approach: 'Approaches taken',
    pattern: 'History & common patterns',
    comparison: 'Results compared',
    limitation: 'Limitations & where it goes next',
    method: 'Method',
    result: 'Results',
  },
}

const LEADS = ['like a', 'like an', 'like', 'similar to', 'it is like', 'analogous to']

const stripLead = (text: string) => {
  const t = text.trim()
  for (const lead of LEADS) {
    if (t.toLowerCase().startsWith(lead + ' ')) return t.slice(lead.length + 1)
  }
  return t
}

/**
 * The references a line of the brief makes, as things you can click.
 *
 * The model writes the brief in the paper's own vocabulary — "Figure 1",
 * "Section 3.5", "Table 2" — which is exactly right to read and useless to
 * follow: knowing a point is in §3.5 still leaves you scrolling for §3.5. So
 * every reference a line names is turned into a link, and the surrounding words
 * are left alone.
 */
const REF = new RegExp(
  [
    '§\\s*\\d+(?:\\.\\d+)*',
    '\\bsec(?:tion|\\.)?\\s*\\d+(?:\\.\\d+)*',
    '\\b(?:fig(?:ure|s?\\.)?|table|algorithm|alg\\.|eq(?:uation|\\.)?|listing)\\s*\\d+(?:\\.\\d+)*',
    '\\bappendix\\s*[A-Z]?\\d*',
    '\\bp(?:ages?|p?\\.)\\s*\\d+',
  ].join('|'),
  'gi',
)

/** The references inside a string, as things you can click. */
function Refs({ text, onFollow }: { text: string; onFollow: (ref: string) => void }) {
  const parts: (string | { ref: string })[] = []
  let last = 0
  for (const m of text.matchAll(REF)) {
    if (m.index! > last) parts.push(text.slice(last, m.index))
    parts.push({ ref: m[0] })
    last = m.index! + m[0].length
  }
  if (last < text.length) parts.push(text.slice(last))

  return (
    <>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          <span key={i}>{part}</span>
        ) : (
          <button key={i} className="ref-link" onClick={() => onFollow(part.ref)} title="go there">
            {part.ref}
          </button>
        ),
      )}
    </>
  )
}

/** A place the brief sends you — "Table 2", "§4.1", "Methodology" — as one link.
 *  Unlike prose, a "where" is nothing but a place, so it is followed whole even
 *  when it is a section title the reference pattern would not recognise. */
function Place({ where, onFollow }: { where: string; onFollow: (ref: string) => void }) {
  return (
    <button className="ref-link" onClick={() => onFollow(where)} title="go there">
      {where}
    </button>
  )
}

/** A row carries its group's hue for the rail that lights under the pointer. */
const hue = (colour: string) => ({ '--row-hue': colour }) as CSSProperties

const byPlace = (a: Annotation, b: Annotation) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0)

/**
 * The guided read, as a layered brief.
 *
 * Built for the reader who has one minute. Each layer is complete on its own
 * and the next one is opt-in:
 *
 *   five seconds — the TL;DR, and who should read it
 *   one minute   — three takeaways, each carrying its number; the key figure;
 *                  and the skeleton, one plain sentence per part of the
 *                  argument, which read top to bottom is the paper's story
 *   by choice    — a part opened: its specifics, and the passages in the paper
 *                  that make it, each a jump to the page
 *   reference    — the reusable ideas, folded away at the bottom
 *
 * The passages used to be a second list beside the story, saying much of it
 * again; nested under the part they belong to, they are the answer to "where
 * do I read about this", which is the question a skeleton raises.
 */
export default function GuidePanel({
  paperId,
  guide,
  running,
  heldUntil,
  provider,
  providers,
  onProvider,
  onRun,
  onAnchors,
  onAnchorView,
  same,
  onClear,
  onJump,
  onJumpPage,
  onFollow,
  onAsk,
  concepts,
  onOpenPaper,
  onOpenBeside,
  sparked,
  sparkedCount = 0,
  similar,
  yourLinks = [],
}: {
  paperId: string
  guide: Guide | null
  running: boolean
  /** Set while this paper's automatic read waits for off-peak hours. */
  heldUntil?: string
  provider: string
  providers: { key: string; name: string; label: string; model: string; local: boolean; ready: boolean }[]
  onProvider: (p: string) => void
  onRun: () => void
  /** Write just the opening questions, for a guide read before they existed. */
  onAnchors?: () => void
  /** Explain this paper through the reader's anchor papers. */
  onAnchorView?: () => void
  /** It was asked for with nothing changed since it was read. */
  same?: boolean
  onClear: () => void
  onJump: (b: Annotation) => void
  onJumpPage: (page: number, y?: number) => void
  /** Follow a reference the brief names — "Figure 1", "§3.5", "p7". */
  onFollow: (ref: string) => void
  onAsk: () => void
  /** The same chunks seen elsewhere in the project — what makes this a thread
   *  rather than a note about one paper. */
  concepts: ConceptEntry[]
  onOpenPaper: (paperId: string) => void
  /** Hold a paper beside this one — where a note's comparison opens. */
  onOpenBeside?: (paperId: string) => void
  /** The papers this one grew out of, drawn as the story's first stop. */
  sparked?: ReactNode
  /** How many papers this one grew out of, for the comparison below. */
  sparkedCount?: number
  /** The library's papers most like this one, shown under Connect. */
  similar?: ReactNode
  /** Your marks that tie this paper to others (Compare, or citing a paper). */
  yourLinks?: Annotation[]
}) {
  const beacons = guide?.beacons ?? []
  /** Story (the questions it answers) or Outline (its parts): the same read,
   *  told two ways; the choice is kept. */
  const [mode, setModeState] = useState<'story' | 'outline'>(() =>
    localStorage.getItem('workbench.guide.mode') === 'outline' ? 'outline' : 'story')
  const setMode = (m: 'story' | 'outline') => {
    setModeState(m)
    try { localStorage.setItem('workbench.guide.mode', m) } catch { /* not worth failing over */ }
  }
  const [inCount, setInCount] = useState(0)
  useEffect(() => {
    let live = true
    void api.citedBy(paperId).then((r) => live && setInCount(r.links.length)).catch(() => {})
    return () => { live = false }
  }, [paperId])
  const hasBrief = !!guide && (!!guide.one_line || (guide.skeleton?.length ?? 0) > 0)

  /* The re-read pop-over is a <details>: put it away on a click anywhere
     else, on Esc, and once a read is asked for. */
  const reread = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const shut = (e: Event) => {
      const d = reread.current
      if (!d?.open) return
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !d.contains(e.target as Node)) d.open = false
    }
    document.addEventListener('mousedown', shut)
    document.addEventListener('keydown', shut)
    return () => {
      document.removeEventListener('mousedown', shut)
      document.removeEventListener('keydown', shut)
    }
  }, [])
  const putAway = () => { if (reread.current) reread.current.open = false }

  const controls = (
    <div className="hstack guide-controls">
      <select className="select" value={provider} onChange={(e) => onProvider(e.target.value)} title="which model reads it">
        <option value="">default model</option>
        {providers.map((p) => (
          <option key={p.key} value={p.key} disabled={!p.ready}>
            {p.model || p.label}
            {p.local ? ' · local' : ''}
            {p.ready ? '' : ' — not configured'}
          </option>
        ))}
      </select>
      <button className="btn primary tiny" onClick={() => { putAway(); onRun() }} disabled={running}>
        {running ? <Spinner label="reading" /> : same ? 'Read anyway' : hasBrief ? 'Re-read' : 'Read it for me'}
      </button>
      <button className="btn tiny" onClick={() => { putAway(); onAsk() }}>
        Ask ✦
      </button>
      {hasBrief && (
        <button className="btn ghost tiny danger" onClick={() => { putAway(); onClear() }} disabled={running}>
          clear
        </button>
      )}
    </div>
  )

  if (!hasBrief && beacons.length === 0) {
    return (
      <div className="guide-col">
        {controls}
        <Empty glyph="✦" title={running ? 'Reading the paper…' : heldUntil ? 'Read scheduled' : 'No guide yet'}>
          {running
            ? 'The brief and the beacons are being written. You can start reading now — they will appear on the pages as they land.'
            : heldUntil
            ? `This paper will be read at ${new Date(heldUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, when DeepSeek's off-peak hours begin and a read costs half. Read it for me runs it now.`
            : 'A guided read writes a one-minute brief — the TL;DR, three takeaways and the argument part by part — then marks the paragraphs that make each part, so you can choose what to read.'}
        </Empty>
      </div>
    )
  }

  const kind = guide?.kind ?? 'innovation'
  const takeaways = guide?.takeaways ?? []
  const anchors = guide?.anchors ?? []
  const front = beacons.filter((b) => isFront(b.role))
  const fig = guide?.key_figure ?? null

  const view = guide?.anchor_view ?? null
  return (
    <div className="guide-col">
      {/* Three bands, one per job: grasp the paper in a minute, connect it to
          the work around it, dive into it part by part. The bar jumps
          between them; nothing below the first band pushes the quick read
          off the screen. */}
      <nav className="guide-jump guide-span" aria-label="Guide sections">
        {(['grasp', 'connect'] as const).map((k) => (
          <button key={k} className="guide-jump-btn" onClick={() => document.getElementById(`guide-${k}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>
            {k === 'grasp' ? 'The paper' : 'Connect'}
          </button>
        ))}
        {/* Read it again — with a newer model, or after the reading prompts
            changed. The old brief stays until the new one lands. */}
        <details className="guide-reread" ref={reread}>
          <summary title="Read this paper again, with the model of your choice">{running ? 'reading…' : '↻ re-read'}</summary>
          <div className="guide-reread-pop">{controls}</div>
        </details>
      </nav>

      <section id="guide-grasp" className="guide-band guide-span">
        {(guide?.skeleton?.length ?? 0) > 0 || anchors.length > 0 || beacons.length > 0 ? (
          <>
          {anchors.length > 0 && (
            <div className="seg guide-mode" role="tablist" aria-label="How to read it">
              {(['story', 'outline'] as const).map((m) => (
                <button key={m} role="tab" aria-selected={mode === m} className={`seg-btn${mode === m ? ' on' : ''}`}
                  onClick={() => setMode(m)}
                  title={m === 'story' ? 'Read it as a story: the questions it answers, one after another' : 'Read it as an outline: motivation, method, results… with the passages for each'}>
                  {m === 'story' ? 'Story' : 'Outline'}
                </button>
              ))}
            </div>
          )}
          {anchors.length > 0 && mode === 'story' ? (
            <Brief
              question={guide?.question ?? ''}
              tldr={guide?.one_line ?? ''}
              readIf={guide?.read_if ?? ''}
              kind={kind}
              items={anchors}
              skeleton={guide?.skeleton ?? []}
              takeaways={takeaways}
              lead={sparked}
              beacons={beacons.filter((b) => !isFront(b.role))}
              onJump={onJump}
              onFollow={onFollow}
            />
          ) : (
          <PaperSpine
            parts={guide?.skeleton ?? []}
            beacons={beacons.filter((b) => !isFront(b.role))}
            kind={kind}
            question={guide?.question ?? ''}
            tldr={guide?.one_line ?? ''}
            readIf={guide?.read_if ?? ''}
            takeaways={takeaways}
            lead={sparked}
            onJump={onJump}
            onFollow={onFollow}
          />
          )}
          </>
        ) : (
          <>
            {guide?.one_line && (
              <div className="tldr">
                <div className="tldr-label">
                  TL;DR
                  <span className="chip dim">{kind === 'survey' ? 'survey' : 'contribution'}</span>
                </div>
                <div className="tldr-text">{guide.one_line}</div>
                {guide.read_if && <div className="tldr-if">{guide.read_if}</div>}
              </div>
            )}
            {takeaways.length > 0 && <Takeaways items={takeaways} onFollow={onFollow} />}
          </>
        )}
        {guide?.legacy && (
          <div className="tiny faint guide-legacy">
            Written in the older long format and condensed here. Re-read for the full brief — takeaways with
            their numbers, the key figure, and the method drawn as a flow.
          </div>
        )}
        {!guide?.legacy && onAnchors && (anchors.length === 0 || front.length === 0) && (
          <div className="anchors-missing">
            <span className="tiny faint">
              Read before {anchors.length === 0 && front.length === 0
                ? 'opening questions and abstract notes'
                : anchors.length === 0
                ? 'opening questions'
                : 'abstract notes'}{' '}
              existed. Add {anchors.length === 0 ? 'the research question, the questions that unpack the TL;DR' : ''}
              {anchors.length === 0 && front.length === 0 ? ' and ' : ''}
              {front.length === 0 ? 'notes on the abstract — claims, what to compare, what to challenge' : ''}. Two
              small calls; the rest of the guide is kept.
            </span>
            <button className="btn tiny" onClick={onAnchors} disabled={running}>
              {running ? <Spinner /> : 'Add them'}
            </button>
          </div>
        )}
        {fig && <FigureCard paperId={paperId} fig={fig} onJumpPage={onJumpPage} onFollow={onFollow} />}
      </section>

      <section id="guide-connect" className="guide-band guide-span">
        <Connect
          view={view}
          sparkedCount={sparkedCount}
          mineCount={yourLinks.length + inCount}
          concepts={(guide?.chunks?.length ?? 0) > 0}
          similar={similar}
          compare={
            <AnchorViewSection
              view={view}
              running={running}
              onRun={onAnchorView}
              onOpen={onOpenBeside ?? onOpenPaper}
              sparkedCount={sparkedCount}
            />
          }
          mine={<YourLinks paperId={paperId} marks={yourLinks} onJump={onJump} onCount={setInCount} />}
          conceptMap={
            (guide?.chunks?.length ?? 0) > 0 ? (
              <ChunkMap chunks={guide!.chunks} concepts={concepts} onJumpPage={onJumpPage} onOpenPaper={onOpenPaper} />
            ) : null
          }
        />
      </section>

      {guide?.outline_error && beacons.length === 0 && (
        <div className="tiny bad guide-span" style={{ margin: '14px 0' }}>
          The brief was written, but placing the passages failed — {guide.outline_error}. Re-read to try again.
        </div>
      )}

      {guide?.model && (
        <div className="tiny faint mono guide-span" style={{ marginTop: 14 }}>
          read by {guide.model} · {guide.created_at.slice(0, 16).replace('T', ' ')}
        </div>
      )}
    </div>
  )
}


/**
 * Where in the TL;DR each anchor's words are, so the sentence can be drawn with
 * its parts numbered. First unclaimed occurrence, case-insensitive; a part that
 * is not in the sentence (the model paraphrased) is simply not numbered.
 */
function tldrSegments(text: string, items: Anchor[]): { text: string; n: number }[] {
  const low = text.toLowerCase()
  const spans: { start: number; end: number; n: number }[] = []
  items.forEach((a, i) => {
    const part = (a.part ?? '').trim().replace(/[.,;:]+$/, '')
    if (part.length < 3) return
    let from = 0
    while (from < low.length) {
      const at = low.indexOf(part.toLowerCase(), from)
      if (at < 0) return
      const end = at + part.length
      if (!spans.some((s) => at < s.end && end > s.start)) {
        spans.push({ start: at, end, n: i })
        return
      }
      from = at + 1
    }
  })
  spans.sort((x, y) => x.start - y.start)
  const out: { text: string; n: number }[] = []
  let pos = 0
  for (const s of spans) {
    if (s.start > pos) out.push({ text: text.slice(pos, s.start), n: -1 })
    out.push({ text: text.slice(s.start, s.end), n: s.n })
    pos = s.end
  }
  if (pos < text.length) out.push({ text: text.slice(pos), n: -1 })
  return out
}

const shortName = (t: string) => {
  const head = t.split(':')[0].trim()
  return head.length <= 28 ? head : `${head.slice(0, 26).trimEnd()}…`
}

/**
 * This paper, explained through the ones the reader knows well.
 *
 * A new idea lands fastest on one already held: "it is that, but…". So each
 * anchor most like this paper gets its bridge sentence, what the two share
 * and where they part — in the fundamental approach only — and the approaches
 * stand side by side on a few axes, this paper first. An anchor's chip opens
 * it beside this one, where the comparison can be checked against the text.
 */
function AnchorViewSection({
  view,
  running,
  onRun,
  onOpen,
  sparkedCount = 0,
}: {
  view: AnchorView | null
  running: boolean
  onRun?: () => void
  onOpen: (paperId: string) => void
  /** How many papers this one grew out of — compared alongside the anchors. */
  sparkedCount?: number
}) {
  const glyph = (k?: string) => (k === 'sparked' ? '↥' : '⚓')
  const keyOf = (a: AnchorView['anchors'][number]) => a.paper_id || a.title
  if (!view) {
    if (!onRun) return null
    return (
      <div className="anchors-missing">
        <span className="tiny faint">
          Compare it with up to 3 of your anchor papers ⚓ most like it
          {sparkedCount > 0 ? ` and the ${sparkedCount} paper${sparkedCount === 1 ? '' : 's'} it grew out of ↥` : ''}:
          what it shares, where it parts, side by side.
        </span>
        <button className="btn tiny" onClick={onRun} disabled={running}>{running ? <Spinner /> : 'Compare'}</button>
      </div>
    )
  }
  if (!view.anchors.length) return null
  const hasSparked = view.anchors.some((a) => a.kind === 'sparked')
  const hasAnchors = view.anchors.some((a) => a.kind !== 'sparked')
  return (
    <section className="guide-sec av-view">
      <div className="guide-sec-head">
        {hasSparked && hasAnchors ? 'Read it against: your anchors ⚓ and its sources ↥'
          : hasSparked ? 'Read it against the papers it grew out of' : 'Through your anchors'}
        {onRun && !hasSparked && sparkedCount > 0 && (
          <button className="btn tiny guide-sec-act" onClick={onRun} disabled={running}
            title="Compare again, now with the papers it grew out of as well">
            {running ? <Spinner /> : '+ its sources'}
          </button>
        )}
        {onRun && (hasSparked || sparkedCount === 0) && (
          <button className="btn ghost tiny guide-sec-act" onClick={onRun} disabled={running} title="compare again — after marking other anchors, say">
            {running ? <Spinner /> : 'again'}
          </button>
        )}
      </div>
      {view.takeaway && <div className="av-takeaway">{view.takeaway}</div>}
      {view.anchors.map((a) => (
        <div key={keyOf(a)} className={`av-card${a.kind === 'sparked' ? ' sparked' : ''}`}>
          <div className="av-card-head">
            {a.paper_id ? (
              <button className="av-chip" onClick={() => onOpen(a.paper_id)} title={`Open ${a.title} beside this paper`}>
                {glyph(a.kind)} {shortName(a.title)}
                {a.year ? <span className="faint"> {a.year}</span> : null}
              </button>
            ) : (
              <span className="av-chip off" title={`${a.title} — not in your library`}>
                {glyph(a.kind)} {shortName(a.title)}
                {a.year ? <span className="faint"> {a.year}</span> : null}
              </span>
            )}
            {a.kind === 'sparked' && <span className="chip dim" title="One of the papers this one grew out of">sparked it</span>}
            {a.relation && <span className="chip dim">{a.relation}</span>}
            {a.near === false && (
              <span className="chip dim" title="Not close to this paper — explained mainly by contrast">
                by contrast
              </span>
            )}
          </div>
          {a.bridge && <div className="av-bridge">{a.bridge}</div>}
          {a.same && (
            <div className="av-line">
              <span className="av-mark same" title="what they share">≈</span>
              {a.same}
            </div>
          )}
          {a.differs && (
            <div className="av-line">
              <span className="av-mark differs" title="where they part">≠</span>
              {a.differs}
            </div>
          )}
        </div>
      ))}
      {view.axes.length > 0 && (
        <div className="av-table-wrap">
          <table className="av-table">
            <thead>
              <tr>
                <th />
                <th className="this">This paper</th>
                {view.anchors.map((a) => (
                  <th key={keyOf(a)}>{glyph(a.kind)} {shortName(a.title)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {view.axes.map((ax) => (
                <tr key={ax.axis}>
                  <th scope="row">{ax.axis}</th>
                  <td className="this">{ax.new}</td>
                  {view.anchors.map((a, i) => (
                    <td key={keyOf(a)}>{ax.anchors[i] || '—'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}



/**
 * Three things to remember, each led by the number that carries it.
 *
 * The number is set large and apart because it is what the eye lands on in a
 * scan, and a claim read after its number is a claim read with its scale in
 * mind. A takeaway with no number gets a quiet ordinal instead of an invented
 * one.
 */
function Takeaways({ items, onFollow }: { items: Takeaway[]; onFollow: (ref: string) => void }) {
  return (
    <section className="guide-sec">
      <div className="guide-sec-head">Three takeaways</div>
      <ol className="takeaways">
        {items.map((t, i) => (
          <li key={i} className="takeaway">
            <span className={`take-stat${t.stat ? '' : ' none'}`}>{t.stat || i + 1}</span>
            <span className="take-claim">
              {t.claim}
              {t.where && (
                <>
                  {' '}
                  <span className="take-where">
                    <Place where={t.where} onFollow={onFollow} />
                  </span>
                </>
              )}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}


/**
 * The figure to look at first, cut out of the page.
 *
 * Shown rather than named: "see Fig 2" costs a scroll and a search, and the
 * picture is often the fastest way into the idea. Clicking it goes to it in the
 * paper. When its caption could not be found there is nothing honest to crop,
 * so only the pointer and what to look for are kept.
 */
function FigureCard({
  paperId,
  fig,
  onJumpPage,
  onFollow,
}: {
  paperId: string
  fig: KeyFigure
  onJumpPage: (page: number, y?: number) => void
  onFollow: (ref: string) => void
}) {
  const [failed, setFailed] = useState(false)
  return (
    <section className="guide-sec">
      <div className="guide-sec-head">
        Look at first
        <span className="guide-sec-where">
          <Place where={fig.where} onFollow={onFollow} />
        </span>
      </div>
      {fig.clip && fig.page >= 0 && !failed && (
        <button
          className="key-figure"
          onClick={() => onJumpPage(fig.page, fig.clip!.y)}
          title={`go to ${fig.where} on p${fig.page + 1}`}
        >
          <img src={api.figureUrl(paperId, fig.page, fig.clip)} alt={fig.where} loading="lazy" onError={() => setFailed(true)} />
        </button>
      )}
      {fig.look_for && <div className="key-figure-look">{fig.look_for}</div>}
    </section>
  )
}


/** One marked passage: what it establishes, where it sits, a jump to it. */
function PassageRow({
  b,
  colour,
  onJump,
  tag,
}: {
  b: Annotation
  colour: string
  onJump: (b: Annotation) => void
  tag?: string
}) {
  return (
    <button className="beacon-row" style={hue(colour)} onClick={() => onJump(b)}>
      <span className="beacon-why">
        {tag && <b style={{ color: colour }}>{tag}</b>}
        {b.comment || b.quote.slice(0, 90)}
        {b.section && <em className="beacon-sec-ref">{b.section}</em>}
      </span>
      <span className="beacon-page">p{b.page + 1}</span>
    </button>
  )
}


/**
 * The paper as a handful of chunks, in the order they are built.
 *
 * Drawn as a chain rather than a list because the dependencies *are* the
 * understanding: knowing that multi-head attention is built out of scaled
 * dot-product attention is most of what it means to know either. Each chunk
 * carries what it is, the problem it exists for, and — where there is one — a
 * hook onto something already known, which is what makes a new idea stick
 * rather than sit.
 *
 * The "also in N papers" badge is the point across a project: the fourth time a
 * chunk recurs you are not meeting an idea, you are meeting a thread.
 */
function ChunkMap({
  chunks,
  concepts,
  onJumpPage,
  onOpenPaper,
}: {
  chunks: Chunk[]
  concepts: ConceptEntry[]
  onJumpPage: (page: number) => void
  onOpenPaper: (paperId: string) => void
}) {
  const [open, setOpen] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  const byKey = new Map(concepts.map((c) => [c.key, c]))
  const here = new Set(chunks.map((c) => c.name.toLowerCase()))

  return (
    <section className="guide-sec">
      <button className="guide-sec-head guide-sec-fold" onClick={() => setShown((v) => !v)} aria-expanded={shown}>
        Ideas to carry
        <span className="chip dim">{chunks.length}</span>
        <span className="spine-caret">{shown ? '▾' : '▸'}</span>
      </button>

      {shown && (
      <div className="chunks">
        {chunks.map((c) => {
          const shared = byKey.get(c.key)
          const elsewhere = (shared?.papers ?? []).filter((p) => p.title && !here.has(p.name.toLowerCase()))
          const deps = c.depends_on.filter((d) => here.has(d.toLowerCase()))
          return (
            <div key={c.key || c.name} className={`chunk${open === c.key ? ' open' : ''}`}>
              {deps.length > 0 && (
                <div className="chunk-dep" title={`built out of ${deps.join(', ')}`}>
                  ↑ {deps.join(' · ')}
                </div>
              )}
              <button className="chunk-head" onClick={() => setOpen(open === c.key ? null : c.key)}>
                <span className="chunk-name">{c.name}</span>
                {(shared?.count ?? 0) > 1 && (
                  <span className="chunk-seen" title="this idea appears in other papers you have read">
                    ×{shared!.count}
                  </span>
                )}
                <span className="mono faint">p{c.page + 1}</span>
              </button>
              <div className="chunk-is">{c.is}</div>

              {open === c.key && (
                <div className="chunk-more">
                  {c.why && (
                    <p>
                      <b>Why it exists.</b> {c.why}
                    </p>
                  )}
                  {c.when && (
                    <p>
                      <b>Reach for it</b> {c.when}
                    </p>
                  )}
                  {c.not_when && (
                    <p>
                      <b>Not when</b> {c.not_when}
                    </p>
                  )}
                  {c.like && (
                    <p className="chunk-like">
                      {/* Stripped here as well as on the way in: guides written
                          before that normalisation existed are still in the
                          database, and stored text outlives the prompt. */}
                      <b>Like</b> {stripLead(c.like)}
                    </p>
                  )}
                  <div className="hstack" style={{ flexWrap: 'wrap' }}>
                    <button className="btn ghost tiny" onClick={() => onJumpPage(c.page)}>
                      go to p{c.page + 1} ↗
                    </button>
                  </div>
                  {elsewhere.length > 0 && (
                    <div className="chunk-elsewhere">
                      <div className="micro">also in</div>
                      {elsewhere.slice(0, 4).map((p) => (
                        <button key={p.paper_id} className="chunk-paper" onClick={() => onOpenPaper(p.paper_id)}>
                          {p.title.slice(0, 58)}
                          {p.year ? <span className="faint"> · {p.year}</span> : null}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      )}
    </section>
  )
}


type ConnectTab = 'compare' | 'similar' | 'mine' | 'concepts'

/**
 * Your own ties from this paper to others: the marks you set as Compare, and
 * any comment of yours that cites another paper with @. The model's
 * comparisons can be re-written any time; these are what you decided.
 */
function YourLinks({ paperId, marks, onJump, onCount }: {
  paperId: string
  marks: Annotation[]
  onJump: (b: Annotation) => void
  /** How many links come in from other papers, for the tab's count. */
  onCount?: (n: number) => void
}) {
  const navigate = useNavigate()
  const [inbound, setInbound] = useState<Awaited<ReturnType<typeof api.citedBy>>['links']>([])
  useEffect(() => {
    let live = true
    void api.citedBy(paperId).then((r) => { if (live) { setInbound(r.links); onCount?.(r.links.length) } }).catch(() => {})
    return () => { live = false }
  }, [paperId]) // eslint-disable-line react-hooks/exhaustive-deps
  const quote = (q: string) => `“${q.slice(0, 120)}${q.length > 120 ? '…' : ''}”`
  if (!marks.length && !inbound.length) {
    return <p className="tiny faint">Mark a passage as <b>Compare</b>, or cite another paper with @ in a comment, and it is listed here — and on that paper too.</p>
  }
  return (
    <div className="your-links">
      {marks.length > 0 && <div className="your-links-head">From this paper <span className="faint">→ out</span></div>}
      {marks.map((m) => (
        <button key={m.id} className="your-link" onClick={() => onJump(m)}>
          <span className="your-link-quote">{quote(m.quote || '')}</span>
          {m.comment && <span className="your-link-note"><LinkedText text={m.comment} /></span>}
          <span className="your-link-page mono">p{m.page + 1}</span>
        </button>
      ))}
      {inbound.length > 0 && (
        <div className="your-links-head">
          From other papers <span className="faint">← in · what you wrote there about this one</span>
        </div>
      )}
      {inbound.map((m) => (
        <button key={m.id} className="your-link in" onClick={() => {
          if (!openPage(`/paper/${m.paper_id}?mark=${m.id}`, m.paper_title, navigate)) navigate(`/paper/${m.paper_id}?mark=${m.id}`)
        }} title={`Open ${m.paper_title} at this mark`}>
          <span className="your-link-from">↩ on {m.paper_title.split(':')[0].slice(0, 60)}</span>
          <span className="your-link-quote">{quote(m.quote)}</span>
          {m.comment && <span className="your-link-note"><LinkedText text={m.comment} /></span>}
          <span className="your-link-page mono">p{m.page + 1}</span>
        </button>
      ))}
    </div>
  )
}

function Connect({ view, sparkedCount, mineCount, concepts, similar, compare, mine, conceptMap }: {
  view: AnchorView | null
  sparkedCount: number
  mineCount: number
  concepts: boolean
  similar?: ReactNode
  compare: ReactNode
  mine: ReactNode
  conceptMap: ReactNode
}) {
  const [open, setOpen] = useState(() => localStorage.getItem('workbench.guide.connect') === '1')
  const [tab, setTab] = useState<ConnectTab>(() => (localStorage.getItem('workbench.guide.connectTab') as ConnectTab) || 'similar')
  const remember = (k: string, v: string) => {
    try {
      localStorage.setItem(k, v)
    } catch {
      /* not worth failing over */
    }
  }
  const sources = view?.anchors.filter((a) => a.kind === 'sparked').length ?? 0
  const anchored = view?.anchors.filter((a) => a.kind !== 'sparked').length ?? 0
  const tabs: { key: ConnectTab; label: string; show: boolean }[] = [
    { key: 'similar', label: 'Similar in library', show: !!similar },
    { key: 'compare', label: `Anchors & sources${anchored + (sources || sparkedCount) ? ` ${anchored + (sources || sparkedCount)}` : ''}`, show: true },
    { key: 'mine', label: `Your links${mineCount ? ` ${mineCount}` : ''}`, show: true },
    { key: 'concepts', label: 'Shared concepts', show: concepts },
  ]
  const shown = tabs.filter((t) => t.show)
  const current = shown.some((t) => t.key === tab) ? tab : shown[0]?.key ?? 'mine'
  const summary = [
    anchored ? `${anchored} anchor${anchored === 1 ? '' : 's'} ⚓` : '',
    sources || sparkedCount ? `${sources || sparkedCount} source${(sources || sparkedCount) === 1 ? '' : 's'} ↥` : '',
    mineCount ? `${mineCount} of your links` : '',
  ].filter(Boolean).join(' · ')
  return (
    <div className={`connect${open ? ' open' : ''}`}>
      <button className="guide-band-head connect-head" onClick={() => { setOpen(!open); remember('workbench.guide.connect', open ? '0' : '1') }} aria-expanded={open}>
        <span className="connect-fold" aria-hidden>{open ? '▾' : '▸'}</span>
        Connect
        <span className="tiny faint">{summary || 'how it relates to other work'}</span>
      </button>
      {open && (
        <>
          <div className="seg connect-tabs" role="tablist">
            {shown.map((t) => (
              <button key={t.key} role="tab" aria-selected={current === t.key} className={`seg-btn${current === t.key ? ' on' : ''}`}
                onClick={() => { setTab(t.key); remember('workbench.guide.connectTab', t.key) }}>
                {t.label}
              </button>
            ))}
          </div>
          <div className="connect-body">
            {current === 'compare' && compare}
            {current === 'similar' && similar}
            {current === 'mine' && mine}
            {current === 'concepts' && conceptMap}
          </div>
        </>
      )}
    </div>
  )
}


/**
 * The paper on one spine, start to finish.
 *
 * The story (why it matters → the question → the steps → the answer) and the
 * argument (motivation, method, results… each with the passages that make
 * it) used to be two lists, top and bottom of the panel, telling much of the
 * same thing twice. This is the Outline view: the parts of the argument in
 * the paper's order, the research question set after the motivation that
 * raises it, and the answer — the TL;DR with its numbers — at the end. The
 * guiding questions belong to the Story view and are not repeated here.
 * Every part opens to its specifics and the passages on the page; nothing is
 * open by default.
 */
function PaperSpine({
  parts,
  beacons,
  kind,
  question,
  tldr,
  readIf,
  takeaways,
  lead,
  onJump,
  onFollow,
}: {
  parts: SkeletonPart[]
  beacons: Annotation[]
  kind: PaperKind
  question: string
  tldr: string
  readIf: string
  takeaways: Takeaway[]
  lead?: ReactNode
  onJump: (b: Annotation) => void
  onFollow: (ref: string) => void
}) {
  const order = ROLE_SETS[kind] ?? ROLE_SETS.innovation
  const labels = ROLE_LABEL[kind] ?? ROLE_LABEL.innovation
  const [open, setOpen] = useState<Set<string>>(new Set())

  const byRole = new Map(parts.map((p) => [p.role, p]))
  const nodes = order
    .map((role) => ({ role, part: byRole.get(role), marks: beacons.filter((b) => b.role === role).sort(byPlace) }))
    .filter((n) => n.part || n.marks.length > 0)
  const strays = beacons.filter((b) => b.role && !order.includes(b.role as MarkRole)).sort(byPlace)


  const openable = nodes.filter((n) => (n.part?.points.length ?? 0) > 0 || n.marks.length > 0).map((n) => n.role as string)
  if (strays.length) openable.push('other')
  const allOpen = openable.length > 0 && openable.every((r) => open.has(r))
  const toggle = (k: string) => setOpen((cur) => { const n = new Set(cur); if (n.has(k)) n.delete(k); else n.add(k); return n })

  const qNode = question ? (
    <li key="question" className="spine-node q" style={{ '--node-hue': 'var(--accent)' } as CSSProperties}>
      <div className="spine-head"><span className="spine-label">So the question</span></div>
      <div className="spine-headline q">{question}</div>
    </li>
  ) : null
  const hasWhy = nodes.some((n) => n.role === 'motivation')

  return (
    <section className="guide-sec paper-spine">
      <div className="guide-sec-head">
        The paper, start to finish
        {openable.length > 0 && (
          <button className="btn ghost tiny guide-sec-act" onClick={() => setOpen(allOpen ? new Set() : new Set(openable))}>
            {allOpen ? 'collapse all' : 'expand all'}
          </button>
        )}
      </div>
      <ol className="spine">
        {lead && (
          <li className="spine-node lead" style={{ '--node-hue': 'var(--ink-500)' } as CSSProperties}>
            <div className="spine-head"><span className="spine-label">Builds on</span></div>
            {lead}
          </li>
        )}
        {!hasWhy && qNode}
        {nodes.map(({ role, part, marks }) => {
          const colour = ROLE_HUE[role]
          const more = (part?.points.length ?? 0) > 0 || marks.length > 0
          const isOpen = open.has(role)
          return [
            <li key={role} className={`spine-node${isOpen ? ' open' : ''}`} style={{ '--node-hue': colour } as CSSProperties}>
              <div className="spine-head">
                <button className="spine-toggle" onClick={() => more && toggle(role)} disabled={!more} aria-expanded={isOpen}>
                  <span className="spine-label">{role === 'motivation' ? 'Why it matters' : labels[role]}</span>
                  {marks.length > 0 && (
                    <span className="spine-count mono" title="passages in the paper that make this part">
                      {marks.length} {marks.length === 1 ? 'passage' : 'passages'}
                    </span>
                  )}
                  {more && <span className="spine-caret">{isOpen ? '▾' : '▸'}</span>}
                </button>
                {part?.where && <span className="spine-where"><Place where={part.where} onFollow={onFollow} /></span>}
              </div>
              {part?.headline && <div className="spine-headline">{part.headline}</div>}
              {(part?.flow.length ?? 0) > 0 && (
                <div className={`flow${kind === 'survey' ? ' taxonomy' : ''}`}>
                  {part!.flow.map((step, i) => (
                    <span key={i} className="flow-item">
                      {i > 0 && kind !== 'survey' && <span className="flow-arrow">→</span>}
                      <span className="flow-step">{step}</span>
                    </span>
                  ))}
                </div>
              )}
              {isOpen && (
                <div className="spine-more">
                  {(part?.points.length ?? 0) > 0 && (
                    <ul className="spine-points">
                      {part!.points.map((pt, i) => <li key={i}><Refs text={pt} onFollow={onFollow} /></li>)}
                    </ul>
                  )}
                  {marks.map((b) => <PassageRow key={b.id} b={b} colour={colour} onJump={onJump} />)}
                </div>
              )}
            </li>,
            role === 'motivation' ? qNode : null,
          ]
        })}
        {strays.length > 0 && (
          <li className={`spine-node${open.has('other') ? ' open' : ''}`} style={{ '--node-hue': 'var(--ink-500)' } as CSSProperties}>
            <div className="spine-head">
              <button className="spine-toggle" onClick={() => toggle('other')} aria-expanded={open.has('other')}>
                <span className="spine-label faint">Filed under the other frame</span>
                <span className="spine-count mono">{strays.length}</span>
                <span className="spine-caret">{open.has('other') ? '▾' : '▸'}</span>
              </button>
            </div>
            {open.has('other') && (
              <div className="spine-more">
                {strays.map((b) => <PassageRow key={b.id} b={b} colour={ROLE_HUE[b.role as MarkRole]} onJump={onJump} tag={b.role} />)}
              </div>
            )}
          </li>
        )}
        {tldr && (
          <li className="spine-node answer" style={{ '--node-hue': 'var(--good, #3fb27f)' } as CSSProperties}>
            <div className="spine-head">
              <span className="spine-label">The answer</span>
              <span className="chip dim">{kind === 'survey' ? 'survey' : 'contribution'}</span>
            </div>
            <div className="tldr-text spine-answer">
              {tldr}
            </div>
            {takeaways.length > 0 && (
              <ul className="story-numbers">
                {takeaways.map((t, k) => (
                  <li key={k}>
                    <button className="story-number" onClick={() => t.where && onFollow(t.where)}
                      title={t.where ? `${t.claim} — shown in ${t.where}` : t.claim}>
                      <b>{t.stat || '•'}</b><span>{t.claim}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {readIf && <div className="tldr-if">{readIf}</div>}
          </li>
        )}
      </ol>
    </section>
  )
}


/**
 * The question, the answer, and the questions between them.
 *
 * The research question opens it; the TL;DR follows as its answer, with the
 * words each anchor unpacks numbered in place; the anchors come last, in story
 * order, each answer folded — a question read with its answer beside it is a
 * fact skimmed, and one held open is what makes the paragraph that answers it
 * stand out when you reach it. Pointing at a numbered part lights its question
 * and the other way round, so the sentence and its explanation read as one.
 * The walk steps through the anchors and takes the page to each answer.
 */
function Brief({
  beacons,
  onJump,
  question,
  tldr,
  readIf,
  kind,
  items,
  skeleton,
  takeaways = [],
  lead,
  onFollow,
}: {
  lead?: ReactNode
  /** The read's passages, opened under the question about their part. */
  beacons: Annotation[]
  onJump: (b: Annotation) => void
  /** The numbers that carry the answer, set under it. */
  takeaways?: Takeaway[]
  question: string
  tldr: string
  readIf: string
  kind: PaperKind
  items: Anchor[]
  skeleton: SkeletonPart[]
  onFollow: (ref: string) => void
}) {
  const [open, setOpen] = useState<Set<number>>(() => new Set())
  const [at, setAt] = useState(-1)
  const [hot, setHot] = useState(-1)
  const toggle = (i: number) =>
    setOpen((cur) => {
      const next = new Set(cur)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  const go = (i: number) => {
    setAt(i)
    if (items[i]?.where) onFollow(items[i].where)
  }
  const segments = tldrSegments(tldr, items)
  const why = skeleton.find((p) => p.role === 'motivation')
  /** Which part of the argument a step is about: the skeleton part read at the
   *  same place in the paper, when there is one. */
  const partOf = (a: Anchor): MarkRole | null => {
    const w = a.where.trim().toLowerCase()
    if (!w) return null
    const hit = skeleton.find((p) => p.where && (p.where.trim().toLowerCase() === w
      || w.startsWith(p.where.trim().toLowerCase()) || p.where.trim().toLowerCase().startsWith(w)))
    return hit?.role ?? null
  }
  const labels = ROLE_LABEL[kind] ?? ROLE_LABEL.innovation
  /* The argument behind each question: the part it is about, its flow and
     its passages on the page — opened on request, so the story reads first. */
  const [deep, setDeep] = useState<Set<string>>(() => new Set())
  const flip = (k: string) => setDeep((cur) => { const n = new Set(cur); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const marksOf = (role: string) => beacons.filter((b) => b.role === role).sort(byPlace)
  const partFor = (role: string) => skeleton.find((p) => p.role === role)
  /** `named`: the node already says which part it is, so the opener only says how much is behind it. */
  const detail = (role: MarkRole, key: string, withHeadline = false, named = false) => {
    const part = partFor(role)
    const marks = marksOf(role)
    const more = (part?.flow.length ?? 0) > 0 || (part?.points.length ?? 0) > 0 || marks.length > 0 || (withHeadline && part?.headline)
    if (!more) return null
    const on = deep.has(key)
    return (
      <>
        <button className="story-deep" onClick={() => flip(key)} aria-expanded={on} style={{ color: ROLE_HUE[role] }}
          title="The argument behind it: the part of the paper, its steps and the passages that make it">
          {named
            ? (marks.length ? `${marks.length} passage${marks.length === 1 ? '' : 's'}` : 'more')
            : `${labels[role].toLowerCase()}${marks.length ? ` · ${marks.length} passage${marks.length === 1 ? '' : 's'}` : ''}`} {on ? '▾' : '▸'}
        </button>
        {on && (
          <div className="story-deep-body" style={{ '--node-hue': ROLE_HUE[role] } as CSSProperties}>
            {withHeadline && part?.headline && <div className="spine-headline">{part.headline}</div>}
            {(part?.flow.length ?? 0) > 0 && (
              <div className={`flow${kind === 'survey' ? ' taxonomy' : ''}`}>
                {part!.flow.map((step, k) => (
                  <span key={k} className="flow-item">
                    {k > 0 && kind !== 'survey' && <span className="flow-arrow">→</span>}
                    <span className="flow-step">{step}</span>
                  </span>
                ))}
              </div>
            )}
            {(part?.points.length ?? 0) > 0 && (
              <ul className="spine-points">{part!.points.map((pt, k) => <li key={k}><Refs text={pt} onFollow={onFollow} /></li>)}</ul>
            )}
            {marks.map((b) => <PassageRow key={b.id} b={b} colour={ROLE_HUE[role]} onJump={onJump} />)}
          </div>
        )}
      </>
    )
  }
  const asked = new Set(items.map((a) => partOf(a)).filter(Boolean) as string[])
  const order = ROLE_SETS[kind] ?? ROLE_SETS.innovation
  /** Parts no question is about — still part of the story, told plainly. */
  const untold = order.filter((r) => r !== 'motivation' && !asked.has(r) && (partFor(r) || marksOf(r).length))
  /** Where the questions sit among the parts: the setup (hypothesis, problem)
   *  before them, what comes of the work (results, limits) after. */
  const cut = Math.max(1, order.indexOf('method' as MarkRole))
  return (
    <section className="brief story">
      {/* One line from the trouble to the answer: why it matters, the question
          that follows from it, the steps the paper takes, and where they
          arrive. Read down the spine it is the paper told as a story; the
          answer comes last because it is what the steps earn. */}
      <div className="guide-sec-head brief-how">
        The story
        <span className="anchor-walk">
          <button className="btn ghost tiny" onClick={() => go(Math.max(0, at - 1))} disabled={at <= 0} title="previous step, and where it is answered">
            ‹
          </button>
          <span className="tiny faint mono">{at < 0 ? 'walk' : `${at + 1}/${items.length}`}</span>
          <button
            className="btn ghost tiny"
            onClick={() => go(Math.min(items.length - 1, at + 1))}
            disabled={at >= items.length - 1}
            title="next step, and where it is answered"
          >
            ›
          </button>
        </span>
      </div>
      <ol className="story-spine">
        {lead && (
          <li className="story-node from">
            <span className="story-dot from" />
            <div className="story-body">
              <span className="brief-label">Builds on</span>
              {lead}
            </div>
          </li>
        )}
        {why && (
          <li className="story-node why">
            <span className="story-dot" style={{ background: ROLE_HUE.motivation }} />
            <div className="story-body">
              <span className="brief-label">Why it matters</span>
              <div className="story-text">{why.headline}</div>
              {why.where && (
                <span className="take-where"><Place where={why.where} onFollow={onFollow} /></span>
              )}
              {detail('motivation', 'why', false, true)}
            </div>
          </li>
        )}
        {question && (
          <li className="story-node q">
            <span className="story-dot q">?</span>
            <div className="story-body">
              <span className="brief-label">So the question</span>
              <div className="brief-q-text">{question}</div>
            </div>
          </li>
        )}
        {untold.filter((r) => order.indexOf(r) < cut).map((r) => (
          <li key={r} className="story-node part">
            <span className="story-dot" style={{ background: ROLE_HUE[r] }} />
            <div className="story-body">
              <span className="brief-label" style={{ color: ROLE_HUE[r] }}>{labels[r]}</span>
              {partFor(r)?.headline && <div className="story-text">{partFor(r)!.headline}</div>}
              {detail(r, `p${r}`, false, true)}
            </div>
          </li>
        ))}
        {items.map((a, i) => {
          const role = partOf(a)
          const more = role ? detail(role, `q${i}`) : null
          return (
            <li
              key={i}
              className={`story-node anchor${at === i ? ' at' : ''}${open.has(i) ? ' open' : ''}${hot === i ? ' hot' : ''}`}
              onMouseEnter={() => setHot(i)}
              onMouseLeave={() => setHot(-1)}
            >
              <span className="story-dot n" style={role ? { borderColor: ROLE_HUE[role] } : undefined}>{i + 1}</span>
              <div className="story-body">
                {/* Why this step follows the last: the joint between them. */}
                {a.bridge && (open.has(i) || at === i) && <div className="story-bridge">{a.bridge}</div>}
                <button className="anchor-q" onClick={() => toggle(i)} aria-expanded={open.has(i)} title={open.has(i) ? 'fold the answer' : 'show the answer'}>
                  {a.q}
                </button>
                {open.has(i) && a.answer && <div className="anchor-answer">{a.answer}</div>}
                <div className="anchor-foot">
                  {role && !more && <span className="story-part" style={{ color: ROLE_HUE[role] }}>{labels[role].toLowerCase()}</span>}
                  {more}
                  <button className="anchor-fold" onClick={() => toggle(i)}>
                    {open.has(i) ? 'fold answer' : 'show answer'}
                  </button>
                  {a.where && (
                    <span className="take-where" onClick={() => setAt(i)}>
                      <Place where={a.where} onFollow={onFollow} />
                    </span>
                  )}
                </div>
              </div>
            </li>
          )
        })}
        {untold.filter((r) => order.indexOf(r) >= cut).map((r) => (
          <li key={r} className="story-node part">
            <span className="story-dot" style={{ background: ROLE_HUE[r] }} />
            <div className="story-body">
              <span className="brief-label" style={{ color: ROLE_HUE[r] }}>{labels[r]}</span>
              {partFor(r)?.headline && <div className="story-text">{partFor(r)!.headline}</div>}
              {detail(r, `p${r}`, false, true)}
            </div>
          </li>
        ))}
        {tldr && (
          <li className="story-node answer">
            <span className="story-dot a">✓</span>
            <div className="story-body tldr brief-a">
              <div className="tldr-label">
                The answer
                <span className="chip dim">{kind === 'survey' ? 'survey' : 'contribution'}</span>
              </div>
              <div className="tldr-text">
                {segments.map((seg, i) =>
                  seg.n < 0 ? (
                    <span key={i}>{seg.text}</span>
                  ) : (
                    <span
                      key={i}
                      className={`tldr-part${hot === seg.n ? ' hot' : ''}`}
                      onMouseEnter={() => setHot(seg.n)}
                      onMouseLeave={() => setHot(-1)}
                      onClick={() => {
                        setAt(seg.n)
                        setOpen((cur) => new Set(cur).add(seg.n))
                      }}
                      title={`step ${seg.n + 1}: ${items[seg.n].q}`}
                    >
                      {seg.text}
                      <sup>{seg.n + 1}</sup>
                    </span>
                  ),
                )}
              </div>
              {takeaways.length > 0 && (
                <ul className="story-numbers">
                  {takeaways.map((t, k) => (
                    <li key={k}>
                      <button className="story-number" onClick={() => t.where && onFollow(t.where)}
                        title={t.where ? `${t.claim} — shown in ${t.where}` : t.claim}>
                        <b>{t.stat || '•'}</b>
                        <span>{t.claim}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {readIf && <div className="tldr-if">{readIf}</div>}
            </div>
          </li>
        )}
      </ol>
    </section>
  )
}


