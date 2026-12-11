import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import type { Annotation, MarkTag, Paper, SearchHit, TagPaper } from '../../types'
import PaperTagPicker from '../PaperTagPicker'
import { Spinner } from '../ui'
import { markHue } from './Minimap'
import { markStandIn } from './tools'

/** One tag, and the marks in this paper that carry it. */
interface Thread {
  tag: MarkTag
  here: Annotation[]
}

/**
 * A tag as a thread you can follow out of this paper.
 *
 * This panel used to draw every tag as a lane — the document left to right, a
 * tick per mark, arrows to step along it. That job has moved to the map down
 * the right edge of the pages, where it is done better and done permanently:
 * position in the strip is position in the paper, it is there whether or not a
 * panel is open, and it never needed a lane per tag because the marks are
 * already colour-coded. Re-drawing it here would be the same picture twice.
 *
 * What nothing in the app answered is the question a tag actually raises the
 * second time you use it: *where else does this idea live?* A tag is not a
 * property of a paper. Two marks under "reward hacking", made three weeks apart
 * in two different papers, are one thought had twice — and being able to see
 * that is the entire reason for having tagged them rather than just
 * highlighting. So a tag opens into its thread: the passages it holds here, and
 * the other papers carrying it with how much of it each holds, one click from
 * here to there.
 *
 * Opening a thread also aims the map at it, which is what keeps the two from
 * being two panels about tags: the list is the control surface, the strip is
 * the readout.
 *
 * And this is where tags are kept, because it is the only place that can see
 * all of them at once. Renaming is what stops "baseline" and "baselines" being
 * two ideas; renaming one onto the other is how they become one again.
 */
export function TagPanel({
  tags,
  marks,
  paperId,
  focus,
  active,
  recalled,
  onFocus,
  onClearFocus,
  onRecall,
  onClearRecall,
  onJump,
  onOpenPaper,
  onOpenBeside,
  onRename,
  onDrop,
  paper,
  onPaperTags,
}: {
  tags: MarkTag[]
  /** Every mark in THIS paper — one half of every thread. */
  marks: Annotation[]
  paperId: string
  /** The threads being followed. Also what the map is filtered to. */
  focus: string[]
  active: string
  /** Tags currently gathered in the recall view, which replaces the pages. */
  recalled: string[]
  onFocus: (tag: string) => void
  onClearFocus: () => void
  onRecall: (tag: string) => void
  onClearRecall: () => void
  onJump: (m: Annotation) => void
  onOpenPaper: (pid: string) => void
  /** Hold one of the other papers on the thread open beside this one. */
  onOpenBeside: (pid: string) => void
  /** Both answer true only once the library has actually been rewritten, so the
   *  editor can stay open over a request that failed. */
  onRename: (from: string, to: string) => Promise<boolean>
  onDrop: (name: string) => Promise<boolean>
  /** The paper being read, and how to write its own tags — the top of the tab. */
  paper?: Paper | null
  onPaperTags?: (tags: string[]) => Promise<unknown>
}) {
  const [showConcepts, setShowConcepts] = useState(false)
  const [allAway, setAllAway] = useState(false)
  /**
   * Which papers carry a tag, fetched per thread and only when it is opened.
   *
   * A census is cheap but it is still a library-wide query, and asking it for
   * forty tags to paint a list nobody has expanded is forty queries for
   * nothing. `asked` is separate from the answers so that an empty result is
   * remembered as an answer rather than re-requested for ever.
   */
  const [elsewhere, setElsewhere] = useState<Record<string, TagPaper[]>>({})
  const asked = useRef<Record<string, true>>({})

  useEffect(() => {
    for (const t of focus) {
      const key = t.toLowerCase()
      if (asked.current[key]) continue
      asked.current[key] = true
      api
        .tagPapers(t)
        .then((r) => setElsewhere((cur) => ({ ...cur, [key]: r.papers })))
        .catch(() => setElsewhere((cur) => ({ ...cur, [key]: [] })))
    }
  }, [focus])

  /** A rename or a delete moves counts in papers this panel is not looking at,
   *  so the census is thrown away wholesale rather than patched. */
  const forget = () => {
    asked.current = {}
    setElsewhere({})
  }

  const threads = useMemo<Thread[]>(() => {
    return tags
      .map((t) => {
        const low = t.name.toLowerCase()
        return {
          tag: t,
          here: marks
            .filter((m) => m.tags.some((x) => x.toLowerCase() === low))
            .sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0)),
        }
      })
      // Heaviest in this paper first. A tag you have used six times here is what
      // you came to the panel for; one that lives entirely in other papers is a
      // lead rather than a landmark, and belongs below the fold.
      .sort(
        (a, b) =>
          b.here.length - a.here.length ||
          b.tag.count - a.tag.count ||
          a.tag.name.localeCompare(b.tag.name),
      )
  }, [tags, marks])

  /** The paper's own tags: what this paper is about, filed library-wide.
   *  Suggestions come from the tags on its marks, then the library's. */
  const paperSection = paper && onPaperTags && (
    <div className="paper-tags-section">
      <div className="micro" style={{ marginBottom: 6 }}>This paper</div>
      <PaperTagPicker paper={paper} markTags={tags} onSave={onPaperTags} />
    </div>
  )

  if (tags.length === 0) {
    return (
      <>
        {paperSection}
        <div className="micro" style={{ margin: '18px 0 6px' }}>Tags on your marks</div>
        <p className="tiny dim" style={{ lineHeight: 1.65 }}>
          None yet. Select words and press # (or T), or tag a mark in its bubble — it becomes a
          thread: its passages here, the other papers carrying it, and its own line down the map.
        </p>
      </>
    )
  }

  // ◆ concepts are tags too, under the hood, but they have their own map; here
  // they would bury the tags you wrote by hand, so they fold into one line.
  const isConcept = (t: Thread) => t.tag.name.startsWith('concept:')
  const own = threads.filter((t) => !isConcept(t))
  const concepts = threads.filter(isConcept)
  const here = own.filter((t) => t.here.length > 0)
  const awayAll = own.filter((t) => t.here.length === 0)
  const AWAY_CLAMP = 8
  const away = allAway ? awayAll : awayAll.slice(0, AWAY_CLAMP)

  const row = (t: Thread) => (
    <ThreadRow
      key={t.tag.name}
      thread={t}
      all={tags}
      open={focus.some((f) => f.toLowerCase() === t.tag.name.toLowerCase())}
      recalling={recalled.some((r) => r.toLowerCase() === t.tag.name.toLowerCase())}
      papers={elsewhere[t.tag.name.toLowerCase()]}
      paperId={paperId}
      active={active}
      onFocus={onFocus}
      onRecall={onRecall}
      onJump={onJump}
      onOpenPaper={onOpenPaper}
      onOpenBeside={onOpenBeside}
      onRename={onRename}
      onDrop={onDrop}
      onEdited={forget}
    />
  )

  return (
    <>
      {paperSection}
      <div className="hstack" style={{ margin: paperSection ? '18px 0 9px' : '0 0 9px' }}>
        <span className="micro">
          Tags on your marks · {here.length} here · {own.length} in your library
        </span>
        <div className="topbar-spacer" />
        {recalled.length > 0 && (
          <button className="btn ghost tiny" onClick={onClearRecall}>
            back to the pages
          </button>
        )}
        {focus.length > 0 && (
          <button className="btn ghost tiny" onClick={onClearFocus} title="stop filtering the map">
            map: all
          </button>
        )}
      </div>

      {/* Two numbers per tag, and they only mean something as a pair — so they
          are given a heading rather than a tooltip each. A tag whose two
          columns match is a note about this paper; one where they diverge is a
          thread running through the literature. */}
      <div className="thread-legend micro">
        <span>tag</span>
        <span title="marks in this paper">here</span>
        <span title="marks across the library, over the papers carrying them">library</span>
      </div>

      {here.map(row)}

      {away.length > 0 && (
        <>
          {/* Nothing to jump to on these pages, but the thread is real and this
              is where it says so — and the census below each one is the whole
              reason to look. */}
          <div className="micro" style={{ margin: '18px 0 6px' }}>
            not in this paper — but in your library
          </div>
          {away.map(row)}
          {awayAll.length > AWAY_CLAMP && (
            <button className="btn ghost tiny" style={{ marginTop: 4 }} onClick={() => setAllAway((v) => !v)}>
              {allAway ? 'show fewer' : `show all ${awayAll.length}`}
            </button>
          )}
        </>
      )}

      {concepts.length > 0 && (
        <>
          <button className="btn ghost tiny" style={{ marginTop: 14 }} onClick={() => setShowConcepts((v) => !v)}
            title="◆ concept labels are stored as tags; they live on the concept map">
            ◆ {concepts.length} concept{concepts.length === 1 ? '' : 's'} {showConcepts ? '▾' : '▸'}
          </button>
          {showConcepts && concepts.map(row)}
        </>
      )}

      <datalist id="thread-tag-options">
        {tags.map((t) => (
          <option key={t.name} value={t.name} />
        ))}
      </datalist>
    </>
  )
}

/**
 * One thread: its head is always there, its body only when it is being followed.
 *
 * The editing state lives here rather than in the panel because it is per
 * thread — a parent holding "which row is being renamed" is the same state with
 * an extra way to be wrong about it.
 */
function ThreadRow({
  thread,
  all,
  open,
  recalling,
  papers,
  paperId,
  active,
  onFocus,
  onRecall,
  onJump,
  onOpenPaper,
  onOpenBeside,
  onRename,
  onDrop,
  onEdited,
}: {
  thread: Thread
  all: MarkTag[]
  open: boolean
  recalling: boolean
  /** Undefined while the census is still in flight. */
  papers: TagPaper[] | undefined
  paperId: string
  active: string
  onFocus: (tag: string) => void
  onRecall: (tag: string) => void
  onJump: (m: Annotation) => void
  onOpenPaper: (pid: string) => void
  onOpenBeside: (pid: string) => void
  onRename: (from: string, to: string) => Promise<boolean>
  onDrop: (name: string) => Promise<boolean>
  onEdited: () => void
}) {
  const { tag, here } = thread
  const [editing, setEditing] = useState(false)
  const [armed, setArmed] = useState(false)
  const [draft, setDraft] = useState(tag.name)
  const [busy, setBusy] = useState(false)

  // Closing a thread puts its management away with it: reopening it a week
  // later should not present a half-typed rename as if it were pending.
  useEffect(() => {
    if (open) return
    setEditing(false)
    setArmed(false)
  }, [open])

  /** The tag this rename would land on top of, if any — which makes it a merge
   *  rather than a rename, and worth saying out loud before it happens. */
  const wanted = draft.trim()
  const merging = all.find(
    (t) => t.name.toLowerCase() === wanted.toLowerCase() && t.name.toLowerCase() !== tag.name.toLowerCase(),
  )

  const run = async (work: Promise<boolean>) => {
    setBusy(true)
    const ok = await work
    setBusy(false)
    if (!ok) return
    setEditing(false)
    setArmed(false)
    onEdited()
  }

  const others = (papers ?? []).filter((p) => p.id !== paperId)

  return (
    <div className={`thread${open ? ' on' : ''}`}>
      <button
        className="thread-head"
        onClick={() => onFocus(tag.name)}
        title={open ? 'stop following this thread' : 'follow this thread — and aim the map at it'}
      >
        <span className="thread-name" title={tag.name}>{tag.name}</span>
        <span className="thread-here mono">{here.length || '·'}</span>
        <span className="thread-lib mono">
          {tag.count}
          <i>/{tag.papers}</i>
        </span>
      </button>

      {open && (
        <div className="thread-body">
          {here.length > 0 && (
            <div className="thread-marks">
              {here.map((m) => (
                <button
                  key={m.id}
                  className={`thread-mark${m.id === active ? ' on' : ''}`}
                  onClick={() => onJump(m)}
                  title="go to this passage"
                >
                  <i className="thread-swatch" style={{ background: markHue(m) }} />
                  <span className="mono faint">p{m.page + 1}</span>
                  <span className="thread-snip">
                    {(m.comment || m.quote || markStandIn(m.kind)).slice(0, 180)}
                  </span>
                </button>
              ))}
            </div>
          )}

          <div className="thread-sub micro">where else it lives</div>
          {papers === undefined ? (
            <Spinner />
          ) : others.length === 0 ? (
            <p className="tiny dim" style={{ margin: '0 0 4px' }}>
              Only this paper, so far.
            </p>
          ) : (
            others.map((p) => (
              // Two verbs, because a tag census raises two different questions.
              // "Open it" is leaving this paper for that one. "Beside" is the
              // question the census itself provokes — the tag says these two
              // are about the same thing, and the only way to find out whether
              // they agree is to have both of them on the screen at once.
              <div key={p.id} className="thread-paper-row">
                <button className="thread-paper" onClick={() => onOpenPaper(p.id)} title="open this paper">
                  <span className="thread-paper-title">{p.title}</span>
                  <span className="thread-paper-sub tiny faint">
                    {[p.author_line, p.year].filter(Boolean).join(' · ')}
                  </span>
                  <span className="chip dim">{p.count}</span>
                </button>
                <button
                  className="thread-beside"
                  onClick={() => onOpenBeside(p.id)}
                  title="hold it open beside this paper"
                >
                  ⧉
                </button>
              </div>
            ))
          )}

          <div className="thread-acts">
            <button
              className={`btn ghost tiny${recalling ? ' on' : ''}`}
              onClick={() => onRecall(tag.name)}
              title="leave the pages and stack every passage carrying this tag, from every paper"
            >
              gather passages ↗
            </button>
            <div className="topbar-spacer" />
            <button
              className="btn ghost tiny"
              onClick={() => {
                setDraft(tag.name)
                setArmed(false)
                setEditing((v) => !v)
              }}
            >
              rename
            </button>
            <button className="btn ghost tiny danger" onClick={() => { setEditing(false); setArmed((v) => !v) }}>
              delete
            </button>
          </div>

          {editing && (
            <div className="thread-manage">
              <input
                className="input"
                autoFocus
                value={draft}
                list="thread-tag-options"
                placeholder="a new name — or an existing tag, to merge into it"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || !wanted || busy) return
                  e.preventDefault()
                  void run(onRename(tag.name, wanted))
                }}
              />
              <div className="hstack">
                <button
                  className="btn primary tiny"
                  disabled={busy || !wanted || wanted.toLowerCase() === tag.name.toLowerCase()}
                  onClick={() => void run(onRename(tag.name, wanted))}
                >
                  {busy ? <Spinner /> : merging ? `Merge into “${merging.name}”` : 'Rename everywhere'}
                </button>
                <button className="btn tiny" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              </div>
              {/* `tiny`, not `micro`: micro is the mono uppercase label style,
                  and a whole sentence set in it shouts. */}
              <p className="tiny faint" style={{ margin: '2px 0 0', lineHeight: 1.5 }}>
                {merging
                  ? `${tag.count} marks join ${merging.count}. Two names become one idea, and that cannot be undone.`
                  : `Across all ${tag.papers} paper${tag.papers === 1 ? '' : 's'} carrying it, not just this one.`}
              </p>
            </div>
          )}

          {armed && (
            <div className="thread-manage">
              <p className="tiny" style={{ margin: 0, lineHeight: 1.55 }}>
                Take “{tag.name}” off {tag.count} mark{tag.count === 1 ? '' : 's'} in {tag.papers} paper
                {tag.papers === 1 ? '' : 's'}? The marks stay — only the thread through them goes.
              </p>
              <div className="hstack">
                <button className="btn tiny danger" disabled={busy} onClick={() => void run(onDrop(tag.name))}>
                  {busy ? <Spinner /> : 'Delete everywhere'}
                </button>
                <button className="btn tiny" onClick={() => setArmed(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** In-document search results, in reading order, with the line each hit sits on. */
/** The snippet with what was searched for picked out — case aside, as the
 *  search itself matches it. */
function Marked({ text, q }: { text: string; q: string }) {
  const needle = q.trim()
  if (!needle) return <>{text}</>
  const parts = text.split(new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'))
  return (
    <>
      {parts.map((p, i) => (i % 2 ? <mark key={i} className="hit-mark">{p}</mark> : p))}
    </>
  )
}

export function FindPanel({
  q,
  hits,
  loading,
  truncated,
  activeIndex,
  onPick,
}: {
  q: string
  hits: SearchHit[]
  loading: boolean
  truncated: boolean
  activeIndex: number
  onPick: (i: number) => void
}) {
  if (!q.trim()) {
    return (
      <p className="tiny dim" style={{ lineHeight: 1.65 }}>
        Type in the find bar over the pages (<kbd>⌘F</kbd>) — every match is listed here. <kbd>⏎</kbd> steps forward, <kbd>⇧⏎</kbd> back, <kbd>Esc</kbd> closes it. Hyphens
        broken across lines are rejoined before matching, so a word split by the typesetter still
        turns up.
      </p>
    )
  }
  if (loading) return <Spinner label="searching" />
  if (hits.length === 0) return <p className="tiny dim">No occurrence of “{q}” in this PDF.</p>

  return (
    <>
      <div className="micro" style={{ marginBottom: 8 }}>
        {hits.length}
        {truncated ? '+' : ''} hits
      </div>
      {hits.map((h, i) => (
        <button key={i} className={`hit-row${i === activeIndex ? ' on' : ''}`} onClick={() => onPick(i)}>
          <span className="mono faint">p{h.page + 1}</span>
          <span className="hit-snip">
            <Marked text={h.snippet} q={q} />
          </span>
        </button>
      ))}
    </>
  )
}
