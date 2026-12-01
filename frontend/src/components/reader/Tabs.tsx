import { Fragment, useEffect, useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { closeTab, move, neighbour, previous, showTab, tabFor, togglePin, useDesk, useSplit, viewColor, type Tab, openSplit, windowsOf, useActiveView, zoneOf, pinnable } from '../../desk'
import { isTyping } from '../../keys'
import { accentVar } from '../Filing'
import { useStore } from '../../store'
import { shortTitle } from '../time'

const short = (t: string) => shortTitle(t, 28)

/** What kind of page a tab is, for its colour code: a paper, a note, home,
 *  the library, or one of a project's screens. */
const SECTION_KIND: Record<string, string> = {
  Overview: 'overview', Studio: 'studio', Trajectory: 'trajectory', Notebook: 'notebook', Library: 'library',
  'Papers map': 'map', 'Concept map': 'concepts', Discussion: 'studio',
}
const SECTION_GLYPH: Record<string, string> = {
  overview: '◍', studio: '◈', trajectory: '⌥', notebook: '✎', library: '≡', map: '⑂', concepts: '⬡',
}
export const tabKind = (t: Tab): string =>
  t.kind === 'project' ? SECTION_KIND[t.sub ?? ''] ?? 'overview'
    : t.kind === 'home' ? (t.sub === 'All papers' ? 'library' : t.sub ? 'global' : 'home')
    : t.kind

/**
 * The tabs, over every page — see desk.ts for what a tab is.
 *
 * The browser keeps Ctrl+Tab for itself, so the keys are on ⌥:
 *
 *   ⌥] / ⌥[   next / previous tab, round the end
 *   ⌥1 … ⌥9   that tab
 *   ⌥`        the tab you were on before this one
 */
export default function AppTabs({ hereKey }: { hereKey: string }) {
  const tabs = useDesk()
  const projects = useStore((s) => s.projects)
  const navigate = useNavigate()
  const [dragging, setDragging] = useState('')
  const split = useSplit()
  /** The window you are working in: what you open next replaces its page. */
  const activeView = useActiveView()
  const activeKey = split
    ? (activeView === 0 || activeView === null ? hereKey : tabFor(split.panes.find((p) => p.id === activeView)?.path ?? '').key)
    : hereKey
  /** Which window each tab is showing in: 1 the main page, 2… the others —
   *  as an editor shows which of its open tabs are on screen, and where. */
  const inView = new Map<string, number>()
  const alsoIn = new Map<string, number[]>()
  if (split) {
    const put = (key: string, n: number) => {
      if (inView.has(key)) alsoIn.set(key, [...(alsoIn.get(key) ?? []), n])
      else inView.set(key, n)
    }
    put(hereKey, 1)
    split.panes.forEach((p, i) => put(tabFor(p.path).key, i + 2))
  }
  // In zone order — Home, then projects, then papers and notes, each led by
  // its pinned tabs and otherwise in the order opened (desk.ts keeps it so).
  // Which window a tab is on screen in is shown by its colour, not its place.
  const shown = tabs

  const go = (t: Tab | null | undefined) => {
    if (!t) return
    if (!showTab(t, navigate)) useStore.getState().toast('Every window is pinned — unpin one (📌) to show this', 'err')
  }

  const shut = (key: string) => closeTab(key, navigate)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || isTyping(e.target)) return
      let to: Tab | null | undefined = null
      if (e.code === 'BracketRight') to = neighbour(hereKey, 1)
      else if (e.code === 'BracketLeft') to = neighbour(hereKey, -1)
      else if (e.code === 'Backquote') to = previous(hereKey)
      else if (/^Digit[1-9]$/.test(e.code)) to = shown[Number(e.code.slice(5)) - 1]
      else return
      // Claimed before the reader's own keys, which use [ and ] for bookmarks.
      e.preventDefault()
      e.stopPropagation()
      go(to)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hereKey, tabs, shown])

  // The tab in front is kept in view in its strip.
  useEffect(() => {
    document.querySelector('.app-tabs-box .app-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [hereKey, tabs.length])

  const renderTab = (t: Tab, i: number) => {
        const project = t.kind === 'project'
          ? projects.find((p) => p.key === t.key.slice(8) || p.id === t.key.slice(8))
          : undefined
        return (
          <Fragment key={t.key}>
          <div
            role="tab"
            aria-selected={t.key === hereKey}
            className={`app-tab ${t.kind} k-${tabKind(t)}${t.key === hereKey ? ' on' : ''}${split && t.key === activeKey ? ' act' : ''}${inView.has(t.key) ? ' in-view' : ''}${t.pinned ? ' pinned' : ''}${dragging === t.key ? ' dragging' : ''}`}
            draggable={t.kind !== 'home'}
            onDragStart={(e) => {
              setDragging(t.key)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragEnd={() => setDragging('')}
            onDragOver={(e) => dragging && e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              if (dragging) move(dragging, tabs.findIndex((x) => x.key === t.key))
              setDragging('')
            }}
            onClick={(e) => {
              // ⌘-click (Ctrl-click): this tab in a window beside the one in
              // front — two different papers side by side. Already on screen,
              // it is pointed at instead.
              if ((e.metaKey || e.ctrlKey) && t.key !== hereKey && !windowsOf(t.key).length) {
                openSplit(t.path, t.title, undefined, true)
                return
              }
              go(t)
            }}
            onAuxClick={(e) => e.button === 1 && t.kind !== 'home' && shut(t.key)}
            title={`${t.title}${t.sub ? ` · ${t.sub}` : ''}${inView.has(t.key) ? ` — on screen in window ${[inView.get(t.key), ...(alsoIn.get(t.key) ?? [])].join(' and ')}` : ''}${i < 9 ? `  (⌥${i + 1})` : ''}${t.key !== hereKey ? ' · ⌘-click: open beside' : ''}`}
            style={inView.has(t.key) ? ({ '--view': viewColor(inView.get(t.key)!) } as CSSProperties) : undefined}
          >
            {t.kind === 'home' && <span className="app-tab-glyph" aria-hidden>⌂</span>}
            {t.kind === 'paper' && <span className="app-tab-glyph" aria-hidden>❏</span>}
            {t.kind === 'note' && <span className="app-tab-glyph" aria-hidden>✎</span>}
            {t.kind === 'project' && (
              <span className="rail-dot" style={{ background: project ? accentVar(project.accent) : 'var(--ink-500)' }} aria-hidden />
            )}
            {t.kind === 'project' && <span className="app-tab-glyph" aria-hidden>{SECTION_GLYPH[tabKind(t)] ?? '◍'}</span>}
            {(alsoIn.get(t.key) ?? []).map((n) => (
              <span key={n} className="app-tab-also" style={{ background: viewColor(n) }} title={`also in window ${n}`} aria-hidden />
            ))}
            <span className="app-tab-name">{t.kind === 'paper' || t.kind === 'note' ? short(t.title) : t.title}</span>
            {t.sub && <span className="app-tab-sub">{t.sub}</span>}

            {t.kind !== 'home' && <>
            {pinnable(t) && <button
              className={`app-tab-pin${t.pinned ? ' on' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                togglePin(t.key)
              }}
              aria-pressed={!!t.pinned}
              aria-label={t.pinned ? `Unpin ${t.title}` : `Pin ${t.title}`}
              title={t.pinned
                ? 'Pinned: kept in the bar, and its window keeps it — pages found elsewhere open in another window. Click to unpin.'
                : 'Pin: keep it in the bar, and lock its window so nothing found elsewhere replaces it'}
            >
              📌
            </button>}
            <button
              className="app-tab-x"
              onClick={(e) => {
                e.stopPropagation()
                shut(t.key)
              }}
              aria-label={`Close ${t.title}`}
              title="Close (middle-click works too)"
            >
              ×
            </button>
            </>}
          </div>
          </Fragment>
        )
  }

  // One tab is still a tab: shown, so it can be closed like any other.
  if (!tabs.length) return null
  return (
    <div className="app-tabs" role="tablist" aria-label="Open tabs"
      title="⌥] next tab · ⌥[ previous · ⌥1–9 a tab · ⌥` the one before">
      {/* Each zone is its own strip: Home stays put, and projects and
          papers & notes each scroll sideways when they hold more than fits.
          An empty zone takes no room, and has no divider. */}
      {[0, 1, 2].map((z) => {
        const list = shown.filter((t) => zoneOf(t) === z)
        if (!list.length) return null
        return (
          <Fragment key={z}>
            {shown.some((t) => zoneOf(t) < z) && <span className="app-tabs-zone" aria-hidden />}
            <div className={`app-tabs-box z${z}`} onWheel={(e) => {
              // A mouse wheel scrolls the strip sideways.
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY
            }}>
              {list.map((t) => renderTab(t, shown.indexOf(t)))}
            </div>
          </Fragment>
        )
      })}
    </div>
  )
}
