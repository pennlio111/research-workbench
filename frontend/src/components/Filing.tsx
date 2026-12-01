/**
 * Where a paper is filed, shown and changed in place.
 *
 * A paper's membership of a project has always been a many-to-many — the row
 * carries a relevance and a role, and a paper is allowed to matter to two
 * projects at once — but the library only ever drew one project at a time, from
 * the outside: you picked a project in the rail and got its papers. Nothing on a
 * row said where else that paper lived, or whether it lived anywhere. So a paper
 * filed in the wrong place looked exactly like a paper filed in the right one,
 * and the only way to find a misfiling was to already suspect it.
 *
 * Drawing the membership as chips turns the invisible thing into the ordinary
 * thing: filing is a property of the paper, sitting in a column beside its tags,
 * because that is what it is. And a chip you can see is a chip you can take off.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { api } from '../api'
import { useStore, withToast } from '../store'
import type { Filing, Paper, Project } from '../types'

/** The data palette, by name. A project's accent is chosen from it, so a chip
 *  can be the same colour as the project it names wherever it is drawn. */
export const HUES = ['yellow', 'green', 'cyan', 'magenta', 'orange', 'red', 'violet', 'lime']

export const accentVar = (accent: string) =>
  HUES.includes(accent) ? `var(--hl-${accent})` : 'var(--accent)'

/**
 * A panel hung off a control, positioned once and dismissed on anything that
 * would move it.
 *
 * Fixed rather than absolute: both the things that open one of these — the
 * working set, which scrolls sideways, and a table row, which scrolls
 * vertically — are scrolling boxes, and an absolutely positioned panel inside a
 * scrolling box is clipped by it. The cost is that the anchor's position has to
 * be measured at open time and cannot be tracked afterwards, so the panel
 * closes when the page moves rather than sliding away from what it belongs to.
 */
export function useAnchored<T extends HTMLElement>(width = 240) {
  const [open, setOpen] = useState(false)
  const [at, setAt] = useState<{ left: number; top: number } | null>(null)
  const anchor = useRef<T>(null)
  const pop = useRef<HTMLDivElement>(null)

  const show = () => {
    const r = anchor.current?.getBoundingClientRect()
    if (!r) return
    // Opening downward would run the panel off the bottom for rows near the
    // foot of a long list, and a menu you have to scroll the page to read is a
    // menu that closes itself on the way. Flip it above the anchor instead.
    const below = window.innerHeight - r.bottom
    const tall = 280
    setAt({
      left: Math.max(8, Math.min(r.left, window.innerWidth - width - 12)),
      top: below < tall && r.top > below ? Math.max(8, r.top - tall - 6) : r.bottom + 6,
    })
    setOpen(true)
  }

  const hide = () => setOpen(false)

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      const t = e.target as Node
      if (!pop.current?.contains(t) && !anchor.current?.contains(t)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const shut = () => setOpen(false)
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    window.addEventListener('resize', shut)
    window.addEventListener('scroll', shut, true)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', key)
      window.removeEventListener('resize', shut)
      window.removeEventListener('scroll', shut, true)
    }
  }, [open])

  return { open, at, anchor, pop, show, hide, toggle: () => (open ? hide() : show()) }
}

/** One project chip, in the project's own ink. */
export function ProjectChip({ f, onPick }: { f: Filing; onPick?: () => void }) {
  const core = f.relevance > 0
  return (
    <span
      className={`chip proj${core ? ' core' : ''}`}
      style={{ '--proj': accentVar(f.accent) } as CSSProperties}
      title={[
        `filed under ${f.name}`,
        f.role && `as ${f.role}`,
        core && `relevance ${f.relevance}/3`,
      ]
        .filter(Boolean)
        .join(' · ')}
      onClick={onPick}
    >
      {f.name}
    </span>
  )
}

/**
 * The filing cell: which projects this paper is in, and the way to change it.
 *
 * In a project's own list the current project is left off every chip. It is
 * true of all 38 rows and therefore tells you nothing about any of them; what
 * is worth a chip there is the *other* projects a paper also belongs to, which
 * is the fact the old library could not show at all.
 */
export default function FilingCell({
  paper,
  here,
  onChanged,
}: {
  paper: Paper
  /** The project whose list this is, "" when the list is the whole library. */
  here: string
  onChanged: () => void
}) {
  const projects = useStore((s) => s.projects)
  const filed = paper.projects ?? []
  const shown = here ? filed.filter((f) => f.id !== here) : filed
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(248)
  const [busy, setBusy] = useState('')

  const set = async (p: Project, wanted: boolean) => {
    setBusy(p.id)
    const ok = wanted
      ? await withToast(api.addToProject(p.id, [paper.id]), `Filed under ${p.name}`)
      : await withToast(api.removeFromProject(p.id, paper.id), `Taken out of ${p.name}`)
    setBusy('')
    if (ok === undefined) return // it failed, and said so; the chips stand as they were
    const s = useStore.getState()
    await Promise.all([s.reloadProjects(), s.reloadHealth()])
    // Every list showing this paper has just gone stale — this one, and the
    // rail's counts, and whatever else is scoped to a project.
    s.touchMembership()
    onChanged()
  }

  return (
    <>
      <button
        ref={anchor}
        className={`filing${open ? ' on' : ''}`}
        onClick={(e) => {
          e.stopPropagation()
          toggle()
        }}
        title="which projects this paper is filed under — click to change"
      >
        {shown.length === 0 ? (
          // A paper in no project at all is the one worth saying out loud: it
          // is in the library and in nobody's work, which is how papers get
          // captured and then lost. "only here" is the quieter case — filed,
          // just nowhere else.
          <span className={`chip ${filed.length === 0 ? 'unfiled' : 'dim'}`}
            title={filed.length === 0 ? 'In no project yet — click to file it under one' : 'Filed in this project only — click to file it under others too'}>
            {filed.length === 0 ? 'unfiled' : 'this project only'}
          </span>
        ) : (
          <>
            {shown.slice(0, 2).map((f) => (
              <ProjectChip key={f.id} f={f} />
            ))}
            {shown.length > 2 && (
              <span className="chip dim" title={shown.slice(2).map((f) => f.name).join(', ')}>
                +{shown.length - 2}
              </span>
            )}
          </>
        )}
      </button>

      {open && at && (
        <div
          ref={pop}
          className="picker"
          style={{ left: at.left, top: at.top }}
          role="menu"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="picker-head micro">filed under</div>
          {projects.length === 0 ? (
            <div className="picker-blank tiny dim">No projects yet.</div>
          ) : (
            projects.map((p) => {
              const on = filed.some((f) => f.id === p.id)
              return (
                <button
                  key={p.id}
                  className={`picker-row${on ? ' on' : ''}`}
                  role="menuitemcheckbox"
                  aria-checked={on}
                  disabled={busy !== ''}
                  onClick={() => void set(p, !on)}
                  title={on ? `take it out of ${p.name}` : `file it under ${p.name}`}
                >
                  <span className="tick" style={{ color: accentVar(p.accent) }}>
                    {busy === p.id ? '·' : on ? '✓' : ''}
                  </span>
                  <span className="ellipsis">{p.name}</span>
                  <span className="count">{p.paper_count ?? 0}</span>
                </button>
              )
            })
          )}
          <div className="picker-foot tiny faint" style={{ display: 'block' }}>
            Ticking files a copy; unticking takes it out. A paper can sit on more
            than one desk, and one in none stays in the library.
          </div>
          <button className="picker-row" role="menuitem" onClick={hide} style={{ marginTop: 2 }}>
            <span className="tick" />
            <span className="ellipsis dim">done</span>
          </button>
        </div>
      )}
    </>
  )
}
