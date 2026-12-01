import React, { Suspense, lazy } from 'react'
import ReactDOM from 'react-dom/client'
import { createHashRouter, Navigate, RouterProvider, useLocation } from 'react-router-dom'

import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource-variable/inter'
import '@fontsource-variable/shantell-sans'
// Chinese in the same hand: Shantell has no CJK, so these characters fall
// through to WenKai, a handwritten kai face (loaded per character range).
import 'lxgw-wenkai-screen-webfont/lxgwwenkaiscreen.css'
import '@fontsource/ibm-plex-serif/400.css'
import '@fontsource/ibm-plex-serif/600.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/shell.css'
import './styles/notebook.css'
import './styles/trajectory.css'
import './styles/controls.css'
import './styles/studio.css'
import './styles/overview.css'
import './styles/roadmap.css'
import './styles/touch.css'

import ErrorBoundary, { RouteError, lazyView, buildIsCurrent } from './components/ErrorBoundary'
import Gate from './components/Lock'
import { trackKeyboard } from './viewport'
import { installTextHomeEnd } from './keys'
import Shell from './components/Shell'
import BareShell from './components/BareShell'
import ProjectScope, { ToProject } from './components/ProjectScope'
import Dashboard from './views/Dashboard'
import ProjectView from './views/Project'
import Library from './views/Library'
import Authors from './views/Authors'
import SearchView from './views/Search'
import NotFound from './views/NotFound'
import PapersMap from './views/PapersMap'
import ConceptMap from './views/ConceptMap'
import ConceptBank from './views/ConceptBank'
import DiscoverPage from './views/DiscoverPage'
import RoadmapView from './views/Roadmap'
import TrajectoryView from './views/Trajectory'
import Studio from './views/Studio'
import Discuss from './views/Discuss'
import Activity from './views/Activity'
import Notebook from './views/Notebook'
import NotesShelf from './views/NotesShelf'
import ProjectConfig from './views/ProjectConfig'
import Settings from './views/Settings'

/** An address that moved, with whatever was asked of it. */
function Forward({ to }: { to: string }) {
  return <Navigate to={to + useLocation().search} replace />
}

// The reader pulls in PDF.js and its worker — a megabyte that no other view
// needs. Splitting it here keeps the library and the maps loading instantly.
// `lazyView` heals the case where this tab predates the current build: the
// chunk it asks for is gone, and the answer is a reload, not an error page.
const Reader = lazy(lazyView(() => import('./views/Reader')))
const NoteReader = lazy(lazyView(() => import('./views/NoteReader')))

/**
 * The app, or — with `?bare=1` — the page alone: no rail, no top bar, no tabs
 * recorded. It is how a paper or a note is held beside the note being read
 * (in a frame), without the frame growing a second copy of the whole app.
 */
function Root() {
  // Inside a frame — the second pane of a split — the page is always bare,
  // whatever it navigates to; outside, only when asked.
  const framed = window.self !== window.top
  const bare = framed || new URLSearchParams(useLocation().search).has('bare')
  return bare ? <BareShell /> : <Shell />
}

const router = createHashRouter([
  {
    path: '/',
    element: <Root />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Dashboard />, errorElement: <RouteError /> },
      // One project, and its screens. The address names the project; see
      // `ProjectScope` for how the rest of the app is told.
      {
        path: 'p/:pid',
        element: <ProjectScope />,
        errorElement: <RouteError />,
        children: [
          { index: true, element: <ProjectView />, errorElement: <RouteError /> },
          { path: 'library', element: <Library />, errorElement: <RouteError /> },
          { path: 'notes', element: <NotesShelf />, errorElement: <RouteError /> },
          { path: 'papers-map', element: <PapersMap />, errorElement: <RouteError /> },
          // The two used to be separate pages; keep the old paths working.
          { path: 'lineage', element: <PapersMap />, errorElement: <RouteError /> },
          { path: 'clusters', element: <PapersMap />, errorElement: <RouteError /> },
          { path: 'concepts', element: <ConceptMap />, errorElement: <RouteError /> },
          { path: 'concept-bank', element: <ConceptBank />, errorElement: <RouteError /> },
          { path: 'discover', element: <DiscoverPage />, errorElement: <RouteError /> },
          { path: 'notebook', element: <Notebook />, errorElement: <RouteError /> },
          { path: 'trajectory', element: <TrajectoryView />, errorElement: <RouteError /> },
          { path: 'roadmap', element: <RoadmapView />, errorElement: <RouteError /> },
          // The log is the trajectory's list view now; old links land there.
          { path: 'log', element: <Navigate to="../trajectory?view=list" replace />, errorElement: <RouteError /> },
          { path: 'studio', element: <Studio />, errorElement: <RouteError /> },
          { path: 'discuss', element: <Discuss />, errorElement: <RouteError /> },
          { path: 'settings', element: <ProjectConfig />, errorElement: <RouteError /> },
          { path: '*', element: <NotFound /> },
        ],
      },
      // Not a project's: the whole library, every paper whatever it is filed under.
      { path: 'library', element: <Library global />, errorElement: <RouteError /> },
      { path: 'notes', element: <NotesShelf global />, errorElement: <RouteError /> },
      { path: 'authors', element: <Authors />, errorElement: <RouteError /> },
      { path: 'search', element: <SearchView />, errorElement: <RouteError /> },
      {
        path: 'paper/:id',
        element: (
          <Suspense fallback={<div className="view"><div className="pad"><span className="spin" /></div></div>}>
            <Reader />
          </Suspense>
        ),
        errorElement: <RouteError />,
      },
      {
        path: 'note/:id',
        element: (
          <Suspense fallback={<div className="view"><div className="pad"><span className="spin" /></div></div>}>
            <NoteReader />
          </Suspense>
        ),
        errorElement: <RouteError />,
      },
      // Addresses from before projects had their own, forwarded into the
      // project you were last in.
      { path: 'project', element: <ToProject section="" /> },
      { path: 'papers-map', element: <ToProject section="papers-map" /> },
      { path: 'lineage', element: <ToProject section="papers-map" /> },
      { path: 'clusters', element: <ToProject section="papers-map" /> },
      { path: 'concepts', element: <ToProject section="concepts" /> },
      { path: 'notebook', element: <ToProject section="notebook" /> },
      { path: 'trajectory', element: <ToProject section="trajectory" /> },
      { path: 'studio', element: <ToProject section="studio" /> },
      { path: 'reading-time', element: <Activity />, errorElement: <RouteError /> },
      { path: 'activity', element: <Forward to="/reading-time" /> },
      { path: 'settings', element: <Settings />, errorElement: <RouteError /> },
      { path: '*', element: <NotFound /> },
    ],
  },
])

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary where="The workbench">
      <Gate>
        <RouterProvider router={router} />
      </Gate>
    </ErrorBoundary>
  </React.StrictMode>,
)

// We got here, so this tab is running the current build.
buildIsCurrent()

// Publishes `--kb`, so anything against the bottom edge can get out of the way
// of the on-screen keyboard. A no-op anywhere there is not one.
trackKeyboard()

// Home and End move the cursor in text boxes on a Mac too, as they do elsewhere.
installTextHomeEnd()
