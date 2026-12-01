import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useStore } from '../store'

/**
 * ✦ Rewrite / Tighten, on every long text box in the app.
 *
 * One control for all of them rather than a button in each form: it appears
 * at the corner of a multi-line box while you are in it (and it holds some
 * words), sends what you wrote to the model the "rewrite" task is routed to —
 * the local one when there is one (api/assist.py) — and shows the result
 * under the box. Nothing changes until "Use it"; after that, ↶ puts yours back.
 *
 * A box opts out with `data-no-rewrite` (a question you are about to send, a
 * search). Boxes holding @-link pills are not plain text and are left alone.
 */
type Shown = { el: HTMLTextAreaElement; rect: DOMRect }
type Result = { text: string; mode: string; model: string }

const LONG = (el: Element | null): el is HTMLTextAreaElement =>
  el instanceof HTMLTextAreaElement && !el.readOnly && !el.disabled && !el.closest('[data-no-rewrite]')
  && !el.hasAttribute('data-no-rewrite') && (el.rows >= 3 || el.clientHeight >= 56)

/** What the box is, for the model's tone: its field label, else its placeholder. */
function whatIs(el: HTMLTextAreaElement): string {
  const label = el.closest('.field')?.querySelector('label, .field-label')?.textContent
    ?? el.getAttribute('aria-label') ?? ''
  return label.trim().slice(0, 60)
}

/** Put text into a React-controlled box the way typing would. */
function setValue(el: HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export default function Rewrite() {
  const [at, setAt] = useState<Shown | null>(null)
  const [busy, setBusy] = useState('')
  const [res, setRes] = useState<Result | null>(null)
  const [undo, setUndo] = useState<{ el: HTMLTextAreaElement; text: string } | null>(null)
  const pop = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const place = (el: HTMLTextAreaElement) => setAt({ el, rect: el.getBoundingClientRect() })
    const onFocus = (e: FocusEvent) => {
      const el = e.target as Element
      if (LONG(el)) place(el)
    }
    const onBlur = () => {
      // Leaving for the control itself keeps it; anywhere else hides it.
      setTimeout(() => {
        const now = document.activeElement
        if (pop.current?.contains(now)) return
        if (!LONG(now)) { setAt(null); setRes(null) }
      }, 120)
    }
    const follow = () => setAt((a) => (a && document.contains(a.el) ? { el: a.el, rect: a.el.getBoundingClientRect() } : null))
    document.addEventListener('focusin', onFocus)
    document.addEventListener('focusout', onBlur)
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    document.addEventListener('input', follow, true)
    return () => {
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('focusout', onBlur)
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
      document.removeEventListener('input', follow, true)
    }
  }, [])

  if (!at) return null
  const { el, rect } = at
  const words = el.value.trim()
  if (rect.width < 120 || rect.bottom < 0 || rect.top > window.innerHeight) return null

  const run = async (mode: 'rewrite' | 'tighten') => {
    setBusy(mode)
    setRes(null)
    try {
      const r = await api.rewrite(words, mode, whatIs(el))
      setRes({ text: r.text, mode, model: r.model })
    } catch (e) {
      useStore.getState().toast(`Could not ${mode} — ${(e as Error).message}`, 'err')
    }
    setBusy('')
  }
  const use = () => {
    if (!res) return
    setUndo({ el, text: el.value })
    setValue(el, res.text)
    setRes(null)
    el.focus()
  }

  const below = window.innerHeight - rect.bottom > 240
  return (
    <div ref={pop} className="rw" onMouseDown={(e) => e.preventDefault()}>
      {res && (
        <div className="rw-out" style={{ left: rect.left, width: Math.max(rect.width, 320),
          top: below ? rect.bottom + 28 : undefined, bottom: below ? undefined : window.innerHeight - rect.top + 6 }}>
          <div className="rw-out-head tiny faint">
            {res.mode === 'tighten' ? 'Tightened' : 'Rewritten'} · {res.model}
            <span className="rw-len">{words.length} → {res.text.length} characters</span>
          </div>
          <div className="rw-text">{res.text}</div>
          <div className="rw-acts">
            <button className="btn primary tiny" onClick={use}>Use it</button>
            <button className="btn tiny" onClick={() => setRes(null)}>Keep mine</button>
          </div>
        </div>
      )}
      <div className="rw-bar" style={{ right: window.innerWidth - rect.right, top: rect.bottom + 3 }}>
        {undo && undo.el === el && (
          <button className="rw-btn" title="Put back what you had" onClick={() => { setValue(el, undo.text); setUndo(null) }}>↶ undo</button>
        )}
        {words.length >= 20 && <>
          <button className="rw-btn" disabled={!!busy} onClick={() => void run('rewrite')}
            title="Rewrite it clearly — same points, same language, your voice">
            {busy === 'rewrite' ? '✦ rewriting…' : '✦ Rewrite'}
          </button>
          <button className="rw-btn" disabled={!!busy} onClick={() => void run('tighten')}
            title="Say the same in fewer words">
            {busy === 'tighten' ? '✦ tightening…' : '✦ Tighten'}
          </button>
        </>}
      </div>
    </div>
  )
}
