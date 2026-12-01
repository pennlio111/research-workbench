import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useStore } from '../store'
import type { ProviderStatus, ServingStatus } from '../types'
import { TASKS } from './modelTasks'
import { fmtTokens, fmtUsd } from './Spend'
import { Spinner } from './ui'

/** "in 4 min", "gone" — when Ollama will let a loaded model go. */
function until(iso: string): string {
  const t = Date.parse(iso)
  if (!t) return ''
  const m = Math.round((t - Date.now()) / 60000)
  return m > 60 * 24 * 365 ? 'kept loaded' : m > 0 ? `unloads in ${m} min` : 'unloading'
}

/**
 * The models at a glance, from anywhere (⌥M, or the model line at the foot of
 * the sidebar): which jobs go where, whether each server is up, and what the
 * local box has in memory right now. Read-only and free — nothing is asked of
 * any model; changing anything is one click away in Settings.
 */
export default function ModelStatus({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  const usage = useStore((s) => s.usage)
  const [data, setData] = useState<ServingStatus | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setBusy(true)
    try {
      setData(await api.providersStatus())
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    setBusy(false)
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    const click = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node) && !(e.target as Element).closest?.('.rail-foot')) onClose()
    }
    window.addEventListener('keydown', key)
    window.addEventListener('mousedown', click)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('mousedown', click)
    }
  }, [onClose])

  const go = (to: string) => {
    onClose()
    navigate(to)
  }
  const shown = (data?.providers ?? []).filter((p) => p.configured)
  const label = (name: string) => data?.providers.find((p) => p.name === name)?.label ?? name
  // Routing, gathered by where the work goes.
  const byProvider = new Map<string, string[]>()
  for (const t of TASKS) {
    const to = data?.routes[t.key] || data?.chat_provider || ''
    byProvider.set(to, [...(byProvider.get(to) ?? []), t.label])
  }

  return (
    <div ref={box} className="model-status" role="dialog" aria-label="Models">
      <div className="model-status-head">
        <span className="model-status-title">Models</span>
        <span className="tiny faint">⌥M</span>
        <div className="topbar-spacer" />
        <button className="btn ghost tiny" onClick={() => void load()} disabled={busy}>{busy ? <Spinner /> : 'Refresh'}</button>
        <button className="icon-btn" onClick={onClose} aria-label="Close">×</button>
      </div>

      {error && <div className="tiny" style={{ color: 'var(--bad)' }}>{error}</div>}
      {!data && !error && <Spinner label="asking each server" />}

      {shown.map((p) => <ProviderRow key={p.name} p={p} isDefault={p.name === data?.chat_provider} />)}

      {data && (
        <>
          <div className="micro model-status-sec">Which model does what</div>
          {[...byProvider].map(([to, jobs]) => (
            <div key={to} className="model-route">
              <span className="model-route-to">{label(to)}{to === data.chat_provider ? <span className="faint"> · default</span> : ''}</span>
              <span className="tiny dim">{jobs.join(', ')}</span>
            </div>
          ))}
        </>
      )}

      {usage && usage.total.calls > 0 && (
        <div className="tiny faint model-status-sec">
          Spent {fmtUsd(usage.cloud.cost_usd)} on hosted models · {fmtTokens(usage.local.total_tokens)} tokens free on the local box
        </div>
      )}

      <div className="model-status-foot">
        <button className="linkish tiny" onClick={() => go('/settings?tab=models')}>Models ›</button>
        <button className="linkish tiny" onClick={() => go('/settings?tab=routing')}>Routing ›</button>
        <button className="linkish tiny" onClick={() => go('/settings?tab=spend')}>Spend ›</button>
      </div>
    </div>
  )
}

function ProviderRow({ p, isDefault }: { p: ProviderStatus; isDefault: boolean }) {
  const o = p.ollama
  const loaded = o?.loaded ?? []
  const mine = loaded.find((m) => m.name === p.model || m.name.split(':')[0] === p.model)
  return (
    <div className="model-prov">
      <div className="model-prov-head">
        <span className={`status-dot ${p.up ? 'on' : 'off'}`} />
        <span className="model-prov-name">{p.label}</span>
        {isDefault && <span className="chip dim">default</span>}
        <div className="topbar-spacer" />
        <span className="tiny faint">{p.up ? `${p.ms} ms` : 'not answering'}</span>
      </div>
      <div className="tiny">
        <span className="mono">{p.model || 'auto'}</span>
        {p.up && p.model_served === false && <span style={{ color: 'var(--warn)' }}> · not on this server</span>}
        {o && <span className="faint"> · Ollama {o.version}</span>}
      </div>
      {o && (
        <div className="tiny model-prov-mem">
          {mine ? (
            <span className="ok-text">in memory · {mine.vram_gb} GB VRAM{mine.context ? ` · ${fmtTokens(mine.context)} context` : ''} · {until(mine.until)}</span>
          ) : (
            <span className="faint">not in memory — the next call loads it first (slower)</span>
          )}
          {loaded.filter((m) => m !== mine).map((m) => (
            <div key={m.name} className="faint">also loaded: {m.name} · {m.vram_gb} GB</div>
          ))}
        </div>
      )}
      {o && o.installed.length > 0 && (
        <div className="chip-row model-prov-installed">
          <span className="micro">installed</span>
          {o.installed.map((m) => (
            <span key={m.name} className={`chip${m.name === p.model ? '' : ' dim'}`} title={`${m.params} · ${m.quant}`}>
              {m.name} <span className="faint">{m.size_gb} GB</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
