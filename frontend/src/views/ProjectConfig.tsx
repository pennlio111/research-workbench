import { useEffect, useState, type CSSProperties } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Field, Spinner } from '../components/ui'
import { KindPicker } from '../components/ProjectKind'
import { MdField } from '../components/MdField'
import { HUES, accentVar } from '../components/Filing'
import { fmtTokens, fmtUsd, useUsage } from '../components/Spend'
import { projectPath } from '../nav'
import { below } from '../nest'
import { useStore, withToast } from '../store'
import { DeleteProject } from './Dashboard'

/**
 * A project's own settings, as a page (/p/<key>/settings) rather than a box
 * over the Overview: everything about how this one project is set up, in one
 * place, a section each —
 *
 *   General   name, what it is trying to do, kind, colour, status
 *   Sub-projects  what it is part of, and what is part of it
 *   README    the project's own document
 *   Code repo the folder it is bound to, whether this may write to it,
 *             the commit hook, loading the repo's version again
 *   Discover  whether the weekly feed looks for new papers near it
 *   Export    the research log, its library, diagrams, the whole bundle
 *             (was under the app's Settings › Data, "pick a project first")
 *   Delete    the project (its papers stay in the library)
 *
 * The form sections save together; a switch (Discover) saves as it flips.
 */
export default function ProjectConfig() {
  const navigate = useNavigate()
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId))
  const reloadProjects = useStore((s) => s.reloadProjects)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [kind, setKind] = useState('research')
  const [accent, setAccent] = useState('cyan')
  const [status, setStatus] = useState('active')
  const [repoInfo, setRepoInfo] = useState<{ exists?: boolean; is_git?: boolean; hook?: boolean } | null>(null)
  const { data: usage } = useUsage(project?.id ?? '')
  const [readme, setReadme] = useState('')
  const [repo, setRepo] = useState('')
  const [writes, setWrites] = useState<{ allow_log: boolean; allow_export: boolean } | null>(null)
  const [was, setWas] = useState(writes)
  const [watching, setWatching] = useState(true)
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)

  // Fill the form from the project once it is known (and again on another project).
  useEffect(() => {
    if (!project) return
    setName(project.name)
    setDescription(project.description)
    setKind(project.kind)
    setAccent(project.accent)
    setStatus(project.status)
    setReadme(project.readme ?? '')
    setRepo(project.repo_path)
    setWatching(project.discover !== false)
  }, [project?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!project?.repo_path) { setWrites(null); return }
    void api.repoStatus(project.id).then((s) => {
      const now = { allow_log: !!s.allow_log, allow_export: !!s.allow_export }
      setWrites(now)
      setWas(now)
      setRepoInfo({ exists: s.exists, is_git: s.is_git, hook: s.hook })
    }, () => undefined)
  }, [project?.id, project?.repo_path])

  if (!project) return <div className="view"><div className="pad"><Spinner /></div></div>

  // The permission is for this repo; pointing at another one starts it over.
  const sameRepo = !!project.repo_path && repo.trim() === project.repo_path
  const dirty = name.trim() !== project.name || description !== project.description || kind !== project.kind
    || accent !== project.accent || status !== project.status
    || readme !== (project.readme ?? '') || repo.trim() !== project.repo_path
    || !!(writes && was && (writes.allow_log !== was.allow_log || writes.allow_export !== was.allow_export))

  const save = async () => {
    if (!name.trim()) return
    setBusy(true)
    let ok = Boolean(await withToast(api.patchProject(project.id, {
      name: name.trim(), description, kind, accent, status,
      ...(readme !== (project.readme ?? '') ? { readme } : {}),
    })))
    if (ok && repo.trim() !== project.repo_path) {
      ok = Boolean(await withToast(api.bindRepo(project.id, repo.trim()),
        repo.trim() ? 'Repo folder set' : 'Repo folder cleared'))
    }
    if (ok && sameRepo && writes && was
      && (writes.allow_log !== was.allow_log || writes.allow_export !== was.allow_export)) {
      ok = Boolean(await withToast(api.repoWrites(project.id, writes)))
      if (ok) setWas(writes)
    }
    setBusy(false)
    if (ok) {
      useStore.getState().toast('Saved')
      await reloadProjects()
    }
  }

  const hook = async () => {
    const r = await withToast(api.installHook(project.id))
    if (!r) return
    useStore.getState().toast(r.hook)
    setRepoInfo((x) => ({ ...x, hook: r.hook.startsWith('installed') || r.hook === 'already installed' }))
  }
  const reloadRepo = async () => {
    const r = await withToast(api.repoReload(project.id), 'Loaded the repo’s version; the one here is in backups')
    if (r) await reloadProjects()
  }
  const bundle = async () => {
    const b = await withToast(api.exportBundle(project.id))
    if (!b) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }))
    a.download = `${project.key}-bundle.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const all = useStore.getState().projects.filter((q) => q.key !== 'tutorial')
  const kids = all.filter((q) => q.parent === project.key)
  const under = below(all, project.key)
  // Saved as picked, like the Discover switch: it moves the project in the rail.
  const setParentOf = async (target: { id: string; name: string }, parent: string, word: string) => {
    const r = await withToast(api.patchProject(target.id, { parent }), word)
    if (r) await reloadProjects()
  }

  const flipDiscover = async (on: boolean) => {
    setWatching(on)
    const r = await withToast(api.discoverWatch(project.id, on),
      on ? 'Discover on — it looks weekly' : 'Discover off — nothing runs on its own')
    if (!r) { setWatching(!on); return }
    await reloadProjects()
  }

  return (
    <div className="view">
      <div className="view-body pad pcfg">
        <div className="pcfg-bar">
          <h2 className="pcfg-h">Project settings</h2>
          <div className="topbar-spacer" />
          {dirty && <span className="tiny faint">unsaved changes</span>}
          <button className="btn primary" onClick={() => void save()} disabled={!dirty || busy || !name.trim()}>
            {busy ? <Spinner /> : 'Save'}
          </button>
        </div>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">General</h3>
          <Field label="Name" hint={`Renaming keeps its address (${projectPath(project)}), so links to it still work.`}>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="What it is trying to do" hint="Fed to the model as context for every idea and review, and the starting point when it looks for papers.">
            <textarea className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <Field label="Kind">
            <KindPicker className="input" value={kind} onChange={setKind} />
          </Field>
          <Field label="Colour" hint="Its dot in the rail, its tabs and its chips on papers and notes.">
            <div className="pcfg-hues">
              {HUES.map((h) => (
                <button key={h} type="button" className={`pcfg-hue${accent === h ? ' on' : ''}`} title={h}
                  aria-label={`colour ${h}`} aria-pressed={accent === h}
                  style={{ '--hue': accentVar(h) } as CSSProperties} onClick={() => setAccent(h)} />
              ))}
            </div>
          </Field>
          <Field label="Status" hint={`Paused or archived, it keeps everything, moves to its own shelf in the rail, and Discover stops looking for it.${project.repo_status ? ` Its repo says “${project.repo_status}” — shown as a note; this setting is what counts.` : ''}`}>
            <select className="input" style={{ maxWidth: 200 }} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="active">Active</option>
              <option value="parked">Paused</option>
              <option value="done">Archived (done)</option>
            </select>
          </Field>
        </section>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">Sub-projects</h3>
          <Field label="Part of"
            hint={project.parent_source === 'repo'
              ? 'As its repo’s .research/project.json says. Picking here overrides that, here only; the file is not changed.'
              : 'A sub-project sits under its parent in the rail and on Home. Saved as you pick.'}>
            <select className="input" style={{ maxWidth: 320 }}
              value={project.parent_source === 'repo' ? '@repo' : project.parent ?? ''}
              onChange={(e) => {
                const v = e.target.value
                const to = all.find((q) => q.key === v)
                void setParentOf(project, v, v === '' ? 'Not a sub-project now' : v === '@repo' ? 'Following the repo' : `Now part of ${to?.name}`)
              }}>
              <option value="">— not part of another project —</option>
              {(project.parent_source === 'repo' || project.repo_path) && <option value="@repo">As the repo says{project.parent_source === 'repo' ? ` (${all.find((q) => q.key === project.parent)?.name ?? project.parent})` : ''}</option>}
              {all.filter((q) => q.id !== project.id && !under.has(q.key)).map((q) => (
                <option key={q.id} value={q.key}>{q.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Its sub-projects">
            <div className="pcfg-row">
              {kids.length === 0 && <span className="tiny faint">None.</span>}
              {kids.map((k) => (
                <span key={k.id} className="chip pcfg-kid" style={{ '--proj': accentVar(k.accent) } as CSSProperties}>
                  <Link to={projectPath(k, 'settings')}>{k.name}</Link>
                  {k.parent_source !== 'repo' && (
                    <button className="ntag-x" title={`Take ${k.name} out — it stays a project of its own`}
                      onClick={() => void setParentOf(k, '', `${k.name} is on its own now`)}>×</button>
                  )}
                </span>
              ))}
              <select className="input tiny" style={{ maxWidth: 220 }} value=""
                onChange={(e) => {
                  const k = all.find((q) => q.key === e.target.value)
                  if (k) void setParentOf(k, project.key, `${k.name} is part of ${project.name} now`)
                }}>
                <option value="">add an existing project…</option>
                {all.filter((q) => q.id !== project.id && q.parent !== project.key && q.key !== project.parent
                  && !below(all, q.key).has(project.key)).map((q) => (
                  <option key={q.id} value={q.key}>{q.name}</option>
                ))}
              </select>
              <Link className="btn tiny" to={`/?new=1&parent=${encodeURIComponent(project.key)}`}>＋ New sub-project</Link>
            </div>
          </Field>
        </section>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">README</h3>
          <p className="hint">Markdown, shown on the Overview. Write it here, or import a file.</p>
          <MdField value={readme} onChange={setReadme} rows={10} />
        </section>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">Code repo</h3>
          <Field label="Folder"
            hint="Its .ai_trajectory.json and .research/project.json are loaded, and loaded again when they change. Leave empty for a project with no repo.">
            <input className="input mono" value={repo} placeholder="~/GitHub/my-repo" onChange={(e) => setRepo(e.target.value)} />
          </Field>
          {sameRepo && writes && (
            <Field label="Writing"
              hint="Off, the repo keeps the record and this only shows it. A step logged here is not in the repo until you export it; an export backs up the file first and refuses one it has not loaded.">
              <label className="check">
                <input type="checkbox" checked={writes.allow_log}
                  onChange={(e) => setWrites({ ...writes, allow_log: e.target.checked })} />
                Log steps here
              </label>
              <label className="check">
                <input type="checkbox" checked={writes.allow_export}
                  onChange={(e) => setWrites({ ...writes, allow_export: e.target.checked })} />
                Allow export to repo
              </label>
            </Field>
          )}
          {sameRepo && repoInfo && (
            <div className="pcfg-row">
              {repoInfo.exists === false ? <span className="tiny bad">The folder is not there any more.</span> : <>
                <span className="tiny faint">
                  {repoInfo.is_git ? (repoInfo.hook ? 'Commits fold into the log (hook installed).' : 'Commits are not logged.') : 'Not a git repo.'}
                </span>
                {repoInfo.is_git && !repoInfo.hook && (
                  <button className="btn tiny" onClick={() => void hook()} title="A post-commit hook: one log entry per 3 commits">Log commits</button>
                )}
                <button className="btn tiny" onClick={() => void reloadRepo()} title="Load the repo’s trajectory again; the version here is backed up first">Load the repo’s version</button>
                <Link className="btn tiny ghost" to={projectPath(project, 'trajectory')} title="Export to repo is on the Trajectory page, beside what it writes">Export to repo →</Link>
              </>}
            </div>
          )}
          {!project.repo_path && <p className="hint">Paste a folder above to connect one.</p>}
        </section>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">Discover</h3>
          <label className="check pcfg-switch">
            <input type="checkbox" checked={watching} onChange={(e) => void flipDiscover(e.target.checked)} />
            Look for new papers near this project, weekly
          </label>
          <p className="hint">
            Off for work that is local — your own data, your own system — with no frontier to chase:
            nothing runs on its own and it leaves Home’s Discover. What it already found is kept, and
            “look now” on its Discover tab still works. Saved as you flip it.
          </p>
        </section>

        <section className="pcfg-sec">
          <h3 className="pcfg-sh">Export</h3>
          <p className="hint">The research log is the one that matters: what you tried, in order, what came of it, what the papers said, and what is still open — readable without this app.</p>
          <div className="chip-row">
            <a className="btn tiny" href={api.exportUrl('log', project.id)} download>Research log (.md)</a>
            <a className="btn tiny" href={api.exportUrl('bibtex', project.id)} download>Library (.bib)</a>
            <a className="btn tiny" href={api.exportUrl('mermaid', project.id, 'trajectory')} download>Trajectory (.mmd)</a>
            <a className="btn tiny" href={api.exportUrl('mermaid', project.id, 'lineage')} download>Lineage (.mmd)</a>
            <button className="btn tiny" onClick={() => void bundle()}>Full bundle (.json)</button>
          </div>
          {usage && usage.total.calls > 0 && (
            <p className="tiny faint" style={{ marginTop: 10 }}>
              AI usage here: {fmtUsd(usage.cloud.cost_usd)} hosted
              {usage.local.calls > 0 && <> · {fmtTokens(usage.local.total_tokens)} local tokens</>}
              {' · '}<Link to="/settings?tab=spend">in detail</Link>
            </p>
          )}
        </section>

        <section className="pcfg-sec danger">
          <h3 className="pcfg-sh">Delete</h3>
          <p className="hint">The project goes; its papers stay in the library, and its notes become unfiled.</p>
          <button className="btn ghost danger" onClick={() => setDeleting(true)}>Delete project…</button>
        </section>
      </div>

      {deleting && (
        <DeleteProject project={project} onCancel={() => setDeleting(false)}
          onDone={async () => {
            setDeleting(false)
            navigate('/', { replace: true })
            await reloadProjects()
          }} />
      )}
    </div>
  )
}
