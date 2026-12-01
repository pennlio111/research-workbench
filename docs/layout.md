# Code layout

[← README](../README.md)

```
backend/
  settings.py            ~/.research-workbench layout, config, key import
  models.py              Library / Knowledge / Work — three layers, kept separate
  db.py                  SQLite + additive auto-migration
  api/                   one router per concern:
                           papers      the library: listing, adding, importing, one paper
                           documents   a paper's PDF and editions (中文, fine read), pages, find
                           marks       highlights, mark tags, recall
                           reading     guided read, fine read, Ask, notes, analysis
                           concepts    concept maps and the shared vocabulary
                         and projects · knowledge · studio · corpus · home ·
                         system · auth · notebook · digest · trace
  main.py                the app, the write-retry middleware, the passcode gate
  services/
    auth.py              the lock: passcode digest, session tokens, is-it-local
    llm.py               provider layer (OpenAI-compatible + Anthropic)
    prompts.py           every model-facing instruction, including the six axes
    discussion.py        the review protocol
    ingest.py            resolve → dedupe → store → PDF → text → parse → link
    metadata.py          arXiv / Crossref / OpenAlex / OpenReview, keyless
    pdf.py               render, word boxes, search, links, quote anchoring
    guide.py             the story, the chunks, the beacons, the grounded chat
    search.py            FTS5 index over pages, notes, marks and parses
    corpus.py            cross-paper answers and synthesis, with citations
    queue.py             what to read next, and why
    embed.py             clustering and similarity
    graphlayout.py       deterministic layered DAG layout
    matching.py          fuzzy title matching for reference resolution
    trajectory_io.py     lossless .ai_trajectory.json round-trip
    repo_sync.py         what a repo says: reload, read-only guard, guarded export, status
    roadmap_json.py      the repo's roadmap: read, checked, never written
frontend/src/
  viewport.ts            the one breakpoint JavaScript also needs to know
  styles/touch.css       tablets, coarse pointers, safe areas, the rail drawer
  components/Lock.tsx    the gate in front of the router, and the passcode screen
  components/Palette.tsx ⌘K over everything
  components/Grep.tsx    ⌘F: every line, everywhere (services/grep.py)
  components/Inbox.tsx   notices and work held for off-peak (services/sweep.py, notices.py)
  desk.ts                the tabs, and the windows beside the page (split, colours, active)
  components/SplitPane.tsx  one window: the page in a frame, its rail
  components/notebook/   Composer · Drawing (Excalidraw + its outline in words) ·
                         AnchorPicker · ThoughtCard · NoteThumb ·
                         Backlinks · Questions
  components/studio/     Materials (pantry, prep cards, pot) · Board (the pass) ·
                         Gaps · Review
  components/trajectory/ the trajectory map: orientation, layout, run folding
  components/map/        the papers map's layout
  components/reader/     PageView (canvas + text layer + tools) · Compare ·
                         Recall · Guide · Ask · MarkPopover · Linked (one note,
                         many passages) · PageThumbs · take / TakeEditor /
                         CoverStamp (your take) · selection · ink · useUndo
  views/                 Dashboard · Project · Roadmap · Trajectory · DiscoverPage ·
                         Library · NotesShelf · PapersMap · Reader · Notebook ·
                         NoteReader · ConceptBank · ConceptMap · Studio · Discuss ·
                         Search · Settings
scripts/
  quickstart.sh          cold machine to a running workbench, in one command
  dev.sh                 both servers; HOST=0.0.0.0 opens them to the network
  remote.sh              build, publish to the tailnet, print where to open it
  passcode.py            set, change or clear the lock
  make_app.sh            build Workbench.app — icon, plist, and one clang call
  app_main.m             the app itself: owns the icon, the window and the quit
  stop.sh                stop whatever is serving on the port
  icons.py               redraw the home-screen icons from the rail's mark
```

## Notes

- Maps are laid out deterministically, never by force simulation: the same tree
  gives the same picture every time, which is the point of a map you are trying
  to build a mental model of.
- Once you move the camera, it is yours — auto-fit only resumes when the graph
  itself changes.
- Nothing leaves the machine except calls to the model and metadata provider you
  configured.
