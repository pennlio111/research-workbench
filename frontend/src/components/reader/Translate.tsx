import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import type { Edition } from '../../api'
import type { TranslationState } from '../../types'
import { clockAt, whenToRun } from '../../offpeak'

const POLL_MS = 2500

/**
 * The paper in Chinese.
 *
 * Ask for the translation, watch it being made, then read it: once it exists
 * this is a switch between the two editions of the paper. They share their
 * pages, so the switch keeps your place, and marking, find and links work on
 * whichever is showing. Marks belong to the edition they were made on.
 */
export default function TranslateButton({
  paperId,
  edition,
  onEdition,
  onReady,
  twinOn = false,
  onTwin,
}: {
  paperId: string
  edition: Edition
  onEdition: (ed: Edition) => void
  /** Told whether the Chinese edition exists, so the reader can offer it beside. */
  onReady?: (ready: boolean) => void
  /** The two editions side by side in the compare pane. */
  twinOn?: boolean
  onTwin?: () => void
}) {
  const [st, setSt] = useState<TranslationState | null>(null)
  const [asking, setAsking] = useState(false)
  const [err, setErr] = useState('')
  const timer = useRef<number | null>(null)

  const load = useCallback(() => {
    api
      .translation(paperId)
      .then((s) => {
        setSt(s)
        setErr('')
      })
      .catch((e: Error) => setErr(e.message))
  }, [paperId])

  useEffect(() => {
    setSt(null)
    setErr('')
    load()
  }, [load])

  useEffect(() => {
    onReady?.(!!st?.ready)
  }, [st?.ready, onReady])

  // Watch it while it runs, and only then.
  useEffect(() => {
    if (st?.state !== 'running') return
    timer.current = window.setTimeout(load, POLL_MS)
    return () => {
      if (timer.current) window.clearTimeout(timer.current)
    }
  }, [st, load])

  /** `now`: skip the peak-hours question (letting a held one go). */
  const start = async (again = false, now = false) => {
    const when = now ? 'now' : await whenToRun(again ? 'Translate again' : 'Translate into Chinese')
    if (!when) return
    setAsking(true)
    setErr('')
    api
      .translate(paperId, again, when === 'offpeak')
      .then(() => load())
      .catch((e: Error) => setErr(e.message))
      .finally(() => setAsking(false))
  }

  const open = () => {
    // The job id changes with each translation, so a tab opened after a
    // re-translation is not served the copy the browser kept of the last one.
    window.open(`${api.pdfZhUrl(paperId)}?v=${st?.job_id ?? ''}`, '_blank', 'noopener')
  }

  if (st && !st.has_pdf) return null
  // Reading the Chinese edition and it has gone (deleted, or being remade):
  // the way back must not depend on its state.
  if (edition === 'zh' && st && !st.ready) {
    return (
      <button className="btn tiny" onClick={() => onEdition('')} title="Back to the original">
        原文
      </button>
    )
  }

  const state = st?.state ?? 'none'
  const p = st?.progress
  const pct = p?.total ? Math.round((100 * (p.done ?? 0)) / p.total) : null
  const left = st?.result?.untranslated ?? 0

  if (state === 'held' && !asking) {
    return (
      <button className="btn tiny ai" onClick={() => void start(false, true)}
        title={`Waiting for off-peak hours (half price) — starts at ${clockAt(st?.held_until ?? '')}. Click to translate now instead.`}>
        中文 ◷ {clockAt(st?.held_until ?? '')}
      </button>
    )
  }

  if (state === 'running' || asking) {
    return (
      <button className="btn tiny ai on" disabled title={`Translating into Chinese — ${p?.stage ?? 'queued'}`}>
        中文 {pct !== null ? `${pct}%` : '…'}
      </button>
    )
  }

  if (state === 'ready') {
    return (
      <span className="translate-box">
        <div className="seg" role="group" aria-label="Which edition is on the pages">
          <button
            className={`seg-btn${edition === '' ? ' on' : ''}`}
            onClick={() => edition && onEdition('')}
            aria-pressed={edition === ''}
            title="The paper as published"
          >
            原文
          </button>
          <button
            className={`seg-btn${edition === 'zh' ? ' on' : ''}`}
            onClick={() => edition !== 'zh' && onEdition('zh')}
            aria-pressed={edition === 'zh'}
            title={
              'The Chinese edition, on the same pages — mark and find as usual; its marks are kept apart from the original’s' +
              (left ? ` (${left} passage${left === 1 ? '' : 's'} left in English: the reply lost a formula)` : '') +
              (st?.stale ? '. The PDF has been replaced since: translate again to match it.' : '')
            }
          >
            中文
          </button>
        </div>
        {onTwin && (
          <button
            className={`btn tiny${twinOn ? ' on' : ''}`}
            onClick={onTwin}
            aria-pressed={twinOn}
            title={twinOn
              ? 'Close the side-by-side view'
              : 'Read both editions side by side — the other one in the pane beside this, the same passage kept opposite as you scroll'}
          >
            ⇆ 对照
          </button>
        )}
        <button className="btn tiny" onClick={open} title="Open the Chinese edition as a PDF in a new tab" aria-label="open the Chinese PDF">
          ↗
        </button>
        <button
          className={`btn tiny${st?.stale ? ' on' : ''}`}
          onClick={() => void start(true)}
          title="Translate again, asking the model afresh. Marks already made on the Chinese pages stay where they are, over whatever the new text puts there."
          aria-label="translate again"
        >
          ↻
        </button>
      </span>
    )
  }

  const failed = state === 'error' || !!err
  return (
    <button
      className="btn tiny ai"
      onClick={() => void start(false)}
      title={
        failed
          ? `Translation failed: ${err || st?.error} — click to try again`
          : 'Translate this paper into Chinese, keeping its layout, figures, tables and formulas as they are'
      }
    >
      译 中文{failed ? ' !' : ''}
    </button>
  )
}
