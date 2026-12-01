/**
 * The rail, dragged rather than toggled.
 *
 * A drawer that only appears when a button is pressed is a menu. A drawer you
 * can pull out from the edge, see follow your thumb, and throw back is the
 * thing every app on the device does — and the difference between the two is
 * almost entirely that the panel tracks the finger while the finger is still
 * down. So this reports a position, continuously, rather than a state.
 *
 * What it does *not* do is animate: the position is written to the shell as a
 * custom property and CSS decides what that looks like. While a drag is live
 * the transition is switched off, because a transition and a finger are two
 * things trying to say where the panel is.
 *
 * One judgement worth stating. Opening from the left edge is off in a normal
 * Safari tab, because iOS has already spent that gesture on going back, and a
 * drawer that fights the browser's own navigation loses in a way the reader
 * experiences as the app being broken. Added to the Home Screen there is no
 * back gesture to collide with, and the pull is enabled. Closing by dragging
 * the open drawer leftwards is safe everywhere and is always on.
 */

import { useEffect, type RefObject } from 'react'

/** How close to the edge a pull has to start to count as reaching for the rail. */
const EDGE = 22
/** Past this, let go and it opens. Below it, it snaps back. */
const COMMIT = 0.4
/** A flick beats the distance test: thrown hard enough, a short drag opens. */
const FLICK = 0.55 // px per ms
/** Before this much movement the gesture has not said whether it is a drawer
 *  pull or a scroll, and taking it either way would be a guess. */
const SLOP = 10

export function useDrawer(
  shell: RefObject<HTMLElement | null>,
  open: boolean,
  setOpen: (v: boolean) => void,
  enabled: boolean,
) {
  useEffect(() => {
    const el = shell.current
    if (!el || !enabled) return

    // Standing on the Home Screen means no browser back gesture to collide
    // with — see the note at the top.
    const standalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as { standalone?: boolean }).standalone === true

    let id = -1
    let x0 = 0
    let y0 = 0
    let t0 = 0
    let last = 0
    let lastT = 0
    let width = 1
    let live = false
    let decided = false
    let closing = false

    const paint = (fraction: number) => {
      el.style.setProperty('--drawer', String(Math.max(0, Math.min(1, fraction))))
    }

    const stop = () => {
      el.classList.remove('rail-dragging')
      el.style.removeProperty('--drawer')
      id = -1
      live = false
      decided = false
    }

    const down = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || id !== -1) return
      // Never steal a drag that started on something that drags: the pen tray,
      // a grip, the page stack itself.
      if ((e.target as Element | null)?.closest?.('.page-stack, .compare-stack, input, textarea')) return

      closing = open
      if (closing) {
        if (!(e.target as Element | null)?.closest?.('.rail')) return
      } else if (!standalone || e.clientX > EDGE) {
        return
      }

      id = e.pointerId
      x0 = last = e.clientX
      y0 = e.clientY
      t0 = lastT = e.timeStamp
      width = el.querySelector('.rail')?.getBoundingClientRect().width || 288
    }

    const move = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      const dx = e.clientX - x0
      const dy = e.clientY - y0

      if (!decided) {
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return
        // Mostly vertical: this was a scroll, and it is not ours.
        if (Math.abs(dy) > Math.abs(dx)) {
          id = -1
          return
        }
        decided = true
        live = true
        el.classList.add('rail-dragging')
      }

      last = e.clientX
      lastT = e.timeStamp
      paint(closing ? 1 + dx / width : dx / width)
      // Held, so the page underneath does not scroll away behind the drawer.
      e.preventDefault()
    }

    const up = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      if (!live) {
        id = -1
        return
      }
      const dx = last - x0
      const elapsed = Math.max(1, lastT - t0)
      const speed = dx / elapsed
      const travelled = closing ? 1 + dx / width : dx / width

      const flicked = Math.abs(speed) > FLICK && (closing ? dx < 0 : dx > 0)
      setOpen(flicked ? !closing : travelled > COMMIT)
      stop()
    }

    const cancel = () => stop()

    el.addEventListener('pointerdown', down, { passive: true })
    // Not passive: a live drag has to be able to hold the page still.
    el.addEventListener('pointermove', move, { passive: false })
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel)

    return () => {
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      stop()
    }
  }, [shell, open, setOpen, enabled])
}
