/**
 * Line icons for the app's chrome.
 *
 * One stroke weight, one 16px grid, drawn in `currentColor` so an icon takes
 * whatever colour the control it sits in is wearing — dim at rest, ink when
 * active. Unicode glyphs did this job before and each font drew them at a
 * different size and weight, which is most of why the rail looked unsure of
 * itself.
 */
const PATHS: Record<string, string> = {
  home: 'M2.5 7.2 8 2.8l5.5 4.4V13a.7.7 0 0 1-.7.7H9.6V10H6.4v3.7H3.2a.7.7 0 0 1-.7-.7z',
  papers: 'M4 2.5h5.5L12.5 5.5V13a.6.6 0 0 1-.6.6H4a.6.6 0 0 1-.6-.6V3.1a.6.6 0 0 1 .6-.6zM9.3 2.6V5.7h3.1M5.6 8.2h4.8M5.6 10.6h4.8',
  search: 'M7 11.8A4.8 4.8 0 1 0 7 2.2a4.8 4.8 0 0 0 0 9.6zM10.5 10.5l3.2 3.2',
  activity: 'M8 13.8A5.8 5.8 0 1 0 8 2.2a5.8 5.8 0 0 0 0 11.6zM8 4.8V8l2.2 1.6',
  jobs: 'M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4M3.6 3.6l1.7 1.7M10.7 10.7l1.7 1.7M3.6 12.4l1.7-1.7M10.7 5.3l1.7-1.7',
  settings:
    'M8 10.1a2.1 2.1 0 1 0 0-4.2 2.1 2.1 0 0 0 0 4.2zM13 8.8l1.2.9-1.3 2.3-1.5-.5a4.6 4.6 0 0 1-1.3.8L9.9 14H7.3L7 12.3a4.6 4.6 0 0 1-1.3-.8l-1.5.5-1.3-2.3 1.2-.9a4.6 4.6 0 0 1 0-1.6L2.9 6.3l1.3-2.3 1.5.5A4.6 4.6 0 0 1 7 3.7L7.3 2h2.6l.3 1.7a4.6 4.6 0 0 1 1.3.8l1.5-.5 1.3 2.3-1.2.9a4.6 4.6 0 0 1 0 1.6z',
  plus: 'M8 3v10M3 8h10',
  back: 'M10 3.5 5.5 8l4.5 4.5',
  fwd: 'M6 3.5 10.5 8 6 12.5',
  chevron: 'M6 4l4 4-4 4',
  sun: 'M8 10.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6zM8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  moon: 'M13.3 9.6A5.6 5.6 0 0 1 6.4 2.7a5.6 5.6 0 1 0 6.9 6.9z',
  bell: 'M4 11V7a4 4 0 0 1 8 0v4l1.2 1.5H2.8L4 11zM6.5 14.2h3',
  folder: 'M2 4.2c0-.4.3-.7.7-.7h3.4l1.4 1.6h5.8c.4 0 .7.3.7.7v6.9c0 .4-.3.7-.7.7H2.7a.7.7 0 0 1-.7-.7z',
  overview: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z',
  map: 'M4 5a1.6 1.6 0 1 0 0-3.2A1.6 1.6 0 0 0 4 5zM12 7.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM5.5 14.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM5.3 4.2l5.2 1.4M10.8 7.2 6.6 11.4M4.3 5l.9 6',
  concepts: 'M8 1.8 13.4 5v6L8 14.2 2.6 11V5zM8 1.8V8m0 0 5.4-3M8 8l-5.4-3M8 8v6.2',
  notebook: 'M3.5 2.5h8.2c.4 0 .8.4.8.8v9.4c0 .4-.4.8-.8.8H3.5zM5.8 2.5v11M8 5.5h2.6M8 7.8h2.6',
  trajectory: 'M8 2v3.5m0 0L4.5 9M8 5.5 11.5 9M4.5 9v4.5M11.5 9v4.5M8 3.4a1.4 1.4 0 1 0 0-.01',
  log: 'M5.5 4h8M5.5 8h8M5.5 12h8M2.6 4h.1M2.6 8h.1M2.6 12h.1',
  studio: 'M8 2l1.5 3.9L13.5 7.5 9.5 9.1 8 13 6.5 9.1 2.5 7.5l4-1.6z',
  menu: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11',
  split: 'M2 3.5h12v9H2zM8 3.5v9',
  bookmark: 'M4.5 2.5h7v11L8 10.6l-3.5 2.9z',
  discuss: 'M2.5 3.5h7.5v5H6l-2.5 2v-2h-1zM12 6.5h1.5v5H13v1.8l-2.2-1.8H8v-1.5',
  capture: 'M8 3v10M3 8h10',
  external: 'M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v3.3c0 .4-.3.7-.7.7H3.2a.7.7 0 0 1-.7-.7V4.7c0-.4.3-.7.7-.7h3.3',
}

export type IconName = keyof typeof PATHS

export default function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={`icon${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
