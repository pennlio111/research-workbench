import { TASKS } from '../components/modelTasks'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import Spend from '../components/Spend'
import { Field, Spinner, Tabs } from '../components/ui'
import { projectPath, useUrlState } from '../nav'
import { Link } from 'react-router-dom'
import { useStore, withToast } from '../store'
import type { AuthState, Automation, Config, SweepCfg, SweepEvery, TraceFolder } from '../types'
import { PageHead } from '../components/controls'

type Tab = 'automation' | 'models' | 'routing' | 'spend' | 'trace' | 'access' | 'data' | 'zotero' | 'prompts'
const TABS: Tab[] = ['automation', 'models', 'routing', 'spend', 'trace', 'access', 'data', 'zotero', 'prompts']

const AUTOMATION: { key: keyof Automation; label: string; hint: string }[] = [
  {
    key: 'auto_parse',
    label: 'Read new papers automatically',
    hint: 'A paper that arrives is fetched and parsed into an advance record without being asked. One model call per paper — this is what the papers map draws who-grew-from-whom from.',
  },
  {
    key: 'auto_fetch_pdf',
    label: 'Retrieve missing PDFs',
    hint: 'Before parsing, try to fetch the PDF so the model reads the paper rather than the abstract.',
  },
  {
    key: 'offpeak_only',
    label: 'Hold automatic reads for off-peak hours',
    hint: 'DeepSeek charges double 01–04 and 06–10 UTC on weekdays. Reads an import sets off wait until those hours end; a read you ask for runs at once, and asking for a held one lets it go.',
  },
  {
    key: 'auto_cluster',
    label: 'Regroup clusters after new parses',
    hint: 'Coalesced — importing thirty papers regroups once, not thirty times.',
  },
  {
    key: 'auto_maps',
    label: 'Keep the papers map and concept map up to date',
    hint: 'When new papers have been read, the model adds them to the maps of their project — and names their core concepts in the shared vocabulary — at off-peak hours. Only maps you have read once, and only when their papers have changed. With the off-peak sweep on, this happens on its schedule (weekly by default) rather than after every import.',
  },
]

export default function Settings() {
  const { config, reloadHealth, toast } = useStore()
  // The tab is the URL, not a first-render reading of it: the rail's spend
  // shortcut lands on the right one, and back leaves the tab you opened.
  const [wanted, setTab] = useUrlState<Tab>('tab', 'automation')
  const tab: Tab = TABS.includes(wanted) ? wanted : 'automation'
  const [draft, setDraft] = useState<Config | null>(null)
  const [keys, setKeys] = useState<Record<string, string>>({})
  const [zoteroKey, setZoteroKey] = useState('')
  const [s2Key, setS2Key] = useState('')
  const [probe, setProbe] = useState<Record<string, { ok: boolean; model?: string; error?: string; models: string[] }>>({})
  const [busy, setBusy] = useState('')

  useEffect(() => {
    if (config) setDraft(structuredClone(config))
  }, [config])

  if (!draft) {
    return (
      <div className="view">
        <div className="pad">
          <Spinner />
        </div>
      </div>
    )
  }

  const save = async (patchBody: Partial<Config>) => {
    const next = await withToast(api.saveConfig(patchBody), 'Saved')
    if (next) {
      setDraft(structuredClone(next))
      setKeys({})
      setZoteroKey('')
      await reloadHealth()
    }
  }

  const test = async (name: string) => {
    setBusy(name)
    const r = await withToast(api.testProvider(name))
    setBusy('')
    if (r) {
      setProbe((p) => ({ ...p, [name]: r }))
      toast(r.ok ? `${name} answered as ${r.model}` : `${name}: ${r.error}`, r.ok ? 'ok' : 'err')
    }
  }

  return (
    <div className="view">
      <PageHead title="Settings">Where the thinking gets done, and where the library comes from.</PageHead>

      <Tabs
        tabs={[
          { key: 'automation' as Tab, label: 'Automation' },
          { key: 'models' as Tab, label: 'Models' },
          { key: 'routing' as Tab, label: 'Job routing' },
          { key: 'spend' as Tab, label: 'Spend' },
          { key: 'trace' as Tab, label: 'Trace', title: 'What the app records of how you read and work — the usage behind Reading time and Home' },
          { key: 'access' as Tab, label: 'Access', title: 'A passcode, for opening the workbench from another device' },
          { key: 'data' as Tab, label: 'Data', title: 'Backups, export and import of your library' },
          { key: 'zotero' as Tab, label: 'Sources', title: 'Where papers come from: Zotero, Semantic Scholar' },
          { key: 'prompts' as Tab, label: 'Prompts' },
        ]}
        active={tab}
        onChange={setTab}
      />

      <div className="view-body pad">
        <div className={`settings ${tab}`}>
        {tab === 'automation' && (
          <>
            <p className="tiny dim" style={{ lineHeight: 1.6 }}>
              What the workbench does on its own. All of it is opt-out: an import that quietly spends
              API budget without being asked is not a good assistant. Whatever runs shows up in the
              jobs panel on the top bar, so the work always leaves a trace.
            </p>
            {AUTOMATION.map((a) => (
              <div className="card" key={a.key}>
                <label className="check" style={{ alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(draft.automation?.[a.key])}
                    onChange={(e) =>
                      save({ automation: { ...draft.automation, [a.key]: e.target.checked } })
                    }
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    <span style={{ color: 'var(--paper)' }}>{a.label}</span>
                    <span className="hint" style={{ display: 'block', marginTop: 3 }}>{a.hint}</span>
                  </span>
                </label>
              </div>
            ))}
            <SweepCard draft={draft} save={save} />
            <div className="card">
              <Field label="Parallel workers" hint="How many background jobs run at once. These are network-bound, so more is usually fine; lower it if your local model dislikes concurrency.">
                <input
                  className="input mono"
                  type="number"
                  min={1}
                  max={8}
                  style={{ maxWidth: 90 }}
                  value={draft.automation?.workers ?? 3}
                  onChange={(e) =>
                    setDraft({ ...draft, automation: { ...draft.automation, workers: Number(e.target.value) } })
                  }
                  onBlur={() => save({ automation: { workers: draft.automation?.workers } as never })}
                />
              </Field>
              <div className="hint">A change takes effect on the next restart of the API.</div>
            </div>
          </>
        )}

        {tab === 'spend' && <Spend />}

        {tab === 'trace' && <TraceTab draft={draft} save={save} />}

        {tab === 'access' && <AccessTab />}

        {tab === 'data' && <DataTab />}

        {tab === 'models' && (
          <>
            <div className="card">
              <div className="card-head">
                <span className="card-title">Default model</span>
              </div>
              <select
                className="select"
                value={draft.chat_provider}
                onChange={(e) => save({ chat_provider: e.target.value })}
                style={{ maxWidth: 260 }}
              >
                {Object.keys(draft.providers).map((k) => (
                  <option key={k} value={k}>
                    {draft.providers[k].label ?? k}
                  </option>
                ))}
              </select>
              <div className="hint" style={{ marginTop: 6 }}>
                Used for any job that has no specific route set.
              </div>
            </div>

            {Object.entries(draft.providers).map(([name, p]) => (
              <div className="card" key={name}>
                <div className="card-head">
                  <span className={`status-dot ${p.configured ? 'on' : 'off'}`} />
                  <span className="card-title">{p.label ?? name}</span>
                  {p.local && <span className="chip dim">self-hosted</span>}
                  <div className="card-actions">
                    <button className="btn tiny" onClick={() => test(name)} disabled={busy === name}>
                      {busy === name ? <Spinner /> : 'Test'}
                    </button>
                  </div>
                </div>

                {p.local && (
                  <Field
                    label="Server URL"
                    hint="Any OpenAI-compatible endpoint: vLLM :8000/v1 · Ollama :11434/v1 · LM Studio :1234/v1 · llama.cpp :8080/v1. Use the machine's LAN address if the model runs on another box."
                  >
                    <input
                      className="input mono"
                      value={p.base_url}
                      placeholder="http://localhost:11434/v1"
                      onChange={(e) =>
                        setDraft({ ...draft, providers: { ...draft.providers, [name]: { ...p, base_url: e.target.value } } })
                      }
                      onBlur={() => save({ providers: { [name]: { base_url: p.base_url } } as never })}
                    />
                  </Field>
                )}

                <div className="row-fields">
                  <Field label="Model" hint={p.local ? 'Leave blank to use whatever the server has loaded.' : ''}>
                    <input
                      className="input mono"
                      value={p.model}
                      placeholder={p.local ? 'auto-detect' : 'model id'}
                      onChange={(e) =>
                        setDraft({ ...draft, providers: { ...draft.providers, [name]: { ...p, model: e.target.value } } })
                      }
                      onBlur={() => save({ providers: { [name]: { model: p.model } } as never })}
                    />
                  </Field>
                  {!p.local && (
                    <Field label="API key" hint={p.has_key ? 'A key is stored. Type to replace it.' : 'Not set.'}>
                      <input
                        className="input mono"
                        type="password"
                        value={keys[name] ?? ''}
                        placeholder={p.has_key ? '••••••••••••' : 'paste key'}
                        onChange={(e) => setKeys({ ...keys, [name]: e.target.value })}
                        onBlur={() => keys[name] && save({ providers: { [name]: { api_key: keys[name] } } as never })}
                      />
                    </Field>
                  )}
                </div>

                {probe[name]?.models?.length > 0 && (
                  <div className="chip-row" style={{ marginTop: 4 }}>
                    <span className="micro">served</span>
                    {probe[name].models.slice(0, 8).map((m) => (
                      <button
                        key={m}
                        className="chip"
                        style={{ cursor: 'pointer' }}
                        onClick={() => save({ providers: { [name]: { model: m } } as never })}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
                {probe[name] && !probe[name].ok && (
                  <div className="hint" style={{ color: 'var(--bad)' }}>{probe[name].error}</div>
                )}
              </div>
            ))}
          </>
        )}

        {tab === 'routing' && (
          <>
            <p className="tiny dim" style={{ lineHeight: 1.6 }}>
              Send each kind of job to whichever model suits it. Bulk work on the local box costs nothing
              per call; keep a hosted model for the jobs where quality shows.
            </p>
            {TASKS.map((t) => (
              <div className="card" key={t.key}>
                <div className="card-head">
                  <span className="card-title">{t.label}</span>
                  <div className="card-actions">
                    <select
                      className="select"
                      value={draft.task_providers[t.key] ?? ''}
                      onChange={(e) =>
                        save({ task_providers: { ...draft.task_providers, [t.key]: e.target.value } })
                      }
                    >
                      <option value="">default ({draft.chat_provider})</option>
                      {Object.keys(draft.providers).map((k) => (
                        <option key={k} value={k}>
                          {draft.providers[k].label ?? k}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="hint">{t.hint}</div>
              </div>
            ))}
          </>
        )}

        {tab === 'zotero' && (
          <div className="card">
            <div className="card-head">
              <span className={`status-dot ${draft.semantic_scholar?.has_key ? 'on' : 'off'}`} />
              <span className="card-title">Semantic Scholar</span>
            </div>
            <p className="tiny dim" style={{ lineHeight: 1.6, marginTop: 0 }}>
              A paper’s standing — citations, venue, notable authors — comes from OpenAlex. When its free daily
              quota runs out, Semantic Scholar stands in. It works without a key, but then every caller shares one
              busy pool; a free key gives you your own.
            </p>
            <Field label="API key" hint={draft.semantic_scholar?.has_key ? 'A key is stored. Type to replace it.' : 'Free, from semanticscholar.org/product/api'}>
              <input
                className="input mono"
                type="password"
                value={s2Key}
                placeholder={draft.semantic_scholar?.has_key ? '••••••••••••' : 'paste key (optional)'}
                onChange={(e) => setS2Key(e.target.value)}
                onBlur={() => s2Key && save({ semantic_scholar: { api_key: s2Key } as never })}
              />
            </Field>
          </div>
        )}
        {tab === 'zotero' && (
          <div className="card">
            <div className="card-head">
              <span className={`status-dot ${draft.zotero.has_key ? 'on' : 'off'}`} />
              <span className="card-title">Zotero library</span>
            </div>
            <div className="row-fields">
              <Field label="Library id">
                <input
                  className="input mono"
                  value={draft.zotero.library_id}
                  placeholder="5501793"
                  onChange={(e) => setDraft({ ...draft, zotero: { ...draft.zotero, library_id: e.target.value } })}
                  onBlur={() => save({ zotero: { library_id: draft.zotero.library_id } as never })}
                />
              </Field>
              <Field label="Type">
                <select
                  className="select"
                  value={draft.zotero.library_type}
                  onChange={(e) => save({ zotero: { library_type: e.target.value } as never })}
                >
                  <option value="group">group</option>
                  <option value="user">user</option>
                </select>
              </Field>
            </div>
            <Field label="API key" hint={draft.zotero.has_key ? 'A key is stored. Type to replace it.' : 'From zotero.org/settings/keys'}>
              <input
                className="input mono"
                type="password"
                value={zoteroKey}
                placeholder={draft.zotero.has_key ? '••••••••••••' : 'paste key'}
                onChange={(e) => setZoteroKey(e.target.value)}
                onBlur={() => zoteroKey && save({ zotero: { api_key: zoteroKey } as never })}
              />
            </Field>
            <button
              className="btn"
              onClick={async () => {
                const r = await withToast(api.zoteroPreview(5))
                if (r) toast(`Reached the library — ${r.count} items on the first page`, 'ok')
              }}
            >
              Test connection
            </button>
          </div>
        )}

        {tab === 'prompts' && <PromptList />}
        </div>
      </div>
    </div>
  )
}

/**
 * Getting out. A tool you cannot leave is a tool you should not adopt, so the
 * exits are a first-class screen rather than a hidden menu item.
 */
/**
 * What the trace keeps, and who could read it.
 *
 * The database always holds the un-redacted record — it is your machine and
 * the app needs the real ids to draw the page. This tab is only about the
 * mirror on disk, which is the copy that could leave: pasted into a model,
 * checked into a notebook, attached to a message. The default assumes it will.
 */
function TraceTab({ draft, save }: { draft: Config; save: (patch: Partial<Config>) => Promise<void> }) {
  const [folder, setFolder] = useState<TraceFolder | null>(null)
  const [busy, setBusy] = useState('')
  const activity = draft.activity ?? { log_to_disk: true, anonymise: 'hashed' as const, keep_days: 0 }

  const refresh = () => void api.traceFolder().then(setFolder).catch(() => setFolder(null))
  useEffect(refresh, [])

  const LEVELS = [
    {
      key: 'hashed' as const,
      label: 'Hashed',
      hint:
        'Identifiers become salted digests and free text is dropped. Durations, page numbers, ' +
        'counts and verbs survive — enough to reason about how you read, not enough to say what ' +
        'you read. The salt is per-install and never leaves this machine.',
    },
    {
      key: 'strict' as const,
      label: 'Strict',
      hint:
        'The same, minus anything that could narrow a paper down by its shape: page counts, ' +
        'section names, venues, years, tags. Choose this if the folder is going somewhere you ' +
        'do not control.',
    },
    {
      key: 'off' as const,
      label: 'Verbatim',
      hint:
        'Real identifiers, nothing dropped. Only sensible while you are the only reader — but it ' +
        'is the level at which the brief can name papers, which makes its findings actionable ' +
        'rather than abstract.',
    },
  ]

  return (
    <>
      <p className="tiny dim" style={{ lineHeight: 1.6, maxWidth: '76ch' }}>
        Every event the workbench records is also appended to a folder of dated JSONL, one line per
        event. That folder is the point of the whole exercise: it is what you hand to a model when
        you want to ask why reading is slow and what to change about this app. Because it is meant
        to be handed over, it is redacted before it is written.
      </p>

      <div className="card">
        <label className="check" style={{ alignItems: 'flex-start' }}>
          <input
            type="checkbox"
            checked={activity.log_to_disk}
            onChange={(e) => void save({ activity: { ...activity, log_to_disk: e.target.checked } })}
            style={{ marginTop: 2 }}
          />
          <span>
            <span style={{ color: 'var(--paper)' }}>Write the trace to disk</span>
            <span className="hint" style={{ display: 'block', marginTop: 3 }}>
              Off, Reading time still works — the database keeps everything. What stops is the
              copy you could send somewhere.
            </span>
          </span>
        </label>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Anonymisation</span>
        </div>
        {LEVELS.map((l) => (
          <label className="check" key={l.key} style={{ alignItems: 'flex-start', marginBottom: 9 }}>
            <input
              type="radio"
              name="anonymise"
              checked={activity.anonymise === l.key}
              onChange={() => void save({ activity: { ...activity, anonymise: l.key } })}
              style={{ marginTop: 2 }}
            />
            <span>
              <span style={{ color: 'var(--paper)' }}>{l.label}</span>
              <span className="hint" style={{ display: 'block', marginTop: 3 }}>{l.hint}</span>
            </span>
          </label>
        ))}
        <div className="hint">
          A change applies to what is written from now on. Files already on disk are not rewritten —
          delete them below if the old level was looser than you want.
        </div>
      </div>

      <div className="card">
        <Field
          label="Keep for"
          hint="Days of trace files to keep on disk, swept at startup. 0 keeps everything. The database is never touched by this."
        >
          <input
            className="input mono"
            type="number"
            min={0}
            max={3650}
            style={{ maxWidth: 90 }}
            value={activity.keep_days}
            onChange={(e) => void save({ activity: { ...activity, keep_days: Number(e.target.value) } })}
          />
        </Field>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">On disk</span>
          <div className="topbar-spacer" />
          <button className="btn ghost tiny" onClick={refresh}>refresh</button>
        </div>
        {folder ? (
          <>
            <div className="tiny mono dim" style={{ marginBottom: 8 }}>{folder.path}</div>
            <div className="tiny dim">
              {folder.files} {folder.files === 1 ? 'file' : 'files'} ·{' '}
              {(folder.bytes / 1024).toFixed(0)} KB
              {folder.first_day ? ` · ${folder.first_day} to ${folder.last_day}` : ' · nothing yet'}
            </div>
            <div className="hstack" style={{ marginTop: 10, gap: 6 }}>
              <button
                className="btn tiny"
                disabled={busy === 'seed'}
                onClick={async () => {
                  setBusy('seed')
                  const r = await withToast(api.backfillTrace())
                  setBusy('')
                  if (r) {
                    useStore.getState().toast(
                      r.stored ? `Reconstructed ${r.stored} events` : 'Nothing left to reconstruct',
                      'ok',
                    )
                    refresh()
                  }
                }}
              >
                {busy === 'seed' ? 'reconstructing…' : 'Reconstruct from history'}
              </button>
              <button
                className="btn ghost tiny"
                disabled={busy === 'sweep' || !folder.keep_days}
                title={folder.keep_days ? 'Delete files older than the window above' : 'Set a retention window first'}
                onClick={async () => {
                  setBusy('sweep')
                  const r = await withToast(api.sweepTrace())
                  setBusy('')
                  if (r) {
                    useStore.getState().toast(`${r.removed} files removed`, 'ok')
                    setFolder(r)
                  }
                }}
              >
                Sweep old files
              </button>
              <a className="btn ghost tiny" href={api.traceBriefUrl('', 14)} target="_blank" rel="noreferrer">
                brief for a model ↗
              </a>
            </div>
          </>
        ) : (
          <Spinner />
        )}
      </div>
    </>
  )
}

function DataTab() {
  const { projects, health, reloadProjects, reloadHealth, toast } = useStore()
  const [busy, setBusy] = useState('')
  const file = useRef<HTMLInputElement>(null)

  const downloadBundle = async () => {
    setBusy('bundle')
    const b = await withToast(api.exportBundle(''))
    setBusy('')
    if (!b) return
    const blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'workbench-bundle.json'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const importBundle = async (f: File | undefined) => {
    if (!f) return
    setBusy('import')
    try {
      const bundle = JSON.parse(await f.text())
      const r = await withToast(api.importBundle(bundle))
      if (r) {
        toast(
          `Imported ${r.papers_new} new papers, ${r.notes} notes, ${r.annotations} highlights, ` +
            `${r.projects} projects`,
          'ok',
        )
        await reloadProjects()
        await reloadHealth()
      }
    } catch (e) {
      toast(`That file did not parse: ${(e as Error).message}`, 'err')
    }
    setBusy('')
  }

  return (
    <>
      <div className="card">
        <div className="card-head">
          <span className="card-title">Take it with you</span>
        </div>
        <p className="tiny dim" style={{ marginTop: 0, lineHeight: 1.6 }}>
          The research log is the one that matters: a single Markdown document with what you tried in
          order, what came of it, what the papers said, your highlights, and what is still open. It
          reads fine without this app.
        </p>
        {/* A project's exports live on its own Settings page now. */}
        <p className="tiny dim" style={{ margin: '0 0 6px' }}>Each project exports from its own settings:</p>
        <div className="chip-row">
          {projects.filter((p) => p.key !== 'tutorial').map((p) => (
            <Link key={p.id} className="btn tiny" to={projectPath(p, 'settings')}>{p.name}</Link>
          ))}
        </div>
        <div className="chip-row" style={{ marginTop: 8 }}>
          <button className="btn" onClick={downloadBundle} disabled={busy === 'bundle'}
            title="Everything — every project, the library, your notes">
            {busy === 'bundle' ? <Spinner /> : 'Whole workbench bundle (.json)'}
          </button>
        </div>
        <div className="hint" style={{ marginTop: 8 }}>
          Mermaid diagrams render as-is in GitHub, Notion and Obsidian.
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Load a bundle</span>
        </div>
        <p className="tiny dim" style={{ marginTop: 0, lineHeight: 1.6 }}>
          Papers already here are matched and enriched rather than duplicated, so re-importing is
          safe. PDFs are re-linked when the file store still has them.
        </p>
        <input
          ref={file}
          type="file"
          accept="application/json"
          onChange={(e) => importBundle(e.target.files?.[0])}
          disabled={busy === 'import'}
        />
        {busy === 'import' && <Spinner label="importing" />}
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Where it lives</span>
        </div>
        <dl className="kv">
          <dt>Home</dt>
          <dd className="mono tiny">{health?.home}</dd>
          <dt>Database</dt>
          <dd className="mono tiny">{health?.db}</dd>
        </dl>
        <div className="hint">
          One folder holds the database, every PDF and your keys. Back it up and the portfolio is
          backed up.
        </div>
      </div>
    </>
  )
}

function PromptList() {
  const [items, setItems] = useState<{ key: string; label: string; description: string; kind: string; task: string }[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [body, setBody] = useState<{ system: string; template: string } | null>(null)

  useEffect(() => {
    void api.prompts().then((r) => setItems(r.prompts)).catch(() => setItems([]))
  }, [])

  const show = async (key: string) => {
    if (open === key) {
      setOpen(null)
      return
    }
    setOpen(key)
    setBody(null)
    const r = await fetch(`/api/prompts/${key}`).then((x) => x.json())
    setBody({ system: r.system, template: r.template })
  }

  return (
    <>
      <p className="tiny dim" style={{ lineHeight: 1.6 }}>
        Every instruction the app gives a model, in one place. Editing them lives in the source for now —{' '}
        <span className="mono">backend/services/prompts.py</span>.
      </p>
      {items.map((p) => (
        <div className="card" key={p.key}>
          <div className="card-head">
            <span className="card-title">{p.label}</span>
            <span className="chip dim">{p.kind}</span>
            <span className="chip dim">{p.task}</span>
            <div className="card-actions">
              <button className="btn tiny" onClick={() => show(p.key)}>
                {open === p.key ? 'hide' : 'show'}
              </button>
            </div>
          </div>
          <div className="hint">{p.description}</div>
          {open === p.key && (
            <pre
              style={{
                marginTop: 10,
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--fs-micro)',
                whiteSpace: 'pre-wrap',
                color: 'var(--paper-dim)',
                maxHeight: 380,
                overflow: 'auto',
                background: 'var(--ink-950)',
                border: 'var(--line)',
                borderRadius: 'var(--r-md)',
                padding: 10,
              }}
            >
              {body ? `${body.system}\n\n---\n\n${body.template}` : 'loading…'}
            </pre>
          )}
        </div>
      ))}
    </>
  )
}

/* ---------------------------------------------------------------------------
   Access
   ------------------------------------------------------------------------- */

/**
 * The passcode, and an honest account of what it is for.
 *
 * This tab exists because the workbench can be reached from another device
 * now, and the moment it can, the question "who else can" stops being
 * rhetorical. It is deliberately blunt about the unlocked case: an unlocked
 * workbench on loopback is fine and always was, and an unlocked workbench on
 * an address is a library anyone on the network can read.
 */
function AccessTab() {
  const [state, setState] = useState<AuthState | null>(null)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = () => void api.authStatus().then(setState).catch(() => setState(null))
  useEffect(load, [])

  const apply = async (passcode: string) => {
    setBusy(true)
    setError('')
    try {
      setState(await api.setPasscode(passcode, current))
      setCurrent('')
      setNext('')
      setAgain('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not save that')
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    if (next !== again) {
      setError('those two do not match')
      return
    }
    void apply(next)
  }

  if (!state) return <Spinner />

  return (
    <>
      <p className="tiny dim" style={{ lineHeight: 1.6 }}>
        Everything here is about devices that are not this one. Requests the workbench can see
        coming from the machine it runs on are always let through — the <code className="mono">wb</code>{' '}
        command and a browser at <code className="mono">localhost</code> never see a passcode.
      </p>

      <div className="card">
        <div className="card-head">
          <span className="card-title">State</span>
        </div>
        <div className="kv">
          <span>Lock</span>
          <span>
            <span className={`status-dot ${state.locked ? 'on' : 'off'}`} />
            {state.locked ? 'a passcode is set' : 'no passcode — anything that can reach the port is inside'}
          </span>
          <span>This device</span>
          <span>{state.local ? 'the workbench itself' : state.authed ? 'signed in' : 'not signed in'}</span>
          <span>Connection</span>
          <span>
            {state.secure
              ? 'https'
              : 'plain http — fine on a tailnet, and the reason some browser features stay switched off'}
          </span>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">{state.locked ? 'Change the passcode' : 'Set a passcode'}</span>
        </div>

        {state.locked && !state.local && (
          <Field label="Current" hint="Asked for because this is not the machine the workbench runs on.">
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
        )}

        <Field
          label="New"
          hint="At least four characters. Setting one signs every device out, this one included — which is also how you evict a tablet you no longer have."
        >
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </Field>

        <Field label="Again" hint="">
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </Field>

        {error && <div className="tiny" style={{ color: 'var(--bad)', marginBottom: 8 }}>{error}</div>}

        <div className="hstack">
          <button className="btn primary" onClick={save} disabled={busy || next.length < 4}>
            {busy ? <span className="spin" /> : state.locked ? 'Change it' : 'Set it'}
          </button>
          {state.locked && (
            <button
              className="btn danger"
              disabled={busy}
              onClick={() => void apply('')}
              title="Leaves the workbench open to anything that can reach the port"
            >
              Remove the lock
            </button>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="card-title">Reaching it from the iPad</span>
        </div>
        <p className="tiny dim" style={{ lineHeight: 1.7, margin: 0 }}>
          At the workbench, run <code className="mono">make passcode</code> once and then{' '}
          <code className="mono">make remote</code>. It builds the bundle, puts the app on your
          tailnet if Tailscale is running, and prints the address to open. In Safari, Share → Add to
          Home Screen gives it its own icon and drops the browser chrome.
        </p>
        <p className="tiny dim" style={{ lineHeight: 1.7, marginBottom: 0 }}>
          <code className="mono">make lan</code> skips Tailscale and binds the local network
          instead — same Wi-Fi only, and the address changes whenever the router says so.
        </p>
      </div>
    </>
  )
}


const SWEEP_DEFAULT: SweepCfg = { every: 'weekly', unread: false, maps: true, index: true, limit: 10 }

const SWEEP_PARTS: { key: 'unread' | 'maps' | 'index'; label: string; hint: string }[] = [
  { key: 'maps', label: 'Bring maps up to date when the library has changed', hint: 'A project’s papers map, concept map and core concepts, read again only when the papers under them have changed since the last reading — and only maps you have read once.' },
  { key: 'unread', label: 'Give never-read papers their one read', hint: 'Papers with a PDF and no AI read yet — parsed first where they need it. A paper already read is never read again by the sweep.' },
  { key: 'index', label: 'Keep the search index current', hint: 'No model calls; costs nothing.' },
]

/** The off-peak sweep: how often, what it looks for, how much per run. */
function SweepCard({ draft, save }: { draft: Config; save: (patch: Partial<Config>) => void | Promise<void> }) {
  const sw: SweepCfg = { ...SWEEP_DEFAULT, ...(draft.automation?.sweep ?? {}) }
  const put = (patch: Partial<SweepCfg>) => save({ automation: { ...draft.automation, sweep: { ...sw, ...patch } } })
  const [days, setDays] = useState((draft.automation?.holidays ?? []).join(', '))
  return (
    <div className="card">
      <Field label="Off-peak sweep"
        hint="On a schedule, queue for DeepSeek's off-peak hours (half price) what the library has outgrown. A paper is parsed and read once — never again by the sweep; what recurs is the summary of the library, when its papers have changed. The sweep itself spends nothing; what it queues shows in the inbox (the bell) under Scheduled, and a notice tells you when it lands.">
        <div className="seg" role="radiogroup" aria-label="How often">
          {(['off', 'daily', 'weekly', 'biweekly'] as SweepEvery[]).map((e) => (
            <button key={e} className={`seg-btn${sw.every === e ? ' on' : ''}`} aria-pressed={sw.every === e}
              onClick={() => put({ every: e })}>
              {e === 'biweekly' ? 'every 2 weeks' : e}
            </button>
          ))}
        </div>
      </Field>
      {SWEEP_PARTS.map((p) => (
        <label key={p.key} className="check" style={{ alignItems: 'flex-start', marginTop: 8 }}>
          <input type="checkbox" checked={!!sw[p.key]} onChange={(e) => put({ [p.key]: e.target.checked })} style={{ marginTop: 2 }} />
          <span>
            <span style={{ color: 'var(--paper)' }}>{p.label}</span>
            <span className="hint" style={{ display: 'block', marginTop: 2 }}>{p.hint}</span>
          </span>
        </label>
      ))}
      <div className="hstack" style={{ gap: 8, marginTop: 10 }}>
        <span className="tiny">At most</span>
        <input className="input mono" type="number" min={0} max={500} style={{ maxWidth: 80 }} defaultValue={sw.limit}
          onBlur={(e) => put({ limit: Math.max(0, Number(e.target.value) || 0) })} />
        <span className="tiny dim">never-read papers per sweep — the rest wait for the next one.</span>
      </div>
      <Field label="Chinese public holidays"
        hint="Off-peak all day (Beijing dates). The dates are announced each year — add them here, e.g. 2027-01-01, 2027-02-06.">
        <input className="input mono" value={days} onChange={(e) => setDays(e.target.value)}
          onBlur={() => save({ automation: { ...draft.automation,
            holidays: days.split(/[\s,]+/).map((d) => d.trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) } })}
          placeholder="YYYY-MM-DD, YYYY-MM-DD, …" />
      </Field>
    </div>
  )
}
