import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode,
} from 'react'
import { downloadPng, downloadSvg } from './svgExport'

export interface Viewport {
  x: number
  y: number
  k: number
}

export interface GraphHandle {
  fit: () => void
  /** `smooth` eases the camera there instead of cutting — for a step through
   *  a route, where the movement itself is the information. */
  centerOn: (x: number, y: number, k?: number, smooth?: boolean) => void
  viewport: () => Viewport
}

interface Props {
  /** Content extent in graph coordinates. */
  width: number
  height: number
  padding?: number
  minZoom?: number
  maxZoom?: number
  children: ReactNode
  onBackgroundClick?: () => void
  legend?: ReactNode
  /** Re-fit whenever this changes — used to refit on data reload. */
  fitKey?: string | number
  /**
   * 'contain' shows the whole graph — right for wide, shallow maps.
   * 'width'   fits horizontally and lets the page scroll down — right for a
   *           deep spine, where containing it would shrink every node to a
   *           smear.
   */
  fitMode?: 'contain' | 'width'
  /** Reports the zoom level, so a view can vary how much detail it draws. */
  onZoom?: (k: number) => void
  /** Base filename for diagram export. Omit to hide the export controls. */
  exportName?: string
}

/**
 * Pan/zoom surface for the layered graphs.
 *
 * The layout itself is computed server-side and is deterministic, so this only
 * has to move a camera over a fixed picture — no simulation, no jitter.
 */
const GraphCanvas = forwardRef<GraphHandle, Props>(function GraphCanvas(
  { width, height, padding = 90, minZoom = 0.08, maxZoom = 3, children, onBackgroundClick, legend, fitKey, fitMode = 'contain', onZoom, exportName },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const [vp, setVp] = useState<Viewport>({ x: 0, y: 0, k: 1 })
  const [dragging, setDragging] = useState(false)
  const [gliding, setGliding] = useState(false)
  const glideTimer = useRef(0)
  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null)
  /** Set when a gesture panned, so its trailing click is not treated as a tap. */
  const swallowClick = useRef(false)
  /**
   * Once the reader has moved the camera, the camera is theirs. Auto-fit only
   * resumes when the graph itself changes (a new fitKey) — otherwise a layout
   * recomputed underneath them yanks the view back and zooming feels broken.
   */
  const adjusted = useRef(false)

  const fit = useCallback(() => {
    const el = wrapRef.current
    if (!el || width <= 0 || height <= 0) return
    const cw = el.clientWidth
    const ch = el.clientHeight
    const raw =
      fitMode === 'width'
        ? cw / (width + padding * 2)
        : Math.min(cw / (width + padding * 2), ch / (height + padding * 2))
    // Never magnify past 1:1 on a fit — a two-node graph blown up to 300% reads
    // as a bug, not as helpfulness.
    const k = Math.max(minZoom, Math.min(maxZoom, raw, 1))
    setVp({
      k,
      x: (cw - width * k) / 2,
      y: fitMode === 'width' ? padding * k : (ch - height * k) / 2,
    })
  }, [width, height, padding, minZoom, maxZoom, fitMode])

  useImperativeHandle(ref, () => ({
    fit: () => {
      adjusted.current = false
      fit()
    },
    centerOn: (gx, gy, k, smooth) => {
      const el = wrapRef.current
      if (!el) return
      /* Only when asked. A camera that eases into place makes a step through a
         route legible — you see *where* you went, not just that the picture
         changed — but the same easing on a drag would feel like lag. */
      if (smooth) {
        adjusted.current = true
        setGliding(true)
        window.clearTimeout(glideTimer.current)
        glideTimer.current = window.setTimeout(() => setGliding(false), 460)
      }
      setVp((prev) => {
        const nk = k ?? prev.k
        return { k: nk, x: el.clientWidth / 2 - gx * nk, y: el.clientHeight / 2 - gy * nk }
      })
    },
    viewport: () => vp,
  }))

  // A new graph deserves a fresh fit; a re-laid-out old one does not.
  useEffect(() => {
    adjusted.current = false
    fit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey])

  useEffect(() => {
    onZoom?.(vp.k)
  }, [vp.k, onZoom])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    // The pane's size, not the window's: a panel opening beside it, or a toolbar
    // wrapping to a second row, changes one and not the other.
    const seen = new ResizeObserver(() => {
      if (!adjusted.current) fit()
    })
    seen.observe(el)
    return () => seen.disconnect()
  }, [fit])

  // Non-passive wheel listener: the browser default is page zoom, which is wrong here.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      adjusted.current = true
      const rect = el.getBoundingClientRect()
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      setVp((prev) => {
        const factor = Math.exp(-e.deltaY * 0.0016)
        const k = Math.max(minZoom, Math.min(maxZoom, prev.k * factor))
        const scale = k / prev.k
        return { k, x: px - (px - prev.x) * scale, y: py - (py - prev.y) * scale }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [minZoom, maxZoom])

  /**
   * Panning without stealing clicks.
   *
   * The obvious implementation — setPointerCapture on the canvas — silently
   * breaks every control drawn inside the graph: once the canvas has captured
   * the pointer, the browser dispatches the resulting `click` to the canvas
   * rather than to the card that was pressed, so nodes simply stop responding.
   * (Synthetic clicks bypass capture, so this passes automated testing and
   * fails under a real mouse, which is the worst way for it to fail.)
   *
   * Tracking the gesture on `window` instead keeps dragging working past the
   * canvas edge while leaving normal click delivery completely alone. A gesture
   * that actually moved swallows its trailing click; a still one does not.
   */
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const start = { x: e.clientX, y: e.clientY, ox: vp.x, oy: vp.y, moved: false }
    drag.current = start

    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x
      const dy = ev.clientY - start.y
      // A few pixels of slop, so a click with an unsteady hand is still a click.
      if (!start.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
      if (!start.moved) {
        start.moved = true
        adjusted.current = true
        setDragging(true)
      }
      setVp((prev) => ({ ...prev, x: start.ox + dx, y: start.oy + dy }))
    }

    const up = () => {
      window.removeEventListener('pointermove', move)
      swallowClick.current = start.moved
      drag.current = null
      setDragging(false)
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, { once: true })
    window.addEventListener('pointercancel', up, { once: true })
  }

  const zoomBy = (factor: number) => {
    const el = wrapRef.current
    if (!el) return
    adjusted.current = true
    const px = el.clientWidth / 2
    const py = el.clientHeight / 2
    setVp((prev) => {
      const k = Math.max(minZoom, Math.min(maxZoom, prev.k * factor))
      const scale = k / prev.k
      return { k, x: px - (px - prev.x) * scale, y: py - (py - prev.y) * scale }
    })
  }

  return (
    <div className="graph-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className={`graph-svg${dragging ? ' dragging' : ''}`}
        onPointerDown={onPointerDown}
        onClickCapture={(e) => {
          if (swallowClick.current) {
            swallowClick.current = false
            e.stopPropagation()
            e.preventDefault()
          }
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) onBackgroundClick?.()
        }}
      >
        <g className={`graph-pan${gliding ? ' gliding' : ''}`}
           transform={`translate(${vp.x},${vp.y}) scale(${vp.k})`}>
          {children}
        </g>
      </svg>

      <div className="graph-controls">
        <button className="btn tiny" onClick={() => zoomBy(1.3)} title="Zoom in" aria-label="Zoom in">
          +
        </button>
        <button className="btn tiny" onClick={() => zoomBy(1 / 1.3)} title="Zoom out" aria-label="Zoom out">
          −
        </button>
        <button
          className="btn tiny"
          onClick={() => {
            adjusted.current = false
            fit()
          }}
          title="Fit to view"
        >
          fit
        </button>
        <span className="chip dim" style={{ justifyContent: 'center' }}>
          {Math.round(vp.k * 100)}%
        </span>

        {exportName && (
          <>
            <button
              className="btn tiny"
              title="Download the whole map as SVG"
              onClick={() => {
                if (svgRef.current) {
                  downloadSvg({ svg: svgRef.current, width, height, filename: exportName })
                }
              }}
            >
              svg
            </button>
            <button
              className="btn tiny"
              title="Download the whole map as a 2× PNG"
              onClick={() => {
                if (svgRef.current) {
                  void downloadPng({ svg: svgRef.current, width, height, filename: exportName })
                }
              }}
            >
              png
            </button>
          </>
        )}
      </div>

      {legend && <div className="graph-legend">{legend}</div>}
    </div>
  )
})

export default GraphCanvas

/** Orthogonal connector: vertical drop at the midpoint, so parallel advance
 *  chains stay readable instead of turning into a hairball of diagonals. */
export function elbow(x1: number, y1: number, x2: number, y2: number): string {
  const mx = x1 + (x2 - x1) / 2
  const r = Math.min(12, Math.abs(y2 - y1) / 2, Math.abs(x2 - x1) / 2)
  if (Math.abs(y2 - y1) < 1) return `M${x1},${y1} L${x2},${y2}`
  const dir = y2 > y1 ? 1 : -1
  return [
    `M${x1},${y1}`,
    `L${mx - r},${y1}`,
    `Q${mx},${y1} ${mx},${y1 + r * dir}`,
    `L${mx},${y2 - r * dir}`,
    `Q${mx},${y2} ${mx + r},${y2}`,
    `L${x2},${y2}`,
  ].join(' ')
}
