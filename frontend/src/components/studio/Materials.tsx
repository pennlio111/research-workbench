import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { openPage, openSplit } from '../../desk'
import { LinkedText } from '../Mentions'
import { api } from '../../api'
import { plainTitle } from '../../plainTitle'
import { useStore, withToast } from '../../store'
import type { Annotation, Guide as AiRead, Idea, Note, Trajectory } from '../../types'
import { PART, PARTS, partText, type PaperPart, type PartKey } from '../paperParts'
import { Markdown, Modal, Spinner } from '../ui'

/**
 * The Studio as a kitchen.
 *
 *   pantry        raw materials: papers, passages you sent from the reader,
 *                 what the trajectory learned, open questions, where the
 *                 literature stops
 *   prep station  a raw material becomes a card once you take it out. You
 *                 write on it: for a paper, its method, its hypothesis, what
 *                 it found and your own take; for anything else, your note.
 *                 Cards are kept with the project, a stack to play with.
 *   the pot       the cards you are cooking with right now, your own take,
 *                 and how to cook them. The model cooks exactly that mix.
 *   the pass      what comes out: dishes, with what they were made from.
 */

/** A part's chip says its name, short — not a number to learn. */
const PART_WORD: Record<string, string> = {
  motivation: 'Motiv', hypothesis: 'Hyp', problem: 'Problem', method: 'Method', result: 'Result', limitation: 'Limit',
  body: 'What', starts_from: 'From', expected_signal: 'Signal', rationale: 'Why', risk: 'Risk', made: 'Made',
  comments: 'Notes',
}

export type MatKind =
  | 'paper' | 'own' | 'note' | 'sharpened'
  | 'mark' | 'intuition' | 'idea'
  | 'state' | 'learned' | 'question'
  | 'edge' | 'limit' | 'gap' | 'clash'

export interface Material {
  id: string
  kind: MatKind
  /** What it says, in a line or two (a paper's title). */
  text: string
  /** The passage, when `text` is your note on it. */
  quote?: string
  /** For a paper: what it did, in one line. */
  gist?: string
  /** A note's or an idea's own words, as markdown: used whole, never cut up. */
  md?: string
  /** The papers an idea was made from — it is shown under each of them. */
  paperIds?: string[]
  /** Written by a model, not by you: marked so in the pantry. */
  ai?: boolean
  /** Where it came from, small. */
  from?: string
  paperId?: string
  /** For something sent from the reader: the mark it was sent from, and its
   *  page (1-based), so it can be found on the paper again. */
  markId?: string
  page?: number
  /** A mark of yours: what you said it is — a role, a ◆ concept — and
   *  whether it was also sent as an idea (💡). */
  role?: string
  concept?: string
  sent?: boolean
  edition?: string
  /** A note's own sections, by its headings — what a note card is cut into. */
  sections?: { key: string; label: string; text: string }[]
}

/** One point of a section: a line of it, the smallest brick. */
export interface Bit { key: string; text: string }

/** A section's points: each line (bullet or not) is one. */
export const bitsOf = (v: string | undefined) =>
  (v ?? '').split('\n').map((l) => l.replace(/^\s*[·•\-*]\s*/, '').trim()).filter(Boolean)

/** Each source gets its own colour, the same wherever it shows — so every
 *  ingredient in the pot can be traced back to the paper it came from. */
const SOURCE_COLOURS = [
  'var(--hl-violet)', 'var(--hl-cyan)', 'var(--hl-orange)', 'var(--hl-green)',
  'var(--hl-magenta)', 'var(--hl-yellow)', 'var(--hl-lime)', 'var(--hl-red)',
]
export const sourceColour = (c: Material) => {
  const k = c.paperId || c.id
  let h = 0
  for (let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0
  return SOURCE_COLOURS[h % SOURCE_COLOURS.length]
}
const srcStyle = (c: Material) => ({ '--src': sourceColour(c) }) as React.CSSProperties

/** A material taken out of the pantry and written on. */
export interface PrepCard extends Material {
  prep: Record<string, string>
  /** The whole card is in the pot. */
  inPot: boolean
  /** Or just some of its sections — a paper's method without the rest of it. */
  potSections?: string[]
  /** Or single points out of a section, copied in as they read when picked. */
  potBits?: Bit[]
  /** On a pot entry: the sections it is cut down to. */
  part?: string[]
  at?: string
}

export const KIND_LABEL: Record<MatKind, string> = {
  paper: 'paper',
  own: 'your own',
  note: 'my note',
  sharpened: '⚖ sharpened idea',
  mark: 'your mark',
  intuition: '💡 idea',
  idea: 'idea',
  state: 'now',
  learned: 'learned',
  question: 'your open question',
  edge: '✦ left open',
  limit: '✦ limitation',
  gap: '✦ uncovered',
  clash: '✦ disagreement',
}

/** The reader's own words for a mark of yours: its role, else ◆ concept,
 *  else a comment — and 💡 when it was sent to Studio as well. */
const ROLE_LABEL: Record<string, string> = { claim: '◆ claim', challenge: '? challenge', dig: '⇄ compare', example: '▤ example' }
export const labelOf = (m: Material): string => {
  if (m.kind !== 'mark') return KIND_LABEL[m.kind]
  const what = (m.role && ROLE_LABEL[m.role]) || (m.concept ? '❖ concept' : '✎ comment')
  return m.sent ? `${what} · 💡` : what
}

/** What you write on a card. A paper is taken apart; anything else gets a note. */
export interface PrepField {
  key: string
  label: string
  /** One letter on a card: whether it is written. */
  short: string
  /** How the field is named to the model. */
  ask: string
  ph: string
}
/** A paper card is the paper in the app's six parts (components/paperParts.ts),
 *  then your reading of it and your own ideas — so a brick in the pot is
 *  always one joint of an argument: one paper's method under another's
 *  hypothesis, one's problem with another's limitation. */
const PAPER_FIELDS: PrepField[] = [
  ...PARTS.map((p) => ({
    key: p.key, label: p.label, short: PART_WORD[p.key] ?? p.glyph, ask: `Their ${p.label.toLowerCase()}`, ph: p.hint,
  })),
  { key: 'mine', label: 'Your take, written earlier', short: 'Take', ask: 'My comment', ph: 'Insights, doubts, what to steal, how it meets your project.' },
]
/** Card sections written before the six parts, under their part's key now. */
const RENAMED: Record<string, string> = { findings: 'result' }
const upgrade = (c0: PrepCard): PrepCard => {
  // Notes were once cut into their headings; they are whole now.
  const c = WHOLE.includes(c0.kind) && (c0.sections?.length || c0.potSections?.length)
    ? { ...c0, sections: [], potSections: [], potBits: [] } : c0
  const moved = Object.keys(RENAMED).filter((k) => k in (c.prep ?? {}))
  if (!moved.length && !c.potSections?.some((k) => k in RENAMED) && !c.potBits?.some((b) => b.key in RENAMED)) return c
  const prep = { ...c.prep }
  for (const k of moved) {
    if (!prep[RENAMED[k]]?.trim()) prep[RENAMED[k]] = prep[k]
    delete prep[k]
  }
  return {
    ...c, prep,
    potSections: c.potSections?.map((k) => RENAMED[k] ?? k),
    potBits: c.potBits?.map((b) => ({ ...b, key: RENAMED[b.key] ?? b.key })),
  }
}
const NOTE_FIELDS: PrepField[] = [
  { key: 'mine', label: 'My note', short: 'Mine', ask: 'My comment', ph: 'Why it matters, what it makes you think, what you would do with it.' },
]
/** Set on a card once it has been drafted from the parse, so it is not redrafted. */
const DRAFTED = '_drafted'
/** A card's sections: a paper's six parts and your reading; a note's own
 *  sections, by its headings (then your comment); anything else, a note. */
export const fieldsFor = (k: MatKind, m?: { sections?: Material['sections']; prep?: Record<string, string> }): PrepField[] => {
  // A paper is its six parts. Your ideas are written at the stove, not on
  // the paper: a take typed here before is still shown, nothing new is asked.
  if (k === 'paper') return PAPER_FIELDS.filter((f) => f.key !== 'mine' || !!m?.prep?.mine?.trim())
  if (k !== 'note' && m?.sections?.length) {
    return [
      ...m.sections.map((sec) => ({
        key: sec.key, label: sec.label, short: PART_WORD[sec.key] ?? (sec.label.split(/\s+/)[0] ?? '•').slice(0, 7),
        ask: k === 'sharpened' ? `The sharpened idea, ${sec.label}` : k === 'idea' || k === 'intuition' ? `The idea, ${sec.label.toLowerCase()}` : sec.label, ph: '',
      })),
      { ...NOTE_FIELDS[0], label: 'My comment', ask: 'My comment on the note now' },
    ]
  }
  return NOTE_FIELDS
}

/** A note's text as plain words: no Markdown marks, links by name, the
 *  drawing's place and its hidden outline left out (the outline is the
 *  drawing in words, so it is kept, as words). */
function noteText(body: string, title: string): string {
  const outline = /<!-- drawing\n([\s\S]*?)\n-->/.exec(body || '')?.[1] ?? ''
  const lines = (body || '').replace(/\n*<!-- drawing\n[\s\S]*?\n-->\s*$/, '')
    .replace(/!\[drawing\]\(#drawing\)/g, '')
    .replace(/\[@?([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>~]+/g, '')
    .split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines[0] && lines[0] === title.replace(/^[#>\s]+/, '').trim()) lines.shift()
  const text = lines.join(' · ')
  return outline ? `${text}${text ? ' · ' : ''}[drawing: ${outline.replace(/\n/g, '; ')}]` : text
}

/** One line: a summary's bullets read as a run of clauses, not a list. */
const flat = (s: string) =>
  s.replace(/\s*\n+\s*[-*•]?\s*/g, ' · ').replace(/\s+[-–—]\s+[-*•]\s+/g, ' — ').replace(/\s+/g, ' ').trim()

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

/** A material, as the model is handed it: what it is, and what you wrote on it. */
/** A mark of yours, said to the model as what it is. */
const markWhat = (m: Material) => {
  const what = m.role === 'claim' ? 'my note on a claim the paper makes'
    : m.role === 'challenge' ? 'my challenge to the paper'
    : m.role === 'dig' ? 'my comparison with other work'
    : m.role === 'example' ? 'my note on an example or result in the paper'
    : m.concept ? `a concept I marked in the paper ("${m.concept}")`
    : 'my comment on a passage'
  return m.sent ? `${what}, which I also took as an idea` : what
}

export const describe = (m: Material & { prep?: Record<string, string>; part?: string[] }) => {
  const part = m.part?.length
    ? `only the ${fieldsFor(m.kind, m).filter((f) => m.part!.includes(f.key)).map((f) => f.label.toLowerCase()).join(' and ')} of ${m.kind === 'paper' ? 'a paper' : 'it'}`
    : ''
  const where = [
    part || (m.kind === 'intuition' ? 'an idea I took from reading'
      : m.kind === 'mark' ? markWhat(m)
      : m.kind === 'own' ? 'my own finding'
      : m.kind === 'edge' ? 'what the AI read of a paper found it leaves open'
      : m.kind === 'limit' ? 'a limitation the AI read of a paper found it admits'
      : KIND_LABEL[m.kind]),
    m.from,
  ].filter(Boolean).join(', ')
  const lines = [`- (${where}) ${m.text}${m.quote ? ` — on the passage: "${m.quote}"` : ''}`]
  // A note cut into sections is handed over section by section, below.
  const bySections = (m.kind === 'note' || m.kind === 'sharpened') && !!m.sections?.length && !!m.prep
  if (m.gist && !bySections) lines.push(m.kind === 'note' ? `  It says: ${flat(m.gist)}` : `  What it did: ${flat(m.gist)}`)
  fieldsFor(m.kind, m).forEach((f) => {
    const v = m.prep?.[f.key]?.trim()
    if (v) lines.push(`  ${f.ask}: ${flat(v)}`)
  })
  return lines.join('\n')
}

/** Where an idea came from, said on its pantry item. */
const IDEA_FROM: Record<string, string> = {
  llm: 'cooked at the pass', manual: 'written by you', discussion: '⚖ left open by a discussion', repo: 'from the repo',
}

/** An idea from the bank, as something to cook with. One sent from the
 *  reader keeps its passage and the page it was on. */
export const ideaMaterial = (i: Idea): Material => {
  const reading = i.origin === 'reading'
  const page = reading ? i.body.match(/p\. (\d+)\s*$/)?.[1] : undefined
  return {
    id: `idea-${i.id}`,
    kind: reading ? 'intuition' : 'idea',
    text: flat([i.title, i.hypothesis].filter(Boolean).join(' — ')),
    quote: reading && i.starts_from && i.starts_from !== i.title ? flat(i.starts_from) : undefined,
    from: reading
      ? `${clip(i.source_papers?.[0]?.title ?? 'a paper', 50)}${page ? ` · p. ${page}` : ''}`
      : [IDEA_FROM[i.origin] ?? 'the pass', i.source_papers?.length ? `from ${clip(i.source_papers[0].title, 50)}${i.source_papers.length > 1 ? ` +${i.source_papers.length - 1}` : ''}` : '',
        i.status === 'dropped' ? 'set aside' : ''].filter(Boolean).join(' · '),
    paperId: i.source_paper_ids?.[0],
    paperIds: i.source_paper_ids ?? [],
    ai: i.origin === 'llm' || i.origin === 'discussion',
    md: ideaWhole(i),
    ...(reading ? { markId: i.origin_ref?.startsWith('ann_') ? i.origin_ref : undefined, page: page ? Number(page) : undefined } : {}),
  }
}

/** An idea as itself, whole: what it is, and the claim, method and signal it
 *  states — not the papers it was made from (it names them; it does not
 *  repeat them) — then your comments on it. */
function ideaWhole(i: Idea): string {
  const what = (i.body ?? '').split(/\n*Made from:\n/)[0].replace(/^\s*>\s?/gm, '').trim()
  const said = (label: string, t?: string) => (t?.trim() && !what.includes(t.trim()) ? `**${label}:** ${t.trim()}` : '')
  return [
    what,
    said('Hypothesis', i.hypothesis), said('Method', i.method), said('Expected signal', i.expected_signal),
    (i.notes ?? []).length ? `**Your comments**\n${(i.notes ?? []).map((n) => `- ${n.text}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

/** A sharpened idea as raw material: one item, cut into its elements, each
 *  its own section — so the whole idea goes in the pot, or just its method. */
export const sharpenedMaterial = (i: Idea): Material => {
  const body = Object.fromEntries([...(i.body ?? '').matchAll(/\*\*(\w[\w ]*):\*\*\s*([^\n]+)/g)].map((m) => [m[1].toLowerCase(), m[2].trim()]))
  const parts: [string, string, string][] = [
    ['motivation', 'Motivation', body.motivation ?? ''],
    ['hypothesis', 'Hypothesis', i.hypothesis ?? ''],
    ['problem', 'Problem', body.problem ?? body['problem formulation'] ?? ''],
    ['method', 'Method', i.method ?? ''],
    ['result', 'Results', i.expected_signal ?? ''],
    ['limitation', 'Limitations', body.limitations ?? ''],
  ]
  return {
    id: `idea-${i.id}`,
    kind: 'sharpened',
    text: i.title,
    gist: i.hypothesis || undefined,
    from: `⚖ discussion${i.status === 'dropped' ? ' · set aside' : ''}`,
    ai: true,
    paperIds: i.source_paper_ids ?? [],
    md: [i.body, i.hypothesis && `**Hypothesis:** ${i.hypothesis}`, i.method && `**Method:** ${i.method}`,
      i.expected_signal && `**Expected result:** ${i.expected_signal}`].filter(Boolean).join('\n\n'),
    sections: parts.filter(([, , t]) => t).map(([key, label, text]) => ({ key, label, text })),
  }
}

/** Where on its paper a material sent from the reader is: the mark it came
 *  from, on whichever edition it was made on; or, when that mark has since
 *  been deleted, its page with the passage in the find box. */
export async function locate(m: Material): Promise<string | null> {
  if (!m.paperId) return null
  if (m.markId) {
    if (m.kind === 'mark') return `/paper/${m.paperId}?${m.edition ? `ed=${m.edition}&` : ''}mark=${m.markId}`
    const eds = ['', 'zh', 'fine'] as const
    const found = await Promise.all(eds.map((e) => api.annotations(m.paperId!, e)
      .then((ms) => ms.some((a) => a.id === m.markId)).catch(() => false)))
    const at = found.findIndex(Boolean)
    if (at >= 0) return `/paper/${m.paperId}?${eds[at] ? `ed=${eds[at]}&` : ''}mark=${m.markId}`
    useStore.getState().toast('Its mark was deleted from the paper — showing the passage it came from', 'ok')
  }
  const words = (m.quote || m.text || '').replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ')
  const q = new URLSearchParams()
  if (m.page) q.set('page', String(m.page))
  if (words) q.set('find', words)
  return `/paper/${m.paperId}?${q}`
}

// ---------------------------------------------------------------------------

/**
 * The pantry. Reading reaches it only when you send it: what you marked with
 * 💡 idea in the reader is here, the rest of your highlights stay in the paper.
 */
export function useMaterials(projectId: string, t: Trajectory | null | undefined,
                             ideas: Idea[] | null,
                             extra: { gaps: string[]; contradictions: string[] } | null,
                             across: { gaps: string[]; clashes: string[] } | null,
                             workingSet: string[] = []) {
  const [fetched, setFetched] = useState<{ papers: Material[]; rest: Material[] } | null>(null)

  const load = useCallback(async () => {
    const [q, ps, ns] = await Promise.all([
      api.openQuestions(projectId, 6).catch(() => null),
      api.papers({ project: projectId }).catch(() => null),
      api.thoughts({ project: projectId, limit: 200 }).catch(() => null),
    ])
    const rest: Material[] = []
    // Your notes are ingredients too — a summary, a take, a question you wrote.
    // An open question is listed once, under its own shelf.
    // Verdicts are judgements on a paper, not ingredients: left out.
    ;(ns?.thoughts ?? []).filter((t) => !(t.kind === 'question' && !t.answered_by) && !(t.tags ?? []).includes('verdict')).forEach((t) => {
      const body = noteText(t.body, t.title)
      rest.push({
        id: `note-${t.id}`, kind: 'note',
        text: plainTitle(t.title || body.split(' · ')[0] || 'untitled'),
        // A note is one piece of your thinking: used whole, never cut up.
        gist: body ? clip(body, 1200) : undefined,
        md: t.body,
        // The papers it is about: a note on one paper sits under that paper.
        paperIds: [...new Set((t.anchors as unknown as { target_kind: string; target_id: string }[] | undefined ?? [])
          .filter((a) => a.target_kind === 'paper').map((a) => a.target_id))],
        from: ['notebook', (t.updated_at || t.created_at || '').slice(0, 10)].filter(Boolean).join(' · '),
      })
    })
    q?.questions.forEach((x) => rest.push({ id: `q-${x.id}`, kind: 'question', text: flat(x.title || x.body), from: 'notebook' }))
    // A paper brings its skeleton (its six parts), your notes on it and your
    // ideas from it — not your highlights, their comments, claims or concepts,
    // nor the AI read's points: those stay in the reader.
    const papers: Material[] = (ps?.papers ?? []).map((p) => ({
      id: `paper-${p.id}`,
      kind: 'paper',
      text: p.title,
      gist: p.tldr ? flat(p.tldr) : undefined,
      from: [p.author_line, p.year].filter(Boolean).join(' · '),
      paperId: p.id,
      // carried for sorting only
      ...({ _star: p.starred, _at: p.added_here ?? p.added_at } as object),
    }))
    setFetched({ papers, rest })
  }, [projectId])

  useEffect(() => {
    setFetched(null)
    void load()
  }, [load])

  const all = useMemo(() => {
    if (t === undefined || fetched === null || ideas === null) return null
    // Papers: the working set first, then the starred, then the newest.
    const rank = (m: Material) => {
      const x = m as Material & { _star?: boolean; _at?: string }
      return [workingSet.includes(m.paperId ?? '') ? 0 : 1, x._star ? 0 : 1, x._at ?? ''] as const
    }
    const papers = [...fetched.papers].sort((a, b) => {
      const [a1, a2, a3] = rank(a)
      const [b1, b2, b3] = rank(b)
      return a1 - b1 || a2 - b2 || b3.localeCompare(a3)
    })
    const out: Material[] = [...papers]
    // The ideas you have chosen are raw material too, whole: sharpened ones
    // first, then the rest, newest first. Ideas sent from reading are listed
    // under their paper already, and ones on the trajectory there.
    const sharp = (i: Idea) => i.origin === 'discussion' && !!i.rationale?.startsWith('Sharpened')
    // An idea is an ingredient once you have chosen it: kept, committed,
    // written yourself, or saved from a discussion. One the model cooked that
    // you have not kept stays on the pass (Served); one set aside stays set
    // aside — neither is yours to cook with yet.
    const chosen = (i: Idea) => i.status !== 'dropped' && !(i.origin === 'llm' && i.status === 'seed')
    const pantryIdea = (i: Idea) => i.origin !== 'reading' && !i.promoted_node && chosen(i)
    const newest = (a: Idea, b: Idea) => (b.created_at ?? '').localeCompare(a.created_at ?? '')
    // One item per sharpened idea: copies saved before saving advanced a
    // single card are folded into the newest.
    const seenTitle = new Set<string>()
    out.push(...ideas.filter((i) => pantryIdea(i) && sharp(i)).sort(newest)
      .filter((i) => !seenTitle.has(i.title.trim().toLowerCase()) && !!seenTitle.add(i.title.trim().toLowerCase()))
      .map(sharpenedMaterial))
    // What a discussion left open is a question, not an idea.
    const leftOpen = (i: Idea) => i.origin === 'discussion' && !sharp(i)
    out.push(...ideas.filter((i) => pantryIdea(i) && !sharp(i) && !leftOpen(i)).sort(newest).map(ideaMaterial))
    out.push(...ideas.filter((i) => pantryIdea(i) && leftOpen(i)).sort(newest).map((i) => ({
      ...ideaMaterial(i), kind: 'question' as MatKind,
    })))
    // Ideas you sent while reading (💡): yours, so they sit under their paper.
    out.push(...ideas
      .filter((i) => i.origin === 'reading' && i.status !== 'dropped' && !i.promoted_node && !i.origin_ref?.startsWith('unsent:'))
      .map(ideaMaterial))
    if (t) {
      const cur = t.nodes.find((n) => n.node_id === t.project.current_state)
      if (cur) out.push({ id: `s-${cur.node_id}`, kind: 'state', text: flat([cur.title, cur.summary].filter(Boolean).join(' — ')), from: `${cur.node_id} · where the project is` })
      t.nodes.filter((n) => n.kind === 'observation').sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 8)
        .forEach((n) => out.push({ id: `o-${n.node_id}`, kind: 'learned', text: flat([n.title, n.summary].filter(Boolean).join(' — ')), from: n.node_id }))
    }
    out.push(...fetched.rest)
    ;(across?.gaps ?? []).forEach((g, i) => out.push({ id: `ag-${i}`, kind: 'gap', text: flat(g), from: 'across the papers' }))
    ;(across?.clashes ?? []).forEach((g, i) => out.push({ id: `ac-${i}`, kind: 'clash', text: flat(g), from: 'across the papers' }))
    ;(extra?.gaps ?? []).forEach((g, i) => out.push({ id: `g-${i}`, kind: 'gap', text: flat(g), from: 'last cook' }))
    ;(extra?.contradictions ?? []).forEach((g, i) => out.push({ id: `c-${i}`, kind: 'clash', text: flat(g), from: 'last cook' }))
    return out.filter((m) => m.text)
  }, [t, fetched, ideas, extra, across, workingSet])

  return { all, reload: load }
}

// ---------------------------------------------------------------------------

const strip = (m: Material): Material => {
  const { id, kind, text, quote, gist, from, paperId, sections, markId, page, role, concept, sent, edition } = m
  return { id, kind, text, quote, gist, from, paperId, ...(sections ? { sections } : {}),
    ...(markId ? { markId, page, edition } : {}), ...(role ? { role } : {}), ...(concept ? { concept } : {}), ...(sent ? { sent } : {}) }
}

/**
 * The prep station and the pot: every card you prepared, kept with the
 * project, and which of them are in the pot. Saved a moment after each change.
 */
export function useKitchen(projectId: string) {
  const [cards, setCards] = useState<PrepCard[] | null>(null)
  const cur = useRef<PrepCard[]>([])
  const loaded = useRef(false)
  const pending = useRef<{ pid: string; t: number } | null>(null)

  const flush = useCallback(() => {
    const p = pending.current
    if (!p) return
    clearTimeout(p.t)
    pending.current = null
    void api.saveKitchen(p.pid, cur.current)
      .catch(() => useStore.getState().toast('Could not save the prep station — your last change may be lost', 'err'))
  }, [])

  const queue = useCallback((pid: string) => {
    if (pending.current) clearTimeout(pending.current.t)
    pending.current = { pid, t: window.setTimeout(flush, 600) }
  }, [flush])

  useEffect(() => {
    let live = true
    loaded.current = false
    setCards(null)
    api.kitchen(projectId)
      .then((r) => {
        if (!live) return
        let c = r.cards ?? []
        if (c.length === 0) {
          // The table this page used to keep in the browser, carried over once.
          try {
            const old = JSON.parse(localStorage.getItem(`wb.table.${projectId}`) ?? '[]') as Material[]
            if (old.length) {
              c = old.map((m) => ({ ...strip(m), prep: {}, inPot: true, at: new Date().toISOString() }))
              localStorage.removeItem(`wb.table.${projectId}`)
              cur.current = c
              queue(projectId)
            }
          } catch {
            /* nothing to carry over */
          }
        }
        // Marks and AI-read points are no longer ingredients; a paper's
        // reading is no longer one of its parts.
        c = c.filter((x) => !['mark', 'edge', 'limit'].includes(x.kind)).map(upgrade).map((x) => ({
          ...x,
          potSections: x.potSections?.filter((k) => k !== 'reading'),
          potBits: x.potBits?.filter((b) => b.key !== 'reading'),
        }))
        cur.current = c
        loaded.current = true
        setCards(c)
      })
      .catch(() => {
        if (!live) return
        cur.current = []
        setCards([])
      })
    const leave = () => flush()
    window.addEventListener('beforeunload', leave)
    return () => {
      live = false
      window.removeEventListener('beforeunload', leave)
      flush()
    }
  }, [projectId, flush, queue])

  const commit = useCallback((f: (xs: PrepCard[]) => PrepCard[]) => {
    if (!loaded.current) return
    const next = f(cur.current)
    cur.current = next
    setCards(next)
    queue(projectId)
  }, [projectId, queue])

  const list = cards ?? []
  // A note comes with its sections already written: they are its own words.
  const fresh = (m: Material, inPot: boolean): PrepCard =>
    ({ ...strip(m), prep: Object.fromEntries((m.sections ?? []).map((sec) => [sec.key, sec.text])), inPot, at: new Date().toISOString() })

  /** Note cards prepped before notes had sections take them now, from the
   *  note as it stands; a section already written on is left as it is. */
  const adopt = useCallback((all: Material[] | null) => {
    if (!all || !loaded.current) return
    const cut = (k: MatKind) => !WHOLE.includes(k) && k !== 'paper'
    const byId = new Map(all.filter((m) => cut(m.kind) && m.sections?.length).map((m) => [m.id, m]))
    if (!cur.current.some((c) => cut(c.kind) && byId.has(c.id) && !c.sections?.length)) return
    commit((xs) => xs.map((c) => {
      const m = byId.get(c.id)
      if (!cut(c.kind) || !m || c.sections?.length) return c
      const prep = { ...c.prep }
      m.sections!.forEach((sec) => { if (!prep[sec.key]?.trim()) prep[sec.key] = sec.text })
      return { ...c, sections: m.sections, prep }
    }))
  }, [commit])

  return {
    cards,
    adopt,
    /** What is in the pot. */
    /** What the model cooks: whole cards, and cards cut down to the sections
     *  you put in on their own. */
    items: list.filter(potted).map((c): PrepCard => {
      if (c.inPot) return c
      const secs = c.potSections ?? []
      const prep: Record<string, string> = {}
      secs.forEach((k) => { if (c.prep[k]) prep[k] = c.prep[k] })
      ;(c.potBits ?? []).filter((b) => !secs.includes(b.key))
        .forEach((b) => { prep[b.key] = [prep[b.key], `· ${b.text}`].filter(Boolean).join('\n') })
      return { ...c, gist: undefined, part: Object.keys(prep), prep }
    }),
    /** One point of a section in or out of the pot. */
    setBit: (id: string, bit: Bit, on: boolean) => commit((xs) => xs.map((c) => {
      if (c.id !== id) return c
      const have = (c.potBits ?? []).filter((b) => !(b.key === bit.key && b.text === bit.text))
      return { ...c, potBits: on ? [...have, bit] : have }
    })),
    /** One section of a card in or out of the pot, on its own. */
    setSection: (id: string, key: string, on: boolean) => commit((xs) => xs.map((c) => {
      if (c.id !== id) return c
      const have = c.potSections ?? []
      // Taking a section out of a whole card leaves the rest of it in.
      if (!on && c.inPot) {
        return { ...c, inPot: false, potSections: fieldsFor(c.kind, c).map((f) => f.key).filter((k) => k !== key && c.prep[k]?.trim()) }
      }
      return { ...c, potSections: on ? [...new Set([...have, key])] : have.filter((k) => k !== key) }
    })),
    card: (id: string) => list.find((c) => c.id === id),
    has: (id: string) => !!list.find((c) => c.id === id)?.inPot,
    /** Take it out of the pantry onto the prep station (and into the pot). */
    add: (m: Material, inPot = false) => commit((xs) => (xs.some((c) => c.id === m.id)
      ? xs.map((c) => (c.id === m.id ? { ...c, inPot: inPot || c.inPot } : c))
      // Back from the pantry: as it was put away, notes and all.
      : [shelf.has(m.id) ? { ...shelf.get(m.id)!, inPot, at: new Date().toISOString() } : fresh(m, inPot), ...xs])),
    /** In or out of the pot; a material not prepared yet is taken out first. */
    toggle: (m: Material) => commit((xs) => (xs.some((c) => c.id === m.id)
      ? xs.map((c) => (c.id === m.id ? { ...c, inPot: !c.inPot } : c))
      : [fresh(m, true), ...xs])),
    setPot: (id: string, inPot: boolean) => commit((xs) => xs.map((c) => (c.id === id ? { ...c, inPot, potSections: [], potBits: [] } : c))),
    putIn: (ms: Material[]) => commit((xs) => {
      let out = xs.map((c) => (ms.some((m) => m.id === c.id) ? { ...c, inPot: true } : c))
      ms.filter((m) => !xs.some((c) => c.id === m.id)).forEach((m) => { out = [fresh(m, true), ...out] })
      return out
    }),
    update: (id: string, patch: { text?: string; prep?: Record<string, string> }) => commit((xs) => xs.map((c) => (c.id === id
      ? { ...c, ...(patch.text !== undefined ? { text: patch.text } : {}), prep: patch.prep ? { ...c.prep, ...patch.prep } : c.prep }
      : c))),
    /** Off the prep station (and out of the pot). What was written on it is
     *  kept aside for the session: prep it again and it comes back as it was. */
    remove: (id: string) => commit((xs) => {
      const c = xs.find((x) => x.id === id)
      if (c) shelf.set(id, { ...c, inPot: false, potSections: [], potBits: [] })
      return xs.filter((x) => x.id !== id)
    }),
    /** Every card back to the pantry, each kept aside as above. */
    clearAll: () => commit((xs) => {
      xs.forEach((c) => shelf.set(c.id, { ...c, inPot: false, potSections: [], potBits: [] }))
      return []
    }),
    /** Empty the pot; the cards stay on the prep station. */
    clear: () => commit((xs) => xs.map((c) => ({ ...c, inPot: false, potSections: [], potBits: [] }))),
  }
}
export type Kitchen = ReturnType<typeof useKitchen>

/** Cards taken off the prep station this session, by id, with what was written
 *  on them — so taking one off never loses your notes. */
const shelf = new Map<string, PrepCard>()

/** Anything of the card is in the pot. */
const potted = (c: PrepCard) => c.inPot || !!c.potSections?.length || !!c.potBits?.length

/** Drag payloads between the pantry, the prep station and the pot. */
export const DRAG_MAT = 'text/x-material'
export const DRAG_CARD = 'text/x-prep'
/** One section of a card: `${cardId}|${sectionKey}`. */
export const DRAG_PART = 'text/x-prep-part'
/** One point of a section: JSON `{ id, key, text }`. */
export const DRAG_BIT = 'text/x-prep-bit'
const dragsKitchen = (e: React.DragEvent) =>
  [DRAG_MAT, DRAG_CARD, DRAG_PART, DRAG_BIT].some((t) => e.dataTransfer.types.includes(t))
const splitPart = (v: string) => {
  const i = v.lastIndexOf('|')
  return [v.slice(0, i), v.slice(i + 1)] as const
}

// ---------------------------------------------------------------------------

const GROUPS: { title: string; kinds: MatKind[]; cap: number; empty: string }[] = [
  { title: 'Papers', kinds: ['paper'], cap: 5, empty: 'No papers in this project yet.' },
  { title: 'Notes', kinds: ['note'], cap: 5, empty: 'No notes in this project yet — write one in the Notebook.' },
  { title: 'Ideas', kinds: ['sharpened', 'idea'], cap: 5, empty: 'No ideas chosen yet — keep (✓) one at the pass, write your own, or save one from a discussion.' },
  { title: 'Your open questions', kinds: ['question'], cap: 5, empty: 'No open questions in the notebook.' },
  { title: 'Your trajectory', kinds: ['state', 'learned'], cap: 3, empty: 'Nothing on the trajectory yet.' },
  { title: '✦ Across the papers', kinds: ['gap', 'clash'], cap: 3, empty: 'Read across the papers to find what none attempt, and where they disagree.' },
]

/** What nests under its paper in the pantry. */
const NESTS: MatKind[] = ['mark', 'intuition', 'edge', 'limit']

/** Kinds used whole — never cut into parts: your notes, and ideas. */
const WHOLE: MatKind[] = ['note', 'idea', 'sharpened', 'intuition']

/** The paper an item sits under, if it is about one paper: a mark or AI-read
 *  point on it, a note about it, an idea of yours made from it. A note about
 *  several papers or none, and any idea a model made, keeps its own row. */
const underPaper = (m: Material): string | undefined => {
  if (NESTS.includes(m.kind)) return m.paperId
  if (m.kind === 'note' && m.paperIds?.length === 1) return m.paperIds[0]
  // An idea you wrote from one paper sits under it; one a model made — cooked
  // or sharpened — draws on several papers or your own thinking, and keeps
  // the Ideas row.
  if (m.kind === 'idea' && !m.ai && m.paperIds?.length === 1) return m.paperIds[0]
  return undefined
}

/** What sits under a paper, in a few words: your notes on it, your ideas from it. */
const pieceLine = (ms: Material[]) => {
  const notes = ms.filter((m) => m.kind === 'note').length
  const ideas = ms.filter((m) => m.kind === 'idea' || m.kind === 'sharpened' || m.kind === 'intuition').length
  return [
    notes && `${notes} note${notes === 1 ? '' : 's'}`,
    ideas && `${ideas} idea${ideas === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ')
}

/** One row of the pantry: click to prep it, + to drop it in the pot. */
function Raw({ m, kitchen, onPrep, pieces, child }: {
  m: Material
  kitchen: Kitchen
  onPrep: (id: string) => void
  pieces?: React.ReactNode
  child?: boolean
}) {
  const c = kitchen.card(m.id)
  const navigate = useNavigate()
  return (
    <div className={`sb-clue kc-raw ${m.kind}${m.role ? ` role-${m.role}` : m.concept ? ' role-concept' : ''}${c ? ' on' : ''}${child ? ' kc-kid' : ''}`} draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_MAT, JSON.stringify(strip(m)))
        e.dataTransfer.effectAllowed = 'copy'
      }}>
      <div className="kc-raw-body">
        <button className="kc-raw-main"
          onClick={() => {
            // Click again and it goes: off the prep station and out of the pot.
            // What you wrote on its card is kept for the session — prep it
            // again and the card comes back as it was.
            if (c) return kitchen.remove(m.id)
            kitchen.add(m)
            onPrep(m.id)
          }}
          title={[m.text, m.gist, m.quote && `“${m.quote}”`, m.from,
            m.kind === 'edge' || m.kind === 'limit' ? 'From the AI read of the paper: what its parse found the paper leaves open, or the limits it admits — not a mark of yours' : undefined, '', c ? 'On the prep station — click to take it off (your notes on it are kept)' : 'Click to prep it into a card']
            .filter((x) => x !== undefined).join('\n')}>
          {child && <span className="sb-clue-kind">{labelOf(m)}</span>}
          {m.kind === 'paper' && m.paperId ? (
            // The title opens the paper (⌘-click: beside); the rest of the row preps it.
            <span className="sb-clue-text kc-clamp kc-paper-title kc-paper-link" role="link" tabIndex={0}
              title="Open the paper (⌘-click: beside)"
              onClick={(e) => {
                e.stopPropagation()
                if (e.metaKey || e.ctrlKey) openSplit(`/paper/${m.paperId}`, m.text)
                else openPage(`/paper/${m.paperId}`, m.text, navigate)
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.stopPropagation()
                openPage(`/paper/${m.paperId}`, m.text, navigate)
              }}>{m.text}</span>
          ) : (
            <span className="sb-clue-text kc-clamp">
              {m.ai && <span className="kc-ai" title="Written by a model — cooked at the stove or sharpened in a discussion">AI</span>}
              {m.text}
            </span>
          )}
          {(c || (m.from && !child)) && (
            <span className="sb-clue-from">
              {c && <span className="kc-state">{c.inPot ? '● in pot' : potted(c) ? '◐ part in pot' : '✓ prepped'}{m.from && !child ? ' · ' : ''}</span>}
              {!child && m.from && clip(m.from, 48)}
            </span>
          )}
        </button>
        {pieces}
      </div>
      {m.kind === 'paper' && m.paperId && (
        <button className="kc-raw-locate" title="Open the paper" aria-label="Open the paper"
          onClick={() => openPage(`/paper/${m.paperId}`, m.text, navigate)}>↗</button>
      )}
      {(m.kind === 'intuition' || m.kind === 'mark') && m.paperId && (
        <button className="kc-raw-locate" title="Show it on the paper — the passage you sent it from"
          aria-label="Show it on the paper"
          onClick={async () => {
            const to = await locate(m)
            if (to) navigate(to)
          }}>↗</button>
      )}
      {c && potted(c) ? (
        <button className="kc-raw-pot out" onClick={() => kitchen.setPot(m.id, false)}
          title="Take it out of the pot" aria-label="Take it out of the pot">−</button>
      ) : (
        <button className="kc-raw-pot" onClick={() => kitchen.add(m, true)}
          title="Straight into the pot" aria-label="Straight into the pot">+</button>
      )}
    </div>
  )
}

export function Pantry({ all, kitchen, across, onPrep, onHelp }: {
  all: Material[] | null
  kitchen: Kitchen
  across: { running: boolean; has: boolean; run: () => void; open: () => void }
  /** A material was taken out: show its card. */
  onPrep: (id: string) => void
  onHelp: () => void
}) {
  const [more, setMore] = useState<Record<string, boolean>>({})
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [q, setQ] = useState('')
  const papers = useMemo(() => new Set((all ?? []).filter((m) => m.kind === 'paper').map((m) => m.paperId)), [all])
  const nested = (m: Material) => { const p = underPaper(m); return !!p && papers.has(p) }
  const kids = useMemo(() => {
    const out = new Map<string, Material[]>()
    ;(all ?? []).forEach((m) => {
      const p = underPaper(m)
      if (!p || !papers.has(p)) return
      out.set(p, [...(out.get(p) ?? []), m])
    })
    return out
  }, [all, papers])
  if (all === null) {
    return <aside className="sb-clues kc-pantry"><Spinner label="stocking the pantry" /></aside>
  }
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const hit = (m: Material) => words.every((w) => `${m.text} ${m.quote ?? ''} ${m.gist ?? ''} ${m.from ?? ''}`.toLowerCase().includes(w))
  return (
    <aside className="sb-clues kc-pantry" aria-label="Pantry">
      <div className="kc-station-head">
        <h2 className="kc-station-title">Pantry <span className="kc-plain">your sources</span></h2>
        <div className="topbar-spacer" />
        <button className="kc-help" onClick={onHelp} title="How does this work?" aria-label="How does this work?">?</button>
      </div>
      <input className="input kc-pantry-find" type="search" value={q} placeholder="Find in the pantry…"
        aria-label="Find in the pantry" onChange={(e) => setQ(e.target.value)} />
      {GROUPS.map((g) => {
        // What came from a paper in the project sits under that paper.
        const rows = all.filter((m) => g.kinds.includes(m.kind) && !(m.kind !== 'paper' && nested(m)))
          .filter((m) => hit(m) || (m.kind === 'paper' && (kids.get(m.paperId ?? '') ?? []).some(hit)))
        if (rows.length === 0 && (words.length || g.kinds.some((k) => NESTS.includes(k)))) return null
        const cap = more[g.title] || words.length ? rows.length : g.cap
        return (
          <section key={g.title} className="sb-group">
            <h3 className="sb-group-title">
              {g.kinds.includes('paper') ? g.title : g.kinds.some((k) => NESTS.includes(k)) ? `${g.title} (other papers)` : g.title}
              {rows.length > 0 && <span className="kc-count">{rows.length}</span>}
              {g.kinds.includes('gap') && (
                <span className="sb-group-acts">
                  {across.has && <button className="linkish" onClick={across.open}>report</button>}
                  <button className="linkish" onClick={across.run} disabled={across.running}
                    title="Read the working set (or the whole project) as one body of work">
                    {across.running ? 'reading…' : across.has ? 're-read' : 'read across the papers'}
                  </button>
                </span>
              )}
            </h3>
            {rows.length === 0 && <p className="kc-none" title={g.empty}>none yet</p>}
            {rows.slice(0, cap).map((m) => {
              const mine = m.kind === 'paper' ? kids.get(m.paperId ?? '') ?? [] : []
              const isOpen = open[m.id] || (words.length > 0 && mine.some(hit))
              return (
                <div key={m.id} className="kc-lego">
                  <Raw m={m} kitchen={kitchen} onPrep={onPrep}
                    pieces={mine.length > 0 && (
                      <button className={`kc-pieces${isOpen ? ' open' : ''}`} aria-expanded={isOpen}
                        onClick={() => setOpen((o) => ({ ...o, [m.id]: !isOpen }))}
                        title="What you and the literature took from this paper">
                        {pieceLine(mine)}
                      </button>
                    )} />
                  {isOpen && (
                    <div className="kc-lego-kids">
                      {mine.map((k) => <Raw key={k.id} m={k} kitchen={kitchen} onPrep={onPrep} child />)}
                    </div>
                  )}
                </div>
              )
            })}
            {rows.length > cap && (
              <button className="linkish tiny" onClick={() => setMore((x) => ({ ...x, [g.title]: true }))}>
                all {rows.length}
              </button>
            )}
          </section>
        )
      })}
    </aside>
  )
}

// ---------------------------------------------------------------------------

/**
 * The pantry and the prep station as one: every material is a card, a row per
 * kind that scrolls sideways — nothing opens downward and pushes the rest off
 * the screen. A card's parts can go in the pot from the card; clicking the
 * card opens it beside the board, with the pot pinned on top, to read each
 * part in full and take it whole or point by point.
 */
export function Station({ all, kitchen, focus, setFocus, across, onHelp }: {
  all: Material[] | null
  kitchen: Kitchen
  focus: string | null
  setFocus: (id: string | null) => void
  across: { running: boolean; has: boolean; run: () => void; open: () => void }
  onHelp: () => void
}) {
  const [over, setOver] = useState(false)
  const [q, setQ] = useState('')
  const cards = kitchen.cards
  const papers = useMemo(() => new Set((all ?? []).filter((m) => m.kind === 'paper').map((m) => m.paperId)), [all])
  const nested = (m: Material) => { const p = underPaper(m); return !!p && papers.has(p) }
  const kids = useMemo(() => {
    const out = new Map<string, Material[]>()
    ;(all ?? []).forEach((m) => {
      const p = underPaper(m)
      if (!p || !papers.has(p)) return
      out.set(p, [...(out.get(p) ?? []), m])
    })
    return out
  }, [all, papers])
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const hit = (m: Material) => words.every((w) => `${m.text} ${m.quote ?? ''} ${m.gist ?? ''} ${m.from ?? ''}`.toLowerCase().includes(w))
  const own = () => {
    const id = `own-${Date.now().toString(36)}`
    kitchen.add({ id, kind: 'own', text: '', from: 'your own' })
    setFocus(id)
  }
  // 'Your cards' is for cards that belong nowhere else — your own, and pieces
  // whose source is gone; one under a paper is found there.
  const known = new Set((all ?? []).map((m) => m.id))
  const loose = (cards ?? []).filter((c) => !known.has(c.id) && (!words.length || hit(c)))
  const used = (cards ?? []).length
  return (
    <section className={`kc-station kc-prep st-ingredients${over ? ' over' : ''}`} aria-label="Ingredients"
      onDragOver={(e) => {
        if (!dragsKitchen(e)) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false) }}
      onDrop={(e) => {
        // Dropped back here from the pot: out of the pot.
        e.preventDefault()
        setOver(false)
        const part = e.dataTransfer.getData(DRAG_PART)
        if (part) {
          const [pid, key] = splitPart(part)
          return kitchen.setSection(pid, key, false)
        }
        const bit = e.dataTransfer.getData(DRAG_BIT)
        if (bit) {
          const b = JSON.parse(bit) as Bit & { id: string }
          return kitchen.setBit(b.id, { key: b.key, text: b.text }, false)
        }
        const id = e.dataTransfer.getData(DRAG_CARD)
        if (id) kitchen.setPot(id, false)
      }}>
      <div className="kc-station-head">
        <span className="kc-step" title="Step 2 · Gather">2</span>
        <h2 className="kc-station-title">Ingredients <span className="kc-plain">click a card to read it and pick its parts</span></h2>
        <div className="topbar-spacer" />
        <input className="input kc-pantry-find" type="search" value={q} placeholder="Find…"
          aria-label="Find an ingredient" onChange={(e) => setQ(e.target.value)} />
        {used > 0 && (
          <button className="btn ghost tiny" onClick={() => {
            kitchen.clearAll()
            useStore.getState().toast('Every card put back — use one again and your notes on it come with it', 'ok')
          }} title="Take everything out of the pot and put the cards back. Your notes on them are kept for this visit">Clear</button>
        )}
        <button className="btn ghost tiny" onClick={own} title="A card for something not here: a finding of yours, a number, a hunch">+ card</button>
        <button className="kc-help" onClick={onHelp} title="How does this work?" aria-label="How does this work?">?</button>
      </div>

      {all === null || cards === null ? <Spinner label="stocking the shelves" /> : (
        <div className="st-shelves">
          {loose.length > 0 && (
            <Shelf title="Your cards" n={loose.length}>
              {loose.map((c) => <StationCard key={c.id} m={c} kitchen={kitchen} focus={focus} setFocus={setFocus} />)}
            </Shelf>
          )}
          {GROUPS.map((g) => {
            const rows = all.filter((m) => g.kinds.includes(m.kind) && !(m.kind !== 'paper' && nested(m)))
              .filter((m) => hit(m) || (m.kind === 'paper' && (kids.get(m.paperId ?? '') ?? []).some(hit)))
            if (rows.length === 0 && (words.length || g.kinds.some((k) => NESTS.includes(k)))) return null
            // What you are working with first.
            const sorted = [...rows].sort((a, b) => Number(!!kitchen.card(b.id)) - Number(!!kitchen.card(a.id)))
            return (
              <Shelf key={g.title} title={g.title} n={rows.length} empty={g.empty}
                acts={g.kinds.includes('gap') && (
                  <span className="sb-group-acts">
                    {across.has && <button className="linkish" onClick={across.open}>report</button>}
                    <button className="linkish" onClick={across.run} disabled={across.running}
                      title="Read the working set (or the whole project) as one body of work">
                      {across.running ? 'reading…' : across.has ? 're-read' : 'read across the papers'}
                    </button>
                  </span>
                )}>
                {sorted.slice(0, 120).map((m) => {
                  const mine = m.kind === 'paper' ? kids.get(m.paperId ?? '') ?? [] : []
                  return (
                    <StationCard key={m.id} m={m} kitchen={kitchen} focus={focus} setFocus={setFocus}
                      pieces={mine.length > 0 && (
                        <button className="kc-pieces" onClick={(e) => { e.stopPropagation(); setFocus(m.id) }}
                          title="What you and the AI read took from this paper — open the card to use them">
                          {pieceLine(mine)}
                        </button>
                      )} />
                  )
                })}
              </Shelf>
            )
          })}
        </div>
      )}
    </section>
  )
}

/** One kind of ingredient: a single row, scrolled sideways. */
function Shelf({ title, n, empty, acts, children }: {
  title: string; n: number; empty?: string; acts?: React.ReactNode; children: React.ReactNode
}) {
  return (
    <div className="st-shelf">
      <h3 className="sb-group-title">{title}{n > 0 && <span className="kc-count">{n}</span>}{acts}</h3>
      {n === 0 ? <p className="kc-none" title={empty}>none yet</p> : <div className="st-row">{children}</div>}
    </div>
  )
}

/** One ingredient: its kind, its name, its parts to put in the pot. */
function StationCard({ m, kitchen, focus, setFocus, pieces }: {
  m: Material
  kitchen: Kitchen
  focus: string | null
  setFocus: (id: string | null) => void
  pieces?: React.ReactNode
}) {
  const c = kitchen.card(m.id)
  const kind = c?.kind ?? m.kind
  const fields = WHOLE.includes(kind) ? [] : fieldsFor(kind, c ?? m)
  const paper = m.kind === 'paper' && !!m.paperId
  // A paper's parts are known once read in: pointing at the card reads them,
  // so a part the paper does not have greys out before it can be picked.
  const [draft, setDraft] = useState<{ parts: Record<string, string>; reading: string } | null>(null)
  const peekIn = () => { if (paper && !draft) void paperDraft(m.paperId!).then(setDraft) }
  const has = (key: string) => !!c?.prep[key]?.trim() || !!m.sections?.find((x) => x.key === key)?.text
    || (paper && key !== 'mine' && (!draft || !!(key === 'reading' ? draft.reading : draft.parts[key])?.trim()))
  const pick = async (key: string, on: boolean) => {
    if (paper && !c && !on) {
      const d = draft ?? await paperDraft(m.paperId!)
      setDraft(d)
      if (!(key === 'reading' ? d.reading : d.parts[key])?.trim()) {
        useStore.getState().toast(`This paper has no ${fields.find((f) => f.key === key)?.label.toLowerCase() ?? key} to add`, 'ok')
        return
      }
    }
    ensureCard(kitchen, m)
    kitchen.setSection(m.id, key, !on)
  }
  const potted = (key: string) => !!c && (c.inPot || !!c.potSections?.includes(key))
  return (
    <article style={srcStyle(c ?? m)}
      className={`kc-card kc-src ${kind}${c ? ' prepped' : ' shelf'}${c?.inPot ? ' potted' : ''}${focus === m.id ? ' held' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_MAT, JSON.stringify(strip(m)))
        e.dataTransfer.effectAllowed = 'copyMove'
      }}
      onClick={() => setFocus(focus === m.id ? null : m.id)}
      onMouseEnter={peekIn}
      title="Click to read it and pick its parts — or drag it into the pot whole">
      <div className="kc-card-kind">
        {KIND_LABEL[kind]}
        {m.ai && <span className="kc-ai" title="Written by a model">AI</span>}
      </div>
      <div className="kc-card-text kc-clamp">{m.text || <i className="faint">untitled</i>}</div>
      {fields.length > 0 && (
        <span className="kc-ticks">
          {fields.slice(0, 8).map((f) => {
            const ok = has(f.key)
            const on = potted(f.key)
            return (
              <button key={f.key} type="button" disabled={!ok}
                className={`kc-tick${ok ? ' on' : ''}${on ? ' potted' : ''}${PART[f.key as PartKey] ? ' dot' : ''}`}
                style={PART[f.key as PartKey] ? ({ '--node-hue': PART[f.key as PartKey].hue } as CSSProperties) : undefined}
                draggable={ok}
                onDragStart={(e) => {
                  e.stopPropagation()
                  ensureCard(kitchen, m)
                  e.dataTransfer.setData(DRAG_PART, `${m.id}|${f.key}`)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  void pick(f.key, on)
                }}
                title={`${f.label}${ok ? '' : ' — nothing found'}${ok ? ` — ${on ? 'in the pot; click to take it out' : 'click or drag to put it in the pot'}` : ''} · open the card to read it`}>
                {PART[f.key as PartKey] ? <span className="sr-only">{f.short}</span> : f.short}
              </button>
            )
          })}
        </span>
      )}
      {pieces}
      <div className="kc-card-acts">
        {c && (
          <button className="kc-pot-btn kc-off" onClick={(e) => { e.stopPropagation(); kitchen.remove(m.id) }}
            title="Put it back: out of the pot, notes kept for this visit">×</button>
        )}
        <button className={`kc-pot-btn${c?.inPot ? ' on' : c?.potSections?.length || c?.potBits?.length ? ' part' : ''}`}
          onClick={(e) => {
            e.stopPropagation()
            if (c?.inPot) kitchen.setPot(m.id, false)
            else ensureCard(kitchen, m, true)
          }}
          title={c?.inPot ? 'Take it out of the pot' : 'The whole of it into the pot'}>
          {c?.inPot ? '✓ in pot' : c?.potSections?.length || c?.potBits?.length ? '◐ part · all →' : '→ pot'}
        </button>
      </div>
    </article>
  )
}

/**
 * A card, opened beside the board: the pot on top, so you see it fill as you
 * pick; then each part in full — into the pot whole, or point by point — and
 * what you and the AI read took from it. A note is shown and used whole.
 */
export function CardDrawer({ id, all, kitchen, onClose, onOpen, inline = false, backTo, onBack }: {
  /** The card this one was opened from, if any: ← goes back to it. */
  backTo?: string
  onBack?: () => void
  /** Docked in the board's right column, in place of the pass — beside the
   *  stove, never over it. */
  inline?: boolean
  id: string
  all: Material[] | null
  kitchen: Kitchen
  onClose: () => void
  onOpen: (id: string) => void
}) {
  const navigate = useNavigate()
  const c = kitchen.card(id)
  const m = c ?? all?.find((x) => x.id === id)
  const [draft, setDraft] = useState<{ parts: Record<string, string>; reading: string } | null>(null)
  useEffect(() => {
    setDraft(null)
    if (m?.kind === 'paper' && m.paperId) void paperDraft(m.paperId).then(setDraft)
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Esc goes back to the card you came from, else closes.
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (backTo && onBack ? onBack() : onClose())
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose, onBack, backTo])
  if (!m) return null
  const kind = c?.kind ?? m.kind
  const note = WHOLE.includes(kind)
  const md = all?.find((x) => x.id === id)?.md ?? m.md
  const fields = note ? [] : fieldsFor(kind, c ?? m)
  const textOf = (key: string) => c?.prep[key]?.trim() ? c.prep[key]
    : key === 'reading' ? draft?.reading ?? '' : draft?.parts[key] ?? m.sections?.find((x) => x.key === key)?.text ?? ''
  const kids = m.kind === 'paper' && m.paperId ? (all ?? []).filter((x) => underPaper(x) === m.paperId) : []
  const kidNotes = kids.filter((k) => k.kind === 'note')
  const kidIdeas = kids.filter((k) => k.kind === 'idea' || k.kind === 'sharpened' || k.kind === 'intuition')
  const whole = !!c?.inPot
  return (
    <aside className={inline ? 'kc-panel' : 'st-drawer kc-drawer'} aria-label={m.text}>
      {backTo && onBack && (
        <button className="kc-back" onClick={onBack} title={`Back to ${backTo} (Esc)`}>
          ← <span>{backTo}</span>
        </button>
      )}
      <header className="st-drawer-head">
        <span className="st-drawer-kicker" style={srcStyle(c ?? m)}>{KIND_LABEL[kind]}</span>
        {kind === 'own' && c ? (
          <input className="input kc-drawer-title" value={c.text} autoFocus placeholder="What is it? A finding, a number, a hunch…"
            onChange={(e) => kitchen.update(c.id, { text: e.target.value })} />
        ) : <span className="st-drawer-title" title={m.text}>{m.text}</span>}
        {m.paperId && m.kind === 'paper' && (
          <button className="btn ghost tiny" onClick={() => navigate(`/paper/${m.paperId}`)} title="Open the paper in the reader">open ↗</button>
        )}
        <button className="icon-btn" onClick={onClose} aria-label="Close">×</button>
      </header>
      <div className="kc-drawer-body">
        <div className="kc-drawer-whole">
          <span className="tiny faint">{m.from}</span>
          <div className="topbar-spacer" />
          <button className={`btn tiny ${whole ? '' : 'primary'}`}
            onClick={() => (whole ? kitchen.setPot(id, false) : ensureCard(kitchen, m, true))}>
            {whole ? '✓ all of it in the pot — take out' : `All of ${kind === 'note' ? 'the note' : kind === 'paper' ? 'the paper' : 'it'} → pot`}
          </button>
        </div>
        {note ? (
          <>
            {m.quote && <blockquote className="kc-drawer-quote">“{m.quote}”</blockquote>}
            <div className="kc-drawer-note"><Markdown>{wholeText(m, md)}</Markdown></div>
          </>
        ) : (
          <>
            {kind !== 'paper' && (
              <div className="kc-drawer-what">
                {m.quote && <blockquote className="kc-drawer-quote">“{m.quote}”</blockquote>}
                {(!m.sections?.length || m.text.length > 90) && <p className="kc-drawer-full"><LinkedText text={m.text} /></p>}
                {m.gist && m.gist !== m.text && <p className="kc-drawer-gist">{m.gist}</p>}
              </div>
            )}
            {fields.map((f) => {
              const text = textOf(f.key)
              const on = whole || !!c?.potSections?.includes(f.key)
              const points = bitsOf(text)
              return (
                <section key={f.key} className={`kc-part-row${on ? ' on' : ''}`}
                  style={{ '--node-hue': PART[f.key as PartKey]?.hue ?? 'var(--accent)' } as CSSProperties}>
                  <header>
                    <b>{f.label}</b>
                    <div className="topbar-spacer" />
                    {text.trim() && (
                      <button className={`kc-part-btn${on ? ' on' : ''}`} draggable
                        onDragStart={(e) => {
                          ensureCard(kitchen, m)
                          e.dataTransfer.setData(DRAG_PART, `${id}|${f.key}`)
                          e.dataTransfer.effectAllowed = 'move'
                        }}
                        onClick={() => { ensureCard(kitchen, m); kitchen.setSection(id, f.key, !on) }}
                        disabled={whole}>
                        {on ? '✓ in pot' : '+ pot'}
                      </button>
                    )}
                  </header>
                  {!text.trim() ? (
                    <p className="kc-part-empty">{m.kind === 'paper' && !draft ? 'reading it…' : f.key === 'mine' ? '' : 'nothing here yet'}</p>
                  ) : points.length > 1 ? (
                    <ul className="kc-points">
                      {points.map((t, n) => {
                        const pin = on || !!c?.potBits?.some((b) => b.key === f.key && b.text === t)
                        return (
                          <li key={t} className={`${pin ? 'on' : ''}${n === 0 ? ' lead' : ''}`}>
                            <button disabled={on} onClick={() => { ensureCard(kitchen, m); kitchen.setBit(id, { key: f.key, text: t }, !pin) }}
                              title={on ? 'The whole part is in the pot' : pin ? 'In the pot — click to take it out' : 'Just this point into the pot'}>
                              {pin ? '✓' : '+'}
                            </button>
                            <span><LinkedText text={t.replace(/^[·•-]\s*/, '')} /></span>
                          </li>
                        )
                      })}
                    </ul>
                  ) : <p className="kc-part-text"><LinkedText text={text} /></p>}
                </section>
              )
            })}
            {kidIdeas.length > 0 && (
              <section className="kc-part-row kc-kids" style={{ '--node-hue': 'var(--accent)' } as CSSProperties}>
                <header><b>💡 Your ideas from it</b><span className="kc-kids-n">{kidIdeas.length}</span></header>
                {kidIdeas.map((k) => <KidRow key={k.id} m={k} kitchen={kitchen} onOpen={onOpen} />)}
              </section>
            )}
            {kidNotes.length > 0 && (
              <section className="kc-part-row kc-kids" style={{ '--node-hue': 'var(--paper-dim)' } as CSSProperties}>
                <header><b>✎ Your notes on it</b><span className="kc-kids-n">{kidNotes.length}</span></header>
                {kidNotes.map((k) => <KidRow key={k.id} m={k} kitchen={kitchen} onOpen={onOpen} />)}
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  )
}

/** A note or an idea under its paper: open it to read it whole, or put it in
 *  the pot whole. */
/** A note's text without its first line when that line is only its title
 *  again (a note is often written '# Title' then the rest): the title is
 *  shown above it already. */
const dropLeadTitle = (md: string, title: string) => {
  const norm = (x: string) => flat(x.replace(/^[#>\s]+/, '').replace(/[*_`]/g, '')).replace(/…$/, '').toLowerCase()
  const nl = md.indexOf('\n')
  const first = nl < 0 ? md : md.slice(0, nl)
  const t = norm(title)
  if (t && norm(first).startsWith(t.slice(0, 50)) && norm(first).length <= t.length + 3) return md.slice(first.length).trim()
  return md
}

/** All of a note or idea: its words first — an idea sent while reading
 *  keeps them in its title, its body only says where it is from. */
const wholeText = (m: Material, md?: string) => {
  const body = dropLeadTitle((md || m.gist || '').trim(), m.text)
  const words = m.text.trim()
  if (!words) return body
  return flat(body).includes(flat(words).slice(0, 60)) ? body : [words, body].filter(Boolean).join('\n\n')
}

function KidRow({ m, kitchen, onOpen }: { m: Material; kitchen: Kitchen; onOpen: (id: string) => void }) {
  const on = !!kitchen.card(m.id)?.inPot
  const [open, setOpen] = useState(false)
  const body = wholeText(m, m.md).trim()
  const plain = (x: string) => flat(x.replace(/```[\s\S]*?(```|$)/g, ' (diagram) ').replace(/^#+\s*/gm, '').replace(/[*_`]/g, ''))
  // The peek is what the title does not already say.
  const title = plain(m.text).replace(/…$/, '')
  const rest = plain(body)
  const peek = rest.startsWith(title.slice(0, 60)) ? rest.slice(title.length).replace(/^[\s:·.…-]+/, '') : rest
  const quote = m.quote && !flat(body).includes(flat(m.quote).slice(0, 60)) ? m.quote : ''
  return (
    <div className={`kc-kid-row${open ? ' open' : ''}`}>
      <div className="kc-kid-line">
        <button className="kc-kid-title" onClick={() => setOpen(!open)} aria-expanded={open}
          title={open ? 'Fold it' : 'Read it here'}>
          <span className="kc-kid-caret" aria-hidden>{open ? '▾' : '▸'}</span>
          {m.ai && <span className="kc-ai">AI</span>}
          {/* Unfolded, the whole text is below: the title would only repeat
              its first words. */}
          {open && plain(body).startsWith(title.slice(0, 40)) ? <span className="kc-kid-fold">fold</span> : m.text}
        </button>
        <button className={`kc-part-btn${on ? ' on' : ''}`}
          onClick={() => (on ? kitchen.setPot(m.id, false) : ensureCard(kitchen, m, true))}>
          {on ? '✓ in pot' : '+ pot'}
        </button>
      </div>
      {!open && peek && <p className="kc-kid-peek">{peek.slice(0, 220)}</p>}
      {open && (
        <div className="kc-kid-body">
          {quote && <blockquote className="kc-drawer-quote">“{quote}”</blockquote>}
          <Markdown>{body || m.text}</Markdown>
          <button className="btn ghost tiny" onClick={() => onOpen(m.id)} title="Open it as its own card — ← brings you back here">open as a card →</button>
        </div>
      )}
    </div>
  )
}

/** Your own reading of a paper, line by line: highlights you commented, passages
 *  you sent as ideas, notes you wrote — not the AI read's marks. */
function readingOf(marks: Annotation[], notes: Note[]): string[] {
  const lines: string[] = []
  marks
    .filter((a) => !(a.tags ?? []).some((t) => t.startsWith('ai:')) && (a.comment?.trim() || (a.tags ?? []).includes('idea')))
    .sort((x, y) => x.page - y.page)
    .forEach((a) => {
      const q = a.quote?.trim() ? `“${clip(flat(a.quote), 160)}”` : ''
      const note = a.comment?.trim() ? flat(a.comment) : ''
      lines.push(`· p.${a.page + 1} ${[q, note].filter(Boolean).join(' — ')}`)
    })
  // A note is often the comment of a highlight, saved twice: keep it once.
  const said = lines.join('\n')
  notes.filter((n) => !n.model && n.content.trim() && !said.includes(flat(n.content).slice(0, 80)))
    .forEach((n) => {
      const body = flat(n.content)
      const head = n.title && !body.startsWith(n.title.trim()) ? `${n.title}: ` : ''
      lines.push(`· ${head}${clip(body, 300)}`)
    })
  return lines
}

/** A paper's six parts and your reading of it, fetched once per visit — so a
 *  card can be previewed, and parts of it put in the pot, before it is opened. */
const drafts = new Map<string, Promise<{ parts: Record<string, string>; reading: string }>>()
export function paperDraft(pid: string) {
  if (!drafts.has(pid)) {
    drafts.set(pid, Promise.all([
      api.paper(pid).catch(() => null), api.guide(pid).catch(() => null),
      api.annotations(pid).catch(() => [] as Annotation[]), api.notes(pid).catch(() => [] as Note[]),
    ]).then(([p, g, marks, notes]) => ({
      parts: (p?.structure ?? []).some((x) => x.headline) ? fromParts(p!.structure ?? [], g as AiRead | null) : {},
      reading: readingOf(marks, notes).join('\n'),
    })))
  }
  return drafts.get(pid)!
}

/** A material onto the station as a card, if it is not one yet — a paper's
 *  drafted from its parts and your reading, as opening it would. */
export function ensureCard(kitchen: Kitchen, m: Material, inPot = false) {
  if (kitchen.card(m.id)) {
    if (inPot) kitchen.setPot(m.id, true)
    return
  }
  kitchen.add(m, inPot)
  if (m.kind === 'paper' && m.paperId) {
    void paperDraft(m.paperId).then((d) => kitchen.update(m.id, { prep: { ...d.parts, [DRAFTED]: '1' } }))
  }
}

/** The paper's six parts, as a first draft of each field — the same parts the
 *  reader shows, with the read's headline takeaways under the results. */
const fromParts = (parts: PaperPart[], g: AiRead | null): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const p of parts) out[p.key] = partText(p)
  const takeaways = (g?.takeaways ?? []).map((t) => `· ${t.stat ? `${t.stat} — ` : ''}${t.claim}`)
  if (takeaways.length) out.result = [out.result, ...takeaways].filter(Boolean).join('\n')
  return out
}

/** What is in the pot. Drop cards here; drag one back out to take it out. */
export function Pot({ kitchen, onOpen }: { kitchen: Kitchen; onOpen: (id: string) => void }) {
  const [over, setOver] = useState(false)
  const cards = (kitchen.cards ?? []).filter(potted)
  // One chip per whole card, per section, per single point put in on its own.
  const chips: { c: PrepCard; key: string; bit?: Bit }[] = cards.flatMap((c) => c.inPot
    ? [{ c, key: '' }]
    : [
      ...fieldsFor(c.kind, c).filter((f) => c.potSections?.includes(f.key)).map((f) => ({ c, key: f.key })),
      ...(c.potBits ?? []).filter((b) => !c.potSections?.includes(b.key)).map((b) => ({ c, key: b.key, bit: b })),
    ])
  return (
    <div className={`kc-pot${chips.length ? '' : ' kc-pot-empty'}${over ? ' over' : ''}`}
      onDragOver={(e) => {
        if (!dragsKitchen(e)) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false) }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        const raw = e.dataTransfer.getData(DRAG_MAT)
        if (raw) return kitchen.add(JSON.parse(raw) as Material, true)
        const part = e.dataTransfer.getData(DRAG_PART)
        if (part) {
          const [id, key] = splitPart(part)
          return kitchen.setSection(id, key, true)
        }
        const bit = e.dataTransfer.getData(DRAG_BIT)
        if (bit) {
          const b = JSON.parse(bit) as Bit & { id: string }
          return kitchen.setBit(b.id, { key: b.key, text: b.text }, true)
        }
        const id = e.dataTransfer.getData(DRAG_CARD)
        if (id) kitchen.setPot(id, true)
      }}>
      <div className="kc-pot-head">
        <span className="sb-table-label" title="What the model cooks from: whole cards, single parts, single points">
          Pot{chips.length ? ` · ${chips.length} item${chips.length === 1 ? '' : 's'}` : ''}
        </span>
        <div className="topbar-spacer" />
        {chips.length > 0 && (
          <button className="btn ghost tiny" onClick={kitchen.clear}
            title="Take everything out of the pot — the cards stay where they are">Empty pot</button>
        )}
      </div>
      {chips.length === 0 ? (
        <span className="kc-pot-hint">Empty — click a card's parts, or drag cards and parts here</span>
      ) : (
        <div className="kc-pot-list">
          {chips.map(({ c, key, bit }) => {
            const f = key ? fieldsFor(c.kind, c).find((x) => x.key === key) : undefined
            const view = kitchen.items.find((x) => x.id === c.id)
            // Every item says the same three things, in the same places: what of
            // it is in the pot, from what, and how to take it out.
            const tag = f ? f.short : bit ? 'point' : KIND_LABEL[c.kind]
            const what = bit ? bit.text.replace(/^[·•-]\s*/, '') : c.text || 'untitled'
            return (
              <div key={`${c.id}|${key}|${bit?.text ?? ''}`} style={srcStyle(c)}
                className={`kc-pot-item kc-src ${c.kind}`} draggable
                onDragStart={(e) => {
                  if (bit) e.dataTransfer.setData(DRAG_BIT, JSON.stringify({ id: c.id, ...bit }))
                  else if (f) e.dataTransfer.setData(DRAG_PART, `${c.id}|${key}`)
                  else e.dataTransfer.setData(DRAG_CARD, c.id)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                title={`${c.text}${f ? ` — ${f.label}` : ''}\n\n${bit ? bit.text : f ? c.prep[key] ?? '' : view ? describe(view) : ''}`}>
                <b className="kc-pot-tag">{tag}</b>
                <button className="kc-pot-what" onClick={() => onOpen(c.id)}>
                  <span className="kc-pot-main">{what}</span>
                  {(f || bit) && <span className="kc-pot-src">{bit ? 'one point · ' : ''}{c.text}</span>}
                </button>
                <button className="kc-pot-x" onClick={() => (bit ? kitchen.setBit(c.id, bit, false) : f ? kitchen.setSection(c.id, key, false) : kitchen.setPot(c.id, false))}
                  aria-label="Take it out of the pot" title="Take it out of the pot">×</button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

export interface Lens {
  key: string
  label: string
  /** The move, as a formula: what it does to the materials, at a glance. */
  sym: string
  /** What it means, in a sentence a newcomer can act on. */
  hint: string
  /** How the model is asked to think. */
  ask: string
}

export const LENSES: Lens[] = [
  { key: 'free', label: 'Open', sym: '∴', hint: 'No particular angle: therefore, the most promising next moves from what is in the pot.', ask: '' },
  {
    key: 'combine', label: 'Combine', sym: 'A ∧ B',
    hint: 'Ideas that only exist because two of the materials meet — neither alone would suggest them.',
    ask: 'Combine the materials: every idea must use at least two of them, and say which.',
  },
  {
    key: 'analogy', label: 'Borrow', sym: 'A ≅ B',
    hint: 'How another field solved a problem shaped like this one, carried over.',
    ask: 'Reason by analogy: name fields outside this one where a structurally similar problem was solved, the mechanism that solved it, and the move it suggests here. Put the source field in the rationale.',
  },
  {
    key: 'invert', label: 'Invert', sym: '¬A',
    hint: 'Take an assumption everyone makes and test the opposite.',
    ask: 'Find the assumptions behind the materials and the project, invert them, and propose moves that test the inverted version.',
  },
  {
    key: 'extreme', label: 'Extreme', sym: 'x → ∞',
    hint: 'What if one variable were 100× bigger, cheaper or faster?',
    ask: 'Push one variable to an extreme — scale, cost, data, compute, latency — and turn what becomes possible (or breaks) into a move testable at today’s size.',
  },
  {
    key: 'falsify', label: 'Falsify', sym: 'A ⇒ ⊥',
    hint: 'The cheapest experiments that could prove the idea wrong.',
    ask: 'Be the sharpest critic: propose the cheapest, fastest experiments that could kill the idea, each with the number that would.',
  },
]

// ---------------------------------------------------------------------------

/** How to start: the kitchen, and an example to try it on. */
export function Guide({ onClose, onExample }: { onClose: () => void; onExample?: () => void }) {
  return (
    <Modal title="Cooking in the Studio" wide onClose={onClose}
      footer={<>
        {onExample && <button className="btn primary" onClick={onExample}>Try an example</button>}
        <button className="btn" onClick={onClose}>Close</button>
      </>}>
      <ol className="sb-guide">
        <li>
          <b>Take materials out of the pantry.</b> Each paper is a piece to build with: what you sent from it and where
          it leaves off sit under it (▸). The trajectory, open questions and uncovered ground are there too. Click one
          and it becomes a card on the <b>prep station</b>.
        </li>
        <li>
          <b>Prep the card.</b> A paper card arrives filled: its <i>hypothesis</i>, <i>method</i> and <i>findings</i> from
          the AI read, and <i>from my reading</i> — your highlights, comments and notes from the reader. Edit any of it,
          and add <i>my ideas</i>. Anything else gets a note. Cards stay with the project.
        </li>
        <li>
          <b>Put cards in the pot and cook.</b> Drag them in or press <b>→ pot</b>. Add your own take, pick how to
          cook: <b>∴</b> open, <b>A ∧ B</b> combine, <b>A ≅ B</b> borrow from another field, <b>¬A</b> invert an
          assumption, <b>x → ∞</b> push to an extreme, <b>A ⇒ ⊥</b> find how it dies. The model reads every card with
          your notes on it.
        </li>
        <li>
          <b>Serve.</b> New ideas come out at <b>the pass</b>, under Served, with the papers they came from. Drag the good
          ones to <b>Exploring</b>, <b>Stress-test</b> what you are unsure of, and press → on an exploring idea to plan
          it after where the project is now. A ⊕ on a dish puts it back in the pot, to cook again.
        </li>
      </ol>
      <div className="sb-guide-eg">
        <div className="micro">A small example</div>
        <p>
          Cards in the pot: a paper, with your note on its method (<i>“oracle guiding speeds up RL early on”</i>), and
          the learning <i>“the gap is recipe-bound, not capacity-bound”</i>. Your take: <i>“what if we guided GRPO with
          the SGA+ rule player as the oracle?”</i> Cooked with <b>A ∧ B</b>.
        </p>
        <p>
          The model comes back with three or four concrete moves that use both — e.g. distil SGA+ decisions as a
          dense auxiliary reward that decays over training — each with a hypothesis, a cost and the number that
          would mean stop.
        </p>
      </div>
    </Modal>
  )
}

/** Send a highlight from the reader, or the rail, to the idea bank. */
export async function sendToBank(b: { paper_id: string; mark_id?: string; quote?: string; comment?: string; page?: number }) {
  const projectId = useStore.getState().projectId
  const r = await withToast(api.ideaFromReading({ ...b, project_id: projectId }))
  if (r) {
    useStore.getState().toast(
      r.already ? `Already in ${r.project.name}’s idea bank` : `Sent to ${r.project.name}’s Studio as an intuition`, 'ok')
  }
  return r
}
