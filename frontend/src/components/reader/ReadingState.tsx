import { api } from '../../api'
import { withToast } from '../../store'
import { READING_LABEL, type Paper, type PaperStatus } from '../../types'

const ORDER: PaperStatus[] = ['unread', 'to_read', 'reading', 'paused', 'read']

/**
 * Where the reading of this paper stands, said and set from the reader
 * itself: the place you finish a paper, or put it down, is the place to say so.
 * The same five states as the library and the overview's reading board.
 */
export default function ReadingState({ paper, onChange }: {
  paper: Paper
  onChange: (status: PaperStatus) => void
}) {
  const status = (ORDER.includes(paper.status as PaperStatus) ? paper.status : 'unread') as PaperStatus
  return (
    <label className={`reading-state ${status}`} title="Where your reading of this paper stands — sets its column on the overview's reading board">
      <span className={`read-pip ${status}`} aria-hidden
        style={{ ['--fill' as string]: `${({ to_read: 10, reading: 50, paused: 50, read: 100 } as Record<string, number>)[status] ?? 0}%` }} />
      <select
        aria-label="Reading state"
        value={status}
        onChange={async (e) => {
          const next = e.target.value as PaperStatus
          onChange(next) // shown at once; the server's answer follows
          const r = await withToast(api.patchPaper(paper.id, { status: next }))
          if (!r) onChange(status)
        }}
      >
        {ORDER.map((s) => <option key={s} value={s}>{READING_LABEL[s]}</option>)}
      </select>
    </label>
  )
}
