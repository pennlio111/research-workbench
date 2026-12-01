import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useRouteError, isRouteErrorResponse } from 'react-router-dom'

/**
 * Somewhere to land when a view throws.
 *
 * Without one of these, React unmounts the whole tree on any render error and
 * the workbench becomes a white page — no rail, no way back, and no hint about
 * what went wrong. For a tool that is open all day beside the work, that is the
 * worst possible failure: it takes the whole app away over one bad view.
 *
 * Two kinds of trouble arrive here, and they want opposite treatment.
 */

const RELOADED = 'workbench.reloaded-for-new-build'

/**
 * A chunk that is no longer on disk.
 *
 * The app is rebuilt often, and every build renames its chunks. A tab that was
 * already open then asks for a file that no longer exists — most visibly when
 * opening a paper, since the reader is the one view that loads on demand. It is
 * not an error in any useful sense: the app is simply out of date, and the fix
 * is to fetch the new one. So we do that, rather than showing a person a
 * failure they cannot act on.
 */
export const isStaleBuild = (err: unknown): boolean => {
  const text = String((err as Error)?.message ?? err)
  return (
    /dynamically imported module/i.test(text) ||
    /Importing a module script failed/i.test(text) ||
    /error loading dynamically imported module/i.test(text) ||
    /ChunkLoadError/i.test(text)
  )
}

/** Reload once for a new build. The flag stops a broken deploy becoming a loop. */
export function reloadForNewBuild(): boolean {
  if (sessionStorage.getItem(RELOADED)) return false
  sessionStorage.setItem(RELOADED, '1')
  window.location.reload()
  return true
}

/** Called once the app has rendered, so the next stale chunk may reload again. */
export const buildIsCurrent = () => sessionStorage.removeItem(RELOADED)

/**
 * Wrap a lazily-loaded view so an out-of-date tab heals itself instead of
 * hanging on a spinner for ever.
 */
export function lazyView<T>(load: () => Promise<T>): () => Promise<T> {
  return () =>
    load().catch((err) => {
      if (isStaleBuild(err) && reloadForNewBuild()) {
        // The reload is already under way; never resolving keeps the fallback
        // on screen instead of flashing an error nobody will have time to read.
        return new Promise<T>(() => {})
      }
      throw err
    })
}

function Panel({ error, where }: { error: unknown; where: string }) {
  const err = error as Error | undefined
  return (
    <div className="view">
      <div className="view-body">
        <div className="empty" role="alert">
          <span className="glyph">⚠</span>
          <h3>{where} stopped working</h3>
          <p>
            The rest of the workbench is fine, and nothing you have saved is affected.
            Reloading usually clears it.
          </p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginBottom: 14 }}>
            <button className="btn primary" onClick={() => window.location.reload()}>
              Reload
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                window.location.hash = '#/'
                window.location.reload()
              }}
            >
              Back home
            </button>
          </div>
          {err?.message && (
            <details style={{ textAlign: 'left' }}>
              <summary style={{ cursor: 'pointer' }}>What went wrong</summary>
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  fontSize: 'var(--fs-tiny)',
                  marginTop: 8,
                  maxHeight: 220,
                  overflow: 'auto',
                }}
              >
                {err.message}
                {err.stack ? `\n\n${err.stack}` : ''}
              </pre>
            </details>
          )}
        </div>
      </div>
    </div>
  )
}

interface Props {
  children: ReactNode
  /** Named in the message, so the reader knows how much stopped. */
  where?: string
}

export default class ErrorBoundary extends Component<Props, { error: unknown }> {
  state = { error: null as unknown }

  static getDerivedStateFromError(error: unknown) {
    // An out-of-date tab is not worth a panel; it is worth the new build.
    if (isStaleBuild(error) && reloadForNewBuild()) return { error: null }
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[workbench]', error, info.componentStack)
  }

  render() {
    if (this.state.error) return <Panel error={this.state.error} where={this.props.where ?? 'This view'} />
    return this.props.children
  }
}

/** The router's own hook-based equivalent, for a route's `errorElement`. */
export function RouteError() {
  const error = useRouteError()
  if (isStaleBuild(error) && reloadForNewBuild()) return null
  const where = isRouteErrorResponse(error) ? `${error.status}` : 'This view'
  return <Panel error={error} where={where} />
}
