import { Link, useLocation } from 'react-router-dom'

/** An address that names nothing — a typo, or a page that has since moved.
 *  Said calmly, inside the app, with the way home; not as a crash. */
export default function NotFound() {
  const { pathname } = useLocation()
  return (
    <div className="view">
      <div className="view-body">
        <div className="empty" role="status">
          <span className="glyph">◌</span>
          <h3>Nothing here</h3>
          <p>
            There is no page at <code>{pathname}</code> — it may have moved, or the address has a typo.
          </p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
            <Link className="btn primary" to="/">Home</Link>
            <Link className="btn" to="/library">All papers</Link>
          </div>
        </div>
      </div>
    </div>
  )
}
