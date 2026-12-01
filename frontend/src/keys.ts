/**
 * Whether a keystroke belongs to the text the user is typing.
 *
 * Every app-wide shortcut asks this first. A text box owns its keys: ⌥← and
 * ⌥→ move by word, ⌘Z undoes typing, ⌘[ indents in some editors, digits and
 * letters are characters. A shortcut that fires anyway is not a shortcut, it
 * is the app taking the keyboard away mid-sentence.
 */
const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', ''])

export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  if (el.isContentEditable) return true
  // A drawing owns its keys too: R draws a rectangle there, Delete removes a
  // shape, Esc puts a tool down — none of them is the page's.
  if (el.closest?.('.excalidraw, [data-keeps-keys]')) return true
  const tag = el.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') return TEXT_INPUTS.has(((el as HTMLInputElement).type || '').toLowerCase())
  return false
}

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

/**
 * A Ctrl-chord the text box owns.
 *
 * Shortcuts here accept ⌘ or Ctrl so they work on every platform. On a Mac,
 * though, Ctrl-letters are the system's text-editing keys in every text field
 * — ⌃K deletes to the end of the line, ⌃F moves forward a character, ⌃A and ⌃E
 * jump to the line's ends. While typing, those are left to the field.
 */
export function textOwnsChord(e: KeyboardEvent): boolean {
  return MAC && e.ctrlKey && !e.metaKey && isTyping(e.target)
}

/**
 * Home and End that move the cursor, in every text box.
 *
 * On a Mac a text field treats Home and End as scrolling keys — they move the
 * view to the top or bottom and leave the cursor where it was; line start and
 * end are ⌘← and ⌘→. Anyone reaching for Home/End expects the cursor to go
 * there, as it does everywhere else, so on a Mac the app gives them that:
 *
 *   Home / End           start / end of the current line
 *   ⇧Home / ⇧End         the same, extending the selection
 *   ⌘Home / ⌘End         start / end of the whole text (⇧ to select)
 *
 * Elsewhere the platform already does exactly this, so nothing is installed.
 * Lines are the text's own lines; a long line wrapped by the box counts as one.
 */
export function installTextHomeEnd(): void {
  if (!MAC || typeof document === 'undefined') return
  document.addEventListener(
    'keydown',
    (e) => {
      if ((e.key !== 'Home' && e.key !== 'End') || e.altKey || e.defaultPrevented) return
      const el = e.target
      const field =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && TEXT_INPUTS.has((el.type || '').toLowerCase()) && el.type !== 'number')
      if (!field) return
      const box = el as HTMLTextAreaElement | HTMLInputElement
      const start = box.selectionStart
      const end = box.selectionEnd
      if (start == null || end == null) return
      e.preventDefault()

      const v = box.value
      const backward = box.selectionDirection === 'backward'
      // The end that moves is the one the cursor is at; the other stays put.
      const anchor = start === end ? start : backward ? end : start
      const head = start === end ? start : backward ? start : end
      const toEnd = e.key === 'End'
      let to: number
      if (e.metaKey || e.ctrlKey) to = toEnd ? v.length : 0
      else if (toEnd) {
        const nl = v.indexOf('\n', head)
        to = nl === -1 ? v.length : nl
      } else to = v.lastIndexOf('\n', head - 1) + 1

      if (e.shiftKey) {
        box.setSelectionRange(Math.min(anchor, to), Math.max(anchor, to), to < anchor ? 'backward' : 'forward')
      } else {
        box.setSelectionRange(to, to)
      }
    },
    true,
  )
}
