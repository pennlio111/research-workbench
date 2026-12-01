import { ReviewRoom } from '../components/studio/Review'
import { Empty } from '../components/ui'
import { useDrillId } from '../nav'
import { useStore } from '../store'

/**
 * Discussion (beta): a project's ideas argued over, on a page of their own.
 *
 * Two ways in, on one box: sharpen (a challenger, a proposer and a judge work
 * on one element at a time) and audit (four reviewers grade all six). Each
 * hands over to the other, and the runs on one idea read as a thread.
 */
export default function Discuss() {
  const { projectId, selection } = useStore()
  const [open] = useDrillId('run')
  if (!projectId) return <div className="view"><Empty glyph="⚖" title="Open a project first" /></div>
  return (
    <div className="view">
      <div className="toolbar">
        <span className="authors-title">Discussion</span>
        <span className="beta-tag">beta</span>
        <span className="tiny faint">Sharpen goes deep, one element at a time; audit goes broad, all six at once — and each hands over to the other.</span>
      </div>
      <div className="view-body discuss-body">
        <ReviewRoom key={projectId} projectId={projectId} paperIds={selection} openId={open ?? undefined} />
      </div>
    </div>
  )
}
