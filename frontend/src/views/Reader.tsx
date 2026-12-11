import Icon from '../components/Icon'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReadingState from '../components/reader/ReadingState'
import { sendToBank } from '../components/studio/Materials'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import Composer from '../components/notebook/Composer'
import Questions from '../components/notebook/Questions'
import type { Picked } from '../components/notebook/AnchorPicker'
import { useNarrow } from '../viewport'
import { api, type Edition } from '../api'
import AskPanel, { type AskDock } from '../components/reader/Ask'
import ComparePane, {
  clampCompare, COMPARE_MIN_W,
  type CompareAt, type CompareSide, type Hand, type HomeMarking,
} from '../components/reader/Compare'
import Contents, { type BookmarkRow, type TocEntry } from '../components/reader/Contents'
import PageThumbs from '../components/reader/PageThumbs'
import { clearResizeState, startResize } from '../components/reader/drag'
import GuidePanel from '../components/reader/Guide'
import FineReadPanel from '../components/reader/FineRead'
import MarkList from '../components/reader/MarkList'
import TranslateButton from '../components/reader/Translate'
import { LinkPanel, markLabel, passageText } from '../components/reader/Linked'
import MarkPopover, { MarkPopAnchor, type PopLinks } from '../components/reader/MarkPopover'
import Minimap, { markHue, type MinimapHandle } from '../components/reader/Minimap'
import PageView, { type Landing, type LinkSlip } from '../components/reader/PageView'
import SparkedBy from '../components/reader/SparkedBy'
import MarkLinks from '../components/reader/MarkLinks'
import VerdictCard from '../components/reader/Verdict'
import { closePane, openPage, openSplit, splitNow, useSplit } from '../desk'
import PaperGone from '../components/reader/PaperGone'
import CoverStamp from '../components/reader/CoverStamp'
import PaperExtras from '../components/PaperExtras'
import SimilarPapers from '../components/reader/Similar'
import { FindPanel, TagPanel } from '../components/reader/Panels'
import { StandingCard } from '../components/Standing'
import Recall from '../components/reader/Recall'
import SelectionBar from '../components/reader/SelectionBar'
import ToolIcon from '../components/reader/ToolIcon'
import { usePageBuckets } from '../components/reader/buckets'
import { markBox } from '../components/reader/ink'
import { cropPage } from '../components/reader/pictures'
import { threadOf } from '../components/reader/picStore'
import { clampZoom, dropPdf, loadPdf, ZOOM_STEP, type PdfDoc } from '../components/reader/pdfDoc'
import { readSelection, type PageSelection, type ReadSelection } from '../components/reader/selection'
import { BOOKMARK_BOX, grabsPointer, inkCursor, isInkTool, NIBS, penHex, PENS, TEXT_TOOL_KIND, TOOLS, type Tool } from '../components/reader/tools'
import { useInk, useMarking } from '../components/reader/useMarking'
import { Empty, Spinner, Tabs, useDebounced } from '../components/ui'
import { useNavLabel, useStepClaim } from '../nav'
import { plainTitle } from '../plainTitle'
import { isTyping, textOwnsChord } from '../keys'
import { whenToRun } from '../offpeak'
import { useStore, withToast } from '../store'
import { attend, release, track } from '../track'
import { HELD_KEY, PAGE_MIN, PANEL_FRAC, PROBE, TAGS_SETTLE_MS, TOC_DEFAULT, TOC_MIN, bookmarkAt, clampPanel, escapeRe, leavesTheApp, sameSlip, seenBefore, spellings, spotAt, stepAmong, tocIndexAt } from '../components/reader/readerHelpers'
import { PageBox, SpotLabel, addPaperFrom, looksLikeReference } from '../components/reader/ReaderBits'
import { useEdition } from '../components/reader/useEdition'
import type {
  AnchorDraft, Annotation, AskImage, ConceptEntry, DocLink, Guide, HighlightColor, LinkedNote, MarkDraft,
  MarkKind, MarkTag, PopFocus, Paper,
  RecallHit, RecallResult, Rect, SearchHit, Spot,
} from '../types'

type TabKey = 'guide' | 'fine' | 'ask' | 'marks' | 'tags' | 'links' | 'find' | 'notes' | 'open'

export default function Reader() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  /** How one view of the reader tells the next what to hold alongside — see the
   *  compare restore below. Router state rather than a query string because it
   *  is a hand-off between two views, not an address worth typing. */
  const { state: locState, search } = useLocation()
  const edition = useEdition(id, search, navigate)
  const { config, health, projectId } = useStore()
  /** Find in paper sits as an icon until it is used. */
  const [findOpen, setFindOpen] = useState(false)

  const [paper, setPaper] = useState<Paper | null>(null)
  /* So the back button can say which paper it goes back to, rather than
     "Paper" — a trail of four identical entries is not a trail. */
  useNavLabel(paper?.title)
  const [doc, setDoc] = useState<{ pages: { w: number; h: number }[]; outline: { level: number; title: string; page: number }[] } | null>(null)
  const [pdf, setPdf] = useState<PdfDoc | null>(null)
  const [tags, setTags] = useState<MarkTag[]>([])
  const [err, setErr] = useState('')
  const [lookingForPdf, setLookingForPdf] = useState(false)

  const [tool, setTool] = useState<Tool>('select')
  const toolRef = useRef(tool)
  toolRef.current = tool
  const [color, setColor] = useState<HighlightColor>('yellow')
  const [inkScale, setInkScale] = useState(1)
  const [zoom, setZoom] = useState(1.35)
  const [fitWidth, setFitWidth] = useState(true)

  const [activeMark, setActiveMark] = useState<string | null>(null)
  /** Which field of the mark bubble opens focused: a mark made to be tagged
   *  and a mark made to be annotated want different cursors. */
  const [popFocus, setPopFocus] = useState<PopFocus>(null)
  const [sel, setSel] = useState<ReadSelection | null>(null)
  /**
   * Opening on the guide, not on the marks.
   *
   * Marks is the right panel to land on only if you have already read the
   * paper — on a first open it is empty, and an empty panel beside an unread
   * paper answers nothing. The guide is the one thing that is most useful
   * exactly when you know least: the story to read before the paper, and the
   * beacons to read it by. By the time your own marks are worth returning to,
   * you know where the tab is.
   */
  const [tab, setTab] = useState<TabKey>('guide')
  // On the fine read's own pages, the panel's copy of it would only repeat
  // them: the panel shows what you mark on it instead.
  useEffect(() => {
    if (edition === 'fine') setTab((t) => (t === 'fine' || t === 'guide' ? 'marks' : t))
  }, [edition])
  /**
   * Find is a mode, not a place.
   *
   * It only has anything to say while you are searching, so it earns a tab only
   * then — six permanent tabs in a 380px panel means every one of them is
   * abbreviated past the point of being readable. The tab you were on is kept
   * so that clearing the search puts you back rather than somewhere arbitrary.
   */
  const beforeFind = useRef<TabKey>('guide')
  const openFind = useCallback(() => {
    setTab((cur) => {
      if (cur !== 'find') beforeFind.current = cur
      return 'find'
    })
  }, [])

  const [q, setQ] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [hitIndex, setHitIndex] = useState(-1)
  const [finding, setFinding] = useState(false)
  const [truncated, setTruncated] = useState(false)

  /**
   * How wide the side panel is.
   *
   * Not per paper: how much of the screen you want given to the guide is a fact
   * about the screen and about what you are doing — reading a story out of the
   * panel wants width, marking up a figure wants none of it — so it is one
   * remembered number across the library.
   */
  const readerRef = useRef<HTMLDivElement | null>(null)

  /**
   * The contents rail: open, and how wide.
   *
   * Remembered across papers rather than per paper, like the panel — whether
   * you want a table of contents beside you is a habit, not a property of the
   * thing you are reading.
   */
  const [tocOpen, setTocOpen] = useState(() => localStorage.getItem('workbench.toc') === 'on')
  const [tocW, setTocW] = useState(() => {
    const saved = Number(localStorage.getItem('workbench.toc.w'))
    return saved > 0 ? saved : TOC_DEFAULT
  })
  const toggleToc = useCallback(() => {
    setTocOpen((v) => {
      try {
        localStorage.setItem('workbench.toc', v ? 'off' : 'on')
      } catch {
        /* a remembered rail is not worth failing over */
      }
      return !v
    })
  }, [])

  /**
   * The map down the right edge of the pages: whether it is there.
   *
   * Remembered like the other two rails, and for the same reason — whether you
   * want the shape of the document beside you is a habit rather than a property
   * of the paper. On by default, which the contents rail is not: the map is
   * standing in for a scrollbar that was already there and could not say
   * anything, so its absence costs the reader something the contents' does not.
   */
  const [mapOpen, setMapOpen] = useState(() => localStorage.getItem('workbench.map') !== 'off')
  const toggleMap = useCallback(() => {
    setMapOpen((v) => {
      try {
        localStorage.setItem('workbench.map', v ? 'off' : 'on')
      } catch {
        /* a remembered rail is not worth failing over */
      }
      return !v
    })
  }, [])

  /**
   * The threads being followed, which is what the map is filtered to.
   *
   * Deliberately not the recall set. Recall answers a bigger question by
   * *leaving* — it takes the pages down and stacks the passages from every
   * paper in their place — so a map filtered by the recall tags would be a map
   * of a document that is not on screen. Following a thread has to be something
   * you can do while still reading: the marks carrying it stay lit in the strip,
   * everything else dims, and the paper never moves. Recall is still one click
   * further on, from inside the thread.
   */
  const [focusTags, setFocusTags] = useState<string[]>([])
  const toggleFocus = useCallback((tag: string) => {
    setFocusTags((cur) =>
      cur.some((t) => t.toLowerCase() === tag.toLowerCase())
        ? cur.filter((t) => t.toLowerCase() !== tag.toLowerCase())
        : [...cur, tag],
    )
  }, [])
  const clearFocus = useCallback(() => setFocusTags([]), [])

  /** The width the pages and the panel share: the reader's, less the
   *  contents rail when it is open — or the panel could take the pages' room. */
  const railSpace = useRef(0)
  const clampToFit = useCallback(
    (w: number) => clampPanel(w, (readerRef.current?.clientWidth || window.innerWidth) - railSpace.current),
    [],
  )



  /**
   * Whether there is room to keep the side panel beside the page.
   *
   * The same 1080px `touch.css` uses, and it has to be the same: below it the
   * panel stops being a grid column and becomes an overlay over the pages, and
   * an overlay that nothing can shut is a paper you can no longer read. The
   * query is watched rather than read once because an iPad crosses this line
   * every time it is turned over.
   */
  const narrow = useNarrow()
  const [panelOpen, setPanelOpen] = useState(false)
  /** On a wide screen too, the panel can be put away — the pages then take the
   *  whole width. Remembered across papers, and per window (a window in
   *  multi-view has its own). */
  const panelKey = window.self !== window.top ? 'workbench.panel.hidden.view' : 'workbench.panel.hidden'
  const [panelHidden, setPanelHidden] = useState(() => localStorage.getItem(panelKey) === '1')
  const flipPanel = () => setPanelHidden((v) => {
    try {
      localStorage.setItem(panelKey, v ? '0' : '1')
    } catch {
      /* not kept */
    }
    return !v
  })
  /** A thought in the making, seeded from whatever was selected. */
  /** Your verdict on the paper: bumped to look again once one is written, and
   *  the comments it cites, ringed in the margin. */
  const [verdictTick, setVerdictTick] = useState(0)
  const [cited, setCited] = useState<string[]>([])
  /** Called once a kept Ask answer, opened in the composer, is saved. */
  const keepDone = useRef<(() => void) | null>(null)
  const [thinking, setThinking] = useState<{
    body: string
    anchor?: Picked
    extraAnchors?: Picked[]
    kind?: 'insight' | 'question' | 'metaphor' | 'synthesis' | 'objection'
    tags?: string[]
    /** Editing a note that exists, by id. */
    edit?: string
  } | null>(null)
  /** How many of your questions are still open — shown on the tab, because a
   *  count is what makes you glance at it. */
  const [openCount, setOpenCount] = useState(0)

  useEffect(() => {
    void api.openQuestions().then((r) => setOpenCount(r.total)).catch(() => setOpenCount(0))
  }, [id])

  /* The panel's share of the width, not its pixels: every paper opens with
     the pages at 70% and the panel at 30%, however wide the window. A drag
     sets the share for this paper while it is open; the next one opens at
     70/30 again — a share kept from one drag long ago made every paper open
     lopsided. */
  const panelFrac = useRef(PANEL_FRAC)
  useEffect(() => localStorage.removeItem('workbench.panel.frac'), [])
  const readerW = () => (readerRef.current?.clientWidth || window.innerWidth) - railSpace.current
  const [panelW, setPanelW] = useState(() => Math.round(panelFrac.current * window.innerWidth))
  const setPanelWidth = useCallback((w: number) => {
    const next = clampToFit(w)
    setPanelW(next)
    panelFrac.current = next / readerW()
  }, [clampToFit]) // eslint-disable-line react-hooks/exhaustive-deps

  // Fitted to the container now and whenever it changes size — a window
  // dragged narrow or wide keeps the same split. Observing the container cannot
  // loop: its width comes from its parent, not from the columns set inside it.
  useLayoutEffect(() => {
    const el = readerRef.current
    if (!el) return
    const fit = () => setPanelW(clampToFit(Math.round(panelFrac.current * readerW())))
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
    // The reader is drawn only once the paper's pages are in, so this runs
    // again then: run only at mount, it found no reader, measured the whole
    // window instead, and never watched for a resize — no paper opened at
    // 70/30.
  }, [clampToFit, doc === null]) // eslint-disable-line react-hooks/exhaustive-deps

  // A paper opens at 70/30, whatever the last one was dragged to.
  useLayoutEffect(() => {
    panelFrac.current = PANEL_FRAC
    setPanelW(clampToFit(Math.round(PANEL_FRAC * readerW())))
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  // The contents rail takes its width from both; the split is of what is left.
  useLayoutEffect(() => {
    railSpace.current = tocOpen ? tocW : 0
    setPanelW(clampToFit(Math.round(panelFrac.current * readerW())))
  }, [tocOpen, tocW]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Both rails are measured against what is left after the other, so the two
   *  of them cannot between them squeeze the pages below their floor. */
  const setTocWidth = useCallback((w: number) => {
    const avail = (readerRef.current?.clientWidth || window.innerWidth) - panelW
    const next = Math.max(TOC_MIN, Math.min(w, Math.max(TOC_MIN, avail - PAGE_MIN)))
    setTocW(next)
    try {
      localStorage.setItem('workbench.toc.w', String(next))
    } catch {
      /* nothing here is worth failing over */
    }
  }, [panelW])

  const grabToc = useCallback(
    (e: React.PointerEvent) => {
      const startX = e.clientX
      const startW = tocW
      startResize(e, 'col', (ev) => setTocWidth(startW + (ev.clientX - startX)))
    },
    [tocW, setTocWidth],
  )

  /** Drag the panel's left edge. Tracked on the window rather than the grip so
   *  the gesture survives the pointer outrunning a 7px target. */
  const grabPanel = useCallback(
    (e: React.PointerEvent) => {
      const startX = e.clientX
      const startW = panelW
      startResize(e, 'col', (ev) => setPanelWidth(startW - (ev.clientX - startX)))
    },
    [panelW, setPanelWidth],
  )

  /**
   * The second view, where it is looking, and what it is holding.
   *
   * Kept per paper, like the seat: a comparison you set up — the method beside
   * the figure it is defined over, or the paper this one says it improves on —
   * is work, and it is the same work tomorrow. `beside` is the expensive half
   * of that setup to rebuild, because it is the half that took a search.
   *
   * The pane's size and which edge it sits on are *not* per paper. How much of
   * the window you will give a second view, and whether you want it under the
   * pages or next to them, are facts about your screen and your habit.
   */
  const compareKey = `workbench.compare.${id}`
  const [compare, setCompare] = useState<CompareAt | null>(null)
  /** The other paper in the pane, or null when the pane is this paper again. */
  const [beside, setBeside] = useState<string | null>(null)
  /** The pane holding this paper's other edition — the Chinese beside the
   *  English, or the reverse — or null. Kept apart from `beside`, which means
   *  another paper and everything that goes with one (swap navigates to it). */
  const [twinEd, setTwinEd] = useState<Edition | null>(null)
  /** Whether the Chinese edition exists, as the translate button last heard. */
  const [zhReady, setZhReady] = useState(false)
  const [side, setSide] = useState<CompareSide>(
    () => (localStorage.getItem('workbench.compare.side') === 'right' ? 'right' : 'below'),
  )
  const [compareH, setCompareH] = useState(() => {
    const saved = Number(localStorage.getItem('workbench.compare.h'))
    return saved > 0 ? clampCompare(saved, 'below') : 320
  })
  const [compareW, setCompareW] = useState(() => {
    const saved = Number(localStorage.getItem('workbench.compare.w'))
    return saved > 0 ? clampCompare(saved, 'right') : Math.round(window.innerWidth * 0.42)
  })
  const compareSeq = useRef(0)
  /** The library search that answers "beside what?", opened from the toolbar. */

  const rememberSide = useCallback((s: CompareSide) => {
    setSide(s)
    try {
      localStorage.setItem('workbench.compare.side', s)
    } catch {
      /* nothing here is worth failing over */
    }
  }, [])

  /**
   * Open the pane on a place in *this* paper, or re-aim it if it is already open.
   *
   * Sending a place to the pane says which document it means, so a pane holding
   * another paper gives that paper up rather than ignoring the send. The other
   * reading — quietly doing nothing because the pane is busy — is worse: the
   * reader ⌥-clicks, nothing moves, and nothing on screen explains why.
   */
  const openCompare = useCallback((page: number, y = 0) => {
    compareSeq.current += 1
    setBeside(null)
    setTwinEd(null)
    setCompare({ page, y, seq: compareSeq.current })
  }, [])

  /** Hold another paper alongside. Beside rather than below, because two papers
   *  are two columns of prose and a letterbox is no place to read one. */
  /* Another paper alongside is now the app's split (desk.ts): the other paper
     as its own full page beside or under this one, the same split any tab,
     note or screen can be held in. "⊟ compare" — this paper twice — is still
     the reader's own pane. */
  /**
   * Every jump from the reader to another paper goes one way: into this
   * window as an ordinary step (back returns here, where you had read to), or
   * — when this paper is pinned, or that one is already open in a window —
   * where the desk says. A plain navigate replaced a pinned paper.
   */
  const goPaper = useCallback((pid: string, at: { page?: number; mark?: string } = {}) => {
    const q = at.mark ? `?mark=${at.mark}` : at.page && at.page > 0 ? `?page=${at.page + 1}` : ''
    openPage(`/paper/${pid}${q}`, 'Paper', navigate)
  }, [navigate])
  /** A note from here opens beside the paper, not instead of it. */
  const goNote = useCallback((nid: string, title = 'Note') => openSplit(`/note/${nid}`, title), [])

  const openBeside = useCallback((pid: string, page = 0, _y = 0) => {
    void _y
    /* Two papers held together is one of the strongest depth signals the app
       can observe — nobody does it by accident. */
    track('compare', { paper_id: id, surface: 'reader', object_type: 'paper', object_id: pid })
    void api.paper(pid).then((p) => p.title).catch(() => 'Paper')
      .then((title) => openSplit(`/paper/${pid}${page > 0 ? `?page=${page + 1}` : ''}`, title))
  }, [id])

  /**
   * How wide the beside pane may be, given everything else on the row.
   *
   * The contents rail and the inspector already do this arithmetic between
   * them, and the whole point of it is that the pages keep PAGE_MIN whatever
   * else is open. A third column that did not join in would quietly take that
   * guarantee back — and it would take it back from the one thing on the screen
   * that must never end up in a gutter, which is the paper being read.
   */
  const clampBesideW = useCallback(
    (w: number) => {
      const row = (readerRef.current?.clientWidth || window.innerWidth) - panelW - (tocOpen ? tocW : 0)
      return Math.min(clampCompare(w, 'right'), Math.max(COMPARE_MIN_W, row - PAGE_MIN))
    },
    [panelW, tocOpen, tocW],
  )

  const setCompareSize = useCallback((n: number) => {
    const next = side === 'right' ? clampBesideW(n) : clampCompare(n, 'below')
    if (side === 'right') setCompareW(next)
    else setCompareH(next)
    try {
      localStorage.setItem(side === 'right' ? 'workbench.compare.w' : 'workbench.compare.h', String(next))
    } catch {
      /* a remembered pane size is not worth failing over */
    }
  }, [clampBesideW, side])

  /** The stored width was agreed with a different set of rails — a narrower
   *  window, the contents closed, the panel dragged in — so it is re-checked
   *  here and whenever any of them moves. Not written back: a window made
   *  briefly narrow should not cost you the width you chose. */
  useLayoutEffect(() => {
    const el = readerRef.current
    if (!el) return
    const fit = () => setCompareW((w) => clampBesideW(w))
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [clampBesideW])

  const [guide, setGuide] = useState<Guide | null>(null)
  /** Whether the stored guide has been asked for yet on this paper — without
   *  it, "there is no guide" and "the guide has not arrived" look the same, and
   *  the watcher below cannot tell a missing read from a slow request. */
  const [guideLoaded, setGuideLoaded] = useState(false)
  const [guiding, setGuiding] = useState(false)
  // Remembered: which model you want reading for you is a standing preference,
  // not a per-paper one.
  // "provider::model" — one string so the picker stays a plain <select>, split
  // at the edge where the request is made.
  const [aiChoice, setAiChoice] = useState(() => {
    try {
      return localStorage.getItem('workbench.ai.choice') ?? ''
    } catch {
      return ''
    }
  })
  const chooseProvider = useCallback((key: string) => {
    setAiChoice(key)
    try {
      localStorage.setItem('workbench.ai.choice', key)
    } catch {
      /* nothing here is worth failing over */
    }
  }, [])
  const [aiProvider, aiModel] = useMemo(() => {
    const i = aiChoice.indexOf('::')
    return i < 0 ? [aiChoice, ''] : [aiChoice.slice(0, i), aiChoice.slice(i + 2)]
  }, [aiChoice])

  /**
   * What each local server is actually serving.
   *
   * A provider is not a choice of model — one box commonly hosts several, and
   * which one answers is the whole decision. Asked once per server, since it is
   * a cheap call and the answer changes only when something is pulled.
   */
  const [localModels, setLocalModels] = useState<Record<string, string[]>>({})
  /** ...and which of them can be shown a picture. Not guessable from the name
   *  by anyone who has not memorised the model zoo, so the server says. */
  const [localVision, setLocalVision] = useState<Record<string, string[]>>({})
  useEffect(() => {
    let alive = true
    for (const [name, cfg] of Object.entries(config?.providers ?? {})) {
      if (!(cfg as { local?: boolean }).local) continue
      api
        .providerModels(name)
        .then((r) => {
          if (!alive) return
          setLocalModels((cur) => ({ ...cur, [name]: r.models }))
          setLocalVision((cur) => ({ ...cur, [name]: r.vision ?? [] }))
        })
        .catch(() => {})
    }
    return () => {
      alive = false
    }
  }, [config])
  const [concepts, setConcepts] = useState<ConceptEntry[]>([])
  const [showBeacons, setShowBeacons] = useState(true)
  /**
   * Where the conversation sits.
   *
   * In the panel by default. Floating was the original arrangement and it was
   * wrong in the ordinary case: something consulted as often as your own
   * highlights should not have to be summoned, should not cover the page while
   * it is up, and should not have to be dismissed to get the page back. As a
   * tab it is simply always there, in a column already the right shape for
   * reading prose and already draggable when it is not wide enough.
   *
   * It can still be detached, for the one arrangement a single column cannot
   * hold: the guide and the answer side by side. Remembered per machine —
   * that is a fact about the desk, not about the paper.
   */
  const [askDock, setAskDock] = useState<AskDock>(() =>
    localStorage.getItem('workbench.ask.dock') === 'float' ? 'float' : 'panel',
  )
  /** Only the detached panel opens and closes. The docked one is a tab. */
  const [askOpen, setAskOpen] = useState(false)
  /** Where the docked panel is rendered. Kept mounted behind the other tabs so
   *  an answer goes on arriving while you read your marks. */
  const [askSlot, setAskSlot] = useState<HTMLDivElement | null>(null)
  const [askTurns, setAskTurns] = useState(0)
  /** Where ⌘J puts you back, the same courtesy find already does. */
  const beforeAsk = useRef<TabKey>('guide')
  /** The place resumed to, shown briefly so the reader knows why they are not
   *  at the top and can decline. The line as well as the page, because the
   *  banner is also the way back to it. */
  const [resumed, setResumed] = useState<{ page: number; y: number } | null>(null)
  /**
   * A question to send on arrival, numbered.
   *
   * The panel no longer unmounts between questions, so asking about the same
   * passage twice — ask, read, ask again — has to be two events rather than one
   * unchanged prop the panel cannot tell apart.
   */
  const askSeq = useRef(0)
  const [askSeed, setAskSeed] = useState<{ text: string; images?: AskImage[]; n: number } | null>(
    null,
  )

  /** The conversation is the tab in front — so the panel's own body stands
   *  down and lets it have the column. */
  const askInPanel = askDock === 'panel' && tab === 'ask'
  /** Whether the reader can actually see the conversation right now. */
  const askShowing = askDock === 'panel' ? askInPanel : askOpen

  /** Bring the conversation into view wherever it lives, optionally with a
   *  question already on its way. */
  const openAsk = useCallback(
    (text?: string, images?: AskImage[]) => {
      setAskSeed(
        text || images?.length ? { text: text ?? '', images, n: ++askSeq.current } : null,
      )
      if (askDock !== 'panel') {
        setAskOpen(true)
        return
      }
      if (tab !== 'ask') beforeAsk.current = tab
      setTab('ask')
    },
    [askDock, tab],
  )

  /** ⌘J both ways: a tab you can step off again, or a panel you can dismiss. */
  const toggleAsk = useCallback(() => {
    setAskSeed(null)
    if (askDock !== 'panel') {
      setAskOpen((v) => !v)
      return
    }
    if (tab === 'ask') setTab(beforeAsk.current)
    else {
      beforeAsk.current = tab
      setTab('ask')
    }
  }, [askDock, tab])

  /** ⌘J from anywhere in the reader — the pages, the panel, the middle of a
   *  comment or a note. Taken before any box sees it: several of them stop
   *  their keys from reaching the window, and the Ask shortcut is the one key
   *  that should work wherever the cursor is. */
  const toggleAskRef = useRef(toggleAsk)
  toggleAskRef.current = toggleAsk
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return
      if (textOwnsChord(e)) return
      e.preventDefault()
      e.stopPropagation()
      toggleAskRef.current()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  /** Move it without interrupting it. The panel is the same component on both
   *  sides of this, so an answer mid-sentence keeps arriving. */
  const dockAsk = useCallback(
    (d: AskDock) => {
      setAskDock(d)
      try {
        localStorage.setItem('workbench.ask.dock', d)
      } catch {
        /* private mode — it still works, it just forgets where it was */
      }
      if (d === 'float') {
        setAskOpen(true)
        // The tab it was under goes with it, so something else has to be
        // selected or the column is left showing nothing at all.
        if (tab === 'ask') setTab(beforeAsk.current)
        return
      }
      setAskOpen(false)
      if (tab !== 'ask') beforeAsk.current = tab
      setTab('ask')
    },
    [tab],
  )

  const [links, setLinks] = useState<DocLink[]>([])
  const [showLinks, setShowLinks] = useState(false)
  const [backStack, setBackStack] = useState<Spot[]>([])
  const [fwdStack, setFwdStack] = useState<Spot[]>([])

  const [recallTags, setRecallTags] = useState<string[]>([])
  const [recallMode, setRecallMode] = useState<'any' | 'all'>('any')
  const [recallScope, setRecallScope] = useState<'paper' | 'library'>('paper')
  const [recall, setRecall] = useState<RecallResult | null>(null)
  const [recalling, setRecalling] = useState(false)

  // The stack is tracked as state, not just a ref: it does not exist on the
  // first render (the view is still a spinner while the PDF loads), and effects
  // keyed only on a ref would attach their listeners to nothing and never
  // retry. Every listener below therefore waits for the node itself.
  const [stackEl, setStackEl] = useState<HTMLDivElement | null>(null)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const setStack = useCallback((el: HTMLDivElement | null) => {
    stackRef.current = el
    setStackEl(el)
  }, [])
  const searchRef = useRef<HTMLInputElement>(null)
  /** The map, reached imperatively. Everything about it that moves with the
   *  scroll moves through here rather than through props — see `MinimapHandle`
   *  for why a hundred pages depend on that. */
  const miniRef = useRef<MinimapHandle>(null)

  const inRecall = recallTags.length > 0

  // ---- load ---------------------------------------------------------------

  useEffect(() => {
    let alive = true
    setPaper(null)
    setDoc(null)
    setPdf(null)
    setActiveMark(null)
    setFocusTags([])
    setErr('')
    setLookingForPdf(false)
    // A paper added by title or DOI often has no file yet. Opening it goes and
    // looks for a free copy first — the same as double-clicking it in the
    // Library — rather than asking pdf.js for a file that is not there.
    let task: { cancel: () => void } | null = null
    // Asked for together, not one after another: the record, the page boxes
    // and the PDF. Most papers have their PDF, so it is opened at once (from
    // the cache when the paper was open lately) and thrown away only if the
    // record says there is none yet.
    const early = loadPdf(api.pdfUrl(id))
    const earlyDoc = api.doc(id).catch(() => null)
    api
      .paper(id)
      .then(async (first) => {
        if (!alive) return
        if (first.has_pdf) {
          task = early
          const d = await earlyDoc
          if (!alive) return
          setPaper(first)
          if (d) setDoc(d)
          else setDoc(await api.doc(id))
          early.promise.then((pdfDoc) => alive && setPdf(pdfDoc)).catch((e: Error) => alive && setErr(e.message))
          return
        }
        early.cancel()
        dropPdf(api.pdfUrl(id))
        setPaper(first)
        setLookingForPdf(true)
        try {
          await api.fetchPdf(id)
        } catch (e) {
          if (alive) setErr(`There is no PDF of this paper yet, and no free copy was found (${(e as Error).message}).`)
          return
        } finally {
          if (alive) setLookingForPdf(false)
        }
        if (!alive) return
        const [p, d] = await Promise.all([api.paper(id), api.doc(id)])
        if (!alive) return
        setPaper(p)
        setDoc(d)
        const t = loadPdf(api.pdfUrl(id))
        task = t
        t.promise.then((pdfDoc) => alive && setPdf(pdfDoc)).catch((e: Error) => alive && setErr(e.message))
      })
      .catch((e: Error) => alive && setErr(e.message))

    setGuide(null)
    setGuideLoaded(false)
    landedRead.current = ''
    setAskOpen(false)
    // The docked panel stays put across papers — it is a tab, and you are still
    // in it — but a question aimed at the paper you just left is not carried in.
    setAskSeed(null)
    setResumed(null)
    api
      .guide(id)
      .then((g) => alive && setGuide(g))
      .catch(() => {})
      .finally(() => alive && setGuideLoaded(true))
    // Project-wide, so a chunk in this paper can say where else it has come up.
    api.concepts(projectId).then((r) => alive && setConcepts(r.concepts)).catch(() => {})

    setLinks([])
    setBackStack([])
    setFwdStack([])
    api.docLinks(id).then((r) => alive && setLinks(r.links)).catch(() => {})

    return () => {
      alive = false
      early.cancel()   // lets go of it once, whether or not it became `task`
      task?.cancel()
    }
  }, [id, edition])

  // Scoped to this paper so each tag reports both numbers: what it holds across
  // the library, and how much of that came from the paper in front of you.
  const refreshTags = useCallback(() => {
    api.markTags(id).then((r) => setTags(r.tags)).catch(() => {})
  }, [id])
  useEffect(refreshTags, [refreshTags, id])

  /**
   * Ask again, once the tagging has stopped.
   *
   * The tag list is a reference — what each tag holds across the library, and
   * the suggestions in the bubble — so a beat of lag in it is invisible, while
   * a round trip per keystroke is a round trip per keystroke. Typing two tags
   * onto a mark, or undoing a group that touched a dozen, asks once.
   *
   * Only the paths that can actually move a count call it. A mark is born
   * untagged, so making one changes nothing here and used to pay for a request
   * anyway — on every highlight, every stroke, every pin.
   */
  const tagsTimer = useRef<number | undefined>(undefined)
  const bumpTags = useCallback(() => {
    window.clearTimeout(tagsTimer.current)
    tagsTimer.current = window.setTimeout(refreshTags, TAGS_SETTLE_MS)
  }, [refreshTags])
  useEffect(() => () => window.clearTimeout(tagsTimer.current), [])

  // ---- marking ------------------------------------------------------------

  /**
   * This paper's marks, the writes that change them, and the undo stack over
   * those writes.
   *
   * All of it now lives in {@link useMarking}, because the compare pane needs
   * the identical machinery and a second implementation of optimistic writes
   * with an undo stack would be a second copy of the same bugs. When the pane
   * is holding *this* paper it is handed this very instance — one list, one
   * stack, one server — and only the pen and the open bubble stay behind with
   * this window, which is what makes the two of them independent hands on one
   * document.
   */
  const marking = useMarking(id, { load: true, onTagsChanged: bumpTags, edition })
  const { marks, setMarks, patch: patchMark, erase: onErase, undo, redo, canUndo, canRedo } = marking
  const marksRef = useRef(marks)
  marksRef.current = marks
  // The abstract's claims and challenges as the AI read pinned them, in
  // reading order: what a verdict answers.
  /** Your take, stamped on the cover page; a click opens it in the Guide. */
  const paperKey = paper?.id ?? ''
  const coverStamp = useMemo(() => paperKey
    ? <CoverStamp paperId={paperKey} onOpen={() => { setTab('guide'); setPanelOpen(true) }} />
    : null, [paperKey])
  const abstractClaims = useMemo(() => marks
    // The AI's, and your own you marked as a claim or a challenge — for what it missed.
    // Comparisons (⇄, the AI's or yours) too: your take says what is similar and what differs.
    .filter((m) => (m.role === 'claim' || m.role === 'challenge' || m.role === 'dig') && (m.origin === 'ai' ? !!m.comment : !!(m.comment || m.quote)))
    .sort((a, b) => a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0) || (a.rects[0]?.x ?? 0) - (b.rects[0]?.x ?? 0)),
  [marks])
  const { add: addToPaper, remove: removeFromPaper, settle: settleWrites } = marking

  // Marking a page is reading it: the server moves an unread, planned or paused
  // paper into "reading" when a mark lands, and the state in the toolbar says
  // so too, rather than waiting for the next visit. Only a mark made now counts
  // — opening a paused paper and its old marks loading is not resuming it.
  const ownMarks = marks.filter((m) => m.origin === 'human').length
  const marksSeen = useRef<{ paper: string; n: number } | null>(null)
  useEffect(() => {
    const seen = marksSeen.current
    marksSeen.current = { paper: id, n: ownMarks }
    if (!seen || seen.paper !== id || ownMarks <= seen.n) return
    setPaper((p) => (p && ['unread', 'to_read', 'paused'].includes(p.status) ? { ...p, status: 'reading' } : p))
  }, [id, ownMarks])

  /**
   * Making a mark *here*.
   *
   * The engine writes it; this window opens its bubble on it. Which window that
   * is is deliberately not the engine's business — the pane makes the same call
   * over the same paper, and the bubble opens over the pane's pages instead.
   */
  const addMarks = useCallback(
    async (drafts: MarkDraft[], focus: PopFocus = null, { open = true }: { open?: boolean } = {}) => {
      const first = await addToPaper(drafts)
      if (first) {
        // `open: false` is for a mark whose making should not interrupt the
        // reading it marks — a bookmark, set with one key and seldom named.
        if (open) {
          setActiveMark(first.id)
          setPopFocus(focus)
        }
        /* Recorded here rather than in the engine: the engine also replays
           marks on undo, and a mark restored is not a mark made. */
        track('mark', {
          paper_id: id,
          project_id: projectId,
          surface: 'reader',
          object_type: 'annotation',
          object_id: first.id,
          meta: { page: (first.page ?? 0) + 1, color: first.color, kind: first.kind },
        }, 0, drafts.length)
      }
      return first
    },
    [addToPaper, id, projectId],
  )

  const deleteMarks = useCallback(
    async (ids: string[]) => {
      const gone = await removeFromPaper(ids)
      setActiveMark((a) => (a && ids.includes(a) ? null : a))
      return gone
    },
    [removeFromPaper],
  )

  /** The pen in this window's hand: its own buffer and its own nib, so ink laid
   *  down here and ink laid down in the pane never gather into one mark. */
  const { width: inkWidth, draft: draftInk, onStroke, flush: flushInk } = useInk(addMarks, tool, color, inkScale)

  /** Everything half-done, finished: ink still in the buffer written as a mark,
   *  and every write it and its neighbours started landed. Undo goes through
   *  here, because both halves are ways of holding a mark that the stack does
   *  not know about yet. */
  const settle = useCallback(async () => {
    await flushInk()
    await settleWrites()
  }, [flushInk, settleWrites])

  /**
   * Which window the keyboard is talking to.
   *
   * The one piece of marking state the two windows have to agree on: a
   * keystroke has to go somewhere, and the same mark must not have its bubble
   * open in both places at once. It follows the pointer, because that is where
   * the answer already is — the window you last touched is the window you are
   * working in.
   */
  const [hand, setHand] = useState<Hand>('main')


  /**
   * The guided read lands on its own, whoever set it off.
   *
   * A read is a background job, so the panel cannot await it — and it must not
   * be watched on a timer of its own either: the reader can reload the page,
   * leave the paper and come back, or have started the read from the CLI, and a
   * watcher that lives and dies with one click misses all three. The job queue
   * is already polled for the activity light, so the guide job for this paper is
   * watched there instead. The spinner follows the job, and the guide is fetched
   * the moment the job reports it written.
   *
   * Which read is on screen is settled by the clock, because the presence of a
   * guide settles nothing. A re-read leaves the old story and the old beacons
   * standing until the new ones are written, so the API asked a second after the
   * button truthfully hands back the guide being replaced — and taking that for
   * the answer was the bug: the panel called the read finished, stopped
   * watching, and the read you actually asked for appeared only on a reload.
   */
  const jobs = useStore((s) => s.jobs)
  const guideJob = useMemo(
    () => jobs.find((j) => j.kind === 'guide' && j.paper_id === id) ?? null,
    [jobs, id],
  )
  // A read held for off-peak hours is not under way: the panel offers to read
  // it now rather than spinning until the hold ends.
  const guideJobBusy =
    (guideJob?.status === 'queued' && !guideJob.run_after) || guideJob?.status === 'running'

  /** Whichever read the page is already showing. Held so a landed read is not
   *  landed twice, and so clearing a guide does not read as one going missing
   *  and get fetched straight back. */
  const landedRead = useRef('')

  const landGuide = useCallback(async () => {
    const g = await api.guide(id).catch(() => null)
    if (!g) return
    setGuide(g)
    setMarks((m) => [...m.filter((x) => x.origin !== 'ai'), ...g.beacons])
    // The chunk counts move when a guide lands: this paper's ideas have just
    // joined the ones the project shares, or stopped being them.
    api.concepts(projectId).then((r) => setConcepts(r.concepts)).catch(() => {})
  }, [id, projectId])

  useEffect(() => {
    if (!guideLoaded || !guideJob) return
    if (guideJobBusy) {
      setGuiding(true)
      return
    }
    // Held, not finished: when it is let go it runs under the same id, and
    // that is the read to land.
    if (guideJob.status === 'queued') return
    // A read that has already been taken in — including the one whose result
    // was on the page before this paper was opened — says nothing new. The
    // spinner is left alone here on purpose: between clicking Re-read and the
    // queue reporting the new job, the last thing it knows about is the read
    // before it, and that must not be read as this one finishing.
    if (guideJob.id === landedRead.current) return
    landedRead.current = guideJob.id
    if (guideJob.status !== 'error' && (guide?.created_at ?? '') < (guideJob.started_at || guideJob.created_at)) {
      // Written before this read began, so this read replaced it.
      void landGuide()
    }
    setGuiding(false)
  }, [guideLoaded, guideJob, guideJobBusy, guide?.created_at, landGuide])

  // A spinner is a promise that something is happening, and nothing the queue
  // loses sight of — a job pushed out of the recent window by a bulk import, an
  // API that went away — is allowed to keep one turning. Only the spinner is
  // given up on: the watcher above stays armed, so a read that lands long after
  // still lands.
  useEffect(() => {
    if (!guiding) return
    const stop = window.setTimeout(() => setGuiding(false), 15 * 60_000)
    return () => window.clearTimeout(stop)
  }, [guiding])

  /** What was asked for with nothing changed: asking for it again means it. */
  const [sameGuide, setSameGuide] = useState('')
  const guideAsk = `${id}|${aiProvider}|${aiModel}`

  const runGuide = useCallback(async () => {
    // A held read asked for again is let go now: that is what asking means.
    const held = useStore.getState().jobs.some((j) => j.kind === 'guide' && j.paper_id === id && j.status === 'queued' && j.run_after)
    const when = held ? 'now' : await whenToRun('AI read of this paper')
    if (!when) return
    setGuiding(true)
    const r = await withToast(
      api.makeGuide(id, { provider: aiProvider, model: aiModel, background: true, again: sameGuide === guideAsk,
        offpeak: when === 'offpeak' }),
    )
    setSameGuide(r?.unchanged ? guideAsk : '')
    if (r?.held_until) {
      setGuiding(false)
      useStore.getState().toast('AI read scheduled for off-peak hours — see the inbox', 'ok')
      void useStore.getState().refreshJobs()
    } else if (r?.unchanged) {
      setGuiding(false)
      useStore.getState().toast(`Nothing has changed since ${r.model || 'it'} read it, so it was not asked`, 'ok')
    } else if (!r) setGuiding(false)
    // Read the queue now rather than on its own schedule, so the job just
    // started is the one being watched a moment later.
    else void useStore.getState().refreshJobs()
  }, [aiModel, aiProvider, id, sameGuide, guideAsk])

  /** Just the opening questions, for a guide read before they existed. Lands
   *  through the same watcher as a full read: it is a guide job for this paper. */
  const runAnchors = useCallback(async () => {
    setGuiding(true)
    const r = await withToast(api.makeAnchors(id, { provider: aiProvider, model: aiModel }))
    if (!r) setGuiding(false)
    else void useStore.getState().refreshJobs()
  }, [aiModel, aiProvider, id])

  /** Library papers the abstract notes name — so the Similar list can say so. */
  const namedRefs = useMemo(
    () => new Set((guide?.beacons ?? []).flatMap((b) => (b.refs ?? []).map((r) => r.paper_id)).filter(Boolean)),
    [guide],
  )

  /** This paper through the reader's anchors. Lands through the guide watcher. */
  const runAnchorView = useCallback(async () => {
    setGuiding(true)
    const r = await withToast(api.anchorView(id, { provider: aiProvider, model: aiModel }))
    if (!r) setGuiding(false)
    else void useStore.getState().refreshJobs()
  }, [aiModel, aiProvider, id])

  const clearGuide = useCallback(async () => {
    await withToast(api.dropGuide(id), 'Guide cleared')
    setGuide(null)
    setMarks((m) => m.filter((x) => x.origin !== 'ai'))
  }, [id])

  // ---- text selection -----------------------------------------------------

  /**
   * Turn the selection into the start of a thought.
   *
   * The quote is seeded into the body as a blockquote rather than kept in the
   * anchor, because it is context for later rather than the content: what goes
   * under it is yours, and having the passage above it while you write is the
   * difference between reconstructing the idea and remembering where it was.
   *
   * The anchor is `prompted_by` and not `about` on purpose. Most thoughts that
   * arrive while reading are not *about* the paper — the paper is merely where
   * they happened, and saying so keeps the honest ones honest.
   */
  const startThought = useCallback(() => {
    const read = stackEl ? readSelection(stackEl) : null
    const quote = (read?.text ?? sel?.text ?? '').trim()
    const page = (read?.pages[0]?.page ?? sel?.pages[0]?.page ?? 0) + 1
    setThinking({
      body: quote ? `> ${quote.replace(/\s+/g, ' ').slice(0, 900)}\n\n` : '',
      anchor: {
        target_kind: 'paper',
        target_id: id,
        label: paper?.title ?? '',
        relation: 'prompted_by',
        why: quote ? `p${page}` : '',
      },
    })
    setSel(null)
    window.getSelection()?.removeAllRanges()
  }, [stackEl, sel, id, paper])

  const markSelection = useCallback(
    async (pages: PageSelection[], kind: MarkKind, focus: PopFocus = null) => {
      window.getSelection()?.removeAllRanges()
      setSel(null)
      await addMarks(
        pages.map((p) => ({ page: p.page, kind, rects: p.rects, color, quote: p.quote })),
        focus,
      )
    },
    [addMarks, color],
  )

  /** The paper's own tags (not a mark's), shown at once and then re-read, so
   *  the spelling the library already uses for a tag is the one on screen. */
  const savePaperTags = useCallback(
    async (next: string[]) => {
      setPaper((p) => (p ? { ...p, tags: next } : p))
      await withToast(api.patchPaper(id, { tags: next }))
      await api.paper(id).then(setPaper).catch(() => {})
    },
    [id],
  )

  /** Label a passage straight from the selection — claim, challenge,
   *  compare, example — in the label's colour, the bubble open on its note. */
  const roleFromSelection = useCallback(
    async (pages: PageSelection[], role: 'claim' | 'challenge' | 'dig' | 'example') => {
      const hue = ({ claim: 'yellow', challenge: 'magenta', dig: 'cyan', example: 'green' } as const)[role]
      window.getSelection()?.removeAllRanges()
      setSel(null)
      await addMarks(
        pages.map((p) => ({ page: p.page, kind: 'highlight' as MarkKind, rects: p.rects, color: hue as HighlightColor, quote: p.quote, role })),
        'note',
      )
    },
    [addMarks],
  )

  /** Make the selected words a concept of your own: a violet highlight tagged
   *  `concept:<the words>`, which the concept map gathers from every paper.
   *  The bubble opens on the note, for what the concept is in your words. */
  const conceptFromSelection = useCallback(
    async (pages: PageSelection[], text: string) => {
      const name = text.replace(/\s+/g, ' ').replace(/[.,;:]+$/, '').trim().slice(0, 120)
      if (!name) return
      window.getSelection()?.removeAllRanges()
      setSel(null)
      await addMarks(
        pages.map((p) => ({ page: p.page, kind: 'highlight' as MarkKind, rects: p.rects, color: 'violet' as HighlightColor,
          quote: p.quote, tags: [`concept:${name}`] })),
        'note',
      )
    },
    [addMarks],
  )

  /** It gave you an idea: mark the passage in the intuition's orange, then
   *  send the mark — so the words stay highlighted in the paper and the idea
   *  and the passage point at each other. */
  const ideaFromSelection = useCallback(
    async (pages: PageSelection[]) => {
      window.getSelection()?.removeAllRanges()
      setSel(null)
      const first = await addMarks(
        pages.map((p) => ({ page: p.page, kind: 'highlight' as MarkKind, rects: p.rects, color: 'orange' as HighlightColor, quote: p.quote })),
        null,
        { open: false },
      )
      const quote = pages.map((p) => p.quote).join(' ').slice(0, 2000)
      // The mark is drawn at once but saved in the background. Wait for the
      // save, or the server cannot tie a mark it does not have yet to the idea
      // — and the next note written on it would come back without the tie,
      // turning the ✦ Idea back into a plain comment.
      if (first) await settleWrites()
      const r = first
        ? await sendToBank({ paper_id: id, mark_id: first.id, quote })
        : await sendToBank({ paper_id: id, quote, page: pages[0]?.page ?? 0 })
      if (first && r) {
        // Saved, not only shown: the server ties it too, and this makes sure.
        const m = marksRef.current.find((x) => x.id === first.id)
        const ref = { title: r.idea.title, paper_id: '', idea_id: r.idea.id, project_key: r.project.key }
        patchMark(first.id, {
          tags: [...(m?.tags ?? []).filter((t) => t !== 'idea'), 'idea'],
          refs: [...(m?.refs ?? []).filter((x) => x.idea_id !== r.idea.id), ref],
        }, { quiet: true })
      }
    },
    [addMarks, id, patchMark, settleWrites],
  )

  useEffect(() => {
    const stack = stackEl
    if (!stack || inRecall) return

    const settle = () => {
      const read = readSelection(stack)
      if (!read) {
        setSel(null)
        return
      }
      const direct = TEXT_TOOL_KIND[tool]
      if (direct) markSelection(read.pages, direct)
      else setSel(read)
    }

    const onUp = () => window.setTimeout(settle, 0)

    /**
     * A finger never sends `mouseup`.
     *
     * Selecting text by touch is a long-press followed by dragging two
     * handles, and iOS synthesises mouse events only for what it can read as a
     * plain tap — so a selection made with a finger used to end with the
     * passage highlighted by the system and nothing at all offered by the
     * workbench. Which made marking, on a tablet, impossible.
     *
     * There is no "the drag ended" event for those handles either. What there
     * is, is `selectionchange` firing on every adjustment and then stopping,
     * so a selection is taken as finished once it has been still for a moment.
     * The wait is long enough not to fire between two handle nudges and short
     * enough to feel like a consequence of letting go.
     *
     * Only when the last thing to touch the page was a touch. With a mouse
     * `mouseup` is exact, arrives sooner, and does not need a timer.
     */
    let idle = 0
    let closing = 0
    let byTouch = false
    const onPointerDown = (e: PointerEvent) => {
      byTouch = e.pointerType === 'touch' || e.pointerType === 'pen'
    }

    /*
     * The collapse is not acted on at once, because on iOS the tap that
     * presses a pen in the selection bar collapses the selection *first* —
     * the order is pointerdown, selectionchange, pointerup, click. Clearing
     * here takes the bar out of the document before the click it was pressed
     * for has been dispatched, and the highlight is simply never made.
     *
     * A quarter-second is longer than any tap and shorter than a dismissal
     * anyone will notice, and a press on the bar cancels it outright.
     */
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
      idle = window.setTimeout(settle, 360)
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
  }, [tool, inRecall, markSelection, stackEl])

  // ---- zoom ---------------------------------------------------------------

  const widest = useMemo(() => Math.max(1, ...(doc?.pages ?? []).map((p) => p.w)), [doc])

  /** Machine marks are a separate reading of the paper, and every count, list
   *  and filter that means "what did *I* mark" runs off this one. */
  const humanMarks = useMemo(() => marks.filter((m) => m.origin !== 'ai'), [marks])
  /** The places you meant to come back to, in reading order — the order the
   *  rail lists them in and `[` / `]` step through them. */
  const bookmarks = useMemo(
    () =>
      humanMarks
        .filter((m) => m.kind === 'bookmark')
        .sort((a, b) => a.page - b.page || markBox(a).y - markBox(b).y),
    [humanMarks],
  )

  // Everything the pages are handed is bucketed by page once — see
  // `usePageBuckets` for why doing it per page instead costs the whole stack.
  /** What is actually drawn on the pages right now. Named once rather than
   *  chosen twice: the map is a map *of the pages*, so hiding the beacons has
   *  to take them out of the strip too — and picking one of two arrays that are
   *  each already stable keeps both consumers off the re-render treadmill. */
  const shownMarks = showBeacons ? marks : humanMarks

  const linksByPage = usePageBuckets(links)
  const marksByPage = usePageBuckets(shownMarks)
  const hitsByPage = usePageBuckets(hits)

  /** The zoom the pages are laid out at right now, readable from a callback
   *  that must not be rebuilt — and its observer re-subscribed — every time it
   *  changes. */
  const zoomRef = useRef(zoom)
  useLayoutEffect(() => {
    zoomRef.current = zoom
  }, [zoom])

  /**
   * Fit the pages to the column, keeping the reader where they were.
   *
   * The keeping is the part that took a bug to notice. Fit-to-width is the
   * default, so dragging the window's edge — or the contents rail, or the
   * panel — re-zooms every page, and `scrollTop` is a number of pixels
   * measured against the heights the pages *used* to have. Widen the window a
   * little and the paper scrolls itself: you were on page 12, you let go of the
   * mouse, and you are on page 9. Nothing was scrolled, which is exactly why it
   * reads as the app losing your place rather than as a consequence.
   *
   * So the page under the reading line is read off first and handed to the same
   * pending-restore the seat and the back stack use. It lands in the layout
   * effect below, once the new heights exist — the one moment when both the
   * intent and the new geometry are known.
   */
  const fit = useCallback(() => {
    const el = stackRef.current
    if (!el || !doc) return
    const next = clampZoom((el.clientWidth - 96) / widest)
    // Nothing is about to move, so nothing needs holding — and an aim left
    // behind here would fire against the *next* zoom, dragging the reader back
    // to a place they have long since scrolled away from.
    if (next === zoomRef.current) return
    // An opening restore, or a jump already in flight, is a better answer to
    // "where should this land" than the scroll position it is still on its way
    // to. Those get to keep the wheel.
    if (!restoring() && !pendingRestore.current) pendingRestore.current = spotAt(el)
    setZoom(next)
  }, [doc, widest])

  useEffect(() => {
    if (!fitWidth || !stackEl) return
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(stackEl)
    return () => ro.disconnect()
  }, [fit, fitWidth, stackEl])

  /** Keep the point under the cursor fixed while the page grows around it. */
  const pendingAnchor = useRef<{ px: number; py: number; cx: number; cy: number; k: number } | null>(null)

  const zoomBy = useCallback((factor: number, at?: { x: number; y: number }) => {
    setFitWidth(false)
    setZoom((z) => {
      const next = clampZoom(z * factor)
      const el = stackRef.current
      if (el && at && next !== z) {
        const box = el.getBoundingClientRect()
        pendingAnchor.current = {
          px: el.scrollLeft + (at.x - box.left),
          py: el.scrollTop + (at.y - box.top),
          cx: at.x - box.left,
          cy: at.y - box.top,
          k: next / z,
        }
      }
      return next
    })
  }, [])

  useLayoutEffect(() => {
    const a = pendingAnchor.current
    const el = stackRef.current
    pendingAnchor.current = null
    if (!a || !el) return
    el.scrollLeft = a.px * a.k - a.cx
    el.scrollTop = a.py * a.k - a.cy
  }, [zoom])

  /**
   * Double-tap: out to the whole page, in to twice the width, at the point
   * tapped.
   *
   * The gesture is free because the page stack refuses the browser's own
   * double-tap zoom — it has to, or a pinch would magnify a bitmap of the
   * interface instead of re-rendering the document. Refusing it and putting
   * nothing back would be worse than leaving it alone, so this puts back the
   * version that knows what a page is: fitted, or close enough to read the
   * caption under a figure.
   */
  useEffect(() => {
    if (!stackEl) return
    let when = 0
    let x = 0
    let y = 0

    const tap = (e: PointerEvent) => {
      // A pen is down: this is a stroke landing, not a gesture.
      if (e.pointerType !== 'touch' || grabsPointer(tool)) return
      const close = Math.hypot(e.clientX - x, e.clientY - y) < 30
      if (e.timeStamp - when < 320 && close) {
        when = 0
        if (fitWidth) zoomBy(2, { x: e.clientX, y: e.clientY })
        else setFitWidth(true)
        return
      }
      when = e.timeStamp
      x = e.clientX
      y = e.clientY
    }

    stackEl.addEventListener('pointerup', tap)
    return () => stackEl.removeEventListener('pointerup', tap)
  }, [stackEl, tool, fitWidth, zoomBy])

  /**
   * Pinch.
   *
   * Safari reports a pinch as one gesture with a running `scale`, which is the
   * event worth using: two-finger tracking done by hand has to guess at which
   * touch belongs to which pointer, and gets it wrong the moment a third
   * finger rests on the screen — which, holding a tablet, it does.
   *
   * The default has to be refused or the browser zooms the *viewport*: the
   * page gets bigger by being drawn bigger, the toolbar goes with it, and the
   * text is a blurred bitmap. Zooming the document instead re-renders the PDF
   * at the new scale, so a figure pinched open is sharp — which is the whole
   * reason to do this on a tablet at all.
   */
  useEffect(() => {
    if (!stackEl) return
    let last = 1

    const start = (e: Event) => {
      e.preventDefault()
      last = 1
    }
    const change = (e: Event) => {
      e.preventDefault()
      const g = e as GestureEvent
      if (!g.scale) return
      const factor = g.scale / last
      last = g.scale
      // Under a percent either way is a hand resting, not a pinch; acting on
      // it makes the page shiver while a passage is being read.
      if (Math.abs(factor - 1) < 0.01) return
      zoomBy(factor, { x: g.clientX, y: g.clientY })
    }

    stackEl.addEventListener('gesturestart', start)
    stackEl.addEventListener('gesturechange', change)
    stackEl.addEventListener('gestureend', start)
    return () => {
      stackEl.removeEventListener('gesturestart', start)
      stackEl.removeEventListener('gesturechange', change)
      stackEl.removeEventListener('gestureend', start)
    }
  }, [stackEl, zoomBy])

  useEffect(() => {
    if (!stackEl) return
    // Registered by hand: React's wheel listener is passive, and a passive
    // handler cannot stop the browser from zooming the whole page instead.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomBy(Math.exp(-e.deltaY / 380), { x: e.clientX, y: e.clientY })
    }
    stackEl.addEventListener('wheel', onWheel, { passive: false })
    return () => stackEl.removeEventListener('wheel', onWheel)
  }, [zoomBy, stackEl])

  // ---- find ---------------------------------------------------------------

  // Clearing the search closes the mode; staying on an empty Find panel is a
  // dead end you then have to navigate out of by hand.
  //
  // Keyed on the query going from something to nothing, not on it being empty:
  // ⌘F opens the panel with an empty box, and "is empty" would bounce straight
  // back out of the mode the keystroke just asked for.
  const lastQuery = useRef('')
  useEffect(() => {
    const had = lastQuery.current.trim()
    lastQuery.current = q
    if (had && !q.trim() && tab === 'find') setTab(beforeFind.current)
  }, [q, tab])

  const dq = useDebounced(q, 260)
  useEffect(() => {
    const needle = dq.trim()
    setHitIndex(-1)
    if (needle.length < 2) {
      setHits([])
      setTruncated(false)
      return
    }
    let alive = true
    setFinding(true)
    api
      .searchDoc(id, needle)
      .then((r) => {
        if (!alive) return
        setHits(r.hits)
        setTruncated(r.truncated)
      })
      .catch(() => alive && setHits([]))
      .finally(() => alive && setFinding(false))
    return () => {
      alive = false
    }
  }, [dq, id])

  const scrollToPage = useCallback((page: number, y = 0, offset = 120) => {
    const el = stackRef.current
    const target = el?.querySelector<HTMLElement>(`[data-page="${page}"]`)
    if (!el || !target) return
    el.scrollTo({ top: target.offsetTop + y * target.offsetHeight - offset, behavior: 'smooth' })
  }, [])

  /**
   * Where a paper was last left, kept locally per paper.
   *
   * Reopening at page one is a small tax charged every single time: you know
   * roughly where you were, so you scroll, overshoot, and re-find the paragraph.
   * Papers are read over days, and the position is the cheapest possible thing
   * to remember. Local rather than server-side deliberately — it is a property
   * of this machine's reading session, not of the paper.
   */
  const seatKey = `workbench.seat.${id}`

  /**
   * When the opening restore stops being in charge.
   *
   * A deadline rather than a flag, deliberately. Two things have to happen in
   * this window — the restore must keep re-applying as fit-to-width settles the
   * zoom underneath it, and the seat must not be overwritten by the intermediate
   * scroll positions the restore itself produces — and a boolean that some path
   * forgets to clear leaves the reader unable to save their place at all. A
   * timestamp expires on its own.
   */
  const restoreUntil = useRef(0)
  const restoring = () => Date.now() < restoreUntil.current

  /** The place as last read while the pages were on screen. Leaving the paper
   *  (another tab) unmounts the stack before the last save runs, and a stack
   *  no longer in the page reads as scrolled to the top — so the way out
   *  writes this, not a fresh measurement. */
  const lastSpot = useRef<{ page: number; y: number } | null | 'top'>(null)
  const writeSeat = useCallback((spot: { page: number; y: number } | 'top') => {
    try {
      // Back at the top is a place too: the old seat must not bring you down again.
      if (spot === 'top') localStorage.removeItem(seatKey)
      else localStorage.setItem(seatKey, JSON.stringify({ ...spot, at: new Date().toISOString() }))
    } catch {
      /* storage full or blocked: the place is simply not kept */
    }
  }, [seatKey])
  const takeSeat = useCallback(() => {
    const el = stackRef.current
    if (!el || restoring() || !el.isConnected) return
    const spot = el.scrollTop < 40 ? 'top' : spotAt(el)
    if (!spot) return
    lastSpot.current = spot
    try {
      if (spot === 'top') return localStorage.removeItem(seatKey)
      localStorage.setItem(seatKey, JSON.stringify({ ...spot, at: new Date().toISOString() }))
    } catch {
      /* private mode, or the quota is full — losing a seat is survivable */
    }
  }, [seatKey])

  /**
   * Which page is under the reading line, for the toolbar to show.
   *
   * Read straight out of the scroll handler, throttled by the clock rather than
   * by a frame. It cannot ride the seat's 400ms debounce — the seat is written
   * to disk and can afford to wait, a counter that lags the scroll by half a
   * second reads as broken — and a frame callback is the wrong instrument for a
   * number: it buys an alignment nothing here needs, and stops entirely while
   * the tab is backgrounded, which is exactly when a stale reading is hardest
   * to notice. Every 80ms is a dozen cheap layout reads a second during a
   * scroll, and lag nobody can see.
   *
   * The same PROBE line the seat and the back-stack measure from, so all three
   * agree on which page you are on.
   */
  const [where, setWhere] = useState({ page: 0, y: 0 })
  /** Where the last page key is taking the reader, while it glides there. */
  const pageKeyGoal = useRef<{ page: number; t: number } | null>(null)
  /** In multi-view every window is a reader, and two rows of tools each is
   *  noise: one compact row, the rest behind ✎ tools. */
  const views = useSplit()
  /** A second window on this paper is open (compare). */
  const comparing = !!views?.panes.some((p) => p.path.startsWith(`/paper/${id}`))
  const compact = window.self !== window.top || !!views?.panes.length
  const [toolsOpen, setToolsOpen] = useState(false)
  /** The page thumbnails down the side (N), remembered across papers. */
  const [thumbsOpen, setThumbsOpen] = useState(() => localStorage.getItem('workbench.thumbs') === '1')
  useEffect(() => {
    try {
      localStorage.setItem('workbench.thumbs', thumbsOpen ? '1' : '0')
    } catch {
      /* not kept */
    }
  }, [thumbsOpen])
  const pageAt = useRef(0)
  const trackPage = useCallback((force = false) => {
    const now = Date.now()
    if (!force && now - pageAt.current < 80) return
    pageAt.current = now
    const el = stackRef.current
    if (!el) return
    const spot = spotAt(el)
    if (!spot) return
    // The y half is only wanted for resolving which *section* you are in, so it
    // is rounded hard: a fresh object every frame would re-render the whole
    // reader for a movement no one asked about.
    setWhere((w) => (w.page === spot.page && Math.abs(w.y - spot.y) < 0.02 ? w : spot))
  }, [])

  /* ---- the trace ---------------------------------------------------------
   *
   * What the reader is actually for, from the point of view of anyone later
   * asking why reading is slow. Three signals, and the middle one is the whole
   * reason this view instruments itself rather than leaving it to the shell:
   *
   *   open/revisit  which paper, and whether you have been here before
   *   read          how long on *which page* — the shell can only see "the
   *                 reader", and "forty minutes in the reader" and "forty
   *                 minutes on page 7" are not the same finding
   *   close         the slice banked on the way out
   *
   * `attend` handles the arithmetic, including refusing to count a tab left
   * open on a page nobody is looking at. See `track.ts`.
   */
  useEffect(() => {
    if (!paper) return
    track(seenBefore(id) ? 'revisit' : 'open', {
      paper_id: id,
      project_id: projectId,
      surface: 'reader',
      object_type: 'paper',
      object_id: id,
      meta: { pages: doc?.pages.length ?? 0 },
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paper?.id])

  useEffect(() => {
    if (!paper) return
    attend('read', {
      paper_id: id,
      project_id: projectId,
      surface: 'reader',
      meta: { page: where.page + 1, of: doc?.pages.length ?? 0 },
    })
  }, [id, projectId, paper, where.page, doc?.pages.length])

  /* Leaving the reader banks whatever the last page earned. Without this the
     final page of every session — often the one that mattered — would show as
     nothing at all. */
  useEffect(() => () => release(), [])

  /** Where the reader is right now — a place on a page, or the recall they are
   *  looking at instead of the pages. */
  const currentSpot = useCallback((): Spot | null => {
    if (recallTags.length > 0) {
      return { kind: 'recall', tags: recallTags, mode: recallMode, scope: recallScope }
    }
    const el = stackRef.current
    if (!el) return null
    const spot = spotAt(el)
    return spot ? { kind: 'page', ...spot } : null
  }, [recallMode, recallScope, recallTags])

  /**
   * Open the pane, or put it away.
   *
   * Opened cold it starts where the reader already is rather than at page one:
   * the second view is nearly always wanted a little either side of the
   * argument being read, and page one is the one place it is never wanted.
   */
  /* "This paper twice" is the app's split too now: this paper again, as its
     own page beside this one, at the page you are on. Pressed while it is
     showing this paper, it closes. (The reader's own pane remains only for a
     pane that was already open, and for ⌥-click / the other edition.) */
  const toggleCompare = useCallback(() => {
    if (compare) {
      setCompare(null)
      return
    }
    // C again closes the window holding this paper.
    const mine = splitNow()?.panes.find((p) => p.path.startsWith(`/paper/${id}`))
    if (mine) {
      closePane(mine.id)
      return
    }
    const here = currentSpot()
    const page = here?.kind === 'page' ? here.page : 0
    openSplit(`/paper/${id}?page=${page + 1}`, paper?.title ? `${paper.title} (again)` : 'This paper again', undefined, true)
  }, [compare, currentSpot, id, paper?.title])

  /**
   * Put the pane away, or go looking for a paper to fill it.
   *
   * Distinct from `toggleCompare` because the two questions are different: one
   * is "hold this paper open twice", which needs no answer beyond yes, and the
   * other is "hold it beside *what*", which cannot be guessed. Pressing it when
   * a paper is already alongside means you are done with that comparison.
   */
  const toggleBeside = useCallback(() => {
    if (beside) {
      setBeside(null)
      setCompare(null)
      return
    }
  }, [beside])

  /** Trade places: read the paper that was alongside, and hold this one there.
   *  The pane's paper is the one under the pen, so this is how marking it up
   *  stays one click away rather than a trip through the library. */
  /**
   * The paper's other edition beside it, passage opposite passage.
   *
   * Beside rather than below — two columns of the same prose — and aimed at
   * the place being read, which the pane's link then holds as either scrolls.
   */
  const openTwin = useCallback(
    (ed: Edition, page = 0, y = 0) => {
      compareSeq.current += 1
      setBeside(null)
      setTwinEd(ed)
      rememberSide('right')
      setCompare({ page, y, seq: compareSeq.current })
      track('compare', { paper_id: id, surface: 'reader', object_type: 'edition', object_id: ed || 'original' })
    },
    [id, rememberSide],
  )

  const swapBeside = useCallback(() => {
    if (!beside) return
    const there = beside
    setBeside(null)
    setCompare(null)
    navigate(`/paper/${there}`, { state: { beside: id } })
  }, [beside, id, navigate])

  /**
   * A restore that is waiting for its pages to exist again.
   *
   * Leaving a recall unmounts the whole stack, so the place being restored to
   * is not in the document at the moment the decision is made. Polling for it
   * raced and lost — landing the reader at the top of the paper instead of
   * where they left — so the scroll is deferred to the layout effect below,
   * which runs precisely when the stack is back.
   */
  const pendingRestore = useRef<{ page: number; y: number } | null>(null)

  const landOn = useCallback((page: number, y: number) => {
    const el = stackRef.current
    const target = el?.querySelector<HTMLElement>(`[data-page="${page}"]`)
    if (el && target && target.offsetHeight > 0) {
      // Instant, not smooth: restoring a position should look like it was
      // never lost, not like a journey.
      el.scrollTo({ top: target.offsetTop + y * target.offsetHeight - PROBE, behavior: 'auto' })
      return
    }
    pendingRestore.current = { page, y }
  }, [])

  /**
   * Dragging the map, which is dragging the scrollbar.
   *
   * Straight to a scroll position rather than through `jumpTo`, and nothing is
   * pushed onto the back stack: a scrub passes through fifty places on the way
   * to one, and a history that recorded them all would take fifty presses to
   * undo a single gesture. A scrollbar has never been somewhere you came from.
   *
   * The fraction lands in the *middle* of the viewport, not at its top — the
   * thing being aimed at is the tick under the pointer, and a tick pinned to
   * the top edge of the screen is a tick you then have to scroll to read.
   */
  const scrubTo = useCallback((fraction: number) => {
    const el = stackRef.current
    if (!el) return
    // Touching the map is taking the wheel, exactly as touching the scrollbar
    // is; the opening restore stands down rather than fighting it.
    restoreUntil.current = 0
    pendingRestore.current = null
    const room = Math.max(0, el.scrollHeight - el.clientHeight)
    el.scrollTop = Math.min(room, Math.max(0, fraction * el.scrollHeight - el.clientHeight / 2))
  }, [])

  /**
   * The page the address asked for, as a page index, or -1 for none.
   *
   * `?page=12` is how every cited passage in this app points at itself — the
   * library's sources, and the `[S..]` tags in a gap analysis — and it is the
   * half of a citation that makes it checkable. 1-based in the URL because
   * that is the number printed on the page; 0-based here because that is what
   * the stack's `data-page` counts in, which is also why "none" cannot be 0.
   */
  const askedPage = useMemo(() => {
    const n = Number(new URLSearchParams(search).get('page'))
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) - 1 : -1
  }, [search])
  /** `?mark=<id>`: a link to one of your marks — a note citing it, a concept
   *  that builds on it. The paper opens on that passage with its note open. */
  const askedMark = useMemo(() => new URLSearchParams(search).get('mark') ?? '', [search])
  /** `?find=<text>`: arrived from ⌘F across the workbench — the find box
   *  opens holding it, so the match is lit on the page it landed on. */
  const askedFind = useMemo(() => new URLSearchParams(search).get('find') ?? '', [search])
  useEffect(() => {
    if (askedFind) setQ(askedFind)
  }, [askedFind])

  /**
   * Sit back down where the paper was left.
   *
   * Queued as a pending restore rather than scrolled directly, so it goes
   * through the same path as every other jump and lands once the pages are
   * actually laid out. Only on first opening the paper: a restore that fired
   * again later would fight the reader for the scrollbar.
   */
  const seated = useRef('')
  useEffect(() => {
    // Keyed by edition too: switching to the Chinese pages is a fresh seat,
    // taken at the page the switch asked for.
    if (!doc || seated.current === `${id}|${edition}`) return
    seated.current = `${id}|${edition}`
    // An address that names a page beats the seat, and beats it silently — no
    // "resumed" flag, because you did not resume anything. Arriving from a
    // citation is a decision made a second ago ("show me the claim"), and the
    // page you left off on last week is not an argument against it. Without
    // this the citation delivers the paper and leaves you to find the page,
    // which is the work it was supposed to have done.
    if (askedMark) return  // the mark's own jump, below, takes the reader there
    if (askedPage >= 0) {
      pendingRestore.current = { page: Math.min(askedPage, doc.pages.length - 1), y: 0 }
      restoreUntil.current = Date.now() + 1200
      return
    }
    try {
      const saved = localStorage.getItem(seatKey)
      if (!saved) return
      const spot = JSON.parse(saved) as { page: number; y: number }
      if (typeof spot?.page !== 'number' || (spot.page <= 0 && (spot.y ?? 0) < 0.03)) return
      pendingRestore.current = { page: spot.page, y: spot.y ?? 0 }
      // Held open rather than applied once: the pages mount at the default
      // zoom and fit-to-width resizes them a frame later, so a single scroll
      // lands against page heights that are about to change.
      restoreUntil.current = Date.now() + 1200
      setResumed({ page: spot.page, y: spot.y ?? 0 })
    } catch {
      /* unreadable seat — start at the top, which is the old behaviour */
    }
  }, [askedPage, doc, id, edition, seatKey])

  /**
   * The pane comes back with the paper.
   *
   * Setting up a comparison is work — finding the figure the method is defined
   * over is most of the cost of using it — and papers are read over days. Only
   * the place is stored: the pane re-aims itself on mount exactly as if it had
   * just been asked for.
   */
  const compareLoaded = useRef('')
  useEffect(() => {
    if (!doc || compareLoaded.current === id) return
    compareLoaded.current = id
    // Every path has to decide, because this view is reused across papers
    // rather than remounted: falling through would leave the previous paper's
    // pane on screen, and the effect below would then save its page under this
    // paper's key.
    // An explicit ask beats a remembered one: arriving here from "swap", or
    // from a tag thread's "beside", is a decision made a second ago, and the
    // pane you left set up last week is not an argument against it.
    const asked = (locState as { beside?: string } | null)?.beside
    if (asked && asked !== id) {
      openBeside(asked)
      return
    }
    let want: { page: number; y: number; beside: string | null; twin: Edition | null } | null = null
    try {
      const saved = localStorage.getItem(compareKey)
      const spot = saved ? (JSON.parse(saved) as { page: number; y: number; beside?: string; twin?: Edition | null }) : null
      // `beside` postdates the stored shape, so an older entry simply restores
      // the second view of this paper it always did.
      if (spot && typeof spot.page === 'number') {
        want = { page: spot.page, y: spot.y ?? 0, beside: spot.beside ?? null, twin: spot.twin ?? null }
      }
    } catch {
      /* unreadable — open no pane, which is the state before this existed */
    }
    // A paper once held beside is not reopened by itself: the split is the
    // app's now, and it stays as you left it across papers.
    if (want?.beside) setCompare(null)
    // The other edition comes back with the paper; a second view of this one
    // does not open by itself any more — the split is where two pages live.
    else if (want && want.twin !== null) openTwin(want.twin, want.page, want.y)
    else setCompare(null)
  }, [compareKey, doc, id, locState, openBeside, openCompare, openTwin])

  useEffect(() => {
    if (compareLoaded.current !== id) return
    try {
      if (compare) {
        localStorage.setItem(compareKey, JSON.stringify({ page: compare.page, y: compare.y, beside, twin: twinEd }))
      } else {
        localStorage.removeItem(compareKey)
      }
    } catch {
      /* private mode — the pane simply will not be there next time */
    }
  }, [beside, compare, compareKey, id, twinEd])

  // The pane closed by any route — C, ✕, the compare button — takes the twin
  // with it; and the main view switched to the edition the pane was holding
  // turns the pane to the other one, so the two never show the same.
  useEffect(() => {
    if (!compare) setTwinEd(null)
  }, [compare])
  useEffect(() => {
    if (twinEd !== null && twinEd === edition) setTwinEd(edition === 'zh' ? '' : 'zh')
  }, [edition, twinEd])

  /** Trade editions: the main view takes the one the pane holds, at the same page. */
  const swapTwin = useCallback(() => {
    if (twinEd === null) return
    const to = twinEd
    setTwinEd(edition)
    navigate(`/paper/${id}?${to ? `ed=${to}&` : ''}page=${where.page + 1}`, { replace: true })
  }, [edition, id, navigate, twinEd, where.page])

  // Save on the way out, and as you go: a tab closed without ceremony is the
  // normal way a reading session ends.
  useEffect(() => {
    const el = stackEl
    if (!el) return
    let idle: number | undefined
    const onScroll = () => {
      // Not throttled, unlike the page counter beside it, and it costs nothing
      // to be: the map writes two styles onto one node it already holds, with
      // no state and therefore no render behind it. Throttling it would only
      // buy a thumb that stutters.
      miniRef.current?.sync()
      window.clearTimeout(idle)
      // The throttle above is leading-edge, so the last events of a fast flick
      // are dropped and the counter can settle a page behind. The seat's idle
      // timer is already the "they have stopped" signal — one forced read on
      // the same beat costs nothing and makes the number true at rest.
      idle = window.setTimeout(() => {
        trackPage(true)
        takeSeat()
      }, 400)
      // Kept current between saves, so a quick switch away still has it.
      if (!restoring()) lastSpot.current = el.scrollTop < 40 ? 'top' : spotAt(el) ?? lastSpot.current
      trackPage()
    }
    // The reader touching the scrollbar ends the restore at once: they have
    // taken over, and fighting them for it is the one unforgivable behaviour.
    const handOver = () => {
      restoreUntil.current = 0
      pendingRestore.current = null
    }
    // Once up front too: opening a paper, and landing on a restored seat, both
    // have to show a page number before anything is scrolled.
    trackPage(true)
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', handOver, { passive: true })
    // ⌥ + scroll: five times the distance, for crossing a long paper fast.
    const fast = (e: WheelEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return
      e.preventDefault()
      el.scrollTop += (e.deltaY || e.deltaX) * 5
    }
    el.addEventListener('wheel', fast, { passive: false })
    el.addEventListener('pointerdown', handOver)
    window.addEventListener('pagehide', takeSeat)
    return () => {
      window.clearTimeout(idle)
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', handOver)
      el.removeEventListener('wheel', fast)
      el.removeEventListener('pointerdown', handOver)
      window.removeEventListener('pagehide', takeSeat)
      // Still on screen (a re-run of this effect): measure. Gone (the paper
      // was left for another tab): keep the last place read.
      if (el.isConnected) takeSeat()
      else if (lastSpot.current && !restoring()) writeSeat(lastSpot.current)
    }
  }, [stackEl, takeSeat, trackPage, writeSeat])

  useLayoutEffect(() => {
    const want = pendingRestore.current
    if (!want || !stackEl) return
    const target = stackEl.querySelector<HTMLElement>(`[data-page="${want.page}"]`)
    if (!target || target.offsetHeight === 0) return
    if (!restoring()) pendingRestore.current = null
    stackEl.scrollTo({ top: target.offsetTop + want.y * target.offsetHeight - PROBE, behavior: 'auto' })
  }, [stackEl, recallTags.length, zoom])

  /**
   * The map's thumb is drawn from the scrollport's own geometry, and these are
   * the things that move that geometry without anything having scrolled: the
   * pages growing or shrinking under a zoom, and the compare pane opening and
   * taking half the height with it. Nothing fires a scroll event for either, so
   * the thumb would sit at a fraction of a document that no longer exists.
   */
  useLayoutEffect(() => {
    miniRef.current?.sync()
  }, [zoom, stackEl, compare, compareH, compareW, side, mapOpen])

  /** Put the reader back somewhere, whatever kind of somewhere it was. */
  const restore = useCallback(
    (to: Spot) => {
      if (to.kind === 'recall') {
        setRecallTags(to.tags)
        setRecallMode(to.mode)
        setRecallScope(to.scope)
        return
      }
      if (recallTags.length > 0) {
        // The stack is about to be rebuilt; the layout effect will land it.
        pendingRestore.current = { page: to.page, y: to.y }
        setRecallTags([])
        return
      }
      landOn(to.page, to.y)
    },
    [landOn, recallTags.length],
  )

  /**
   * Whether ⌥ is down, as a fact rather than as an event.
   *
   * The modifier has to be readable from `jumpTo`, and `jumpTo` is called from
   * a dozen places that have long since thrown their event away — a beacon row,
   * an outline entry, a search hit, a recall card. Tracking the key once here
   * makes every one of those destinations openable in the pane without
   * threading an event through all of them, and without each list growing its
   * own second button.
   *
   * Read from the pointer as well as the keyboard, and that is not redundant:
   * hold ⌥ in another window and click into this one and the keydown was never
   * ours to hear, so the keyboard alone reports a modifier that is plainly
   * down. The pointer event carries the truth, and in capture phase it lands
   * before any handler that might ask.
   *
   * Cleared on blur: ⌥-tab away and the keyup is delivered elsewhere, which
   * would otherwise leave the app holding a modifier the reader let go of.
   */
  // Whatever a previous drag left behind, it does not get to follow the reader
  // into this paper.
  useEffect(clearResizeState, [])

  const altRef = useRef(false)
  useEffect(() => {
    const fromKey = (e: KeyboardEvent) => { altRef.current = e.altKey }
    const fromPointer = (e: PointerEvent) => { altRef.current = e.altKey }
    const clear = () => { altRef.current = false }
    window.addEventListener('keydown', fromKey)
    window.addEventListener('keyup', fromKey)
    window.addEventListener('pointerdown', fromPointer, true)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keydown', fromKey)
      window.removeEventListener('keyup', fromKey)
      window.removeEventListener('pointerdown', fromPointer, true)
      window.removeEventListener('blur', clear)
    }
  }, [])

  /**
   * Go somewhere, remembering where you were.
   *
   * Following a citation lands you in a bibliography twelve pages away, and
   * without this the way back is hunting for the paragraph you were reading.
   * Every jump the reader can make — a reference, a search hit, a mark, the
   * table of contents — goes through here, so the way back is always the same.
   *
   * Held with ⌥ the same destination opens in the compare pane instead, and the
   * page being read never moves. That is the whole gesture: a jump is "take me
   * there", ⌥-jump is "bring it here" — and because every destination already
   * funnels through this one function, it works on all of them.
   */
  const jumpMain = useCallback(
    (page: number, y = 0, remember = true) => {
      // A jump is the reader taking the wheel, as touching the scrollbar or the
      // map is, so the opening restore stands down. Left armed, the fit-to-width
      // that settles in the first second re-lands the seat over the jump.
      restoreUntil.current = 0
      pendingRestore.current = null
      if (remember) {
        const from = currentSpot()
        const sameSpot =
          from?.kind === 'page' && from.page === page && Math.abs(from.y - y) <= 0.03
        if (from && !sameSpot) {
          setBackStack((b) => [...b, from].slice(-60))
          setFwdStack([])
        }
      }
      if (recallTags.length > 0) {
        // The pages are not mounted while recall is showing; let them return
        // before asking one of them where it is.
        setRecallTags([])
        window.setTimeout(() => scrollToPage(page, y, PROBE), 90)
      } else {
        scrollToPage(page, y, PROBE)
      }
    },
    [currentSpot, recallTags.length, scrollToPage],
  )

  /** The same jump, ⌥-aware. Everything the reader clicks goes through this
   *  one; the pane's own controls call `jumpMain` directly, since "take the
   *  main view here" must mean that whatever is being held down. */
  const jumpTo = useCallback(
    (page: number, y = 0, remember = true) => {
      if (altRef.current) {
        openCompare(page, y)
        return
      }
      jumpMain(page, y, remember)
    },
    [jumpMain, openCompare],
  )

  /**
   * Follow a reference by name — "§3.5", "Figure 1", "Table 2", "p7".
   *
   * A section is resolved against the paper's own section list, which is
   * already known and exact. A figure or a table is not: nothing records where
   * they are, so the caption is searched for in the text, preferring the form
   * that only a caption takes ("Figure 1:") over the mentions that point at it
   * from elsewhere.
   */
  const followRef = useCallback(
    async (ref: string) => {
      const one = ref.replace(/\s+/g, ' ').trim()
      const sec = /^(?:§|sec(?:tion|\.)?)\s*(\d+(?:\.\d+)*)$/i.exec(one)
      if (sec) {
        const secs = guide?.sections ?? []
        const hit =
          secs.find((x) => x.number === sec[1]) ?? secs.find((x) => x.number.startsWith(sec[1] + '.'))
        if (hit) {
          jumpTo(hit.page, hit.y)
          return
        }
      }
      // A part of the brief may name its section by title — "Methodology" — in
      // papers that number nothing.
      const title = one.toLowerCase()
      const named = (guide?.sections ?? []).find((x) => {
        const t = x.title.toLowerCase()
        return t === title || (title.length >= 5 && t.startsWith(title))
      })
      if (named) {
        jumpTo(named.page, named.y)
        return
      }
      const pg = /^p(?:ages?|p?\.)\s*(\d+)$/i.exec(one)
      if (pg) {
        jumpTo(Math.max(0, Number(pg[1]) - 1), 0)
        return
      }
      // A caption is the one place the name is followed by a colon or a stop;
      // everywhere else in the paper the same words are a mention pointing here.
      let fallback: SearchHit | undefined
      let searched = false
      for (const needle of spellings(one)) {
        let hits: SearchHit[] = []
        try {
          hits = (await api.searchDoc(id, needle, 60)).hits
          searched = true
        } catch {
          continue
        }
        const caption = hits.find((h) => new RegExp(`${escapeRe(needle)}\\s*[:.]`, 'i').test(h.snippet))
        if (caption) {
          jumpTo(caption.page, caption.rect.y)
          return
        }
        if (!fallback) fallback = hits[0]
      }
      if (fallback) jumpTo(fallback.page, fallback.rect.y)
      else if (searched) useStore.getState().toast(`nothing in the paper reads “${one}”`, 'err')
      else useStore.getState().toast(`could not search this paper`, 'err')
    },
    [guide, id, jumpTo],
  )

  const goBack = useCallback(() => {
    const to = backStack[backStack.length - 1]
    if (!to) return
    const from = currentSpot()
    setBackStack((b) => b.slice(0, -1))
    if (from) setFwdStack((f) => [...f, from])
    restore(to)
  }, [backStack, currentSpot, restore])

  const goForward = useCallback(() => {
    const to = fwdStack[fwdStack.length - 1]
    if (!to) return
    const from = currentSpot()
    setFwdStack((f) => f.slice(0, -1))
    if (from) setBackStack((b) => [...b, from])
    restore(to)
  }, [currentSpot, fwdStack, restore])

  /* While there is somewhere inside the paper to step back to, ⌘[ means that
     and not "close the paper" — the shell hands the key over. */
  useStepClaim({ back: backStack.length > 0, fwd: fwdStack.length > 0 })

  /** Where the last followed link landed, lit for a moment on its page. */
  const [landing, setLanding] = useState<(Landing & { page: number }) | null>(null)
  const landSeq = useRef(0)
  const followLink = useCallback(
    (l: DocLink) => {
      if (leavesTheApp(l)) return
      if (!l.target) return
      jumpTo(l.target.page, l.target.y)
      // ⌥-click sends it to the pane instead, where this page's mark means nothing.
      if (altRef.current) return
      landSeq.current += 1
      setLanding({ page: l.target.page, x: l.target.x, y: l.target.y, seq: landSeq.current })
    },
    [jumpTo],
  )

  const goToHit = useCallback(
    (i: number) => {
      if (hits.length === 0) return
      const n = ((i % hits.length) + hits.length) % hits.length
      setHitIndex(n)
      jumpTo(hits[n].page, hits[n].rect.y)
    },
    [hits, jumpTo],
  )

  const scrollToMark = useCallback(
    (m: Annotation) => {
      setActiveMark(m.id)
      setPopFocus(null)
      jumpTo(m.page, markBox(m).y)
    },
    [jumpTo],
  )

  // A mark named by a link, made on another edition of this paper (the Chinese
  // edition, or the fine read): open that edition, where the mark is.
  const edSought = useRef('')
  useEffect(() => {
    if (!askedMark || !doc || edSought.current === askedMark) return
    const t = window.setTimeout(() => {
      if (marks.some((x) => x.id === askedMark)) return
      edSought.current = askedMark
      const others = (['', 'zh', 'fine'] as Edition[]).filter((e) => e !== edition)
      void Promise.all(others.map((e) => api.annotations(id, e).then((ms) => (ms.some((m) => m.id === askedMark) ? e : null)).catch(() => null)))
        .then((found) => {
          const e = found.find((x) => x !== null)
          if (e === undefined || e === null) return
          const q = new URLSearchParams(search)
          if (e) q.set('ed', e)
          else q.delete('ed')
          navigate(`/paper/${id}?${q}`, { replace: true })
        })
    }, 900)
    return () => window.clearTimeout(t)
  }, [askedMark, doc, marks, edition, id, search, navigate])

  // Land on the mark an address named, once its marks have loaded — and
  // again whenever a link inside this paper names another one.
  const landedMark = useRef('')
  useEffect(() => {
    if (!askedMark || !doc || landedMark.current === askedMark) return
    const m = marks.find((x) => x.id === askedMark)
    if (!m) return
    landedMark.current = askedMark
    setPopFocus('note')
    setActiveMark(m.id)
    pendingRestore.current = { page: m.page, y: Math.max(0, markBox(m).y - 0.1) }
    restoreUntil.current = Date.now() + 1200
    jumpTo(m.page, Math.max(0, markBox(m).y - 0.1))
  }, [askedMark, doc, marks, jumpTo])

  /**
   * A link's ?page= or ?mark= is a one-time instruction, not where the paper
   * lives. Once it has been acted on it leaves the address — otherwise the tab
   * keeps it, and coming back to the tab later jumps to that citation again
   * instead of to where you had read up to.
   */
  useEffect(() => {
    if (!doc || (askedPage < 0 && !askedMark)) return
    const h = window.setTimeout(() => {
      const q = new URLSearchParams(search)
      q.delete('page')
      q.delete('mark')
      const rest = q.toString()
      navigate(`/paper/${id}${rest ? `?${rest}` : ''}`, { replace: true, state: locState })
    }, 1600)
    return () => window.clearTimeout(h)
  }, [askedPage, askedMark, doc, id, navigate, search, locState])

  // Any link to a passage of this paper — a pill in a note box, a citation in
  // your verdict, a take on the concept map — goes there every time it is
  // clicked, and flashes it, rather than only the first time the address
  // changes (which is all following the link itself would do).
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null)
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.('a[href*="mark="], .chip-ref[data-href*="mark="]') as HTMLElement | null
      if (!el || e.metaKey || e.ctrlKey || e.shiftKey) return
      const href = el.getAttribute('href') ?? el.dataset.href ?? ''
      const hit = /#\/paper\/([^?#]+)\?(?:[^#]*&)?mark=([A-Za-z0-9_]+)/.exec(href)
      if (!hit || hit[1] !== id) return
      const m = marksRef.current.find((x) => x.id === hit[2])
      if (!m) return
      e.preventDefault()
      e.stopPropagation()
      scrollToMark(m)
      setFlash((f) => ({ id: m.id, n: (f?.n ?? 0) + 1 }))
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [id, scrollToMark])

  /** Clicking a mark on the page. Named rather than written inline because it
   *  is a prop on every page in the stack, and an inline arrow there is a
   *  hundred pages re-rendered for anything that touches this view at all. */
  const pickMark = useCallback((mid: string | null, focus: PopFocus = null) => {
    setActiveMark(mid)
    setPopFocus(focus)
  }, [])

  // ---- bookmarks ----------------------------------------------------------

  /**
   * Bookmark the line you are reading, or take away the one you are at.
   *
   * "The line you are reading" is the PROBE line the page counter, the seat and
   * the back stack all measure from, so a bookmark is a saved place in exactly
   * the sense "back to p12" is: going to one puts that line back where it was.
   * It is not a tool in the tray because there is nothing on the paper to aim
   * at — the scroll position already says where, and a tool would cost a click
   * to say it again.
   *
   * Setting one opens nothing. Most are never named, and a bubble that took the
   * keyboard every time would turn one keystroke into two. The flag it leaves
   * is there to click when a name is wanted.
   */
  const toggleBookmark = useCallback(async () => {
    const el = stackRef.current
    if (!el || inRecall) return
    const spot = spotAt(el)
    if (!spot) return
    const at = bookmarkAt(bookmarks, spot.page, spot.y)
    if (at) {
      await deleteMarks([at.id])
      useStore.getState().toast(`bookmark on p${at.page + 1} taken away — ⌘Z puts it back`, 'ok')
      return
    }
    // Held inside the sheet: a page paints nothing past its own edge, so a flag
    // set on the last line would otherwise be cut in half.
    const y = Math.min(spot.y, 1 - BOOKMARK_BOX.h)
    await addMarks(
      [{ page: spot.page, kind: 'bookmark', rects: [{ x: 0, y, ...BOOKMARK_BOX }], color }],
      null,
      { open: false },
    )
  }, [addMarks, bookmarks, color, deleteMarks, inRecall])

  /**
   * The bookmark after (or before) where you are — see `stepAmong` for how
   * "after" is counted. A bookmark you are at, the one the toolbar's flag is
   * lit for, is passed over: `[` straight after setting one means the one
   * before it.
   *
   * Every step is a jump, so ⌘[ walks each one back.
   */
  const stepped = useRef<{ id: string; at: number } | null>(null)
  const stepBookmark = useCallback(
    (dir: 1 | -1) => {
      if (bookmarks.length === 0) {
        useStore.getState().toast('no bookmarks in this paper yet — B sets one at the line you are reading', 'ok')
        return
      }
      const spot = currentSpot()
      // The recall view has no reading line; start from the end the step is
      // heading away from.
      const pos = spot?.kind === 'page' ? spot.page + spot.y : dir > 0 ? -Infinity : Infinity
      const b = stepAmong(bookmarks, (x) => x.page + markBox(x).y, pos, dir, stepped.current)
      stepped.current = { id: b.id, at: Date.now() }
      jumpTo(b.page, markBox(b).y)
    },
    [bookmarks, currentSpot, jumpTo],
  )

  // ---- linked notes -------------------------------------------------------

  /**
   * The linked notes reaching into this paper, and the ones linked into most
   * recently anywhere. The second list is what "link this to…" offers in a
   * paper a note has not reached yet.
   *
   * Re-read after every change rather than patched by hand. A link is one row
   * on the server, but what the reader shows is resolved across papers, and
   * guessing how one change moved that is how the panel and the Notebook end
   * up telling different stories.
   */
  const [linked, setLinked] = useState<LinkedNote[]>([])
  const [recentLinked, setRecentLinked] = useState<LinkedNote[]>([])
  /**
   * The note in hand.
   *
   * Holding a note is what makes linking cheap. While one is held, K and
   * ⛓ link tie a passage to it without asking, its passages are ringed on the
   * page and lit on the map, and { } step between them. It is kept when you
   * move to another paper on purpose: carrying an idea from one paper into the
   * next is how a note reaches a second paper.
   *
   * Kept for the sitting — this tab — rather than in the component, because
   * the usual way to the next paper is back through the library, which
   * unmounts the reader and would drop the note on the way.
   */
  const [held, setHeld] = useState<LinkedNote | null>(() => {
    try {
      const raw = sessionStorage.getItem(HELD_KEY)
      return raw ? (JSON.parse(raw) as LinkedNote) : null
    } catch {
      return null
    }
  })
  useEffect(() => {
    try {
      if (held) sessionStorage.setItem(HELD_KEY, JSON.stringify(held))
      else sessionStorage.removeItem(HELD_KEY)
    } catch {
      /* private mode: the note is simply put down when the reader closes */
    }
  }, [held])

  /** Only the latest re-read lands: switching papers mid-request must not let
   *  the last paper's notes arrive on this one. */
  const linkSeq = useRef(0)
  const refreshLinked = useCallback(async () => {
    const seq = ++linkSeq.current
    const [here, recent] = await Promise.all([
      api.linkedNotes(id).then((r) => r.notes).catch(() => null),
      api.linkedNotes('', 30).then((r) => r.notes).catch(() => null),
    ])
    if (seq !== linkSeq.current) return
    if (here) setLinked(here)
    if (recent) setRecentLinked(recent)
    // The note in hand is re-read with the rest, so its passages are the
    // server's and not the copy taken when it was picked up.
    setHeld((h) => (h && [...(here ?? []), ...(recent ?? [])].find((n) => n.id === h.id)) || h)
  }, [id])

  useEffect(() => {
    setLinked([])
    void refreshLinked()
  }, [refreshLinked])

  const markById = useMemo(() => new Map(marks.map((m) => [m.id, m])), [marks])

  /** The held note's passages in this paper, in reading order: what { } step
   *  through and what the map lights. */
  const heldHere = useMemo(() => {
    if (!held) return []
    return held.passages
      .flatMap((p) => {
        const m = markById.get(p.mark_id)
        return m ? [{ id: m.id, page: m.page, y: markBox(m).y }] : []
      })
      .sort((a, b) => a.page - b.page || a.y - b.y)
  }, [held, markById])
  const heldIds = useMemo(() => (held ? new Set(heldHere.map((h) => h.id)) : null), [held, heldHere])

  /**
   * Every passage a note holds on these pages, as a slip for its margin.
   *
   * A slip stays the same object until something about it changes, which is
   * what lets the page buckets give an untouched page its old array back.
   * `markById` moves whenever any mark is made, so without this every page a
   * note reaches would re-render on every highlight.
   */
  const slipCache = useRef(new Map<string, LinkSlip>())
  const linkSlips = useMemo(() => {
    const next = new Map<string, LinkSlip>()
    const out: LinkSlip[] = []
    for (const n of linked) {
      const here = n.passages
        .flatMap((p) => {
          const m = markById.get(p.mark_id)
          return m ? [m] : []
        })
        .sort((a, b) => a.page - b.page || markBox(a).y - markBox(b).y)
      here.forEach((m, i) => {
        const key = `${n.id}:${m.id}`
        if (next.has(key)) return
        const fresh: LinkSlip = {
          page: m.page, mark: m.id, note: n.id, title: n.title || 'untitled',
          n: i + 1, of: here.length, on: n.id === held?.id,
        }
        const old = slipCache.current.get(key)
        const slip = old && sameSlip(old, fresh) ? old : fresh
        next.set(key, slip)
        out.push(slip)
      })
    }
    slipCache.current = next
    return out
  }, [held?.id, linked, markById])
  const linkSlipsByPage = usePageBuckets(linkSlips)

  /** Every note a passage could join, best first: the one in hand, this
   *  paper's, then the ones linked into most recently anywhere. */
  const linkOffer = useMemo(() => {
    const seen = new Set<string>()
    const out: LinkedNote[] = []
    for (const n of [...(held ? [held] : []), ...linked, ...recentLinked]) {
      if (seen.has(n.id)) continue
      seen.add(n.id)
      out.push(n)
    }
    return out
  }, [held, linked, recentLinked])
  /** Read by the callbacks below, which are props on every page and so must
   *  not be rebuilt each time the list is. */
  const offerRef = useRef(linkOffer)
  useEffect(() => {
    offerRef.current = linkOffer
  }, [linkOffer])

  /**
   * Tie a mark to a note: a known one by id, otherwise the note with that
   * name, otherwise a new note by that name.
   *
   * Whatever it was linked to is then the note in hand, so the next passage is
   * one key. The gesture is "this, and this, and this", not a dialog per
   * passage.
   */
  const linkMark = useCallback(
    async (m: Annotation, to: { id?: string; title: string }) => {
      const name = to.title.trim()
      const note = to.id
        ? offerRef.current.find((n) => n.id === to.id)
        : offerRef.current.find((n) => n.title.trim().toLowerCase() === name.toLowerCase())
      if (!note && !name) return null
      // A mark made a moment ago may still be on its way to the server, and
      // the link has to land after it does.
      await settleWrites()
      const anchor: AnchorDraft = { target_kind: 'mark', target_id: m.id, label: markLabel(m), relation: 'about' }
      let now: LinkedNote
      if (note) {
        if (!(await withToast(api.anchor(note.id, anchor)))) return null
        now = note
      } else {
        // A synthesis — "several things, said as one" — is the notebook's own
        // name for exactly this, and it can be changed there like any thought.
        const t = await withToast(api.writeThought({ title: name, kind: 'synthesis', anchors: [anchor] }))
        if (!t) return null
        now = { ...t, passages: [] }
      }
      setHeld(now)
      await refreshLinked()
      return now
    },
    [refreshLinked, settleWrites],
  )

  /** Link to the note in hand, and say so: there is no bubble to show it. */
  const linkToHeld = useCallback(
    async (m: Annotation) => {
      if (!held) return
      const title = held.title || 'untitled'
      if (held.passages.some((p) => p.mark_id === m.id)) {
        useStore.getState().toast(`already in “${title}”`, 'ok')
        return
      }
      if (await linkMark(m, { id: held.id, title: held.title })) {
        useStore.getState().toast(`linked to “${title}”`, 'ok')
      }
    },
    [held, linkMark],
  )

  /**
   * ⛓ link, and K, on selected words: highlight them and tie the highlight to
   * a note. With a note in hand that is the whole gesture. Without one, the new
   * mark's bubble opens on its link field to ask which note.
   */
  const linkSelection = useCallback(
    async (pages: PageSelection[]) => {
      window.getSelection()?.removeAllRanges()
      setSel(null)
      const drafts = pages.map((p) => ({ page: p.page, kind: 'highlight' as const, rects: p.rects, color, quote: p.quote }))
      if (!held) {
        await addMarks(drafts, 'link')
        return
      }
      const first = await addMarks(drafts, null, { open: false })
      if (first) await linkToHeld(first)
    },
    [addMarks, color, held, linkToHeld],
  )

  const unlink = useCallback(
    async (noteId: string, markId: string) => {
      const note = offerRef.current.find((n) => n.id === noteId)
      const p = note?.passages.find((x) => x.mark_id === markId)
      if (!p) return
      const drop = (n: LinkedNote) =>
        n.id === noteId ? { ...n, passages: n.passages.filter((x) => x.anchor_id !== p.anchor_id) } : n
      // Shown first: the slip leaves the margin as the × is pressed.
      setLinked((ns) => ns.map(drop))
      setHeld((h) => (h ? drop(h) : h))
      await withToast(api.dropAnchor(p.anchor_id))
      await refreshLinked()
    },
    [refreshLinked],
  )

  const editLinked = useCallback((noteId: string, patch: { title?: string; body?: string }) => {
    const apply = (n: LinkedNote) => (n.id === noteId ? { ...n, ...patch } : n)
    setLinked((ns) => ns.map(apply))
    setRecentLinked((ns) => ns.map(apply))
    setHeld((h) => (h ? apply(h) : h))
    void withToast(api.editThought(noteId, patch))
  }, [])

  const dropLinked = useCallback(async (noteId: string) => {
    if (!(await withToast(api.dropThought(noteId)))) return
    setHeld((h) => (h?.id === noteId ? null : h))
    setLinked((ns) => ns.filter((n) => n.id !== noteId))
    setRecentLinked((ns) => ns.filter((n) => n.id !== noteId))
    useStore.getState().toast('note deleted; its passages stay', 'ok')
  }, [])

  /** A note's slip in the margin, or its chip in a bubble: pick the note up
   *  and show it. */
  const pickLink = useCallback((noteId: string) => {
    const n = offerRef.current.find((x) => x.id === noteId)
    if (!n) return
    setHeld(n)
    setTab('links')
  }, [])

  /** The held note's next (or previous) passage in this paper. Each step is
   *  a jump, so the back pill undoes it. */
  const steppedLink = useRef<{ id: string; at: number } | null>(null)
  const stepLinked = useCallback(
    (dir: 1 | -1) => {
      if (!held) {
        useStore.getState().toast('no linked note in hand: click one in the margin or in Links', 'ok')
        return
      }
      if (heldHere.length === 0) {
        useStore.getState().toast(`“${held.title || 'untitled'}” has no passage in this paper yet; K links one`, 'ok')
        return
      }
      const spot = currentSpot()
      const pos = spot?.kind === 'page' ? spot.page + spot.y : dir > 0 ? -Infinity : Infinity
      const to = stepAmong(heldHere, (h) => h.page + h.y, pos, dir, steppedLink.current)
      steppedLink.current = { id: to.id, at: Date.now() }
      jumpTo(to.page, to.y)
    },
    [currentSpot, held, heldHere, jumpTo],
  )

  /**
   * "What do these have in common?", put to the model with every passage
   * quoted, whichever paper it is in. The conversation is about this paper,
   * and quoting the others in the question is how it gets to read them.
   * Nothing comes back into the note: the answer stays in Ask, to keep or not,
   * and the note stays in your own words.
   */
  const askLinked = useCallback(
    (n: LinkedNote) => {
      const rows = n.passages
        .flatMap((p) => {
          const m = markById.get(p.mark_id)
          if (!m && !p.alive) return []
          const page = (m?.page ?? p.page) + 1
          const where = m || p.paper_id === id ? `p${page}` : `${p.paper_title || 'another paper'}, p${page}`
          const text = m ? m.quote || m.comment || p.label : passageText(p)
          return [`(${where}) “${text.replace(/\s+/g, ' ').slice(0, 420)}”`]
        })
        .map((row, i) => `${i + 1}. ${row}`)
      const mine = n.body.trim() ? `\n\nWhat I have written about them so far: ${n.body.trim().slice(0, 600)}` : ''
      openAsk(
        `I have tied these passages together under “${n.title || 'one idea'}”:\n\n${rows.join('\n')}${mine}\n\n` +
          `What do they actually have in common, and where do they differ? Cite pages.`,
      )
    },
    [id, markById, openAsk],
  )

  /** Marking this paper, packed for the compare pane. Everything in here is the
   *  reader's own — so a highlight made in the pane is this paper's highlight,
   *  in this list, on this undo stack, and it appears in the map and the Marks
   *  panel the instant it is drawn. */
  const homeMarking = useMemo<HomeMarking>(
    () => ({
      paperId: id,
      addMarks,
      patch: patchMark,
      remove: deleteMarks,
      erase: onErase,
      settle,
      undo,
      redo,
      activeMark,
      popFocus,
      pick: pickMark,
    }),
    [activeMark, addMarks, deleteMarks, id, onErase, patchMark, pickMark, popFocus, redo, settle, undo],
  )

  /** A reference followed inside the compare pane moves the pane, never the
   *  main view. Hoisted out of the JSX for the same reason as `pickMark` — it
   *  reaches the pane's own pages as a prop.
   *
   *  A web address is the exception, and goes to the browser exactly as it does
   *  from the main view: "out of the paper entirely" is the same place from
   *  either window, and a link that quietly did nothing in the second one was
   *  indistinguishable from a link the reader had failed to hit. */
  const followInPane = useCallback(
    (l: DocLink) => {
      if (leavesTheApp(l)) return
      if (l.target) openCompare(l.target.page, l.target.y)
    },
    [openCompare],
  )

  // ---- recall -------------------------------------------------------------

  useEffect(() => {
    if (recallTags.length === 0) {
      setRecall(null)
      return
    }
    let alive = true
    setRecalling(true)
    track('recall', {
      paper_id: id,
      project_id: projectId,
      surface: 'reader',
      meta: { scope: recallScope, mode: recallMode },
    }, 0, recallTags.length)
    api
      .recall({ tags: recallTags.join(','), mode: recallMode, scope: recallScope, paper: id })
      .then((r) => alive && setRecall(r))
      .catch(() => alive && setRecall(null))
      .finally(() => alive && setRecalling(false))
    return () => {
      alive = false
    }
  }, [recallTags, recallMode, recallScope, id, projectId])

  const toggleRecall = useCallback(
    (tag: string) => {
      setRecallTags((cur) => {
        const on = cur.some((t) => t.toLowerCase() === tag.toLowerCase())
        // Leaving the pages for a recall is a jump like any other, so the place
        // being left gets remembered. Without this, following a tag out of a
        // paper threw away the paragraph you were on.
        if (!on && cur.length === 0) {
          const from = currentSpot()
          if (from) {
            setBackStack((b) => [...b, from].slice(-60))
            setFwdStack([])
          }
        }
        return on ? cur.filter((t) => t.toLowerCase() !== tag.toLowerCase()) : [...cur, tag]
      })
    },
    [currentSpot],
  )

  // ---- tag management -----------------------------------------------------

  /**
   * Renaming and dropping a tag, which are acts on the library rather than on
   * this paper.
   *
   * The server rewrites every mark carrying the tag in one transaction, so what
   * comes back here is not a patch that could be applied to state — it is the
   * news that the library has moved underneath it. This paper's marks are
   * therefore re-read rather than adjusted by hand: it is one request, it is
   * always right, and guessing which of them changed is how the panel and the
   * database end up telling different stories.
   *
   * Not put on the undo stack, deliberately. Undo here is a per-mark ledger
   * belonging to this reading session, and a rename that touched forty marks in
   * nine papers is not something it can honestly take back — which is why the
   * panel asks first instead.
   */
  const afterTagEdit = useCallback(
    (was: string, now: string) => {
      api.annotations(id).then(setMarks).catch(() => {})
      refreshTags()
      const swap = (cur: string[]) =>
        cur.flatMap((t) => (t.toLowerCase() !== was.toLowerCase() ? [t] : now ? [now] : []))
      // A thread being followed keeps being followed under its new name, and
      // stops being followed when it stops existing.
      setFocusTags(swap)
      setRecallTags(swap)
    },
    [id, refreshTags],
  )

  const renameTag = useCallback(
    async (from: string, to: string) => {
      const r = await withToast(api.renameMarkTag(from, to))
      if (!r) return false
      useStore.getState().toast(
        r.merged > 0
          ? `“${r.from}” merged into “${r.to}” — ${r.marks} marks, ${r.merged} already carried both`
          : `“${r.from}” is now “${r.to}”, on ${r.marks} mark${r.marks === 1 ? '' : 's'}`,
        'ok',
      )
      afterTagEdit(from, r.to)
      return true
    },
    [afterTagEdit],
  )

  const dropTag = useCallback(
    async (name: string) => {
      const r = await withToast(api.deleteMarkTag(name))
      if (!r) return false
      useStore.getState().toast(`“${r.name}” taken off ${r.marks} mark${r.marks === 1 ? '' : 's'}`, 'ok')
      afterTagEdit(name, '')
      return true
    },
    [afterTagEdit],
  )

  // ---- keyboard -----------------------------------------------------------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (textOwnsChord(e)) return
      const typing = isTyping(el)
      const mod = e.metaKey || e.ctrlKey

      if (e.key === 'Escape') {
        if (typing) (el as HTMLElement).blur()
        // Escape dismisses what is in the way. The docked panel is not in the
        // way, so there it falls through to clearing the selection instead.
        if (askDock === 'float' && askOpen) {
          setAskOpen(false)
          return
        }
        // With nothing open to dismiss, Escape puts a drawing tool (box,
        // ink, text…) down and hands the pointer back to selecting.
        if (!typing && !sel && !activeMark && toolRef.current !== 'select') {
          setTool('select')
          return
        }
        setSel(null)
        setActiveMark(null)
        if (inRecall) setRecallTags([])
        else if (q) setQ('')
        return
      }

      // ⌘J is taken in the capture phase below, so a note box that keeps its
      // keys to itself does not swallow it.
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        openFind()
        // The bar mounts on the next render when it was shut (autoFocus);
        // when it is up already, back into it with the query selected.
        setFindOpen(true)
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault()
        zoomBy(ZOOM_STEP)
        return
      }
      if (mod && e.key === '-') {
        e.preventDefault()
        zoomBy(1 / ZOOM_STEP)
        return
      }
      if (mod && e.key === '0') {
        e.preventDefault()
        setFitWidth(true)
        return
      }
      // ⌘Z in a text box undoes the typing, not the last highlight.
      if (mod && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault()
        // Ink still in the buffer, and marks whose write is still in the air,
        // have to be on the stack *before* it is popped — or undo takes back
        // the previous action and the mark you were looking at stays put.
        void settle().then(() => (e.shiftKey ? redo() : undo()))
        return
      }
      if (mod && e.key.toLowerCase() === 'y' && !typing) {
        e.preventDefault()
        redo()
        return
      }
      // ⌘[ / ⌘] as in a browser, ⌥← / ⌥→ for the same reflex on a full keyboard
      // — except in a text box, where those keys move the cursor by word.
      if (!typing && ((mod && e.key === '[') || (e.altKey && e.key === 'ArrowLeft'))) {
        e.preventDefault()
        goBack()
        return
      }
      if (!typing && ((mod && e.key === ']') || (e.altKey && e.key === 'ArrowRight'))) {
        e.preventDefault()
        goForward()
        return
      }

      if (e.key.toLowerCase() === 'l' && !typing && !e.altKey) {
        setShowLinks((v) => !v)
        return
      }
      if (e.key.toLowerCase() === 'c' && !typing && !e.altKey && !mod) {
        // Shifted, it is the other question: beside *what*. Same key because
        // they are the same pane, and you reach for one having thought of the
        // other about half the time.
        if (e.shiftKey) toggleBeside()
        else toggleCompare()
        return
      }
      if (e.key.toLowerCase() === 'o' && !typing && !e.altKey && !mod) {
        toggleToc()
        return
      }
      // N: the pages as thumbnails. Then page by page, and the ends.
      if (e.key.toLowerCase() === 'n' && !typing && !e.altKey && !mod) {
        setThumbsOpen((v) => !v)
        return
      }
      if (!typing && !mod && !e.altKey && doc && (e.key === 'PageDown' || e.key === 'PageUp' || e.key === 'Home' || e.key === 'End'
        || (e.shiftKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')))) {
        e.preventDefault()
        const last = doc.pages.length - 1
        const down = e.key === 'PageDown' || e.key === 'ArrowDown'
        // Where the reading line is now — read off the pages, not the counter,
        // which trails the scroll and would make quick presses repeat a page.
        // Pressed again while the last jump is still gliding: count from where
        // that jump is going, or quick presses would aim at the same page.
        const going = pageKeyGoal.current && Date.now() - pageKeyGoal.current.t < 900 ? { page: pageKeyGoal.current.page, y: 0 } : null
        const at = going || (stackRef.current && spotAt(stackRef.current)) || where
        const to = e.key === 'Home' ? 0
          : e.key === 'End' ? last
            : down ? Math.min(last, at.page + 1)
              // Up: the top of this page first, if you are some way down it.
              : at.y > 0.06 ? at.page : Math.max(0, at.page - 1)
        pageKeyGoal.current = { page: to, t: Date.now() }
        jumpMain(to, 0)
        return
      }
      if (e.key.toLowerCase() === 'm' && !typing && !e.altKey && !mod) {
        toggleMap()
        return
      }
      if (e.key.toLowerCase() === 'g' && !typing && !e.altKey && !mod) {
        setShowBeacons((v) => !v)
        return
      }
      if (typing) {
        if (e.key === 'Enter' && el === searchRef.current) {
          e.preventDefault()
          goToHit(hitIndex + (e.shiftKey ? -1 : 1))
        }
        return
      }
      if (mod || e.altKey) return

      // With words selected, 1–4 label them (claim, challenge, compare,
      // example), as the selection bar shows; otherwise they pick a pen.
      if (sel && e.key >= '1' && e.key <= '4') {
        e.preventDefault()
        void roleFromSelection(sel.pages, (['claim', 'challenge', 'dig', 'example'] as const)[Number(e.key) - 1])
        return
      }
      if (e.key >= '1' && e.key <= '6') {
        setColor(PENS[Number(e.key) - 1])
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        if (activeMark) {
          e.preventDefault()
          void deleteMarks([activeMark])
        }
        return
      }
      // Shifted, because plain `t` already tags a mark. A thought is a
      // different kind of object and deserves a key that says so.
      if (e.key === 'T' && e.shiftKey && !mod) {
        e.preventDefault()
        startThought()
        return
      }
      // t with words selected: highlight them and open the bubble on its tag
      // field. With no selection, t opens the active mark's tag field.
      if (e.key === 't' && !mod && sel) {
        e.preventDefault()
        void markSelection(sel.pages, 'highlight', 'tag')
        return
      }
      if (e.key === 't' && activeMark) {
        e.preventDefault()
        setPopFocus('tag')
        return
      }
      // B bookmarks where you are reading; [ and ] step through the bookmarks —
      // the unmodified half of ⌘[ / ⌘], which walk where you have *been*.
      if (e.key.toLowerCase() === 'b' && !e.shiftKey) {
        e.preventDefault()
        void toggleBookmark()
        return
      }
      if (e.key === '[' || e.key === ']') {
        e.preventDefault()
        stepBookmark(e.key === ']' ? 1 : -1)
        return
      }
      // K ties a passage to a linked note: the selected words, or the open
      // mark. { and } step through the passages of the note in hand, the
      // shifted half of [ and ], which step through bookmarks.
      if (e.key === 'k') {
        e.preventDefault()
        const open = activeMark ? marks.find((m) => m.id === activeMark) : undefined
        if (sel) void linkSelection(sel.pages)
        else if (open && held) void linkToHeld(open)
        else if (open) setPopFocus('link')
        else useStore.getState().toast('select a passage, or open a mark, to link it to a note', 'ok')
        return
      }
      if (e.key === '{' || e.key === '}') {
        e.preventDefault()
        stepLinked(e.key === '}' ? 1 : -1)
        return
      }
      // I: this gave me an idea — the selected words, or the open mark, go to
      // the Studio's idea bank as an intuition.
      if (e.key === 'i' && !mod) {
        const open = activeMark ? marks.find((m) => m.id === activeMark) : undefined
        if (sel) {
          e.preventDefault()
          void ideaFromSelection(sel.pages)
          return
        }
        if (open) {
          e.preventDefault()
          // Shown as an idea at once, and saved so — as from a selection.
          void sendToBank({ paper_id: id, mark_id: open.id }).then((r) => {
            if (!r) return
            const ref = { title: r.idea.title, paper_id: '', idea_id: r.idea.id, project_key: r.project.key }
            patchMark(open.id, {
              tags: [...(open.tags ?? []).filter((t) => t !== 'idea'), 'idea'],
              refs: [...(open.refs ?? []).filter((x) => x.idea_id !== r.idea.id), ref],
            }, { quiet: true })
          })
          return
        }
      }
      /**
       * H, U and S with words selected.
       *
       * The selection bar has always offered the three and labelled them with
       * these keys, and the keys have never done it — they picked the matching
       * *tool*, which armed the next selection and left this one sitting there.
       * Underline and strike no longer have tools to pick, so the label is now
       * either true or a lie; this makes it true, and for highlight it replaces
       * a two-step with the one step the label promised.
       */
      if (sel && !mod && 'hus'.includes(e.key)) {
        e.preventDefault()
        const kind = ({ h: 'highlight', u: 'underline', s: 'strike' } as const)[e.key as 'h' | 'u' | 's']
        void markSelection(sel.pages, kind)
        return
      }
      // 'c' is compare, so writing on a mark is 'w'.
      if (e.key === 'w' && !mod && activeMark) {
        e.preventDefault()
        setPopFocus('note')
        return
      }
      const spec = TOOLS.find((t) => t.short === e.key.toLowerCase())
      if (spec) setTool(spec.key)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeMark, askDock, askOpen, deleteMarks, doc, goBack, goForward, goToHit, held, hitIndex, ideaFromSelection, jumpMain, patchMark, where, inRecall, linkSelection, linkToHeld, markSelection, marks, roleFromSelection, openFind, q, redo, sel, settle, stepBookmark, stepLinked, toggleAsk, toggleBeside, toggleBookmark, toggleCompare, toggleMap, toggleToc, undo, zoomBy])

  // ---- region + pin -------------------------------------------------------

  /**
   * A dragged rectangle, which is two gestures wearing the same shape.
   *
   * The region tool keeps it: a box on the paper carrying whatever text is
   * under it, so a figure you boxed is still quotable. The snip tool asks about
   * it instead — the crop goes to the model as a picture and nothing is left
   * behind on the page, because that gesture is a question rather than an
   * annotation, and a margin filling up with the by-products of having asked
   * would be a worse paper to come back to.
   *
   * The snip is the reason any of this matters in a PDF reader. The text layer
   * of a paper does not contain its figures: box a plot and ask about it in
   * words and the model answers from the caption, which is exactly the part
   * that never says what the plot actually shows.
   */
  const onRegion = useCallback(
    async (page: number, rect: Rect) => {
      if (tool === 'snip') {
        const pic = await cropPage(id, page, rect, threadOf(id))
        if (!pic) {
          useStore.getState().toast('could not take a picture of that part of the page', 'err')
          return
        }
        openAsk(
          `This is from p${page + 1}. What is it showing, and what does it mean in this paper?`,
          [pic],
        )
        return
      }
      const t = await api.regionText(id, { page, ...rect }).catch(() => ({ text: '' }))
      // Drawn to say something about it: the bubble opens on the note.
      await addMarks([{ page, kind: 'box', rects: [rect], color, quote: t.text }], 'note')
    },
    [addMarks, color, id, openAsk, tool],
  )

  /**
   * Put a box of your own words on the page.
   *
   * A default-sized box at the point clicked, opened straight onto its text
   * field — the gesture is "write here", and making you click the mark a
   * second time to start writing would put a step between the thought and the
   * page. It saves like any other mark, so it undoes, tags, recalls and
   * appears in Marks with everything else.
   */
  const onText = useCallback(
    async (page: number, x: number, y: number) => {
      await addMarks(
        [{ page, kind: 'text', rects: [{ x: Math.min(x, 0.74), y, w: 0.24, h: 0.05 }], color, comment: '' }],
        'note',
      )
    },
    [addMarks, color],
  )

  // ---- render -------------------------------------------------------------

  if (err && /^no paper '/.test(err)) return <PaperGone id={id} />
  if (err) {
    return (
      <div className="view">
        <Empty
          glyph="▤"
          title="Cannot open this paper"
          action={
            <>
              {paper?.url && (
                <a className="btn" href={paper.url} target="_blank" rel="noreferrer">
                  Publisher page ↗
                </a>
              )}
              <button className="btn" onClick={() => navigate('/library')}>Back to library</button>
            </>
          }
        >
          {err}
        </Empty>
      </div>
    )
  }
  if (!paper || !doc) {
    return (
      <div className="view">
        <div className="pad">
          <Spinner label={lookingForPdf ? 'looking for a free PDF' : 'opening'} />
        </div>
      </div>
    )
  }

  const active = marks.find((m) => m.id === activeMark) ?? null
  /** The open mark, named to the page that holds it and to no other. The id
   *  means nothing to a page whose own marks cannot match it, and telling all
   *  of them turns picking a mark into a re-render of the whole document. */
  const activeOn = (page: number) => (active?.page === page ? activeMark : null)
  /** The embedded contents when the PDF carries one — most do not — and
   *  otherwise the headings the guided read detected on the pages. */
  const fromPdf = (doc?.outline.length ?? 0) > 0
  // Plain computations, deliberately not memoised: everything from here down
  // sits below this component's early returns, and a hook after a conditional
  // return is a hook the next render may not reach. A contents list is tens of
  // entries — rebuilding it costs less than the bug would.
  const toc: TocEntry[] = fromPdf
    ? (doc?.outline ?? [])
    : (guide?.sections ?? []).map((sec) => ({
        level: sec.level,
        title: `${sec.number ? sec.number + ' ' : ''}${sec.title}`,
        page: sec.page,
        y: sec.y,
      }))

  /** Which entry the reader is inside. */
  const here = tocIndexAt(toc, where.page, where.y)
  /** The bookmark under the reading line, if you are at one. */
  const bmHere = bookmarkAt(bookmarks, where.page, where.y)
  /** Named by you where you named them, and otherwise by the section they fall
   *  in — the next best answer to "what did I leave there?". */
  const bookmarkRows: BookmarkRow[] = bookmarks.map((b) => {
    const y = markBox(b).y
    const name = b.comment.trim()
    return {
      id: b.id,
      page: b.page,
      y,
      hue: markHue(b),
      label: name || toc[tocIndexAt(toc, b.page, y)]?.title || '',
      named: !!name,
    }
  })
  /** What the open mark's bubble offers for linking. */
  const popLinks = (m: Annotation): PopLinks => ({
    mine: linkOffer
      .filter((n) => n.passages.some((p) => p.mark_id === m.id))
      .map((n) => ({ id: n.id, title: n.title, held: n.id === held?.id })),
    offer: linkOffer.map((n) => ({ id: n.id, title: n.title, n: n.passages.length })),
    held: held ? { id: held.id, title: held.title } : null,
    onLink: (to) => void linkMark(m, to),
    onUnlink: (nid) => void unlink(nid, m.id),
    onHold: pickLink,
  })
  /** Named by the model, never by what is serving it. "ollama", "tailscale" and
   *  the box's nickname say nothing about whether an answer will be any good;
   *  the model is the thing being chosen between. Only whether it runs locally
   *  survives, because that one is about cost and privacy, not plumbing. */
  const providers = Object.entries(config?.providers ?? {}).flatMap(([name, cfg]) => {
    const c = cfg as { label?: string; model?: string; local?: boolean; can_see?: boolean }
    const ready = !!health?.providers_ready?.[name]
    const served = localModels[name]
    const sighted = localVision[name]
    // A local box gets one entry per model it serves; a hosted one has exactly
    // the model it is configured with.
    if (c.local && served?.length) {
      return served.map((m) => ({
        key: `${name}::${m}`, name, model: m, label: c.label || name, local: true, ready,
        sees: sighted ? sighted.includes(m) : undefined,
      }))
    }
    const model = (c.model || '').trim()
    return [{
      key: `${name}::`, name, model: model || (c.local ? 'auto-detected' : ''),
      label: c.label || name, local: !!c.local, ready, sees: c.can_see,
    }]
  })
  const inkPx = inkWidth * widest * zoom
  /* The pencil is a hairline, so it draws in the pen's drawn-down edge; the
     brush lays down enough ink to carry the pigment itself. */
  // Drawn-down hue for a fine nib, full ink for a broad one: a fluorescent
  // yellow hairline on white paper is invisible.
  const ink = penHex(color, inkScale <= 1)
  const cursor =
    isInkTool(tool) ? inkCursor(inkPx, ink)
    : tool === 'eraser' ? inkCursor(0.024 * widest * zoom, '#e4615c')
    : 'crosshair'

  const sparkedBy = (inline: boolean) =>
    paper && (paper.predecessors?.length ?? 0) > 0 ? (
      <SparkedBy
        inline={inline}
                items={paper.predecessors ?? []}
                projectId={projectId}
                onBeside={(pid) => openBeside(pid)}
                onOpen={(pid) => goPaper(pid)}
                onRef={(r) => {
                  jumpTo(r.page, r.y)
                  landSeq.current += 1
                  setLanding({ page: r.page, x: r.x, y: r.y, seq: landSeq.current })
                }}
                onAdded={() => void api.paper(id).then(setPaper).catch(() => {})}
              />
    ) : null

  return (
    <div
      className={`view reader-view${compact ? ' compact' : ''}${compact && toolsOpen ? ' tools-open' : ''}`}
      style={{ ['--draw-cursor' as string]: cursor }}
      // Anywhere outside the pane — the pages, the toolbar, the panel — is this
      // window. The pane stops the same event at its own edge.
      onPointerDown={() => setHand('main')}
    >
      {/* Two rows, each with one job. The first is the paper: where it lives,
          what it is, where your reading of it stands, and what you can ask of
          it. The second is the pages: what you mark with, where you are, what
          is shown, and finding your way. One bar that wrapped wherever the
          window ran out mixed the two. */}
      <div className="toolbar reader-head">
        <span className="reader-title" title={plainTitle(paper.title)}>
          {plainTitle(paper.title)}
        </span>
        <span className="chip dim">{doc.pages.length}pp</span>
        <ReadingState paper={paper} onChange={(status) => setPaper((p) => (p ? { ...p, status } : p))} />
        <button
          className={`btn ghost tiny reader-star${paper.starred ? ' on' : ''}`}
          onClick={async () => {
            const starred = !paper.starred
            setPaper((p) => (p ? { ...p, starred } : p))
            const r = await withToast(api.patchPaper(paper.id, { starred }))
            if (!r) setPaper((p) => (p ? { ...p, starred: !starred } : p))
          }}
          aria-pressed={!!paper.starred}
          title={paper.starred ? 'Starred — click to take it off the ★ list' : 'Star it — it joins the library’s ★ starred list'}
        >
          {paper.starred ? '★' : '☆'}
        </button>
        <button
          className={`btn ghost tiny reader-anchor${paper.anchor ? ' on' : ''}`}
          onClick={async () => {
            const anchor = !paper.anchor
            setPaper((p) => (p ? { ...p, anchor } : p))
            const r = await withToast(api.anchorPapers([paper.id], anchor), anchor ? 'Now an anchor paper — new papers are explained through it' : 'No longer an anchor')
            if (!r) setPaper((p) => (p ? { ...p, anchor: !anchor } : p))
          }}
          aria-pressed={!!paper.anchor}
          title={paper.anchor
            ? 'Anchor paper — one you know well; new papers are explained through it. Click to stop.'
            : 'Make it an anchor paper — one you know well; new papers are explained through the anchors most like them'}
        >
          ⚓{paper.anchor && <span className="reader-anchor-word">anchor</span>}
        </button>

        <div className="topbar-spacer" />
        {compact && (
          // The few things a window needs at hand: where you are, how big, and
          // the way to the rest of the tools.
          <span className="compact-tools">
            <PageBox page={where.page + 1} total={doc.pages.length} onGo={(n) => jumpTo(n - 1)} />
            <span className="seg zoom-seg">
              <button className="seg-btn" onClick={() => zoomBy(1 / ZOOM_STEP)} title="zoom out (⌘−)">−</button>
              <button className="seg-btn wide" onClick={() => setFitWidth(true)} title="fit width (⌘0)">{Math.round(zoom * 100)}%</button>
              <button className="seg-btn" onClick={() => zoomBy(ZOOM_STEP)} title="zoom in (⌘+)">+</button>
            </span>
            <button className={`btn tiny${toolsOpen ? ' on' : ''}`} onClick={() => setToolsOpen((v) => !v)}
              title="Pens, colours, marks, contents, pages, find — the full tool row">✎ tools</button>
          </span>
        )}
        <button
          className={`btn tiny ai${askShowing ? ' on' : ''}`}
          onClick={toggleAsk}
          title="Ask about this paper — @ in the question brings in other papers, notes, comments, concepts (⌘J, from anywhere in the reader)"
        >
          Ask ✦ <kbd className="btn-kbd">⌘J</kbd>
        </button>
        {edition === 'fine' && (
          <button className="btn tiny on fine-ed" onClick={() => navigate(`/paper/${id}`, { replace: true })}
            title="You are reading the fine read on pages — back to the paper as published">
            Fine read ✕
          </button>
        )}
        <TranslateButton
          paperId={paper.id}
          edition={edition}
          onEdition={(ed) =>
            // Same page, other edition: the paper and its Chinese edition share
            // their pages. The fine read has pages of its own.
            navigate(`/paper/${id}?${ed ? `ed=${ed}&` : ''}page=${edition === 'fine' || ed === 'fine' ? 1 : where.page + 1}`, { replace: true })
          }
          onReady={setZhReady}
          twinOn={twinEd !== null}
          onTwin={() =>
            twinEd !== null ? setCompare(null) : openTwin(edition === 'zh' ? '' : 'zh', where.page, where.y)
          }
        />

        {/* Only where the panel covers the page. Given room, it is simply
            there, and a button to hide the guide you asked for would be one
            more thing in a bar that already has enough in it. */}
        {!narrow && (
          <button className={`btn tiny${panelHidden ? '' : ' on'}`} onClick={flipPanel}
            aria-pressed={!panelHidden}
            title={panelHidden ? 'Show the panel — guide, Ask, marks, tags' : 'Hide the panel: the pages take the whole width'}>
            {panelHidden ? '⇤ panel' : '⇥ panel'}
          </button>
        )}
        {narrow && (
          <button
            className={`btn tiny${panelOpen ? ' on' : ''}`}
            onClick={() => setPanelOpen((o) => !o)}
            aria-expanded={panelOpen}
            title={panelOpen ? 'Back to the page' : 'Guide, marks, tags and Ask'}
          >
            {panelOpen ? '✕' : '☰'} panel
          </button>
        )}
      </div>

      <div className="toolbar reader-tools">
        <div className="tool-tray">
          {TOOLS.map((t, i) => (
            <Fragment key={t.key}>
              {/* A rule where the meaning changes: point at the paper, write on
                  it, take something off it. */}
              {i > 0 && TOOLS[i - 1].group !== t.group && <span className="tray-rule" />}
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

        <div className="pen-bar">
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
              <button key={label} className={`seg-btn${inkScale === s ? ' on' : ''}`} onClick={() => setInkScale(s)} title="nib size">
                {label}
              </button>
            ))}
          </div>
        )}


        <span className="tool-sep" />

        {/* Where you are in the paper, and how much of it is left. A PDF has no
            scrollbar worth reading — a 111-page survey and a 9-page note give
            the same thumb — so the count is the only honest answer to "how far
            in am I?" */}
        <PageBox
          page={where.page + 1}
          total={doc.pages.length}
          onGo={(n) => jumpTo(n - 1)}
        />
        {/* B, for a touchscreen as much as anyone: bookmark the line you are
            reading, or take away the one you are at. Lit while you are at one,
            so which of the two it will do is visible before it is pressed. */}
        <button
          className={`btn tiny${bmHere ? ' on' : ''}`}
          onClick={() => void toggleBookmark()}
          disabled={inRecall}
          aria-pressed={!!bmHere}
          title={
            bmHere
              ? 'take this bookmark away (B)'
              : 'bookmark the line you are reading (B) — [ and ] step between bookmarks'
          }
        >
          <Icon name="bookmark" size={13} />{bookmarks.length > 0 ? ` ${bookmarks.length}` : ''}
        </button>

        <div className="seg zoom-seg">
          <button className="seg-btn" onClick={() => zoomBy(1 / ZOOM_STEP)} title="zoom out (⌘−)">
            −
          </button>
          <button className="seg-btn wide" onClick={() => setFitWidth(true)} title="fit width (⌘0)">
            {Math.round(zoom * 100)}%
          </button>
          <button className="seg-btn" onClick={() => zoomBy(ZOOM_STEP)} title="zoom in (⌘+)">
            +
          </button>
        </div>


        <span className="tool-sep" />

        {/* Two kinds of switch, kept apart so they stop looking alike: what is
            drawn *on* the pages (layers), and what opens *beside* them
            (panels). The AI's marks are one layer; the map is a panel that
            shows every mark — the AI's included, when that layer is on. */}
        <div className="seg reader-seg" role="group" aria-label="Show on the pages">
          <button
            className={`seg-btn${showBeacons ? ' on' : ''}`}
            onClick={() => setShowBeacons((v) => !v)}
            title={`Show the ${guide?.beacons.length ?? 0} passages the AI guide marked as worth reading — on the pages and in the map (G)`}
            disabled={!guide || guide.beacons.length === 0}
            aria-pressed={showBeacons}
          >
            ✦ AI marks <span className="seg-n">{guide?.beacons.length ?? 0}</span>
          </button>
          <button
            className={`seg-btn${showLinks ? ' on' : ''}`}
            onClick={() => setShowLinks((v) => !v)}
            title="Underline every link in the text — citations, figures, sections — so you can see them all at once. They work on hover either way (L)"
            aria-pressed={showLinks}
          >
            ↗ links{links.length ? <span className="seg-n">{links.length}</span> : null}
          </button>
        </div>
        {/* The mark strip by the scrollbar has no button: it is always there,
            thin, and shows whatever the mark toggles show — a switch for it
            only duplicated "AI marks". M still folds it away. */}
        <button
          className={`btn tiny${tocOpen ? ' on' : ''}`}
          onClick={toggleToc}
          title="The paper's contents, beside the pages (O)"
          aria-pressed={tocOpen}
        >
          ☰ Contents
        </button>
        <button
          className={`btn tiny${thumbsOpen ? ' on' : ''}`}
          onClick={() => setThumbsOpen((v) => !v)}
          title="The pages as thumbnails down the side — click one to go there (N). Keys: ⇧↓ / ⇧↑ next / previous page, Home / End first / last, ⌥ + scroll to scroll fast"
          aria-pressed={thumbsOpen}
        >
          ▦ pages
        </button>
        {/* This paper again, in a window beside: to read two places of it at
            once. Other papers open as tabs. */}
        <button className={`btn tiny${comparing ? ' on' : ''}`} onClick={toggleCompare} aria-pressed={comparing}
          title={comparing ? 'Close the second view of this paper (C)' : 'Open this paper again beside, to read two places at once (C)'}>
          ⧉ compare
        </button>


        <div className="topbar-spacer" />

        <button className={`btn ghost tiny find-icon${q || findOpen ? ' on' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { setFindOpen(true); openFind(); setTimeout(() => { searchRef.current?.focus(); searchRef.current?.select() }, 0) }}
          title="Find in paper (⌘F)" aria-label="Find in paper">
          ⌕ find
        </button>

        <div className="seg">
          <button className="seg-btn" onClick={() => void settle().then(undo)} disabled={!canUndo} title="undo (⌘Z)">
            ↺
          </button>
          <button className="seg-btn" onClick={redo} disabled={!canRedo} title="redo (⇧⌘Z)">
            ↻
          </button>
        </div>

      </div>

      <div
        className={`reader${narrow && !panelOpen ? ' panel-shut' : ''}${!narrow && panelHidden ? ' panel-hidden' : ''}`}
        ref={readerRef}
        // Two drag-set widths, which only mean anything while both panes are
        // columns. Narrow, `touch.css` overrides this to a single column and
        // floats them over it — the widths are still remembered, and come back
        // the moment there is room for them again.
        style={{
          gridTemplateColumns: `${tocOpen && !inRecall ? `${tocW}px ` : ''}minmax(0, 1fr) ${panelW}px`,
        }}
      >
        {tocOpen && !inRecall && (
          <Contents
            entries={toc}
            here={here}
            fromPdf={fromPdf}
            bookmarks={bookmarkRows}
            atBookmark={bmHere?.id ?? null}
            onBookmark={(b) => {
              stepped.current = { id: b.id, at: Date.now() }
              jumpTo(b.page, b.y)
            }}
            onJump={(e) => jumpTo(e.page, e.y ?? 0)}
            onClose={toggleToc}
            onGrab={grabToc}
          />
        )}
        {inRecall ? (
          <Recall
            result={recall}
            loading={recalling}
            paperId={id}
            onExit={() => setRecallTags([])}
            onDropTag={toggleRecall}
            onSetMode={setRecallMode}
            onSetScope={setRecallScope}
            onJump={(h: RecallHit) => {
              setActiveMark(h.id)
              jumpTo(h.page, markBox(h).y)
            }}
            onOpenPaper={(h: RecallHit) => {
              setRecallTags([])
              // Onto the mark that matched, not page one of its paper.
              goPaper(h.paper_id, { mark: h.id })
            }}
            onOpenBeside={(h: RecallHit) => {
              // The pages have to come back before there is anything to sit
              // beside — recall replaces the whole stack while it is up.
              setRecallTags([])
              openBeside(h.paper_id)
            }}
          />
        ) : (
          <div className={`read-col${compare && side === 'right' ? ' split' : ''}`}>
          {/* The pages and the map are one row: the strip stands beside the
              scrollport rather than inside it, because a map that scrolled with
              the document would only ever be showing the part of it you can
              already see. The compare pane is the column's second child either
              way — under the pages, or next to them — because which edge it
              takes is a flex direction and not a different tree. The map stays
              welded to the first stack in both: it is a map of the paper being
              read, and a second one for the pane would be two answers to
              "where am I?" with no way to tell them apart. */}
          <div className="stack-row">
          {/* Find: one wide bar over the top of the pages, where the eye
              already is — not a field tucked into the toolbar's corner. It
              stays while there is a query, so the count and ↑↓ are at hand;
              Esc puts it away. Every hit is listed in the panel's Find tab. */}
          {(q || findOpen) && (
            <div className="find-float" role="search" onPointerDown={(e) => e.stopPropagation()}>
              <span className="find-glyph" aria-hidden>⌕</span>
              <input
                ref={searchRef}
                autoFocus
                className="find-input"
                placeholder="Find in this paper"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onFocus={() => { setFindOpen(true); openFind() }}
                onBlur={() => setFindOpen(false)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return
                  e.preventDefault()
                  e.stopPropagation()
                  setQ('')
                  setFindOpen(false)
                  e.currentTarget.blur()
                }}
                aria-label="Find in this paper"
              />
              <span className={`find-count${q.trim().length > 1 && !finding && !hits.length ? ' none' : ''}`}>
                {q.trim().length > 1
                  ? finding ? '…' : hits.length ? `${hitIndex >= 0 ? hitIndex + 1 : 0} / ${hits.length}${truncated ? '+' : ''}` : 'no match'
                  : ''}
              </span>
              <button className="find-step" onMouseDown={(e) => e.preventDefault()} onClick={() => goToHit(hitIndex - 1)} disabled={!hits.length} title="Previous (⇧⏎)" aria-label="Previous match">↑</button>
              <button className="find-step" onMouseDown={(e) => e.preventDefault()} onClick={() => goToHit(hitIndex + 1)} disabled={!hits.length} title="Next (⏎)" aria-label="Next match">↓</button>
              <button className="find-step" onClick={() => { setQ(''); setFindOpen(false) }} title="Close (Esc)" aria-label="Close find">✕</button>
            </div>
          )}
          {thumbsOpen && pdf && (
            <PageThumbs pdf={pdf} pages={doc.pages} current={where.page}
              onPick={(i) => jumpMain(i, 0)} onClose={() => setThumbsOpen(false)} />
          )}
          <div
            className={`page-stack${grabsPointer(tool) ? ' tool-active' : ''}${mapOpen ? ' mapped' : ''}`}
            ref={setStack}
          >
            {/* Passages that cite each other in this paper, joined in the margin. */}
            <MarkLinks stack={stackEl} marks={marks} zoom={zoom} active={activeMark} onJump={scrollToMark} />
            {doc.pages.map((size, i) => (
              <PageView
                key={i}
                doc={pdf}
                index={i}
                size={size}
                zoom={zoom}
                tool={tool}
                inkWidth={inkWidth}
                inkColor={ink}
                marks={marksByPage.get(i) ?? NO_MARKS}
                draft={draftInk?.page === i ? draftInk.strokes : EMPTY}
                activeMark={activeOn(i)}
                hits={hitsByPage.get(i) ?? NO_HITS}
                activeHit={hitIndex >= 0 ? hits[hitIndex] ?? null : null}
                links={linksByPage.get(i) ?? NO_LINKS}
                showLinks={showLinks}
                onFollowLink={followLink}
                landing={landing?.page === i ? landing : null}
                onStroke={onStroke}
                onRegion={onRegion}
                onText={onText}
                onErase={onErase}
                onPickMark={pickMark}
                linkSlips={linkSlipsByPage.get(i) ?? NO_SLIPS}
                onPickLink={pickLink}
                onOpenBeside={openBeside}
                onMoveSlip={(mid, at) => patchMark(mid, { slip: at ?? {} })}
                cover={i === 0 ? coverStamp : undefined}
                overlay={
                  active && active.page === i && hand === 'main' ? (
                    <MarkPopAnchor box={markBox(active)}>
                      <MarkPopover
                        mark={active}
                        tags={tags}
                        focus={popFocus}
                        onPatch={(patch, opts) => patchMark(active.id, patch, opts)}
                        onDelete={() => void deleteMarks([active.id])}
                        onClose={() => setActiveMark(null)}
                        onRecall={(t) => {
                          setActiveMark(null)
                          setTab('tags')
                          toggleRecall(t)
                        }}
                        links={popLinks(active)}
                        paperTags={paper.tags}
                        onTagPaper={(name) => void savePaperTags([...paper.tags, name])}
                      />
                    </MarkPopAnchor>
                  ) : null
                }
              />
            ))}
          </div>

          {mapOpen && (
            <Minimap
              ref={miniRef}
              marks={shownMarks}
              pages={doc.pages.length}
              active={activeMark}
              focus={focusTags}
              lit={heldIds}
              scroll={stackEl}
              onScrub={scrubTo}
              onPick={scrollToMark}
              onClose={toggleMap}
            />
          )}
          </div>

          {compare && (
            <ComparePane
              home={paper}
              homePdf={pdf}
              homePages={doc.pages}
              homeMarksByPage={marksByPage}
              homeLinksByPage={linksByPage}
              besideId={twinEd !== null ? id : beside}
              besideEdition={twinEd ?? ''}
              twin={twinEd}
              twinOffer={zhReady ? (edition === 'zh' ? '' : 'zh') : null}
              mainStack={stackEl}
              onTwin={(ed) => openTwin(ed, where.page, where.y)}
              onTwinSwap={swapTwin}
              showLinks={showLinks}
              at={compare}
              side={side}
              size={side === 'right' ? compareW : compareH}
              homeMarking={homeMarking}
              tags={tags}
              hand={hand}
              showBeacons={showBeacons}
              onHand={setHand}
              onSide={rememberSide}
              onSize={setCompareSize}
              onFitMain={() => setFitWidth(true)}
              onBeside={(pid) => (pid ? openBeside(pid) : openCompare(where.page, 0))}
              onRecall={(t) => {
                setTab('tags')
                toggleRecall(t)
              }}
              onAskPassage={(page, text) =>
                openAsk(
                  `About this passage on p${page + 1}:\n\n"${text.slice(0, 900)}"\n\n` +
                    `What does it actually mean, and why does it matter in this paper?`,
                )
              }
              onTagsChanged={bumpTags}
              onFollowLink={followInPane}
              onSendToMain={(page, y) => jumpMain(page, y)}
              onSwap={swapBeside}
              onOpenInReader={(pid) => goPaper(pid)}
              onLinked={() => void api.paper(id).then(setPaper).catch(() => {})}
              onClose={() => {
                setBeside(null)
                setTwinEd(null)
                setCompare(null)
              }}
            />
          )}
          </div>
        )}

        {resumed && !inRecall && (
          <div className="resumed-note">
            picked up where you left off,{' '}
            {/* A place, so it goes there. It was drawn like a link and did
                nothing, which left no way back to it. */}
            <button
              className="mono"
              onClick={() => jumpMain(resumed.page, resumed.y)}
              title={`go to where you left off on p${resumed.page + 1}`}
            >
              p{resumed.page + 1}
            </button>
            <button
              onClick={() => {
                setResumed(null)
                // A jump like any other, so "← back to p67" is there to undo
                // it. Scrolling the stack directly skipped the back stack.
                jumpMain(0, 0)
              }}
            >
              start at the top
            </button>
            <button className="dismiss" onClick={() => setResumed(null)} aria-label="dismiss">
              ✕
            </button>
          </div>
        )}

        {(backStack.length > 0 || fwdStack.length > 0) && (
          <div className={`jump-pill${inRecall ? ' over-recall' : ''}`}>
            {backStack.length > 0 && (
              <button className="jump-back" onClick={goBack} title="back to where you were (⌘[)">
                ← back to <SpotLabel spot={backStack[backStack.length - 1]} />
              </button>
            )}
            {fwdStack.length > 0 && (
              <button className="jump-fwd" onClick={goForward} title="forward (⌘])">
                →{' '}
                {/* Named only when it stands alone — beside a labelled back
                    button the arrow is unambiguous and the pill stays small. */}
                {backStack.length === 0 && <SpotLabel spot={fwdStack[fwdStack.length - 1]} />}
              </button>
            )}
          </div>
        )}

        {/* The note in hand, whichever tab the panel is on: the next K acts on
            it, and state a keystroke will act on has to be on screen. */}
        {held && !inRecall && (
          <div className={`hold-pill${resumed ? ' low' : ''}`} role="status">
            <button className="hold-name" onClick={() => setTab('links')} title="show it in Links">
              <span aria-hidden="true">⛓</span> {held.title || 'untitled'}
            </button>
            <button
              onClick={() => stepLinked(-1)}
              disabled={heldHere.length === 0}
              title="previous passage ({)"
              aria-label="previous passage"
            >
              ‹
            </button>
            <span className="mono hold-count" title="its passages in this paper">
              {heldHere.length}
            </span>
            <button
              onClick={() => stepLinked(1)}
              disabled={heldHere.length === 0}
              title="next passage (})"
              aria-label="next passage"
            >
              ›
            </button>
            <span className="hold-hint">K links</span>
            <button className="dismiss" onClick={() => setHeld(null)} title="put the note down" aria-label="put the note down">
              ✕
            </button>
          </div>
        )}

        <aside className="inspector reader-panel">
          <div
            className="inspector-grip"
            onPointerDown={grabPanel}
            onDoubleClick={() => setPanelWidth(Math.round(PANEL_FRAC * (readerRef.current?.clientWidth || window.innerWidth)))}
            title="drag to resize · double-click to reset"
          />
          <Tabs
            tabs={[
              { key: 'guide' as const, label: 'Guide', n: guide?.beacons.length || undefined },
              // The paper retold as a short story, in its own order.
              { key: 'fine' as const, label: 'Fine read', title: 'The paper retold by the model as a short story, in its own order — a slower read than the Guide' },
              // Absent while the panel is detached: there is nothing behind the
              // tab then, and a tab that shows you nothing is a broken promise.
              ...(askDock === 'panel'
                ? [{ key: 'ask' as const, label: 'Ask ✦', n: askTurns || undefined }]
                : []),
              // Your open questions, beside the paper. This is the whole
              // mechanism: a question only makes an unrelated paper matter if
              // it is in front of you while you read that paper.
              { key: 'open' as const, label: 'Questions', n: openCount || undefined },
              { key: 'marks' as const, label: 'Marks', n: humanMarks.length },
              { key: 'tags' as const, label: 'Tags', n: (paper?.tags.length ?? 0) + tags.filter((t) => t.here > 0 && !t.name.startsWith('concept:')).length },
              // Your notes on this paper: notebook notes, on the paper or on passages of it.
              { key: 'links' as const, label: 'Notes on it', n: linked.length || undefined },
              ...(q.trim() || tab === 'find'
                ? [{ key: 'find' as const, label: 'Find', n: hits.length || undefined }]
                : []),
            ]}
            active={tab}
            onChange={setTab}
          />
          {/* The conversation is rendered in here from the foot of the view
              rather than nested in the body, and the slot stays mounted behind
              whichever tab is showing. Reading your marks for a minute, or
              pulling the panel loose, therefore does not take an answer that is
              still being written with it. */}
          {askDock === 'panel' && (
            <div className={`ask-slot${askInPanel ? '' : ' off'}`} ref={setAskSlot} />
          )}
          <div className={`inspector-body${askInPanel ? ' off' : ''}`}>
            {/* Your judgement first: what you concluded last time, before the
                paper's standing and the AI's story of it. */}
            {tab === 'guide' && (
              <VerdictCard paperId={paper.id} paperTitle={paper.title} tick={verdictTick} onCited={setCited}
                claims={abstractClaims} writable projectId={useStore.getState().projectId} />
            )}
            {flash && (
              <style key={flash.n}>{`.note-slip[data-mark="${flash.id}"],.mark[data-mark="${flash.id}"]{animation:wb-flash 1.4s ease-out 2}`}</style>
            )}
            {cited.length > 0 && (
              <style>{`${cited.map((m) => `.note-slip[data-mark="${m.replace(/[^A-Za-z0-9_]/g, '')}"]`).join(',')}{box-shadow:0 0 0 2px var(--accent),0 0 10px -2px var(--accent)!important}`}</style>
            )}
            {tab === 'guide' && <StandingCard paperId={paper.id} compact />}
            {/* With a story, the predecessors are its first stop; without
                one, a card of their own. */}
            {tab === 'guide' && !(guide?.anchors?.length) && sparkedBy(false)}
            {tab === 'guide' && (
              <GuidePanel
                paperId={paper.id}
                guide={guide}
                running={guiding}
                heldUntil={guideJob?.status === 'queued' ? guideJob.run_after ?? '' : ''}
                provider={aiChoice}
                providers={providers}
                onProvider={chooseProvider}
                onRun={runGuide}
                onAnchors={runAnchors}
                onAnchorView={runAnchorView}
                same={sameGuide === guideAsk}
                onClear={clearGuide}
                onAsk={() => openAsk()}
                onJump={(b) => {
                  setActiveMark(b.id)
                  jumpTo(b.page, markBox(b).y)
                }}
                onJumpPage={(page, y) => jumpTo(page, y ?? 0)}
                onFollow={followRef}
                concepts={concepts}
                onOpenPaper={(pid) => goPaper(pid)}
                onOpenBeside={openBeside}
                sparked={(guide?.anchors?.length ?? 0) > 0 ? sparkedBy(true) : undefined}
                yourLinks={marks.filter((m) => m.origin !== 'ai' && (m.role === 'dig' || /\]\(#\/paper\//.test(m.comment || ''))).sort((a, b) => a.page - b.page)}
                sparkedCount={paper.predecessors?.length ?? 0}
                similar={
                  <SimilarPapers
                    paperId={paper.id}
                    projectId={projectId}
                    named={namedRefs}
                    onOpenPaper={(pid) => goPaper(pid)}
                  />
                }
              />
            )}

            {tab === 'fine' && <FineReadPanel paperId={paper.id}
              onJumpPage={(page) => edition === 'fine'
                // Its p.N are the paper's pages: go back to the paper for them.
                ? navigate(`/paper/${id}?page=${page + 1}`, { replace: true })
                : jumpTo(page, 0)}
              onPages={edition === 'fine' ? undefined : () => navigate(`/paper/${id}?ed=fine&page=1`)} />}

            {tab === 'marks' && (
              <MarkList
                marks={humanMarks}
                tags={tags}
                active={activeMark}
                onPick={scrollToMark}
                onPatch={patchMark}
                onDelete={(aid) => void deleteMarks([aid])}
                onRecall={toggleRecall}
              />
            )}
            {tab === 'open' && (
              <Questions
                compact
                onChanged={() => setOpenCount((n) => Math.max(0, n - 1))}
                onCollide={(question) =>
                  setThinking({
                    kind: 'insight',
                    body: '',
                    anchor: {
                      target_kind: 'thought',
                      target_id: question.id,
                      label: question.title,
                      relation: 'answers',
                      why: '',
                    },
                    extraAnchors: [{
                      target_kind: 'paper',
                      target_id: id,
                      label: paper?.title ?? '',
                      relation: 'prompted_by',
                      why: '',
                    }],
                  })
                }
              />
            )}
            {tab === 'tags' && (
              <TagPanel
                tags={tags}
                marks={marks}
                paperId={id}
                focus={focusTags}
                active={activeMark ?? ''}
                recalled={recallTags}
                onFocus={toggleFocus}
                onClearFocus={clearFocus}
                onRecall={toggleRecall}
                onClearRecall={() => setRecallTags([])}
                onJump={scrollToMark}
                onOpenPaper={(pid) => goPaper(pid)}
                onOpenBeside={openBeside}
                onRename={renameTag}
                onDrop={dropTag}
                paper={paper}
                onPaperTags={savePaperTags}
              />
            )}
            {tab === 'links' && (
              <div className="notes-head">
                <button className="btn tiny" onClick={startThought}
                  title="Write a note on this paper — it goes in your notebook, linked here (⇧T)">
                  ✎ new note on this paper
                </button>
              </div>
            )}
            {tab === 'links' && (
              <LinkPanel
                notes={linked}
                held={held}
                paperId={id}
                marks={marks}
                onHold={setHeld}
                onJump={(page, y) => jumpTo(page, y)}
                onSecond={openCompare}
                onOpenPaper={(pid, page) => goPaper(pid, { page })}
                onOpenBeside={openBeside}
                onUnlink={(nid, mid) => void unlink(nid, mid)}
                onEdit={editLinked}
                onDelete={(nid) => void dropLinked(nid)}
                onAsk={askLinked}
                onNotebook={(n) => goNote(n.id, n.title || 'Note')}
                onStep={stepLinked}
                onOpenEditor={(n) => {
                  // A take opens in its own editor, on the Guide; any other
                  // note in the full composer.
                  if ((n.tags ?? []).includes('verdict')) {
                    setTab('guide')
                    window.setTimeout(() => window.dispatchEvent(new CustomEvent('wb-edit-take', { detail: { paperId: id } })), 0)
                    return
                  }
                  setThinking({ body: n.body, tags: n.tags ?? [], edit: n.id })
                }}
              />
            )}
            {/* What the app made or imported about the paper (older write-ups,
                kept answers from before notes, Zotero comments) — with the
                notes, not in the Guide. */}
            {tab === 'links' && <PaperExtras paperId={id} />}
            {tab === 'find' && (
              <FindPanel q={q} hits={hits} loading={finding} truncated={truncated} activeIndex={hitIndex} onPick={goToHit} />
            )}
          </div>
        </aside>
      </div>

      {/* Mounted whenever it has somewhere to be: always when docked, and while
          it is open when detached. One element in one place in the tree either
          way, so moving it between the two does not restart the conversation. */}
      {paper && (askDock === 'panel' || askOpen) && (
        <AskPanel
          paperId={id}
          paperTitle={paper.title}
          provider={aiChoice}
          providers={providers}
          onProvider={chooseProvider}
          seed={askSeed}
          dock={askDock}
          slot={askSlot}
          onDock={dockAsk}
          showing={askShowing}
          onClose={() => setAskOpen(false)}
          onJumpPage={(page) => jumpTo(page, 0)}
          onKept={() => api.paper(id).then(setPaper)}
          onKeepAsNote={(draft, done) => {
            // Kept answers land in the composer, yours to cut down, tag
            // (idea, limitation, …) and save — not straight into a note.
            keepDone.current = done
            setThinking({
              body: draft.body,
              anchor: { target_kind: 'paper', target_id: id, label: paper?.title ?? '', relation: 'prompted_by', why: 'asked' },
            })
          }}
          onTurns={setAskTurns}
        />
      )}

      {sel && !inRecall && (
        <SelectionBar
          sel={sel}
          color={color}
          onMark={markSelection}
          onDismiss={() => setSel(null)}
          onThink={() => startThought()}
          onIdea={() => void ideaFromSelection(sel.pages)}
          onRole={(r) => void roleFromSelection(sel.pages, r)}
          onConcept={sel.text.trim().length <= 120 ? () => void conceptFromSelection(sel.pages, sel.text) : undefined}
          onAddPaper={looksLikeReference(sel.text) ? () => {
            const text = sel.text
            setSel(null)
            window.getSelection()?.removeAllRanges()
            void addPaperFrom(text, projectId)
          } : undefined}
          onLink={() => void linkSelection(sel.pages)}
          linkTo={held ? held.title || 'untitled' : undefined}
          onAsk={() => {
            const page = sel.pages[0]?.page ?? 0
            openAsk(
              `About this passage on p${page + 1}:\n\n"${sel.text.slice(0, 900)}"\n\n` +
                `What does it actually mean, and why does it matter in this paper?`,
            )
            setSel(null)
            window.getSelection()?.removeAllRanges()
          }}
        />
      )}

      {thinking && (
        <Composer
          seed={thinking}
          onClose={() => {
            keepDone.current = null
            setThinking(null)
          }}
          onSaved={() => {
            const edited = !!thinking.edit
            setVerdictTick((n) => n + 1)
            keepDone.current?.()
            keepDone.current = null
            setThinking(null)
            void refreshLinked()
            if (!edited) useStore.getState().toast('Written down — it is in the Notebook', 'ok')
          }}
        />
      )}
    </div>
  )
}

const EMPTY: number[][] = []
const NO_LINKS: DocLink[] = []
/** Shared empties, so a page with nothing on it is handed the same array every
 *  render and can skip re-rendering entirely. */
const NO_MARKS: Annotation[] = []
const NO_HITS: SearchHit[] = []
const NO_SLIPS: LinkSlip[] = []
