import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../api'
import { chipHtml } from './ChipEditor'
import { useStore } from '../store'

/**
 * @ in any note or comment box links to something in the workbench.
 *
 * Typing @ and a few letters offers papers, ideas, notebook notes and projects;
 * picking one writes `[@Title](#/…)` at the cursor — a plain Markdown link, so
 * it survives being saved anywhere as text, renders as a link wherever notes
 * are shown, and opens the thing it names in one click.
 *
 * One listener for the whole app rather than a prop on every box: a textarea
 * gets it wherever it is, and so does any input marked `data-mention`. A box
 * where @ means something else (a prompt editor, code) opts out with
 * `data-no-mention`.
 */

type Hit = { kind: 'paper' | 'idea' | 'note' | 'project' | 'mark' | 'concept' | 'new-concept'; title: string; href: string; sub: string
  /** A paper as other papers cite it: "Huang et al., 2025". */
  cite?: string
  /** A mark of yours: its number on its paper. */
  seq?: number }

/** @, an optional scope — /p papers, /n notes, /c comments, /i ideas, /k
 *  concepts — then the words. A concept name is often two or three words, so
 *  in /k spaces are allowed; anywhere, credit-assignment means "credit assignment". */
const TRIGGER_K = /(^|[\s(])@\/(k)\s?([^@[\]()/\n]{0,60})$/
const TRIGGER = /(^|[\s(])@(?:\/([pncik])\s?)?([^\s@[\]()/]{0,40})$/
const match = (text: string) => TRIGGER_K.exec(text) ?? TRIGGER.exec(text)
const SCOPES: { key: string; label: string; kinds: string }[] = [
  { key: '', label: 'all', kinds: '' },
  { key: 'k', label: '/k concepts', kinds: 'concept' },
  { key: 'c', label: '/c comments', kinds: 'mark' },
  { key: 'n', label: '/n notes', kinds: 'note' },
  { key: 'p', label: '/p papers', kinds: 'paper' },
  { key: 'i', label: '/i ideas', kinds: 'idea' },
]
/** The paper being read, if any: what the picker ranks things near. */
const nearPaper = () => /#\/paper\/([^/?#]+)/.exec(window.location.hash)?.[1] ?? ''
const GLYPH: Record<Hit['kind'], string> = { paper: '📄', idea: '💡', note: '✎', project: '◍', mark: '◆', concept: '❖', 'new-concept': '＋' }

type Field = HTMLTextAreaElement | HTMLInputElement

const eligible = (el: EventTarget | null): el is Field =>
  !!el && ((el instanceof HTMLTextAreaElement) || (el instanceof HTMLInputElement && el.dataset.mention !== undefined))
  && !(el as HTMLElement).closest('[data-no-mention]') && !(el as Field).readOnly

/** A rich note box (ChipEditor) — the @ goes in as a pill there. */
const richBox = (el: EventTarget | null): HTMLElement | null =>
  el instanceof HTMLElement && el.isContentEditable ? (el.closest('[data-mention]') as HTMLElement | null) : null

/** In a rich box: the text before the caret in the text node it sits in. */
function richCaret(): { node: Text; offset: number; x: number; y: number } | null {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount || !sel.isCollapsed) return null
  const node = sel.anchorNode
  if (!node || node.nodeType !== Node.TEXT_NODE) return null
  const r = sel.getRangeAt(0).getBoundingClientRect()
  return { node: node as Text, offset: sel.anchorOffset, x: r.left, y: r.bottom }
}

/** Where the caret is on screen, by laying the text out in a hidden copy. */
function caretAt(el: Field): { x: number; y: number } {
  const r = el.getBoundingClientRect()
  if (el instanceof HTMLInputElement) return { x: r.left + 8, y: r.bottom }
  const cs = getComputedStyle(el)
  const m = document.createElement('div')
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingLeft',
    'paddingRight', 'borderTopWidth', 'borderLeftWidth', 'boxSizing', 'whiteSpace', 'wordWrap'] as const) {
    m.style[p] = cs[p]
  }
  m.style.position = 'fixed'
  m.style.visibility = 'hidden'
  m.style.width = `${el.clientWidth}px`
  m.style.whiteSpace = 'pre-wrap'
  m.style.left = `${r.left}px`
  m.style.top = `${r.top}px`
  m.textContent = el.value.slice(0, el.selectionStart ?? 0)
  const mark = document.createElement('span')
  mark.textContent = '​'
  m.appendChild(mark)
  document.body.appendChild(m)
  const s = mark.getBoundingClientRect()
  document.body.removeChild(m)
  const lh = parseFloat(cs.lineHeight) || 18
  return { x: Math.min(s.left, r.right - 40), y: Math.min(s.top - el.scrollTop + lh, r.bottom) }
}

/** Set a controlled field's value so React hears it, and put the caret after. */
function replace(el: Field, from: number, to: number, text: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const next = el.value.slice(0, from) + text + el.value.slice(to)
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, next)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  const at = from + text.length
  el.setSelectionRange(at, at)
  el.focus()
}

export default function Mentions() {
  const projectId = useStore((s) => s.projectId)
  const projects = useStore((s) => s.projects)
  const [open, setOpen] = useState<{ el: Field | HTMLElement; start: number; q: string; scope: string; len: number; x: number; y: number; node?: Text } | null>(null)
  const [hits, setHits] = useState<Hit[]>([])
  const [at, setAt] = useState(0)
  const state = useRef({ open, hits, at })
  state.current = { open, hits, at }

  // Watch every eligible box for an @ just before the caret.
  useEffect(() => {
    const onInput = (e: Event) => {
      const rich = richBox(e.target)
      if (rich) {
        const c = richCaret()
        const m = c ? match((c.node.textContent ?? '').slice(0, c.offset)) : null
        if (!c || !m) {
          if (state.current.open?.el === rich) setOpen(null)
          return
        }
        const len = m[0].length - m[1].length
        setOpen({ el: rich, node: c.node, start: c.offset - len, q: m[3], scope: m[2] ?? '', len, x: c.x, y: c.y })
        setAt(0)
        return
      }
      const el = e.target
      if (!eligible(el)) return
      const caret = el.selectionStart ?? 0
      const m = match(el.value.slice(0, caret))
      if (!m) {
        if (state.current.open?.el === el) setOpen(null)
        return
      }
      const pos = caretAt(el)
      // What is replaced on picking: the @, the scope, and the words.
      const len = m[0].length - m[1].length
      setOpen({ el, start: caret - len, q: m[3], scope: m[2] ?? '', len, x: pos.x, y: pos.y })
      setAt(0)
    }
    const onBlur = (e: FocusEvent) => {
      const o = state.current.open
      if (o && (o.el === e.target || o.el.contains(e.target as Node))) window.setTimeout(() => setOpen(null), 150)
    }
    document.addEventListener('input', onInput, true)
    document.addEventListener('focusout', onBlur, true)
    return () => {
      document.removeEventListener('input', onInput, true)
      document.removeEventListener('focusout', onBlur, true)
    }
  }, [])

  // ↑ ↓ ⏎ Tab Esc, taken before the box's own handlers see them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { open: o, hits: h, at: i } = state.current
      if (!o || (e.target !== o.el && !o.el.contains(e.target as Node))) return
      if (e.key === 'Escape') {
        setOpen(null)
      } else if (e.key === 'ArrowDown' && h.length) {
        setAt(Math.min(h.length - 1, i + 1))
      } else if (e.key === 'ArrowUp' && h.length) {
        setAt(Math.max(0, i - 1))
      } else if ((e.key === 'Enter' || e.key === 'Tab') && h.length && !e.metaKey && !e.ctrlKey) {
        // ⇧⏎ cites a paper by its reference tag, as papers cite each other.
        void pick(h[i], e.shiftKey && !!h[i].cite)
      } else {
        return
      }
      e.preventDefault()
      e.stopPropagation()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  // Search as the query changes.
  useEffect(() => {
    if (!open) return
    const q = open.q.trim().toLowerCase()
    const key = projects.find((p) => p.id === projectId)?.key ?? ''
    let live = true
    const t = window.setTimeout(async () => {
      const out: Hit[] = []
      // Nearest and newest first, in the scope asked for — with nothing typed,
      // what you wrote on this paper rather than the library's first paper.
      const onlyConcepts = open.scope === 'k'
      const words = q.replace(/[-_]+/g, ' ').trim()
      const kinds = SCOPES.find((x) => x.key === open.scope)?.kinds || 'mark,note,paper,idea,project'
      const [found, concepts] = await Promise.all([
        onlyConcepts ? Promise.resolve([]) : api.find(q, { project: projectId, limit: 8, kinds, near: nearPaper() })
          .then((r) => r.results).catch(() => []),
        !open.scope || onlyConcepts ? api.searchConcepts(words, onlyConcepts ? 8 : 3).catch(() => []) : Promise.resolve([]),
      ])
      // Concepts lead when they match what is typed: citing an idea is what
      // ties a comment into the concept map.
      const cs: Hit[] = concepts.map((c) => ({ kind: 'concept', title: c.name, href: `#/concepts?c=${c.id}`,
        sub: `concept${c.papers ? ` · ${c.papers} paper${c.papers === 1 ? '' : 's'}` : ''}${c.origin === 'mine' ? ' · yours' : ''}` }))
      if (words && !concepts.some((c) => c.key === words.toLowerCase() || c.name.toLowerCase() === words.toLowerCase())
        && words.length >= 2 && (onlyConcepts || !open.scope)) {
        const make: Hit = { kind: 'new-concept', title: words, href: '', sub: 'new concept — added to the shared vocabulary' }
        if (onlyConcepts) cs.push(make)
        else cs.splice(Math.min(cs.length, 3), 0, make)
      }
      out.push(...cs.filter((h) => h.kind === 'concept'))
      found.forEach((h) => out.push({ kind: h.kind, title: h.title, href: h.href, sub: h.sub, cite: h.cite, seq: h.seq }))
      // Making one is offered last: the existing entries come first.
      out.push(...cs.filter((h) => h.kind === 'new-concept'))
      void key
      if (live) setHits(out)
    }, q ? 160 : 0)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [open?.q, open?.scope, open?.el, projectId, projects]) // eslint-disable-line react-hooks/exhaustive-deps

  const pick = async (h?: Hit, asCite = false) => {
    const o = state.current.open
    if (!o || !h) return
    if (h.kind === 'new-concept') {
      // Made (or found, if the name is already an entry) before it is cited.
      const r = await api.ensureConcept(h.title).catch(() => null)
      if (!r) return
      if (state.current.open !== o) setOpen(o)
      h = { kind: 'concept', title: r.concept.name, href: `#/concepts?c=${r.concept.id}`, sub: '' }
      if (r.made) useStore.getState().toast(`New concept “${r.concept.name}” — it is on the concept map wherever you cite it`, 'ok')
    }
    // What it is called in passing: "FooNet: Fast Ranking…" is FooNet.
    const clean = h.title.replace(/[[\]()]/g, '').replace(/\s+/g, ' ').trim()
    const head = clean.split(':')[0].trim()
    const label = asCite && h.cite ? h.cite
      : h.kind === 'mark' && h.seq ? `#${h.seq} ${clean.slice(0, 60)}`
      : (h.kind === 'paper' && head.length >= 3 && head.length <= 40 ? head : clean).slice(0, 80)
    if (o.node) {
      // A rich box: the @-text becomes a pill, followed by a space. The text
      // node it was typed in may have gone since the list opened (the box was
      // redrawn, or the wait for a new concept outlived it): find the @ at the
      // caret again rather than cut a range out of a node that is not there.
      let node: Text = o.node
      let { start, len } = o
      const still = node.isConnected && o.el.contains(node) && start >= 0 && start + len <= node.length
        && node.data.charAt(start) === '@'
      if (!still) {
        const c = richCaret()
        const m = c && o.el.contains(c.node) ? match(c.node.data.slice(0, c.offset)) : null
        if (!c || !m) {
          setOpen(null)
          return
        }
        len = m[0].length - m[1].length
        node = c.node
        start = c.offset - len
      }
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + len)
      range.deleteContents()
      const tpl = document.createElement('template')
      tpl.innerHTML = chipHtml(`@${label}`, h.href)
      const chip = tpl.content.firstChild as Node
      const space = document.createTextNode('\u00a0')
      range.insertNode(space)
      range.insertNode(chip)
      const sel = window.getSelection()
      const after = document.createRange()
      after.setStart(space, 1)
      after.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(after)
      o.el.dispatchEvent(new Event('input', { bubbles: true }))
      ;(o.el as HTMLElement).focus()
    } else {
      replace(o.el as Field, o.start, o.start + o.len, `[@${label}](${h.href}) `)
    }
    setOpen(null)
  }

  if (!open) return null
  return createPortal(
    <div className="mention-pop" style={{ left: Math.max(8, Math.min(open.x, window.innerWidth - 340)), top: Math.min(open.y + 4, window.innerHeight - 280) }}
      onMouseDown={(e) => e.preventDefault()}>
      <div className="mention-head">
        {SCOPES.map((sc) => (
          <button key={sc.key} className={`mention-scope${open.scope === sc.key ? ' on' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen({ ...open, scope: sc.key })}
            title={sc.key ? `Type @/${sc.key} to search only ${sc.label.slice(3)}` : 'Everything'}>
            {sc.label}
          </button>
        ))}
      </div>
      {hits.length === 0 ? (
        <div className="mention-empty">{open.q ? 'nothing by that name' : 'type to search'}</div>
      ) : (
        hits.map((h, i) => (
          <button key={`${h.kind}${h.href}${h.title}`} className={`mention-hit k-${h.kind}${i === at ? ' on' : ''}`}
            onMouseEnter={() => setAt(i)} onClick={() => void pick(h)}>
            <span className="mention-glyph">{GLYPH[h.kind]}</span>
            <span className="mention-text">
              <span className="mention-title">{h.kind === 'new-concept' ? `New concept “${h.title}”` : h.title}</span>
              <span className="mention-sub">{h.sub}</span>
            </span>
            {h.cite && (
              <span className="mention-cite" role="button" title="Cite it by its reference tag (⇧⏎)"
                onClick={(e) => {
                  e.stopPropagation()
                  void pick(h, true)
                }}>
                ({h.cite})
              </span>
            )}
          </button>
        ))
      )}
      <div className="mention-foot">↑↓ choose · ⏎ link · ⇧⏎ cite a paper as (Author, year) · @/k concepts, spaces allowed · Esc</div>
    </div>,
    document.body,
  )
}

/**
 * Plain text with its inline links made live: `[@Title](#/…)` and ordinary
 * `[text](url)` become links, everything else stays as typed. For the places
 * that show a note as text rather than Markdown.
 */
export function LinkedText({ text }: { text: string }): ReactNode {
  const out: ReactNode[] = []
  const re = /\[([^\]]+)\]\(((?:#\/|https?:\/\/)[^)\s]+)\)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const internal = m[2].startsWith('#/')
    out.push(
      <a key={m.index} className={`inline-ref${m[1].startsWith('@') ? ' mention' : ''}`} href={m[2]}
        target={internal ? undefined : '_blank'} rel={internal ? undefined : 'noreferrer'} onClick={(e) => e.stopPropagation()}>
        {m[1]}
      </a>,
    )
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return <>{out}</>
}
