import type { ReactNode } from 'react'

/** A filter you turn on or off. */
export function FilterChip({ on, onClick, children, count, dot, tone, title, disabled }: {
  on: boolean
  onClick: () => void
  children: ReactNode
  count?: number | string
  /** A colour this filter stands for on the page. */
  dot?: string
  tone?: 'ok'
  title?: string
  disabled?: boolean
}) {
  return (
    <button type="button" className={`fchip${tone ? ` ${tone}` : ''}${on ? ' on' : ''}`} aria-pressed={on}
      title={title} disabled={disabled} onClick={onClick}>
      {dot && <i style={{ background: dot }} aria-hidden />}
      {children}
      {count !== undefined && <b>{count}</b>}
    </button>
  )
}

export interface Choice<T extends string> {
  key: T
  label: ReactNode
  count?: number
  title?: string
  disabled?: boolean
}

/** A choice of one of several. */
export function Segmented<T extends string>({ options, value, onChange, label, disabled }: {
  options: readonly Choice<T>[]
  value: T
  onChange: (v: T) => void
  /** What is being chosen, for those who cannot see it. */
  label: string
  disabled?: boolean
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.key} type="button" className={`seg-btn${value === o.key ? ' on' : ''}`} aria-pressed={value === o.key}
          title={o.title} disabled={disabled || o.disabled} onClick={() => onChange(o.key)}>
          <span className="ellipsis">{o.label}</span>
          {!!o.count && <span className="n">{o.count}</span>}
        </button>
      ))}
    </div>
  )
}

/** The top of a page that is not inside a project. */
export function PageHead({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-head-words">
        <h1>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {actions && <div className="page-head-acts">{actions}</div>}
    </header>
  )
}
