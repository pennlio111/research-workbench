/** research | engineering | mixed | reading, or a word of your own. */
export type ProjectKind = string
/**
 * Where the reading stands. `unread` is not yet decided on — it sits in the
 * library; the other four are the work board's columns: planned (to do),
 * in hand (doing), put down (held up), finished (done).
 */
export type PaperStatus = 'unread' | 'to_read' | 'reading' | 'paused' | 'read'

export const READING_LABEL: Record<PaperStatus, string> = {
  unread: 'unread', to_read: 'to read', reading: 'reading', paused: 'paused', read: 'read',
}

/** How far a machine has got with a paper: read end to end, read but with the
 *  argument walk missing, or untouched. */
export type AiState = '' | 'partial' | 'read' 
export type NodeKind = 'state' | 'action' | 'observation' | 'registry'
export type Relation =
  | 'extends'
  | 'advances'
  | 'contradicts'
  | 'applies'
  | 'compares'
  | 'cites'
  /** An idea of yours hanging off the papers it leans on. */
  | 'idea'
export type HighlightColor = 'yellow' | 'green' | 'cyan' | 'magenta' | 'orange' | 'violet'

/** How a mark is painted. Text marks (highlight/underline/strike) all carry the
 *  same geometry — one rect per covered line — so switching between them is a
 *  repaint, never a re-selection. */
export type MarkKind = 'highlight' | 'underline' | 'strike' | 'box' | 'ink' | 'pin' | 'text' | 'bookmark'

export interface Project {
  id: string
  key: string
  name: string
  description: string
  kind: ProjectKind
  /** The project's README, in markdown ("" when it has none). */
  readme?: string
  /** Whether the weekly Discover feed looks for papers near it. */
  discover?: boolean
  repo_path: string
  status: string
  accent: string
  current_state: string
  counters: { S: number; A: number; O: number }
  created_at: string
  updated_at: string
  node_count?: number
  /** Actions on the trajectory: what was done, without its states and results. */
  step_count?: number
  paper_count?: number
  open_ideas?: number
  /** How many of this project's papers are on the star shelf. The star is not
   *  per-project — it is one column on the paper — this is that one shelf
   *  counted inside one project. */
  starred_count?: number
  /** Thoughts about this project, plus every thought filed under no project at
   *  all — those are yours rather than any piece of work's, and are as
   *  relevant here as anywhere. */
  thought_count?: number
  /** When work last happened in it: a step, a filed paper, an idea. */
  last_active?: string
  /** Whether steps may be logged here. False when the record is in the repo. */
  log_here?: boolean
  /** Key of the project this is a sub-project of ('' for none): the `parent`
   *  its repo folder's .research/project.json names (research-log/1.2). */
  parent?: string
  /** Where `parent` comes from: "settings" (set here), "repo" (its
   *  .research/project.json), or "" (none). */
  parent_source?: string
  /** Its status: the setting in the app (active | parked | done). */
  state?: 'active' | 'parked' | 'done'
  /** The repo's own status, as its .research/project.json says it — a note
   *  beside the app's setting, never instead of it. */
  repo_status?: string
  /** That word mapped onto the app's: active | parked | done ('' none). */
  repo_state?: '' | 'active' | 'parked' | 'done'
}

/** How the trajectory on screen compares with the one in the repo, by content. */
export interface RepoState {
  state: 'same' | 'repo_changed' | 'workbench_changed' | 'both_changed' | 'never_loaded' | 'missing' | 'no_file'
  unsaved: boolean
  newer: string
  trajectory_path: string
  /** Set when the record is read from a git worktree: its branch. */
  worktree?: string
  /** The folder the project was pointed at. */
  configured_path?: string
  trajectory_mtime: string
  loaded_at: string
  error: string
  writable: boolean
  allow_log: boolean
  allow_export: boolean
}

interface RepoSide {
  states: number
  actions: number
  observations: number
}

export interface RepoSides {
  file: RepoSide | null
  file_problem: string
  file_mtime: string
  workbench: RepoSide
  only_in_workbench: string[]
  only_in_file: string[]
}

export interface BoardItem {
  id: string
  text: string
  state: 'todo' | 'doing' | 'blocked' | 'done'
  who: string
  ref: string
  why: string
  verdict?: string
  /** An idea graduated from the Studio, not yet a step. */
  idea?: string
}

/** Where the work stands, as the repo tells it (research-log/1). */
export interface Research {
  /** none — no repo · derived — from the trajectory · text — a version this app does not know */
  source: 'none' | 'file' | 'derived' | 'text'
  one_line: string
  status: string
  focus: string
  updated: string
  board: BoardItem[]
  notes: { title: string; path: string; kind: string; available: boolean; mtime: string }[]
  links: { title: string; url: string }[]
  text: string
  repo_path: string
  repo_exists: boolean
  card_mtime: string
  card_loaded_at: string
  card_error: string
  sync: RepoState
}

export type RoadmapStatus = 'done' | 'active' | 'planned' | 'blocked' | 'parked' | 'rejected'

export interface RoadmapItem {
  id: string
  lane: string
  /** One of RoadmapStatus — or whatever the file says, shown as a problem. */
  status: string
  kind: string
  title: string
  resolving: string
  why: string
  evidence: string
  next: string
  refs: string[]
  depends: string[]
  /** Steps of dependency under it: 0 needs nothing. */
  depth: number
}

/** The repo's .research/roadmap.json: the forward view to its north star. */
export interface Roadmap {
  /** none — no repo · missing — a repo with no roadmap · error — unreadable · file */
  source: 'none' | 'missing' | 'error' | 'file'
  path?: string
  mtime?: string
  error?: string
  updated?: string
  policy?: string
  north_star?: { id: string; title: string; metric: string; target: string; depends: string[] }
  lanes?: string[]
  nodes?: RoadmapItem[]
  /** Refs that are steps of this project's trajectory. */
  steps?: string[]
  problems?: string[]
  /** What would make it clearer; `id` names the item, '' the whole file. */
  advice?: { id: string; text: string }[]
}

export interface ResearchNote {
  title: string
  path: string
  mtime: string
  text: string
  truncated: boolean
  /** Steps it names that this trajectory has. */
  node_ids: string[]
}

/** One of the papers most like the one being read. */
export interface Neighbour {
  paper_id: string
  title: string
  year: number | null
  score: number
  /** Concepts the two share, for when nothing has been written yet. */
  shared: string[]
  lineage: string
  relation: string
  /** The comparison in a sentence; empty until it has been written. */
  gist: string
  same: string
  differs: string
  axes: { axis: string; this: string; other: string }[]
  read_if: string
  model: string
}

/** One line of a project's log. */
export interface LogEntry {
  /** A moment, a day, or a month: as exact as the record is. */
  at: string
  /** at — that moment · day — that day · logged — only when it was written down */
  when: 'at' | 'day' | 'logged'
  /** How the record puts the date, when it says more than a day. */
  note: string
  source: 'step' | 'decision' | 'note' | 'commit'
  text: string
  detail: string
  status: string
  refs: string[]
  /** The note it is from, or the commit. */
  path: string
  line: number
  title?: string
  /** What a step gained, where the record can carry the claim. */
  gain?: {
    /** measured — beat the last step on its line with the same metric ·
     *  stated — it worked, and its result says what changed */
    kind: 'measured' | 'stated'
    spans: string[]
    name?: string
    from?: number
    to?: number
    unit?: string
    vs?: string
  } | null
}

/** An idea written in the repo; `idea_id` once it has been copied to the board. */
export interface RepoIdea {
  title: string
  body: string
  path: string
  node_ids: string[]
  idea_id: string
}

/** A project a paper is filed under, as the library draws it: enough to name it
 *  and colour it, plus the judgement the membership itself carries — why this
 *  paper is on this project's desk, which is the part that took thought and the
 *  part a move has to bring with it. */
export interface Filing {
  id: string
  key: string
  name: string
  accent: string
  /** -1 rejected, 0 unset, 1..3 core. */
  relevance: number
  role: string
}

/** A paper as it is sent outside — see services/share.py. */
export interface ShareEntry {
  id: string
  title: string
  authors: string
  year: number | null
  venue: string
  link: string
  doi: string
  description: string
  /** Where the description came from: the AI read's TL;DR, or the abstract. */
  source: 'tldr' | 'abstract' | ''
  bibtex: string
}

/** What the field says about a paper — see services/standing.py. */
export interface Standing {
  score: number
  tier: 'strong' | 'solid' | 'some' | 'little'
  parts: { venue: number; labs: number; cited: number; authors: number }
  venue: string
  venue_name: string
  labs: string[]
  labs_via: '' | 'paper' | 'authors'
  citations: number
  notable: { name: string; h_index: number; cited: number }[]
  top_authors: { name: string; h_index: number }[]
  found: boolean
  /** When it first appeared: YYYY-MM-DD, YYYY-MM or YYYY ('' unknown). */
  published?: string
  /** Where the record came from; Semantic Scholar stands in when OpenAlex cannot answer. */
  source?: 'openalex' | 'semantic_scholar'
  fetched_at: string
}

export interface Paper {
  id: string
  title: string
  authors: string[]
  author_line: string
  year: number | null
  venue: string
  abstract: string
  doi: string
  arxiv_id: string
  url: string
  pdf_url: string
  has_pdf: boolean
  page_count: number
  citation_count: number
  source: string
  status: PaperStatus
  rating: number
  /** On the star shelf — kept within reach, across every project it is filed
   *  under. A mark, not a score: `rating` is what you thought of it after. */
  starred: boolean
  /** A paper you know well — new papers are explained through it. */
  anchor?: boolean
  tags: string[]
  added_at: string
  updated_at: string
  note_count: number
  annotation_count: number
  has_fulltext: boolean
  /** Venue, labs, citations, known authors. Null until looked up. */
  standing?: Standing | null
  /** Machine-read state — see AiState. */
  ai?: AiState
  analyzed?: boolean
  /**
   * The one line that says what the paper did — the `key_advance` the parse
   * wrote down, handed to the library list so a row can be understood without
   * being opened. Empty on a paper nothing has read yet; the list falls back to
   * the head of the abstract there, and says so.
   */
  tldr?: string
  depth?: number
  /**
   * When this paper arrived in the list it was fetched as part of — the day it
   * joined the project when the listing is a project's, the day it entered the
   * library when the listing is everything. `added_at` is always the latter.
   */
  added_here?: string
  meta?: Record<string, unknown>
  notes?: Note[]
  annotations?: Annotation[]
  analysis?: Analysis | null
  /** The paper in the app's six parts (components/paperParts.ts), on a single paper. */
  structure?: import('./components/paperParts').PaperPart[]
  /** The (up to) three papers this one grew out of, on a single paper. */
  predecessors?: Predecessor[]
  /** Every project this paper is filed under. Present on the library listing
   *  and on the single-paper record alike — one shape, so "where does this
   *  live?" is answered the same way wherever it is asked. */
  projects?: Filing[]
}

export interface Note {
  id: string
  paper_id: string
  project_id: string
  kind: string
  title: string
  content: string
  model: string
  pinned: boolean
  /** The page the note is about, 1-based; 0 for a note about the whole paper. */
  anchor_page: number
  created_at: string
  updated_at: string
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Roles a machine-placed beacon can carry — the shape of an empirical paper,
 *  which is what makes them useful as a map rather than a list of highlights. */
/**
 * The roles a beacon can carry, across both kinds of paper.
 *
 * `method`/`result` belong to a paper making a contribution; `approach`/
 * `pattern`/`comparison` to one surveying other people's. The four they share —
 * motivation, problem, hypothesis, limitation — are what lets the two kinds
 * still recall together under one tag.
 */
export type MarkRole =
  | 'motivation' | 'problem' | 'hypothesis' | 'limitation'
  | 'method' | 'result'
  | 'approach' | 'pattern' | 'comparison'

/** What the read marks on the title and abstract: what is claimed, what to
 *  compare with related work, what to push back on. */
export type FrontRole = 'claim' | 'dig' | 'challenge'
export const FRONT_ROLES: FrontRole[] = ['claim', 'dig', 'challenge']
export const isFront = (role: string): role is FrontRole => (FRONT_ROLES as string[]).includes(role)

/** What shape of argument a paper makes, and therefore how it is mapped. */
export type PaperKind = 'innovation' | 'survey'

export interface Annotation {
  id: string
  paper_id: string
  /** '' made on the original, 'zh' on the Chinese edition. */
  edition?: '' | 'zh' | 'fine'
  page: number
  kind: MarkKind
  /** Who made it. Machine marks are drawn differently, and never counted as
   *  the reader's own attention. */
  origin: 'human' | 'ai'
  /** For your own marks, 'example' too: an example or a result. */
  role: MarkRole | FrontRole | 'example' | ''
  /** For an abstract note: the works it says to compare with. */
  refs?: { title: string; paper_id: string; idea_id?: string; project_key?: string; url?: string; mark_id?: string }[]
  /** Where its comment card was dragged to on the page (fractions); absent or {} in the margin. */
  slip?: { x?: number; y?: number }
  /** Your mark's number on its paper (#3), given once in the order made; 0 for the AI's. */
  seq?: number
  rects: Rect[]
  /** Freehand ink: one flat [x0,y0,x1,y1,...] array per stroke, page-normalised. */
  strokes: number[][]
  /** Ink width as a fraction of page width, so it survives any zoom. */
  width: number
  color: HighlightColor
  quote: string
  comment: string
  tags: string[]
  created_at: string
  updated_at: string
  /** Machine marks only: the heading this mark physically falls under, worked
   *  out from where it landed on the page. */
  section?: string
  section_index?: number
}

/** What the client sends to create a mark. `id` is set only when undo is
 *  restoring a deleted mark, so it comes back under its original identity. */
export interface MarkDraft {
  page: number
  kind: MarkKind
  rects?: Rect[]
  strokes?: number[][]
  width?: number
  color: HighlightColor
  quote?: string
  comment?: string
  tags?: string[]
  id?: string
  /** The edition it is made on: '' the original, 'zh' the Chinese edition. */
  edition?: '' | 'zh' | 'fine'
  /** Labelled as it is made: claim, challenge, compare ('dig') or example. */
  role?: Annotation['role']
}

/** Which field of the mark bubble opens focused. A mark made in order to tag
 *  it and a mark made in order to write about it want different cursors. */
export type PopFocus = 'tag' | 'note' | 'link' | null

export interface MarkPatch {
  kind?: MarkKind
  color?: HighlightColor
  comment?: string
  quote?: string
  tags?: string[]
  refs?: { title: string; paper_id: string; idea_id?: string; project_key?: string; url?: string; mark_id?: string }[]
  /** Where its comment card was dragged to on the page (fractions); absent or {} in the margin. */
  slip?: { x?: number; y?: number }
  /** What your note does, like the AI's: a claim, a challenge, a comparison (dig), or '' for a comment. */
  role?: 'claim' | 'challenge' | 'dig' | 'example' | ''
}

/** How a write should sit in the undo stack.
 *
 *  A colour or a tag is one gesture and wants one entry. A note is typed, saved
 *  every time the typing pauses, and finished some seconds later — one entry per
 *  pause would fill the stack with half-sentences and make ⌘Z take a note apart
 *  a clause at a time. So the saves along the way are `quiet`, and the one that
 *  ends the edit carries `before`: the note as it stood when the reader started
 *  writing, so the whole thing undoes as the one thing it was. */
export interface PatchOpts {
  /** Write it, but leave the undo stack alone. */
  quiet?: boolean
  /** Record the entry against this snapshot rather than the mark's current
   *  state, which by then is the last intermediate save. */
  before?: MarkPatch
}

/** A tag as seen across the whole library: `count` marks over `papers` papers,
 *  of which `here` are in the paper currently open. */
export interface MarkTag {
  name: string
  count: number
  papers: number
  here: number
}

/** One paper a tag lives in, and how much of it is there. The census behind
 *  "where else does this idea live" — deliberately no marks, so opening a
 *  thread costs a count rather than every stroke of ink under it. */
export interface TagPaper {
  id: string
  title: string
  author_line: string
  year: number | null
  count: number
}

/** A recalled mark, carrying enough of its source to stand on its own. */
export interface RecallHit extends Annotation {
  paper: { id: string; title: string; author_line: string; year: number | null }
}

export interface RecallResult {
  tags: string[]
  mode: 'any' | 'all'
  scope: 'paper' | 'library'
  count: number
  hits: RecallHit[]
}

export interface SearchHit {
  page: number
  rect: Rect
  snippet: string
}

/**
 * One idea held as a single unit — something you can name, explain in a
 * sentence, and then use without re-deriving it. Chunks are what let a paper
 * fit in a head; `depends_on` is what turns a pile of them into a structure.
 */
export interface Chunk {
  name: string
  /** Normalised handle, so the same idea named differently still matches. */
  key: string
  is: string
  why: string
  /** "X, but Y instead of Z" — the hook onto something already known. */
  like: string
  /** Context — the half of a chunk that decides whether it can be used. */
  when: string
  not_when: string
  depends_on: string[]
  page: number
  anchor: string
}

/** A chunk pulled up for retrieval practice, from wherever it lives. */
export interface RecallItem {
  key: string
  name: string
  is: string
  why: string
  when: string
  not_when: string
  like: string
  page: number
  paper_id: string
  paper_title: string
  last_recalled: string
}

/** A recurring move the papers in a project keep making — the level at which a
 *  literature can be held in one head. */
export interface ConceptPattern {
  key: string
  name: string
  is: string
  why: string
  /** Where the papers disagree about it, when they do. */
  tension: string
  members: string[]
  /** Of those, the ones put here because their paper's others are. */
  placed?: string[]
}

/**
 * One stop on the route through the concept map.
 *
 * The map says what is there; it cannot say where to start, because on a
 * picture every box looks equally like the beginning. A stop is the missing
 * half: a place in an order, and — in `connects` — the reason it comes after
 * the one before. `probe` is not decoration either. Reading a route changes
 * very little; answering a question at each stop is what makes it stick.
 */
export interface TourStop {
  /** Pattern key this stop stands on. */
  pattern: string
  name: string
  title: string
  /** The question this stop answers. */
  hook: string
  /** The teaching: what the move is, what it buys, what it costs. */
  say: string
  /** Why it follows the previous stop. Empty on the first. */
  connects: string
  /** What passes from the previous stop to this one, in a few words. */
  link?: string
  /** The two or three ideas in this group to look at first. */
  look_at: { key: string; name: string }[]
  /** "Reach for it when …" — one concrete situation, ideally outside the papers. */
  use: string
  /** For the reader to answer, not the model: transfer rather than recall. */
  probe: string
  /** Where the move fails, or where these papers disagree about it. */
  watch_out: string
  members: string[]
  leans_on: string[]
  feeds: string[]
  /** The model skipped this group; it is here so the map is still covered. */
  unwritten?: boolean
}

export interface ConceptTour {
  opening: string
  closing: string
  stops: TourStop[]
  gaps: { gap: string; why: string }[]
  model: string
  provider: string
  at: string
  /** Which grouping this route was written over. */
  over: string
  /** The grouping has been re-run since — the route describes an older map. */
  stale?: boolean
  start: string
}

export interface ConceptEntry {
  key: string
  name: string
  count: number
  /** What this idea is built on. */
  links: string[]
  /** What has been built on it since — the direction papers never point. */
  used_by: string[]
  papers: { paper_id: string; title: string; year: number | null; name: string; is: string; page: number
    /** From a passage you marked ◆ concept, or a paper you linked it to. */
    mine?: boolean; linked?: boolean; mark_id?: string }[]
  /** A concept of yours: you marked a passage ◆ concept. */
  mine?: boolean
}

/** A heading as the paper prints it, and where it starts. Detected from the
 *  PDF rather than taken from an embedded table of contents, which most papers
 *  do not carry. */
export interface GuideSection {
  number: string
  title: string
  level: number
  page: number
  y: number
}

/** One of the three things worth remembering: the number that carries it, the
 *  claim, and the one place in the paper that shows it. */
/** A new paper seen through papers the reader knows well — services/anchors.py. */
export interface AnchorView {
  anchors: {
    paper_id: string
    title: string
    year: number | null
    /** False when no anchor was close and this one explains by contrast. */
    near?: boolean
    /** An anchor you marked, or a paper this one grew out of. Older views: anchor. */
    kind?: 'anchor' | 'sparked'

    relation: string
    bridge: string
    same: string
    differs: string
  }[]
  axes: { axis: string; new: string; anchors: string[] }[]
  takeaway: string
  model: string
  at: string
}

/** A question to carry into the paper, answered where `where` points. */
export interface Anchor {
  q: string
  /** Why this is the next question, given the last answer. */
  bridge: string
  answer: string
  /** The words of the TL;DR this question unpacks, quoted from it. */
  part?: string
  where: string
}

export interface Takeaway {
  stat: string
  claim: string
  where: string
}

/** One part of the argument, read top to bottom as the paper's story: a
 *  plain-language headline, with the specifics folded underneath. */
export interface SkeletonPart {
  role: MarkRole
  headline: string
  points: string[]
  where: string
  /** Method or approach only: the stages, drawn as a diagram. */
  flow: string[]
}

/** The figure to look at first, cropped out of the page when its caption was
 *  found. `clip` is page-normalised. */
export interface KeyFigure {
  where: string
  look_for: string
  page: number
  clip: { x: number; y: number; w: number; h: number } | null
}

export interface Guide {
  /** The TL;DR. */
  one_line: string
  read_if: string
  takeaways: Takeaway[]
  /** The research question the paper answers, as a question. */
  question?: string
  /** This paper explained through the reader's anchor papers. */
  anchor_view?: AnchorView | null
  /** 3–5 questions in story order — opened folded, walked in order. */
  anchors?: Anchor[]
  skeleton: SkeletonPart[]
  key_figure: KeyFigure | null
  /** Written before the layered brief existed and converted from the old
   *  story — thinner, so the panel offers a re-read. */
  legacy: boolean
  /** Which vocabulary the beacons are in. */
  kind: PaperKind
  chunks: Chunk[]
  /** The paper's own sections, in order — the frame the beacons are read in. */
  sections: GuideSection[]
  model: string
  provider: string
  created_at: string
  beacons: Annotation[]
  /** Set when the story was written but the argument walk failed, so the empty
   *  margin can say why instead of reading as "this paper has no argument". */
  outline_error?: string
}

/**
 * A picture attached to a question — a screenshot pasted in, a figure snipped
 * off the page, an image file dropped on the panel.
 *
 * `data` is what the model is actually shown and it is large; `thumb` is the
 * few kilobytes kept so the transcript still shows what was asked about after
 * the payload has been thrown away.
 */
export interface AskImage {
  /** base64, without the `data:` prefix. This is the copy that was sent — cut
   *  to 1600px on the long edge — and it is dropped once the turn has been
   *  written to disk, because it is megabytes and it has already been used. */
  data?: string
  media_type: string
  /** Where it came from, for the reader: "p7", "pasted", a file name. */
  name?: string
  /** A small data URL, for showing it back in the thread. */
  thumb?: string
  /** Key into the picture store, where the original is kept whole. Survives
   *  the reload that drops `data`, so the enlarged view still has something
   *  worth enlarging. */
  id?: string
  /** Natural size of the original, in pixels — shown beside it, and used to
   *  render it at true size. */
  w?: number
  h?: number
}

/** A paper found outside the one being read — by /search or /related —
 *  already checked against the library. */
export interface PaperHit {
  ref: string
  title: string
  authors: string[]
  year: number | null
  venue: string
  citation_count: number
  abstract: string
  url: string
  pdf_url?: string
  /** The library's id for it, when it is already there. */
  in_library: string
  in_project?: boolean
  seen?: { first: string; last: string; times: number } | null
  top_venue?: string
  labs?: string[]
  /** How a search by description found it: named by the model ('ai'), by
   *  DeepSeek's web search ('web'), or by the title indexes (''). */
  via?: '' | 'ai' | 'web'
}

/** One of your own papers the words fit. */
export interface LibraryHit {
  paper_id: string
  title: string
  author_line: string
  year: number | null
  in_project: boolean
  matched: string[]
}

export interface LookupResult {
  query: string
  results: PaperHit[]
  /** With `library`: your own papers the words fit. */
  library?: LibraryHit[]
  /** For /related: how many papers cite this one in all. */
  total?: number
  error?: string
  /** A source was unavailable and another stood in. */
  note?: string
}

/** What a slash command put in the thread. */
export interface AskTool {
  command: string
  query: string
  hits: PaperHit[]
  total?: number
  error?: string
  note?: string
  pending?: boolean
}

export interface AskTurn {
  role: 'user' | 'assistant'
  content: string
  /** Set on an assistant turn that is a command's result, not a model's answer. */
  tool?: AskTool
  /** What was attached to the question. Only ever on a user turn. */
  images?: AskImage[]
  /** Set while the answer is still streaming in. */
  pending?: boolean
  /** Cut short — by the stop button, or by a closed tab. Kept on the turn so a
   *  half-answer is never mistaken for a whole one when it is read back later. */
  stopped?: boolean
  model?: string
}

/** What the model was given — shown to the reader, because an assistant whose
 *  context is invisible is one you cannot tell is wrong. */
export interface AskContext {
  marks: number
  notes: number
  doc_chars: number
  has_story: number
  /** Pages of the PDF actually sent, and how many the paper has. When these
   *  differ the model was given part of the paper, which is the difference
   *  between an answer to trust and one to check. */
  pages: number
  pages_total: number
  /** How many pictures went with the question, and which model was actually
   *  shown them — not always the one in the picker, because most models
   *  cannot see at all. */
  images?: number
  seen_by?: string
  /** Attachments the server turned away: too big, or a format no model reads.
   *  Worth saying, because a screenshot that quietly never arrived looks
   *  exactly like a model that ignored it. */
  images_dropped?: number
  /** Why the answer is coming from a different model than the one showing. */
  vision_note?: string
  /** Links in the question that were fetched and given to the model. */
  web?: { url: string; label: string; files: number; error: string }[]
  /** What the question cites with @ (other papers, comments, notes, ideas,
   *  concepts, projects), read in as context. */
  cited?: { kind: string; id: string; label: string; found: boolean }[]
}

/** A cross-reference the typesetter already compiled into the PDF: a citation,
 *  a figure or table reference, a footnote, or an outbound URL. */
export interface DocLink {
  page: number
  rect: Rect
  kind: 'goto' | 'uri'
  /** What the destination is, for colouring: citation | figure | table |
   *  footnote | equation | section | theorem | algorithm | external | link. */
  ref: string
  /** `x` is where on the line it lands; links read before it was kept lack it. */
  target?: { page: number; y: number; x?: number }
  url?: string
}

/**
 * A place worth being able to return to.
 *
 * Not just a scroll position: recalling a tag replaces the pages entirely, and
 * a history that could only hold coordinates left you stranded — you followed a
 * tag out of the paper and there was no way back to where you had been reading.
 */
export type Spot =
  | { kind: 'page'; page: number; y: number }
  | { kind: 'recall'; tags: string[]; mode: 'any' | 'all'; scope: 'paper' | 'library' }

export interface Analysis {
  id: string
  paper_id: string
  prior_state: string
  problem: string
  action: string
  observation: string
  new_state: string
  key_advance: string
  deltas: string[]
  limitations: string[]
  open_questions: string[]
  methods: string[]
  datasets: string[]
  metrics: Record<string, string>
  keywords: string[]
  builds_on_raw: { title: string; year?: number; relation?: string; delta?: string }[]
  model: string
  source: string
  created_at: string
}

export interface LaidNode {
  id: string
  layer: number
  row: number
  /** Column along the depth axis; differs from `layer` where a wide layer was folded. */
  slot: number
  x: number
  y: number
  [k: string]: unknown
}

export interface LineageNode extends LaidNode {
  kind: 'paper' | 'ghost' | 'idea'
  title: string
  author_line: string
  year: number | null
  venue?: string
  status?: PaperStatus | string
  analyzed: boolean
  key_advance?: string
  problem?: string
  cluster: number
  tags: string[]
  promoted_node?: string
}

export interface LineageEdge {
  src: string
  dst: string
  relation: Relation
  delta: string
  confidence: number
  id: string
  source: string
  back?: boolean
}

export interface Lineage {
  nodes: LineageNode[]
  edges: LineageEdge[]
  layers: { layer: number; count: number; slot: number; slots: number }[]
  depth: number
  size: { w: number; h: number }
  stats: {
    papers: number
    analyzed: number
    ghosts: number
    edges: number
    orphans: number
    cycles_broken: number
  }
}

export interface TrajNode extends LaidNode {
  node_id: string
  db_id: string
  kind: NodeKind
  title: string
  summary: string
  parent: string
  status: string
  payload: Record<string, unknown>
  created_at: string
  paper_ids: string[]
}

export interface Trajectory {
  project: Project
  /** Null for a project with no repo. */
  sync: RepoState | null
  nodes: TrajNode[]
  edges: { src: string; dst: string; kind: string; note?: string; back?: boolean }[]
  layers: { layer: number; count: number; slot: number; slots: number }[]
  depth: number
  size: { w: number; h: number }
}

export interface Cluster {
  id: number
  label: string
  theme?: string
  terms: string[]
  size: number
  exemplar_paper_id: string
  exemplar_title: string
  year_range: [number, number] | null
}

export interface ClusterRun {
  id: string
  project_id: string
  method: string
  k: number
  silhouette: number
  clusters: Cluster[]
  points: { paper_id: string; x: number; y: number; cluster: number }[]
  created_at: string
  warning?: string
  papers: Record<string, { title: string; year: number | null; author_line: string; status: string }>
}

/**
 * The proximity map: what sits near what, and why.
 *
 * Positions arrive already laid out — the same vectors that decide the themes
 * decide the geometry, so a reload gives the same picture and the map is worth
 * memorising.
 */
export interface PaperMapNode {
  id: string
  title: string
  author_line: string
  year: number | null
  /** When it appeared, as a fractional year — the month, where an arXiv id says it. */
  when?: number | null
  venue: string
  status: string
  rating: number
  starred: boolean
  has_pdf: boolean
  analyzed: boolean
  key_advance: string
  problem: string
  /** The named methods, datasets and keywords this paper works with. */
  concepts: string[]
  theme: number
  degree: number
  /** Sits between themes: one of the few papers joining two lines of work. */
  bridge: boolean
  reaches: number[]
  x: number
  y: number
  /** What it grew out of; see `PaperMap.ghosts` for the ones not on the map. */
  sparked_by?: Predecessor[]
}

/** Why two papers are near each other. `kind` is ordered by how much it claims. */
export type PaperMapEdgeKind = 'cited' | 'concept' | 'topic'

export interface PaperMapEdge {
  id: string
  a: string
  b: string
  kind: PaperMapEdgeKind
  score: number
  topic: number
  concept: number
  /** Named things both papers work with — the readable reason for the edge. */
  shared: string[]
  /** Vocabulary responsible for the topical part of the score. */
  terms: string[]
  cross: boolean
  /** Similarity part by part, in the app's six parts — only parts both papers state. */
  parts?: Partial<Record<'motivation' | 'hypothesis' | 'problem' | 'method' | 'result' | 'limitation', number>>
  relation?: string
  delta?: string
  src?: string
  dst?: string
  /** What a model made of it, once the map has been read. */
  tie: PaperMapTie | null
}

export interface PaperMapTie {
  kind: 'develops' | 'shares' | 'contrasts'
  /** The paper that took it further. Only for develops. */
  later: string
  concept: string
  developed: string
  differs: string
  /** Part by part: the six parts they substantially share, and where they part ways. */
  same?: string[]
  differ?: string[]
  model: string
}

/** A question the papers answer differently, and the sides that answer it. */
export interface ConceptDebate {
  key: string
  question: string
  /** What every side takes for granted. */
  shared: string
  sides: {
    name: string
    /** The hypothesis: a claim that could be false. */
    bet: string
    value: string
    how: string
    members: string[]
    papers: string[]
  }[]
  /** What would settle it. */
  crux: string
}

export interface ConceptContrast {
  debates: ConceptDebate[]
  contrasts: { a: string; b: string; about: string }[]
  model: string
  at: string
}

/** One way of grouping the papers has several of these. */
export interface PaperMapGroup {
  id: number
  name: string
  about: string
  papers: string[]
}

export type PaperMapWay = 'topic' | 'method'

export interface PaperMapTheme {
  id: number
  label: string
  terms: string[]
  concepts: string[]
  size: number
  exemplar_paper_id: string
  exemplar_title: string
  year_range: [number, number] | null
  cx: number
  cy: number
}

export interface PaperMap {
  nodes: PaperMapNode[]
  edges: PaperMapEdge[]
  themes: PaperMapTheme[]
  size: { w: number; h: number }
  cell: { w: number; h: number }
  groupings: Record<PaperMapWay, { source: 'model' | 'words'; groups: PaperMapGroup[] }>
  ghosts?: MapGhost[]
  reading: { model: string; at: string; late: number; unread: number }
  stats: {
    papers: number
    analyzed: number
    edges: number
    cited_edges: number
    concept_edges: number
    bridges: number
    k: number
    silhouette: number
    isolated: number
  }
  params: { knn: number; min_score: number; use_fulltext: boolean; seed: number }
}

export interface UsageBucket {
  calls: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd: number
  seconds: number
  estimated_calls: number
}

export interface UsageSummary {
  total: UsageBucket
  /** Kept apart from `cloud` on purpose: free-and-slow vs billed-and-fast. */
  local: UsageBucket
  cloud: UsageBucket
  by_model: { provider: string; model: string; is_local: boolean; calls: number; total_tokens: number; cost_usd: number; seconds: number }[]
  by_task: { task: string; calls: number; total_tokens: number; cost_usd: number }[]
  by_project: { project_id: string; name: string; total_tokens: number; local_tokens: number; cloud_tokens: number; cost_usd: number; calls: number }[]
  pricing: Record<string, Rate>
  window_days: number | null
  local_model: { model: string; provider: string; last_used: string; calls: number } | null
}

/** Where a paper's Chinese edition stands. */
export interface TranslationState {
  state: 'none' | 'held' | 'running' | 'ready' | 'error'
  ready: boolean
  has_pdf: boolean
  /** The original PDF was replaced after it was translated. */
  stale: boolean
  progress: { stage?: string; done?: number; total?: number } | null
  error: string
  job_id: string
  /** Waiting for off-peak hours: when it starts (UTC ISO). */
  held_until?: string
  result: { passages?: number; formulas?: number; untranslated?: number }
}

/** The paper retold as a short story, in its own order (services/fine_read). */
export interface FineRead {
  /** Each section of the paper, in order; `page` is 1-based, 0 when unknown. */
  sections: { heading: string; level: 1 | 2; page: number; text: string }[]
  concepts: string[]
  model: string
  words: number
  created_at: string
}

/** ⌘F across the workbench (services/grep). */
export type GrepKind = 'title' | 'page' | 'abstract' | 'mark' | 'note' | 'thought' | 'idea' | 'advance'
export interface GrepGroup {
  kind: GrepKind
  paper_id: string
  ref_id: string
  title: string
  /** 1-based, for a page. */
  page: number
  /** Matches in it; `lines` holds the first of them. */
  n: number
  /** A window of the line each match is on; the match is text[at, at+len). */
  lines: { text: string; at: number; len: number; head: boolean; tail: boolean }[]
}
export interface GrepResult {
  groups: GrepGroup[]
  matches: number
  places: number
  truncated: boolean
  counts: Partial<Record<GrepKind, number>>
  ms: number
  indexing?: boolean
}

export interface Job {
  id: string
  kind: string
  label: string
  project_id: string
  /** The paper the work is about, where there is one — set from the moment the
   *  job is queued, unlike anything in `result`. */
  paper_id: string
  status: 'queued' | 'running' | 'done' | 'error' | 'skipped'
  detail: string
  result: Record<string, unknown>
  created_at: string
  started_at: string
  finished_at: string
  /** Set while the job is held for off-peak hours: the UTC time it is let go. */
  run_after?: string
  /** Let go with others at the start of off-peak hours, or queued by a sweep:
   *  announced once as a batch (a notice), not with a toast each. */
  batch?: string
}

/** A message the workbench leaves for you — what off-peak work did. */
export interface Notice {
  id: string
  kind: 'offpeak_start' | 'offpeak_done' | 'sweep' | string
  title: string
  body: string
  link: string
  items: { id?: string; label: string; status: string; detail: string; link: string }[]
  read: boolean
  created_at: string
}

export type SweepEvery = 'off' | 'daily' | 'weekly' | 'biweekly'
export interface SweepCfg {
  every: SweepEvery
  unread: boolean
  maps: boolean
  index: boolean
  limit: number
}

export interface OffpeakState {
  /** Peak now; `offpeak_at` is when it ends (UTC ISO). */
  peak: boolean
  offpeak_at: string
  /** Off-peak: when the next peak window starts (UTC ISO). */
  peak_at?: string
  /** Whether the default model's provider charges by the hour at all. */
  priced: boolean
  holding: boolean
  held: Job[]
  sweep: SweepCfg & { last: Job | null; next_at: string; running: boolean }
  holidays: string[]
  unread: number
}

export interface Stage {
  key: string
  label: string
  blurb: string
  metric: number
  metric_label: string
  attention: number
  attention_label?: string
}

export interface Nudge {
  stage: string
  route: string
  action: string
  text: string
  why: string
  /** Present when this is work a model can be sent off to do on its own. */
  job?: {
    kind: string
    label: string
    payload: Record<string, unknown>
    /** Job kinds this errand sets off; the row stays busy while they run. */
    tracks?: string[]
    uses_model: boolean
    verb: string
    estimate: string
  }
}

export interface Digest {
  project: Project | null
  stages: Stage[]
  nudges: Nudge[]
  since: {
    papers_added: number
    papers_parsed: number
    steps_logged: number
    ideas_captured: number
    jobs: { kind: string; label: string; detail: string }[]
    window_days: number
  }
  loose_ends: { kind: string; text: string; source: string; route: string }[]
  up_next: ReadingQueue
  counts: Record<string, number | null>
}

export interface ActivityEvent {
  at: string
  kind: 'job' | 'step' | 'review'
  status: string
  title: string
  detail: string
  by: string
}

/* --- the trace ----------------------------------------------------------- */

/** The whole vocabulary, mirrored from `services/trace.VERBS`. Kept as a union
 *  rather than `string` so a typo in an instrumentation call is a build error
 *  and not a row the server silently drops. */
export type Verb =
  | 'open' | 'read' | 'revisit' | 'close'
  | 'mark' | 'note' | 'ask' | 'recall' | 'compare' | 'follow'
  | 'search' | 'filter' | 'star' | 'tag' | 'file' | 'capture' | 'visit'
  | 'step' | 'idea'
  | 'parse' | 'guide' | 'cluster' | 'index' | 'link' | 'fetch'
  | 'summarise' | 'discuss' | 'synthesise' | 'import' | 'other'

/** Where an event happened. Everything is optional: most calls know one or two
 *  of these and guessing at the rest would be worse than leaving them out.
 *
 *  `meta` is for structural facts only — a page number, a colour, a model name.
 *  Never a title, a query or a sentence from a paper: this is mirrored to a
 *  folder meant to be readable by someone else, and the server drops anything
 *  it does not recognise rather than trusting callers to remember. */
export interface TrackCtx {
  paper_id?: string
  project_id?: string
  object_type?: string
  object_id?: string
  surface?: string
  meta?: Record<string, string | number | boolean>
}

/** One unbroken stretch of attention, folded server-side out of raw events. */
export interface Episode {
  session_id: string
  actor: 'you' | 'workbench'
  paper_id: string
  surface: string
  project_id: string
  start: string
  end: string
  /** Attention actually measured, in ms. Zero and `measured: false` means
   *  "reconstructed from history that predates the trace" — not "no time". */
  ms: number
  /** Wall clock from first event to last. Larger than `ms` by however much of
   *  the stretch was spent away. */
  span_ms: number
  events: number
  pages: number[]
  verbs: Record<string, number>
  marks: number
  notes: number
  asks: number
  depth: '' | 'glanced' | 'touched' | 'skimmed' | 'worked' | 'studied'
  measured: boolean
}

export interface TraceDay {
  day: string
  you_ms: number
  workbench_ms: number
  marks: number
  asks: number
  papers: number
  events: number
}

export interface TraceTotals {
  read_ms: number
  workbench_ms: number
  papers: number
  episodes: number
  marks: number
  notes: number
  asks: number
  searches: number
  steps: number
  minutes_per_paper: number
  measured_episodes: number
  measured_papers: number
  by_depth: Record<string, number>
  touched_away: number
}

export interface ActivityFeed {
  window_days: number
  days: TraceDay[]
  totals: TraceTotals
  episodes: Episode[]
  labels: { papers: Record<string, { title: string; year: string }>; projects: Record<string, { title: string }> }
  verbs: Record<string, string>
  stored: number
}

export interface TraceFolder {
  path: string
  files: number
  bytes: number
  first_day: string
  last_day: string
  log_to_disk: boolean
  anonymise: 'hashed' | 'strict' | 'off'
  keep_days: number
}

/** How an idea was reached, as an analogy — see services/analogy.py. */
export interface IdeaAnalogy {
  move: 'transfer' | 'combine' | 'invert' | 'extend'
  sources: { title: string; paper_id: string; situation: string }[]
  essence: string
  target: string
  mapping: { from: string; to: string }[]
  slips: string
}

export interface Idea {
  id: string
  project_id: string
  /** {} when the idea carries no analogy. */
  analogy?: IdeaAnalogy | Record<string, never>
  kind: 'spark' | 'proposal'
  title: string
  body: string
  /** The same joints as a paper's advance record, in the conditional. */
  starts_from: string
  hypothesis: string
  /** Problem formulation: the exact setting it is posed in (one of the six parts). */
  problem?: string
  method: string
  expected_signal: string
  rationale: string
  risk: string
  parent_id: string
  /** Where it sits on the roadmap: the trajectory step (node id) or planned
   *  idea (idea id) it comes after. Empty while it is still a loose spark. */
  after: string
  tags: string[]
  status: 'seed' | 'exploring' | 'committed' | 'dropped'
  novelty: number
  effort: string
  source_paper_ids: string[]
  source_papers?: { id: string; title: string }[]
  origin: string
  origin_ref: string
  promoted_node: string
  created_at: string
  updated_at: string
  /** On the board only: what a card needs of the trace. */
  notes?: { at: string; text: string }[]
  status_at?: string
  entries?: number
}

/** One dated line in an idea's life. The first four are stored; the last two
 *  are read from where they happened. */
export interface IdeaEntry {
  id: number | string
  at: string
  kind: 'captured' | 'note' | 'edited' | 'status' | 'branched' | 'observed'
  text: string
  changes: Record<string, { from: string; to: string }>
  inferred: boolean
  ref?: string
  status?: string
}

/** A review axis: one of the app's six parts of a paper (components/paperParts.ts).
 *  Reviews from before that may still carry the old names. */
export type AxisKey =
  | 'motivation'
  | 'hypothesis'
  | 'problem'
  | 'method'
  | 'result'
  | 'limitation'
  | 'formulation'
  | 'goal'
  | 'solution'
  | 'results'
  | 'conclusion'

export type AxisVerdict = 'sound' | 'weak' | 'broken' | 'unresolved' | ''

export interface ReviewAxis {
  key: AxisKey
  label: string
  glyph: string
  brief: string
}

export interface IdeaDetail extends Idea {
  source_papers: {
    id: string
    title: string
    year: number | null
    author_line: string
    key_advance: string
    new_state: string
  }[]
  parent: { id: string; title: string } | null
  children: { id: string; title: string; status: string }[]
  trace: IdeaEntry[]
  /** Present only once the idea was committed and actually run. */
  outcome: {
    node_id: string
    status: string
    observation: {
      node_id: string
      title: string
      summary: string
      status: string
      payload: Record<string, unknown>
    } | null
  } | null
  /** Stress-tests of this idea, newest first. */
  reviews?: { id: string; status: string; created_at: string; verdict: string; scorecard: { axis: AxisKey; verdict: string }[] }[]
  from_review?: {
    id: string
    topic: string
    scorecard: { axis: string; verdict: string; finding: string }[]
  }
}

export interface Turn {
  seq: number
  round: number
  agent: string
  axis: AxisKey | ''
  verdict: AxisVerdict
  content: string
  created_at: string
}

export interface Synthesis {
  /** Set instead of the rest when the review stopped: why it did. */
  error?: string
  scorecard?: { axis: AxisKey; verdict: AxisVerdict; finding: string; weakest_point?: string }[]
  consensus?: string[]
  disagreements?: { point: string; positions: string; resolver: string }[]
  next_actions?: {
    title: string
    hypothesis?: string
    method?: string
    expected_signal?: string
    effort?: string
    priority?: number
  }[]
  verdict?: string
  /** An evolve run's close: the sharpened idea and how it got there. */
  mode?: 'evolve'
  final?: string
  versions?: number
  changelog?: { round: number; axis: string; verdict: string; objection: string; evidence?: string; test?: string;
    move?: 'revise' | 'defend'; change?: string; kept?: boolean; why?: string; still_open?: string }[]
  open_risks?: { axis: string; objection: string; test: string; still_open: string }[]
  models?: Record<string, string>
}

export interface Discussion {
  id: string
  project_id: string
  topic: string
  paper_ids: string[]
  personas: string[]
  axes: AxisKey[]
  rounds: number
  /** The idea it stress-tested, if it was one. */
  idea_id?: string
  /** evolve: proposer, challenger and judge sharpen the idea; review: the panel audits it. */
  mode?: 'evolve' | 'review'
  /** The run this one continues. */
  parent_id?: string
  seed?: { axis: string; verdict?: string; objection: string }[]
  status: string
  synthesis: Synthesis
  model: string
  created_at: string
  turns?: Turn[]
  papers?: { id: string; title: string }[]
}

export interface ProviderCfg {
  model: string
  base_url: string
  kind: string
  local?: boolean
  label?: string
  has_key: boolean
  configured: boolean
  /** Whether the model this provider is set to can read a picture. Worked out
   *  from the model id, so it is display-only — the writable override is
   *  `vision` in the provider's own config. */
  can_see?: boolean
}

/** USD per million tokens. `cached` is input the provider served from its
 *  cache (charged as `in` when absent); `offpeak` multiplies every rate
 *  outside DeepSeek's weekday peak hours. */
export interface Rate {
  in: number
  out: number
  cached?: number
  offpeak?: number
}

export interface Automation {
  auto_parse: boolean
  auto_cluster: boolean
  auto_maps: boolean
  auto_fetch_pdf: boolean
  offpeak_only: boolean
  workers: number
  /** Chinese public holidays, Beijing dates — off-peak all day. */
  holidays?: string[]
  sweep?: SweepCfg
}

export interface Config {
  chat_provider: string
  task_providers: Record<string, string>
  providers: Record<string, ProviderCfg>
  automation: Automation
  pricing: Record<string, Rate>
  embedding: { method: string; dims: number }
  zotero: { library_id: string; library_type: string; has_key: boolean }
  /** Optional key for the Semantic Scholar fallback behind Standing. */
  semantic_scholar?: { has_key: boolean }
  reader: { highlight_colors: HighlightColor[] }
  activity: { log_to_disk: boolean; anonymise: 'hashed' | 'strict' | 'off'; keep_days: number }
}

export interface Health {
  ok: boolean
  home: string
  db: string
  chat_provider: string
  providers_ready: Record<string, boolean>
  any_provider: boolean
  counts: Record<string, number>
}

export interface Persona {
  key: string
  label: string
  glyph: string
}

export interface Frontier {
  leaves: {
    paper_id: string
    title: string
    year: number | null
    new_state: string
    open_questions: string[]
    limitations: string[]
  }[]
  unanalyzed: { paper_id: string; title: string }[]
  counts: { papers: number; leaves: number; unanalyzed: number }
}

/** A hit in the library-wide index — one page, note, mark or parsed record. */
export interface CorpusHit {
  kind: 'page' | 'abstract' | 'note' | 'mark' | 'advance'
  paper_id: string
  ref_id: string
  /** 1-based, and 0 when the row is not a page of a PDF. */
  page: number
  /** The matched text with `<<`/`>>` around each matched term. */
  snippet: string
  score: number
}

/** Everything one paper matched, grouped so the list is a list of papers. */
export interface CorpusResult {
  paper_id: string
  title: string
  author_line: string
  year: number | null
  venue: string
  has_pdf: boolean
  status: string
  score: number
  kinds: CorpusHit['kind'][]
  n_hits: number
  hits: CorpusHit[]
}

export interface CorpusSearch {
  query: string
  /** `all` when every word matched, `any` when it had to loosen to find anything. */
  matched: 'all' | 'any' | ''
  total: number
  shown: number
  papers: CorpusResult[]
  indexed: number
  remaining: number
}

/** One passage an answer was built on, and where it came from. */
export interface Source {
  tag: string
  paper_id: string
  title: string
  author_line: string
  year: number | null
  kind: CorpusHit['kind']
  page: number
  ref_id: string
}

/** One paper an answer was built on, for the coarser `[P3]` tag: a claim about
 *  the paper as a whole rather than about a passage on a page of it. */
export interface PaperCite {
  tag: string
  paper_id: string
  title: string
  author_line: string
  year: number | null
}

export interface QueueItem {
  paper_id: string
  title: string
  author_line: string
  year: number | null
  venue: string
  pages: number
  has_pdf: boolean
  status: string
  guided: boolean
  score: number
  matched_terms: string[]
  cited_by_read: number
  /** Why this paper is where it is, in words. */
  why: string
}

export interface ReadingQueue {
  queue: QueueItem[]
  terms: string[]
  sources: string[]
  unread?: number
  reason: string
}

/**
 * Whether this device is allowed in.
 *
 * `locked` is about the workbench — has a passcode been set at all. `authed`
 * is about this browser, and folds in the two ways it can be true without one
 * being typed: no lock exists, or the request came from the machine itself.
 * The UI only ever needs the second one; the first is what lets Settings say
 * which state it is offering to change.
 */
export interface AuthState {
  locked: boolean
  authed: boolean
  local: boolean
  secure?: boolean
}

/* ---------------------------------------------------------------------------
   The notebook — what you made of it
   ------------------------------------------------------------------------- */

/** Which move you were making, not what it was about. See `models.Thought`. */
export type ThoughtKind = 'insight' | 'question' | 'metaphor' | 'synthesis' | 'objection'

/** How a thought is tied to the thing at the other end. The relation carries
 *  the understanding, which is why it has a `why` beside it.
 *
 *  Not `Relation`: that is already taken by the lineage edge between two
 *  papers, which is a claim about the literature. This is a claim about what
 *  you make of it, and conflating the two would be the first step towards
 *  drawing them on the same map. */
export type AnchorRelation =
  | 'about' | 'like' | 'unlike' | 'because'
  | 'contradicts' | 'generalises' | 'instance_of' | 'prompted_by' | 'answers'

/** `outside` is the one that resolves to nothing in this database: a piece of
 *  knowledge you already had, named by you. */
export type TargetKind = 'paper' | 'mark' | 'thought' | 'idea' | 'node' | 'outside'

/**
 * A claim, and the note that recorded it.
 *
 * Both ends are nameable. `from_kind` empty means the subject is the thought
 * itself — the ordinary case, and the one that has to stay free to write. Set,
 * the claim stands between two arbitrary things and the note merely holds it:
 * "beam search is an instance of best-first search" has the note at neither
 * end, which is the shape most worked-out things actually have.
 */
export interface Anchor {
  id: string
  thought_id: string
  from_kind: TargetKind | ''
  from_id: string
  from_label: string
  target_kind: TargetKind
  target_id: string
  label: string
  relation: AnchorRelation
  why: string
  created_at: string
}

/** One freehand stroke. Points are `[x0,y0,x1,y1,…]` normalised to 0..1, the
 *  same shape a mark's ink uses — so `components/reader/ink.ts` draws both. */
export interface SketchStroke {
  d: number[]
  color: string
  width: number
}

/** A labelled box. When it carries an `anchor`, the box is not a drawing of a
 *  link — it is one, and the anchor exists in the database beside it. */
/** What a block is drawn as. A block diagram means something by its shapes —
 *  a process is not a decision is not a store — and a tool that only draws
 *  rectangles makes you write that distinction out in words instead. */
export type BlockShape = 'round' | 'rect' | 'ellipse' | 'diamond'

export interface SketchBlock {
  id: string
  x: number
  y: number
  w: number
  h: number
  text: string
  shape?: BlockShape
  anchor?: { target_kind: TargetKind; target_id: string; label: string }
}

export interface SketchEdge {
  id: string
  from: string
  to: string
  label: string
  /** Which side each end leaves from, when you drew it from a port. Kept so a
   *  route you chose survives the boxes being moved — recomputing the nearest
   *  side every render makes arrows jump about as a diagram is tidied. */
  fromSide?: 'n' | 'e' | 's' | 'w'
  toSide?: 'n' | 'e' | 's' | 'w'
  /** How it gets there. Orthogonal by default, because that is what makes a
   *  diagram scannable: lines run along the grid and a corner means something
   *  turned. */
  route?: 'elbow' | 'straight' | 'curve'
  /** A sentence about why this connection is here.
   *
   *  Distinct from `label`, and the distinction is the same one the notebook
   *  makes everywhere: the label is what the arrow is *called* — a word on the
   *  line, "feeds", "blocks" — and the note is what you would say if someone
   *  asked why you drew it. The second is where the understanding lives, and a
   *  diagram that can only hold the first is a diagram you will not be able to
   *  read back in six months. */
  note?: string
}

/** One element of an Excalidraw scene, kept as Excalidraw writes it. */
export interface DrawElement {
  id: string
  type: string
  x: number
  y: number
  width: number
  height: number
  text?: string
  isDeleted?: boolean
  containerId?: string | null
  boundElements?: { id: string; type: string }[] | null
  startBinding?: { elementId: string } | null
  endBinding?: { elementId: string } | null
  [k: string]: unknown
}

export interface Sketch {
  /** The drawing, as an Excalidraw scene. Older drawings have only the
   *  strokes / blocks / edges below, and are converted when opened. */
  scene?: { elements: DrawElement[]; files?: Record<string, unknown> }
  /** The drawing in words — its boxes, what connects to what, its text — so
   *  the app's model (and search) can read what was drawn. */
  outline?: string
  strokes?: SketchStroke[]
  blocks?: SketchBlock[]
  edges?: SketchEdge[]
}

export interface Thought {
  id: string
  project_id: string
  kind: ThoughtKind
  title: string
  body: string
  sketch: Sketch
  tags: string[]
  confidence: number
  /** Starred and anchored as papers are (★ in front, ⚓ what the project stands on). */
  starred?: boolean
  anchor?: boolean
  recalled_at: string
  recall_count: number
  due_at: string
  ease: number
  interval_days: number
  archived: boolean
  /** For a question: the thought that closed it. The question is kept as the
   *  answer's lineage rather than edited away — what was worth asking is
   *  easier to forget than what turned out to be true. */
  answered_by: string
  created_at: string
  updated_at: string
  anchors?: Anchor[]
  /** Every project the note is filed under; `project_id` is the first. */
  projects?: string[]
  /** The papers it is about, by name or by a passage it holds. One paper
   *  makes it that paper's own note (local); none or several, a project-level
   *  one (global). Sent by the list endpoints. */
  paper_ids?: string[]
  papers?: { id: string; title: string }[]
  /** "global": a project note even though it names one paper; "paper": a
   *  paper note (on `home_paper`) even though it names others; "": its papers
   *  decide. */
  scope?: string
  /** With scope "paper": the paper whose own note it is. */
  home_paper?: string
  /** The paper whose own note it is, as the server works it out; "" for a
   *  project note. Sent by the list endpoints. */
  home_paper_id?: string
  /** The file it was imported from, kept as it is (a PDF). */
  file?: { name?: string; type?: string; pages?: number; bytes?: number }
}

/** A paper's own note, as listed under the paper. */
export interface PaperNote {
  id: string
  title: string
  gist: string
  kind: string
  tags: string[]
  starred: boolean
  anchor: boolean
  projects: string[]
  updated_at: string
}

/** A thought found by way of one of its anchors — what a paper shows about
 *  itself, with the edge that got you there. */
export interface Backlink extends Omit<Thought, 'anchors'> {
  via: Anchor
  /** Which end of the claim this thing was found on, so the sentence can be
   *  rendered the right way round. */
  side: 'subject' | 'object'
}

/** One passage a linked note holds: a mark, resolved to where it is. */
export interface LinkedPassage {
  anchor_id: string
  mark_id: string
  relation: AnchorRelation
  why: string
  /** What the passage said when it was linked — kept, so a passage whose mark
   *  has since been deleted is still legible rather than a dangling id. */
  label: string
  /** False once the mark is gone. Undo restores a mark under its old id, and
   *  the passage comes back with it. */
  alive: boolean
  paper_id: string
  paper_title: string
  page: number
  /** How far down the page it begins — where a jump to it lands. */
  y: number
  kind: MarkKind | ''
  color: HighlightColor | ''
  quote: string
  comment: string
  origin: 'human' | 'ai' | ''
  /** For your own marks, 'example' too: an example or a result. */
  role: MarkRole | FrontRole | 'example' | ''
  created_at: string
}

/**
 * One idea, tied to every passage it turns up in.
 *
 * Not a new kind of object: it is a thought whose anchors land on marks, so it
 * lives in the Notebook like any other and joins the graph and the revisits.
 * The reader just asks it a different question — where are its passages.
 */
export interface LinkedNote extends Omit<Thought, 'anchors'> {
  passages: LinkedPassage[]
}

export interface OutsideName {
  label: string
  count: number
}

export interface NotebookNode {
  id: string
  kind: TargetKind | 'thought'
  sub: string
  label: string
  confidence?: number
  n: number
}

export interface NotebookEdge {
  id: string
  from: string
  to: string
  relation: AnchorRelation
  why: string
  /** The note that recorded the claim — the way back to the reasoning, even
   *  when the note is neither end of it. */
  via: string
}


/** What is sent to write a thought down. Not `Partial<Thought>`: an anchor
 *  that does not exist yet has no id, no thought to belong to and no date, and
 *  a type that says otherwise makes the composer lie to itself. */
export interface AnchorDraft {
  from_kind?: TargetKind | ''
  from_id?: string
  from_label?: string
  target_kind: TargetKind
  target_id?: string
  label?: string
  relation?: AnchorRelation
  why?: string
}

export interface ThoughtDraft {
  title?: string
  body?: string
  kind?: ThoughtKind
  project_id?: string
  tags?: string[]
  confidence?: number
  sketch?: Sketch
  anchors?: AnchorDraft[]
  /** "paper": a paper note (on `home_paper`, else its first paper) even if it
   *  names other papers too; "global": a project note. */
  scope?: '' | 'paper' | 'global'
  home_paper?: string
}

/** One paper on a pre-capture reading list, as the index returned it. */
export interface PrecapturePick {
  /** What `/papers/add` resolves back to this exact paper. */
  ref: string
  title: string
  authors: string[]
  year: number | null
  venue: string
  citation_count: number
  abstract: string
  url: string
  /** Why the model put it on the list; empty when no model answered. */
  why: string
  /** The library's id for it, when it is already there. */
  in_library: string
  /** Shown by an earlier search and not added: when, and how often. */
  seen?: { first: string; last: string; times: number } | null
}

/** One paper on the "what's new" list, and why it earned its place. */
export interface WhatsNewPick extends PrecapturePick {
  /** ISO publication date, when the index knows it. */
  date: string
  /** The top conference or journal it appeared at, if any. */
  top_venue: string
  /** Top labs among its authors' institutions. */
  labs: string[]
  /** 50+ citations already. */
  cited: boolean
  /** Already filed under this project — nothing to add. */
  in_project: boolean
  /** The ranking, part by part, so the list can say why a paper sits where it does. */
  score: { venue: number; labs: number; cited: number; recent: number; total: number }
}

export interface WhatsNew {
  papers: WhatsNewPick[]
  queries: string[]
  months: number
  since?: string
  candidates: number
  qualified: number
  model: string
}

export interface Precapture {
  queries: string[]
  reading: string
  /** Empty when no model answered and the piles are sorted by the numbers alone. */
  model: string
  candidates: number
  key: PrecapturePick[]
  recent: PrecapturePick[]
  popular: PrecapturePick[]
}

/** A paper this one grew out of — backend/services/predecessors.py. */
export interface Predecessor {
  title: string
  year: number | null
  /** extends | advances | contradicts | applies | compares | cites (on citations alone). */
  relation: string
  /** What this paper does differently from it. */
  delta: string
  /** Which of the six parts it sparked, when the parse says. */
  part: import('./components/paperParts').PartKey | ''
  /** How often this paper's body cites it. */
  cited: number
  /** Its entry in this paper's reference list. */
  ref: { page: number; x: number; y: number } | null
  paper_id: string
  in_library: boolean
  /** On the map: the ghost it is drawn as, when it is not on the map itself. */
  ghost?: string
}

/** A predecessor that is not on the map, drawn in outline. */
export interface MapGhost {
  id: string
  title: string
  year: number | null
  when: number | null
  /** In the library but outside this map's scope. */
  paper_id: string
  /** The papers on the map that grew out of it. */
  children: string[]
}

/** One of your marks, found by its words — to cite it from somewhere else. */
export interface MarkHit {
  id: string
  paper_id: string
  paper_title: string
  page: number
  quote: string
  comment: string
  /** Set when the mark is a concept of yours. */
  concept: string
  color: string
}

/** One answer from the find-anything search (backend/services/findany.py). */
export interface FindHit {
  kind: 'paper' | 'mark' | 'note' | 'idea' | 'project'
  id: string
  title: string
  href: string
  sub: string
  /** A mark's paper. */
  paper_id?: string
  concept?: string
  /** A paper's reference tag: "Huang et al., 2025". */
  cite?: string
  /** A mark's number on its paper. */
  seq?: number
  score: number
  /** For a suggested tie: the words it shares with the note. */
  because?: string[]
}


/** A paper resting on a core concept, and how. */
export interface CorePaper {
  paper_id: string
  title: string
  year: number | null
  /** invented / extended / adopted by the paper; mine — a passage you marked ◆. */
  role: 'invented' | 'extended' | 'adopted' | 'mine'
  /** Which of its parts the concept underpins. */
  parts: string[]
  /** How this paper uses it, in a phrase. */
  here: string
  page: number
  mark_id?: string
}

export interface CoreEntry {
  id: string
  name: string
  gist: string
  aliases: string[]
  mine: boolean
  /** How many papers rest on it. */
  count: number
  papers: CorePaper[]
}

/** The concept map drawn from the library's shared vocabulary. */
export interface CoreMap {
  concepts: CoreEntry[]
  /** Communities of concepts that papers keep resting on together. */
  threads: { id: number; name: string; members: string[]; papers: number }[]
  /** Two concepts tied by the papers resting on both (w: summed, a paper with
   *  many concepts counting less for each pair). */
  ties: { a: string; b: string; w: number }[]
  papers: number
  read: number
  shared: number
  job: { id: string; status: string; detail: string } | null
}

/** What you have written that touches a core concept, across papers. */
export interface CoreTakes {
  verdicts: { thought_id: string; paper_id: string; title: string; year: number | null; line: string }[]
  comments: { mark_id: string; paper_id: string; title: string; page: number; text: string }[]
  notes: { thought_id: string; title: string; kind: string; tags: string[]; snippet: string }[]
}


/** An entry in the shared vocabulary of concepts, as the @ picker finds it. */
export interface CoreConceptHit {
  id: string
  key: string
  name: string
  gist: string
  aliases: string[]
  /** ai — named by a paper's read; mine — yours. */
  origin: string
  /** Papers resting on it. */
  papers?: number
}

/** Everything about a concept you cite (services/core_concepts.related). */
export interface ConceptRelated {
  concept: CoreConceptHit | null
  papers: { paper_id: string; title: string; year: number | null; role: string; page: number }[]
  comments: { mark_id: string; paper_id: string; title: string; page: number; text: string }[]
  notes: { thought_id: string; title: string; kind: string; snippet: string }[]
  similar: (CoreConceptHit & { score: number })[]
}


/** Everything the home page shows (api/home.py). */
export interface HomeData {
  week: {
    read_ms: number; papers: number; marks: number; notes: number; asks: number; compares: number
    ideas: number; steps: number; added: number
    days: { day: string; read_ms: number }[]
  }
  resume: { paper_id: string; title: string; status: string; last: string; ms: number; marks: number
    pages: number; fine: boolean; starred: boolean }[]
  projects: { id: string; key: string; state: { id: string; title: string } | null
    last_step: { id: string; kind: string; title: string; at: string } | null
    idea: { id: string; title: string; status: string } | null
    rhythm: number[]; new_papers: number }[]
  added: { paper_id: string; title: string; added_at: string; year: number | null; read: boolean; status: string
    projects: string[] }[]
  questions: { id: string; title: string; project_id: string; at: string }[]
  writing: { kind: 'note' | 'mark'; id: string; text: string; at: string; paper_id?: string; paper?: string; role?: string }[]
  /** Your to-read queue, starred first. */
  queue: { paper_id: string; title: string; status: string; starred: boolean }[]
  queue_total: number
  /** The tutorial project's id, if loaded: kept off this page. */
  tutorial: string
  library: { papers: number; unfiled: number; no_pdf: number; unread_ai: number; unparsed: number
    to_read: number; reading: number; read: number }
  system: { spend_week: number; calls_week: number; spend_month: number; running: number; held: number; unread: number
    latest_notice: { title: string; at: string } | null
    sweep: { every: string; next_at: string }; peak: boolean; offpeak_at: string }
}

/** A paper as the people views list it. */
export interface PersonPaper {
  id: string
  title: string
  year: number | null
  venue: string
  status: string
  starred: boolean
}

/** An author or a lab on the people map. */
export interface PersonNode {
  id: string
  name: string
  papers: string[]
  count: number
  first: number | null
  last: number | null
  /** Authors: their labs, most papers first. */
  labs?: string[]
  /** Labs: some of the people from it. */
  people?: string[]
}

export interface PeopleGraph {
  kind: 'authors' | 'labs'
  nodes: PersonNode[]
  /** Two authors who wrote together, two labs whose people did; w = papers. */
  edges: { a: string; b: string; w: number; papers: string[] }[]
  papers: Record<string, PersonPaper>
  total: number
  min_papers: number
  /** How many papers have their authors' OpenAlex ids and labs. */
  coverage: { papers: number; looked_up: number }
}

export interface AuthorRow {
  id: string
  name: string
  count: number
  first: number | null
  last: number | null
  labs: string[]
  openalex: string
  papers: PersonPaper[]
}

export interface AuthorList {
  authors: AuthorRow[]
  total: number
  coverage: { papers: number; looked_up: number }
}

/** One model provider as the status panel sees it: no model is asked anything. */
export interface ProviderStatus {
  name: string
  label: string
  local: boolean
  model: string
  base_url: string
  configured: boolean
  up: boolean
  ms: number | null
  served: string[]
  model_served?: boolean
  /** Only for an Ollama server. */
  ollama?: {
    version: string
    loaded: { name: string; vram_gb: number; context: number | null; until: string }[]
    installed: { name: string; size_gb: number; params: string; quant: string }[]
  } | null
}

export interface ServingStatus {
  chat_provider: string
  routes: Record<string, string>
  providers: ProviderStatus[]
}

/** The question a Studio brainstorm is aimed at: "How might we …?". */
export interface StudioFrame {
  text: string
  /** Why the model drafted this one, when it did. */
  why: string
  /** Drafted by the model and not edited since. */
  drafted: boolean
  at: string
}

/** A paper the weekly discover feed found for a project (services/discover). */
export type FeedStage = 'new' | 'seen' | 'kept' | 'dismissed'
export interface FeedItem {
  id: string
  project_id: string
  ref: string
  title: string
  authors: string[]
  year: number | null
  date: string
  venue: string
  url: string
  abstract: string
  signals: { top_venue?: string; labs?: string[]; cited?: boolean; citations?: number; read?: '' | 'must' | 'worth' | 'skim' }
  score: { venue?: number; labs?: number; cited?: number; recent?: number; like_yours?: number; total?: number }
  why: string
  comment: string
  model: string
  stage: FeedStage
  paper_id: string
  /** The paper is in your library already (kept here, or added since): its id. */
  in_library?: string
  /** Other projects it may belong to: found by their run too, or near their papers. */
  also?: { id: string; key: string; name: string; accent: string; why: 'found there too' | 'near'; score: number }[]
  run_at: string
  updated_at: string
}
export interface DiscoverProject {
  id: string
  key: string
  name: string
  accent: string
  last_at: string
  next_at: string
  best: string[]
  running: boolean
  queued: boolean
  /** Off: the weekly run skips it (Project settings › Discover). */
  watching?: boolean
  counts: Record<FeedStage, number>
  items: FeedItem[]
}
export interface DiscoverFeed { projects: DiscoverProject[]; every_days: number }

/** A concept you labelled (◆ concept), and the papers it points at (api/concepts.my_concepts). */
export interface MyConcept {
  key: string
  name: string
  created_at: string
  marks: { id: string; paper_id: string; page: number; quote: string; comment: string; edition: string }[]
  /** Your notes that mark it ◆ (`=={concept}name==`), with the line it sits in. */
  notes?: { id: string; title: string; line: string; project_id: string }[]
  /** Papers you marked it in, papers its note links to, papers that name it. */
  marked: string[]
  linked: string[]
  names: string[]
}
export interface MyConcepts {
  concepts: MyConcept[]
  papers: Record<string, { id: string; title: string; year: number | null; status: string; starred: boolean }>
  /** Concepts grouped by meaning (embeddings), nearest the centre first; papers
   *  placed in the group of the concepts that point to them most. */
  space?: { groups: string[][]; near: [string, string, number][]; by_meaning: boolean; paper_group: Record<string, number> }
}
