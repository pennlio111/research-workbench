import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, stream } from '../../api'
import { useStore, withToast } from '../../store'
import { track } from '../../track'
import { fitHeadings, shortTitle } from './keepNote'
import { LinkedText } from '../Mentions'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import remarkGfm from 'remark-gfm'
import { Spinner } from '../ui'
import { picturesFrom, picturesFromFiles } from './pictures'
import { PicThumb, PicZoom } from './Pic'
import { sweep, threadOf } from './picStore'
import type { AskContext, AskImage, AskTool, AskTurn } from '../../types'
import { COMMANDS, matchCommands, MODEL_COMMANDS, parseCommand, runCommand, suggestedCommands, summarize, ToolResult } from './commands'
import { mermaidComponents } from '../Diagram'

/** How many pictures one question may carry. The server enforces the same
 *  number; this one is here so the reader is told before the upload rather
 *  than after it. */
const MAX_PICS = 4

/** Where the conversation lives: a tab in the inspector, or loose over the pages. */
export type AskDock = 'panel' | 'float'

/**
 * Asking the paper questions, in front of the paper.
 *
 * It lives in the inspector by default, as one more tab beside the guide and
 * the marks, because that is what it turned out to be: not a dialog you summon
 * and dismiss, but a standing conversation about this paper that you glance at
 * as often as you glance at your own highlights. A floating panel had to be
 * opened before it could be used, covered the page while it was, and had to be
 * closed to get the page back — three costs for a thing you want continuously.
 * Docked, it also stops competing with the pages for width: the column is
 * already there and already draggable.
 *
 * It can still be pulled loose, and one case earns it — reading the guide and
 * the answer at the same time, which the inspector cannot do because they would
 * be two tabs in one column. Detached, it goes back to sitting clear of the
 * inspector so both are legible at once. The choice is remembered.
 *
 * Either way the panel is the same component and the same conversation: moving
 * it does not interrupt an answer that is still being written.
 *
 * The context line is not decoration. The model is given the paper, the story,
 * and — first — everything the reader has marked and written, because their
 * attention is the strongest signal of what a question is really about. Saying
 * so out loud is what lets them judge an answer: an assistant whose context is
 * invisible is one you cannot tell is wrong.
 *
 * A question can also carry a picture, and in a PDF reader that is not a
 * nicety. The text layer of a paper does not contain its figures: the plot that
 * the whole result rests on, the architecture diagram, the table of numbers
 * rendered as vector art — the model reading the extracted text is blind to all
 * of it, and answers about a figure it has never seen. Pasting a screenshot,
 * dropping a file, or snipping a region off the page fixes that directly. The
 * one rule is that the picture must reach a model that can look at it: most
 * cannot, and a model that cannot see does not say so — it answers from the
 * words and sounds exactly as certain. So the picture chooses the model, and
 * the panel says which one got it.
 */
export default function AskPanel({
  paperId,
  paperTitle,
  provider,
  providers,
  onProvider,
  seed,
  dock,
  slot,
  onDock,
  showing,
  onClose,
  onJumpPage,
  onKept,
  onKeepAsNote,
  onTurns,
}: {
  paperId: string
  paperTitle: string
  provider: string
  /** Every back-end configured, so the choice can be made here rather than on
   *  another tab — which model to ask is a question that arrives mid-question. */
  providers: {
    key: string
    name: string
    label: string
    model: string
    local: boolean
    ready: boolean
    /** Whether this model can be shown a picture. Undefined when nobody has
     *  worked it out yet, which is not the same as false. */
    sees?: boolean
  }[]
  onProvider: (p: string) => void
  /** A question to send on arrival, e.g. from a beacon or a selection. Carries
   *  its own sequence number because the panel no longer unmounts between
   *  questions: asking about the same passage twice is two questions, and
   *  comparing the text alone would swallow the second. */
  seed?: { text: string; images?: AskImage[]; n: number } | null
  dock: AskDock
  /** Where to render when docked — the inspector's slot, which stays mounted
   *  behind the other tabs so an answer keeps arriving while you read them. */
  slot: HTMLElement | null
  onDock: (d: AskDock) => void
  /** Whether the reader can actually see the panel right now. Only used to put
   *  the cursor in the box at the moment it becomes visible. */
  showing: boolean
  onClose: () => void
  onJumpPage: (page: number) => void
  /** A conversation just became a note; whatever is showing the paper's notes
   *  needs to hear about it. */
  onKept?: () => void
  /** Keeping opens the note composer with the exchange in it, to revise, tag
   *  and save as one of your notes; `done` is called once it is saved. */
  onKeepAsNote?: (draft: { title: string; body: string }, done: () => void) => void
  /** How many exchanges are in the thread, so the tab can say so. */
  onTurns?: (n: number) => void
}) {
  const [turns, setTurns] = useState<AskTurn[]>([])
  const [draft, setDraft] = useState('')
  /** Attached to the next question and cleared when it is sent — the same
   *  lifetime as the text in the box, because that is what they are: two halves
   *  of one question. */
  const [pics, setPics] = useState<AskImage[]>([])
  /** The attachment being looked at full size, and the group it belongs to —
   *  the other pictures on the same question, so they can be stepped through. */
  const [zoom, setZoom] = useState<{ pics: AskImage[]; at: number } | null>(null)
  const [dropping, setDropping] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [ctx, setCtx] = useState<AskContext | null>(null)
  const [err, setErr] = useState('')
  // A reasoning model writes for half a minute before its first word of answer.
  // Showing that writing is the difference between "working" and "hung".
  const [thinking, setThinking] = useState('')
  const [rethought, setRethought] = useState(false)
  /** Links in the question being fetched before the model sees it. */
  const [reading, setReading] = useState<string[]>([])
  const bodyRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abort = useRef<AbortController | null>(null)
  const got = useRef(false)
  /**
   * Whether the panel is on screen — readable from inside a stream callback,
   * which outlives the render that started it.
   *
   * Seeded from the current state when docked and from `false` when not,
   * because the two arrive differently: docked, the panel is mounted the moment
   * the paper is and may well already be the open tab; detached, mounting *is*
   * the act of opening it. Only the second is someone asking for the cursor.
   */
  const wasShowing = useRef(dock === 'panel' ? showing : false)

  /**
   * The conversation about a paper, kept with the paper.
   *
   * A paper is read over days and the questions accumulate — what the method
   * actually does, why that baseline, what you concluded last time. Throwing
   * that away on close means asking the same three questions again on the next
   * sitting, which is exactly the work this was supposed to remove. Kept on
   * this machine rather than the server: it is a property of how you read, not
   * of the paper.
   */
  const store = threadOf(paperId)

  useEffect(() => {
    // A stream belongs to the paper it was asked about, and the panel no longer
    // unmounts between papers — so it has to hang up for itself, or the last
    // paper's answer writes itself into this one's thread.
    abort.current?.abort()
    setBusy(false)
    setThinking('')
    setCtx(null)
    setErr('')
    let saved: AskTurn[] = []
    try {
      const raw = localStorage.getItem(`workbench.ask.${paperId}`)
      if (raw) saved = (JSON.parse(raw) as AskTurn[]).filter((t) => t.content?.trim())
    } catch {
      /* unreadable history is not worth a broken panel */
    }
    restoring.current = saved
    setTurns(saved)
    setPics([])
    setKept(new Set())
    setKeptAll(false)
  }, [paperId])

  /**
   * Which paper the thread currently in state belongs to.
   *
   * The key and the turns change on different passes — the key the instant the
   * route does, the turns one render later, when the effect above has read the
   * new paper's history back. Writing in between files the conversation you
   * were just having against the paper you have only just opened, which is the
   * one way this store can corrupt itself. So the pass where they disagree
   * writes nothing and only catches the ref up.
   */
  const threadStore = useRef(store)

  /**
   * The history just read off disk, held until the state catches up with it.
   *
   * The effect above reads and the state lands one render later, so the pass in
   * between is looking at an empty thread that is about to be replaced. Writing
   * that pass out was always wrong and never visible — the very next pass wrote
   * the real thread straight back over it. It stopped being invisible once the
   * pictures moved to a store of their own: an empty thread claims no pictures,
   * and a sweep is not undone by the pass after it. So the pass where the two
   * disagree does nothing at all.
   */
  const restoring = useRef<AskTurn[] | null>(null)

  // Written after each exchange settles rather than on every token, and capped:
  // a transcript is worth keeping, an unbounded one is a slow leak.
  useEffect(() => {
    if (threadStore.current !== store) {
      threadStore.current = store
      return
    }
    if (restoring.current) {
      // One pass only, and then never again — a question asked before the
      // history landed would otherwise leave this armed and nothing would ever
      // be written at all.
      const stale = turns !== restoring.current
      restoring.current = null
      if (stale) return
    }
    if (busy) return
    // The payload that was sent is never written down: it is megabytes, it has
    // already been used, and the picture itself is in the picture store under
    // `id`. What goes here is the thumbnail the thread draws with and the id
    // the enlarged view opens.
    const keep = turns
      .filter((t) => (t.content?.trim() || t.images?.length) && !t.pending)
      .slice(-40)
      .map((t) =>
        t.images?.length
          ? {
              ...t,
              images: t.images.map((p) => ({
                id: p.id,
                media_type: p.media_type,
                name: p.name,
                thumb: p.thumb,
                w: p.w,
                h: p.h,
              })),
            }
          : t,
      )
    try {
      if (keep.length) localStorage.setItem(store, JSON.stringify(keep))
      else localStorage.removeItem(store)
    } catch {
      // A long thread of thumbnails can still outgrow the quota, and the words
      // are worth more than the thumbnails — so the thumbnails go first. The
      // ids stay: they are a few dozen bytes each, and with them the thread can
      // still draw and enlarge every picture straight out of the store.
      try {
        localStorage.setItem(
          store,
          JSON.stringify(
            keep.map((t) =>
              t.images?.length
                ? { ...t, images: t.images.map((p) => ({ ...p, thumb: undefined })) }
                : t,
            ),
          ),
        )
      } catch {
        try {
          localStorage.setItem(store, JSON.stringify(keep.map((t) => ({ ...t, images: undefined }))))
        } catch {
          /* quota, private mode — losing a transcript is survivable */
        }
      }
    }
    // Pictures whose exchange fell off the end of the transcript have nothing
    // pointing at them any more. The ones waiting in the tray do — they have
    // just not been asked yet.
    //
    // Never from an empty thread. Sweeping is the one thing here that destroys
    // something, and an empty thread claims nothing — so a pass that sees one,
    // for whatever reason, would take every picture with it. Emptying the
    // thread on purpose is a button, and it sweeps for itself.
    if (!keep.length) return
    const alive = new Set<string>()
    for (const t of keep) for (const p of t.images ?? []) if (p.id) alive.add(p.id)
    for (const p of pics) if (p.id) alive.add(p.id)
    void sweep(store, alive)
  }, [turns, busy, store, pics])

  // Which model answered is recorded per turn, so a thread that changed hands
  // mid-way still says which answer came from where.
  const [switched, setSwitched] = useState(false)
  useEffect(() => {
    setSwitched(true)
  }, [provider])

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: 'smooth' })
  }, [turns])

  useEffect(() => () => abort.current?.abort(), [])

  /**
   * Take pictures on board, from wherever they came.
   *
   * Silent about anything that turned out not to be an image — a paste carries
   * whatever the system put on the clipboard, and complaining that a copied
   * paragraph is not a screenshot would be complaining about the ordinary case.
   */
  const attach = async (incoming: Promise<AskImage[]>) => {
    const got = await incoming
    if (!got.length) return
    setPics((cur) => {
      const room = MAX_PICS - cur.length
      if (got.length > room) {
        setErr(`One question can carry ${MAX_PICS} pictures — the rest were left out.`)
      }
      return [...cur, ...got.slice(0, Math.max(0, room))]
    })
    inputRef.current?.focus()
  }

  const projectId = useStore((s) => s.projectId)
  /** Which row of the slash menu the arrow keys are on. */
  const [menuAt, setMenuAt] = useState(0)
  const menu = busy ? [] : matchCommands(draft)

  /**
   * A slash command, run in the thread.
   *
   * It goes in as two turns, the same shape a question and its answer have:
   * what was typed, and what came back. The second carries the papers for the
   * panel to draw and a numbered text version for the model, so the next
   * question can be "which of these is the one the paper cites?"
   */
  const command = async (q: string, name: string, arg: string) => {
    setDraft('')
    setErr('')
    const needsArg = COMMANDS.find((c) => c.name === name)?.args
    if (needsArg && !arg) {
      setDraft(`/${name} `)
      setErr(`/${name} needs something to look for — ${needsArg}.`)
      return
    }
    const tool: AskTool = { command: name, query: arg, hits: [], pending: true }
    setTurns((cur) => [...cur, { role: 'user', content: q }, { role: 'assistant', content: '', tool }])
    setBusy(true)
    track('ask', { paper_id: paperId, surface: 'reader', meta: { kind: `command:${name}` } })
    let done: AskTool
    try {
      done = { ...tool, pending: false, ...(await runCommand(name, arg, { paperId, projectId })) }
    } catch (e) {
      done = { ...tool, pending: false, error: (e as Error).message }
    }
    setTurns((cur) => {
      const next = [...cur]
      const at = next.length - 1
      if (next[at]?.tool?.pending) next[at] = { ...next[at], content: summarize(done), tool: done }
      return next
    })
    setBusy(false)
    if (wasShowing.current) inputRef.current?.focus()
  }

  /** A paper added from a result: the card turns into "open", and the model is
   *  told it is in the library now. */
  const markAdded = (turn: number, hit: number, paperId: string) =>
    setTurns((cur) =>
      cur.map((t, i) => {
        if (i !== turn || !t.tool) return t
        const tool = {
          ...t.tool,
          hits: t.tool.hits.map((h, j) => (j === hit ? { ...h, in_library: paperId, seen: null } : h)),
        }
        return { ...t, tool, content: summarize(tool) }
      }),
    )

  /* Handed down to every answer, so it must not change identity on each
     keystroke — the answers are memoised and a fresh callback would redraw
     every diagram in the thread as you type. It calls whatever `send` is now. */
  const sendRef = useRef<(text: string, attached?: AskImage[], forced?: string) => Promise<void>>()
  const fixDiagram = useCallback(
    (error: string) =>
      void sendRef.current?.(`/diagram fix the diagram above. It could not be drawn: ${error}`, [], 'diagram'),
    [],
  )
  const jumpRef = useRef(onJumpPage)
  jumpRef.current = onJumpPage
  const jump = useCallback((p: number) => jumpRef.current(p), [])

  const send = async (text: string, attached: AskImage[] = [], forced = '') => {
    const q = text.trim()
    const cmd = !attached.length && !busy ? parseCommand(q) : null
    // A command the model answers goes the ordinary way, with the paper, in
    // its own mode; the rest are run here against an index.
    let mode = forced
    if (cmd?.known && MODEL_COMMANDS[cmd.name]) {
      if (!cmd.arg) {
        setDraft(`/${cmd.name} `)
        setErr(`/${cmd.name} needs to know what to draw — e.g. /${cmd.name} the training pipeline.`)
        return
      }
      mode = MODEL_COMMANDS[cmd.name]
    } else if (cmd?.known) return command(q, cmd.name, cmd.arg)
    if (cmd && !cmd.known) {
      setErr(`There is no /${cmd.name}. Try ${COMMANDS.map((c) => `/${c.name}`).join(', ')}.`)
      return
    }
    // A picture on its own is a question — "what is this?" is usually the whole
    // of it, and making the reader type that would be making them say it twice.
    if ((!q && !attached.length) || busy) return
    setDraft('')
    setPics([])
    setErr('')
    setKeptAll(false)
    const history: AskTurn[] = [
      ...turns,
      { role: 'user', content: q, ...(attached.length ? { images: attached } : {}) },
    ]
    setTurns([...history, { role: 'assistant', content: '', pending: true }])
    setBusy(true)
    setThinking('')
    setRethought(false)
    got.current = false

    abort.current?.abort()
    const ac = new AbortController()
    abort.current = ac
    /* A question asked of a paper is the clearest evidence in the whole trace
       that reading turned into thinking. The question itself never leaves this
       function — only that one was asked, how far into the thread, and whether
       it carried a screenshot. */
    track('ask', {
      paper_id: paperId,
      surface: 'reader',
      meta: { turns: history.length, chars: q.length, ...(attached.length ? { kind: 'with-picture' } : {}) },
    })
    try {
      await stream(
        `/papers/${paperId}/ask`,
        {
          // Only the question being asked carries its pictures. The server
          // drops the older ones anyway, and re-uploading a thread of
          // screenshots on every turn is megabytes a question for nothing.
          messages: history.map((t, i) => ({
            role: t.role,
            content: t.content,
            ...(i === history.length - 1 && t.images?.length
              ? {
                  images: t.images
                    .filter((p) => p.data)
                    .map((p) => ({ media_type: p.media_type, data: p.data })),
                }
              : {}),
          })),
          // Split at the edge: the panel carries one opaque choice, the request
          // needs the two halves.
          provider: provider.split('::')[0],
          model: provider.includes('::') ? provider.slice(provider.indexOf('::') + 2) : '',
          ...(mode ? { mode } : {}),
        },
        (e) => {
          if (e.type === 'reading') setReading(e.urls ?? [])
          else if (e.type === 'context') {
            setReading([])
            setCtx(e as AskContext)
          }
          else if (e.type === 'thinking') {
            // Bounded: the point is to show that something is happening, and a
            // model that thinks for a minute can outrun the panel otherwise.
            setThinking((t) => (t + e.text).slice(-3000))
          } else if (e.type === 'restart') {
            setThinking('')
            setRethought(true)
          } else if (e.type === 'delta') {
            got.current = true
            setTurns((cur) => {
              const next = [...cur]
              const last = next[next.length - 1]
              if (last?.role === 'assistant') next[next.length - 1] = { ...last, content: last.content + e.text }
              return next
            })
          } else if (e.type === 'done') {
            // A stream that ends without a word is a failure however cleanly it
            // closed; saying so beats an empty bubble that looks like an answer.
            if (!got.current) {
              setErr(`${e.model || 'that model'} finished without writing an answer — try another model.`)
              setTurns((cur) => cur.filter((t) => !(t.role === 'assistant' && t.pending)))
              return
            }
            setTurns((cur) => {
              const next = [...cur]
              const last = next[next.length - 1]
              if (last?.role === 'assistant') next[next.length - 1] = { ...last, pending: false, model: e.model }
              return next
            })
          } else if (e.type === 'error') {
            setErr(e.error)
            setTurns((cur) => cur.filter((t) => !(t.role === 'assistant' && t.pending)))
          }
        },
        ac.signal,
      )
    } catch (e) {
      if (!ac.signal.aborted) {
        setErr((e as Error).message)
        setTurns((cur) => cur.filter((t) => !(t.role === 'assistant' && t.pending)))
      }
    }
    // Stopped, or dropped mid-flight: keep whatever arrived and mark it as cut
    // short — and drop the bubble entirely if it is empty, rather than leaving a
    // spinner turning over a request nobody is waiting for any more.
    setTurns((cur) => {
      const next = [...cur]
      const last = next[next.length - 1]
      if (last?.role === 'assistant' && last.pending) {
        if (last.content.trim()) next[next.length - 1] = { ...last, pending: false, stopped: true }
        else next.pop()
      }
      return next
    })
    setThinking('')
    setReading([])
    setBusy(false)
    // Only if you are still looking at it. An answer can land half a minute
    // later, on another tab or another paper by then, and taking the cursor
    // back at that point is taking it out of whatever you moved on to.
    if (wasShowing.current) inputRef.current?.focus()
  }

  /**
   * Take the conversation out of the panel and put it somewhere it survives.
   *
   * Everything above this line is disposable by design: the thread lives in
   * this browser, it is capped at forty turns, and *clear* is one click away.
   * That is right for a conversation and wrong for the two or three answers in
   * it that turned out to be the reading — those want to be on the paper, in
   * the same place as every other note, editable, and still there on another
   * machine.
   *
   * So keeping writes a real note rather than pinning anything inside the
   * panel. A note is already markdown the reader owns and can now edit, which
   * is exactly what a kept answer needs to become: the answer is usually right
   * apart from one sentence, and the sentence is worth striking out rather than
   * the note.
   *
   * An answer is kept with its question. On its own, an answer is a paragraph
   * with no subject — in a week it reads as an assertion out of nowhere, and
   * what made it worth keeping was what was asked.
   */
  sendRef.current = send
  const [kept, setKept] = useState<Set<number>>(new Set())
  const [keptAll, setKeptAll] = useState(false)

  /**
   * A question, set as a question.
   *
   * A heading when it is one, because a kept thread should be scannable by
   * what was asked. But questions from the selection bar arrive carrying the
   * paragraph they were asked about, and a markdown heading is one line by
   * definition — those become a quoted block instead, which is what they
   * already are.
   */
  const asked = (q: string) =>
    q.includes('\n') || q.length > 110
      ? q
          .split('\n')
          .map((l) => (l.trim() ? `> ${l}` : '>'))
          .join('\n')
      : `### ${q}`

  // Which model answered goes into the body only when the thread changed hands
  // part-way: otherwise the note's own model field already says it, and
  // repeating it under every answer is noise in a document meant to be read.
  const md = (from: AskTurn[], mixed: boolean) =>
    from
      .filter((t) => t.content.trim() || t.images?.length)
      .map((t) =>
        t.role === 'user'
          ? // The picture itself does not go into the note — a note is text the
            // reader owns and edits, and a megabyte of base64 in it is neither.
            // That it was asked about one does, because without that the
            // question reads as a non-sequitur in a week.
            asked(t.content.trim() || 'About this screenshot') +
            (t.images?.length
              ? `\n\n*— asked with ${t.images.length} screenshot${t.images.length === 1 ? '' : 's'}` +
                `${t.images[0]?.name ? ` (${t.images.map((p) => p.name).filter(Boolean).join(', ')})` : ''}*`
              : '')
          : t.content.trim() + (mixed && t.model ? `\n\n*— ${t.model}*` : ''),
      )
      .join('\n\n')

  /**
   * A kept answer, as a note: titled the way notes are — the first line, a
   * `# heading` — and the answer alone under it. The question names the note
   * but is not repeated in it. The answer's own headings are moved down to
   * sit under that title (its top level becomes `top`), and a line that is
   * only bold, which models use as a heading, becomes one.
   */
  const asNote = (title: string, sections: { heading?: string; text: string }[]) =>
    [`# ${title}`, ...sections.map((x) =>
      (x.heading ? `## ${x.heading}\n\n` : '') + fitHeadings(x.text, x.heading ? 3 : 2))].join('\n\n')

  /** The question this answer was an answer to. */
  const questionFor = (i: number) =>
    turns
      .slice(0, i)
      .reverse()
      .find((t) => t.role === 'user')

  const keepTurn = async (i: number) => {
    const a = turns[i]
    const q = questionFor(i)
    if (!a?.content.trim()) return
    const title = shortTitle(q?.content ?? '') || shortTitle(a.content) || paperTitle
    const body = asNote(title, [{ text: a.content }])
    if (onKeepAsNote) {
      onKeepAsNote({ title, body }, () => {
        setKept((s) => new Set(s).add(i))
        onKept?.()
      })
      return
    }
    const saved = await withToast(
      api.addNote(paperId, {
        kind: 'ask',
        title,
        content: body,
        model: a.model ?? '',
      }),
      'kept — it is in Notes, yours to edit',
    )
    // Only claim it was kept if it was: the toast already said what went
    // wrong, and a button reading "✓ kept" over a note that does not exist is
    // the one outcome worse than the failure.
    if (!saved) return
    setKept((s) => new Set(s).add(i))
    onKept?.()
  }

  const keepThread = async () => {
    const settled = turns.filter((t) => t.content.trim() && !t.pending)
    const questions = settled.filter((t) => t.role === 'user')
    if (!settled.length) return
    const models = new Set(settled.map((t) => t.model).filter(Boolean))
    const lead = shortTitle(questions[0]?.content ?? '') || paperTitle
    // The answers only, each under a heading named for what it answered —
    // one answer needs no heading of its own beneath the note's title.
    const answers = settled.map((t, i) => ({ t, i })).filter((x) => x.t.role !== 'user')
    const body = asNote(lead, answers.map(({ t, i }, k) => ({
      heading: answers.length > 1 ? shortTitle(questionFor(i)?.content ?? '') || `Answer ${k + 1}` : undefined,
      text: t.content.trim() + (models.size > 1 && t.model ? `\n\n*— ${t.model}*` : ''),
    })))
    if (onKeepAsNote) {
      onKeepAsNote({ title: lead, body }, () => {
        setKeptAll(true)
        onKept?.()
      })
      return
    }
    const saved = await withToast(
      api.addNote(paperId, {
        kind: 'thread',
        title:
          lead.slice(0, 70) + (questions.length > 1 ? ` — and ${questions.length - 1} more` : ''),
        content: body,
        model: models.size === 1 ? [...models][0]! : '',
      }),
      'the conversation is now a note — edit it in Notes',
    )
    if (!saved) return
    setKeptAll(true)
    onKept?.()
  }

  /** Hang up on the model.
   *
   *  Aborting the fetch closes the connection, which is what actually tells the
   *  server to stop generating — on the local box that is a GPU handed back,
   *  not merely a panel that stops updating. */
  const stop = () => abort.current?.abort()

  useEffect(() => {
    if (seed && (seed.text || seed.images?.length)) void send(seed.text, seed.images ?? [])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed?.n])

  /** The tab counts exchanges, not messages — one question and its answer is
   *  one thing you had with this paper. */
  useEffect(() => {
    onTurns?.(turns.filter((t) => t.role === 'user').length)
  }, [turns, onTurns])

  /** Put the cursor in the box when the panel *comes* into view — on the
   *  transition and not on the state, so that opening a paper with this tab
   *  left active does not swallow the first thing you type at the page. */
  useEffect(() => {
    if (showing && !wasShowing.current) inputRef.current?.focus()
    wasShowing.current = showing
  }, [showing])


  const docked = dock === 'panel'

  /**
   * Whether the model in the picker can see, and who would get the picture if
   * it cannot.
   *
   * Said before the question is sent rather than after it. The server reroutes
   * either way and reports what it did, but "that model cannot see — this one
   * will" is worth far more while there is still a choice to be made: the
   * reader may want a different model for the whole question, not just for the
   * picture.
   *
   * `undefined` is not `false`. On the default entry nobody has resolved which
   * provider is in play, and guessing wrong here would be worse than saying
   * nothing.
   */
  const chosen = providers.find((p) => p.key === provider)
  const standIn = providers.find((p) => p.sees && p.ready)
  const blind = pics.length > 0 && chosen?.sees === false

  const panel = (
    <aside
      className={`ask${docked ? ' docked' : ''}${dropping ? ' dropping' : ''}`}
      role={docked ? 'region' : 'dialog'}
      aria-label="Ask about this paper"
      // Anywhere on the panel, not just on the box: a picture being dropped is
      // aimed at the conversation, and making the reader hit a target the size
      // of a text field is making them aim twice.
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return
        e.preventDefault()
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false)
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return
        e.preventDefault()
        setDropping(false)
        void attach(picturesFrom(e.dataTransfer, store, MAX_PICS))
      }}
    >
      <header className="ask-head">
        {/* Named only while it floats. Docked it sits under its own tab, in a
            column that already says which paper this is — a second label for
            both would only be less room for the one control that matters. */}
        {!docked && (
          <>
            <span className="ask-title">Ask ✦</span>
            <span className="ask-paper" title={paperTitle}>
              {paperTitle}
            </span>
            <div className="topbar-spacer" />
          </>
        )}
        {/* Switchable mid-conversation, and switching does not clear it: the
            usual reason to reach for a different model is that the last answer
            was not good enough, which means the thread so far is the context
            that matters. */}
        <select
          className="select ask-model"
          value={provider}
          onChange={(e) => onProvider(e.target.value)}
          title="which model answers"
        >
          <option value="">default</option>
          {providers.map((p) => (
            <option key={p.key} value={p.key} disabled={!p.ready}>
              {p.model || p.label}
              {p.local ? ' · local' : ''}
              {p.ready ? '' : ' — not set up'}
            </option>
          ))}
        </select>
        {/* Beside *clear* on purpose: clear is the one button here that
            destroys something, and the moment anyone reaches for it is the
            moment they should be offered the chance to keep it first. */}
        {turns.length > 0 && !busy && (
          <button
            className={`btn ghost tiny${keptAll ? ' ok' : ''}`}
            onClick={keepThread}
            disabled={keptAll}
            title="keep the whole conversation as one note you can edit"
          >
            {keptAll ? '✓ kept' : '✎ keep all'}
          </button>
        )}
        {turns.length > 0 && (
          <button
            className="btn ghost tiny"
            onClick={() => {
              setTurns([])
              setErr('')
              setKept(new Set())
              setKeptAll(false)
              try {
                localStorage.removeItem(store)
              } catch {
                /* ignore */
              }
              // The pictures go with it. This is the only place they are thrown
              // away wholesale, and it is the only place someone asked for it.
              void sweep(store, new Set())
            }}
            title="start a fresh conversation about this paper"
          >
            clear
          </button>
        )}
        {docked && <div className="topbar-spacer" />}
        {/* The one thing the column cannot do is show the guide and the answer
            together — they would be two tabs in the same place. So the panel
            can be pulled loose, and that is the case it is for. */}
        <button
          className="btn ghost tiny"
          onClick={() => onDock(docked ? 'float' : 'panel')}
          title={docked ? 'detach — float it clear of the panel' : 'dock it back into the panel'}
        >
          {docked ? '⧉' : '⇥'}
        </button>
        {/* Only the loose panel is in the way, so only the loose panel closes.
            Docked there is nothing to dismiss: it is a tab. */}
        {!docked && (
          <button className="btn ghost tiny" onClick={onClose} title="close (Esc)">
            ✕
          </button>
        )}
      </header>

      {ctx && (
        <div
          className={`ask-ctx${ctx.pages_total && ctx.pages < ctx.pages_total ? ' is-partial' : ''}`}
          title={
            ctx.pages_total && ctx.pages < ctx.pages_total
              ? `Only ${ctx.pages} of this paper's ${ctx.pages_total} pages fit this model's ` +
                `context, so the pages your question points at were chosen. The model is told ` +
                `which pages it is missing. Pick a bigger model to send the whole paper.`
              : 'what the model was given'
          }
        >
          {ctx.pages_total
            ? ctx.pages >= ctx.pages_total
              ? `reading all ${ctx.pages_total} pages`
              : `reading ${ctx.pages} of ${ctx.pages_total} pages`
            : `reading ${Math.round(ctx.doc_chars / 1000)}k chars`}
          {ctx.has_story ? ' · the story' : ''}
          {ctx.marks ? ` · your ${ctx.marks} marks` : ''}
          {ctx.notes ? ` · ${ctx.notes} notes` : ''}
          {ctx.images ? ` · ${ctx.images} picture${ctx.images === 1 ? '' : 's'}` : ''}
          {ctx.cited?.map((c) => (
            <span key={`${c.kind}:${c.id}`} className={c.found ? 'ask-ctx-web' : 'ask-ctx-web bad'}
              title={c.found ? `Read in as context (${c.kind})` : 'Not found — it may have been deleted'}>
              {' · '}
              {c.found ? '+ ' : 'missing '}@{c.label.replace(/^@/, '').slice(0, 40)}
            </span>
          ))}
          {ctx.web?.map((w) => (
            <span key={w.url} className={w.error ? 'ask-ctx-web bad' : 'ask-ctx-web'} title={w.error || w.url}>
              {' · '}
              {w.error ? 'could not read ' : 'read '}
              {w.label.replace(/^https?:\/\/(www\.)?/, '')}
              {!w.error && w.files ? ` (${w.files} file${w.files === 1 ? '' : 's'})` : ''}
            </span>
          ))}
        </div>
      )}

      {/* Which model actually looked. Not a footnote: an answer about a figure
          is only worth as much as the eyes that were on it, and those are not
          always the ones named in the picker. */}
      {ctx?.vision_note && <div className="ask-swap">👁 {ctx.vision_note}</div>}
      {!!ctx?.images_dropped && (
        <div className="ask-swap warn">
          {ctx.images_dropped} attachment{ctx.images_dropped === 1 ? ' was' : 's were'} too
          large or of a kind no model reads — {ctx.images_dropped === 1 ? 'it' : 'they'} did not
          go with the question.
        </div>
      )}

      <div className="ask-body" ref={bodyRef}>
        {turns.length > 0 && !busy && (
          <div className="ask-resumed">
            {turns.filter((t) => t.role === 'user').length} earlier question
            {turns.filter((t) => t.role === 'user').length === 1 ? '' : 's'} about this paper
          </div>
        )}

        {turns.map((t, i) => (
          <div key={i} className={`ask-turn ${t.role}`}>
            {t.role === 'user' ? (
              <div className="ask-q">
                {!!t.images?.length && (
                  <div className="ask-q-pics">
                    {t.images.map((p, j) => (
                      <PicThumb
                        key={p.id || j}
                        pic={p}
                        onOpen={() => setZoom({ pics: t.images ?? [], at: j })}
                      />
                    ))}
                  </div>
                )}
                <LinkedText text={t.content} />
              </div>
            ) : (
              <div className={`ask-a${t.tool ? ' is-tool' : ''}`}>
                {t.tool ? (
                  <ToolResult tool={t.tool} onAdded={(j, id) => markAdded(i, j, id)} />
                ) : t.content ? (
                  <PageAware text={t.content} onJumpPage={jump} live={t.pending} onFix={busy ? undefined : fixDiagram} />
                ) : t.pending && reading.length ? (
                  <Spinner
                    label={`reading ${reading.map((u) => u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 48)).join(', ')}…`}
                  />
                ) : thinking ? (
                  <Thinking text={thinking} />
                ) : (
                  <Spinner label="thinking" />
                )}
                {t.pending && rethought && (
                  <div className="ask-restart">
                    thought past its budget — asked again with thinking off
                  </div>
                )}
                {t.stopped && <div className="ask-stopped">stopped — answer is incomplete</div>}
                {/* Settled answers only: there is nothing to keep or copy
                    while one is still arriving, and a row of controls under a
                    half-written paragraph invites keeping half of it. */}
                {!t.pending && !t.tool && suggestedCommands(t.content).length > 0 && (
                  <div className="ask-run">
                    {suggestedCommands(t.content).map((c) => (
                      <button key={c} className="ask-run-btn" onClick={() => void send(c)} disabled={busy} title="Run it">
                        ▸ <span>{c}</span>
                      </button>
                    ))}
                  </div>
                )}
                {!t.pending && !t.tool?.pending && t.content.trim() && (
                  <div className="ask-acts">
                    {t.model && <span className="mono micro faint">{t.model}</span>}
                    <span className="ask-acts-gap" />
                    <button
                      className="ask-act"
                      title="copy the question and answer as markdown"
                      onClick={() => {
                        const q = questionFor(i)
                        navigator.clipboard?.writeText(md(q ? [q, t] : [t], false))
                      }}
                    >
                      copy
                    </button>
                    <button
                      className={`ask-act${kept.has(i) ? ' ok' : ''}`}
                      disabled={kept.has(i)}
                      title="keep this question and its answer as a note you can edit"
                      onClick={() => void keepTurn(i)}
                    >
                      {kept.has(i) ? '✓ kept' : '✎ keep'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {err && <div className="ask-err">{err}</div>}
      </div>

      {switched && turns.length > 0 && (
        <div className="ask-note">
          answering with <b>{providers.find((p) => p.key === provider)?.model || 'the default model'}</b> from
          here on
        </div>
      )}

      {pics.length > 0 && (
        <div className="ask-pics">
          {pics.map((p, i) => (
            <figure className="ask-pic" key={p.id || i}>
              <PicThumb pic={p} onOpen={() => setZoom({ pics, at: i })} />
              <button
                className="ask-pic-x"
                onClick={() => setPics((cur) => cur.filter((_, j) => j !== i))}
                title="take this one off the question"
                aria-label="remove attachment"
              >
                ✕
              </button>
              <figcaption title={p.name}>{p.name}</figcaption>
            </figure>
          ))}
          {/* Said while it can still be acted on. */}
          {blind && (
            <span className="ask-pics-note warn">
              {chosen?.model || 'this model'} cannot see —{' '}
              {standIn ? `the picture will go to ${standIn.model}` : 'no model here can read one'}
            </span>
          )}
        </div>
      )}

      {menu.length > 0 && (
        <div className="ask-menu" role="listbox" aria-label="Commands">
          {menu.map((c, i) => (
            <button
              key={c.name}
              role="option"
              aria-selected={i === menuAt % menu.length}
              className={`ask-menu-item${i === menuAt % menu.length ? ' on' : ''}`}
              onMouseDown={(e) => {
                // Before the textarea loses focus, so the cursor stays put.
                e.preventDefault()
                if (c.args) setDraft(`/${c.name} `)
                else void send(`/${c.name}`)
              }}
            >
              <span className="ask-menu-name">/{c.name}</span>
              {c.args && <span className="ask-menu-args">{c.args}</span>}
              <span className="ask-menu-hint">{c.hint}</span>
            </button>
          ))}
        </div>
      )}

      <div className="ask-foot">
        <textarea data-no-rewrite
          ref={inputRef}
          className="textarea"
          rows={2}
          value={draft}
          placeholder="Ask about this paper — @ to bring in another paper, note, comment or concept · / for more"
          onChange={(e) => {
            setDraft(e.target.value)
            setMenuAt(0)
          }}
          // The whole point of the screenshot path: take the picture with the
          // system shortcut, put the cursor here, paste. No dialog in between.
          onPaste={(e) => {
            const items = Array.from(e.clipboardData?.items ?? [])
            if (!items.some((i) => i.kind === 'file' && i.type.startsWith('image/'))) return
            e.preventDefault()
            void attach(picturesFrom(e.clipboardData, store, MAX_PICS))
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (menu.length) {
              const pick = menu[menuAt % menu.length]
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                setMenuAt((n) => (n + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length)
                return
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault()
                if (pick.args) setDraft(`/${pick.name} `)
                else void send(`/${pick.name}`)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setDraft('')
                return
              }
            }
            if (e.key === 'Escape' && busy) {
              e.preventDefault()
              stop()
            } else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send(draft, pics)
            }
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void attach(picturesFromFiles(e.target.files ?? [], store, MAX_PICS))
            // Cleared so choosing the same file twice is two attachments rather
            // than one and a change event that never fires.
            e.target.value = ''
          }}
        />
        <button
          className="btn ghost tiny ask-clip"
          onClick={() => fileRef.current?.click()}
          disabled={pics.length >= MAX_PICS}
          title="attach a picture — or paste a screenshot into the box, or drop one on the panel"
          aria-label="attach a picture"
        >
          ▣
        </button>
        {busy ? (
          <button className="btn tiny stop" onClick={stop} title="stop generating (Esc)">
            ■ Stop
          </button>
        ) : (
          <button
            className="btn primary tiny"
            onClick={() => send(draft, pics)}
            disabled={!draft.trim() && !pics.length}
          >
            Ask
          </button>
        )}
      </div>

      {/* Over everything, including the pages — a figure is being read, and the
          panel it was attached to is the wrong size for reading one. */}
      {zoom && (
        <PicZoom
          pics={zoom.pics}
          at={zoom.at}
          onAt={(n) => setZoom((z) => (z ? { ...z, at: n } : z))}
          onClose={() => setZoom(null)}
        />
      )}
    </aside>
  )

  // Docked, the panel is rendered through the inspector's slot rather than
  // nested inside it, so that moving between docked and loose — or reading the
  // marks tab for a minute — leaves the component, and therefore the answer
  // still streaming into it, exactly where it was.
  if (!docked) return panel
  return slot ? createPortal(panel, slot) : null
}

/**
 * The model's scratchpad, while it is still writing it.
 *
 * Not the answer and not presented as one — it is here because a local
 * reasoning model can spend thirty seconds before its first word, and a panel
 * that shows nothing for thirty seconds is indistinguishable from a broken one.
 * Scrolled to the tail: what it is thinking about now is the part that says
 * whether it is going anywhere useful, and whether to stop it.
 */
function Thinking({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [text])
  return (
    <div className="ask-thinking">
      <div className="ask-thinking-head">
        <Spinner /> thinking
      </div>
      <div className="ask-thinking-body" ref={ref}>
        {text}
      </div>
    </div>
  )
}

/** Turn the model's `(p7)` citations into things you can click.
 *
 *  Cheap to do and it changes the nature of the answer: a claim you can be
 *  standing in front of in one click is one you will actually check. */
// Models cite pages in whatever form they please — "(p7)", "p. 7", "on page 7".
// Matching only one of them makes the feature look broken half the time, and
// which half depends on the model, which is worse than not having it.
// Only the reference itself becomes the link. Parentheses around it are the
// sentence's, not the citation's: taking them along unbalanced "(…, p26), …"
// — the ")" went and the "(" stayed open.
const CITE = /\b(?:pp?\.?|pages?)\s?(\d{1,3})\b/gi

/**
 * Turn the model's page citations into things you can click.
 *
 * Rewritten as markdown links rather than by splitting the string into pieces
 * and rendering each: each piece was its own markdown document, so every
 * paragraph got trimmed and "defined on page 4 in §3.2" came out as
 * "defined onp4in §3.2". Going through the renderer once keeps the prose intact
 * and any formatting the model used along with it.
 *
 * Cheap to do and it changes the nature of the answer: a claim you can be
 * standing in front of in one click is one you will actually check.
 */
/* Memoised: the thread re-renders on every keystroke in the box below it, and
   an answer whose text has not changed has no reason to — least of all one
   holding a diagram, which would otherwise be torn down and drawn again. */
const PageAware = memo(function PageAware({ text, onJumpPage, live, onFix }: {
  text: string
  onJumpPage: (p: number) => void
  /** Still streaming: a diagram in it is half-written, so it is not drawn yet. */
  live?: boolean
  onFix?: (error: string) => void
}) {
  // Page citations become links everywhere except inside code — a diagram's
  // "p3" is a node id, and rewriting it breaks the diagram. An unclosed fence
  // (an answer still arriving) counts as code to the end.
  // Formulas are typeset (KaTeX). Models write them as \( \) and \[ \] as
  // often as $ and $$, so those are brought to the dollar form first; and a
  // formula, like code, is left alone by the page-link rewriting — "p_3" is a
  // subscript, not a page.
  const linked = useMemo(
    () =>
      text
        .split(/(```[\s\S]*?(?:```|$))/g)
        .map((part) => {
          if (part.startsWith('```')) return part
          const dollars = part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_m, f) => `\n$$${f}$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_m, f) => `$${f}$`)
          return dollars
            .split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g)
            .map((bit) => (bit.startsWith('$') ? bit : bit.replace(CITE, (_m, n) => `[p${n}](#wb-page-${n})`)))
            .join('')
        })
        .join(''),
    [text],
  )
  // Same identity across renders, or ReactMarkdown remounts every code block.
  const components = useMemo<Components>(
    () => ({
      ...mermaidComponents({ live, onFix, onJumpPage }),
      a({ href, children }) {
        const m = /^#wb-page-(\d+)$/.exec(href ?? '')
        if (!m) {
          return (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          )
        }
        return (
          <button
            className="page-cite"
            onClick={() => onJumpPage(Number(m[1]) - 1)}
            title={`go to page ${m[1]}`}
          >
            {children}
          </button>
        )
      },
    }),
    [live, onFix, onJumpPage],
  )
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={components}
      >
        {linked}
      </ReactMarkdown>
    </div>
  )
})
