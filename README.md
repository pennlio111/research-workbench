# Research Workbench

**A research portfolio manager that treats every project as a search tree, and
the literature as the ground it searches over.**

One local app for the whole loop: collect papers, read and mark them up, have a
model parse each one into *what changed and what it built on*, see the library
as maps of what sits near what and what grew out of what, put an idea in front
of a room of critical reviewers, and commit what survives onto the project's
trajectory.

Works across every project you have — research and dev alike. Connect a repo and
it shows the trajectory and roadmap the
[mcts-trajectory](https://github.com/pennlio111/mcts-trajectory) plugin keeps
there, so an existing history is on screen the moment it is connected.

---

## At a glance

### How the content is organized

Everything lives in one local library. **Projects** are views onto it, not
folders: a paper can sit in several projects, and a note belongs to none until
you tie it to something. What connects things is an explicit **link** — a mark
on a passage, a tie from a note, the papers an idea was made from.

```mermaid
flowchart LR
  subgraph LIB["Library — shared by every project"]
    P["📄 Paper<br/>PDF · metadata · AI read<br/>(story, parts, claims)"]
    M["🖍 Marks<br/>highlight · claim · challenge<br/>dig · example · idea"]
    T["✅ Your take<br/>+ / = / − · claim answers<br/>compare · cover stamp"]
    P --> M --> T
  end
  subgraph NB["Notebook — yours"]
    N["✎ Note<br/>text · drawing · tags"]
    Q["? Open question"]
  end
  subgraph PRJ["Project — /p/&lt;key&gt;"]
    S["🍳 Studio<br/>pantry → pot → served"]
    I["💡 Idea<br/>served · exploring"]
    TR["🌳 Trajectory<br/>state → action → observation"]
  end
  P -. "filed in (many-to-many)" .-> PRJ
  N -- "anchor: relation + why" --> P
  N -- anchor --> M
  N -- anchor --> I
  P & N & M --> S
  S --> I -- graduates --> TR
  TR <-. ".ai_trajectory.json / wb CLI" .-> REPO[("your code repo")]
```

| Thing | What it is | Where you see it |
|---|---|---|
| **Paper** | A PDF plus metadata and the app's own reading of it: the story, its parts, its claims | Library, reader, Papers map |
| **Mark** | A passage you (or the guided read) marked, with a role and a note | On the page; the reader's Marks panel |
| **Take** | Your verdict on a paper: `+`/`=`/`−` lines, answers to its claims, comparisons | The reader's panel; stamped on the cover |
| **Note** | Your own writing and drawing, tied to papers, marks, ideas or "outside" things | Notebook; opens as its own page and tab |
| **Idea** | Something cooked in the Studio from papers and notes, carrying what it was made from | The pass: Served → Exploring |
| **Trajectory** | The project's history as a tree of steps, mirrored to the repo | Trajectory, the project page, `wb` |

### Main functions, with an example each

| Function | Example |
|---|---|
| **Capture** — one box for papers and thoughts | `⌘N`, paste an arXiv id or DOI → the paper is fetched, read and filed into the project you are in |
| **Search & Ask the library** — `⌘K` over everything | "which papers use reflection instead of RL?" → an answer with citations to the exact pages |
| **Guided reading** — the story, the parts, beacons on key paragraphs | Open a 40-page paper and read its four-line story and the six paragraphs that carry it, first |
| **Reader** — vector PDF, marking tools, thumbnails, Ask about a figure | Select a sentence, mark it **claim**; snip a table with `I` and ask "what is the baseline here?" |
| **Your take** — a verdict per paper | `+ halves training cost at equal accuracy` / `- only two datasets`; answer the claim *"beats the baseline"* → **partly** |
| **Multi-view** — up to three coloured windows | Read *Paper A* on the left with your summary note on the right; `C` opens the same paper twice |
| **Notebook** — notes, drawings, ties | Write "*Paper A* is *Paper B*'s trick applied to ranking", tie it to both papers with *why*, draw the pipeline |
| **Studio** — the kitchen for ideas | Put *Paper A*'s method, *Paper B*'s result and one section of your note in the pot → **Cook** → ideas served, each listing what it was made from |
| **Review room** — critical reviewers on one idea | Send an Exploring idea in; reviewers argue its novelty and risks and each turn ends in a verdict |
| **Papers map** — what sits near what, and what grew out of what | See that *Paper B* grew out of *Paper A* on a time axis; the predecessors you do not have yet are on the map too |
| **Trajectory** — the project's search tree | Graduate an idea into an action; log "ran 100 seeds, no signal" with `wb did "..."` from the repo |

### A day with it, end to end

1. On a project's page, *what would help most* says two papers are
   unread. Click it; they are read in the background.
2. Open *Paper A* in its tab. Read the story, follow the beacons, mark one line a
   **challenge** ("only two datasets"). `N` for thumbnails, jump to the results table.
3. Write your **take**: two `+`, one `−`, and answer the abstract's claims. The
   cover now carries the stamp.
4. `⇧T` on a passage starts a **note**; sketch its pipeline in it. Hold
   *Paper B* beside it in a second window to check the comparison.
5. In the **Studio**, put both papers and a section of your note in the pot.
   **Cook**. Three ideas are served; drag one to **Exploring**, **clear tasted**
   on the rest.
6. Graduate it onto the **trajectory**. In the repo, `wb did "first run: ..."`
   logs what happened, and the loose ends it raises are waiting next time.

---

## Install

```bash
git clone https://github.com/pennlio111/research-workbench.git && cd research-workbench
make quickstart
```

It checks for node and `uv` (or Python 3.12) first, builds what is missing, starts
one server on `:8420` and opens the window; run again, it only raises the window.
Nothing is required to start — no keys, no accounts. Add a model in
**Settings → Providers** when you want papers read.

Everything you make lives in `~/.research-workbench/` — one SQLite database, the
PDF store and `config.json` (your keys, chmod 600). Back that folder up and you
have backed up everything; `RESEARCH_WORKBENCH_HOME` moves it.

| Also | |
|---|---|
| `make dev` | API + Vite with reload, for changing the frontend |
| `make install-app` | A Mac app in `/Applications` that starts and stops the server |
| `make passcode && make remote` | Open it on an iPad over your tailnet, behind a passcode |
| `make dist` | A privacy-checked zip for someone to try (`TESTERS.md`) |

Details: [docs/install.md](docs/install.md).

## From your repos: `wb`

`wb` is the workbench from any terminal; it knows the project from the directory.

```bash
make install-cli        # wb into ~/.local/bin
make install-skill      # the research-workbench skill and /wb command for Claude Code

cd ~/code/my-project
wb init                 # connect this repo
wb here                 # where it stands: next step, roadmap, open ideas, loose ends
wb capture <arxiv-id>   # a paper — fetched and read in the background
wb know "distillation"  # every page, note and highlight that mentions it
wb did "dropped the extra layer — no gain"
```

More: [docs/using.md](docs/using.md#using-it-from-another-repo).

## Trajectory and roadmap

A project bound to a repo shows what that repo records, read-only:

- **Trajectory** — every step as State → Action → Observation, dead ends
  included, from `.ai_trajectory.json`.
- **Roadmap** — the road to the project's north star from
  `.research/roadmap.json`: lanes of work, items done / active / planned /
  blocked and what each depends on. Hover an item to see what it needs and what
  it unlocks; the page and `wb here` say what would make the roadmap clearer.

Both files are written in the repo by the
[mcts-trajectory](https://github.com/pennlio111/mcts-trajectory) plugin, which
logs a step and moves the roadmap item it belongs to in one commit. The
workbench reads them; it writes the trajectory back only if you turn that on for
a project, and never writes the roadmap. Format:
[RAW_FORMAT](https://github.com/pennlio111/mcts-trajectory/blob/main/docs/RAW_FORMAT.md),
[ROADMAP_FORMAT](https://github.com/pennlio111/mcts-trajectory/blob/main/docs/ROADMAP_FORMAT.md).

## Models

Any OpenAI-compatible endpoint, Anthropic, or your own hardware (vLLM, Ollama,
LM Studio, llama.cpp). Each kind of work can go to a different model
(Settings → Job routing), every prompt is readable in Settings → Prompts, and
what it costs is on screen. Bulk work can wait for a provider's off-peak hours.
Details: [docs/models.md](docs/models.md).

## Your data

Local by default: nothing leaves the machine except calls to the model and
metadata providers you configured. Everything exports — a research log (`.md`),
a re-importable bundle (`.json`), BibTeX, maps as `.svg` / `.png`, diagrams as
Mermaid. See [docs/using.md](docs/using.md#taking-it-with-you).

## Documentation

| | |
|---|---|
| [Install and run](docs/install.md) | Quickstart, the Mac app, tester zips, the iPad and its lock |
| [Day to day](docs/using.md) | Capture, tabs and windows, suggestions, costs, `wb`, exports |
| [Reading](docs/reading.md) | Search and Ask, what to read next, the library and reader, the guided read, fine read |
| [The notebook](docs/notebook.md) | Notes, anchors, drawings, open questions |
| [Projects](docs/projects.md) | Papers map, Studio, the review room, trajectory, roadmap, Discover |
| [Models](docs/models.md) | Providers, routing, caching, off-peak |
| [Code layout](docs/layout.md) | Where everything lives |

## License

MIT — see [LICENSE](LICENSE).
