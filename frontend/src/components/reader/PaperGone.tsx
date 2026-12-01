import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { close, deskTabs, tabFor } from '../../desk'
import type { Paper } from '../../types'
import { Empty } from '../ui'

/**
 * A paper's page whose paper is no longer in the library — deleted, usually,
 * with its tab still in the bar. Said plainly, with the way on: a copy under
 * the same title (often the reason the old one went), and closing the tab.
 */
export default function PaperGone({ id }: { id: string }) {
  const navigate = useNavigate()
  const key = tabFor(`/paper/${id}`).key
  const named = deskTabs().find((t) => t.key === key)?.title ?? ''
  // A tab never opened shows a placeholder, not the paper's name.
  const title = named === 'Paper' ? '' : named
  const [twin, setTwin] = useState<Paper | null>(null)

  useEffect(() => {
    const words = title.split(':')[0].trim()
    if (words.length < 4) return
    let live = true
    // Accents dropped both ways: one copy's "Erdős" is another's "Erdos".
    const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
    void api.papers({ q: norm(words).split(' ').slice(0, 2).join(' ') }).then((r) => {
      const hit = r.papers.find((p) => p.id !== id && norm(p.title).startsWith(norm(words)))
      if (live) setTwin(hit ?? null)
    }).catch(() => {})
    return () => { live = false }
  }, [id, title])

  const closeTab = (to: string) => {
    const next = close(key)
    navigate(to || next?.path || '/library', { replace: true })
  }

  return (
    <div className="view">
      <Empty glyph="▤" title="This paper is no longer in your library"
        action={
          <>
            {twin && <button className="btn primary" onClick={() => closeTab(`/paper/${twin.id}`)}>Open “{twin.title.slice(0, 60)}”</button>}
            <button className="btn" onClick={() => closeTab('')}>Close this tab</button>
            <button className="btn ghost" onClick={() => navigate('/library')}>Library</button>
          </>
        }>
        {title ? `“${title}” was deleted` : 'It was deleted'}{twin ? ' — there is a copy with the same title.' : '.'}
      </Empty>
    </div>
  )
}
