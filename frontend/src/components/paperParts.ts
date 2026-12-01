/**
 * The shape of a paper: six parts, the same everywhere in the app.
 *
 * The reader's AI read, the Studio's cards, the review axes, an idea being
 * cooked and the papers map's "same problem, different method" all take a
 * paper apart along these joints, in this order, under these names. The
 * server's copy is `backend/services/structure.py`; keep the two in step.
 */

export type PartKey = 'motivation' | 'hypothesis' | 'problem' | 'method' | 'result' | 'limitation'

export interface PartSpec {
  key: PartKey
  label: string
  /** One glyph, used where a part is marked rather than named — a card's bricks. */
  glyph: string
  /** The highlight hue the reader already paints this part in. */
  hue: string
  hint: string
}

export const PARTS: PartSpec[] = [
  { key: 'motivation', label: 'Motivation', glyph: '①', hue: 'var(--hl-violet)', hint: 'Why it matters: the gap, cost or failure before this work.' },
  { key: 'hypothesis', label: 'Hypothesis', glyph: '②', hue: 'var(--hl-yellow)', hint: 'What the authors bet is true — a claim that could come out false.' },
  { key: 'problem', label: 'Problem formulation', glyph: '③', hue: 'var(--hl-orange)', hint: 'The exact setting: inputs, outputs, objective, assumptions.' },
  { key: 'method', label: 'Method', glyph: '④', hue: 'var(--hl-cyan)', hint: 'What was actually done: the mechanism.' },
  { key: 'result', label: 'Results', glyph: '⑤', hue: 'var(--hl-green)', hint: 'What came out of it, with the numbers that carry it.' },
  { key: 'limitation', label: 'Limitations', glyph: '⑥', hue: 'var(--hl-magenta)', hint: 'Where it breaks, what it does not cover, what is conceded.' },
]

export const PART = Object.fromEntries(PARTS.map((p) => [p.key, p])) as Record<PartKey, PartSpec>

/** Older or neighbouring words for the same parts, as stored before this. */
const ALIAS: Record<string, PartKey> = {
  approach: 'method', solution: 'method', methods: 'method',
  comparison: 'result', results: 'result', findings: 'result', observation: 'result',
  pattern: 'hypothesis', goal: 'hypothesis', formulation: 'problem',
  limitations: 'limitation', conclusion: 'limitation', risk: 'limitation',
}

export const partKey = (word: string): PartKey | '' => {
  const w = (word || '').trim().toLowerCase()
  const k = (ALIAS[w] ?? w) as PartKey
  return PART[k] ? k : ''
}

/** A paper's parts as the server sends them (`structure` on a paper). */
export interface PaperPart {
  key: PartKey
  label: string
  headline: string
  points: string[]
  where: string
  /** 'read' from the AI read, 'parse' from the analysis, '' when unknown. */
  source: string
}

/** A part as a few lines of text: the headline, then its points. */
export const partText = (p?: PaperPart) =>
  p ? [p.headline, ...p.points.map((x) => `· ${x}`)].filter(Boolean).join('\n') : ''

/** How two papers relate part by part, said in one line: "same problem · different method". */
export function partsSay(same: string[] = [], differ: string[] = []): string {
  const name = (k: string) => (PART[partKey(k) as PartKey]?.label ?? k).toLowerCase().replace('problem formulation', 'problem')
  const bits = [
    ...same.filter(partKey).map((k) => `same ${name(k)}`),
    ...differ.filter(partKey).map((k) => `different ${name(k)}`),
  ]
  return bits.join(' · ')
}
