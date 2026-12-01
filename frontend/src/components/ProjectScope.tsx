import { useEffect } from 'react'
import { Navigate, Outlet, useLocation, useNavigate, useParams } from 'react-router-dom'
import { findProject, projectPath } from '../nav'
import { useStore } from '../store'
import { Empty } from './ui'
import ProjectHeader from './ProjectHeader'

/**
 * Everything under /p/<key>: the project named in the address is the project.
 *
 * The store still keeps a `projectId`, because every view below reads it; this
 * is what keeps it in step with the URL. Until the two agree nothing renders —
 * one empty frame is better than a view loading the previous project's papers
 * and then swapping them out under you.
 */
export default function ProjectScope() {
  const { pid = '' } = useParams()
  const projects = useStore((s) => s.projects)
  const projectId = useStore((s) => s.projectId)
  const setProject = useStore((s) => s.setProject)
  const navigate = useNavigate()
  const project = findProject(projects, pid)

  useEffect(() => {
    if (project && project.id !== projectId) setProject(project.id)
  }, [project, projectId, setProject])

  if (!project) {
    return (
      <div className="view">
        <div className="view-body pad">
          <Empty
            glyph="◍"
            title="No such project"
            action={
              <button className="btn primary" onClick={() => navigate('/')}>
                Back to the portfolio
              </button>
            }
          >
            Nothing here is called <span className="mono">{pid}</span> — it may have been deleted or renamed.
          </Empty>
        </div>
      </div>
    )
  }
  if (project.id !== projectId) return null
  return (
    <>
      <ProjectHeader project={project} />
      <Outlet />
    </>
  )
}

/**
 * An old address, forwarded into the project you were last in.
 *
 * /library, /trajectory and the rest were written into suggestions, notes and
 * links all over the app before projects had addresses of their own. They keep
 * working: they mean "this screen, in the project I am in", which is what they
 * always meant. With no project at all there is nowhere to forward to, so they
 * land on the portfolio, which is where one gets made.
 */
export function ToProject({ section }: { section: string }) {
  const { projects, projectId } = useStore()
  const { search } = useLocation()
  const project = projects.find((p) => p.id === projectId)
  if (!project) return <Navigate to="/" replace />
  return <Navigate to={`${projectPath(project, section)}${search}`} replace />
}
