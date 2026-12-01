/**
 * Small parts of the reader's toolbar and selection bar: the page box, the
 * label on the back button, and adding a paper from a reference.
 */
import { useRef, useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { Spot } from '../../types'

/**
 * Where you are in the paper, and the fastest way to be somewhere else.
 *
 * A PDF has no scrollbar worth reading — a 111-page survey and a 9-page note
 * give the same thumb — so the count is the only honest answer to "how far in
 * am I?". It is also the obvious place to *say* where you want to be, and it
 * used to be inert: you knew the theorem was on 214, and the only ways there
 * were the outline, the map, or scrolling.
 *
 * So it is a field. It shows where you are until you touch it, takes a page
 * number, and goes there on Enter — Escape or clicking away puts it back to
 * showing. It only stops mirroring the scroll while it has focus, because a
 * box that fought the page counter for what it should say would be unusable
 * while reading.
 */
export function PageBox({ page, total, onGo }: { page: number; total: number; onGo: (n: number) => void }) {
  const [typing, setTyping] = useState<string | null>(null)
  const box = useRef<HTMLInputElement>(null)

  const commit = () => {
    const n = Number(typing)
    setTyping(null)
    box.current?.blur()
    if (Number.isFinite(n) && n >= 1) onGo(Math.min(Math.round(n), total))
  }

  return (
    <span className="page-count mono" title={`page ${page} of ${total} — type a page and press ↵`}>
      <input
        ref={box}
        className="page-box"
        value={typing ?? String(page)}
        // Not `type="number"`: the spinner is 14px of chrome nobody wants in a
        // toolbar, and the arrow keys belong to the page you are reading.
        inputMode="numeric"
        aria-label={`page ${page} of ${total}`}
        size={String(total).length}
        onFocus={(e) => {
          setTyping(String(page))
          e.currentTarget.select()
        }}
        onChange={(e) => setTyping(e.target.value.replace(/[^0-9]/g, ''))}
        onBlur={() => setTyping(null)}
        onKeyDown={(e) => {
          e.stopPropagation() // the reader's own single-key shortcuts are not typing
          if (e.key === 'Enter') commit()
          else if (e.key === 'Escape') {
            setTyping(null)
            box.current?.blur()
          }
        }}
      />
      <span className="page-count-of">/ {total}</span>
    </span>
  )
}

/** Names the place the history will put you back — a page, or the recall you
 *  were looking at. Saying which makes the button worth pressing blind. */
export function SpotLabel({ spot }: { spot: Spot }) {
  if (spot.kind === 'recall') {
    return <span className="mono">✦{spot.tags[0] ?? 'recall'}</span>
  }
  return <span className="mono">p{spot.page + 1}</span>
}



/**
 * Whether a selection reads like an entry in a reference list: a year, and an
 * id, a venue word or a run of names. Only then is "+ paper" offered — a
 * sentence from the body is not a paper to add.
 */
export function looksLikeReference(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length < 25 || t.length > 900) return false
  if (/arxiv|doi\.org|\b10\.\d{4,9}\/|\b\d{4}\.\d{4,5}\b/i.test(t)) return true
  const year = /\b(19|20)\d{2}[a-z]?\b/.test(t)
  const venue = /\b(proceedings|proc\.|conference|journal|transactions|preprint|workshop|nature|science|neurips|icml|iclr|acl|emnlp|cvpr|aaai|in )\b/i.test(t)
  const names = (t.match(/\b[A-Z][a-z]+,|\bet al\./g) ?? []).length >= 2
  return year && (venue || names)
}

/**
 * Add the paper a reference names. An arXiv id or a DOI in it is enough to
 * fetch the paper outright; without one, the Add paper box opens with the
 * reference in it and looks it up, so the right match is picked by eye.
 */
export async function addPaperFrom(text: string, projectId: string) {
  const flat = text.replace(/\s+/g, ' ')
  const arxiv = /(?:arxiv[:./\s]*(?:abs\/)?|abs\/)(\d{4}\.\d{4,5})(v\d+)?/i.exec(flat)?.[1]
    ?? /\b(\d{4}\.\d{4,5})(v\d+)?\b/.exec(flat)?.[1]
  const doi = /\b(10\.\d{4,9}\/[^\s,;]+[^\s,;.])/.exec(flat)?.[1]
  const ref = arxiv ? `arXiv:${arxiv}` : doi ?? ''
  if (!ref) {
    window.dispatchEvent(new CustomEvent('wb:add-paper', { detail: flat }))
    return
  }
  const res = await withToast(api.addPaper({ ref, project_id: projectId }))
  if (!res) return
  useStore.getState().toast(
    res.queued ? `Added “${res.paper.title.slice(0, 60)}” — reading it now` : `Already in the library: ${res.paper.title.slice(0, 60)}`,
    'ok',
  )
}
