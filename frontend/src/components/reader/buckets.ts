import { useMemo, useRef } from 'react'

/**
 * Bucket a page-keyed list once, keeping the buckets that did not change.
 *
 * Two costs, and the stack pays both a hundred times over. Filtering the whole
 * list per page is quadratic — a 40-page paper carries a few thousand links —
 * and, worse, a fresh array per page hands *every* page a new prop, so a mark
 * made on page 4 re-renders the other ninety-five. Handing back the previous
 * array wherever the contents are unchanged is what makes marking, tagging and
 * annotating cost one page instead of the document.
 *
 * It lives out here rather than in the reader because the compare pane is now a
 * second stack of pages — of a second paper, when it is holding one — and it
 * pays exactly the same two costs.
 */
export function usePageBuckets<T extends { page: number }>(items: T[]): Map<number, T[]> {
  const held = useRef(new Map<number, T[]>())
  return useMemo(() => {
    const next = new Map<number, T[]>()
    for (const it of items) {
      const bucket = next.get(it.page)
      if (bucket) bucket.push(it)
      else next.set(it.page, [it])
    }
    for (const [page, fresh] of next) {
      const old = held.current.get(page)
      if (old && old.length === fresh.length && old.every((x, i) => x === fresh[i])) next.set(page, old)
    }
    held.current = next
    return next
  }, [items])
}
