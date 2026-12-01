/**
 * Which project a paper sits on.
 *
 * Moving a paper between projects is one act with two front doors — a button in
 * the working set, and a drag onto a project in the rail — and they must agree
 * about what a move means, what it says afterwards, and what it leaves behind.
 * So both come through here.
 */
import type React from 'react'
import { api } from '../api'
import { useStore } from '../store'
import type { Project } from '../types'

/** Our own type, so a drag carrying a file, a URL or a bit of selected text is
 *  never mistaken for a set of papers and never lights the rail up. */
export const PAPER_MIME = 'application/x-workbench-papers'

/** What the pointer is carrying, if it is carrying papers. Only the *type* is
 *  readable while the drag is in flight — the payload stays sealed until the
 *  drop — so the store carries the details for the target to read. */
export function startPaperDrag(e: React.DragEvent, ids: string[], from: string) {
  e.dataTransfer.setData(PAPER_MIME, JSON.stringify({ ids, from }))
  e.dataTransfer.effectAllowed = from ? 'copyMove' : 'copy'
  useStore.getState().beginDrag({ ids, from })

  // Left alone, the thing following the pointer is the one row you happened to
  // grab — honest for a single paper, and a lie about the other ten.
  if (ids.length > 1) {
    const ghost = document.createElement('div')
    ghost.className = 'drag-ghost'
    ghost.textContent = `${ids.length} papers`
    document.body.appendChild(ghost)
    e.dataTransfer.setDragImage(ghost, 16, 14)
    // It only has to exist for the snapshot the browser takes right now.
    setTimeout(() => ghost.remove(), 0)
  }
}

export const isPaperDrag = (e: React.DragEvent) => e.dataTransfer.types.includes(PAPER_MIME)

const count = (n: number) => `${n} paper${n === 1 ? '' : 's'}`

/**
 * Put papers on a project's desk, optionally taking them off another's.
 *
 * `from` empty, or `copy` set, means the paper keeps every project it already
 * had — a paper can belong to several, and adding it somewhere new is not a
 * claim that it has left anywhere.
 *
 * Papers that moved out drop out of the working set, because a working set that
 * points at papers no longer in the list you are looking at is a set you cannot
 * act on and cannot see.
 */
export async function movePapers({
  ids,
  to,
  from = '',
  copy = false,
}: {
  ids: string[]
  to: Project
  from?: string
  copy?: boolean
}): Promise<boolean> {
  const { toast, reloadProjects, reloadHealth, touchMembership, selection, select, clearSelection } =
    useStore.getState()
  if (ids.length === 0 || to.id === from) return false

  const took = copy ? '' : from
  const r = await api.movePapers(to.id, ids, took).catch((e: Error) => {
    toast(e.message, 'err')
    return null
  })
  if (!r) return false

  if (r.moved === 0) {
    toast(`${count(r.merged)} already in ${to.name}`, 'info')
  } else {
    const verb = took ? 'Moved' : 'Added'
    const rest = r.merged > 0 ? ` · ${r.merged} already there` : ''
    toast(`${verb} ${count(r.moved)} to ${to.name}${rest}`, 'ok')
  }

  if (took) {
    const gone = new Set(ids)
    const left = selection.filter((id) => !gone.has(id))
    if (left.length !== selection.length) {
      if (left.length) select(left)
      else clearSelection()
    }
  }

  await Promise.all([reloadProjects(), reloadHealth()])
  touchMembership()
  return true
}
