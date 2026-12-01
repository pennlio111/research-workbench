import { api } from '../api'
import { useStore, withToast } from '../store'
import type { Project } from '../types'
import { useAnchored } from './Filing'

/** active | parked | done, all told (the server's `state`; the app's status
 *  as a fallback for an older answer). */
export const stateOf = (p: Pick<Project, 'status' | 'state'>): 'active' | 'parked' | 'done' =>
  p.state ?? (p.status === 'parked' || p.status === 'done' ? p.status : 'active')

export const STATE_WORD = { active: 'active', parked: 'paused', done: 'archived' } as const

/** Where a status comes from, said in a tooltip. */
export function stateWhy(p: Pick<Project, 'status' | 'state' | 'repo_status' | 'repo_state'>): string {
  const s = stateOf(p)
  return `${STATE_WORD[s]} (set in its Settings)${repoDisagrees(p) ? ` — its repo says “${p.repo_status}”` : ''}`
}

/** The repo's own word, when it says something other than the setting. */
export const repoDisagrees = (p: Pick<Project, 'status' | 'state' | 'repo_status' | 'repo_state'>) =>
  !!p.repo_state && p.repo_state !== stateOf(p)

/** A small status light: green active, amber paused, grey archived. */
export function StateLight({ p }: { p: Pick<Project, 'status' | 'state' | 'repo_status' | 'repo_state'> }) {
  const s = stateOf(p)
  return <span className={`state-light ${s}`} title={stateWhy(p)} aria-label={STATE_WORD[s]} />
}

const STATES = [
  { key: 'active', label: 'Active', hint: 'Work in hand' },
  { key: 'parked', label: 'Paused', hint: 'On hold: its own shelf in the rail, and Discover stops looking for it' },
  { key: 'done', label: 'Archived', hint: 'Done and put away — kept whole, folded out of the way' },
] as const

/** The status chip, which is also where it is changed: click for the choices. */
export function StateChip({ project }: { project: Project }) {
  const { open, at, anchor, pop, toggle, hide } = useAnchored<HTMLButtonElement>(220)
  const s = stateOf(project)
  const set = async (to: string) => {
    hide()
    if (to === s) return
    const word = STATE_WORD[to as keyof typeof STATE_WORD]
    if (await withToast(api.patchProject(project.id, { status: to }), `${project.name} is ${word} now`)) {
      await useStore.getState().reloadProjects()
    }
  }
  return (
    <>
      <button ref={anchor} className={`chip state-chip ${s}`} title={`${stateWhy(project)} — click to change`}
        aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
        <StateLight p={project} />{STATE_WORD[s]}
      </button>
      {open && at && (
        <div ref={pop} className="picker" style={{ left: at.left, top: at.top }} role="menu">
          <div className="picker-head micro">status</div>
          {STATES.map((o) => (
            <button key={o.key} className={`picker-row${o.key === s ? ' on' : ''}`} role="menuitemradio"
              aria-checked={o.key === s} onClick={() => void set(o.key)} title={o.hint}>
              <span className="tick"><span className={`state-light ${o.key}`} /></span>
              <span className="ellipsis">{o.label}</span>
              {o.key === s && <span className="count">✓</span>}
            </button>
          ))}
          {repoDisagrees(project) && (
            <div className="picker-foot tiny faint" style={{ display: 'block' }}>
              Its repo says “{project.repo_status}” — this setting is what counts.
            </div>
          )}
        </div>
      )}
    </>
  )
}
