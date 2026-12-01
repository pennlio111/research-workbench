import { useState } from 'react'
import { api } from '../api'
import { Modal, Spinner } from './ui'
import { useStore, withToast } from '../store'
import type { Paper } from '../types'

/**
 * Deleting a paper is not just deleting a row.
 *
 * Highlights, notes and the parsed advance record hang off it and go with it,
 * and the reference edges drawn from it disappear from the lineage map. So the
 * dialog counts what is about to be lost and names the papers, rather than
 * asking "are you sure?" about a number. Anything the caller could not describe
 * — a selection made under a filter that has since changed — is reported as
 * such instead of being quietly dropped from the count.
 */
export default function ConfirmDelete({
  ids,
  known,
  onCancel,
  onDone,
}: {
  ids: string[]
  known: Paper[]
  onCancel: () => void
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const toast = useStore((s) => s.toast)

  const described = known.filter((p) => ids.includes(p.id))
  const unknown = ids.length - described.length
  const marks = described.reduce((n, p) => n + p.annotation_count, 0)
  const notes = described.reduce((n, p) => n + p.note_count, 0)
  const parsed = described.filter((p) => p.analyzed).length

  const attached = [
    marks && `${marks} highlight${marks === 1 ? '' : 's'}`,
    notes && `${notes} note${notes === 1 ? '' : 's'}`,
    parsed && `${parsed} parsed advance record${parsed === 1 ? '' : 's'}`,
  ].filter(Boolean) as string[]

  const run = async () => {
    setBusy(true)
    const r = await withToast(api.deletePapers(ids))
    setBusy(false)
    if (!r) return
    toast(
      `Deleted ${r.deleted} paper${r.deleted === 1 ? '' : 's'}` +
        (r.marks || r.notes ? ` · ${r.marks} highlights, ${r.notes} notes went with them` : ''),
      'ok',
    )
    onDone()
  }

  return (
    <Modal
      title={ids.length === 1 ? 'Delete this paper?' : `Delete ${ids.length} papers?`}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn danger-solid" onClick={run} disabled={busy}>
            {busy ? <Spinner /> : `Delete ${ids.length === 1 ? 'paper' : `${ids.length} papers`}`}
          </button>
        </>
      }
    >
      <ul className="doomed">
        {described.slice(0, 8).map((p) => (
          <li key={p.id}>
            <span className="doomed-title">{p.title}</span>
            <span className="tiny faint">
              {[p.author_line, p.year].filter(Boolean).join(' · ')}
              {p.annotation_count ? ` · ✎${p.annotation_count}` : ''}
              {p.note_count ? ` · ✱${p.note_count}` : ''}
            </span>
          </li>
        ))}
        {described.length > 8 && <li className="tiny faint">…and {described.length - 8} more</li>}
        {unknown > 0 && (
          <li className="tiny faint">
            {unknown} further selected paper{unknown === 1 ? '' : 's'} not shown by the current filter — they
            will be deleted too.
          </li>
        )}
      </ul>

      <p className="tiny dim" style={{ lineHeight: 1.6 }}>
        {attached.length > 0 ? (
          <>
            This also removes <b>{attached.join(', ')}</b>, and any lineage edges drawn from{' '}
            {ids.length === 1 ? 'it' : 'them'}.{' '}
            {ids.length === 1 ? 'The stored PDF stays' : 'The stored PDFs stay'} on disk.
          </>
        ) : (
          <>Nothing is annotated or parsed, so only the record itself goes. This cannot be undone.</>
        )}
      </p>
    </Modal>
  )
}
