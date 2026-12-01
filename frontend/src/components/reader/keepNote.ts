/** Turning an Ask answer into a note shaped like the ones you write. */


/** A question cut down to a note title: its first line, markup off, whole
 *  words, at most about 80 characters. */
export function shortTitle(text: string): string {
  // NotePad's noteTitle, without importing the editor: the first line, its
  // quote, heading or list marker and inline markup off.
  let t = text.split('\n').find((l) => l.trim()) ?? ''
  for (let i = 0; i < 4; i++) t = t.replace(/^\s*(?:>|#{1,6}|[*+-]|\d+[.)])\s*/, '')
  t = t.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim()
  if (t.length <= 80) return t.replace(/[?:;,.]+$/, '') || t
  return t.slice(0, 80).replace(/\s+\S*$/, '') + '…'
}

/**
 * The answer's headings moved so its top level is `top` (2 = `##`), and a line
 * that is only bold — **Like this** or **Like this:** — made a heading one
 * level below the top, since that is what a model means by it. Code blocks are
 * left as they are: a `#` there is a comment.
 */
export function fitHeadings(text: string, top: number): string {
  const lines = text.trim().split('\n')
  let fence = false
  const isCode = lines.map((l) => {
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return true }
    return fence
  })
  const levels = lines.map((l, i) => (isCode[i] ? 0 : (/^(#{1,6})\s+\S/.exec(l)?.[1].length ?? 0)))
  const min = Math.min(...levels.filter(Boolean), 7)
  const shift = min === 7 ? 0 : top - min
  const bold = min === 7 ? top : Math.min(6, top + 1)
  return lines.map((l, i) => {
    if (isCode[i]) return l
    if (levels[i]) return '#'.repeat(Math.max(1, Math.min(6, levels[i] + shift))) + l.slice(levels[i])
    const b = /^\s*\*\*([^*]+?)\*\*:?\s*$/.exec(l)
    return b ? `${'#'.repeat(bold)} ${b[1].replace(/:$/, '').trim()}` : l
  }).join('\n')
}
