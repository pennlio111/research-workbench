import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { Spinner } from './ui'
import { useStore, withToast } from '../store'
import type { Rate, UsageSummary } from '../types'
import { Segmented } from './controls'

/**
 * What the models cost, with local and hosted kept apart.
 *
 * They are not the same resource. Tokens on your own box are free and slow;
 * tokens on a hosted API are fast and billed. A single combined total hides the
 * one decision this screen exists to support — which work to move where — so
 * the two never get added together.
 *
 * Costs are computed from rates you set, not quoted vendor prices, and say so.
 */

export const fmtTokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n)

export const fmtUsd = (n: number) =>
  n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`

const calls = (n: number) => `${n} call${n === 1 ? '' : 's'}`

export function useUsage(project = '', days = 0) {
  const [data, setData] = useState<UsageSummary | null>(null)
  const load = useCallback(async () => {
    try {
      setData(await api.usage(project, days))
    } catch {
      setData(null)
    }
  }, [project, days])
  useEffect(() => {
    void load()
  }, [load])
  return { data, reload: load }
}

/** The full breakdown, for Settings. */
export default function Spend() {
  const { projectId, projects, config, reloadHealth } = useStore()
  const [scope, setScope] = useState<'project' | 'all'>('all')
  const [days, setDays] = useState(0)
  const { data, reload } = useUsage(scope === 'project' ? projectId : '', days)
  const [rates, setRates] = useState<Record<string, Rate>>({})

  useEffect(() => {
    if (data) setRates(data.pricing)
  }, [data])

  if (!data) {
    return (
      <div className="pad">
        <Spinner label="adding it up" />
      </div>
    )
  }

  const saveRate = async (key: string, field: 'in' | 'out' | 'cached', value: number) => {
    const next = { ...rates, [key]: { ...rates[key], [field]: value } }
    setRates(next)
    await withToast(api.saveConfig({ pricing: next }))
    await reloadHealth()
    await reload()
  }

  return (
    <>
      <div className="hstack" style={{ marginBottom: 14 }}>
        <Segmented label="Whose spend" value={scope} onChange={setScope}
          options={[
            { key: 'all', label: 'everything' },
            { key: 'project', label: projects.find((p) => p.id === projectId)?.name ?? 'this project', disabled: !projectId },
          ]} />
        <select className="select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={0}>all time</option>
          <option value={1}>last day</option>
          <option value={7}>last week</option>
          <option value={30}>last month</option>
        </select>
        <div className="topbar-spacer" />
        <button className="btn tiny" onClick={reload}>refresh</button>
      </div>

      <div className="spend-split big">
        <div className="spend-half">
          <div className="spend-label">
            <i className="spend-dot local" /> local
          </div>
          <div className="spend-figure">{fmtTokens(data.local.total_tokens)}</div>
          <div className="spend-sub">tokens · {calls(data.local.calls)} · no charge</div>
          {data.local_model ? (
            <div className="spend-note">
              serving <span className="mono">{data.local_model.model}</span>
              <br />
              last used {data.local_model.last_used.slice(0, 16).replace('T', ' ')}
            </div>
          ) : (
            <div className="spend-note">nothing has run locally yet</div>
          )}
        </div>

        <div className="spend-half">
          <div className="spend-label">
            <i className="spend-dot cloud" /> hosted
          </div>
          <div className="spend-figure">{fmtUsd(data.cloud.cost_usd)}</div>
          <div className="spend-sub">
            {fmtTokens(data.cloud.total_tokens)} tokens · {calls(data.cloud.calls)}
          </div>
          <div className="spend-note">
            at the rates below
            {data.cloud.estimated_calls > 0 && (
              <>
                <br />
                {data.cloud.estimated_calls} call{data.cloud.estimated_calls === 1 ? '' : 's'} counted
                by estimate
              </>
            )}
          </div>
        </div>
      </div>

      {data.by_project.length > 0 && (
        <div className="card">
          <div className="card-head"><span className="card-title">By project</span></div>
          <table className="table" style={{ maxWidth: 'none' }}>
            <thead>
              <tr>
                <th>Project</th>
                <th className="num">local</th>
                <th className="num">hosted</th>
                <th className="num">cost</th>
              </tr>
            </thead>
            <tbody>
              {data.by_project.map((p) => (
                <tr key={p.project_id || 'none'} style={{ cursor: 'default' }}>
                  <td>{p.name}</td>
                  <td className="num">{fmtTokens(p.local_tokens)}</td>
                  <td className="num">{fmtTokens(p.cloud_tokens)}</td>
                  <td className="num">{fmtUsd(p.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <div className="card-head"><span className="card-title">By model</span></div>
        <table className="table" style={{ maxWidth: 'none' }}>
          <thead>
            <tr>
              <th>Model</th>
              <th className="num">calls</th>
              <th className="num">tokens</th>
              <th className="num">time</th>
              <th className="num">cost</th>
            </tr>
          </thead>
          <tbody>
            {data.by_model.map((m) => (
              <tr key={`${m.provider}:${m.model}`} style={{ cursor: 'default' }}>
                <td>
                  <span className="mono">{m.model}</span>{' '}
                  <span className={`chip ${m.is_local ? '' : 'dim'}`}>
                    {m.is_local ? 'local' : m.provider}
                  </span>
                </td>
                <td className="num">{m.calls}</td>
                <td className="num">{fmtTokens(m.total_tokens)}</td>
                <td className="num">{m.seconds >= 60 ? `${(m.seconds / 60).toFixed(1)}m` : `${m.seconds}s`}</td>
                <td className="num">{fmtUsd(m.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-head"><span className="card-title">By kind of work</span></div>
        <table className="table" style={{ maxWidth: 'none' }}>
          <tbody>
            {data.by_task.map((t) => (
              <tr key={t.task} style={{ cursor: 'default' }}>
                <td>{t.task.replace(/_/g, ' ')}</td>
                <td className="num">{calls(t.calls)}</td>
                <td className="num">{fmtTokens(t.total_tokens)}</td>
                <td className="num">{fmtUsd(t.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-head"><span className="card-title">Your rates</span></div>
        <p className="tiny dim" style={{ marginTop: 0, lineHeight: 1.6 }}>
          USD per million tokens, matched by model-id prefix — longest match wins. These are starting
          points, not quoted prices: published rates move, so correct them against your own bill.
          Local models are always counted at zero. Input the provider already held from an earlier
          call is counted at the cached rate, and a model with an off-peak factor is charged that
          fraction outside DeepSeek’s peak hours (01–04 and 06–10 UTC, weekdays).
        </p>
        <table className="table" style={{ maxWidth: 520 }}>
          <thead>
            <tr>
              <th>Model prefix</th>
              <th className="num">in</th>
              <th className="num">out</th>
              <th className="num">cached in</th>
              <th className="num">off-peak</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(rates).map(([key, r]) => (
              <tr key={key} style={{ cursor: 'default' }}>
                <td className="mono">{key}</td>
                <td className="num">
                  <input
                    className="input mono"
                    style={{ width: 78, textAlign: 'right' }}
                    defaultValue={r.in}
                    onBlur={(e) => saveRate(key, 'in', Number(e.target.value))}
                  />
                </td>
                <td className="num">
                  <input
                    className="input mono"
                    style={{ width: 78, textAlign: 'right' }}
                    defaultValue={r.out}
                    onBlur={(e) => saveRate(key, 'out', Number(e.target.value))}
                  />
                </td>
                <td className="num">
                  <input
                    className="input mono"
                    style={{ width: 78, textAlign: 'right' }}
                    defaultValue={r.cached ?? ''}
                    placeholder={String(r.in)}
                    onBlur={(e) =>
                      e.target.value !== '' && saveRate(key, 'cached', Number(e.target.value))
                    }
                  />
                </td>
                <td className="num tiny faint">{r.offpeak != null ? `×${r.offpeak}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {config && (
          <div className="hint" style={{ marginTop: 8 }}>
            Default model: <span className="mono">{config.chat_provider}</span>. Change what runs where
            in Job routing.
          </div>
        )}
      </div>
    </>
  )
}
