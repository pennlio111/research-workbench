import { useEffect } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { useStore } from '../store'
import Mentions from './Mentions'
import Rewrite from './Rewrite'
import { Toasts } from './ui'

/** A page on its own, for holding beside another (see `Root` in main.tsx):
 *  the app's data booted, @-mentions and toasts working, and nothing else. */
export default function BareShell() {
  const { boot, booted } = useStore()
  const location = useLocation()
  useEffect(() => {
    void boot()
  }, [boot])
  return (
    <div className="bare-shell">
      {booted ? <Outlet key={location.pathname} /> : <div className="empty"><span className="spin" /></div>}
      <Mentions />
      <Toasts />
      <Rewrite />
    </div>
  )
}
