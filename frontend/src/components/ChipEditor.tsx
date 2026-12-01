import { forwardRef, useEffect, useImperativeHandle, useRef, type KeyboardEvent, type CSSProperties } from 'react'

/**
 * A note box where an @-link reads as a pill, not as its address.
 *
 * The note is still plain Markdown — `[@Title](#/paper/…?mark=…)` is what is
 * saved, searched and shown everywhere else — but in the box the link is one
 * small chip with its name: deleted with one Backspace, opened with a click,
 * never a line of address to scroll past. Everything else is the text you
 * typed, line for line.
 *
 * Uncontrolled underneath (a contentEditable): the DOM is rebuilt from `value`
 * only when the value changes from outside, never while you type, so the caret
 * stays where it is.
 */

const LINK = /\[(@[^\]]+)\]\(((?:#\/|https?:\/\/)[^)\s]+)\)/g

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function chipHtml(label: string, href: string): string {
  // The whole of it: a pill names what it points at, and half a name is a guess.
  const short = label
  return `<span class="chip-ref" contenteditable="false" data-href="${esc(href)}" data-label="${esc(label)}" title="${esc(label)}">${esc(short)}</span>`
}

function toHtml(md: string, lines = false): string {
  // One block per line, so each line can be styled on its own.
  if (lines) return md.split('\n').map((l) => `<div>${toHtml(l) || '<br>'}</div>`).join('')
  let out = ''
  let last = 0
  for (const m of md.matchAll(LINK)) {
    out += esc(md.slice(last, m.index)).replace(/\n/g, '<br>')
    out += chipHtml(m[1], m[2])
    last = (m.index ?? 0) + m[0].length
  }
  out += esc(md.slice(last)).replace(/\n/g, '<br>')
  // A trailing line break needs a second one to show as an empty last line.
  return md.endsWith('\n') ? `${out}<br>` : out
}

/** The box's content back to Markdown. */
export function serialize(root: Node): string {
  let out = ''
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      out += (n.textContent ?? '').replace(/ /g, ' ')
      return
    }
    if (!(n instanceof HTMLElement)) return
    if (n.classList.contains('chip-ref')) {
      out += `[${n.dataset.label ?? n.textContent}](${n.dataset.href ?? ''})`
      return
    }
    if (n.tagName === 'BR') {
      out += '\n'
      return
    }
    const block = n.tagName === 'DIV' || n.tagName === 'P'
    if (block && out && !out.endsWith('\n')) out += '\n'
    n.childNodes.forEach(walk)
  }
  root.childNodes.forEach(walk)
  return out.replace(/\n$/, '')
}

export interface ChipEditorHandle {
  focus: () => void
  el: HTMLDivElement | null
}

const ChipEditor = forwardRef<ChipEditorHandle, {
  value: string
  onChange: (md: string) => void
  placeholder?: string
  className?: string
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void
  onBlur?: () => void
  style?: CSSProperties
  /** Style each line by what it starts with: a class for the line, or null
   *  to carry on the line above's (a continuation). Puts the box in
   *  one-block-per-line mode. */
  lineClass?: (line: string) => string | null
}>(function ChipEditor({ value, onChange, placeholder, className = '', onKeyDown, onBlur, style, lineClass }, ref) {
  const box = useRef<HTMLDivElement>(null)
  const said = useRef<string | null>(null)

  useImperativeHandle(ref, () => ({ focus: () => box.current?.focus(), el: box.current }), [])

  // Rebuilt only when the value did not come from this box.
  useEffect(() => {
    const el = box.current
    if (!el || value === said.current) return
    el.innerHTML = toHtml(value, !!lineClass)
    said.current = value
    paint()
    // Redrawn under the caret (an undo, a rewrite taken): keep typing at the
    // end rather than at the very start, where the browser would put it.
    if (document.activeElement === el) {
      const sel = window.getSelection()
      const r = document.createRange()
      r.selectNodeContents(el)
      r.collapse(false)
      sel?.removeAllRanges()
      sel?.addRange(r)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  /** Class each line in place: the DOM is not rebuilt, so the caret stays. */
  const paint = () => {
    const el = box.current
    if (!el || !lineClass) return
    let prev = ''
    el.childNodes.forEach((n) => {
      if (!(n instanceof HTMLElement) || n.tagName !== 'DIV') return
      const text = (n.textContent ?? '').replace(/\u00a0/g, ' ')
      const own = text.trim() ? lineClass(text) : ''
      const c = own ?? prev
      n.className = `cl-line${c ? ` ${c}` : ''}${own === null && c ? ' cont' : ''}`
      prev = c
    })
  }

  const emit = () => {
    const el = box.current
    if (!el) return
    paint()
    const md = serialize(el)
    said.current = md
    onChange(md)
  }

  return (
    <div
      ref={box}
      className={`chip-editor ${className}${value ? '' : ' empty'}`}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      data-mention=""
      style={style}
      data-placeholder={placeholder}
      onInput={emit}
      onBlur={onBlur}
      onKeyDown={(e) => {
        onKeyDown?.(e)
        if (e.defaultPrevented) return
        // One line break, not a new block: the Markdown stays line for line.
        // (In line mode a new line is a new block, which is what the browser does.)
        if (!lineClass && e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          document.execCommand('insertLineBreak')
        }
      }}
      onPaste={(e) => {
        // Text only: a pasted page's styling has no place in a note.
        e.preventDefault()
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain'))
      }}
      onClick={(e) => {
        const chip = (e.target as HTMLElement).closest('.chip-ref') as HTMLElement | null
        if (!chip) return
        const href = chip.dataset.href ?? ''
        if (href.startsWith('http')) window.open(href, '_blank', 'noopener')
        else window.location.hash = href.slice(1)
      }}
    />
  )
})

export default ChipEditor
