import { useState } from 'react'
import { api, stream } from '../api'
import { Field, Modal, Progress, Spinner, StreamLog, Tabs } from './ui'
import { useStore, withToast } from '../store'
import type { Paper } from '../types'

type Mode = 'ref' | 'search' | 'bibtex' | 'pdf' | 'zotero'

export default function AddPapers({ projectId, onClose, onDone }: {
  projectId: string
  onClose: () => void
  onDone: () => void
}) {
  const [mode, setMode] = useState<Mode>('ref')
  return (
    <Modal
      title="Add papers"
      wide
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          Done
        </button>
      }
    >
      <Tabs
        tabs={[
          { key: 'ref' as Mode, label: 'Identifier' },
          { key: 'search' as Mode, label: 'Search' },
          { key: 'bibtex' as Mode, label: 'BibTeX' },
          { key: 'pdf' as Mode, label: 'Local PDF' },
          { key: 'zotero' as Mode, label: 'Zotero' },
        ]}
        active={mode}
        onChange={setMode}
      />
      <div style={{ paddingTop: 16 }}>
        {mode === 'ref' && <ByReference projectId={projectId} onDone={onDone} />}
        {mode === 'search' && <BySearch projectId={projectId} onDone={onDone} />}
        {mode === 'bibtex' && <ByBibtex projectId={projectId} onDone={onDone} />}
        {mode === 'pdf' && <ByUpload projectId={projectId} onDone={onDone} />}
        {mode === 'zotero' && <ByZotero projectId={projectId} onDone={onDone} />}
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------------------

function ByReference({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [text, setText] = useState('')
  const [withPdf, setWithPdf] = useState(true)
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<{ text: string; tone?: 'ok' | 'err' }[]>([])
  const [done, setDone] = useState(0)
  const [total, setTotal] = useState(0)

  const refs = text.split('\n').map((s) => s.trim()).filter(Boolean)

  const run = async () => {
    if (refs.length === 0) return
    setBusy(true)
    setLog([])
    setDone(0)
    setTotal(refs.length)
    try {
      await stream('/papers/add-batch', { refs, project_id: projectId, with_pdf: withPdf }, (e) => {
        if (e.type === 'start') {
          // Said at once, so a slow lookup reads as work under way rather than
          // a button that stopped responding.
          setLog([{ text: `looking up ${e.total} — the record first${withPdf ? ', then the PDF' : ''}…` }])
        } else if (e.type === 'item') {
          setDone(e.i)
          setLog((l) => [
            ...l,
            e.ok
              ? { text: `${String(e.i).padStart(2)} ✓ ${e.paper.title.slice(0, 70)}${e.pdf ? '  [pdf]' : ''}`, tone: 'ok' as const }
              : { text: `${String(e.i).padStart(2)} ✕ ${e.ref} — ${e.error}`, tone: 'err' as const },
          ])
        } else if (e.type === 'done') {
          setLog((l) => [...l, { text: `finished · ${e.relinked} reference(s) newly resolved` }])
        }
      })
      onDone()
    } catch (err) {
      useStore.getState().toast((err as Error).message, 'err')
    }
    setBusy(false)
  }

  return (
    <>
      <Field
        label="arXiv id, DOI, OpenReview link, PDF link, or plain URL"
        hint="One per line. Titles work too — they go through OpenAlex. A link straight to a PDF is read from the file itself, including GitHub, GitLab, Hugging Face, Drive and Dropbox links, which are rewritten to the file behind the viewer."
      >
        <textarea data-no-rewrite
          data-no-mention
          className="textarea mono"
          rows={5}
          autoFocus
          value={text}
          placeholder={
            '2201.11903\n10.1038/nature16961\nhttps://arxiv.org/abs/1712.01815\nhttps://github.com/owner/repo/blob/main/paper.pdf'
          }
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <div className="hstack" style={{ marginBottom: 12 }}>
        <label className="check">
          <input type="checkbox" checked={withPdf} onChange={(e) => setWithPdf(e.target.checked)} />
          Fetch the PDF and extract its text
        </label>
        <div className="topbar-spacer" />
        <button className="btn primary" onClick={run} disabled={busy || refs.length === 0}>
          {busy ? <Spinner /> : `Add ${refs.length || ''}`}
        </button>
      </div>
      {total > 0 && <Progress value={done} total={total} />}
      {log.length > 0 && <div style={{ marginTop: 10 }}><StreamLog lines={log} /></div>}
    </>
  )
}

// ---------------------------------------------------------------------------

function BySearch({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [q, setQ] = useState('')
  const [source, setSource] = useState('arxiv')
  const [hits, setHits] = useState<Partial<Paper>[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState<Set<string>>(new Set())

  const go = async () => {
    if (!q.trim()) return
    setBusy(true)
    const r = await withToast(api.searchExternal(q, source, 15))
    setBusy(false)
    setHits(r?.results ?? [])
  }

  const add = async (h: Partial<Paper>) => {
    const ref = h.arxiv_id || h.doi || h.url || h.title || ''
    const r = await withToast(api.addPaper({ ref, project_id: projectId, with_pdf: true }))
    if (r) {
      setAdded((s) => new Set(s).add(ref))
      onDone()
    }
  }

  return (
    <>
      <div className="hstack" style={{ marginBottom: 12 }}>
        <input
          className="input grow"
          autoFocus
          value={q}
          aria-label="Search for papers"
          placeholder="monte carlo tree search for language model reasoning"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && go()}
        />
        {/* Sized to its words: a .select fills its container by default, and
            in a row that squeezed the query box down to nothing. */}
        <select className="select" style={{ width: 'auto', flex: 'none' }} value={source}
          onChange={(e) => setSource(e.target.value)} aria-label="Where to search">
          <option value="arxiv">arXiv</option>
          <option value="openalex">OpenAlex</option>
        </select>
        <button className="btn primary" onClick={go} disabled={busy}>
          {busy ? <Spinner /> : 'Search'}
        </button>
      </div>

      {hits && hits.length === 0 && <p className="tiny dim">Nothing came back for that.</p>}
      {hits && hits.length > 0 && (
        <div style={{ maxHeight: 400, overflowY: 'auto' }}>
          {hits.map((h, i) => {
            const ref = h.arxiv_id || h.doi || h.url || h.title || ''
            return (
              <div key={i} className="card">
                <div style={{ fontFamily: 'var(--font-text)', marginBottom: 3 }}>{h.title}</div>
                <div className="tiny faint" style={{ marginBottom: 7 }}>
                  {(h.authors ?? []).slice(0, 4).join('; ')}
                  {(h.authors?.length ?? 0) > 4 ? ' et al.' : ''} · {h.year ?? 'n.d.'}
                  {h.venue ? ` · ${h.venue}` : ''}
                </div>
                {h.abstract && (
                  <div className="tiny dim" style={{ marginBottom: 8, lineHeight: 1.5 }}>
                    {h.abstract.slice(0, 260)}…
                  </div>
                )}
                <button className="btn tiny" onClick={() => add(h)} disabled={added.has(ref)}>
                  {added.has(ref) ? 'added' : 'Add to library'}
                </button>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------

function ByBibtex({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)

  const run = async () => {
    setBusy(true)
    const r = await withToast(api.addBibtex({ text, project_id: projectId }))
    setBusy(false)
    if (r) {
      useStore.getState().toast(`${r.created} added, ${r.updated} already in the library`, 'ok')
      setText('')
      onDone()
    }
  }

  return (
    <>
      <Field label="Paste BibTeX" hint="Straight from Google Scholar, ACL Anthology or a .bib file.">
        <textarea data-no-rewrite
          data-no-mention
          className="textarea mono"
          rows={10}
          autoFocus
          value={text}
          placeholder="@article{vaswani2017attention, title={Attention is all you need}, ...}"
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <button className="btn primary" onClick={run} disabled={busy || !text.trim()}>
        {busy ? <Spinner /> : 'Import entries'}
      </button>
    </>
  )
}

// ---------------------------------------------------------------------------

function ByUpload({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [log, setLog] = useState<{ text: string; tone?: 'ok' | 'err' }[]>([])

  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    setBusy(true)
    for (const file of Array.from(files)) {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('project_id', projectId)
      try {
        const res = await fetch('/api/papers/upload', { method: 'POST', body: fd })
        const body = await res.json()
        if (!res.ok) throw new Error(body?.detail ?? res.statusText)
        setLog((l) => [...l, { text: `✓ ${body.paper.title.slice(0, 66)} · ${body.paper.page_count}pp`, tone: 'ok' }])
      } catch (e) {
        setLog((l) => [...l, { text: `✕ ${file.name} — ${(e as Error).message}`, tone: 'err' }])
      }
    }
    setBusy(false)
    onDone()
  }

  return (
    <>
      <Field
        label="PDF files"
        hint="Read the way a pasted PDF link is: the title, authors and abstract come out of the paper's own front matter and are confirmed against the catalogues, not taken from the filename. Text is extracted on the way in, so an uploaded paper can be analysed and clustered like any other."
      >
        <label
          className={`dropzone${over ? ' over' : ''}${busy ? ' busy' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            if (!busy) setOver(true)
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setOver(false)
            if (!busy) void upload(e.dataTransfer.files)
          }}
        >
          <input
            type="file"
            accept="application/pdf"
            multiple
            onChange={(e) => upload(e.target.files)}
            disabled={busy}
          />
          <span className="dropzone-line">
            {busy ? 'reading…' : over ? 'let go' : 'Drop PDFs here, or click to choose'}
          </span>
          <span className="tiny faint">several at once is fine</span>
        </label>
      </Field>
      {busy && <Spinner label="reading" />}
      {log.length > 0 && <StreamLog lines={log} />}
    </>
  )
}

// ---------------------------------------------------------------------------

function ByZotero({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const cfg = useStore((s) => s.config)
  const [tag, setTag] = useState('')
  const [limit, setLimit] = useState(100)
  const [withPdf, setWithPdf] = useState(true)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<{ seen: number; created: number; updated: number; pdfs: number; notes: number; errors: string[] } | null>(null)

  const configured = cfg?.zotero.has_key && cfg?.zotero.library_id

  const run = async () => {
    setBusy(true)
    const r = await withToast(api.zoteroImport({ project_id: projectId, limit, tag, with_pdf: withPdf }))
    setBusy(false)
    if (r) {
      setReport(r)
      onDone()
    }
  }

  if (!configured) {
    return (
      <p className="tiny dim">
        Zotero is not connected. Add the library id and API key in Settings.
      </p>
    )
  }

  return (
    <>
      <p className="tiny dim" style={{ marginBottom: 12 }}>
        Library <span className="mono">{cfg?.zotero.library_id}</span> ({cfg?.zotero.library_type}). Attached
        PDFs and existing Zotero notes come across too.
      </p>
      <div className="row-fields">
        <Field label="Only this tag" hint="Blank imports everything.">
          <input className="input" value={tag} placeholder="AI_SUMMARY" onChange={(e) => setTag(e.target.value)} />
        </Field>
        <Field label="Max items">
          <input className="input mono" type="number" value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
        </Field>
      </div>
      <label className="check" style={{ marginBottom: 12 }}>
        <input type="checkbox" checked={withPdf} onChange={(e) => setWithPdf(e.target.checked)} />
        Pull attached PDFs
      </label>
      <div>
        <button className="btn primary" onClick={run} disabled={busy}>
          {busy ? <Spinner label="importing" /> : 'Import from Zotero'}
        </button>
      </div>
      {report && (
        <div className="card" style={{ marginTop: 14 }}>
          <dl className="kv">
            <dt>Seen</dt>
            <dd>{report.seen}</dd>
            <dt>Added</dt>
            <dd>{report.created}</dd>
            <dt>Merged</dt>
            <dd>{report.updated}</dd>
            <dt>PDFs</dt>
            <dd>{report.pdfs}</dd>
            <dt>Notes</dt>
            <dd>{report.notes}</dd>
          </dl>
          {report.errors.length > 0 && (
            <StreamLog lines={report.errors.map((t) => ({ text: t, tone: 'err' as const }))} />
          )}
        </div>
      )}
    </>
  )
}
