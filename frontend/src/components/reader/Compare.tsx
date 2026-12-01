import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type Edition } from '../../api'
import MarkPopover, { MarkPopAnchor } from './MarkPopover'
import PageView from './PageView'
import SelectionBar from './SelectionBar'
import ToolIcon from './ToolIcon'
import { usePageBuckets } from './buckets'
import { startResize } from './drag'
import { markBox } from './ink'
import { readSelection, type PageSelection, type ReadSelection } from './selection'
import { grabsPointer, inkCursor, isInkTool, NIBS, PANE_TOOLS, penHex, PENS, TEXT_TOOL_KIND, type Tool } from './tools'
import { useDoc } from './useDoc'
import { useInk, useMarking } from './useMarking'
import { clampZoom, ZOOM_STEP, type PdfDoc } from './pdfDoc'
import type {
  Annotation, DocLink, HighlightColor, MarkDraft, MarkKind, MarkPatch, MarkTag, Paper, PatchOpts, PopFocus, Rect,
  SearchHit,
} from '../../types'

const NO_MARKS: Annotation[] = []
const NO_LINKS: DocLink[] = []
const NO_INK: number[][] = []
/** The pane never searches, but the pages it holds are memoised — a fresh `[]`
 *  in the JSX would fail their prop comparison on every render of the pane. */
const NO_HITS: SearchHit[] = []
const NO_PAGES: { w: number; h: number }[] = []

/** Where the pane has been asked to look. `seq` rather than a plain page so
 *  that sending it to the page it is already on still re-aims it. */
export interface CompareAt {
  page: number
  y: number
  seq: number
}

/** Which of the two windows the keyboard and the mark bubble belong to. Only
 *  one at a time, because a pen has one hand and ⌘Z has one meaning. */
export type Hand = 'main' | 'pane'

/**
 * Marking the paper being read, handed to the pane by the window that owns it.
 *
 * The pane does not get a second copy of the reader's marks — it gets the
 * reader's own writes. One list, one undo stack, one server. Which mark has its
 * bubble open travels with it, because that is shared too: the same mark
 * cannot be open in both windows at once.
 */
export interface HomeMarking {
  paperId: string
  addMarks: (drafts: MarkDraft[], focus?: PopFocus) => Promise<Annotation | null>
  patch: (id: string, patch: MarkPatch) => void
  remove: (ids: string[]) => Promise<Annotation[]>
  erase: (ids: string[]) => void
  /** Ink still in the reader's own hand, written, and every write landed. Undo
   *  has to go through it from either window — see the pane's ⌘Z. */
  settle: () => Promise<void>
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  activeMark: string | null
  popFocus: PopFocus
  pick: (id: string | null, focus?: PopFocus) => void
}

/** Under the pages, or beside them. Two papers want beside — each is a column
 *  of text and reading one in a letterbox is not reading it — and one paper
 *  wants below, because the thing you are holding open is usually a figure. */
export type CompareSide = 'below' | 'right'

/** A pane shorter than this is a sliver; narrower than this is a column too
 *  narrow to be a page at any zoom that keeps the words legible. */
export const COMPARE_MIN = 150
export const COMPARE_MIN_W = 300
/** A pane bigger than this has stopped being a second view and become the
 *  first one; at that point you wanted to jump, not to compare. Beside, the
 *  ceiling is higher: two papers read against each other genuinely want the
 *  screen halved, and a 50/50 split is the normal case rather than the extreme. */
export const compareMax = (side: CompareSide = 'below') =>
  side === 'right' ? Math.round(window.innerWidth * 0.62) : Math.round(window.innerHeight * 0.72)

export const clampCompare = (n: number, side: CompareSide = 'below') =>
  Math.min(compareMax(side), Math.max(side === 'right' ? COMPARE_MIN_W : COMPARE_MIN, n))

/**
 * A second paper, held open beside the first.
 *
 * This pane began as one paper held open at two places, and it still does that:
 * the method in §4 only means something next to the figure on p3 it is defined
 * over, and a number in a table on p8 is a number until you can see the
 * baseline it is beaten against. On one scroller that comparison costs a jump
 * out and a jump back for every glance.
 *
 * The same argument runs across papers, and runs harder. Two papers claiming
 * the same benchmark, a method and the method it says it improves on, your
 * paper and the one the reviewer says you have reinvented — none of those can
 * be read by alternating tabs, because the whole content of the comparison is
 * the two things being *simultaneously* in view. So the source of the pane is a
 * choice: this paper again, or another one out of the library.
 *
 * And it is a desk, not a display case. It carries its own pen tray, its own
 * colour, its own selection bar and its own mark bubble, and everything you can
 * do to a page in the main stack you can do to a page in here: highlight,
 * underline, strike, box a figure, brush, pencil, pin, erase, tag, annotate.
 *
 * The two hands are independent by construction. The pen, the colour, the nib
 * and the open bubble belong to the *window*; the marks, the writes and the
 * undo stack belong to the *paper*. So the pane can hold a magenta pencil while
 * the main stack holds a yellow highlighter, and when the pane is holding the
 * paper you are already reading, a mark made in either window is the same mark
 * in the same list — appearing in both, in the map, and in the Marks panel, at
 * once. Held on a second paper, the pane writes to that paper's own record with
 * its own undo stack, and nothing crosses over.
 *
 * What the keyboard does is settled by which window you last touched: type `h`
 * with the hand in the pane and the pane picks up the highlighter, not the main
 * stack. That is the one piece of state that has to be arbitrated between them,
 * and it is arbitrated by the pointer, which is where the answer already was.
 *
 * And because two papers side by side is the moment you learn they belong
 * together, the bar carries the one gesture that records it: a tag put on both
 * at once. See {@link LinkTags}.
 */
export default function ComparePane({
  home,
  homePdf,
  homePages,
  homeMarksByPage,
  homeLinksByPage,
  homeMarking,
  tags,
  hand,
  besideId,
  besideEdition,
  twin = null,
  twinOffer = null,
  mainStack = null,
  showLinks,
  showBeacons,
  at,
  side,
  size,
  onHand,
  onSide,
  onSize,
  onFitMain,
  onBeside,
  onTwin,
  onTwinSwap,
  onRecall,
  onAskPassage,
  onFollowLink,
  onSendToMain,
  onSwap,
  onOpenInReader,
  onLinked,
  onTagsChanged,
  onClose,
}: {
  /** The paper being read. Needed for its title and — the point of the
   *  exercise — for its tags, so a tag can be put on both papers at once. */
  home: Paper | null
  homePdf: PdfDoc | null
  homePages: { w: number; h: number }[]
  /** Already bucketed by the reader, and shared with the main stack when the
   *  pane is a second view of the same paper — not a second copy of the work. */
  homeMarksByPage: Map<number, Annotation[]>
  homeLinksByPage: Map<number, DocLink[]>
  /** The reader's own marking, for when the pane is holding the reader's paper. */
  homeMarking: HomeMarking
  /** Tag suggestions for the bubble. Library-wide, so they are as useful over
   *  the second paper as over the first. */
  tags: MarkTag[]
  hand: Hand
  /** Which other paper the pane is holding, or null for this one again. Set
   *  to this paper's own id when the pane holds its other edition (`twin`). */
  besideId: string | null
  /** The edition of what the pane holds: '' for another paper, as published. */
  besideEdition?: Edition
  /** The pane holds this paper in its other edition — the Chinese beside the
   *  English, or the English beside the Chinese — passage opposite passage. */
  twin?: Edition | null
  /** The other edition, when it exists, for the picker to offer. */
  twinOffer?: Edition | null
  /** The main view's page stack, which a twin follows (and leads). */
  mainStack?: HTMLElement | null
  showLinks: boolean
  /** The ✦ toggle, which is a preference about reading and not about one
   *  paper — so a second paper's machine marks hide with the first one's. The
   *  reader has already applied it to what it hands over. */
  showBeacons: boolean
  at: CompareAt
  side: CompareSide
  /** Height when docked below, width when docked beside. One number, because
   *  only one of them can be being dragged. */
  size: number
  /** The pointer went down in here; the keyboard and the bubble follow it. */
  onHand: (h: Hand) => void
  onSide: (s: CompareSide) => void
  onSize: (n: number) => void
  /** Put the main view back on fit-to-width — half of balancing the split. */
  onFitMain: () => void
  onBeside: (id: string | null) => void
  /** Hold this paper's other edition beside it. */
  onTwin?: (ed: Edition) => void
  /** Trade editions: the main view takes the pane's, the pane the main's. */
  onTwinSwap?: () => void
  /** Pull up everything carrying this tag — the same recall the main stack has. */
  onRecall: (tag: string) => void
  /** Ask about a selected passage. Only offered over the paper being read: the
   *  assistant is pointed at that one, and a quote from the pane's second paper
   *  would be answered against the wrong document. */
  onAskPassage: (page: number, text: string) => void
  /** A reference followed inside the pane moves the pane, never the main view —
   *  chasing a citation is exactly what you opened a second view to avoid
   *  doing to the page you are reading. */
  onFollowLink: (l: DocLink) => void
  /** Swap: put the main view where the pane is looking. Same paper only. */
  onSendToMain: (page: number, y: number) => void
  /** Trade places — read the pane's paper, hold this one alongside. */
  onSwap: () => void
  onOpenInReader: (id: string) => void
  /** The two papers' tags changed; the reader re-reads its own record. */
  onLinked: () => void
  /** A mark tag moved somewhere, including on the second paper — the tag census
   *  counts the whole library, so it is stale either way. */
  onTagsChanged: () => void
  onClose: () => void
}) {
  const other = useDoc(besideId, besideEdition)
  /** '' is an edition — the original — so the twin is tested against null. */
  const isTwin = twin !== null
  const otherLinksByPage = usePageBuckets(other.links)

  /** One paper twice, or two papers — resolved once, here, so that nothing
   *  below this line has to know which of the two the pane is doing. */
  const foreign = besideId !== null

  /** The second paper's own marks, its own writes, its own undo. Called
   *  unconditionally and idle when the pane is holding this paper again. */
  const own = useMarking(besideId, { load: true, onTagsChanged, edition: besideEdition })
  const ownShown = useMemo(
    () => (showBeacons ? own.marks : own.marks.filter((m) => m.origin !== 'ai')),
    [own.marks, showBeacons],
  )
  const ownMarksByPage = usePageBuckets(ownShown)

  const pdf = foreign ? other.pdf : homePdf
  const pages = foreign ? other.doc?.pages ?? NO_PAGES : homePages
  const marksByPage = foreign ? ownMarksByPage : homeMarksByPage
  const linksByPage = foreign ? otherLinksByPage : homeLinksByPage
  const shown = foreign ? other.paper : home
  const paperId = foreign ? besideId : homeMarking.paperId

  // ---- the pen, which belongs to this window ------------------------------

  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState<HighlightColor>('yellow')
  const [inkScale, setInkScale] = useState(1)
  const [sel, setSel] = useState<ReadSelection | null>(null)
  /** The open bubble, for a second paper. On this paper it is the reader's,
   *  because the same mark must not be open twice. */
  const [ownActive, setOwnActive] = useState<string | null>(null)
  const [ownFocus, setOwnFocus] = useState<PopFocus>(null)

  // Destructured rather than held as objects: both bundles get a fresh identity
  // whenever a mark is made, and a callback rebuilt on that identity is a
  // callback re-handed to every page in the stack for every highlight.
  const { add: ownAdd, patch: ownPatch, remove: ownRemove, erase: ownErase } = own
  const { undo: ownUndo, redo: ownRedo, settle: ownSettle } = own
  const {
    addMarks: homeAdd, patch: homePatch, remove: homeRemove, erase: homeErase, pick: homePick,
    settle: homeSettle, undo: homeUndo, redo: homeRedo,
  } = homeMarking

  const activeId = foreign ? ownActive : homeMarking.activeMark
  const popFocus = foreign ? ownFocus : homeMarking.popFocus

  const active = useMemo(() => {
    if (!activeId) return null
    for (const bucket of marksByPage.values()) {
      const hit = bucket.find((m) => m.id === activeId)
      if (hit) return hit
    }
    return null
  }, [activeId, marksByPage])

  /** A bubble open on a mark that is no longer there — erased, undone, refused
   *  by the server — closes itself. Only ever this pane's own: the reader's
   *  selection is the reader's to clear, and a beacon hidden by the ✦ toggle is
   *  missing from this list without having gone anywhere. */
  useEffect(() => {
    if (foreign && ownActive && !active) setOwnActive(null)
  }, [active, foreign, ownActive])

  const setActive = useCallback(
    (mid: string | null, focus: PopFocus = null) => {
      if (foreign) {
        setOwnActive(mid)
        setOwnFocus(focus)
      } else {
        homePick(mid, focus)
      }
    },
    [foreign, homePick],
  )

  /** Making a mark, wherever it has to land. The bubble opens in the window
   *  that made it — which for this paper means telling the reader, since the
   *  two windows share one open mark between them. */
  const addMarks = useCallback(
    async (drafts: MarkDraft[], focus: PopFocus = null) => {
      if (!foreign) return homeAdd(drafts, focus)
      const first = await ownAdd(drafts)
      if (first) {
        setOwnActive(first.id)
        setOwnFocus(focus)
      }
      return first
    },
    [foreign, homeAdd, ownAdd],
  )

  const patchMark = useCallback(
    (mid: string, fields: MarkPatch, opts?: PatchOpts) => (foreign ? ownPatch : homePatch)(mid, fields, opts),
    [foreign, homePatch, ownPatch],
  )
  const removeMarks = useCallback(
    (ids: string[]) => (foreign ? ownRemove : homeRemove)(ids),
    [foreign, homeRemove, ownRemove],
  )
  const onErase = useCallback(
    (ids: string[]) => (foreign ? ownErase : homeErase)(ids),
    [foreign, homeErase, ownErase],
  )

  const { width: inkWidth, draft: draftInk, onStroke, flush: flushInk } = useInk(addMarks, tool, color, inkScale)

  const onRegion = useCallback(
    async (page: number, rect: Rect) => {
      if (!paperId) return
      const t = await api.regionText(paperId, { page, ...rect }, foreign ? besideEdition : undefined).catch(() => ({ text: '' }))
      await addMarks([{ page, kind: 'box', rects: [rect], color, quote: t.text }], 'tag')
    },
    [addMarks, besideEdition, color, foreign, paperId],
  )

  const onText = useCallback(
    async (page: number, x: number, y: number) => {
      await addMarks(
        [{ page, kind: 'text', rects: [{ x: Math.min(x, 0.74), y, w: 0.24, h: 0.05 }], color, comment: '' }],
        'note',
      )
    },
    [addMarks, color],
  )

  const pickMark = useCallback((mid: string | null) => setActive(mid), [setActive])

  const [el, setEl] = useState<HTMLDivElement | null>(null)
  const ref = useRef<HTMLDivElement | null>(null)
  const setScroll = useCallback((node: HTMLDivElement | null) => {
    ref.current = node
    setEl(node)
  }, [])

  // ---- selecting text in here, and what it can become ---------------------

  const markSelection = useCallback(
    async (sels: PageSelection[], kind: MarkKind, focus: PopFocus = null) => {
      window.getSelection()?.removeAllRanges()
      setSel(null)
      await addMarks(
        sels.map((p) => ({ page: p.page, kind, rects: p.rects, color, quote: p.quote })),
        focus,
      )
    },
    [addMarks, color],
  )

  /** The pane's own selection, read against the pane's own pages. The reader
   *  watches the main stack the same way and neither sees the other's drag,
   *  which is what lets a quote be taken out of each paper in turn without the
   *  bar jumping between them. */
  useEffect(() => {
    const stack = el
    if (!stack) return

    const settle = () => {
      const read = readSelection(stack)
      if (!read) {
        setSel(null)
        return
      }
      const direct = TEXT_TOOL_KIND[tool]
      if (direct) void markSelection(read.pages, direct)
      else setSel(read)
    }

    const onUp = () => window.setTimeout(settle, 0)

    /* A finger sends no `mouseup`, so a selection dragged out by its handles
       would never be offered a pen; and a tap on the bar collapses the
       selection before the click it was pressed for arrives, so the clear
       waits a beat. Both are explained at length beside the matching listener
       in `views/Reader.tsx`. */
    let idle = 0
    let closing = 0
    let byTouch = false
    const onPointerDown = (e: PointerEvent) => {
      byTouch = e.pointerType === 'touch' || e.pointerType === 'pen'
    }
    const onSelChange = () => {
      const s = window.getSelection()
      if (!s || s.isCollapsed) {
        window.clearTimeout(idle)
        window.clearTimeout(closing)
        closing = window.setTimeout(() => setSel(null), 250)
        return
      }
      window.clearTimeout(closing)
      if (!byTouch) return
      window.clearTimeout(idle)
      idle = window.setTimeout(onUp, 360)
    }
    const hold = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.('.sel-bar')) window.clearTimeout(closing)
    }

    stack.addEventListener('mouseup', onUp)
    stack.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerdown', hold, true)
    document.addEventListener('selectionchange', onSelChange)
    return () => {
      window.clearTimeout(idle)
      window.clearTimeout(closing)
      stack.removeEventListener('mouseup', onUp)
      stack.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerdown', hold, true)
      document.removeEventListener('selectionchange', onSelChange)
    }
  }, [el, markSelection, tool])

  // A different paper is a different desk: nothing half-selected, nothing open.
  useEffect(() => {
    setSel(null)
    setOwnActive(null)
  }, [besideId, besideEdition])

  /**
   * The keyboard, when the hand is in here.
   *
   * Registered in the capture phase and stopped on the keys it takes, so the
   * reader's own listener — which is on the same window, one phase later —
   * never sees them. That is the whole of the arbitration: the pane claims the
   * marking keys while the pointer was last in the pane, and claims nothing
   * else, so `c` still closes the pane and `m` still toggles the map.
   *
   * ⌘Z is deliberately *not* claimed when the pane is holding the paper being
   * read: there is one undo stack over that paper and it is the reader's, so
   * taking back a highlight made in here is the same keypress it always was.
   */
  useEffect(() => {
    if (hand !== 'pane') return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      const mod = e.metaKey || e.ctrlKey

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.stopPropagation()
        const back = e.shiftKey
        void (async () => {
          // This window's ink first: a stroke still in the buffer is a mark the
          // stack has never heard of, and undoing "the last thing" while it sits
          // there takes back the wrong one.
          await flushInk()
          if (foreign) {
            await ownSettle()
            if (back) await ownRedo()
            else await ownUndo()
          } else {
            await homeSettle()
            if (back) await homeRedo()
            else await homeUndo()
          }
        })()
        return
      }
      if (mod || e.altKey) return

      if ((e.key === 'Backspace' || e.key === 'Delete') && activeId) {
        e.preventDefault()
        e.stopPropagation()
        void removeMarks([activeId])
        setActive(null)
        return
      }
      const spec = PANE_TOOLS.find((x) => x.short === e.key.toLowerCase())
      if (spec) {
        e.stopPropagation()
        setTool(spec.key)
        return
      }
      const n = Number(e.key)
      if (e.key.length === 1 && n >= 1 && n <= PENS.length) {
        e.stopPropagation()
        setColor(PENS[n - 1])
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [
    activeId, flushInk, foreign, hand, homeRedo, homeSettle, homeUndo,
    ownRedo, ownSettle, ownUndo, removeMarks, setActive,
  ])

  /** The hand left the pane: whatever the pen was still holding is written now.
   *  Otherwise a stroke drawn here and a ⌘Z pressed over there would be a
   *  keystroke arriving before the thing it is meant to take back. */
  useEffect(() => {
    if (hand !== 'pane') void flushInk()
  }, [flushInk, hand])

  // ---- the view ------------------------------------------------------------

  const [zoom, setZoom] = useState(0.8)
  const [fitWidth, setFitWidth] = useState(true)
  const [page, setPage] = useState(at.page)
  const [picking, setPicking] = useState(false)

  const widest = useMemo(() => Math.max(1, ...pages.map((p) => p.w)), [pages])

  const fit = useCallback(() => {
    const c = ref.current
    if (!c) return
    setZoom(clampZoom((c.clientWidth - 40) / widest))
  }, [widest])

  useEffect(() => {
    if (!fitWidth || !el) return
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [fit, fitWidth, el])

  /**
   * Landing on the asked-for place, including the first time.
   *
   * On open the pane has no width yet, so fit-to-width has not run and every
   * page is still the wrong height — a scroll computed against those heights
   * lands nowhere near the target. Rather than guess a delay, the aim is simply
   * re-applied on each zoom change for a short window after the request, which
   * is exactly as long as the layout takes to stop moving.
   *
   * A second paper widens the same window: its pages do not exist at all until
   * its own fetch lands, so the aim is re-applied when the page list changes
   * too, not only when the zoom does.
   */
  const aiming = useRef(0)
  const place = useCallback(() => {
    const c = ref.current
    const target = c?.querySelector<HTMLElement>(`[data-page="${at.page}"]`)
    if (!c || !target || target.offsetHeight === 0) return
    c.scrollTo({ top: target.offsetTop + at.y * target.offsetHeight - 20, behavior: 'auto' })
  }, [at.page, at.y])

  useEffect(() => {
    aiming.current = Date.now() + 600
    // Said outright rather than waited for: the scroll below will report the
    // same page a frame later, but only once the browser gets round to firing
    // the event — and the label is the confirmation that the send landed, so
    // it should not lag the thing it is confirming.
    setPage(at.page)
    place()
    // `at.seq` is the request; page and y ride along with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at.seq])

  useEffect(() => {
    if (Date.now() < aiming.current) place()
  }, [zoom, pages, place])

  /**
   * Re-arm the aim when the pages actually arrive.
   *
   * For the paper already open the stack exists before the pane does, and the
   * window opened above is long enough. A second paper is a fetch, a parse and
   * a fit-to-width away — comfortably past six hundred milliseconds — so by the
   * time there is anything to scroll, the window timed out and the pane sits
   * whereever the layout left it. The honest clock is the arrival of the pages,
   * not the moment they were asked for.
   */
  const hadPages = useRef(false)
  useEffect(() => {
    const has = pages.length > 0
    if (has && !hadPages.current) {
      aiming.current = Date.now() + 600
      place()
    }
    hadPages.current = has
  }, [pages, place])

  /** A different paper is a different document: page 12 of the one you just
   *  closed is not a place in the one you just opened. */
  useEffect(() => {
    setPage(0)
    setFitWidth(true)
    hadPages.current = false
    aiming.current = Date.now() + 600
  }, [besideId, besideEdition])

  /**
   * Passage opposite passage.
   *
   * The two editions of a paper share their pages — the Chinese was laid into
   * the boxes the English came out of — so the same place on the same page is
   * the same passage in both. Linked, the pane keeps that place at its reading
   * line whichever window is scrolled: the main view leads, and scrolling the
   * pane leads the main view back. Each side ignores the scroll it was just
   * given, which is all it takes to stop the two from chasing each other.
   */
  const [linked, setLinkedState] = useState(() => {
    try {
      return localStorage.getItem('workbench.compare.linked') !== 'off'
    } catch {
      return true
    }
  })
  // Kept as you left it, like the pane's side and size.
  const setLinked = (f: (v: boolean) => boolean) =>
    setLinkedState((v) => {
      const next = f(v)
      try {
        localStorage.setItem('workbench.compare.linked', next ? 'on' : 'off')
      } catch {
        /* private mode */
      }
      return next
    })
  useEffect(() => {
    if (twin === null || !linked || !el || !mainStack || pages.length === 0) return
    const line = (box: HTMLElement) => Math.min(130, box.clientHeight / 3)
    const spot = (box: HTMLElement) => {
      const probe = box.scrollTop + line(box)
      for (const pg of Array.from(box.querySelectorAll<HTMLElement>('.page'))) {
        if (probe < pg.offsetTop) return { page: Number(pg.dataset.page ?? 0), y: 0 }
        if (probe < pg.offsetTop + pg.offsetHeight) {
          return { page: Number(pg.dataset.page ?? 0), y: (probe - pg.offsetTop) / pg.offsetHeight }
        }
      }
      return null
    }
    const put = (box: HTMLElement, s: { page: number; y: number }) => {
      const pg = box.querySelector<HTMLElement>(`.page[data-page="${s.page}"]`)
      if (pg) box.scrollTop = pg.offsetTop + s.y * pg.offsetHeight - line(box)
    }
    const quiet = { main: 0, pane: 0 }
    const fromMain = () => {
      if (Date.now() < quiet.main) return
      const s = spot(mainStack)
      if (!s) return
      quiet.pane = Date.now() + 150
      put(el, s)
    }
    const fromPane = () => {
      if (Date.now() < quiet.pane) return
      const s = spot(el)
      if (!s) return
      quiet.main = Date.now() + 150
      put(mainStack, s)
    }
    mainStack.addEventListener('scroll', fromMain, { passive: true })
    el.addEventListener('scroll', fromPane, { passive: true })
    aiming.current = 0 // the link aims the pane from here on, not the opening request
    fromMain()
    return () => {
      mainStack.removeEventListener('scroll', fromMain)
      el.removeEventListener('scroll', fromPane)
    }
  }, [twin, linked, el, mainStack, pages, zoom])

  // Which page the pane is showing, for its own label. Read off the DOM on a
  // frame rather than per scroll event: it is a caption, not a control.
  const tick = useRef(0)
  const onScroll = useCallback(() => {
    if (tick.current) return
    tick.current = requestAnimationFrame(() => {
      tick.current = 0
      const c = ref.current
      if (!c) return
      const probe = c.scrollTop + 24
      for (const pg of Array.from(c.querySelectorAll<HTMLElement>('.page'))) {
        if (probe >= pg.offsetTop && probe < pg.offsetTop + pg.offsetHeight) {
          setPage(Number(pg.dataset.page ?? 0))
          return
        }
      }
    })
  }, [])

  useEffect(() => () => { if (tick.current) cancelAnimationFrame(tick.current) }, [])

  const goPage = useCallback((n: number) => {
    const c = ref.current
    const clamped = Math.min(pages.length - 1, Math.max(0, n))
    const target = c?.querySelector<HTMLElement>(`[data-page="${clamped}"]`)
    if (!c || !target) return
    c.scrollTo({ top: target.offsetTop - 20, behavior: 'smooth' })
  }, [pages.length])

  const zoomBy = useCallback((factor: number) => {
    setFitWidth(false)
    setZoom((z) => clampZoom(z * factor))
  }, [])

  // ⌘-wheel zooms the pane it is over, not the page behind it. Registered by
  // hand for the same reason the main stack does: React's wheel listener is
  // passive and cannot preventDefault the browser's own zoom.
  useEffect(() => {
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomBy(Math.exp(-e.deltaY / 380))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [el, zoomBy])

  /**
   * One press to the split the two views want, instead of dragging the edge
   * until it looks right.
   *
   * Beside, "right" means both papers fitted to their column *at the same
   * zoom*: the type on the left the same size as the type on the right. Each
   * view fits its own page width, so a 50/50 split only gets there when the
   * two pages happen to be the same width and the gutters the same — and a
   * landscape slide deck beside a portrait paper, or the main view's wider
   * gutter, are exactly where eyeballing the edge goes wrong. The usable
   * width of both views together is shared out in proportion to their page
   * widths. Below, the pages are the same width already, so the height is
   * simply halved.
   *
   * Worked as a change to the pane's current size, not as an absolute, so the
   * scrollbars, borders and rails the arithmetic does not know about cancel
   * out. Both views go back to fit-to-width, or the new widths would just
   * crop a zoom someone dialled in.
   */
  const balance = useCallback(() => {
    const pane = ref.current
    if (!pane || !mainStack) return
    if (side === 'right') {
      const mainW = Math.max(1, ...homePages.map((p) => p.w))
      // The gutters each fit leaves: 96 in the main view, 40 in here.
      const usable = mainStack.clientWidth - 96 + pane.clientWidth - 40
      const z = usable / (mainW + widest)
      onSize(size + (z * widest + 40 - pane.clientWidth))
    } else {
      onSize(size + ((mainStack.clientHeight + pane.clientHeight) / 2 - pane.clientHeight))
    }
    setFitWidth(true)
    onFitMain()
  }, [homePages, mainStack, onFitMain, onSize, side, size, widest])

  // \ balances from anywhere in the reader — the split is one thing, whichever
  // side the hand is on.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '\\' || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      e.preventDefault()
      balance()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [balance])

  /** Drag the pane's inner edge — the top when it is below, the left when it is
   *  beside. Pointer-captured, so the gesture both survives the pointer
   *  outrunning a 7px target and always ends when it ends. */
  const grab = (e: React.PointerEvent) => {
    const startX = e.clientX
    const startY = e.clientY
    const startSize = size
    if (side === 'right') {
      startResize(e, 'col', (ev) => onSize(clampCompare(startSize - (ev.clientX - startX), 'right')))
    } else {
      startResize(e, 'row', (ev) => onSize(clampCompare(startSize - (ev.clientY - startY), 'below')))
    }
  }

  /** Which page holds the open mark, so the other hundred can be told there is
   *  none and skip re-rendering every time a mark is picked. */
  const activePage = active?.page ?? -1
  /** The bubble belongs to whichever window last had the pointer — except over
   *  a second paper, whose marks the main stack cannot show at all. */
  const ownsBubble = foreign || hand === 'pane'

  const boxed = side === 'right' ? { width: size } : { height: size }
  const title = isTwin
    ? `this paper · ${twin === 'zh' ? '中文' : '原文'}`
    : foreign ? shown?.title ?? (other.loading ? 'opening…' : 'a paper') : 'this paper again'
  const inkPx = inkWidth * widest * zoom
  const pen = penHex(color, inkScale <= 1)
  const cursor =
    isInkTool(tool) ? inkCursor(inkPx, pen)
    : tool === 'eraser' ? inkCursor(0.024 * widest * zoom, '#e4615c')
    : 'crosshair'

  return (
    <div
      className={`compare compare-${side}${foreign ? ' compare-foreign' : ''}${hand === 'pane' ? ' has-hand' : ''}`}
      style={{ ...boxed, ['--draw-cursor' as string]: cursor }}
      // The pointer decides which window the keyboard is talking to. Stopped
      // here so it does not carry on up to the reader, which reads the same
      // event as "the hand is back in the main stack".
      onPointerDown={(e) => {
        e.stopPropagation()
        onHand('pane')
      }}
    >
      <div className="compare-grip" onPointerDown={grab} title="drag to resize" />

      <div className="compare-bar">
        <button
          className="compare-tag"
          onClick={() => setPicking((v) => !v)}
          title="what this pane is holding — click to change it"
        >
          {foreign ? '⧉' : '⊟'} <span className="compare-title">{title}</span> ▾
        </button>

        {picking && (
          <PaperPicker
            hereId={home?.id ?? ''}
            besideId={isTwin ? '' : besideId}
            twinOffer={twinOffer}
            twinOn={isTwin}
            onPick={(id, ed) => {
              setPicking(false)
              if (ed !== undefined && onTwin) onTwin(ed)
              else onBeside(id)
            }}
            onClose={() => setPicking(false)}
          />
        )}

        {/* The pane's own pen tray. Its own, not a mirror of the reader's: the
            second window is where you box the figure while the first stays on
            the highlighter, and a shared tool would make that two clicks per
            glance. The single-key shortcuts work in here too, on whichever
            window the pointer was last in. */}
        <div className="tool-tray pane-tray">
          {PANE_TOOLS.map((t, i) => (
            <Fragment key={t.key}>
              {i > 0 && PANE_TOOLS[i - 1].group !== t.group && <span className="tray-rule" />}
              <button
                className={`tool-btn${tool === t.key ? ' on' : ''}`}
                onClick={() => setTool(t.key)}
                title={`${t.label} — ${t.hint}  (${t.short.toUpperCase()})`}
                aria-label={t.label}
                aria-pressed={tool === t.key}
              >
                <ToolIcon tool={t.key} />
              </button>
            </Fragment>
          ))}
        </div>

        <div className="pen-bar pane-pens">
          {PENS.map((c, i) => (
            <button
              key={c}
              className={`pen ${c}${color === c ? ' on' : ''}`}
              onClick={() => setColor(c)}
              title={`${c}  (${i + 1})`}
              aria-label={c}
            />
          ))}
        </div>

        {isInkTool(tool) && (
          <div className="seg">
            {NIBS.map(({ label, scale: s }) => (
              <button
                key={label}
                className={`seg-btn${inkScale === s ? ' on' : ''}`}
                onClick={() => setInkScale(s)}
                title="nib size"
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <span className="tool-sep" />

        <div className="seg">
          <button className="seg-btn" onClick={() => goPage(page - 1)} disabled={page <= 0} title="previous page">
            ↑
          </button>
          <button
            className="seg-btn"
            onClick={() => goPage(page + 1)}
            disabled={page >= pages.length - 1}
            title="next page"
          >
            ↓
          </button>
        </div>
        <span className="mono faint tiny">
          p{page + 1} / {pages.length || '–'}
        </span>

        <div className="seg">
          <button className="seg-btn" onClick={() => zoomBy(1 / ZOOM_STEP)} title="zoom out">
            −
          </button>
          <button className="seg-btn" onClick={() => setFitWidth(true)} title="fit the width of the pane">
            {Math.round(zoom * 100)}%
          </button>
          <button className="seg-btn" onClick={() => zoomBy(ZOOM_STEP)} title="zoom in">
            +
          </button>
        </div>

        <div className="topbar-spacer" />

        {isTwin ? (
          <button
            className={`btn tiny${linked ? ' on' : ''}`}
            onClick={() => setLinked((v) => !v)}
            aria-pressed={linked}
            title={linked
              ? 'Linked: the same passage stays opposite in both editions as either one scrolls — click to let them scroll apart'
              : 'Link the two editions so the same passage stays opposite as you scroll'}
          >
            ⇅ {linked ? 'linked' : 'link'}
          </button>
        ) : foreign ? (
          // Both records are re-read, because a tag put on both papers changes
          // both — and the pane owns the second one's copy.
          <LinkTags
            here={home}
            there={other.paper}
            onLinked={() => {
              onLinked()
              other.refresh()
            }}
          />
        ) : (
          <span className="tiny faint compare-hint">⌥-click anything to send it here</span>
        )}

        <div className="seg" title="where the second view sits">
          <button
            className={`seg-btn${side === 'below' ? ' on' : ''}`}
            onClick={() => onSide('below')}
            title="dock it under the pages"
          >
            ▤
          </button>
          <button
            className={`seg-btn${side === 'right' ? ' on' : ''}`}
            onClick={() => onSide('right')}
            title="dock it beside the pages"
          >
            ▥
          </button>
        </div>

        <button
          className="btn ghost tiny"
          onClick={balance}
          title={side === 'right'
            ? 'balance the split: both papers fit their column at the same zoom (\\)'
            : 'balance the split: half the height each (\\)'}
        >
          ⇹ fit
        </button>

        {isTwin ? (
          <button className="btn ghost tiny" onClick={onTwinSwap} title="read this edition in the main view, and hold the other here">
            ⇄ swap
          </button>
        ) : foreign ? (
          <>
            <button className="btn ghost tiny" onClick={onSwap} title="read this one instead, and hold the other alongside">
              ⇄ swap
            </button>
            <button
              className="btn ghost tiny"
              onClick={() => besideId && onOpenInReader(besideId)}
              title="open this paper in the reader"
            >
              ↗
            </button>
          </>
        ) : (
          <button
            className="btn ghost tiny"
            onClick={() => onSendToMain(page, 0)}
            title="scroll the main view to this page"
          >
            ↥ take main here
          </button>
        )}
        <button className="btn ghost tiny" onClick={onClose} title="close the compare pane (C)">
          ✕
        </button>
      </div>

      <div
        className={`compare-stack${grabsPointer(tool) ? ' tool-active' : ''}`}
        ref={setScroll}
        onScroll={onScroll}
      >
        {foreign && other.error && (
          <p className="pad tiny warn">{other.error}</p>
        )}
        {foreign && !other.error && !other.loading && pages.length === 0 && (
          <p className="pad tiny dim">This paper has no PDF to show.</p>
        )}
        {pages.map((pageBox, i) => (
          <PageView
            key={i}
            doc={pdf}
            index={i}
            size={pageBox}
            zoom={zoom}
            tool={tool}
            inkWidth={inkWidth}
            inkColor={pen}
            marks={marksByPage.get(i) ?? NO_MARKS}
            draft={draftInk?.page === i ? draftInk.strokes : NO_INK}
            activeMark={i === activePage ? activeId : null}
            hits={NO_HITS}
            activeHit={null}
            links={linksByPage.get(i) ?? NO_LINKS}
            showLinks={showLinks}
            onFollowLink={onFollowLink}
            onStroke={onStroke}
            onRegion={onRegion}
            onText={onText}
            onErase={onErase}
            onPickMark={pickMark}
            overlay={
              active && active.page === i && ownsBubble ? (
                <MarkPopAnchor box={markBox(active)}>
                  <MarkPopover
                    mark={active}
                    tags={tags}
                    focus={popFocus}
                    onPatch={(fields, opts) => patchMark(active.id, fields, opts)}
                    onDelete={() => {
                      void removeMarks([active.id])
                      setActive(null)
                    }}
                    onClose={() => setActive(null)}
                    onRecall={(t) => {
                      setActive(null)
                      onRecall(t)
                    }}
                  />
                </MarkPopAnchor>
              ) : null
            }
            scrollRoot={el}
            rootMargin="600px 0px"
            eager={Math.abs(i - at.page) < 2}
          />
        ))}
      </div>

      {sel && (
        <SelectionBar
          sel={sel}
          color={color}
          onMark={markSelection}
          onDismiss={() => setSel(null)}
          onAsk={
            foreign && !isTwin
              ? undefined
              : () => {
                  onAskPassage(sel.pages[0]?.page ?? 0, sel.text)
                  setSel(null)
                  window.getSelection()?.removeAllRanges()
                }
          }
        />
      )}
    </div>
  )
}

/**
 * Choosing what the pane holds.
 *
 * Deliberately the library's own search rather than a list of recent papers:
 * the second paper is chosen *because of* the first — the one it cites, the one
 * that shares its benchmark, the one you suspect it duplicates — and none of
 * those is predictable from what you happened to open last. The first thing
 * offered is therefore this paper again, because "hold the same paper at two
 * places" is still the pane's most common job and should not cost a search.
 */
export function PaperPicker({
  hereId,
  besideId,
  twinOffer = null,
  twinOn = false,
  onPick,
  onClose,
}: {
  hereId: string
  besideId: string | null
  /** This paper's other edition, when there is one to hold beside it. */
  twinOffer?: Edition | null
  twinOn?: boolean
  /** `null` means "this paper again"; an edition, this paper in that edition. */
  onPick: (id: string | null, ed?: Edition) => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<Paper[]>([])
  const [busy, setBusy] = useState(false)
  /** How many of `rows`, from the top, share a project with this paper. */
  const [nearN, setNearN] = useState(0)
  const [home, setHome] = useState('')
  const box = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let alive = true
    setBusy(true)
    const t = window.setTimeout(() => {
      api
        .papers({ q: q.trim() || undefined, has_pdf: true })
        .then((r) => {
          if (!alive) return
          // The whole library, not a page of it: the paper you want beside this
          // one is often an old one, and a list cut at two dozen never showed
          // it. The papers sharing a project with this one come first, since
          // that is where the comparison usually is.
          const here = r.papers.find((p) => p.id === hereId)
          const mine = new Set((here?.projects ?? []).map((x) => x.id))
          setHome(here?.projects?.[0]?.name ?? '')
          const near = (p: Paper) => p.projects?.some((x) => mine.has(x.id)) ?? false
          const rest = r.papers.filter((p) => p.id !== hereId)
          setRows([...rest.filter(near), ...rest.filter((p) => !near(p))])
          setNearN(rest.filter(near).length)
        })
        .catch(() => alive && setRows([]))
        .finally(() => alive && setBusy(false))
    }, q.trim() ? 200 : 0)
    return () => {
      alive = false
      window.clearTimeout(t)
    }
  }, [q, hereId])

  // Click-away and Esc, so the popover behaves like every other one.
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('mousedown', away)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', away)
      window.removeEventListener('keydown', key, true)
    }
  }, [onClose])

  return (
    <div className="compare-pick" ref={box}>
      <input
        className="input"
        autoFocus
        placeholder="hold another paper beside this one…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="compare-pick-list">
        <button
          className={`compare-pick-row${besideId === null ? ' on' : ''}`}
          onClick={() => onPick(null)}
        >
          <span className="compare-pick-title">⊟ this paper again</span>
          <span className="tiny faint">a second place in the paper you are reading</span>
        </button>
        {twinOffer !== null && (
          <button
            className={`compare-pick-row${twinOn ? ' on' : ''}`}
            onClick={() => onPick(null, twinOffer)}
          >
            <span className="compare-pick-title">⇆ this paper {twinOffer === 'zh' ? 'in Chinese · 中文' : 'as published · 原文'}</span>
            <span className="tiny faint">the other edition beside this one, passage opposite passage</span>
          </button>
        )}
        {rows.map((p, i) => (
          <Fragment key={p.id}>
          {nearN > 0 && i === 0 && (
            <div className="compare-pick-head">in {home || 'this project'} · {nearN}</div>
          )}
          {i === nearN && (
            <div className="compare-pick-head">{nearN > 0 ? 'rest of the library' : 'library'} · {rows.length - nearN}</div>
          )}
          <button
            className={`compare-pick-row${besideId === p.id ? ' on' : ''}`}
            onClick={() => onPick(p.id)}
          >
            <span className="compare-pick-title">{p.title}</span>
            <span className="tiny faint">
              {[p.author_line, p.year].filter(Boolean).join(' · ')}
              {p.tags.length > 0 && <>  ·  {p.tags.slice(0, 3).join(', ')}</>}
            </span>
          </button>
          </Fragment>
        ))}
        {!busy && rows.length === 0 && q.trim() && (
          <p className="pad tiny dim">Nothing in the library matches that.</p>
        )}
      </div>
    </div>
  )
}

/**
 * One tag, on both papers, in one gesture.
 *
 * Two papers side by side is the moment the connection between them exists —
 * and, left alone, the moment it is lost, because nothing on the screen has
 * recorded it. Tomorrow the pairing is a thing you half-remember doing.
 *
 * A tag is the cheapest durable form that connection can take, and it is the
 * one the rest of the app already understands: the library filters on it, the
 * maps colour by it, and adding a third paper to the group is the same gesture
 * again rather than three edges to draw. What it deliberately is not is a
 * *typed* link — it says these belong together, not which came first or what
 * one does to the other. The lineage graph has directed edges for that, and
 * they are worth the extra ceremony precisely because a tag is not.
 *
 * The chips are the tags the two already share, which is the honest readout of
 * "are these linked?" — and the reason the control shows a count rather than a
 * plus sign, because two papers that arrived already sharing "offline-rl" have
 * been linked by past-you and you should be told.
 */
function LinkTags({
  here,
  there,
  onLinked,
}: {
  here: Paper | null
  there: Paper | null
  onLinked: () => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [known, setKnown] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const box = useRef<HTMLDivElement | null>(null)

  const shared = useMemo(() => {
    if (!here || !there) return []
    const mine = new Set(here.tags.map((t) => t.toLowerCase()))
    return there.tags.filter((t) => mine.has(t.toLowerCase()))
  }, [here, there])

  useEffect(() => {
    if (!open) return
    api.tags().then((r) => setKnown(r.map((t) => t.name))).catch(() => {})
  }, [open])

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [open])

  /**
   * Written to one paper, then the other. Adding a tag a paper already carries
   * is not an error and not a second copy — it is half the work already done.
   *
   * One at a time, and this is not fussiness. A tag name is unique library-wide
   * and is created on first use, so two requests that both introduce the same
   * new tag race to insert the same row: one wins, the other comes back 500,
   * and the pairing you just made exists on exactly one of the two papers —
   * which is the one outcome worse than it having failed outright.
   */
  const write = useCallback(
    async (next: (p: Paper) => string[] | null) => {
      if (!here || !there || busy) return false
      setBusy(true)
      setErr('')
      try {
        for (const p of [here, there]) {
          const tags = next(p)
          if (tags) await api.patchPaper(p.id, { tags })
        }
        onLinked()
        return true
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'could not write the tag')
        // Both papers are re-read even on a failure: the first write may well
        // have landed, and the chips are the only honest account of what did.
        onLinked()
        return false
      } finally {
        setBusy(false)
      }
    },
    [busy, here, there, onLinked],
  )

  const link = useCallback(
    async (raw: string) => {
      const name = raw.trim()
      if (!name) return
      const ok = await write((p) =>
        p.tags.some((t) => t.toLowerCase() === name.toLowerCase()) ? null : [...p.tags, name],
      )
      if (ok) setDraft('')
    },
    [write],
  )

  const unlink = useCallback(
    (name: string) =>
      write((p) => p.tags.filter((t) => t.toLowerCase() !== name.toLowerCase())),
    [write],
  )

  const suggestions = useMemo(() => {
    const has = new Set(shared.map((t) => t.toLowerCase()))
    const q = draft.trim().toLowerCase()
    return known
      .filter((t) => !has.has(t.toLowerCase()) && (!q || t.toLowerCase().includes(q)))
      .slice(0, 8)
  }, [known, shared, draft])

  return (
    <div className="link-tags" ref={box}>
      <button
        className={`btn tiny${shared.length ? ' on' : ''}`}
        onClick={() => setOpen((v) => !v)}
        disabled={!here || !there}
        title="tag both papers at once, so the pairing outlives this session"
      >
        ⛓ {shared.length ? `${shared.length} shared` : 'link'}
      </button>

      {open && (
        <div className="link-pop">
          <p className="tiny dim" style={{ marginTop: 0 }}>
            A tag on <b>both</b> papers. It is what makes the pair findable
            again — in the library, and in every map that colours by tag.
          </p>

          <div className="chip-row">
            {shared.map((t) => (
              <span key={t} className="chip tag-chip on">
                {t}
                <button onClick={() => void unlink(t)} disabled={busy} title="take it off both">
                  ×
                </button>
              </span>
            ))}
            {shared.length === 0 && <span className="tiny faint">nothing shared yet</span>}
          </div>

          <input
            className="input"
            autoFocus
            placeholder="tag them both…"
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void link(draft)
              if (e.key === 'Escape') setOpen(false)
              e.stopPropagation()
            }}
          />

          {err && <p className="tiny warn" style={{ marginBottom: 0 }}>{err}</p>}

          {suggestions.length > 0 && (
            <div className="chip-row" style={{ marginTop: 6 }}>
              {suggestions.map((t) => (
                <button key={t} className="chip dim" disabled={busy} onClick={() => void link(t)}>
                  {t}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
