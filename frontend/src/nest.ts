import type { Project } from './types'

/** Projects in list order with each sub-project right under its parent
 *  (research-log/1.2), and how deep it sits. A parent that is not in the list,
 *  or a loop, leaves the project at the top level: nothing is ever hidden. */
export function nestProjects(projects: Project[]): { p: Project; depth: number }[] {
  const byKey = new Map(projects.map((p) => [p.key, p]))
  const kids = new Map<string, Project[]>()
  const isRoot = (p: Project) => {
    const seen = new Set<string>([p.key])
    let up = p.parent ? byKey.get(p.parent) : undefined
    while (up) {
      if (seen.has(up.key)) return true // a loop: show it flat
      seen.add(up.key)
      up = up.parent ? byKey.get(up.parent) : undefined
    }
    return !p.parent || !byKey.has(p.parent)
  }
  for (const p of projects) {
    if (!isRoot(p)) kids.set(p.parent!, [...(kids.get(p.parent!) ?? []), p])
  }
  const out: { p: Project; depth: number }[] = []
  const placed = new Set<string>()
  const walk = (p: Project, depth: number) => {
    if (placed.has(p.key)) return
    placed.add(p.key)
    out.push({ p, depth })
    for (const k of kids.get(p.key) ?? []) walk(k, depth + 1)
  }
  for (const p of projects) if (isRoot(p)) walk(p, 0)
  for (const p of projects) walk(p, 0) // anything a loop kept out
  return out
}


/** Every project below `key`, however deep — what cannot become its parent. */
export function below(projects: Project[], key: string): Set<string> {
  const out = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const p of projects) {
      if (p.parent && (p.parent === key || out.has(p.parent)) && !out.has(p.key)) {
        out.add(p.key)
        grew = true
      }
    }
  }
  return out
}
