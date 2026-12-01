# Day to day

[← README](../README.md) · How the app behaves while you work, using it from another repo with `wb`, and taking your data with you.

## How it works day to day

**Capture is one box.** `⌘N` anywhere. Paste an arXiv id, a DOI, a link — or just
type the idea. It reads what you gave it and routes it; there is no type to pick
at the moment you are least willing to pick one. First line becomes the title,
the rest are your notes.

**A step costs one sentence.** Type what you just did — *“re-ran the ablation on
5 seeds, accuracy 81.2 vs 81.0, so the extra layer does nothing”* — and pick
**Step**. It is written into the trajectory as action → what it showed → where
that leaves the project, with the loose ends it raises attached. No form. That
is the whole reason a log survives a long project. `wb did "..."` does the same
from a terminal.

**Then it gets on with it.** A paper that arrives is fetched, text-extracted,
read into an advance record, linked into the lineage, and the clusters regroup —
without you clicking anything. That work is back-stage but not hidden: the
activity panel shows what ran, what it found, and what failed, attributed to the
workbench, the review room, or you. All of it is opt-out in Settings →
Automation, because an import that quietly spends API budget was not asked for.

**The portfolio is every project; each project is a place.** The home page is
the portfolio: a card per project — what it is about, where its trajectory
stands, its repo, how many papers, nodes, open ideas and thoughts — and the only
place a project is started, from nothing or from a repo that already keeps an
`.ai_trajectory.json`. Below the cards, Capture → Digest → Connect → Decide →
Log counted across the whole library, and what happened since you were last
here.

Each project has its own address, `/p/<key>`, and its screens sit under it,
grouped into four tabs in the order the work is done:

| Tab | Screens |
|---|---|
| **Track** | Overview · Roadmap · Trajectory · Discover |
| **Read** | Library · Notes · Papers map |
| **Think** | Notebook · Concept bank · Concept map |
| **Make** | Studio · Discussion |

Each tab opens on the screen you last used in it. The rail is where moving
between projects happens, and the top of the page is left to the tabs. A
project's own page (its Overview) carries its
arc, the one thing that would help most right now, what to read next and the
loose ends, plus what you do *to* the project — find it papers, download its
log and `.bib`, rename it, point it at a repo folder, delete it. *All papers*
and *Search* sit above the projects because they belong to none of them. Old
addresses like `/library` or `/trajectory` still work: they open that screen in
the project you were last in.

**Tabs, and up to three windows.** Every paper, every note and every project is
a tab, as in a browser: going somewhere opens its tab or brings it forward, so
nothing you had open is lost by clicking away. A tab's second line says which
screen of the project it is on (*My project › Overview*). Tabs keep their place — come
back to a paper and it is on the page you left.

**⧉** (or `⇧C`) puts any paper, note or tab in another **window** beside or under
the one you are on, up to three. Each window has a colour, and so does its tab,
so what is on screen is never a guess. Click into a window to make it the active
one: a tab clicked next is shown there; with none active, it opens a new window.
Each window's rail moves it left or right, turns the row into a column, or
closes it; closing the first window promotes the next. A window is the real
page, with every tool, just with the repeated toolbars folded away.

**Every suggestion can be handed over.** Each line under *what would help most*
carries the job that does it and a choice of model: read the unparsed papers, go
and fetch the cited works you do not have, put a finished review's actions on the
board. Click it and the row shows *running now* until the work it set off is
done — through a reload, a navigation, or a closed tab — then leaves the list.
The activity drawer holds the same thing in detail: what is queued, what is
running and for how long, what it produced, and a retry for anything that broke.

**What it costs is on screen.** Local and hosted are counted separately and never
added together, because they are not the same resource: one is free and slow, the
other billed and fast. The rail foot shows which model is answering and what has
been spent; Settings → Spend breaks it down by project, model and kind of work,
at rates you set yourself.

**Ideas do not have to be paper-shaped.** Most arrive as a line and three bullets
at the wrong moment, so a `spark` costs one keystroke and no form. It becomes a
node on the lineage map, sitting one step past the papers it leans on, and grows
into a full proposal only when it earns the effort. From there it commits onto
the trajectory as an action.

## Using it from another repo

The moment you are actually working is the moment you are somewhere else — in a
repo, in a terminal, mid-thought. `wb` is the thin end of the workbench, and it
knows which project you are in from the directory, so nothing has to be picked.

```bash
make install-cli        # links wb into ~/.local/bin

cd ~/code/my-project
wb init                 # connect this repo — folder name, README as opening state
wb sync --hook          # fold commits in from now on, without being asked
wb here                 # current state, what would help most, open ideas, loose ends
wb capture <arxiv-id>   # a paper — fetched and read in the background
wb capture "Reuse the eval harness for the new dataset
- the loader is dataset-agnostic"
wb know "distillation"  # every page, note and highlight that mentions it
wb ask "how do people distill rankers?"   # an answer, citing the pages
wb next                 # what to read next in this project, and why
wb did "dropped the extra layer, within 0.2pp of baseline — no gain"
wb step -a "Drop the extra layer" -o "Within 0.2pp of baseline" -v dead_end \
        -m acc=81.0 -s "Extra layer adds nothing on the small model"
wb log > NOTES.md
```

`wb init` is the whole setup: it creates the project, takes the opening state
from your README rather than asking you to retype it, and binds it to the git
root for good. `wb bind <key>` attaches a repo to a project that already exists.
Standard library only — it runs wherever `python3` does, with no venv.

`wb sync` folds commits made since the last sync into the log as one entry, and
`wb sync --hook --every 3` installs a post-commit hook that does it for you. It
batches, locks, and only advances its marker once something is written, so
nothing is logged twice and nothing is lost. Code movement is not a finding,
though — `wb did` is still where the real steps come from.

**Claude Code** picks this up too: `make install-skill` installs the
`research-workbench` skill and the `/wb` command, which teach it to check your
library before researching something, capture ideas you mention in passing, log
experiments it runs for you, and keep the repo's roadmap current.

## Taking it with you

A tool you cannot leave is a tool you should not adopt.

| Export | What it is |
|---|---|
| **Research log** (`.md`) | One document: what you tried in order, what came of it, what the papers said, your highlights, what is still open. Reads fine without this app. |
| **Bundle** (`.json`) | Everything, re-importable. Papers are matched on re-import rather than duplicated. |
| **Library** (`.bib`) | For anything that speaks BibTeX. |
| **Maps** (`.svg` / `.png`) | The `svg` and `png` buttons on any map. Vector, self-contained, editable in Illustrator or Figma — the whole graph, not the bit you were looking at. |
| **Diagrams** (`.mmd`) | Mermaid — renders as-is in GitHub, Notion and Obsidian. |

The map export resolves every colour and font to a literal value, drops the
camera transform, and frames the entire graph with a solid background, so the
file looks the same anywhere rather than only inside this app.

> If nothing appears in your Downloads folder, check
> `chrome://settings/downloads` — with *Ask where to save each file* on, Chrome
> opens a native save dialog instead.
