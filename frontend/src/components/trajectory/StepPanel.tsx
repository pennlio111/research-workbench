import { useEffect, useState, type ReactNode } from 'react'
import { api } from '../../api'
import { withToast } from '../../store'
import type { TrajNode } from '../../types'
import { When } from '../time'
import { Field, Markdown, Tabs, VERDICT_HUE, useEscape } from '../ui'
import { HUE, pathTo, SAID, spentText, type Model, type Step } from './model'

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const show = (v: unknown) => (typeof v === 'object' ? JSON.stringify(v) : String(v))

/**
 * A step, read as one thing: what was tried and why, what it showed, where it
 * led. The three records it is made of are a tab away.
 */
export default function StepPanel({ model, step, projectId, readOnly, current, onGo, onChanged, onClose, planSlot }: {
  model: Model
  step: Step
  projectId: string
  readOnly: boolean
  /** The state the project is at. */
  current: string
  onGo: (id: string) => void
  onChanged: () => void
  onClose: () => void
  /** Planning from this step, drawn after what it left open. */
  planSlot?: ReactNode
}) {
  useEscape(onClose)
  const [tab, setTab] = useState('step')
  useEffect(() => setTab('step'), [step.id])

  const records = [step.action, ...step.obs, step.state].filter((n): n is TrajNode => !!n)
  const record = records.find((n) => n.node_id === tab)
  const path = pathTo(model, step.id).slice(0, -1)
  const next = (model.children.get(step.id) ?? []).map((id) => model.byId.get(id)!).filter((s) => !s.plan)
  const linked = model.cross.filter((c) => c.src === step.id || c.dst === step.id).map((c) => {
    const back = c.dst === step.id
    const other = model.byId.get(back ? c.src : c.dst)!
    const said = c.kind === 'informed by' ? (back ? 'Learned from' : 'Taught')
      : c.kind.startsWith('uses something from') ? (back ? 'Uses something from' : 'Used by')
        : back ? `${c.kind} — from` : `${c.kind} — to`
    const note = c.kind.split(' — ')[1]
    return { other, said, note }
  })
  const hypothesis = String(step.action?.payload?.hypothesis ?? step.action?.summary ?? '')
  const metrics = Object.assign({}, ...step.obs.map((o) => o.payload?.metrics ?? {})) as Record<string, unknown>
  const commands = strings(step.action?.payload?.commands)
  const issues = strings(step.state?.payload?.known_issues)
  const last = step.obs[step.obs.length - 1]

  return (
    <div className="inspector step-panel">
      <div className="inspector-head">
        <div className="hstack" style={{ flexWrap: 'wrap', gap: 5 }}>
          <span className="chip mono">{step.ids.join(' · ')}</span>
          <span className="chip" style={{ color: HUE[step.outcome] }}>{SAID[step.outcome]}</span>
          {step.branch && <span className="chip dim" title="What the record says of the branch from here">branch {step.branch}</span>}
          {step.ids.includes(current) && <span className="chip" style={{ color: 'var(--accent)' }}>here</span>}
          <div className="topbar-spacer" />
          <button className="btn ghost tiny" onClick={onClose} aria-label="Close">×</button>
        </div>
        <h2 className="inspector-title" style={{ marginTop: 8 }}>{step.title}</h2>
        <div className="inspector-meta">
          {step.happened
            ? <>{step.happened.at}{step.happened.to && step.happened.to !== step.happened.at && ` to ${step.happened.to}`}
              {step.happened.note && ` (${step.happened.note})`} · logged <When at={step.action?.created_at} /></>
            : <When at={step.at} />}{step.action && <> · {spentText(step.spent) || 'hours not recorded'}</>}
        </div>
        {path.length > 0 && (
          <div className="step-path" aria-label="How it got here">
            {path.length > 4 && <span>…</span>}
            {path.slice(-4).map((s) => (
              <button key={s.id} onClick={() => onGo(s.id)} title={s.title}>
                <i style={{ background: HUE[s.outcome] }} />{s.title}
              </button>
            ))}
          </div>
        )}
      </div>

      <Tabs
        tabs={[{ key: 'step', label: 'Step' }, ...records.map((n) => ({ key: n.node_id, label: n.node_id }))]}
        active={record ? tab : 'step'}
        onChange={setTab}
      />

      <div className="inspector-body">
        {record ? (
          <Record node={record} projectId={projectId} readOnly={readOnly}
            isCurrent={record.node_id === current} onChanged={onChanged} />
        ) : (
          <>
            {last && (
              <div className="step-found" style={{ borderLeftColor: HUE[step.outcome] }}>
                <div className="sao-label">What it showed</div>
                <strong>{last.title}</strong>
                {step.outcome === 'ruled' && (
                  <div className="tiny dim">The record’s verdict is dead end; the idea failed, and later steps build on what it showed.</div>
                )}
                {step.metric && <div className="step-metric"><b>{step.metric}</b> {step.metricName}</div>}
                {last.summary && <Markdown>{last.summary}</Markdown>}
              </div>
            )}
            {hypothesis && (
              <div className="sao action">
                <div className="sao-label">Why it was tried</div>
                <div className="sao-body"><Markdown>{hypothesis}</Markdown></div>
              </div>
            )}
            {typeof step.action?.payload?.builds_on === 'string' && (
              <div className="sao action">
                <div className="sao-label">Builds on</div>
                <div className="sao-body">{step.action.payload.builds_on}</div>
              </div>
            )}
            {step.state && (
              <div className="card">
                <div className="card-head"><span className="card-title">Where it led · {step.state.node_id}</span></div>
                <strong>{step.state.title}</strong>
                {step.state.summary && <Markdown>{step.state.summary}</Markdown>}
                {issues.length > 0 && (
                  <>
                    <div className="sao-label">Known issues</div>
                    <ul className="bullets">{issues.map((x, i) => <li key={i}>{x}</li>)}</ul>
                  </>
                )}
              </div>
            )}
            {step.questions.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Left open</span></div>
                <ul className="bullets">{step.questions.map((x, i) => <li key={i}>{x}</li>)}</ul>
              </div>
            )}
            {planSlot}
            {next.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Tried next · {next.length}</span></div>
                {next.map((s) => (
                  <button key={s.id} className="step-next" onClick={() => onGo(s.id)}>
                    <i style={{ background: HUE[s.outcome] }} />
                    <span>{s.title}{s.result && <em> — {s.result}</em>}</span>
                  </button>
                ))}
              </div>
            )}
            {linked.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Across the tree · {linked.length}</span></div>
                {linked.map((l, i) => (
                  <button key={i} className="step-next" onClick={() => onGo(l.other.id)}>
                    <i style={{ background: HUE[l.other.outcome] }} />
                    <span><em>{l.said}</em> {l.other.title}{l.note && <em> — {l.note}</em>}</span>
                  </button>
                ))}
              </div>
            )}
            {Object.keys(metrics).length > 0 && (
              <details className="card">
                <summary className="card-title">All metrics · {Object.keys(metrics).length}</summary>
                <dl className="kv">
                  {Object.entries(metrics).map(([k, v]) => (
                    <div key={k} style={{ display: 'contents' }}>
                      <dt>{k}</dt>
                      <dd className="mono">{show(v)}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
            {commands.length > 0 && (
              <details className="card">
                <summary className="card-title">Commands · {commands.length}</summary>
                <pre className="step-commands">{commands.join('\n')}</pre>
              </details>
            )}
            {(step.papers > 0 || step.tags.length > 0) && (
              <div className="tiny faint">
                {step.papers > 0 && `${step.papers} paper${step.papers > 1 ? 's' : ''} linked · `}{step.tags.join(' · ')}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** One record of a step, to read in full or edit. */
function Record({
  node,
  projectId,
  readOnly,
  isCurrent,
  onChanged,
}: {
  node: TrajNode
  projectId: string
  readOnly: boolean
  isCurrent: boolean
  onChanged: () => void
}) {
  const [tab, setTab] = useState<'detail' | 'edit'>('detail')
  const [title, setTitle] = useState(node.title)
  const [summary, setSummary] = useState(node.summary)

  useEffect(() => {
    setTitle(node.title)
    setSummary(node.summary)
    setTab('detail')
  }, [node.node_id, node.title, node.summary])

  const payload = node.payload ?? {}
  const metrics = (payload.metrics ?? {}) as Record<string, unknown>
  const hypothesis = String(payload.hypothesis ?? '')
  const commands = (payload.commands ?? []) as string[]
  const knownIssues = (payload.known_issues ?? []) as string[]
  const openQuestions = (payload.open_questions ?? []) as string[]

  return (
    <>
      <div className="hstack record-head">
        <span className="chip mono">{node.node_id}</span>
        <span className="chip dim">{node.kind}</span>
        <span className="chip" style={{ color: VERDICT_HUE[node.status] }}>{node.status}</span>
        <div className="topbar-spacer" />
        {node.kind === 'state' && !isCurrent && !readOnly && (
          <button
            className="btn tiny"
            onClick={async () => {
              await withToast(api.jump(projectId, node.node_id), `Branching from ${node.node_id}`)
              onChanged()
            }}
          >
            Branch from here
          </button>
        )}
      </div>
      <strong>{node.title}</strong>
      {!readOnly && (
        <Tabs
          tabs={[{ key: 'detail' as const, label: 'Detail' }, { key: 'edit' as const, label: 'Edit' }]}
          active={tab}
          onChange={setTab}
        />
      )}

        {tab === 'detail' || readOnly ? (
          <>
            {node.summary && (
              <div className="card">
                <Markdown>{node.summary}</Markdown>
              </div>
            )}
            {hypothesis && (
              <div className="sao action">
                <div className="sao-label">Hypothesis</div>
                <div className="sao-body">{hypothesis}</div>
              </div>
            )}
            {Object.keys(metrics).length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Metrics</span></div>
                <dl className="kv">
                  {Object.entries(metrics).map(([k, v]) => (
                    <div key={k} style={{ display: 'contents' }}>
                      <dt>{k}</dt>
                      <dd className="mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
            {commands.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Commands</span></div>
                <pre style={{ margin: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-tiny)', whiteSpace: 'pre-wrap', color: 'var(--paper-dim)' }}>
                  {commands.join('\n')}
                </pre>
              </div>
            )}
            {knownIssues.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Known issues</span></div>
                <ul className="bullets">{knownIssues.map((x, i) => <li key={i}>{x}</li>)}</ul>
              </div>
            )}
            {openQuestions.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Left open</span></div>
                <ul className="bullets">{openQuestions.map((x, i) => <li key={i}>{x}</li>)}</ul>
              </div>
            )}
            {node.paper_ids.length > 0 && (
              <div className="card">
                <div className="card-head"><span className="card-title">Papers behind this</span></div>
                <div className="tiny dim">{node.paper_ids.length} linked</div>
              </div>
            )}
            <div className="tiny faint mono">{node.created_at.slice(0, 16).replace('T', ' ')}</div>
          </>
        ) : (
          <>
            <Field label="Title">
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
            </Field>
            <Field label="Summary">
              <textarea className="textarea" rows={7} value={summary} onChange={(e) => setSummary(e.target.value)} />
            </Field>
            <div className="hstack">
              <button
                className="btn primary"
                onClick={async () => {
                  await withToast(api.patchNode(projectId, node.node_id, { title, summary }), 'Saved')
                  onChanged()
                  setTab('detail')
                }}
              >
                Save
              </button>
              <button
                className="btn danger"
                onClick={async () => {
                  await withToast(api.deleteNode(projectId, node.node_id))
                  onChanged()
                }}
              >
                Delete node
              </button>
            </div>
          </>
        )}
    </>
  )
}
