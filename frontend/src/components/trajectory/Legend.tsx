import { useState, type ReactNode } from 'react'
import { HUE } from './model'
import type { Level } from './TrajectoryMap'

const PREF = 'workbench.trajectory.legend'

const wasOpen = () => {
  try {
    return localStorage.getItem(PREF) !== 'closed'
  } catch {
    return true
  }
}

const Mark = ({ children }: { children: ReactNode }) => (
  <svg width="30" height="16" viewBox="0 0 30 16" aria-hidden>{children}</svg>
)
const Dot = ({ fill, r = 5.5 }: { fill: string; r?: number }) => <circle cx="15" cy="8" r={r} fill={fill} />
const Line = ({ stroke, width = 1.4, dash }: { stroke: string; width?: number; dash?: string }) => (
  <path d="M2,8H28" stroke={stroke} strokeWidth={width} strokeDasharray={dash} fill="none" />
)
const Card = ({ stripe, stroke = 'var(--ink-600)', width = 1, dash }: {
  stripe?: string
  stroke?: string
  width?: number
  dash?: string
}) => (
  <>
    <rect x="3" y="2" width="24" height="12" rx="3" fill="var(--ink-850)" stroke={stroke} strokeWidth={width} strokeDasharray={dash} />
    {stripe && <rect x="3" y="2" width="3.5" height="12" rx="1.5" fill={stripe} />}
  </>
)

/**
 * What the marks mean, at the distance they are being seen from.
 *
 * Colour is explained by the filters above the map; this is for what they do
 * not say — shape, size and line. A row is only here while something on the map
 * could be drawn that way.
 */
export default function Legend({ level, narrowed, crossed, planned = false }: {
  level: Level
  /** A filter has taken steps out, so links can skip some. */
  narrowed: boolean
  /** The step in hand amends, or depends on, others across the tree. */
  crossed: boolean
  /** Plans hang off the map: steps not taken yet. */
  planned?: boolean
}) {
  const [open, setOpen] = useState(wasOpen)
  const toggle = () => {
    setOpen(!open)
    try {
      localStorage.setItem(PREF, open ? 'closed' : 'open')
    } catch {
      /* a nicety, not worth failing over */
    }
  }

  const rows: [ReactNode, string][] = level === 'birdseye'
    ? [
      [<Dot fill={HUE.success} />, 'worked'],
      [<Dot fill={HUE.insight} />, 'insight'],
      [<Dot fill={HUE.open} />, 'neutral'],
      [<><circle cx="15" cy="8" r="5" fill="none" stroke={HUE.ruled} strokeWidth="1.8" /><path d="M12.6,8h4.8" stroke={HUE.ruled} strokeWidth="1.8" strokeLinecap="round" /></>, 'ruled out: the idea failed, and work went on from what it showed'],
      [<path d="M11,4l8,8m0,-8l-8,8" stroke={HUE.dead} strokeWidth="2.2" strokeLinecap="round" />, 'dead end: the idea failed and the line stopped'],
      [<circle cx="15" cy="8" r="5" fill="none" stroke={HUE.running} strokeWidth="1.8" />, 'running'],
      [<><circle cx="9" cy="8" r="5.5" fill={HUE.open} /><circle cx="22" cy="8" r="3.6" fill={HUE.open} /></>, 'large: reached a new state · small: did not'],
      [<><Dot fill={HUE.open} r={4} /><circle cx="15" cy="8" r="6.8" fill="none" stroke="var(--accent)" strokeWidth="1.6" /></>, 'where the project is now'],
    ]
    : [
      [<Card stripe={HUE.success} />, 'worked'],
      [<Card stripe={HUE.insight} />, 'insight'],
      [<Card stripe={HUE.open} />, 'neutral'],
      [<Card stripe={HUE.ruled} />, 'ruled out: failed, and work went on from it'],
      [<Card stripe={HUE.dead} />, 'dead end: failed, and the line stopped'],
      [<Card stripe={HUE.running} dash="3 2" />, 'running'],
      [<Card stroke="var(--accent)" width={2} />, 'where the project is now'],
      [<><circle cx="15" cy="8" r="7" fill="var(--ink-800)" stroke="var(--ink-500)" /><text x="15" y="11" fontSize="8" textAnchor="middle" fill="var(--paper-dim)">+9</text></>, 'steps folded inside; click to open'],
    ]
  rows.push([<Line stroke="var(--accent)" width={2.6} />, 'main line: how it got here'])
  rows.push([<Line stroke="var(--ink-500)" />, 'tried from there'])
  if (narrowed) rows.push([<Line stroke="var(--ink-500)" dash="4 3" />, 'steps in between are filtered out'])
  if (planned) {
    rows.push([level === 'birdseye'
      ? <circle cx="15" cy="8" r="5" fill="none" stroke={HUE.planned} strokeWidth="1.6" strokeDasharray="2 2" />
      : <Card stroke={HUE.planned} dash="3 2" />, 'planned: on the roadmap, not done yet'])
    rows.push([<Line stroke={HUE.planned} dash="5 3" />, 'planned next'])
  }
  if (crossed) rows.push([<Line stroke="var(--insight)" dash="2.5 2.5" />, 'uses, learned from or amends (named in the panel)'])

  return (
    <div className="tmap-legend">
      <button className="tmap-legend-head" aria-expanded={open} onClick={toggle}>
        {open ? '▾' : '▸'} Legend
      </button>
      {open && (
        <ul>
          {rows.map(([mark, label]) => (
            <li key={label}><Mark>{mark}</Mark>{label}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
