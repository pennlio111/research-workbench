import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { setActiveView, useActiveView, viewColor, closePane, closeAllPanes, deskTabs, movePane, patchPane, setSplitDir, tabFor, type Pane, type SplitDir } from '../desk'

const GLYPH: Record<string, string> = { paper: '📄', note: '✎', project: '◆', home: '⌂' }

/**
 * One more window beside the main page: a header — what it is, ⇆ / ⇅ to lay
 * the windows side by side or stacked, ⇄ to swap it with the main page, ↗ to
 * make it the main page, ✕ — and the page itself, bare, in a frame. Following
 * a link inside it stays inside it.
 */
export function SplitPane({ pane, dir, index, last }: { pane: Pane; dir: SplitDir; index: number; last: boolean }) {
  const navigate = useNavigate()
  const location = useLocation()
  const activeView = useActiveView()
  const frame = useRef<HTMLIFrameElement>(null)
  // The address it was opened on; links followed inside move the frame itself.
  const at = (path: string) => `#${path}${path.includes('?') ? '&' : '?'}bare=1`
  const [src, setSrc] = useState(() => at(pane.path))
  const [gen, setGen] = useState(0)
  /** The page its frame is showing. A different one set from outside — a
   *  swap with another window — is loaded afresh; one the frame went to by a
   *  link is already there. */
  const known = useRef(pane.path)
  useEffect(() => {
    if (pane.path === known.current) return
    known.current = pane.path
    setSrc(at(pane.path))
    setGen((g) => g + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.path])

  useEffect(() => {
    const f = frame.current
    if (!f) return
    let w: Window | null = null
    const onHash = () => {
      const h = (w?.location.hash ?? '').replace(/^#/, '')
      const path = h.replace(/([?&])bare=1(&|$)/, (_m, a, b) => (b ? a : '')).replace(/[?&]$/, '')
      if (path && path !== known.current) {
        known.current = path
        const t = w?.document.title ?? ''
        patchPane(pane.id, { path, kind: tabFor(path).kind, ...(t && !/^Research Workbench$/.test(t) ? { title: t } : {}) })
      }
    }
    // A click anywhere in it makes it the active window.
    const touch = () => setActiveView(pane.id)
    // ⌘K inside this window: the search opens over the app, and what you pick
    // fills this window (it is made the active one first).
    const findKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k') return
      e.preventDefault()
      e.stopPropagation()
      setActiveView(pane.id)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: e.metaKey, ctrlKey: e.ctrlKey, bubbles: true }))
    }
    const attach = () => {
      try {
        w = f.contentWindow
        w?.addEventListener('hashchange', onHash)
        w?.addEventListener('pointerdown', touch, true)
        w?.addEventListener('keydown', findKey, true)
      } catch {
        /* not ours to listen to */
      }
    }
    f.addEventListener('load', attach)
    attach()
    return () => {
      f.removeEventListener('load', attach)
      try {
        w?.removeEventListener('hashchange', onHash)
        w?.removeEventListener('pointerdown', touch, true)
        w?.removeEventListener('keydown', findKey, true)
      } catch {
        /* gone */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen])

  // Its colour goes into the page it shows, so the page's own header wears it
  // (the frame is another document; the colour is handed in on every load).
  const color = viewColor(index + 2)
  const isActive = activeView === pane.id
  useEffect(() => {
    const f = frame.current
    if (!f) return
    const paint = () => {
      try {
        const root = f.contentDocument?.documentElement
        root?.style.setProperty('--view', color)
        root?.classList.add('in-view')
        root?.classList.toggle('view-active', isActive)
      } catch {
        /* not ours */
      }
    }
    paint()
    f.addEventListener('load', paint)
    return () => f.removeEventListener('load', paint)
  }, [color, gen, isActive])

  // Pointed at from its tab: flash, so it can be found among the windows.
  const [flash, setFlash] = useState(false)
  useEffect(() => {
    let off: number | undefined
    const on = (e: Event) => {
      if ((e as CustomEvent).detail !== pane.id) return
      setFlash(true)
      window.clearTimeout(off)
      off = window.setTimeout(() => setFlash(false), 1100)
    }
    window.addEventListener('wb-flash-pane', on)
    return () => {
      window.clearTimeout(off)
      window.removeEventListener('wb-flash-pane', on)
    }
  }, [pane.id])

  const here = location.pathname + location.search
  const hereTitle = deskTabs().find((t) => t.key === tabFor(location.pathname).key)?.title ?? 'Page'

  return (
    <>
      {/* The window's controls live in the gap beside it, not in a bar over it:
          a bar pushed its page down and said its title twice, so no two
          windows' headers lined up. Now every window starts at the same line
          and shows its own page's header, once. */}
      <WindowRail n={index + 2} active={activeView === pane.id}
        onToggle={() => setActiveView(activeView === pane.id ? null : pane.id)} title={pane.title} kind={pane.kind} dir={dir} last={last}
        onLeft={() => {
          // Into first place: it trades with window 1, the page the address holds.
          if (index > 0) return movePane(pane.id, -1)
          const to = pane.path
          patchPane(pane.id, { path: here, title: hereTitle, kind: tabFor(here).kind })
          navigate(to)
        }}
        onRight={last ? undefined : () => movePane(pane.id, 1)}
        onClose={() => closePane(pane.id)}
        onOnly={() => {
          // This window becomes the only one: its page moves into window 1.
          const to = pane.path
          closeAllPanes()
          navigate(to)
        }} />
      <section className={`split-pane${flash ? ' flash' : ''}${activeView === pane.id ? ' active' : ''}`}
        onPointerDownCapture={() => setActiveView(pane.id)} style={{ '--view': viewColor(index + 2) } as CSSProperties}>
        <iframe key={gen} ref={frame} className="split-frame" title={pane.title} src={src} />
      </section>
    </>
  )
}

/**
 * A window's strip, the same for every window — 1 (the page the address holds)
 * and each one beside it: its number, ← → to move it, ⇅/⇆ to stack or set side
 * by side, ✕ to close it. No window is the "main" one; they are 1, 2, 3.
 */
export function WindowRail({ n, title, kind, dir, last, active = false, onToggle, onLeft, onRight, onClose, onOnly }: {
  n: number; title: string; kind: string; dir: SplitDir; last?: boolean
  /** The active window: a tab clicked now is shown in it. */
  active?: boolean; onToggle?: () => void
  onLeft?: () => void; onRight?: () => void
  /** Take this window out of the view; its tab stays in the bar. The
   *  windows after it move up a place. */
  onClose: () => void
  /** Leave the multi-view with only this window showing. */
  onOnly: () => void
}) {
  void last
  const back = dir === 'row' ? '←' : '↑'
  const fwd = dir === 'row' ? '→' : '↓'
  return (
    <div className={`pane-rail ${dir}${active ? ' active' : ''}`} role="toolbar" aria-label={`Window ${n}: ${title}`}
      style={{ '--view': viewColor(n) } as CSSProperties}>
      <button className="pane-rail-glyph" onClick={onToggle}
        title={active ? `Window ${n} is active — a tab you click shows here. Click to make none active (a tab then opens a new window).` : `Make window ${n} active — a tab you click will show here`}>
        {GLYPH[kind] ?? '▢'}
      </button>
      {/* First, where they are seen: a rail as tall as the window put them
          below the fold of a long page. */}
      <button className="pane-btn close" title={`Take ${title} out of the view — its tab stays in the bar${n === 1 ? '; window 2 moves into its place' : ''}`}
        aria-label={`Close window ${n}, keep its tab`} onClick={onClose}>✕</button>
      <button className="pane-btn" title={`One window again: keep only ${title} — the others' tabs stay in the bar`}
        aria-label={`Keep only window ${n}`} onClick={onOnly}>▣</button>
      {onLeft && <button className="pane-btn" title={`Move window ${n} ${dir === 'row' ? 'left' : 'up'}`} onClick={onLeft}>{back}</button>}
      {onRight && <button className="pane-btn" title={`Move window ${n} ${dir === 'row' ? 'right' : 'down'}`} onClick={onRight}>{fwd}</button>}
      <button className="pane-btn" title={dir === 'row' ? 'Stack the windows, one above the other' : 'Side by side'}
        onClick={() => setSplitDir(dir === 'row' ? 'col' : 'row')}>{dir === 'row' ? '⇅' : '⇆'}</button>
    </div>
  )
}
