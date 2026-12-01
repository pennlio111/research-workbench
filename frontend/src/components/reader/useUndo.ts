/**
 * Undo/redo over marks.
 *
 * Marking is fast and destructive — a stray drag with the eraser can take out a
 * page of margin notes — so every mutation goes on a stack as a *group*. A
 * selection spanning two pages creates two marks and undoes as one action,
 * because that is what it felt like doing.
 *
 * Deletes restore under the original id (the API accepts one on create), so a
 * mark that is undone and redone is still the same mark to everything holding a
 * reference to it.
 */

import { useCallback, useRef, useState } from 'react'
import type { Annotation, MarkPatch } from '../../types'

export type MarkOp =
  | { t: 'add'; ann: Annotation }
  | { t: 'del'; ann: Annotation }
  | { t: 'edit'; id: string; before: MarkPatch; after: MarkPatch }

export type Direction = 'undo' | 'redo'

const LIMIT = 120

export function useUndo(apply: (ops: MarkOp[], dir: Direction) => Promise<void>) {
  const undoStack = useRef<MarkOp[][]>([])
  const redoStack = useRef<MarkOp[][]>([])
  const busy = useRef(false)
  const [depth, setDepth] = useState({ undo: 0, redo: 0 })

  const sync = () => setDepth({ undo: undoStack.current.length, redo: redoStack.current.length })

  const record = useCallback((ops: MarkOp | MarkOp[]) => {
    const group = Array.isArray(ops) ? ops : [ops]
    if (group.length === 0) return
    undoStack.current.push(group)
    if (undoStack.current.length > LIMIT) undoStack.current.shift()
    // A new action makes the redo branch unreachable, as in every editor.
    redoStack.current = []
    sync()
  }, [])

  const step = useCallback(
    async (dir: Direction) => {
      const from = dir === 'undo' ? undoStack : redoStack
      const to = dir === 'undo' ? redoStack : undoStack
      // Guard re-entry: the keys repeat faster than the round-trip completes,
      // and a half-applied group would desync the stack from the server.
      if (busy.current || from.current.length === 0) return false
      const group = from.current.pop()!
      sync()
      busy.current = true
      try {
        await apply(group, dir)
        to.current.push(group)
      } catch {
        from.current.push(group) // put it back; nothing moved
      } finally {
        busy.current = false
        sync()
      }
      return true
    },
    [apply],
  )

  const clear = useCallback(() => {
    undoStack.current = []
    redoStack.current = []
    sync()
  }, [])

  return {
    record,
    undo: useCallback(() => step('undo'), [step]),
    redo: useCallback(() => step('redo'), [step]),
    clear,
    canUndo: depth.undo > 0,
    canRedo: depth.redo > 0,
  }
}
