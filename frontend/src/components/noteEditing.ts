/**
 * Markdown editing on a plain textarea: the formatting helpers behind the note
 * pad's toolbar and keys.
 *
 * A textarea rather than a rich-text editor, on purpose. Notes are stored as
 * markdown and read back as markdown everywhere, Chinese is typed through an
 * IME that rich editors handle badly, and what you see while writing is the
 * text you will get. The helpers only make the markdown quick to type.
 *
 * Every change goes through `insertText`, so ⌘Z undoes a toolbar press the
 * same way it undoes typing.
 */

/** Highlighter colours a note can mark text with, the reader's own pens. */
export const MARKERS = ['yellow', 'green', 'blue', 'pink', 'orange'] as const
export type Marker = (typeof MARKERS)[number]

/** Replace [a, b) with `text`, then select [selA, selB). Undoable. */
export function replace(el: HTMLTextAreaElement, a: number, b: number, text: string, selA: number, selB = selA) {
  el.focus()
  el.setSelectionRange(a, b)
  // execCommand keeps the browser's undo stack; setRangeText is the fallback
  // where it is not supported, and fires the input event React listens for.
  if (!document.execCommand('insertText', false, text)) {
    el.setRangeText(text, a, b, 'end')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  el.setSelectionRange(selA, selB)
}

/**
 * Wrap the selection in `left`…`right`, or unwrap it if it is already wrapped.
 * With nothing selected, insert the pair around `hint`, selected, so typing
 * replaces it.
 */
export function wrap(el: HTMLTextAreaElement, left: string, right = left, hint = '') {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  if (v.slice(a - left.length, a) === left && v.slice(b, b + right.length) === right && (a !== b || !hint)) {
    replace(el, a - left.length, b + right.length, v.slice(a, b), a - left.length, b - left.length)
    return
  }
  const inner = a === b ? hint : v.slice(a, b)
  replace(el, a, b, left + inner + right, a + left.length, a + left.length + inner.length)
}

/** The whole lines the selection touches, as [start, end) offsets. */
function lineSpan(v: string, a: number, b: number): [number, number] {
  const start = v.lastIndexOf('\n', a - 1) + 1
  let end = v.indexOf('\n', b > a && v[b - 1] === '\n' ? b - 1 : b)
  if (end < 0) end = v.length
  return [start, end]
}

const LIST_MARK = /^(\s*)(?:[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> ?)/

/**
 * Give every selected line `prefix`, or take it away if they all have it.
 * `numbered` numbers them 1, 2, 3…; a heading replaces any heading already
 * there.
 */
export function linePrefix(el: HTMLTextAreaElement, prefix: string, numbered = false) {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  const [s, e] = lineSpan(v, a, b)
  const lines = v.slice(s, e).split('\n')
  const heading = /^#{1,6} $/.test(prefix)
  const has = (l: string) =>
    numbered ? /^\s*\d+[.)] /.test(l) : heading ? l.startsWith(prefix) : l.trimStart().startsWith(prefix)
  const off = lines.every((l) => !l.trim() || has(l))
  const out = lines.map((l, i) => {
    if (!l.trim() && lines.length > 1) return l
    if (off) {
      return numbered ? l.replace(/^(\s*)\d+[.)] /, '$1') : heading ? l.slice(prefix.length) : l.replace(prefix, '')
    }
    const bare = heading ? l.replace(/^#{1,6} /, '') : l.replace(LIST_MARK, '$1')
    const indent = bare.match(/^\s*/)?.[0] ?? ''
    return indent + (numbered ? `${i + 1}. ` : prefix) + bare.slice(indent.length)
  })
  const text = out.join('\n')
  // One line: keep the cursor where it was in the words. Several: select them.
  if (lines.length === 1) {
    const shift = text.length - (e - s)
    const at = Math.max(s, b + shift)
    replace(el, s, e, text, at)
  } else {
    replace(el, s, e, text, s, s + text.length)
  }
}

/** Put a block on lines of its own, with the cursor `at` characters into it. */
export function block(el: HTMLTextAreaElement, text: string, at = text.length) {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  const before = a === 0 || v[a - 1] === '\n' ? (a > 1 && v[a - 2] !== '\n' ? '\n' : '') : '\n\n'
  const after = v[b] === undefined || v[b] === '\n' ? '' : '\n'
  replace(el, a, b, before + text + after, a + before.length + at)
}

/**
 * Enter inside a list, checklist or quote carries the marker on to the next
 * line, numbered one on; Enter on an empty item ends the list. Returns whether
 * it handled the key.
 */
export function continueList(el: HTMLTextAreaElement): boolean {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  if (a !== b) return false
  const start = v.lastIndexOf('\n', a - 1) + 1
  const line = v.slice(start, a)
  const m = line.match(/^(\s*)([-*+] \[[ xX]\] |[-*+] |(\d+)([.)]) |> ?)/)
  if (!m) return false
  if (line.length === m[0].length) {
    // An empty item: end the list rather than start another.
    replace(el, start, a, '', start)
    return true
  }
  let mark = m[2]
  if (m[3]) mark = `${Number(m[3]) + 1}${m[4]} `
  else if (/\[[xX]\]/.test(mark)) mark = mark.replace(/\[[xX]\]/, '[ ]')
  const text = '\n' + m[1] + mark
  replace(el, a, a, text, a + text.length)
  return true
}

/** Tab and ⇧Tab indent and outdent the selected lines by two spaces. */
export function indent(el: HTMLTextAreaElement, out: boolean) {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  const [s, e] = lineSpan(v, a, b)
  const lines = v.slice(s, e).split('\n')
  const moved = lines.map((l) => (out ? l.replace(/^ {1,2}|^\t/, '') : '  ' + l))
  const text = moved.join('\n')
  const first = moved[0].length - lines[0].length
  if (a === b) replace(el, s, e, text, Math.max(s, a + first))
  else replace(el, s, e, text, s, s + text.length)
}

/** Tick or untick the checklist item the cursor is on. */
export function toggleCheck(el: HTMLTextAreaElement): boolean {
  const v = el.value
  const a = el.selectionStart
  const start = v.lastIndexOf('\n', a - 1) + 1
  const m = v.slice(start).match(/^\s*[-*+] \[([ xX])\] /)
  if (!m) return false
  const at = start + m[0].indexOf('[') + 1
  replace(el, at, at + 1, m[1] === ' ' ? 'x' : ' ', a)
  return true
}

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/g

/**
 * How much is written. Chinese has no spaces between words, so counting
 * space-separated runs calls a paragraph of it "2 words": characters are
 * counted for CJK, words for everything else.
 */
export function measure(s: string): string {
  const cjk = (s.match(CJK) ?? []).length
  const words = s
    .replace(CJK, ' ')
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  const parts = []
  if (cjk) parts.push(`${cjk} 字`)
  if (words || !cjk) parts.push(words === 1 ? '1 word' : `${words} words`)
  return parts.join(' · ')
}

/* ------------------------------------------------------------------------ */
/* ==highlight== in the rendered markdown                                    */
/* ------------------------------------------------------------------------ */

const MARK_RE = /==(?:\{(yellow|green|blue|pink|orange)\})?(?=\S)([^\n]*?\S)==/g

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

function splitMarks(t: MdNode): MdNode[] {
  const v = t.value ?? ''
  const out: MdNode[] = []
  let last = 0
  for (const m of v.matchAll(MARK_RE)) {
    const i = m.index ?? 0
    if (i > last) out.push({ type: 'text', value: v.slice(last, i) })
    out.push({
      type: 'mark',
      data: { hName: 'mark', hProperties: { className: [`hl-${m[1] ?? 'yellow'}`] } },
      children: [{ type: 'text', value: m[2] }],
    })
    last = i + m[0].length
  }
  if (!out.length) return [t]
  if (last < v.length) out.push({ type: 'text', value: v.slice(last) })
  return out
}

function walk(node: MdNode) {
  if (!node.children) return
  const out: MdNode[] = []
  for (const c of node.children) {
    if (c.type === 'text' && c.value?.includes('==')) out.push(...splitMarks(c))
    else {
      walk(c)
      out.push(c)
    }
  }
  node.children = out
}

/**
 * `==text==` as a highlighter stroke, and `=={green}text==` in another pen.
 * Code and math are left alone: their text never reaches here as `text` nodes.
 */
export function remarkMark() {
  return (tree: MdNode) => walk(tree)
}
