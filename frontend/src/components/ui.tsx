import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { useStore } from '../store'
import { mermaidComponents } from './Diagram'
import { remarkMark } from './noteEditing'

// A kept /diagram answer is still a diagram when it is read back as a note.
const DIAGRAMS = mermaidComponents()

export function Toasts() {
  const { toasts, dismiss } = useStore()
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`} onClick={() => dismiss(t.id)} role="status">
          {t.text}
        </div>
      ))}
    </div>
  )
}

/**
 * Esc closes what is on top — a window, a popover — and only that.
 *
 * Listened for on the document in the capture phase, so it works while you
 * type in a box that keeps its keys to itself (every note box stops them from
 * reaching the page). Only the most recently opened listener answers, so Esc
 * on a popover inside a window closes the popover, not both. An Esc already
 * taken (a mention list closing, which marks it handled) is left alone.
 */
const escStack: { current: () => void }[] = []
let escBound = false
function onEscape(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
  // Inside a drawing, Esc is the drawing's (it puts a tool or a selection down).
  if ((e.target as Element | null)?.closest?.('.excalidraw, [data-keeps-keys]')) return
  const top = escStack[escStack.length - 1]
  if (!top) return
  e.preventDefault()
  e.stopPropagation()
  top.current()
}
export function useEscape(onClose: () => void, active = true) {
  const ref = useRef(onClose)
  ref.current = onClose
  useEffect(() => {
    if (!active) return
    if (!escBound) {
      document.addEventListener('keydown', onEscape, true)
      escBound = true
    }
    const entry = { current: () => ref.current() }
    escStack.push(entry)
    return () => {
      const i = escStack.indexOf(entry)
      if (i >= 0) escStack.splice(i, 1)
    }
  }, [active])
}

/**
 * Everything written in this app that is prose: notes, a model's analyses, a
 * thread kept out of a conversation.
 *
 * Math is rendered because of what is being read here. A note on a paper about
 * an estimator is not prose with the occasional symbol in it — the symbol is
 * the sentence, and `\hat{\beta}_{OLS} = (X'X)^{-1}X'y` written out as
 * literal backslashes is a note you have to decode rather than read. `$…$`
 * inline and `$$…$$` for a display line, which is what anyone who has written
 * a paper types without being asked to.
 *
 * KaTeX rather than MathJax: it renders synchronously, so a note does not
 * reflow a beat after it appears, and it is a tenth of the weight — which
 * matters for something that renders inside a panel next to a PDF that is
 * already holding several hundred megabytes of canvas.
 *
 * The one cost worth naming: a bare `$` next to a digit can now start math, so
 * "$5 and $10" in a note may render as a formula. Rare in a research library,
 * and escapable as `\$` — a fair trade for the symbols being readable.
 */
type PluggableList = NonNullable<Options['remarkPlugins']>

/** A drawing's outline rides at the end of a note's text for the model and
 *  search to read (see notebook/Drawing.tsx); it is not for display. */
const DRAWING_OUTLINE = /\n*<!-- drawing\n[\s\S]*?\n-->\s*$/

/** Where a note's drawing goes in its text — plain Markdown, so the note still
 *  reads anywhere: `![drawing](#drawing)`. */
export const DRAWING_MARK = '![drawing](#drawing)'
export const hasDrawingMark = (s: string) => /!\[drawing\]\(#drawing\)/.test(s)

export function Markdown({ children, plugins, rehype, drawing }: {
  children: string
  plugins?: PluggableList
  /** HTML-stage plugins, run after the formulas are drawn. */
  rehype?: PluggableList
  /** What stands where the text says `![drawing](#drawing)`; nothing, without it. */
  drawing?: ReactNode
}) {
  const components = useMemo(() => ({
    ...DIAGRAMS,
    img({ src, alt }: { src?: string; alt?: string }) {
      if (src === '#drawing') return drawing ? <span className="md-drawing">{drawing}</span> : null
      return <img src={src} alt={alt ?? ''} loading="lazy" />
    },
  }), [drawing])
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkMark, ...(plugins ?? [])]} rehypePlugins={[rehypeKatex, ...(rehype ?? [])]} components={components as never}>
        {(children ?? '').replace(DRAWING_OUTLINE, '')}
      </ReactMarkdown>
    </div>
  )
}

export function Empty({
  glyph = '◌',
  title,
  children,
  action,
}: {
  glyph?: string
  title: string
  children?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="empty">
      <span className="glyph">{glyph}</span>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  )
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="hstack faint tiny">
      <span className="spin" />
      {label}
    </span>
  )
}

export function Modal({
  title,
  children,
  onClose,
  footer,
  wide,
  size,
}: {
  title: string
  children: ReactNode
  onClose: () => void
  footer?: ReactNode
  wide?: boolean
  /** xl: a room of its own, nearly the whole window. */
  size?: 'xl'
}) {
  useEscape(onClose)

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${size ? ` modal-${size}` : ''}`} style={wide ? { width: 'min(880px, 100%)' } : undefined} role="dialog" aria-label={title}>
        <div className="modal-head">
          <h2 className="modal-title">{title}</h2>
          {size && <button className="btn ghost tiny modal-x" onClick={onClose} aria-label="Close">×</button>}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {hint && <div className="hint">{hint}</div>}
    </div>
  )
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: { key: T; label: string; n?: number; title?: string }[]
  active: T
  onChange: (k: T) => void
}) {
  const strip = useRef<HTMLDivElement>(null)
  // A tab switched to from somewhere else — a slip on the page, a pill — can
  // sit past the edge of a narrow strip, and a tab you cannot see is a tab you
  // cannot tell you are on. The strip is scrolled, never the page around it.
  useEffect(() => {
    const box = strip.current
    const on = box?.querySelector<HTMLElement>('.tab.active')
    if (!box || !on) return
    const r = on.getBoundingClientRect()
    const b = box.getBoundingClientRect()
    if (r.left < b.left) box.scrollLeft -= b.left - r.left + 8
    else if (r.right > b.right) box.scrollLeft += r.right - b.right + 8
  }, [active])
  return (
    <div className="tabs" role="tablist" ref={strip}>
      {tabs.map((t) => (
        <button
          key={t.key}
          role="tab"
          aria-selected={t.key === active}
          className={`tab${t.key === active ? ' active' : ''}`}
          title={t.title}
          onClick={() => onChange(t.key)}
        >
          {t.label}
          {t.n !== undefined && <span className="n">{t.n}</span>}
        </button>
      ))}
    </div>
  )
}

/** Scrolling log for streaming operations (batch add, batch analyse). */
export function StreamLog({ lines }: { lines: { text: string; tone?: 'ok' | 'err' }[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, [lines.length])
  return (
    <div className="streamlog" ref={ref}>
      {lines.map((l, i) => (
        <div key={i} className={l.tone ?? 'n'}>
          {l.text}
        </div>
      ))}
    </div>
  )
}

export function Progress({ value, total }: { value: number; total: number }) {
  const pct = total > 0 ? Math.min(100, (value / total) * 100) : 0
  return (
    <div className="progress">
      <i style={{ width: `${pct}%` }} />
    </div>
  )
}

/** Debounced text input, for search boxes that hit the API. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

export const CLUSTER_HUES = [
  'var(--hl-cyan)',
  'var(--hl-yellow)',
  'var(--hl-magenta)',
  'var(--hl-green)',
  'var(--hl-violet)',
  'var(--hl-orange)',
  'var(--hl-lime)',
  'var(--hl-red)',
]

export const clusterHue = (i: number) =>
  i < 0 ? 'var(--paper-ghost)' : CLUSTER_HUES[i % CLUSTER_HUES.length]

export const VERDICT_HUE: Record<string, string> = {
  success: 'var(--ok)',
  dead_end: 'var(--bad)',
  insight: 'var(--insight)',
  neutral: 'var(--paper-faint)',
  pending: 'var(--paper-ghost)',
  default: 'var(--paper-faint)',
  paused: 'var(--warn)',
  in_progress: 'var(--hl-yellow)',
  complete: 'var(--paper-faint)',
  failed: 'var(--bad)',
}
