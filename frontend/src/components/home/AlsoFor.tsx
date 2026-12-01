import type { CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { accentVar } from '../Filing'
import { projectPath } from '../../nav'
import type { FeedItem } from '../../types'

/** The other projects a find may belong to (services/discover_related): the
 *  same paper found by their run too, or near their papers by meaning. */
export default function AlsoFor({ i }: { i: FeedItem }) {
  if (!i.also?.length) return null
  return (
    <span className="dsc-also">
      <span className="tiny faint">also for</span>
      {i.also.map((p) => (
        <Link key={p.id} to={projectPath(p)} className="chip proj tiny" style={{ '--proj': accentVar(p.accent) } as CSSProperties}
          title={p.why === 'near'
            ? `Near ${p.name}'s papers too (similarity ${p.score}) — worth a look there`
            : `${p.name}'s weekly run found this paper too`}>
          {p.why === 'near' ? '≈ ' : '= '}{p.name}
        </Link>
      ))}
    </span>
  )
}
