import { useEffect } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import { projectAt, projectPath, SECTIONS, sectionOf, STAGES, stageOf } from '../nav'
import { accentVar } from './Filing'
import Icon, { type IconName } from './Icon'
import type { Project } from '../types'
import { useStore } from '../store'
import { kindChip, kindLabel } from './ProjectKind'
import { StateChip } from './projectState'

/** The screen you last used in each step, per project. */
const LAST = 'workbench.stage.last'
const remembered = (pid: string, stage: string): string | undefined => {
  try {
    return (JSON.parse(localStorage.getItem(LAST) ?? '{}') as Record<string, string>)[`${pid}.${stage}`]
  } catch {
    return undefined
  }
}
const remember = (pid: string, stage: string, section: string) => {
  try {
    const all = JSON.parse(localStorage.getItem(LAST) ?? '{}') as Record<string, string>
    localStorage.setItem(LAST, JSON.stringify({ ...all, [`${pid}.${stage}`]: section }))
  } catch {
    /* not remembered */
  }
}

/** How much is behind each tab, in this project. */
const COUNT: Partial<Record<string, (p: Project) => number | undefined>> = {
  library: (p) => p.paper_count,
  notebook: (p) => p.thought_count,
  trajectory: (p) => p.step_count,
  studio: (p) => p.open_ideas,
}

/**
 * The top of every screen inside a project: whose screen this is, and every
 * other screen it has, one click away.
 *
 * The rail used to unfold the open project into its seven screens, which made
 * it a tree whose shape changed with every project you opened, and the level
 * you were at had to be read off the indentation. Here the project is the
 * heading and its screens are tabs under it — the shape every project tool
 * uses, so it needs no reading at all.
 */
export default function ProjectHeader({ project }: { project: Project }) {
  const { pathname } = useLocation()
  const current = sectionOf(projectAt(pathname)?.section ?? '').key
  // Settings is about the project, not a step of the work: no step lit.
  const config = current === 'settings'
  const stage = stageOf(current)
  useEffect(() => { if (!config) remember(project.id, stage.key, current) }, [project.id, stage.key, current, config])
  const parent = useStore((s) => (project.parent ? s.projects.find((q) => q.key === project.parent) : undefined))

  return (
    <header className="phead">
      {parent && (
        <NavLink className="pcard-parent" to={projectPath(parent)} title={`Open ${parent.name}`}>
          ↳ sub-project of {parent.name}
        </NavLink>
      )}
      <div className="phead-title">
        <span className="phead-dot" style={{ background: accentVar(project.accent) }} aria-hidden />
        <h1 className="phead-name">{project.name}</h1>
        {project.kind && <span className="chip dim" title={kindLabel(project.kind)}>{kindChip(project.kind)}</span>}
        <StateChip project={project} />
        {/* The Overview opens with the description; elsewhere it is a reminder. */}
        {project.description && current !== '' && (
          <span className="phead-desc" title={project.description}>
            {project.description}
          </span>
        )}
      </div>
      <nav className="phead-stages" aria-label={`${project.name} — steps of the work`}>
        {STAGES.map((st) => {
          // Each step opens where you last were in it.
          const last = remembered(project.id, st.key) ?? st.sections[0]
          return (
            <NavLink key={st.key} to={projectPath(project, last)}
              className={`phead-stage${!config && stage.key === st.key ? ' active' : ''}`}
              aria-current={!config && stage.key === st.key ? 'page' : undefined} title={st.hint} end>
              <Icon name={st.icon as IconName} size={14} />
              {st.label}
            </NavLink>
          )
        })}
        <NavLink to={projectPath(project, 'settings')} className={`phead-stage phead-config${config ? ' active' : ''}`}
          aria-current={config ? 'page' : undefined} title="Project settings: name, README, repo, Discover" end>
          <Icon name="settings" size={14} />
          Settings
        </NavLink>
      </nav>
      {!config && <nav className="phead-tabs" aria-label={`${stage.label} screens`}>
        {stage.sections.map((key) => {
          const x = SECTIONS.find((s) => s.key === key)!
          const n = COUNT[x.key]?.(project)
          return (
            <NavLink
              key={x.key}
              to={projectPath(project, x.key)}
              className={`phead-tab${current === x.key ? ' active' : ''}`}
              aria-current={current === x.key ? 'page' : undefined}
              title={x.hint}
              end
            >
              {x.label}
              {x.key === 'discuss' && <span className="beta-tag">beta</span>}
              {n !== undefined && n > 0 && <span className="phead-count">{n}</span>}
            </NavLink>
          )
        })}
      </nav>}
    </header>
  )
}
