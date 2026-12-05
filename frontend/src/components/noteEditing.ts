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
  // Already wrapped — directly, or outside a mark or another wrapper
  // (`**==x==**` with x selected): take this one off, keep the rest.
  if (a !== b || !hint) {
    let la = a
    let rb = b
    for (let guard = 0; guard < 4; guard++) {
      if (v.slice(la - left.length, la) === left && v.slice(rb, rb + right.length) === right) {
        replace(el, la - left.length, rb + right.length, v.slice(la, rb), a - left.length, b - left.length)
        return
      }
      const head = v.slice(0, la)
      const m = /==(?:\{[a-z]+\})?$/.exec(head)
      const x = INLINE.find((y) => y !== left && head.endsWith(y) && v.slice(rb, rb + y.length) === y)
      if (m && v.slice(rb, rb + 2) === '==') [la, rb] = [la - m[0].length, rb + 2]
      else if (x) [la, rb] = [la - x.length, rb + x.length]
      else break
    }
  }
  // The whole wrapped thing selected, markers and all: unwrap it.
  const sel = v.slice(a, b)
  if (sel.length > left.length + right.length && sel.startsWith(left) && sel.endsWith(right)) {
    const inner = sel.slice(left.length, sel.length - right.length)
    replace(el, a, b, inner, a, a + inner.length)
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
/* Marking: pens, and ◆ concepts                                             */
/* ------------------------------------------------------------------------ */

/** The other inline wrappers a mark can sit outside of or inside: `==**x**==`. */
const INLINE = ['**', '~~', '_', '*', '`', '$']
/**
 * An opening mark: `==`, `=={green}`, or `=={concept}` — a ◆ concept of yours.
 * Spaces after a named pen are part of the opening: `=={pink}  text==` is
 * still a pink mark, not a yellow one reading "{pink}  text".
 */
const OPEN = /==(?:\{(yellow|green|blue|pink|orange|concept)\}[ \t]*)?$/

/**
 * The mark around [a, b), looking through any bold, italic or struck wrapper
 * in between — or a selection that holds the whole `==…==` itself.
 * Returns where its opening and closing `==` sit, and its pen.
 */
function markAround(v: string, a: number, b: number): { open: number; openLen: number; close: number; pen: string } | null {
  // The selection is the whole mark, markers included.
  const sel = v.slice(a, b)
  const whole = /^==(?:\{(yellow|green|blue|pink|orange|concept)\})?([\s\S]+)==$/.exec(sel)
  if (whole && !whole[2].includes('==')) return { open: a, openLen: sel.length - whole[2].length - 2, close: b - 2, pen: whole[1] ?? 'yellow' }
  let la = a
  let rb = b
  for (let guard = 0; guard < 4; guard++) {
    const head = v.slice(0, la)
    const m = OPEN.exec(head)
    if (m && v.slice(rb, rb + 2) === '==') return { open: la - m[0].length, openLen: m[0].length, close: rb, pen: m[1] ?? 'yellow' }
    const w = INLINE.find((x) => head.endsWith(x) && v.slice(rb, rb + x.length) === x)
    if (!w) break
    la -= w.length
    rb += w.length
  }
  return null
}

/**
 * Mark the selection with a pen, or ◆ as a concept. Pressing the same pen
 * again takes the mark off; another pen recolours it. Works through bold and
 * italic either way round (`==**x**==`, `**==x==**`), since the preview reads
 * both.
 */
export function markWith(el: HTMLTextAreaElement, pen: Marker | 'concept') {
  const v = el.value
  const { selectionStart: a, selectionEnd: b } = el
  const open = pen === 'yellow' ? '==' : `=={${pen}}`
  const m = markAround(v, a, b)
  if (m) {
    const innerA = m.open + m.openLen
    const inner = v.slice(innerA, m.close)
    const keep = m.pen === pen ? inner : open + inner + '=='
    const shift = m.pen === pen ? 0 : open.length
    // Keep the same words selected after the change.
    const selA = m.open + shift + Math.max(0, a - innerA)
    replace(el, m.open, m.close + 2, keep, selA, selA + Math.min(b, m.close) - Math.max(a, innerA))
    return
  }
  // Spaces at either end stay outside: `==word ==` does not read as a mark.
  let bb = b
  while (bb > a && /\s/.test(v[bb - 1])) bb--
  let aa = a
  while (aa < bb && /\s/.test(v[aa])) aa++
  if (aa === bb) return wrap(el, open, '==', pen === 'concept' ? 'concept' : 'marked')
  const inner = v.slice(aa, bb)
  replace(el, aa, bb, open + inner + '==', aa + open.length, aa + open.length + inner.length)
}

/** The concepts a note marks ◆ — `=={concept}credit assignment==`. */
export const conceptsIn = (text: string): string[] =>
  [...new Set([...(text || '').matchAll(/==\{concept\}(?=\S)([^\n]*?\S)==/g)]
    .map((m) => m[1].replace(/[*_~`$]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean))]

/* ------------------------------------------------------------------------ */
/* ==highlight== in the rendered markdown                                    */
/* ------------------------------------------------------------------------ */

const MARK_RE = /==(?:\{(yellow|green|blue|pink|orange|concept)\}[ \t]*)?(?=\S)([^\n]*?\S)==/g
const OPEN_RE = /==(?:\{(yellow|green|blue|pink|orange|concept)\}[ \t]*)?(?=\S|$)/

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

function markNode(pen: string | undefined, children: MdNode[]): MdNode {
  const p = pen ?? 'yellow'
  const concept = p === 'concept'
  return {
    type: 'mark',
    data: {
      hName: 'mark',
      hProperties: concept
        ? { className: ['hl-concept'], title: 'A concept of yours — it is in the concept bank' }
        : { className: [`hl-${p}`] },
    },
    children,
  }
}

function splitMarks(t: MdNode): MdNode[] {
  const v = t.value ?? ''
  const out: MdNode[] = []
  let last = 0
  for (const m of v.matchAll(MARK_RE)) {
    const i = m.index ?? 0
    if (i > last) out.push({ type: 'text', value: v.slice(last, i) })
    out.push(markNode(m[1], [{ type: 'text', value: m[2] }]))
    last = i + m[0].length
  }
  if (!out.length) return [t]
  if (last < v.length) out.push({ type: 'text', value: v.slice(last) })
  return out
}

/**
 * A mark that opens in one text node and closes in a later one, with bold,
 * italic, a link or math between: `==**this**==`, `==a _b_ c==`. Markdown
 * parses the inner wrapper first, so the `==` end up in separate text nodes.
 */
function joinAcross(nodes: MdNode[]): MdNode[] {
  const out: MdNode[] = []
  const list = [...nodes]
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    const v = c.type === 'text' ? c.value ?? '' : ''
    const m = c.type === 'text' ? OPEN_RE.exec(v) : null
    if (!m) { out.push(c); continue }
    const after = v.slice((m.index ?? 0) + m[0].length)
    // The close: the first later text node holding `==`, not separated by a
    // line break (marks never span lines).
    let j = -1
    for (let k = i + 1; k < list.length; k++) {
      const n = list[k]
      if (n.type === 'break') break
      if (n.type === 'text') {
        if ((n.value ?? '').includes('\n')) { if ((n.value ?? '').indexOf('==') < 0 || (n.value ?? '').indexOf('\n') < (n.value ?? '').indexOf('==')) break }
        if ((n.value ?? '').includes('==')) { j = k; break }
      }
    }
    if (j < 0 || after.includes('==') || (!after && j === i + 1)) { out.push(c); continue }
    const closeV = list[j].value ?? ''
    const ci = closeV.indexOf('==')
    const before = closeV.slice(0, ci)
    if (/\s$/.test(before) || (!before && /^\s/.test(after))) { out.push(c); continue }
    if ((m.index ?? 0) > 0) out.push({ type: 'text', value: v.slice(0, m.index) })
    const inner: MdNode[] = [
      ...(after ? [{ type: 'text', value: after }] : []),
      ...list.slice(i + 1, j),
      ...(before ? [{ type: 'text', value: before }] : []),
    ]
    out.push(markNode(m[1], inner))
    // What follows the close is read again: it may open another mark.
    list[j] = { type: 'text', value: closeV.slice(ci + 2) }
    i = j - 1
  }
  return out.filter((n) => n.type !== 'text' || n.value)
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
  node.children = out.some((n) => n.type === 'text' && n.value?.includes('==')) ? joinAcross(out) : out
}

/**
 * `==text==` as a highlighter stroke, `=={green}text==` in another pen, and
 * `=={concept}text==` as a ◆ concept of yours. Bold or italic inside or around
 * a mark both work. Code and math are left alone: their text never reaches
 * here as `text` nodes.
 */
export function remarkMark() {
  return (tree: MdNode) => walk(tree)
}
