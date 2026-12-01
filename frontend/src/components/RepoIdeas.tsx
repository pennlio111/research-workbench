import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { withToast } from '../store'
import type { Project, RepoIdea } from '../types'
import { RepoMarkdown, usePoll } from './RepoStatus'

/**
 * Ideas the project's repo keeps, beside the board rather than on it.
 *
 * They are the repo's: read here, edited there. Copying one over is a press of
 * a button and never anything else, because the board is yours.
 */
export default function RepoIdeas({ project, board, onCopied, onOpen }: {
  project: Project
  /** Ids on the board now, so that a copy that was deleted can be made again. */
  board: string[]
  onCopied: () => Promise<void> | void
  onOpen: (ideaId: string) => void
}) {
  const [ideas, setIdeas] = useState<RepoIdea[]>([])
  const [busy, setBusy] = useState('')
  const id = project.id

  const load = useCallback(async () => setIdeas(await api.repoIdeas(id)), [id])
  useEffect(() => {
    setIdeas([])
    load().catch(() => undefined)
  }, [load])
  usePoll(true, load)

  if (ideas.length === 0) return null
  return (
    <details className="card repo-ideas">
      <summary className="card-title">
        Ideas from the repo <span className="ov-count">{ideas.length}</span>
      </summary>
      <p className="ov-hint">From {[...new Set(ideas.map((i) => i.path))].join(', ')}. Read-only; copy one to work on it here.</p>
      {ideas.map((i) => {
        const copied = i.idea_id && board.includes(i.idea_id)
        return (
          <div key={`${i.path}#${i.title}`} className="repo-idea">
            <div className="hstack">
              <strong>{i.title}</strong>
              <div className="topbar-spacer" />
              {copied ? (
                <button className="btn ghost tiny" onClick={() => onOpen(i.idea_id)}>On the board</button>
              ) : (
                <button
                  className="btn tiny"
                  disabled={!!busy}
                  onClick={async () => {
                    setBusy(i.title)
                    const r = await withToast(api.copyRepoIdea(id, i.title), 'Copied to the idea board')
                    setBusy('')
                    if (!r) return
                    await load().catch(() => undefined)
                    await onCopied()
                  }}
                >
                  Copy to board
                </button>
              )}
            </div>
            <RepoMarkdown text={i.body} nodeIds={i.node_ids} project={project} />
          </div>
        )
      })}
    </details>
  )
}
