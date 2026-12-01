/**
 * A resize drag that always cleans up after itself.
 *
 * The naive version — add a class, listen on `window`, take the class off again
 * on pointerup — leaves the class behind every time the pointerup does not
 * arrive: released outside the window, a `pointercancel` from the OS, a drag
 * interrupted by a context menu or by tabbing away.
 *
 * That would be a cosmetic bug if the class only set a cursor. It also sets
 * `user-select: none`, and `user-select` inherits — so it lands on the whole
 * document including the PDF's text layer. One missed event and the reader
 * quietly loses the ability to select any text in the paper, and with it the
 * ability to make a mark, with nothing on screen saying why and nothing short
 * of a reload to undo it. A gesture that can disable the app's main verb has to
 * end when it ends.
 *
 * Capturing the pointer routes every later event back to the grip even when the
 * cursor leaves the window; cancel and lost-capture are treated exactly like
 * release; and `blur` is the last resort for whatever none of that catches.
 */
export function startResize(
  e: React.PointerEvent,
  axis: 'col' | 'row',
  onMove: (ev: PointerEvent) => void,
  /** Run once when the drag ends, however it ends — for a caller that lights
   *  the grip it is holding and has to put it out again. Same guarantee as the
   *  class above: released outside the window, cancelled by the OS, or blurred
   *  away, it still runs, and it runs exactly once. */
  onEnd?: () => void,
) {
  e.preventDefault()
  const el = e.currentTarget as HTMLElement
  const cls = axis === 'col' ? 'col-resizing' : 'row-resizing'

  try {
    el.setPointerCapture(e.pointerId)
  } catch {
    // Helpful, never required — the listeners below still work without it.
  }
  document.body.classList.add(cls)

  // Release and lost-capture can both land before the listeners are off, so the
  // end is latched rather than merely unsubscribed.
  let ended = false
  const done = () => {
    if (ended) return
    ended = true
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', done)
    el.removeEventListener('pointercancel', done)
    el.removeEventListener('lostpointercapture', done)
    window.removeEventListener('blur', done)
    document.body.classList.remove(cls)
    onEnd?.()
  }

  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', done)
  el.addEventListener('pointercancel', done)
  el.addEventListener('lostpointercapture', done)
  window.addEventListener('blur', done)
}

/** Belt and braces: nothing should survive a mount, whatever happened before. */
export function clearResizeState() {
  document.body.classList.remove('col-resizing', 'row-resizing')
}
