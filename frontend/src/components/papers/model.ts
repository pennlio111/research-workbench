import type { PaperMapEdge, PaperMapNode } from '../../types'
import { partsSay, type PartKey } from '../paperParts'

export type Tie = 'develops' | 'shares' | 'contrasts'

export const TIES: { key: Tie; label: string; hint: string; hue: string }[] = [
  { key: 'develops', label: 'developed', hint: 'One paper takes the other’s idea further. The arrow points to the later one', hue: 'var(--accent)' },
  { key: 'shares', label: 'shared', hint: 'Both work with the same idea, method or data', hue: 'var(--paper-faint)' },
  { key: 'contrasts', label: 'contrasting', hint: 'They answer the same question in opposing ways', hue: 'var(--hl-red)' },
]
export const TIE_HUE = Object.fromEntries(TIES.map((t) => [t.key, t.hue])) as Record<Tie, string>

/** A line as the map draws it: what a model made of it, else what is on record. */
export interface Line {
  id: string
  e: PaperMapEdge
  from: string
  to: string
  kind: Tie
  /** The few words on it. */
  concept: string
  developed: string
  differs: string
  /** Part by part — "same problem · different method" — from the model's
   *  reading where there is one, else from the part-by-part arithmetic. */
  parts: string
  read: boolean
}

/** Where two papers meet and part, by the six parts. */
function partsOf(e: PaperMapEdge): string {
  if (e.tie && ((e.tie.same?.length ?? 0) > 0 || (e.tie.differ?.length ?? 0) > 0)) return partsSay(e.tie.same, e.tie.differ)
  const scored = Object.entries(e.parts ?? {}) as [PartKey, number][]
  const same = scored.filter(([, v]) => v >= 0.3).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => k)
  const differ = same.length ? scored.filter(([, v]) => v < 0.06).sort((a, b) => a[1] - b[1]).slice(0, 1).map(([k]) => k) : []
  return partsSay(same, differ)
}

export function lineOf(e: PaperMapEdge): Line {
  const t = e.tie
  if (t) {
    const to = t.kind === 'develops' && t.later ? t.later : e.b
    return {
      id: e.id, e, from: to === e.a ? e.b : e.a, to, kind: t.kind,
      concept: t.concept, developed: t.developed, differs: t.differs, parts: partsOf(e), read: true,
    }
  }
  const grew = e.kind === 'cited' && ['extends', 'advances', 'applies'].includes(e.relation ?? '')
  return {
    id: e.id, e, from: e.src ?? e.a, to: e.dst ?? e.b,
    kind: grew ? 'develops' : e.relation === 'contradicts' ? 'contrasts' : 'shares',
    concept: e.shared[0] ?? (e.kind === 'cited' ? e.relation ?? 'cites' : ''),
    developed: grew ? e.delta ?? '' : '', differs: '', parts: partsOf(e), read: false,
  }
}

/** What a paper is called in passing: "T-DEED: ..." is T-DEED. */
export const callName = (title: string) => {
  const head = title.split(':')[0].trim()
  return head.length <= 26 ? head : `${head.slice(0, 24).trimEnd()}…`
}

/** A title over two lines of a label. */
export function twoLines(title: string, chars = 25): string[] {
  const out: string[] = []
  let cur = ''
  for (const w of title.split(/\s+/)) {
    if (cur && `${cur} ${w}`.length > chars) {
      out.push(cur)
      cur = w
      if (out.length === 2) break
    } else cur = cur ? `${cur} ${w}` : w
  }
  if (out.length < 2 && cur) out.push(cur)
  const whole = out.join(' ')
  if (whole.length < title.trim().length) out[out.length - 1] = `${out[out.length - 1].slice(0, chars - 1).trimEnd()}…`
  return out.map((l) => (l.length > chars + 4 ? `${l.slice(0, chars + 2)}…` : l))
}

export const radius = (n: PaperMapNode) => 6.5 + Math.min(7, n.degree) * 0.85
