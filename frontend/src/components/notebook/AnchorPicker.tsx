/**
 * The relation vocabulary a note's links are read in, and how to say it.
 */

import type { AnchorRelation, TargetKind } from '../../types'

/**
 * The relation vocabulary, as sentences rather than as labels.
 *
 * An anchor is a directed claim — *this thought* stands in some relation to
 * *that thing* — and a directed claim rendered without its subject is not
 * terse, it is ambiguous. "generalises Paper A" can be read in either
 * direction, and half of these verbs are only meaningful in one.
 *
 * So each relation carries two readings, and the UI always renders whichever
 * one puts the subject in front:
 *
 *   `forward`  read from the thought, which is where it was written:
 *              "This insight **generalises** Paper A."
 *   `inverse`  read from the far end, which is where it is discovered —
 *              a paper showing what people made of it:
 *              "The difference is what does the pruning **is a wider case of
 *              this**."
 *
 * `gloss` says which way round it is in plain words, because two of these
 * (`generalises` / `instance_of`) are exact opposites and picking the wrong
 * one is the easiest mistake to make here.
 */
export const RELATIONS: {
  key: AnchorRelation
  label: string
  inverse: string
  gloss: string
}[] = [
  { key: 'about', label: 'is about', inverse: 'is about this',
    gloss: 'plainly, this is what it concerns' },
  { key: 'like', label: 'is like', inverse: 'is like this',
    gloss: 'the analogy — the same shape, somewhere else' },
  { key: 'unlike', label: 'is unlike', inverse: 'is unlike this',
    gloss: 'looks the same and is not; often the sharper tool' },
  { key: 'because', label: 'follows from', inverse: 'follows from this',
    gloss: 'what you wrote is true because that is' },
  { key: 'contradicts', label: 'contradicts', inverse: 'contradicts this',
    gloss: 'the two cannot both be right' },
  { key: 'generalises', label: 'generalises', inverse: 'is a wider case of this',
    gloss: 'what you wrote is the WIDER case; that is one example of it' },
  { key: 'instance_of', label: 'is an instance of', inverse: 'is a particular case of this',
    gloss: 'what you wrote is the NARROWER case; that is the general rule' },
  { key: 'prompted_by', label: 'came up in', inverse: 'came up in this',
    gloss: 'merely where it occurred to me' },
  { key: 'answers', label: 'answers', inverse: 'is answered by this',
    gloss: 'this settles a question you had left open' },
]

/**
 * How each end is tagged in a sentence — a category, set after the name it
 * describes. Rendering it *before* the name is what made these lines read
 * backwards, because the eye takes the first noun as the subject.
 *
 * `outside` is deliberately empty. Cyan already means "not in the library"
 * everywhere in the notebook — the border, the tie, the anchored box on the
 * canvas — and a claim between two outside names would otherwise carry the
 * words "already knew" twice in one short line, which is most of the line.
 */
export const TARGET_NOUN: Record<TargetKind, string> = {
  paper: 'paper',
  mark: 'mark',
  thought: 'note',
  idea: 'idea',
  node: 'step',
  outside: '',
}

/** The predicate for a relation, read from the thought outwards. */
export const forward = (r: AnchorRelation) =>
  RELATIONS.find((x) => x.key === r)?.label ?? r

/** The same claim read from the other end, for a backlink. */
export const inverse = (r: AnchorRelation) =>
  RELATIONS.find((x) => x.key === r)?.inverse ?? r

/** One end of a claim, as the picker collects it. */
export interface End {
  target_kind: TargetKind
  target_id: string
  label: string
}

export interface Picked extends End {
  /** Empty means the subject is the note itself. */
  from_kind?: TargetKind | ''
  from_id?: string
  from_label?: string
  relation: AnchorRelation
  why: string
}
