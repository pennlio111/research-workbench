import type { Tool } from './tools'

/**
 * What has a face here: every tool in the tray, plus underline and strike.
 *
 * Those two stopped being tools when the tray was cut down — the selection bar
 * is the only place either is offered, which is the only place either is
 * wanted — but they are still buttons and still need drawing.
 */
export type IconName = Tool | 'underline' | 'strike'

/** 16px line icons for the pen tray. Geometric and stroke-only, so they sit in
 *  the same visual register as the rest of the chrome. */
const PATHS: Record<IconName, { d: string; extra?: string; dash?: string }[]> = {
  select: [{ d: 'M6 3h4M8 3v10M6 13h4' }],
  highlight: [{ d: 'M10.2 2.4l3.4 3.4-6.1 6.1H4.1V8.5z' }, { d: 'M2.5 14.5h11', extra: 'thick' }],
  // An A in a box: the letter says what it puts on the page, the box says it
  // is a box. Drawn rather than typeset so it keeps the same 1.35px stroke as
  // its neighbours — a glyph here would read as text that had escaped.
  text: [{ d: 'M2.4 2.9h11.2v10.2H2.4z' }, { d: 'M5.7 10.6L8 5.4l2.3 5.2' }, { d: 'M6.5 8.9h3' }],
  ink: [{ d: 'M11.1 2.3l2.6 2.6-8.4 8.4-3.4.8.8-3.4z' }, { d: 'M9.4 4l2.6 2.6' }],
  underline: [{ d: 'M4.6 2.6v4.6a3.4 3.4 0 006.8 0V2.6' }, { d: 'M3.6 13.4h8.8' }],
  strike: [{ d: 'M4.6 2.6v4.6a3.4 3.4 0 006.8 0V2.6' }, { d: 'M2.4 8.2h11.2' }],
  eraser: [{ d: 'M7.4 3.4l5.2 5.2-3.4 3.4H4.6L2.4 9.8z' }, { d: 'M6.5 13h7' }],
  box: [{ d: 'M2.6 3.6h10.8v8.8H2.6z', dash: '2.4 2' }],
  // Crop marks: the same rectangle as the region tool, drawn as the gesture
  // that lifts something out rather than the one that rings it.
  snip: [{ d: 'M5.4 1.9v8.7h8.7' }, { d: 'M1.9 5.4h8.7v8.7' }],
}

export default function ToolIcon({ tool }: { tool: IconName }) {
  return (
    <svg className="tool-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      {PATHS[tool].map((p, i) => (
        <path
          key={i}
          d={p.d}
          fill="none"
          stroke="currentColor"
          strokeWidth={p.extra === 'thick' ? 2.2 : p.extra === 'dot' ? 2.4 : 1.35}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={p.dash}
        />
      ))}
    </svg>
  )
}
