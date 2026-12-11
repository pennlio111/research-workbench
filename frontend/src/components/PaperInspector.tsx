import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import ConfirmDelete from './ConfirmDelete'
import { ProjectChip } from './Filing'
import Backlinks from './notebook/Backlinks'
import { Field, Spinner, Tabs } from './ui'
import { useStore, withToast } from '../store'
import { READING_LABEL, type Paper, type PaperStatus } from '../types'
import { Segmented } from './controls'
import { StandingCard } from './Standing'
import VerdictCard from './reader/Verdict'
import PaperStructure from './PaperStructure'
import PaperExtras from './PaperExtras'

type Tab = 'overview' | 'advance' | 'notes' | 'similar' | 'yours'

/** In the order of the work board's columns. */
const STATUSES: PaperStatus[] = ['unread', 'to_read', 'reading', 'paused', 'read']

export default function PaperInspector({
  paperId,
  onChanged,
  onDeleted,
  initialTab = 'overview',
  refresh = 0,
}: {
  paperId: string
  onChanged?: () => void
  /** The paper is gone — the caller has to stop pointing at it. */
  onDeleted?: (id: string) => void
  /** Opening from the map lands on the parsed record, not the metadata. */
  initialTab?: Tab
  /** Bumped by the view behind this panel when it has changed the same paper —
   *  starring the row, say. Re-reads without blanking: what is on screen is
   *  still true, one fact about it has moved. */
  refresh?: number
}) {
  const navigate = useNavigate()
  const { projectId, isSelected, toggleSelect, toast } = useStore()
  const [paper, setPaper] = useState<Paper | null>(null)
  const [tab, setTab] = useState<Tab>(initialTab)
  const [busy, setBusy] = useState('')
  /** The paper whose parse was asked for with nothing changed: asking again means it. */
  const [same, setSame] = useState('')
  // The hidden file picker behind Upload PDF. Up here with the other hooks:
  // below the loading return it would change the hook order once the paper
  // arrives.
  const pdfInput = useRef<HTMLInputElement>(null)
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const [similar, setSimilar] = useState<{ paper_id: string; title: string; score: number }[] | null>(null)

  const load = async () => {
    const p = await withToast(api.paper(paperId))
    if (p) setPaper(p)
  }

  useEffect(() => {
    setPaper(null)
    setSimilar(null)
    setTab(initialTab)
    setEditing(false)
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paperId, initialTab])

  /* Only on an actual bump. Opening a paper after the counter has already been
     turned would otherwise fetch the record twice — once for the new id, once
     for a "change" that is really just this panel meeting the counter. */
  const seenRefresh = useRef(refresh)
  useEffect(() => {
    if (refresh === seenRefresh.current) return
    seenRefresh.current = refresh
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh])

  useEffect(() => {
    if (tab === 'similar' && similar === null) {
      void api.similar(paperId, projectId).then((r) => setSimilar(r.similar)).catch(() => setSimilar([]))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, paperId])

  if (!paper) {
    return (
      <div className="inspector">
        <div className="inspector-body">
          <Spinner label="loading" />
        </div>
      </div>
    )
  }

  const patch = async (b: Partial<Paper>) => {
    const p = await withToast(api.patchPaper(paper.id, b))
    if (p) {
      setPaper(p)
      onChanged?.()
    }
  }

  const analyze = async () => {
    setBusy('analyze')
    const r = await withToast(api.analyze(paper.id, same === paper.id))
    setBusy('')
    setSame(r?.unchanged ? paper.id : '')
    if (r?.unchanged) {
      toast('Nothing has changed since it was parsed, so the model was not asked', 'ok')
    } else if (r) {
      toast(`Advance record parsed · ${r.cited_matches} citation(s) matched into the map`, 'ok')
      await load()
      setTab('advance')
      onChanged?.()
    }
  }


  const fetchPdf = async () => {
    setBusy('pdf')
    const r = await withToast(api.fetchPdf(paper.id))
    setBusy('')
    if (r) {
      toast(`PDF stored · ${r.page_count} pages, ${r.fulltext_chars.toLocaleString()} characters of text`, 'ok')
      await load()
      onChanged?.()
    }
  }

  // When it cannot be fetched (paywalled, offline, a title-only record): the
  // file from disk, stored on this paper.
  const attachPdf = async (file: File | undefined) => {
    if (!file) return
    setBusy('upload')
    const r = await withToast(api.attachPdf(paper.id, file))
    setBusy('')
    if (pdfInput.current) pdfInput.current.value = ''
    if (r) {
      toast(`PDF stored · ${r.page_count} pages, ${r.fulltext_chars.toLocaleString()} characters of text`, 'ok')
      await load()
      onChanged?.()
    }
  }

  const a = paper.analysis
  const selected = isSelected(paper.id)

  return (
    <div className="inspector">
      <div className="inspector-head">
        <h2
          className="inspector-title editable"
          onClick={() => {
            setTab('overview')
            setEditing(true)
          }}
          title="click to correct this record"
        >
          {paper.title}
        </h2>
        <div className="inspector-meta">
          {paper.authors.slice(0, 3).join('; ')}
          {paper.authors.length > 3 ? ' et al.' : ''} · {paper.year ?? 'n.d.'}
          {paper.venue ? ` · ${paper.venue}` : ''}
        </div>

        <div className="hstack" style={{ marginTop: 10, flexWrap: 'wrap', gap: 6 }}>
          {paper.has_pdf ? (
            <button className="btn primary tiny" onClick={() => navigate(`/paper/${paper.id}`)}>
              Read
            </button>
          ) : (
            <>
              <button className="btn tiny" onClick={fetchPdf} disabled={busy === 'pdf' || busy === 'upload'}>
                {busy === 'pdf' ? <Spinner /> : 'Get PDF'}
              </button>
              <button
                className="btn tiny"
                onClick={() => pdfInput.current?.click()}
                disabled={busy === 'pdf' || busy === 'upload'}
                title="attach the PDF from your disk — for papers it cannot fetch"
              >
                {busy === 'upload' ? <Spinner /> : 'Upload PDF'}
              </button>
              <input
                ref={pdfInput}
                type="file"
                accept="application/pdf,.pdf"
                hidden
                onChange={(e) => attachPdf(e.target.files?.[0])}
              />
            </>
          )}
          <button className="btn tiny" onClick={analyze} disabled={busy === 'analyze'}>
            {busy === 'analyze' ? <Spinner /> : same === paper.id ? 'Parse anyway' : paper.analyzed ? 'Re-parse advance' : 'Parse advance'}
          </button>
          <button
            className={`btn tiny${editing ? ' on' : ''}`}
            onClick={() => {
              setTab('overview')
              setEditing((v) => !v)
            }}
            title="correct the title, authors, year, identifiers"
          >
            {editing ? '✕ editing' : 'Edit'}
          </button>
          <button className={`btn tiny${selected ? ' on' : ''}`} onClick={() => toggleSelect(paper.id)}>
            {selected ? '✓ in set' : '+ set'}
          </button>
          {/* The shelf, from the panel. The same act as the star in the library
              row and the S key, said in the place you land when you have opened
              a paper to decide whether it is worth keeping close. */}
          <button
            className={`btn tiny${paper.starred ? ' on' : ''}`}
            onClick={() => patch({ starred: !paper.starred })}
            title={
              paper.starred
                ? 'on the star shelf — the library’s ★ starred list'
                : 'keep it within reach — it joins the library’s ★ starred list'
            }
          >
            {paper.starred ? '★ starred' : '☆ star'}
          </button>
          <button
            className={`btn tiny${paper.anchor ? ' on' : ''}`}
            onClick={() => patch({ anchor: !paper.anchor })}
            title={
              paper.anchor
                ? 'an anchor — new papers are explained through it'
                : 'mark as an anchor: a paper you know well, used to explain new papers by analogy'
            }
          >
            {paper.anchor ? '⚓ anchor' : '⚓ make anchor'}
          </button>
          {paper.url && (
            <a className="btn tiny" href={paper.url} target="_blank" rel="noreferrer">
              source ↗
            </a>
          )}
        </div>
      </div>

      <Tabs
        tabs={[
          { key: 'overview' as Tab, label: 'Paper' },
          { key: 'advance' as Tab, label: 'Advance' },
          // Separate from Notes on purpose: those are write-ups *of* the paper,
          // several of them written by a model. This is what you made of it.
          { key: 'yours' as Tab, label: 'Yours' },
          { key: 'similar' as Tab, label: 'Nearby' },
        ]}
        active={tab}
        onChange={setTab}
      />

      <div className="inspector-body">
        {tab === 'yours' && <Backlinks kind="paper" id={paper.id} />}

        {tab === 'overview' && !editing && /^https?:\/\//i.test(paper.title) && (
          <div className="notice">
            <b>This record never resolved.</b> The link was reachable but nothing behind it described the
            paper, so the URL is standing in for a title. Fetch the PDF and press <b>refresh</b> to read
            the metadata off the file, or <b>Edit</b> it in by hand.
            <div className="hstack" style={{ marginTop: 8 }}>
              <button className="btn primary tiny" onClick={() => setEditing(true)}>
                Edit record
              </button>
            </div>
          </div>
        )}

        {tab === 'overview' && editing && (
          <RecordForm
            paper={paper}
            onPatch={patch}
            onRefreshed={(p) => {
              setPaper(p)
              onChanged?.()
            }}
            onClose={() => setEditing(false)}
          />
        )}

        {tab === 'overview' && !editing && (
          <>
            {/* What you concluded, if you have — before anything about the paper. */}
            <VerdictCard paperId={paper.id} paperTitle={paper.title} />
            <StandingCard paperId={paper.id} />
            <div className="card">
              <div className="card-head">
                <span className="card-title">Reading state</span>
              </div>
              <div className="hstack" style={{ gap: 4 }}>
                <Segmented label="Reading state" value={paper.status} onChange={(s) => patch({ status: s })}
                  options={STATUSES.map((s) => ({ key: s, label: READING_LABEL[s] }))} />
              </div>
            </div>

            <TagEditor paper={paper} onSave={(tags) => patch({ tags })} />

            {paper.structure && <PaperStructure parts={paper.structure} />}

            <PaperExtras paperId={paper.id} />

            {paper.abstract && (
              <div className="card">
                <div className="card-head">
                  <span className="card-title">Abstract</span>
                </div>
                <div style={{ fontFamily: 'var(--font-text)', lineHeight: 1.6, fontSize: 'var(--fs-small)' }}>
                  {paper.abstract}
                </div>
              </div>
            )}

            <RecordCard
              paper={paper}
              onEdit={() => setEditing(true)}
              onRefreshed={(p) => {
                setPaper(p)
                onChanged?.()
              }}
            />

            <ManageCard
              paper={paper}
              projectId={projectId}
              onRemovedFromProject={() => { void load(); onChanged?.() }}
              onDelete={() => setConfirming(true)}
            />
          </>
        )}

        {tab === 'advance' && (
          <>
            {!a ? (
              <div className="card flat">
                <p className="tiny dim" style={{ lineHeight: 1.6 }}>
                  This paper has not been parsed yet. Parsing reads it as one move in the search — the
                  state of the field it starts from, what it does, what it observed — and links it to the
                  work it advances past, which is what draws the lineage map.
                </p>
                <button className="btn primary" onClick={analyze} disabled={busy === 'analyze'}>
                  {busy === 'analyze' ? <Spinner label="reading" /> : 'Parse advance record'}
                </button>
              </div>
            ) : (
              <>
                {a.key_advance && (
                  <div className="card" style={{ borderLeft: '3px solid var(--accent)' }}>
                    <div className="card-title" style={{ marginBottom: 5 }}>Key advance</div>
                    <div style={{ fontFamily: 'var(--font-text)', fontSize: 'var(--fs-base)', lineHeight: 1.55 }}>
                      {a.key_advance}
                    </div>
                  </div>
                )}

                {/* The move, as one line across: where the field was, what this
                    paper did, where it left it. The reading of the paper itself —
                    its problem, results and limits — is the guide's job; what is
                    here is the diff against prior work that the lineage map is
                    drawn from. */}
                <div className="move">
                  <div className="move-step prior">
                    <div className="sao-label">Before</div>
                    <div className="move-body">{a.prior_state}</div>
                  </div>
                  <div className="move-step action">
                    <div className="sao-label">This paper</div>
                    <div className="move-body">{a.action}</div>
                  </div>
                  <div className="move-step next">
                    <div className="sao-label">After</div>
                    <div className="move-body">{a.new_state}</div>
                  </div>
                </div>

                {a.deltas.length > 0 && (
                  <div className="card">
                    <div className="card-head"><span className="card-title">What changed vs. prior work</span></div>
                    <ul className="bullets">{a.deltas.slice(0, 4).map((d, i) => <li key={i}>{d}</li>)}</ul>
                  </div>
                )}
                {a.builds_on_raw.length > 0 && (
                  <div className="card">
                    <div className="card-head"><span className="card-title">Builds on</span></div>
                    {a.builds_on_raw.map((b, i) => (
                      <div key={i} style={{ marginBottom: 9 }}>
                        <div className="tiny" style={{ color: 'var(--paper)' }}>
                          {b.title} {b.year ? <span className="faint">({b.year})</span> : null}
                        </div>
                        <div className="tiny faint">
                          <span className="mono">{b.relation ?? 'advances'}</span> — {b.delta}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {Object.keys(a.metrics).length > 0 && (
                  <div className="metric-chips">
                    {Object.entries(a.metrics).slice(0, 4).map(([k, v]) => (
                      <span key={k} className="metric-chip">
                        <b className="mono">{String(v)}</b> {k}
                      </span>
                    ))}
                  </div>
                )}

                {a.open_questions.length > 0 && (
                  <details className="advance-more">
                    <summary className="tiny faint">left open</summary>
                    <ul className="bullets">{a.open_questions.map((d, i) => <li key={i}>{d}</li>)}</ul>
                  </details>
                )}
                <div className="tiny faint mono">parsed by {a.model} · {a.created_at.slice(0, 16).replace('T', ' ')}</div>
              </>
            )}
          </>
        )}


        {tab === 'similar' && (
          <>
            {similar === null ? (
              <Spinner label="comparing" />
            ) : similar.length === 0 ? (
              <p className="tiny dim">Nothing close enough in the library yet.</p>
            ) : (
              similar.map((s) => (
                <div key={s.paper_id} className="card" style={{ cursor: 'pointer' }} onClick={() => onChanged?.()}>
                  <div className="hstack" style={{ alignItems: 'flex-start' }}>
                    <span className="mono tiny faint" style={{ minWidth: 34 }}>
                      {s.score.toFixed(2)}
                    </span>
                    <span style={{ fontFamily: 'var(--font-text)', fontSize: 'var(--fs-small)', lineHeight: 1.4 }}>
                      {s.title}
                    </span>
                  </div>
                </div>
              ))
            )}
          </>
        )}
      </div>

      {confirming && (
        <ConfirmDelete
          ids={[paper.id]}
          known={[paper]}
          onCancel={() => setConfirming(false)}
          onDone={() => {
            setConfirming(false)
            onDeleted?.(paper.id)
            onChanged?.()
          }}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

/**
 * The bibliographic record as read.
 *
 * Correcting it is a mode, entered from the button in the header rather than
 * from a link buried down here — an editor you have to scroll past an abstract
 * to discover is one nobody finds, which is exactly what happened to the first
 * version of this.
 */
function RecordCard({
  paper,
  onEdit,
  onRefreshed,
}: {
  paper: Paper
  onEdit: () => void
  onRefreshed: (p: Paper) => void
}) {
  const [busy, setBusy] = useState(false)
  const toast = useStore((s) => s.toast)

  const refresh = async () => {
    setBusy(true)
    const r = await withToast(api.refreshPaper(paper.id))
    setBusy(false)
    if (!r) return
    if (r.changed.length === 0) {
      toast(`Nothing new found — resolved from ${r.resolved_from.slice(0, 60)}`, 'info')
      return
    }
    toast(`Updated ${r.changed.join(', ')}${r.via === 'pdf' ? ' — read from the stored PDF' : ''}`, 'ok')
    onRefreshed(r.paper)
  }

  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">Record</span>
        <div className="card-actions">
          <button className="btn ghost tiny" onClick={refresh} disabled={busy} title="look this paper up again">
            {busy ? <Spinner /> : 'refresh'}
          </button>
          <button className="btn ghost tiny" onClick={onEdit}>
            edit
          </button>
        </div>
      </div>
      <dl className="kv">
        {paper.doi && <><dt>DOI</dt><dd className="mono tiny">{paper.doi}</dd></>}
        {paper.arxiv_id && <><dt>arXiv</dt><dd className="mono tiny">{paper.arxiv_id}</dd></>}
        <dt>Source</dt>
        <dd className="mono tiny">{paper.source}</dd>
        <dt>PDF</dt>
        <dd className="mono tiny">
          {paper.has_pdf ? `${paper.page_count} pages` : 'not stored'}
          {paper.has_fulltext ? ' · text extracted' : ''}
        </dd>
        <dt>Marks</dt>
        <dd className="mono tiny">{paper.annotation_count}</dd>
        <dt>Added</dt>
        <dd className="mono tiny">{paper.added_at.slice(0, 10)}</dd>
      </dl>
    </div>
  )
}

/**
 * Correcting the record by hand.
 *
 * Automatic resolution fails in ordinary ways — a publisher behind a bot check,
 * a paper with no landing page, a link that only ever pointed at a file — and
 * when it does, the record needs hands on it. `re-resolve` tries again using
 * whatever identifier you have just typed, which is the fast path when you know
 * the arXiv id but not the rest.
 */
function RecordForm({
  paper,
  onPatch,
  onRefreshed,
  onClose,
}: {
  paper: Paper
  onPatch: (b: Partial<Paper>) => Promise<void>
  onRefreshed: (p: Paper) => void
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState(() => toForm(paper))
  const toast = useStore((s) => s.toast)

  // A refresh lands new values underneath the open form; take them, since the
  // whole point of pressing it was to replace what is on screen.
  useEffect(() => setForm(toForm(paper)), [paper])

  const field = (k: keyof ReturnType<typeof toForm>) => ({
    value: form[k],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value }),
  })

  const reResolve = async () => {
    const ref = form.arxiv_id.trim() || form.doi.trim() || form.url.trim() || form.pdf_url.trim()
    setBusy(true)
    const r = await withToast(api.refreshPaper(paper.id, ref ? { ref } : {}))
    setBusy(false)
    if (!r) return
    if (r.changed.length === 0) {
      toast(`Nothing new found — resolved from ${r.resolved_from.slice(0, 60)}`, 'info')
      return
    }
    toast(`Updated ${r.changed.join(', ')}${r.via === 'pdf' ? ' — read from the stored PDF' : ''}`, 'ok')
    onRefreshed(r.paper)
  }

  const save = async () => {
    setBusy(true)
    await onPatch({
      title: form.title.trim(),
      authors: form.authors.split('\n').map((a) => a.trim()).filter(Boolean),
      year: form.year.trim() ? Number(form.year) : null,
      venue: form.venue.trim(),
      doi: form.doi.trim(),
      arxiv_id: form.arxiv_id.trim(),
      url: form.url.trim(),
      pdf_url: form.pdf_url.trim(),
      abstract: form.abstract.trim(),
    } as Partial<Paper>)
    setBusy(false)
    onClose()
  }

  const yearBad = form.year.trim() !== '' && !/^\d{3,4}$/.test(form.year.trim())

  return (
    <div className="card editing">
      <div className="card-head">
        <span className="card-title">Edit record</span>
        <div className="card-actions">
          <button className="btn ghost tiny" onClick={reResolve} disabled={busy} title="look it up again, using the identifier above">
            {busy ? <Spinner /> : 're-resolve'}
          </button>
        </div>
      </div>

      <Field label="Title">
        <textarea className="textarea" rows={2} autoFocus {...field('title')} />
      </Field>
      <Field label="Authors" hint="one per line, as you want them cited">
        <textarea className="textarea" rows={4} {...field('authors')} />
      </Field>
      <div className="field-row">
        <Field label="Year" hint={yearBad ? 'four digits' : undefined}>
          <input className="input" inputMode="numeric" {...field('year')} />
        </Field>
        <Field label="Venue">
          <input className="input" {...field('venue')} />
        </Field>
      </div>
      <div className="field-row">
        <Field label="DOI">
          <input className="input mono" placeholder="10.…" {...field('doi')} />
        </Field>
        <Field label="arXiv id">
          <input className="input mono" placeholder="2201.11903" {...field('arxiv_id')} />
        </Field>
      </div>
      <Field label="Page URL">
        <input className="input mono" {...field('url')} />
      </Field>
      <Field label="PDF URL">
        <input className="input mono" {...field('pdf_url')} />
      </Field>
      <Field label="Abstract">
        <textarea className="textarea" rows={5} {...field('abstract')} />
      </Field>

      <div className="hstack" style={{ marginTop: 4 }}>
        <button className="btn primary tiny" onClick={save} disabled={busy || !form.title.trim() || yearBad}>
          {busy ? <Spinner /> : 'Save'}
        </button>
        <button className="btn tiny" onClick={onClose} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  )
}

const toForm = (p: Paper) => ({
  title: p.title,
  authors: (p.authors ?? []).join('\n'),
  year: p.year ? String(p.year) : '',
  venue: p.venue ?? '',
  doi: p.doi ?? '',
  arxiv_id: p.arxiv_id ?? '',
  url: p.url ?? '',
  pdf_url: p.pdf_url ?? '',
  abstract: p.abstract ?? '',
})

/** Leaving a project and leaving the library are different acts, so they are
 *  different buttons — and only one of them is red. */
function ManageCard({
  paper,
  projectId,
  onRemovedFromProject,
  onDelete,
}: {
  paper: Paper
  projectId: string
  onRemovedFromProject: () => void
  onDelete: () => void
}) {
  const [busy, setBusy] = useState(false)
  const filed = paper.projects ?? []
  const inProject = filed.some((f) => f.id === projectId)

  return (
    <div className="card manage">
      <div className="card-head">
        <span className="card-title">Manage</span>
      </div>
      {/* Where this paper is filed, said before the buttons that change it —
          otherwise "Remove from project" is offered against a membership you
          have to remember rather than one you can see, and nothing here would
          admit that the paper also sits on two other desks. */}
      <div className="chip-row" style={{ marginBottom: 8 }}>
        {filed.length === 0 ? (
          <span className="chip unfiled" title="in the library, but in no project">
            unfiled
          </span>
        ) : (
          filed.map((f) => <ProjectChip key={f.id} f={f} />)
        )}
      </div>
      <div className="hstack" style={{ flexWrap: 'wrap' }}>
        {projectId && inProject && (
          <button
            className="btn tiny"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              await withToast(api.removeFromProject(projectId, paper.id), 'Removed from this project')
              setBusy(false)
              onRemovedFromProject()
            }}
          >
            Remove from project
          </button>
        )}
        <button className="btn tiny danger" onClick={onDelete}>
          Delete paper…
        </button>
      </div>
      <p className="tiny faint" style={{ marginTop: 8, lineHeight: 1.5 }}>
        Removing from a project leaves the paper in the library. Deleting takes its highlights, notes and
        parsed record with it.
      </p>
    </div>
  )
}

function TagEditor({ paper, onSave }: { paper: Paper; onSave: (tags: string[]) => void }) {
  const [draft, setDraft] = useState('')
  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">Tags</span>
      </div>
      <div className="chip-row" style={{ marginBottom: 8 }}>
        {paper.tags.map((t) => (
          <span key={t} className="chip">
            {t}
            <button onClick={() => onSave(paper.tags.filter((x) => x !== t))} aria-label={`remove ${t}`}>
              ×
            </button>
          </span>
        ))}
        {paper.tags.length === 0 && <span className="tiny faint">none</span>}
      </div>
      <input
        className="input"
        value={draft}
        placeholder="add a tag, then Enter"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && draft.trim()) {
            onSave([...paper.tags, draft.trim()])
            setDraft('')
          }
        }}
      />
    </div>
  )
}


