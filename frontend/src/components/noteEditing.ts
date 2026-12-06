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
 * Marking with a pen, or ◆ as a concept — done while reading a note, on the
 * words chosen there. Works through bold and italic either way round
 * (`==**x**==`, `**==x==**`), since the preview reads both.
 */
/** One change to a note's text: put `text` over [from, to); then select [selA, selB). */
export type TextEdit = { from: number; to: number; text: string; selA: number; selB: number }

/**
 * The change that marks [a, b) of `v` with a pen, or ◆ — the same pen again
 * takes the mark off, another recolours it. Null when only spaces are chosen.
 */
export function markEdit(v: string, a: number, b: number, pen: Marker | 'concept'): TextEdit | null {
  const open = pen === 'yellow' ? '==' : `=={${pen}}`
  const m = markAround(v, a, b)
  if (m) {
    const innerA = m.open + m.openLen
    const inner = v.slice(innerA, m.close)
    const keep = m.pen === pen ? inner : open + inner + '=='
    const shift = m.pen === pen ? 0 : open.length
    // Keep the same words selected after the change.
    const selA = m.open + shift + Math.max(0, a - innerA)
    return { from: m.open, to: m.close + 2, text: keep, selA, selB: selA + Math.min(b, m.close) - Math.max(a, innerA) }
  }
  // Spaces at either end stay outside: `==word ==` does not read as a mark.
  let bb = b
  while (bb > a && /\s/.test(v[bb - 1])) bb--
  let aa = a
  while (aa < bb && /\s/.test(v[aa])) aa++
  if (aa === bb) return null
  const inner = v.slice(aa, bb)
  return { from: aa, to: bb, text: open + inner + '==', selA: aa + open.length, selB: aa + open.length + inner.length }
}

/** The change that takes the mark around [a, b) off, keeping its words; null if none. */
export function unmarkEdit(v: string, a: number, b: number): TextEdit | null {
  const m = markAround(v, a, b)
  if (!m) return null
  const inner = v.slice(m.open + m.openLen, m.close)
  return { from: m.open, to: m.close + 2, text: inner, selA: m.open, selB: m.open + inner.length }
}

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The note with [a, b) on one line: the line breaks a wrapped paragraph has
 *  there become spaces, which is how the page already shows them — so a mark
 *  (which never spans lines) can go round them. Offsets do not move. */
export const oneLine = (v: string, a: number, b: number) =>
  v.slice(0, a) + v.slice(a, b).replace(/[ \t]*\n[ \t]*/g, (m) => ' '.repeat(m.length)) + v.slice(b)

/** Words chosen on the page, in order: plain text, or a formula by its TeX. */
export type Chosen = { text: string } | { tex: string }

/**
 * Where words chosen on the rendered note sit in its markdown: [a, b), or
 * null. The words may run through bold, italic, code or marks in the text,
 * and a formula is found by its TeX between its `$`. Of several places they
 * could be, the first at or after `from` (where the paragraph starts). A
 * choice that falls inside a mark grows to the whole mark; one that holds a
 * mark or cuts across its edge, or runs across lines, is refused.
 */
export function sourceRange(v: string, chosen: string | Chosen[], from = 0): [number, number] | null {
  const parts: Chosen[] = typeof chosen === 'string' ? [{ text: chosen }] : chosen
  // Spaces at either end of the choice are not part of it.
  const trimmed = parts.map((p, i) => ('text' in p
    ? { text: i === 0 ? p.text.trimStart() : i === parts.length - 1 ? p.text.trimEnd() : p.text } : p))
    .filter((p) => !('text' in p) || p.text)
  // A paragraph can be wrapped in its source: one line break inside the words
  // is a space on the page. A blank line is another paragraph.
  if (!trimmed.length || trimmed.some((p) => 'text' in p && /\n\s*\n/.test(p.text))) return null
  const gap = '(?:[*_~`]|==(?:\\{\\w+\\}[ \\t]*)?)*'
  const pattern = trimmed.map((p) => ('tex' in p
    ? `\\$[ \\t]*${escapeRe(p.tex.trim())}[ \\t]*\\$`
    : [...p.text.replace(/\s+/g, ' ')].map((c) => (c === ' ' ? '(?:[ \\t]*\\n[ \\t]*|[ \\t]+)' : escapeRe(c))).join(gap))).join(gap)
  const hits = [...v.matchAll(new RegExp(pattern, 'g'))]
  const hit = hits.find((h) => (h.index ?? 0) >= from) ?? hits[0]
  if (!hit) return null
  let a = hit.index ?? 0
  let b = a + hit[0].length
  for (const m of v.matchAll(MARK_RE)) {
    const s = m.index ?? 0
    const e = s + m[0].length
    const innerA = e - 2 - m[2].length
    if (e <= a || s >= b) continue
    if (s <= a && b <= e) { a = innerA; b = e - 2; break }
    return null
  }
  // A choice that opens or closes bold, italic or code midway takes the whole
  // of it, so the mark nests around it rather than interleaving.
  for (let guard = 0; guard < 6; guard++) {
    // A formula's `_` and `*` are TeX, and code's are code: neither is emphasis.
    const inside = v.slice(a, b).replace(/\$[^$\n]*\$|`[^`\n]*`/g, '')
    const odd = ['**', '~~', '`', '_', '*'].find((w) => {
      const t = w === '*' ? inside.replace(/\*\*/g, '') : inside
      return t.split(w).length % 2 === 0
    })
    if (!odd) break
    if (v.slice(a - odd.length, a) === odd) a -= odd.length
    else if (v.slice(b, b + odd.length) === odd) b += odd.length
    else break  // `learning_rate`: a character, not emphasis
  }
  return [a, b]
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

type Point = { line?: number; column?: number; offset?: number }
type MdNode = {
  type: string; value?: string; identifier?: string; children?: MdNode[]; data?: Record<string, unknown>
  position?: { start: Point; end: Point }
}

/** The markdown being rendered, while it is: so a node's text can be checked
 *  against its source before its offsets are trusted. */
let SOURCE = ''

/** Where in the source the character `i` of a text node sits — known only when
 *  the node's text is its source word for word (no escapes or entities). */
function offsetIn(t: MdNode, i: number): number | undefined {
  const s = t.position?.start.offset
  const e = t.position?.end.offset
  if (s === undefined || e === undefined || SOURCE.slice(s, e) !== t.value) return undefined
  return s + i
}
/** Part [a, b) of a text node, keeping where it sits in the source. */
function part(t: MdNode, a: number, b: number): MdNode {
  const v = (t.value ?? '').slice(a, b)
  const s = offsetIn(t, a)
  return s === undefined ? { type: 'text', value: v }
    : { type: 'text', value: v, position: { start: { offset: s }, end: { offset: s + v.length } } }
}

function markNode(pen: string | undefined, children: MdNode[], offset?: number): MdNode {
  const p = pen ?? 'yellow'
  const concept = p === 'concept'
  return {
    type: 'mark',
    data: {
      hName: 'mark',
      hProperties: {
        ...(concept
          ? { className: ['hl-concept'], title: 'A concept of yours — it is in the concept bank' }
          : { className: [`hl-${p}`] }),
        // Where its `==` opens: the reader finds the mark in the note by it.
        ...(offset === undefined ? {} : { dataSp: offset }),
      },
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
    if (i > last) out.push(part(t, last, i))
    out.push(markNode(m[1], [part(t, i + m[0].length - 2 - m[2].length, i + m[0].length - 2)], offsetIn(t, i)))
    last = i + m[0].length
  }
  if (!out.length) return [t]
  if (last < v.length) out.push(part(t, last, v.length))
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
    if ((m.index ?? 0) > 0) out.push(part(c, 0, m.index ?? 0))
    const inner: MdNode[] = [
      ...(after ? [part(c, v.length - after.length, v.length)] : []),
      ...list.slice(i + 1, j),
      ...(before ? [part(list[j], 0, ci)] : []),
    ]
    out.push(markNode(m[1], inner, offsetIn(c, m.index ?? 0)))
    // What follows the close is read again: it may open another mark.
    list[j] = part(list[j], ci + 2, closeV.length)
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
  return (tree: MdNode, file?: { value?: unknown }) => {
    SOURCE = typeof file?.value === 'string' ? file.value : ''
    walk(tree)
    takeComments(tree)
    SOURCE = ''
  }
}

/* ------------------------------------------------------------------------ */
/* A comment on a mark: a footnote, `=={pink}words==[^c1]` … `[^c1]: …`       */
/* ------------------------------------------------------------------------ */

/** A mark's comment, as the note keeps it: `[^cN]: …`, later lines indented. */
const COMMENT_ID = /^c\d+$/
const defRe = (id: string) => new RegExp(`^\\[\\^${id}\\]: ?(.*(?:\\n    .*)*)\\n?`, 'm')
const unindent = (raw: string) => raw.replace(/\n {4}/g, '\n').trim()
const indented = (text: string) => text.trim().split('\n').map((l, i) => (i ? `    ${l}` : l)).join('\n')

/** The words of comment `id` in `body`; '' when there is none. */
export function commentText(body: string, id: string): string {
  const m = defRe(id).exec(body)
  return m ? unindent(m[1]) : ''
}

/** Read as a footnote by Markdown, shown here as the mark's bubble instead:
 *  the definitions leave the page, and each mark keeps its comment's id. */
function takeComments(tree: MdNode) {
  const kids = tree.children ?? []
  const ids = new Set(kids.filter((n) => n.type === 'footnoteDefinition' && COMMENT_ID.test(n.identifier ?? ''))
    .map((n) => n.identifier as string))
  if (!ids.size) return
  tree.children = kids.filter((n) => !(n.type === 'footnoteDefinition' && ids.has(n.identifier ?? '')))
  const visit = (node: MdNode) => {
    if (!node.children) return
    const out: MdNode[] = []
    for (const c of node.children) {
      if (c.type === 'footnoteReference' && ids.has(c.identifier ?? '')) {
        const prev = out[out.length - 1]
        if (prev?.type === 'mark') {
          const text = commentText(SOURCE, c.identifier as string).replace(/\[@?([^\]]*)\]\([^)]*\)/g, '$1')
          const props = (prev.data?.hProperties ?? {}) as Record<string, unknown>
          prev.data = { ...prev.data, hProperties: {
            ...props, className: [...((props.className as string[]) ?? []), 'has-comment'],
            dataComment: c.identifier, title: text,
          } }
        }
        continue
      }
      visit(c)
      out.push(c)
    }
    node.children = out
  }
  visit(tree)
}

/** The mark whose `==` opens at `start`: its end, and its comment's id if it has one. */
export function markAt(body: string, start: number): { end: number; comment: string } | null {
  const re = new RegExp(MARK_RE.source, 'y')
  re.lastIndex = start
  const m = re.exec(body)
  if (!m) return null
  const end = start + m[0].length
  const ref = /^\[\^(c\d+)\]/.exec(body.slice(end))
  return { end, comment: ref ? ref[1] : '' }
}

/**
 * Put `text` as the comment on the mark opening at `start` — a new footnote
 * when it had none, the same one rewritten when it had, gone when `text` is
 * empty. New definitions go after the note's words, before a drawing's outline.
 */
export function withComment(body: string, start: number, text: string): string {
  const m = markAt(body, start)
  if (!m) return body
  const clean = text.trim()
  if (m.comment) {
    const re = defRe(m.comment)
    if (!clean) {
      const out = body.slice(0, m.end) + body.slice(m.end + m.comment.length + 3)
      return out.replace(re, '').replace(/\n{3,}(?=\[\^c\d+\]:|<!-- drawing|$)/g, '\n\n').replace(/\n+$/, '\n')
    }
    return re.test(body) ? body.replace(re, () => `[^${m.comment}]: ${indented(clean)}\n`)
      : appendDef(body, m.comment, clean)
  }
  if (!clean) return body
  const used = [...body.matchAll(/\[\^c(\d+)\]/g)].map((x) => Number(x[1]))
  const id = `c${used.length ? Math.max(...used) + 1 : 1}`
  return appendDef(body.slice(0, m.end) + `[^${id}]` + body.slice(m.end), id, clean)
}

function appendDef(body: string, id: string, text: string): string {
  const outline = /\n*<!-- drawing\n[\s\S]*?\n-->\s*$/.exec(body)
  const head = outline ? body.slice(0, outline.index) : body
  const tail = outline ? body.slice(outline.index) : ''
  return `${head.trimEnd()}\n\n[^${id}]: ${indented(text)}\n${tail}`
}

/**
 * `data-sp` on what the page shows — paragraphs, list items, headings, marks:
 * where each starts in the note's markdown, so words chosen on the page are
 * looked for there first.
 */
export function rehypeSourceAt() {
  const tags = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'blockquote', 'mark'])
  type H = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: H[]; position?: { start?: Point } }
  const visit = (n: H) => {
    if (n.type === 'element' && n.tagName && tags.has(n.tagName) && n.position?.start?.offset !== undefined) {
      n.properties = { ...n.properties, dataSp: n.position.start.offset }
    }
    n.children?.forEach(visit)
  }
  return (tree: H) => visit(tree)
}

/* ------------------------------------------------------------------------ */
/* Pictures                                                                  */
/* ------------------------------------------------------------------------ */

/** The image files among what was pasted or dropped. */
export const imagesIn = (files: FileList | File[] | null | undefined): File[] =>
  [...(files ?? [])].filter((f) => /^image\/(png|jpe?g|gif|webp)$/.test(f.type))

/**
 * Keep each picture on the server and put it in the note at the cursor, on a
 * line of its own: `![name](/api/notebook/images/…)`.
 */
export async function putImages(el: HTMLTextAreaElement, files: File[], onError: (msg: string) => void) {
  for (const f of files) {
    const fd = new FormData()
    fd.append('file', f)
    try {
      const res = await fetch('/api/notebook/images', { method: 'POST', body: fd })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.detail ?? res.statusText)
      const alt = (f.name || 'image').replace(/\.[a-z0-9]+$/i, '').replace(/[[\]]/g, '') || 'image'
      const v = el.value
      const at = el.selectionEnd
      const before = at > 0 && v[at - 1] !== '\n' ? '\n\n' : ''
      const after = v[at] && v[at] !== '\n' ? '\n\n' : '\n'
      const text = `${before}![${alt}](${body.url})${after}`
      replace(el, at, at, text, at + text.length)
    } catch (e) {
      onError(`Could not add ${f.name || 'the image'} — ${(e as Error).message}`)
    }
  }
}
