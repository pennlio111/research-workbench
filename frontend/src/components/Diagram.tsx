import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from '../store'
import { FlowDiagram } from './FlowDiagram'

/**
 * A Mermaid diagram, drawn.
 *
 * Mermaid is the one diagram language a model writes reliably, and a fenced
 * ```mermaid block is how it arrives — in an answer from /diagram, or in a
 * note that kept one. Mermaid itself is the better part of a megabyte, so it
 * is fetched the first time a diagram is drawn and never before.
 *
 * Labels are drawn as SVG text rather than HTML, so the picture can be saved
 * as a PNG: a canvas refuses to export an SVG that carries HTML inside it.
 */
type MermaidApi = typeof import('mermaid')['default']
let loading: Promise<MermaidApi> | null = null
const load = () => (loading ??= import('mermaid').then((m) => m.default))

let renderSeq = 0

/* Drawn once per diagram and theme. Anything that rebuilds the component —
   a parent re-rendering, a list re-keying — then gets the picture back at
   once instead of a "drawing…" flash while Mermaid lays it out again. */
const drawn = new Map<string, string>()

export function Diagram({ code, live, onFix }: {
  code: string
  /** Still being written: show that, don't try to parse half a diagram. */
  live?: boolean
  /** Ask whoever wrote it to fix a diagram that does not parse. */
  onFix?: (error: string) => void
}) {
  const theme = useStore((s) => s.theme)
  const cacheKey = `${theme}\u0000${code.trim()}`
  const [svg, setSvg] = useState(() => drawn.get(cacheKey) ?? '')
  const [error, setError] = useState('')
  const [showCode, setShowCode] = useState(false)
  const [big, setBig] = useState(false)
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')

  useEffect(() => {
    if (live) return
    const hit = drawn.get(cacheKey)
    if (hit) {
      setSvg(hit)
      setError('')
      return
    }
    let cancelled = false
    setError('')
    void load()
      .then(async (mermaid) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          ...look(),
          flowchart: { htmlLabels: false, curve: 'basis', padding: 14, nodeSpacing: 34, rankSpacing: 40 },
          sequence: { useMaxWidth: true, mirrorActors: false },
        })
        const { svg } = await mermaid.render(`wb-diagram-${uid}-${++renderSeq}`, code.trim())
        drawn.set(cacheKey, svg)
        if (!cancelled) setSvg(svg)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setSvg('')
        // Mermaid's messages lead with a long parse trace; the first line says it.
        setError(String((e as Error)?.message ?? e).split('\n').slice(0, 3).join(' ').slice(0, 300))
      })
    return () => {
      cancelled = true
    }
  }, [cacheKey, code, live, uid])

  useEffect(() => {
    if (!big) return
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setBig(false)
    }
    window.addEventListener('keydown', esc, true)
    return () => window.removeEventListener('keydown', esc, true)
  }, [big])

  // Still being written, or written and not yet laid out — Mermaid is fetched
  // on first use and can take a second. Either way, say so; an empty frame
  // reads as a diagram that failed.
  if (live || (!svg && !error)) {
    return (
      <div className="diagram is-live">
        <span className="spin" style={{ width: 10, height: 10 }} /> drawing the diagram…
      </div>
    )
  }

  if (error) {
    return (
      <div className="diagram is-error">
        <div className="diagram-err">
          Couldn't draw this diagram — the model wrote Mermaid that does not parse.
          <span className="diagram-err-detail">{error}</span>
        </div>
        <div className="diagram-bar">
          {onFix && (
            <button className="ask-act strong" onClick={() => onFix(error)}>
              fix it
            </button>
          )}
          <button className="ask-act" onClick={() => setShowCode((s) => !s)}>
            {showCode ? 'hide code' : 'show code'}
          </button>
        </div>
        {showCode && <pre className="diagram-code">{code}</pre>}
      </div>
    )
  }

  return (
    <div className="diagram">
      <Svg svg={svg} onOpen={() => setBig(true)} />
      <div className="diagram-tools">
        <button onClick={() => setBig(true)} disabled={!svg} title="Expand">
          <Glyph d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" />
        </button>
        <button onClick={() => void download(svg, 'png')} disabled={!svg} title="Download PNG">
          <Glyph d="M8 2.5v8m0 0L5 7.5m3 3 3-3M3 13.5h10" />
        </button>
        <button onClick={() => download(svg, 'svg')} disabled={!svg} title="Download SVG">
          <span className="diagram-tool-word">SVG</span>
        </button>
        <button
          onClick={() => navigator.clipboard?.writeText('```mermaid\n' + code.trim() + '\n```')}
          title="Copy the Mermaid source — it pastes into GitHub, Notion, Obsidian…"
        >
          <Glyph d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" />
        </button>
        <button onClick={() => setShowCode((s) => !s)} title={showCode ? 'Hide the source' : 'Show the source'}>
          <Glyph d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
        </button>
      </div>
      {showCode && <pre className="diagram-code">{code}</pre>}
      {big &&
        createPortal(
          <div className="diagram-zoom" onClick={() => setBig(false)} role="dialog" aria-label="Diagram">
            <div className="diagram-zoom-body" onClick={(e) => e.stopPropagation()}>
              <Svg svg={svg} />
            </div>
            <button className="diagram-zoom-x" onClick={() => setBig(false)} aria-label="Close">
              ✕
            </button>
          </div>,
          document.body,
        )}
    </div>
  )
}

function Glyph({ d }: { d: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}

/**
 * The diagram in the app's own colours, read off the live tokens so it follows
 * the theme without a second palette to keep in step. Steps are quiet cards,
 * stages are soft panels, the lines are hairlines — the structure should be
 * what you see, not the boxes.
 */
function look() {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  const dark = document.documentElement.dataset.theme !== 'light'
  const ink = v('--paper', dark ? '#ececef' : '#1b1c20')
  const faint = v('--paper-faint', '#777b84')
  const node = dark ? v('--ink-750', '#222329') : v('--ink-950', '#ffffff')
  const edge = dark ? v('--ink-500', '#4b4f59') : v('--ink-500', '#a9aab3')
  const panel = dark ? v('--ink-850', '#17181c') : v('--ink-850', '#f6f6f8')
  const line = v('--ink-600', '#373a42')
  const accent = v('--accent', '#7c85f2')
  const font = '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif'
  return {
    theme: 'base' as const,
    fontFamily: font,
    themeVariables: {
      darkMode: dark,
      fontFamily: font,
      fontSize: '13px',
      background: 'transparent',
      primaryColor: node,
      primaryBorderColor: edge,
      primaryTextColor: ink,
      secondaryColor: panel,
      tertiaryColor: panel,
      lineColor: faint,
      textColor: ink,
      clusterBkg: panel,
      clusterBorder: line,
      // The panel's own colour: most labelled arrows run inside a stage.
      edgeLabelBackground: panel,
      titleColor: faint,
      // sequence diagrams
      actorBkg: node,
      actorBorder: edge,
      actorTextColor: ink,
      signalColor: faint,
      signalTextColor: ink,
      noteBkgColor: panel,
      noteBorderColor: line,
      noteTextColor: ink,
      labelBoxBkgColor: panel,
    },
    themeCSS: `
      .node rect, .node polygon, .node circle, .node path { stroke-width: 1px; }
      .node rect { rx: 9px; ry: 9px; }
      .node .label, .nodeLabel, .node text { font-weight: 500; }
      .cluster rect { rx: 12px; ry: 12px; stroke-dasharray: 0; stroke-width: 1px; }
      .cluster .cluster-label text, .cluster-label .nodeLabel, .cluster text {
        fill: ${faint}; font-size: 10.5px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase;
      }
      .flowchart-link, .edgePath .path { stroke-width: 1.25px; }
      .marker, marker path { fill: ${faint}; stroke: ${faint}; }
      .edgeLabel, .edgeLabel text, .edgeLabel span { font-size: 11px; fill: ${faint}; color: ${faint}; }
      .node.data rect, .node path.basic { stroke: ${accent}; }
    `,
  }
}

function Svg({ svg, onOpen }: { svg: string; onOpen?: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.innerHTML = svg
  }, [svg])
  return (
    <div
      ref={ref}
      className={`diagram-svg${onOpen ? ' clickable' : ''}`}
      onClick={onOpen}
      title={onOpen ? 'Click to enlarge' : undefined}
    />
  )
}

async function download(svg: string, kind: 'svg' | 'png') {
  const name = `diagram-${new Date().toISOString().slice(0, 10)}.${kind}`
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  if (kind === 'svg') return save(svgBlob, name)

  const url = URL.createObjectURL(svgBlob)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    // Mermaid sets a max-width and no fixed size; the viewBox has the real one.
    const box = /viewBox="[\d.\-]+ [\d.\-]+ ([\d.]+) ([\d.]+)"/.exec(svg)
    const w = box ? Number(box[1]) : img.width || 800
    const h = box ? Number(box[2]) : img.height || 600
    const scale = 2
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(w * scale)
    canvas.height = Math.ceil(h * scale)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor || '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
    if (blob) save(blob, name)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function save(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

/**
 * Overrides for ReactMarkdown: a ```mermaid block becomes a drawn diagram.
 * Everything else is left as ReactMarkdown would draw it.
 */
export function mermaidComponents(opts: {
  live?: boolean
  onFix?: (error: string) => void
  onJumpPage?: (page: number) => void
} = {}) {
  return {
    pre({ children, node }: { children?: ReactNode; node?: unknown }) {
      const first = (node as { children?: { properties?: { className?: unknown } }[] })?.children?.[0]
      const cls = first?.properties?.className
      const drawn = Array.isArray(cls) && (cls.includes('language-mermaid') || cls.includes('language-diagram'))
      return drawn ? <>{children}</> : <pre>{children}</pre>
    },
    code({ className, children }: { className?: string; children?: ReactNode }) {
      if (className?.includes('language-diagram')) {
        return <FlowDiagram source={String(children ?? '')} live={opts.live} onFix={opts.onFix} onJumpPage={opts.onJumpPage} />
      }
      if (className?.includes('language-mermaid')) {
        return <Diagram code={String(children ?? '')} live={opts.live} onFix={opts.onFix} />
      }
      return <code className={className}>{children}</code>
    },
  }
}
