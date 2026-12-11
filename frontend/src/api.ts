import type { AuthorList, MyConcepts, DiscoverFeed, FeedItem, FeedStage, ServingStatus, StudioFrame, FindHit, MarkHit, PeopleGraph,
  IdeaAnalogy,
  ShareEntry,
  Standing,
  ActivityEvent, ActivityFeed, Analysis, Annotation, AxisKey, Cluster, ClusterRun, Config, Digest, Discussion,
  ConceptContrast, ConceptEntry, ConceptPattern, ConceptTour, DocLink, FineRead, Frontier, GrepResult, Guide, Health, RecallItem, Idea, IdeaDetail, IdeaEntry, Job, Lineage, Notice, OffpeakState, HomeData, CoreConceptHit, ConceptRelated, MarkDraft, MarkPatch, MarkTag, Note, Paper,
  Persona, Project, RecallResult, ReviewAxis, SearchHit, TagPaper, Trajectory, UsageSummary,
  CorpusSearch, PaperMap, ReadingQueue, Source, TraceFolder, AuthState,
  Thought, PaperNote, Anchor, AnchorDraft, ThoughtDraft, Backlink, LinkedNote, OutsideName, NotebookNode, NotebookEdge,
  TargetKind, Precapture, WhatsNew, LookupResult, RepoState, RepoSides, Research, ResearchNote, Roadmap, Neighbour, LogEntry, RepoIdea,
  TranslationState, CoreMap, CoreTakes } from './types'
import type { PrepCard } from './components/studio/Materials'

const BASE = '/api'

export class ApiError extends Error {
  status: number
  /** The refusal in full, when it is more than a sentence. */
  detail: unknown
  constructor(message: string, status: number, detail?: unknown) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

/**
 * What to do when the workbench says the door is shut.
 *
 * Reached from every call rather than from the one that happened to be first,
 * because a session does not expire at a convenient moment: it expires while
 * a page is loading, or halfway through a stream, and every one of those has
 * to end up at the same lock screen rather than at its own error toast.
 *
 * Only a `locked` body counts. A wrong passcode is also a 401, and that one
 * belongs to the lock screen already showing — bouncing it back through here
 * would clear the field the reader is typing in.
 */
let onLocked: (() => void) | null = null
export const whenLocked = (fn: (() => void) | null) => {
  onLocked = fn
}

const locked = (body: any): boolean => body?.locked === true || body?.detail === 'locked'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`
    let full: unknown
    try {
      const body = await res.json()
      if (res.status === 401 && locked(body)) onLocked?.()
      full = body?.detail
      if (body?.detail) {
        detail = typeof body.detail === 'string' ? body.detail : body.detail.message ?? JSON.stringify(body.detail)
      }
    } catch {
      /* the body was not JSON; the status line is all we have */
    }
    throw new ApiError(detail, res.status, full)
  }
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

const get = <T,>(p: string) => req<T>(p)

/**
 * Which edition of each paper the reader is showing: '' the original, 'zh' its
 * Chinese edition. The two share their pages, so everything addressed by page —
 * the PDF, its words, find, links, region text — and the marks made on it
 * follow this one switch rather than a parameter threaded through the reader.
 */
const editions = new Map<string, Edition>()
export type Edition = '' | 'zh' | 'fine'
export const setEdition = (id: string, ed: Edition) => {
  if (ed) editions.set(id, ed)
  else editions.delete(id)
}
export const editionOf = (id: string): Edition => editions.get(id) ?? ''
/** `e` names the edition outright — the compare pane holds the paper's other
 *  edition beside the reader's, so one paper can be on screen in both. */
const ed = (id: string, sep: '?' | '&' = '?', e?: Edition) => {
  const v = e ?? editionOf(id)
  return v ? `${sep}ed=${v}` : ''
}
const post = <T,>(p: string, body?: unknown) =>
  req<T>(p, { method: 'POST', body: JSON.stringify(body ?? {}) })
const patch = <T,>(p: string, body: unknown) =>
  req<T>(p, { method: 'PATCH', body: JSON.stringify(body) })
const del = <T,>(p: string) => req<T>(p, { method: 'DELETE' })

/** Minutes east of UTC. Everything is stored in UTC; a page about where the
 *  day went has to draw its day boundaries where the reader's are, and the
 *  server has no way to know that unless it is told. */
export const tzOffset = (): number => -new Date().getTimezoneOffset()

const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

/**
 * POST an endpoint that answers with a `text/event-stream`, invoking `onEvent`
 * for each frame. EventSource cannot POST, so the stream is read by hand.
 */
export async function stream(
  path: string,
  body: unknown,
  onEvent: (e: any) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamRequest(path, onEvent, signal, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
}

/** Follow a GET event stream — used to watch work that is already running. */
export async function follow(
  path: string,
  onEvent: (e: any) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamRequest(path, onEvent, signal, { method: 'GET' })
}

async function streamRequest(
  path: string,
  onEvent: (e: any) => void,
  signal: AbortSignal | undefined,
  init: RequestInit,
): Promise<void> {
  const res = await fetch(BASE + path, { ...init, signal })
  if (!res.ok || !res.body) {
    if (res.status === 401) onLocked?.()
    throw new ApiError(`stream failed: ${res.status} ${res.statusText}`, res.status)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let cut: number
    while ((cut = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, cut)
      buf = buf.slice(cut + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        try {
          onEvent(JSON.parse(line.slice(5).trim()))
        } catch {
          /* a partially-flushed frame; the next chunk completes it */
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------

export const api = {
  authStatus: () => get<AuthState>('/auth/status'),
  unlock: (passcode: string) => post<AuthState>('/auth/login', { passcode }),
  signOut: () => post<AuthState>('/auth/logout'),
  /** The walk-through project: loaded once, found again after. */
  loadTutorial: () => post<{ id: string; key: string }>('/demo/tutorial'),
  setPasscode: (passcode: string, current = '') =>
    req<AuthState>('/auth/passcode', { method: 'PUT', body: JSON.stringify({ passcode, current }) }),

  // --- the notebook ------------------------------------------------------
  thoughts: (p: {
    project?: string; kind?: string; tag?: string; q?: string
    target_kind?: string; target_id?: string; archived?: boolean; limit?: number
  } = {}) => get<{ thoughts: Thought[]; total: number }>(`/notebook/thoughts${qs(p)}`),
  thought: (id: string) => get<Thought>(`/notebook/thoughts/${id}`),
  /** Your verdict on each paper that has one, by paper id. */
  verdicts: () => get<Record<string, { id: string; body: string; updated_at: string }>>('/notebook/verdicts'),
  writeThought: (body: ThoughtDraft) => post<Thought>('/notebook/thoughts', body),
  editThought: (id: string, body: Partial<Thought>) =>
    patch<Thought>(`/notebook/thoughts/${id}`, body),
  dropThought: (id: string) => del<{ ok: boolean }>(`/notebook/thoughts/${id}`),
  /** File notes under a project (add), take them out (remove), or make it
   *  their only one (move) — notes filed the way papers are. */
  fileThoughts: (ids: string[], project_id: string, op: 'add' | 'remove' | 'move') =>
    post<{ thoughts: Thought[] }>('/notebook/thoughts/file', { ids, project_id, op }),
  /** Each paper's own notes (about it and no other paper), by paper id. */
  /** A ◎ project note started from a paper, prefilled with what is known of it. */
  noteFromPaper: (paper_id: string, project_id = '') =>
    post<Thought>('/notebook/thoughts/from-paper', { paper_id, project_id }),
  notesByPaper: () => get<Record<string, PaperNote[]>>('/notebook/by-paper'),

  anchor: (tid: string, body: AnchorDraft) =>
    post<Anchor>(`/notebook/thoughts/${tid}/anchors`, body),
  editAnchor: (aid: string, body: Partial<Anchor>) =>
    patch<Anchor>(`/notebook/anchors/${aid}`, body),
  dropAnchor: (aid: string) => del<{ ok: boolean }>(`/notebook/anchors/${aid}`),

  /** Every thought hung off one thing. `label` is for outside names, which
   *  have no id to match on. */
  backlinks: (kind: TargetKind, id = '', label = '') =>
    get<{ thoughts: Backlink[] }>(`/notebook/backlinks${qs({ kind, id, label })}`),
  /** Notes that hold passages: every one reaching into `paper`, or — with no
   *  paper named — the ones most recently linked into anywhere. */
  linkedNotes: (paper = '', limit?: number) =>
    get<{ notes: LinkedNote[] }>(`/notebook/linked${qs({ paper, limit })}`),
  outsideNames: () => get<{ names: OutsideName[] }>('/notebook/outside'),
  notebookTags: () => get<{ tags: { name: string; count: number }[] }>('/notebook/tags'),
  notebookGraph: (project = '') =>
    get<{ nodes: NotebookNode[]; edges: NotebookEdge[] }>(`/notebook/graph${qs({ project })}`),

  openQuestions: (project = '', limit = 50) =>
    get<{ questions: Thought[]; total: number }>(`/notebook/questions${qs({ project, limit })}`),
  answerQuestion: (qid: string, b: { body?: string; title?: string; confidence?: number; thought_id?: string }) =>
    post<{ question: Thought; answer: Thought }>(`/notebook/questions/${qid}/answer`, b),
  reopenQuestion: (qid: string) => post<Thought>(`/notebook/questions/${qid}/reopen`),


  health: () => get<Health>('/health'),
  config: () => get<Config>('/config'),
  providersStatus: () => get<ServingStatus>('/providers/status'),
  saveConfig: (patchBody: Partial<Config>) => req<Config>('/config', { method: 'PUT', body: JSON.stringify(patchBody) }),
  // `vision` is the subset of `models` that can be shown a screenshot.
  providerModels: (name: string) =>
    get<{ provider: string; models: string[]; vision: string[] }>(`/providers/${name}/models`),
  testProvider: (name: string) => post<{ ok: boolean; model?: string; reply?: string; error?: string; models: string[] }>(`/providers/${name}/test`),
  prompts: () =>
    get<{
      prompts: { key: string; label: string; description: string; kind: string; task: string }[]
      personas: Persona[]
      default_personas: string[]
      axes: ReviewAxis[]
      default_axes: AxisKey[]
    }>('/prompts'),

  // projects -----------------------------------------------------------------
  projects: () => get<Project[]>('/projects'),
  project: (id: string) => get<Project>(`/projects/${id}`),
  createProject: (b: {
    name: string
    description?: string
    kind?: string
    repo_path?: string
    start_title?: string
    start_summary?: string
    known_issues?: string[]
    /** Make `repo_path` as a new repo first: the folder, git init, a README. */
    new_repo?: boolean
    hook?: boolean
    readme?: string
    roadmap?: string
    /** A sub-project of this one (its key). */
    parent?: string
  }) => post<Project & { planned?: number }>('/projects', b),
  patchProject: (id: string, b: Partial<Project>) => patch<Project>(`/projects/${id}`, b),
  deleteProject: (id: string) => del(`/projects/${id}`),
  /** The Studio kitchen: materials you prepared, kept with the project. */
  kitchen: (id: string) => get<{ cards: PrepCard[] }>(`/projects/${id}/kitchen`),
  saveKitchen: (id: string, cards: PrepCard[]) =>
    req<{ cards: PrepCard[] }>(`/projects/${id}/kitchen`, { method: 'PUT', body: JSON.stringify({ cards }) }),
  scanRepos: (root: string) =>
    get<{
      root: string
      found: {
        repo_path: string
        name: string
        is_git: boolean
        has_trajectory: boolean
        states: number
        actions: number
        observations: number
        updated_at: string
        already_imported: boolean
        bound_project: { id: string; key: string; name: string } | null
      }[]
    }>(`/trajectory/scan${qs({ root })}`),
  bindRepo: (pid: string, repo_path: string) => post<Project>(`/projects/${pid}/bind`, { repo_path }),
  repoStatus: (pid: string) =>
    get<
      { bound: boolean; repo_path?: string; exists?: boolean; is_git?: boolean; hook?: boolean; sides?: RepoSides } & Partial<RepoState>
    >(`/projects/${pid}/repo`),
  /** Fold this project's commits into its log (a post-commit hook). */
  installHook: (pid: string) => post<{ hook: string }>(`/projects/${pid}/hook`),
  repoReload: (pid: string) => post<RepoState>(`/projects/${pid}/reload`),
  repoWrites: (pid: string, b: { allow_log?: boolean; allow_export?: boolean }) =>
    post<RepoState>(`/projects/${pid}/repo-writes`, b),
  research: (pid: string) => get<Research>(`/projects/${pid}/research`),
  roadmap: (pid: string) => get<Roadmap>(`/projects/${pid}/roadmap`),
  researchNote: (pid: string, path: string) =>
    get<ResearchNote>(`/projects/${pid}/research/note${qs({ path })}`),
  projectLog: (pid: string) =>
    get<{ entries: LogEntry[]; bound: boolean; commit_limit: number }>(`/projects/${pid}/log`),
  repoIdeas: (pid: string) => get<RepoIdea[]>(`/projects/${pid}/research/ideas`),
  copyRepoIdea: (pid: string, title: string) => post<Idea>(`/projects/${pid}/research/ideas/copy`, { title }),
  adopt: (b: { repo_path: string; name?: string; kind?: string; hook?: boolean; description?: string; readme?: string; roadmap?: string }) =>
    post<{
      project: Project
      imported: Record<string, number>
      hook: string
      from_readme?: boolean
      already?: boolean
      planned?: number
    }>('/projects/adopt', b),
  importTrajectory: (id: string, path: string, replace = true) =>
    post<{ imported: Record<string, number>; current_state: string }>(`/projects/${id}/import-trajectory`, { path, replace }),
  exportTrajectory: (id: string, path = '') => post<{ written: string; backup: string }>(`/projects/${id}/export-trajectory`, { path }),

  // trajectory ---------------------------------------------------------------
  trajectory: (id: string) => get<Trajectory>(`/projects/${id}/trajectory`),
  addNode: (id: string, b: Record<string, unknown>) => post(`/projects/${id}/nodes`, b),
  patchNode: (id: string, nodeId: string, b: Record<string, unknown>) => patch(`/projects/${id}/nodes/${nodeId}`, b),
  deleteNode: (id: string, nodeId: string) => del(`/projects/${id}/nodes/${nodeId}`),
  advance: (id: string, b: Record<string, unknown>) =>
    post<{ created: Record<string, string>; current_state: string }>(`/projects/${id}/advance`, b),
  jump: (id: string, nodeId: string) => post<{ current_state: string; title: string }>(`/projects/${id}/jump/${nodeId}`),
  addToProject: (id: string, paperIds: string[]) => post(`/projects/${id}/papers`, { paper_ids: paperIds }),
  removeFromProject: (id: string, paperId: string) => del(`/projects/${id}/papers/${paperId}`),
  /** One call, so a paper is never in both projects at once and never in
   *  neither — and so its relevance and role travel with it. */
  movePapers: (toProject: string, paperIds: string[], fromProject = '') =>
    post<{ moved: number; merged: number; total: number; project: string; name: string }>(
      `/projects/${toProject}/papers/move`,
      { paper_ids: paperIds, from_project: fromProject },
    ),

  // library ------------------------------------------------------------------
  /** Papers, marks, notes, ideas, projects — as typed, type-ahead, pinyin or fuzzy. */
  find: (q: string, o: { kinds?: string; project?: string; limit?: number; exclude?: string; near?: string; deep?: boolean } = {}) =>
    get<{ results: FindHit[] }>(`/find${qs({ q, ...o })}`),
  /** What a passage of writing is about — for suggesting ties. No model call. */
  findRelated: (text: string, project = '', exclude: string[] = []) =>
    post<{ results: FindHit[] }>('/find/related', { text, project, exclude }),
  searchMarks: (q: string, exclude = '') => get<{ marks: MarkHit[] }>(`/marks/search${qs({ q, exclude })}`),
  papers: (p: { project?: string; q?: string; status?: string; tag?: string; starred?: boolean; anchor?: boolean; sort?: string; desc?: boolean; has_pdf?: boolean; analyzed?: boolean }) =>
    get<{ total: number; papers: Paper[] }>(`/papers${qs(p)}`),
  paper: (id: string) => get<Paper>(`/papers/${id}`),
  patchPaper: (id: string, b: Partial<Paper>) => patch<Paper>(`/papers/${id}`, b),
  /** Your take, condensed by the app's model to the + / = / - points on the cover stamp. Cached per take. */
  takeStamp: (id: string, body: string) =>
    post<{ points: { sign: '+' | '=' | '-'; text: string }[]; cached?: boolean }>(`/papers/${id}/take-stamp`, { body }),
  deletePaper: (id: string) => del(`/papers/${id}`),
  /** Star or unstar a run of papers in one call — the direction is given, not
   *  toggled per paper, so a set never comes back half on. */
  starPapers: (paperIds: string[], starred: boolean) =>
    post<{ changed: number; starred: boolean; missing: string[] }>(
      '/papers/star', { paper_ids: paperIds, starred }),
  /** Mark papers you know well, or unmark them — a direction, not a toggle. */
  anchorPapers: (paperIds: string[], anchor: boolean) =>
    post<{ changed: number; anchor: boolean }>('/papers/anchor', { paper_ids: paperIds, anchor }),
  anchorView: (id: string, b: { provider?: string; model?: string } = {}) =>
    post<{ queued: boolean; job_id: string; already_running: boolean }>(`/papers/${id}/guide/anchor-view`, b),
  deletePapers: (paperIds: string[]) =>
    post<{ deleted: number; marks: number; notes: number; analyses: number; missing: string[] }>(
      '/papers/delete-batch', { paper_ids: paperIds }),
  refreshPaper: (id: string, b: { ref?: string; overwrite?: boolean } = {}) =>
    post<{ paper: Paper; changed: string[]; resolved_from: string; via: 'web' | 'pdf' }>(
      `/papers/${id}/refresh`, b),
  addPaper: (b: { ref: string; project_id?: string; tags?: string[]; with_pdf?: boolean }) =>
    post<{
      created: boolean
      pdf: boolean
      fulltext_chars: number
      warnings: string[]
      paper: Paper
      /** True when the paper was queued to be read in the background. */
      queued: boolean
    }>('/papers/add', b),
  addBibtex: (b: { text: string; project_id?: string }) =>
    post<{ created: number; updated: number; papers: Paper[] }>('/papers/bibtex', b),
  searchExternal: (q: string, source = 'arxiv', limit = 12) =>
    get<{ results: Partial<Paper>[] }>(`/papers/search${qs({ q, source, limit })}`),
  precapture: (idea: string, project_id = '') => post<Precapture>('/papers/precapture', { idea, project_id }),
  whatsNew: (project_id: string, months: 6 | 12) => post<WhatsNew>('/papers/whats-new', { project_id, months }),
  /** Every concept you labelled (◆ concept on a mark), and the papers each points at. */
  myConcepts: (project = '') => get<MyConcepts>(`/concepts/mine${qs({ project })}`),
  /** Your concepts whose name (or passage, or note) holds the words — names only, quick. */
  findMyConcepts: (q: string) => get<MyConcepts>(`/concepts/mine${qs({ q, light: true })}`),
  /** The weekly discover feed, for every project or one (services/discover). */
  discover: (project = '') => get<DiscoverFeed>(`/discover${qs({ project })}`),
  /** Turn a project's weekly feed on or off. */
  discoverWatch: (projectId: string, on: boolean) => post<{ watching: boolean }>(`/discover/${projectId}/watch`, { on }),
  discoverPull: (projectId: string) => post<{ queued: boolean; job_id: string }>(`/discover/${projectId}/pull`),
  discoverStage: (itemId: string, stage: FeedStage) => patch<FeedItem & { added: boolean }>(`/discover/items/${itemId}`, { stage }),
  peopleGraph: (o: { project?: string; kind?: 'authors' | 'labs'; min_papers?: number }) =>
    get<PeopleGraph>(`/people/graph${qs({ project: o.project ?? '', kind: o.kind ?? 'authors', min_papers: String(o.min_papers ?? 2) })}`),
  peopleAuthors: (project = '', q = '') => get<AuthorList>(`/people/authors${qs({ project, q })}`),
  peopleMore: (author: string, project_id = '') =>
    get<LookupResult & { author?: string; name?: string; error?: string }>(`/people/more${qs({ author, project_id })}`),
  peopleEnrich: (project = '', again = false) => post<{ job_id: string; queued: boolean }>('/people/enrich', { project, again }),
  lookup: (query: string, project_id = '', opts: { ai?: boolean; library?: boolean } = {}) =>
    post<LookupResult>('/papers/lookup', { query, project_id, ...opts }),
  related: (paperId: string, project_id = '') =>
    get<LookupResult>(`/papers/${paperId}/related${project_id ? `?project_id=${encodeURIComponent(project_id)}` : ''}`),
  tags: () => get<{ id: string; name: string; color: string; count: number }[]>('/papers/tags'),
  standing: (id: string, refresh = false) =>
    get<{ standing: Standing | null; error: string }>(`/papers/${id}/standing${refresh ? '?refresh=true' : ''}`),
  share: (paper_ids: string[]) => post<{ papers: ShareEntry[] }>('/share', { paper_ids }),
  fillStanding: (project = '') => post<{ queued: number }>('/standing/fill', { project }),
  fetchPdf: (id: string) => post<{ pdf: boolean; fulltext_chars: number; page_count: number }>(`/papers/${id}/fetch-pdf`),
  /** The file itself, for a paper whose PDF cannot be fetched: stored on this
   *  paper rather than imported as a new one. Multipart, so not through `req`,
   *  whose JSON content type would mangle the body. */
  attachPdf: async (id: string, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    const res = await fetch(`${BASE}/papers/${id}/pdf`, { method: 'POST', body: fd })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new ApiError(body?.detail ?? res.statusText, res.status, body)
    return body as { pdf: boolean; fulltext_chars: number; page_count: number }
  },
  extract: (id: string) => post<{ fulltext_chars: number; page_count: number }>(`/papers/${id}/extract`),
  doc: (id: string, e?: Edition) => get<{ pages: { w: number; h: number }[]; outline: { level: number; title: string; page: number }[]; page_count: number }>(`/papers/${id}/doc${ed(id, '?', e)}`),
  words: (id: string, page: number) =>
    get<{ page: number; words: { x: number; y: number; w: number; h: number; t: string; b: number; l: number; n: number }[] }>(`/papers/${id}/words/${page}${ed(id)}`),
  pageUrl: (id: string, page: number, scale = 2) => `${BASE}/papers/${id}/page/${page}?scale=${scale}${ed(id, '&')}`,
  figureUrl: (id: string, page: number, c: { x: number; y: number; w: number; h: number }, scale = 2) =>
    `${BASE}/papers/${id}/page/${page}?scale=${scale}&clip=${[c.x, c.y, c.w, c.h].map((v) => v.toFixed(4)).join(',')}${ed(id, '&')}`,
  pdfUrl: (id: string, e?: Edition) => `${BASE}/papers/${id}/pdf${ed(id, '?', e)}`,
  /** The Chinese edition, written beside the original by the translate job. */
  pdfZhUrl: (id: string) => `${BASE}/papers/${id}/pdf/zh`,
  translation: (id: string) => get<TranslationState>(`/papers/${id}/translation`),
  translate: (id: string, again = false, offpeak = false) =>
    post<{ queued: boolean; job_id: string; already_running: boolean; held_until?: string }>(`/papers/${id}/translate`, { again, offpeak }),
  neighbours: (id: string) => get<{ neighbours: Neighbour[] }>(`/papers/${id}/neighbours`),
  explainNeighbours: (id: string, project_id: string) =>
    post<{ job_id: string }>(`/papers/${id}/neighbours/explain`, { project_id }),
  similar: (id: string, project?: string) => get<{ similar: { paper_id: string; title: string; year: number | null; score: number }[] }>(`/papers/${id}/similar${qs({ project })}`),

  // notes + marks ------------------------------------------------------------
  notes: (id: string) => get<Note[]>(`/papers/${id}/notes`),
  addNote: (id: string, b: { title?: string; content: string; kind?: string; model?: string; anchor_page?: number }) =>
    post<Note>(`/papers/${id}/notes`, b),
  patchNote: (nid: string, b: Partial<Note>) => patch<Note>(`/notes/${nid}`, b),
  deleteNote: (nid: string) => del(`/notes/${nid}`),
  summarize: (id: string, b: { prompt: string; provider?: string }) =>
    post<{ content: string; model: string; note: Note | null }>(`/papers/${id}/summarize`, b),
  annotations: (id: string, e?: Edition) => get<Annotation[]>(`/papers/${id}/annotations${ed(id, '?', e)}`),
  addAnnotation: (id: string, b: MarkDraft) =>
    post<Annotation>(`/papers/${id}/annotations`, { ...b, edition: b.edition ?? editionOf(id) }),
  patchAnnotation: (aid: string, b: MarkPatch) => patch<Annotation>(`/annotations/${aid}`, b),
  /** Your note rewritten by the app's model — concise, about its passage. Only a suggestion. */
  /** Your marks on other papers that cite this one — the links in. */
  citedBy: (pid: string) => get<{ links: { id: string; paper_id: string; paper_title: string; page: number; quote: string; comment: string; role: string }[] }>(`/papers/${pid}/cited-by`),
  /** Point-by-point notes tightened, line for line, their +/=/- signs kept. */
  tightenLines: (text: string, paperId = '') => post<{ text: string; model: string }>('/tighten', { text, paper_id: paperId }),
  tightenAnnotation: (aid: string, text: string) => post<{ text: string; model: string }>(`/annotations/${aid}/tighten`, { text }),
  deleteAnnotation: (aid: string) => del(`/annotations/${aid}`),

  // reading surface: find, region capture, tag recall ------------------------
  searchDoc: (id: string, q: string, limit = 400) =>
    get<{ q: string; count: number; truncated: boolean; hits: SearchHit[] }>(`/papers/${id}/search${qs({ q, limit, ed: editionOf(id) })}`),
  docLinks: (id: string, e?: Edition) => get<{ count: number; links: DocLink[] }>(`/papers/${id}/links${ed(id, '?', e)}`),
  regionText: (id: string, b: { page: number; x: number; y: number; w: number; h: number }, e?: Edition) =>
    post<{ text: string }>(`/papers/${id}/region-text${ed(id, '?', e)}`, b),
  markTags: (paper = '') => get<{ tags: MarkTag[] }>(`/marks/tags${qs({ paper })}`),
  /** Where one tag lives across the library — a census, not the marks. */
  tagPapers: (tag: string) =>
    get<{ tag: string; count: number; papers: TagPaper[] }>(`/marks/tag-papers${qs({ tag })}`),
  /** Rename everywhere; renaming onto an existing tag is how two are merged. */
  renameMarkTag: (name: string, to: string) =>
    post<{ from: string; to: string; marks: number; merged: number }>('/marks/tags/rename', { name, to }),
  deleteMarkTag: (name: string) => del<{ name: string; marks: number }>(`/marks/tags${qs({ name })}`),

  // guided reading -----------------------------------------------------------
  guide: (id: string) => get<Guide>(`/papers/${id}/guide`),
  makeAnchors: (id: string, b: { provider?: string; model?: string } = {}) =>
    post<{ queued: boolean; job_id: string; already_running: boolean }>(`/papers/${id}/guide/anchors`, b),
  makeGuide: (id: string, b: { provider?: string; model?: string; background?: boolean; again?: boolean; offpeak?: boolean } = {}) =>
    post<{ queued: boolean; job_id?: string; already_running?: boolean; unchanged?: boolean; model?: string; held_until?: string }>(`/papers/${id}/guide`, b),
  fineRead: (id: string) =>
    get<{ fine_read: FineRead | null; paper?: { title: string; authors: string; venue: string } }>(`/papers/${id}/fine-read`),
  fineReadPdfUrl: (id: string, again = false) => `${BASE}/papers/${id}/fine-read/pdf${again ? '?again=1' : ''}`,
  makeFineRead: (id: string, b: { provider?: string; model?: string; offpeak?: boolean } = {}) =>
    post<{ queued: boolean; job_id: string; already_running: boolean; held_until?: string }>(`/papers/${id}/fine-read`, b),
  dropGuide: (id: string) => del<{ removed: number }>(`/papers/${id}/guide`),
  recallSet: (p: { project?: string; limit?: number; exclude_paper?: string } = {}) =>
    get<{ items: RecallItem[]; total: number; papers: number }>(`/recall-set${qs(p)}`),
  markRecalled: (b: { paper_id: string; key: string; got_it: boolean }) =>
    post<{ key: string; got_it: boolean; at: string }>('/recall-set/mark', b),
  concepts: (project = '') =>
    get<{
      concepts: ConceptEntry[]
      patterns: ConceptPattern[]
      total: number
      shared: number
      connected: number
      consolidated_at: string
      /** The groups, ground first: what others are built on before what builds on it. */
      order: string[]
      /** Concepts the grouping has not seen, each put beside its paper's others. */
      fresh: number
      contrast: ConceptContrast
    }>(`/concepts${qs({ project })}`),
  conceptTour: (project = '') => get<ConceptTour>(`/concepts/tour${qs({ project })}`),
  /** The concept map from the library's shared vocabulary of core concepts. */
  coreConcepts: (project = '') => get<CoreMap>(`/core-concepts${qs({ project })}`),
  runCoreConcepts: (b: { project?: string; again?: boolean; provider?: string; model?: string }) =>
    post<{ job_id: string; already: boolean }>('/core-concepts/run', b),
  mergeCoreConcepts: (keep: string, drop: string[]) => post<{ merged: number }>('/core-concepts/merge', { keep, drop }),
  /** Your verdicts, comments and notes that touch a concept. */
  searchConcepts: (q: string, limit = 8) =>
    get<CoreConceptHit[]>(`/core-concepts/search${qs({ q, limit })}`),
  ensureConcept: (name: string, gist = '') =>
    post<{ concept: CoreConceptHit; made: boolean; link: string }>('/core-concepts', { name, gist }),
  conceptRelated: (id: string, p: { project?: string; mark?: string; thought?: string } = {}) =>
    get<ConceptRelated>(`/core-concepts/${encodeURIComponent(id)}/related${qs(p)}`),
  coreTakes: (id: string, project = '') => get<CoreTakes>(`/core-concepts/${encodeURIComponent(id)}/takes${qs({ project })}`),
  readConcepts: (b: { project?: string; provider?: string; model?: string; again?: boolean }) => post<{ job_id: string; unchanged?: boolean }>('/concepts/read', b),
  buildConceptTour: (b: { project?: string; provider?: string; model?: string } = {}) =>
    post<ConceptTour>('/concepts/tour', b),
  dropConceptTour: (project = '') => del(`/concepts/tour${qs({ project })}`),
  consolidateConcepts: (b: { project?: string; provider?: string; model?: string } = {}) =>
    post<{ patterns: ConceptPattern[]; model: string; at: string; over: number }>(
      '/concepts/consolidate', b),
  recall: (b: { tags: string; mode?: 'any' | 'all'; paper?: string; scope?: 'paper' | 'library' }) =>
    get<RecallResult>(`/marks/recall${qs(b)}`),

  // knowledge ----------------------------------------------------------------
  analyze: (id: string, again = false) => post<{ analysis: Analysis; cited_matches: number; unchanged: boolean }>(`/papers/${id}/analyze`, { again }),
  analysis: (id: string) => get<Analysis>(`/papers/${id}/analysis`),
  lineage: (p: { project?: string; include_ghosts?: boolean; include_cites?: boolean; include_ideas?: boolean }) =>
    get<Lineage>(`/lineage${qs(p)}`),
  addLink: (b: { src_paper_id?: string; src_title?: string; dst_paper_id: string; relation: string; delta?: string }) => post('/lineage/links', b),
  deleteLink: (lid: string) => del(`/lineage/links/${lid}`),
  relink: () => post<{ resolved: number }>('/lineage/relink'),
  runClusters: (b: { project_id?: string; method?: string; k?: number | null; use_fulltext?: boolean; label?: boolean }) =>
    post<ClusterRun>('/clusters/run', b),
  latestClusters: (project = '') => get<ClusterRun>(`/clusters/latest${qs({ project })}`),
  paperMap: (p: { project?: string; knn?: number; min_score?: number; use_fulltext?: boolean; k?: number | null }) =>
    get<PaperMap>(`/papermap${qs(p)}`),
  readMap: (project: string, again = false) => post<{ job_id: string; unchanged?: boolean }>('/papermap/read', { project, again }),
  keywords: (project = '', top = 50) => get<{ count: number; terms: { term: string; count: number; papers: number }[] }>(`/keywords${qs({ project, top })}`),
  frontier: (project = '') => get<Frontier>(`/frontier${qs({ project })}`),

  // studio -------------------------------------------------------------------
  ideas: (project = '', status = '') => get<Idea[]>(`/ideas${qs({ project, status })}`),
  idea: (id: string) => get<IdeaDetail>(`/ideas/${id}`),
  traceAnalogy: (id: string, provider = '') => post<{ analogy: IdeaAnalogy }>(`/ideas/${id}/analogy`, { provider }),
  createIdea: (b: {
    project_id: string
    title: string
    kind?: string
    hypothesis?: string
    body?: string
    tags?: string[]
    parent_id?: string
    source_paper_ids?: string[]
    after?: string
    status?: Idea['status']
  }) => post<Idea>('/ideas', b),
  patchIdea: (id: string, b: Partial<Idea>) => patch<Idea>(`/ideas/${id}`, b),
  noteIdea: (id: string, text: string) => post<IdeaEntry>(`/ideas/${id}/notes`, { text }),
  deleteIdea: (id: string) => del(`/ideas/${id}`),
  generateIdeas: (b: { project_id: string; paper_ids: string[]; ask: string; provider?: string; after?: string }) =>
    post<{ job_id: string | null }>('/ideas/generate', b),
  /** A passage, or a note on one, from the reader into the idea bank. */
  ideaFromReading: (b: { paper_id: string; project_id?: string; mark_id?: string; quote?: string; comment?: string; page?: number }) =>
    post<{ idea: Idea; project: { id: string; key: string; name: string }; already: boolean }>('/ideas/from-reading', b),
  promoteIdea: (id: string, from_state = '') => post<{ node: { node_id: string }; idea: Idea }>(`/ideas/${id}/promote`, { from_state }),
  gapAnalysis: (b: { project_id?: string; paper_ids?: string[] }) => post<{ job_id: string | null }>('/gap-analysis', b),

  // ---- the library as one thing ------------------------------------------
  searchLibrary: (q: string, o: { project?: string; kind?: string; limit?: number } = {}) =>
    get<CorpusSearch>(`/search${qs({ q, ...o })}`),
  grep: (o: { q: string; regex?: boolean; case?: boolean; word?: boolean; project?: string; kind?: string }) =>
    get<GrepResult>(`/grep${qs(o)}`),
  searchStats: () => get<{ rows: number; papers_indexed: number; papers: number; pending: number }>('/search/stats'),
  reindex: (full = false) => post<{ job_id: string | null; pending: number }>(`/search/reindex${qs({ full })}`),
  pantryReading: (project: string) => get<{
    yours: { mark_id: string; paper_id: string; page: number; edition: string; seq: number; color: string; role: string;
      concept: string; idea_id: string; quote: string; comment: string }[]
    ai: { paper_id: string; kind: 'open' | 'limit'; text: string }[]
  }>(`/projects/${project}/pantry-reading`),
  readingQueue: (project = '', limit = 8) => get<ReadingQueue>(`/reading-queue${qs({ project, limit })}`),
  synthesis: (b: { question: string; project_id?: string; paper_ids?: string[]; provider?: string; save?: boolean; limit?: number }) =>
    post<{ markdown: string; sources: Source[]; note_id: string; model: string; papers: number; detail?: string }>('/synthesis', b),
  runDiscussion: (id: string, provider = '') =>
    post<{ job_id: string | null; discussion_id: string }>(`/discussions/${id}/run${qs({ provider })}`),

  discussions: (project = '', idea = '') => get<Discussion[]>(`/discussions${qs({ project, idea })}`),
  discussion: (id: string) => get<Discussion>(`/discussions/${id}`),
  createDiscussion: (b: {
    project_id: string
    topic: string
    paper_ids: string[]
    personas: string[]
    axes: AxisKey[]
    rounds: number
    idea_id?: string
    mode?: 'evolve' | 'review'
  }) => post<Discussion>('/discussions', b),
  discussionThread: (id: string) => get<Discussion[]>(`/discussions/${id}/thread`),
  frame: (project: string) => get<StudioFrame>(`/projects/${project}/frame`),
  setFrame: (project: string, text: string) => req<StudioFrame>(`/projects/${project}/frame`, { method: 'PUT', body: JSON.stringify({ text }) }),
  draftFrame: (project: string) => post<StudioFrame>(`/projects/${project}/frame/draft`, {}),
  followDiscussion: (id: string, kind: 'sharpen' | 'audit') => post<Discussion>(`/discussions/${id}/follow`, { kind }),
  keepDiscussion: (id: string) => post<{ idea: Idea }>(`/discussions/${id}/keep`),
  deleteDiscussion: (id: string) => del(`/discussions/${id}`),
  discussionToIdeas: (id: string) => post<{ created: Idea[] }>(`/discussions/${id}/to-ideas`),

  // background work + journey ------------------------------------------------
  jobs: (project = '', limit = 40) =>
    get<{ active: number; jobs: Job[]; unread?: number; held?: number }>(`/jobs${qs({ project, limit })}`),
  offpeak: () => get<OffpeakState>('/offpeak'),
  home: (tz = -new Date().getTimezoneOffset()) => get<HomeData>(`/home${qs({ tz })}`),
  runJobNow: (id: string) => post<{ ok: boolean }>(`/jobs/${id}/now`),
  cancelJob: (id: string) => post<{ ok: boolean }>(`/jobs/${id}/cancel`),
  runHeldNow: () => post<{ started: number }>('/offpeak/now'),
  sweep: (dry = false) => post<{ queued: boolean; job_id: string }>('/sweep', { dry }),
  notices: (limit = 50) => get<{ notices: Notice[]; unread: number }>(`/notices${qs({ limit })}`),
  readNotices: (ids: string[] = []) => post<{ marked: number }>('/notices/read', { ids }),
  retryJob: (id: string) => post<{ queued: boolean }>(`/jobs/${id}/retry`),
  /** Hand a piece of work to the background queue. Survives navigation and reload. */
  createJob: (b: { kind: string; payload: Record<string, unknown>; label?: string; project_id?: string }) =>
    post<{ queued: boolean; job: Job | null }>('/jobs', b),
  clearJobs: () => post<{ cleared: number }>('/jobs/clear'),
  dismissJob: (id: string) => del<{ ok: boolean }>(`/jobs/${id}`),
  parseMissing: (project_id = '') => post<{ queued: number; unparsed: number }>('/papers/parse-missing', { project_id }),
  digest: (project = '') => get<Digest>(`/digest${qs({ project })}`),
  usage: (project = '', days = 0) => get<UsageSummary>(`/usage${qs({ project, days: days || undefined })}`),
  /** The trace, at all three grains, in one request — see `api/trace.py`. */
  activity: (b: { project?: string; days?: number; span?: number; actor?: string } = {}) =>
    get<ActivityFeed>(`/activity${qs({ project: b.project, days: b.days, span: b.span, actor: b.actor, tz: tzOffset() })}`),
  /** What the app recorded before the trace existed: jobs, steps, review rooms. */
  activityLegacy: (project = '', limit = 40) =>
    get<{ events: ActivityEvent[] }>(`/activity/legacy${qs({ project, limit })}`),
  /** Reconstruct a trace from highlights, notes and jobs already on disk. */
  backfillTrace: () => post<Record<string, number>>('/activity/backfill'),
  traceFolder: () => get<TraceFolder>('/activity/folder'),
  sweepTrace: (keep_days?: number) => post<TraceFolder & { removed: number }>('/activity/sweep', { keep_days }),
  /** The trace written up for a model to act on. Plain text, so it is one
   *  select-all away from a prompt. */
  traceBriefUrl: (project = '', days = 14) => `${BASE}/activity/brief${qs({ project, days, tz: tzOffset() })}`,

  /** ✦ Rewrite or tighten your own words (api/assist.py; the local model when there is one). */
  rewrite: (text: string, mode: 'rewrite' | 'tighten', what = '') =>
    post<{ text: string; model: string; provider: string }>('/assist/rewrite', { text, mode, what }),

  // portability --------------------------------------------------------------
  exportBundle: (project = '') => get<Record<string, unknown>>(`/export/bundle${qs({ project })}`),
  importBundle: (bundle: unknown) => post<Record<string, number>>('/import/bundle', { bundle }),
  exportUrl: (what: 'log' | 'bibtex' | 'mermaid', project: string, kind = 'trajectory') =>
    `${BASE}/export/${what}${qs({ project, kind: what === 'mermaid' ? kind : undefined })}`,

  // zotero -------------------------------------------------------------------
  zoteroPreview: (limit = 20, tag = '') => get<{ count: number; items: Partial<Paper>[] }>(`/zotero/preview${qs({ limit, tag })}`),
  zoteroImport: (b: { project_id?: string; limit?: number; tag?: string; with_pdf?: boolean; with_notes?: boolean }) =>
    post<{ seen: number; created: number; updated: number; pdfs: number; notes: number; errors: string[] }>('/zotero/import', b),
}

export type { Cluster }
