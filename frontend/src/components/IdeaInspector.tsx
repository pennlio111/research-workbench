import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import IdeaAnalogy, { hasAnalogy, TraceAnalogy } from './IdeaAnalogy'
import IdeaTrace from './IdeaTrace'
import { ReviewModal } from './studio/Review'
import { When } from './time'
import { Markdown, Spinner, Tabs, VERDICT_HUE } from './ui'
import { useDraft } from './useDraft'
import { useStore, withToast } from '../store'
import type { IdeaDetail } from '../types'

type Tab = 'idea' | 'trace' | 'lineage'

const FIELDS = [
  ['title', 'Title'],
  ['body', 'Notes'],
  ['starts_from', 'Starts from'],
  // The app's six parts of a paper, in the conditional: an idea is written
  // the way the papers it cooks from are read.
  ['rationale', 'Motivation'],
  ['hypothesis', 'Hypothesis'],
  ['problem', 'Problem formulation'],
  ['method', 'Method'],
  ['expected_signal', 'Expected results'],
  ['risk', 'Limitations / risk'],
  ['effort', 'Effort'],
] as const

type Wording = Record<(typeof FIELDS)[number][0], string>

const wording = (idea: IdeaDetail) =>
  Object.fromEntries(FIELDS.map(([k]) => [k, idea[k] ?? ''])) as Wording

const STATUSES = ['seed', 'exploring', 'committed', 'dropped'] as const

/**
 * An idea, read the same way a paper is read.
 *
 * A paper and an idea are the same kind of object — one move in the search —
 * separated only by whether the move has been made. So this panel has the same
 * anatomy as a paper's advance record: what it starts from, what it does, what
 * comes out. The difference is tense and honesty: every block here is written
 * in the conditional and marked as conjecture, and the only section allowed to
 * read as evidence is the one filled in after the thing was actually run.
 */
export default function IdeaInspector({
  ideaId,
  onChanged,
  onOpen,
  onClose,
  onBoard,
}: {
  ideaId: string
  onChanged?: () => void
  /** Go to another idea: a parent, or something branched off this one. */
  onOpen?: (id: string) => void
  onClose?: () => void
  /** Already standing on the board, so there is no offering to go there. */
  onBoard?: boolean
}) {
  const navigate = useNavigate()
  const { toast } = useStore()
  const [idea, setIdea] = useState<IdeaDetail | null>(null)
  const [tab, setTab] = useState<Tab>('idea')
  const [busy, setBusy] = useState(false)
  const [doomed, setDoomed] = useState(false)
  /** A stress-test open over the panel: new, or a past one by id. */
  const [review, setReview] = useState<{ open?: string } | null>(null)
  // Non-empty while editing. A draft rather than a flag, so clicking another
  // idea, or reloading, comes back to the words rather than to nothing.
  const [draft, setDraft] = useDraft(`edit.${ideaId}`)

  const [missing, setMissing] = useState(false)
  const [tracing, setTracing] = useState(false)
  const projectName = useStore((s) => s.projects.find((p) => p.id === idea?.project_id)?.name ?? 'this project')
  const wanted = useRef(ideaId)
  wanted.current = ideaId

  const load = useCallback(async () => {
    const d = await withToast(api.idea(ideaId))
    // Another idea may have been opened while this one was on its way.
    if (wanted.current !== ideaId) return
    if (d) setIdea(d)
    else setMissing(true)
  }, [ideaId])

  useEffect(() => {
    setIdea(null)
    setTab('idea')
    setDoomed(false)
    setMissing(false)
    void load()
  }, [load])

  if (!idea || idea.id !== ideaId) {
    return (
      <div className="inspector">
        <div className="inspector-body">
          {missing ? (
            <p className="tiny dim">
              This idea could not be opened. It may have been deleted.{' '}
              {onClose && <button className="linkish" onClick={onClose}>Close</button>}
            </p>
          ) : (
            <Spinner label="loading" />
          )}
        </div>
      </div>
    )
  }

  const changed = async () => {
    await load()
    onChanged?.()
  }

  const patch = async (b: Partial<IdeaDetail>) => {
    const r = await withToast(api.patchIdea(idea.id, b))
    await changed()
    return Boolean(r)
  }

  const remove = async () => {
    setBusy(true)
    const r = await withToast(api.deleteIdea(idea.id), 'Deleted')
    setBusy(false)
    if (r === undefined) return
    setDraft('')
    onClose?.()
    onChanged?.()
  }

  const commit = async () => {
    setBusy(true)
    const r = await withToast(api.promoteIdea(idea.id))
    setBusy(false)
    if (r) {
      toast(`Committed as ${r.node.node_id} — now it is something you are doing`, 'ok')
      await load()
      onChanged?.()
    }
  }

  const ran = idea.outcome
  const verdict = ran?.observation?.status ?? ''

  return (
    <div className="inspector">
      {review && (
        <ReviewModal projectId={idea.project_id} paperIds={idea.source_paper_ids ?? []}
          idea={{ id: idea.id, title: idea.title, hypothesis: idea.hypothesis, method: idea.method }}
          openId={review.open} onChanged={changed} onClose={() => { setReview(null); void changed() }} />
      )}
      <div className="inspector-head">
        <div className="hstack" style={{ flexWrap: 'wrap', gap: 5 }}>
          <span className="chip" style={{ color: 'var(--accent)' }}>
            ◈ {idea.kind === 'spark' ? 'spark' : 'proposal'}
          </span>
          {idea.effort && <span className="chip dim">{idea.effort}</span>}
          {idea.origin !== 'manual' && <span className="chip dim">{idea.origin}</span>}
          {idea.promoted_node && <span className="chip mono">{idea.promoted_node}</span>}
          {onClose && (
            <>
              <div className="topbar-spacer" />
              <button className="btn ghost tiny" onClick={onClose} aria-label="Close">×</button>
            </>
          )}
        </div>
        <h2 className="inspector-title" style={{ marginTop: 8 }}>{idea.title}</h2>
        <div className="inspector-meta">
          written <When at={idea.created_at} />
          {idea.updated_at !== idea.created_at && <> · touched <When at={idea.updated_at} /></>}
        </div>

        <div className="hstack" style={{ marginTop: 10, flexWrap: 'wrap', gap: 6 }}>
          <div className="seg" role="group" aria-label="Status">
            {STATUSES.map((st) => (
              <button
                key={st}
                className={`seg-btn${idea.status === st ? ' on' : ''}`}
                aria-pressed={idea.status === st}
                // Committing puts a node on the trajectory, which a status
                // alone cannot do, so it has its own button.
                disabled={st === 'committed' && !idea.promoted_node}
                title={st === 'committed' && !idea.promoted_node ? 'Use “Commit to trajectory”' : undefined}
                onClick={() => idea.status !== st && patch({ status: st })}
              >
                {st}
              </button>
            ))}
          </div>
          {idea.status !== 'committed' && !idea.promoted_node && (
            <button className="btn primary tiny" onClick={commit} disabled={busy}>
              {busy ? <Spinner /> : 'Commit to trajectory'}
            </button>
          )}
          <button className="btn tiny" onClick={() => setReview({})}
            title="Agent discussion (beta): a room of critical reviewers attacks it, one axis at a time; their next actions come back as ideas built on it">
            Stress-test <span className="beta-tag">beta</span>
          </button>
          {!draft && (
            <button
              className="btn tiny"
              onClick={() => {
                setTab('idea')
                setDraft(JSON.stringify(wording(idea)))
              }}
            >
              Edit
            </button>
          )}
          {!onBoard && (
            <button className="btn tiny" onClick={() => navigate(`/studio?idea=${idea.id}`)}>
              Open board
            </button>
          )}
          {doomed ? (
            <>
              <button className="btn danger-solid tiny" onClick={remove} disabled={busy}>
                Delete it and its trace
              </button>
              <button className="btn ghost tiny" onClick={() => setDoomed(false)}>keep</button>
            </>
          ) : (
            <button className="btn ghost tiny danger" onClick={() => setDoomed(true)}>delete</button>
          )}
        </div>
      </div>

      <Tabs
        tabs={[
          { key: 'idea' as Tab, label: 'The idea' },
          { key: 'trace' as Tab, label: 'Trace', n: idea.trace.length },
          { key: 'lineage' as Tab, label: 'Where it came from', n: idea.source_papers.length + (idea.parent ? 1 : 0) },
        ]}
        active={tab}
        onChange={setTab}
      />

      <div className="inspector-body">
        {tab === 'idea' && draft && (
          <EditIdea
            key={idea.id}
            idea={idea}
            draft={draft}
            onDraft={setDraft}
            onSave={patch}
          />
        )}
        {tab === 'idea' && !draft && (
          <>
            {/* What you wrote, first and in full. */}
            {idea.body && (
              <div className="card">
                <Markdown>{idea.body}</Markdown>
              </div>
            )}

            {(idea.reviews?.length ?? 0) > 0 && (
              <div className="card idea-reviews">
                <div className="card-head"><span className="card-title">Stress-tests · {idea.reviews!.length}</span></div>
                {idea.reviews!.map((r) => {
                  const weak = r.scorecard.filter((x) => x.verdict === 'broken' || x.verdict === 'weak').map((x) => x.axis)
                  return (
                    <button key={r.id} className="idea-review" onClick={() => setReview({ open: r.id })}>
                      <span className="idea-review-verdict">
                        {r.status === 'done' ? r.verdict || 'closed' : r.status === 'error' ? 'stopped — open it to resume' : 'running…'}
                      </span>
                      <span className="idea-review-meta">
                        <When at={r.created_at} />{weak.length > 0 && <> · weak on {weak.join(', ')}</>}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}

            {/* How it was reached: the paper it borrows from, the essence the
                two share, what maps to what. Read before the plan, because the
                plan is only as good as the analogy under it. */}
            {hasAnalogy(idea.analogy) ? (
              <IdeaAnalogy
                analogy={idea.analogy}
                project={projectName}
                onOpenPaper={(pid) => navigate(`/paper/${pid}`)}
              />
            ) : (
              idea.source_papers.length > 0 && (
                <TraceAnalogy
                  busy={tracing}
                  onTrace={async () => {
                    setTracing(true)
                    const r = await withToast(api.traceAnalogy(idea.id))
                    setTracing(false)
                    if (r) void load()
                  }}
                />
              )
            )}

            {/* Say plainly what this is, so nothing below gets mistaken for a result. */}
            <div className="conjecture">
              {ran
                ? 'Committed and run — the outcome is at the bottom. Everything above it was the prediction.'
                : 'Not run. Everything here is what you expect to happen, not what happened.'}
            </div>

            {idea.starts_from && (
              <div className="sao prior conjectured">
                <div className="sao-label">Starts from</div>
                <div className="sao-body">
                  {idea.source_papers.length > 0 ? (
                    <span className="idea-paper-links">
                      {idea.source_papers
                        .filter((p) => idea.starts_from.toLowerCase().includes(p.title.split(':')[0].trim().toLowerCase()))
                        .map((p) => (
                          <button key={p.id} className="idea-paper-link" onClick={() => navigate(`/paper/${p.id}`)} title={p.title}>
                            {p.title} <span aria-hidden>↗</span>
                          </button>
                        ))}
                    </span>
                  ) : null}
                  {!idea.source_papers.some((p) =>
                    idea.starts_from.toLowerCase().includes(p.title.split(':')[0].trim().toLowerCase()),
                  ) && idea.starts_from}
                </div>
              </div>
            )}
            {idea.rationale && (
              <div className="sao conjectured">
                <div className="sao-label">① Motivation</div>
                <div className="sao-body">{idea.rationale}</div>
              </div>
            )}
            {idea.hypothesis && (
              <div className="sao action conjectured">
                <div className="sao-label">② Hypothesis</div>
                <div className="sao-body">{idea.hypothesis}</div>
              </div>
            )}
            {idea.problem && (
              <div className="sao conjectured">
                <div className="sao-label">③ Problem formulation</div>
                <div className="sao-body">{idea.problem}</div>
              </div>
            )}
            {idea.method && (
              <div className="sao action conjectured">
                <div className="sao-label">④ Method</div>
                <div className="sao-body">{idea.method}</div>
              </div>
            )}
            {idea.expected_signal && (
              <div className="sao observation conjectured">
                <div className="sao-label">⑤ Expected results</div>
                <div className="sao-body">{idea.expected_signal}</div>
              </div>
            )}
            {idea.risk && (
              <div className="sao conjectured" style={{ borderLeftColor: 'var(--bad)' }}>
                <div className="sao-label">⑥ Limitations / risk</div>
                <div className="sao-body">{idea.risk}</div>
              </div>
            )}

            {!idea.body && !idea.hypothesis && !idea.method && !idea.expected_signal && (
              <div className="card flat">
                <p className="tiny dim" style={{ lineHeight: 1.6 }}>
                  A rough one, with nothing filled in yet — which is fine, that is what sparks are.
                  Sharpen it when it earns the effort: what would it test, what would you run, and
                  which number would tell you to stop.
                </p>
              </div>
            )}

            {ran && (
              <div className="card" style={{ borderLeft: `3px solid ${VERDICT_HUE[verdict] ?? 'var(--paper-faint)'}`, marginTop: 16 }}>
                <div className="card-head">
                  <span className="card-title">What actually happened</span>
                  <span className="chip mono">{ran.node_id}</span>
                  {verdict && (
                    <span className="chip" style={{ color: VERDICT_HUE[verdict] }}>{verdict}</span>
                  )}
                </div>
                {ran.observation ? (
                  <>
                    <div style={{ fontFamily: 'var(--font-text)', lineHeight: 1.55 }}>
                      {ran.observation.title}
                    </div>
                    {ran.observation.summary && (
                      <div className="tiny dim" style={{ marginTop: 6, lineHeight: 1.55 }}>
                        {ran.observation.summary}
                      </div>
                    )}
                    {Object.keys((ran.observation.payload?.metrics as object) ?? {}).length > 0 && (
                      <dl className="kv" style={{ marginTop: 10 }}>
                        {Object.entries(ran.observation.payload.metrics as Record<string, unknown>).map(
                          ([k, v]) => (
                            <div key={k} style={{ display: 'contents' }}>
                              <dt>{k}</dt>
                              <dd className="mono">{String(v)}</dd>
                            </div>
                          ),
                        )}
                      </dl>
                    )}
                  </>
                ) : (
                  <p className="tiny dim" style={{ margin: 0 }}>
                    Committed as {ran.node_id}, but nothing observed yet. Log what happened from the
                    Trajectory, or with <span className="mono">wb step</span>.
                  </p>
                )}
              </div>
            )}
          </>
        )}

        {tab === 'trace' && <IdeaTrace key={idea.id} idea={idea} onChanged={changed} onOpen={onOpen} />}

        {tab === 'lineage' && (
          <>
            {idea.from_review && (
              <div className="card">
                <div className="card-head">
                  <span className="card-title">Came out of a review</span>
                </div>
                <div className="tiny" style={{ lineHeight: 1.5 }}>{idea.from_review.topic}</div>
                {idea.from_review.scorecard
                  .filter((r) => r.verdict === 'broken' || r.verdict === 'weak')
                  .slice(0, 3)
                  .map((r) => (
                    <div className="tiny faint" key={r.axis} style={{ marginTop: 5 }}>
                      <span className="mono">{r.axis}</span> — {r.finding}
                    </div>
                  ))}
              </div>
            )}

            {idea.parent && (
              <div className="card">
                <div className="card-head"><span className="card-title">Builds on your idea</span></div>
                <IdeaLink id={idea.parent.id} title={idea.parent.title} onOpen={onOpen} />
              </div>
            )}

            <div className="card">
              <div className="card-head">
                <span className="card-title">Standing on</span>
                <span className="card-actions tiny faint">{idea.source_papers.length} papers</span>
              </div>
              {idea.source_papers.length === 0 ? (
                <p className="tiny dim" style={{ margin: 0 }}>
                  Not attached to any paper. Select papers in the Library and capture the idea again,
                  or it stays free-floating on the map.
                </p>
              ) : (
                idea.source_papers.map((p) => (
                  <div key={p.id} style={{ marginBottom: 12 }}>
                    <button className="idea-paper-link block" onClick={() => navigate(`/paper/${p.id}`)} title="open the paper">
                      {p.title} <span aria-hidden>↗</span>
                    </button>
                    <div className="tiny faint">{p.author_line}, {p.year ?? 'n.d.'}</div>
                    {p.key_advance && (
                      <div className="tiny dim" style={{ marginTop: 4, lineHeight: 1.5 }}>
                        {p.key_advance}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {idea.children.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Built on this</span></div>
                {idea.children.map((c) => (
                  <div key={c.id} className="tiny" style={{ marginBottom: 4 }}>
                    <IdeaLink id={c.id} title={c.title} onOpen={onOpen} />{' '}
                    <span className="faint">· {c.status}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function IdeaLink({ id, title, onOpen }: { id: string; title: string; onOpen?: (id: string) => void }) {
  return onOpen ? (
    <button className="linkish tiny" onClick={() => onOpen(id)}>{title}</button>
  ) : (
    <span className="tiny">{title}</span>
  )
}

/**
 * Reword it. Only what actually changed is sent, so the trace records the edit
 * you made rather than nine fields you happened to have open.
 */
function EditIdea({
  idea,
  draft,
  onDraft,
  onSave,
}: {
  idea: IdeaDetail
  draft: string
  onDraft: (text: string) => void
  onSave: (b: Partial<IdeaDetail>) => Promise<boolean>
}) {
  const [busy, setBusy] = useState(false)
  const now = wording(idea)
  let words = now
  try {
    words = { ...now, ...(JSON.parse(draft) as Partial<Wording>) }
  } catch {
    /* a draft that will not parse is no draft: start from what is saved */
  }
  const diff = Object.fromEntries(
    FIELDS.filter(([k]) => words[k] !== now[k]).map(([k]) => [k, words[k]]),
  ) as Partial<Wording>
  const dirty = Object.keys(diff).length > 0

  const save = async () => {
    if (busy || !words.title.trim()) return
    if (!dirty) return onDraft('')
    setBusy(true)
    // Cleared only once saved; on failure the words stay in the form.
    if (await onSave(diff)) onDraft('')
    setBusy(false)
  }

  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          void save()
        }
      }}
    >
      {FIELDS.map(([k, label]) => (
        <div className="field" key={k}>
          <label htmlFor={`idea-${k}`}>{label}</label>
          <textarea
            id={`idea-${k}`}
            className="textarea"
            rows={k === 'body' ? 5 : 2}
            value={words[k]}
            readOnly={busy}
            autoFocus={k === 'title'}
            onChange={(e) =>
              // Titles are one line wherever they are shown.
              onDraft(JSON.stringify({
                ...words,
                [k]: k === 'title' ? e.target.value.replace(/\n/g, ' ') : e.target.value,
              }))
            }
          />
        </div>
      ))}
      <div className="hstack" style={{ gap: 6 }}>
        <span className="tiny faint">The old wording stays on the trace · ⌘↵</span>
        <div className="topbar-spacer" />
        <button className="btn ghost tiny" onClick={() => onDraft('')} disabled={busy}>
          {dirty ? 'Discard changes' : 'Cancel'}
        </button>
        <button className="btn primary tiny" onClick={save} disabled={busy || !words.title.trim()}>
          {busy ? <Spinner /> : 'Save'}
        </button>
      </div>
    </div>
  )
}
