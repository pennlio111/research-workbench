import { useCallback, useState } from 'react'

/**
 * Words being written, kept until they are saved.
 *
 * A half-written idea used to live only in the box it was typed into, so a
 * failed save, a reload or a click on something else took it. This keeps it in
 * the browser under a key naming what it belongs to, and it is cleared only
 * once the server has it.
 */
const PREFIX = 'wb.draft.'

function read(key: string): string {
  try {
    return localStorage.getItem(PREFIX + key) ?? ''
  } catch {
    return ''
  }
}

function write(key: string, text: string) {
  try {
    if (text) localStorage.setItem(PREFIX + key, text)
    else localStorage.removeItem(PREFIX + key)
  } catch {
    /* private mode or a full disk: the box still holds it */
  }
}

export function useDraft(key: string): [string, (text: string) => void] {
  const [held, setHeld] = useState(() => ({ key, text: read(key) }))
  // Keyed rather than reset in an effect: the first render after switching
  // ideas must already show the new idea's draft, not the old one's.
  const text = held.key === key ? held.text : read(key)
  const set = useCallback(
    (next: string) => {
      write(key, next)
      setHeld({ key, text: next })
    },
    [key],
  )
  return [text, set]
}
