/**
 * How much room there is, as a value a component can render from.
 *
 * The layout answers this in CSS wherever it can — a media query needs no
 * JavaScript and never disagrees with itself. This is for the cases where the
 * *behaviour* changes and not only the drawing: below a certain width the
 * reader's side panel stops being a column and becomes an overlay, and an
 * overlay needs a button to shut it that a wide screen must not show.
 *
 * The breakpoint is duplicated in `styles/touch.css`, deliberately and
 * exactly. Two languages have to agree on one number; naming it here and
 * commenting it there is the closest the pair can get to saying so.
 */

import { useEffect, useState } from 'react'

/** Below this the rail is a drawer and the reader's panel overlays the page.
 *  Chosen so every iPad in landscape is above it and every iPad in portrait —
 *  including the 12.9" at 1024pt — is below. */
export const NARROW = '(max-width: 1080px)'

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia?.(query).matches ?? false)

  useEffect(() => {
    const mq = window.matchMedia?.(query)
    if (!mq) return
    // Re-read on subscribe: a rotation between the first render and this
    // effect would otherwise leave the value a viewport behind.
    setMatches(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [query])

  return matches
}

export const useNarrow = () => useMediaQuery(NARROW)

/**
 * How much of the window the on-screen keyboard is sitting on, as `--kb`.
 *
 * iOS does not resize the page when the keyboard comes up; it slides a
 * keyboard over the bottom of it. Anything positioned against the bottom of
 * the viewport — a toast, the card on the lock screen — is therefore behind
 * the keyboard at exactly the moment it is being typed into, and the browser
 * will not say so. `visualViewport` will.
 *
 * Published as one number for CSS to read rather than as state, because every
 * consumer wants it as a length and none of them want to re-render for it.
 */
export function trackKeyboard(): void {
  const vv = window.visualViewport
  if (!vv) return

  const measure = () => {
    // What the layout viewport has that the visual one does not, less whatever
    // of that is simply scrolled away.
    const hidden = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
    // Under about a finger's width it is a toolbar retracting, not a keyboard,
    // and reacting to that makes the page twitch as it is scrolled.
    document.documentElement.style.setProperty(
      "--kb",
      hidden > 90 ? `${Math.round(hidden)}px` : "0px",
    )
  }

  measure()
  vv.addEventListener("resize", measure)
  vv.addEventListener("scroll", measure)
}

/**
 * Safari's pinch, which is not in the DOM typings because it is not in any
 * standard — but it is the only event iOS sends that describes a pinch as one
 * gesture rather than as two touches to be paired up by hand.
 */
declare global {
  interface GestureEvent extends UIEvent {
    readonly scale: number
    readonly rotation: number
    readonly clientX: number
    readonly clientY: number
  }
  interface HTMLElement {
    addEventListener(
      type: 'gesturestart' | 'gesturechange' | 'gestureend',
      listener: (e: GestureEvent) => void,
      options?: boolean | AddEventListenerOptions,
    ): void
    removeEventListener(
      type: 'gesturestart' | 'gesturechange' | 'gestureend',
      listener: (e: GestureEvent) => void,
      options?: boolean | EventListenerOptions,
    ): void
  }
}
