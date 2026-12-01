import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { useStore } from '../store'

/**
 * Which model does this piece of work.
 *
 * Not a setting. The right model for naming twelve clusters is not the right
 * model for writing a route through them, and the difference between a cheap
 * local one and a good hosted one shows up in the prose long before it shows up
 * anywhere measurable. So the choice sits next to the button that spends it,
 * and is remembered per feature — `slot` is what keeps the reader's choice for
 * guided reading from being overwritten by their choice here.
 *
 * A provider is not a model: one local box commonly serves three, and which of
 * them answers is the whole decision. So local servers are asked what they are
 * running and each model gets its own entry.
 */

/** "provider::model" — one string, so the control stays a plain `<select>`. */
export function useModelChoice(slot: string): {
  choice: string
  setChoice: (next: string) => void
  provider: string
  model: string
} {
  const store = `workbench.model.${slot}`
  const [choice, setValue] = useState(() => {
    try {
      return localStorage.getItem(store) ?? ''
    } catch {
      return ''
    }
  })

  const setChoice = useCallback(
    (next: string) => {
      setValue(next)
      try {
        localStorage.setItem(store, next)
      } catch {
        /* nothing here is worth failing over */
      }
    },
    [store],
  )

  const [provider, model] = useMemo(() => {
    const i = choice.indexOf('::')
    return i < 0 ? [choice, ''] : [choice.slice(0, i), choice.slice(i + 2)]
  }, [choice])

  return { choice, setChoice, provider, model }
}

interface Entry {
  key: string
  model: string
  label: string
  local: boolean
  ready: boolean
}

export default function ModelPicker({
  value,
  onChange,
  title = 'which model does this',
  className = '',
}: {
  value: string
  onChange: (next: string) => void
  title?: string
  className?: string
}) {
  const { config, health } = useStore()

  /* What each local server is actually serving. A cheap call, and the answer
     changes only when something is pulled — so once per server. */
  const [served, setServed] = useState<Record<string, string[]>>({})
  useEffect(() => {
    let alive = true
    for (const [name, cfg] of Object.entries(config?.providers ?? {})) {
      if (!cfg.local) continue
      api
        .providerModels(name)
        .then((r) => alive && setServed((cur) => ({ ...cur, [name]: r.models })))
        .catch(() => {})
    }
    return () => {
      alive = false
    }
  }, [config])

  /* Named by the model, never by what is serving it: "ollama" and the box's
     nickname say nothing about whether an answer will be any good. Only
     locality survives, because that one is about cost and privacy. */
  const entries: Entry[] = Object.entries(config?.providers ?? {}).flatMap(([name, cfg]) => {
    const ready = !!health?.providers_ready?.[name]
    const label = cfg.label || name
    const models = served[name]
    if (cfg.local && models?.length) {
      return models.map((m) => ({ key: `${name}::${m}`, model: m, label, local: true, ready }))
    }
    const m = (cfg.model || '').trim()
    return [{
      key: `${name}::`,
      model: m || (cfg.local ? 'auto-detected' : name),
      label,
      local: !!cfg.local,
      ready,
    }]
  })

  return (
    <select
      className={`select ${className}`.trim()}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      title={title}
    >
      <option value="">default model</option>
      {entries.map((p) => (
        <option key={p.key} value={p.key} disabled={!p.ready}>
          {p.model}
          {p.local ? ' · local' : ''}
          {p.ready ? '' : ' — not set up'}
        </option>
      ))}
    </select>
  )
}
