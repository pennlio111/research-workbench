---
name: research-workbench
description: >-
  Read from and write to the user's research workbench (papers, lineage, ideas,
  project trajectory) from inside any repo, via the `wb` CLI. Use when the user
  asks what they already know about a topic, wants a paper or idea captured,
  wants an experiment logged, asks "where am I on this project", or when you are
  about to research something they may already have in their library. Also use
  after running an experiment for them, to record the result. Triggers on:
  "what do I know about", "capture this", "log this step", "where am I",
  "add this paper", "my library", "my ideas", "research log", "wb".
---

# Research workbench

The user runs a local research workbench: one library of papers, a parsed
lineage of what advanced past what, an idea board, and a State → Action →
Observation trajectory per project. It lives at `http://127.0.0.1:8420` and is
reachable from any repo through the `wb` command.

Projects are bound to repos, so **`wb` already knows which project this
directory belongs to** — never ask the user to pick one unless `wb` says it
cannot tell.

## Use it before you research something

If the user asks about a topic, check what they already have before searching
the web. It is faster, and it is their own reading:

```bash
wb know "calibration"          # their library, with each paper's key advance
wb know "event detection" --all  # across every project, not just this repo
wb find "temporal knowledge graphs"   # arXiv, for things they do not have
```

If `wb know` returns something, cite *their* papers rather than starting from
scratch, and say which of their papers it came from.

## Capture, so the thought is not lost

When the user says something that is clearly an idea worth keeping, or hands you
a paper reference, put it in. One command handles both — an arXiv id, DOI or URL
becomes a paper (fetched and parsed automatically in the background); anything
else becomes an idea.

```bash
wb capture <arxiv-id>
wb capture "Reuse the eval harness for the new dataset
- the loader is dataset-agnostic
- kills it: the new dataset has no held-out split"
```

Do this without being asked when the user articulates a genuine research idea in
passing, and tell them you did. Do **not** capture routine implementation chatter.

## Log what actually happened

After running an experiment for the user, record it. This is what keeps their
research log honest — especially the failures, which is the whole point of
keeping a tree rather than a list.

**Where depends on the repo.** If it has an `.ai_trajectory.json`, that file is
the record and the workbench only displays it: log with the mcts-trajectory CLI,
in the repo, and the workbench reloads by itself. `wb step`, `wb did` and
`wb sync` refuse there, because the next reload would erase what they wrote. Do
not turn "Log steps here" on to get round that; it is the user's setting.

If there is no trajectory file, the workbench is the record, and you log here:

```bash
wb step -a "Shuffled news timestamps on the 2015-2020 replication" \
        -y "If shuffled news gives the same returns, news carries no signal" \
        -o "Shuffled returns within 0.3pp of real" \
        -v dead_end \
        -m sharpe_real=0.61 -m sharpe_shuffled=0.59 \
        -s "News-only edge disproven on equities"
```

Add `--human-h 3 --agent-h 1 --machine-h 12` when the hours were measured or noted; leave out
what was not, and never estimate. `-v` is the verdict: `success | dead_end | insight | neutral | pending`. Record
dead ends as dead ends; a trajectory that only contains wins is useless three
weeks later. `-s` is the resulting state — leave it out if the step did not move
the project anywhere new.

## Where the work stands lives in the repo

The standard is `research-log/1`. In short:

- `.ai_trajectory.json` — every step, dead ends included. Written only through
  the mcts-trajectory CLI (see its `docs/RAW_FORMAT.md` for what each field
  means and how notes are dated so they show in the Log tab).
- `.research/project.json` — focus, the board (`todo | doing | blocked | done`,
  who, and why for blocked), and which notes and links to show.
- `.research/decisions.md`, `reflection.md`, `ideas.md` — the working history,
  listed in `project.json` under `notes` with those kinds. One idea per `##`
  heading.

- `.research/roadmap.json` — the road to the north star (see "The roadmap" below).

Update them at milestones and at the end of a session, then run `trajectory check`
in the repo: it says what would load or read wrong here (branch points, missing
observations, a board item that points at nothing) while it is still easy to fix. The workbench shows the
board and notes on the project's Overview, and the ideas in Studio, where the
user copies one onto the board if they want it. It writes nothing to the repo.
Import nothing into the Notebook, and add no paper without the user's yes.

## The roadmap

The trajectory records what was done; `.research/roadmap.json` is the road
ahead, shown on the project's Track › Roadmap. Every bound repo keeps one. It is
written with the mcts-trajectory CLI, never by hand and never by the workbench —
format and rules in that plugin's `docs/ROADMAP_FORMAT.md`:

```bash
trajectory roadmap init --title "<end goal>" --metric "<how measured>" --target "<what counts>" --lanes "A,B"
trajectory roadmap set D1 --lane A --title "<a few words>" --status active --why "<link to the goal>" --next "<step>"
trajectory roadmap set M1 --lane A --title "<milestone>" --kind milestone --depends D1 --star
trajectory roadmap            # validate, print advice, render
```

A step that moves an item carries a `roadmap` block in its proposal
(`{"item": "D1", "status": "done", "evidence": "...", "next": "..."}`), and
`commit` updates both together.

If `wb here` says there is no roadmap, start one before the next piece of work —
asking the user for the north star's metric and target rather than inventing
them. When `wb here` or `trajectory roadmap` lists advice (open work that leads
nowhere, an active item with no `next`, a stale roadmap), fix what is factual and
ask the user about anything that changes the plan itself: what depends on what,
what gets parked.

## Orientation

```bash
wb here      # current state, what would help most, open ideas, loose ends
wb ideas     # the board
wb idea <id or words>          # one idea in full, with its dated trace
wb idea <id> -n "what changed" # add a dated note to an idea already there
wb jobs      # background parsing/clustering the workbench is doing
wb log       # the whole research log as markdown
wb open lineage   # open the map in a browser
```

Start with `wb here` when the user asks where a project stands, or when you pick
up work in a repo you have not touched this session — it will tell you what is
open and what the last thing tried was.

## Sub-projects, and what "landed" means

A piece of a project with its own board and line of steps is a **sub-project**
(`research-log/1.2`): a folder in the parent's repo, at most two levels down,
with its own `.research/project.json` that names `"parent": "<parent key>"` and
its own `.ai_trajectory.json` written with `trajectory --repo <folder>`. Log the
opening as one step in the parent's trajectory. `trajectory --repo <folder>
check` verifies the parent name.

Nothing is registered by hand. Once the folder is **landed** (committed on the
branch checked out where the workbench is bound, not just in a worktree), the
project list adopts it and nests it under its parent; its pages reload by hash
when read and every 15 s while open. Inside the folder, `wb` finds the
sub-project (the deepest bound folder wins). The repo's pre-commit hook
(`scripts/hooks/pre-commit`) runs `trajectory check` on the root and every
sub-project when a record changes.

`wb` is `~/.local/bin/wb`. If `wb --help` shows wandb commands, a conda env's
`wb` (wandb's alias) is ahead on PATH; call `~/.local/bin/wb` directly.

## When it is not running

`wb` exits with a clear message if the workbench is down. Do not try to work
around it by writing to files; just tell the user:

```
cd <your research-workbench checkout> && make quickstart
```

## A repo that is not connected yet

If `wb here` says the directory is not bound to a project, connect it — one
command, nothing to fill in. The name comes from the folder and the opening
state from the repo's README:

```bash
wb init                      # or: wb init "Nicer Project Name"
wb bind <project-key>        # instead, if the project already exists
```

A repo with an `.ai_trajectory.json` is loaded as it is bound, and stays in step
from then on; there is nothing to import and nothing to hook up. To start the
record in a new repo: `trajectory init`, then a `.research/project.json` copied
from a repo that has one, with its board emptied and its name and notes changed.

Only where there is no trajectory file, offer to fold their commits in:

```bash
wb sync                      # log commits made since the last sync
wb sync --hook --every 3     # post-commit hook, one entry per 3 commits
```

`wb sync` is deterministic and free; add `-w` to have a model write the batch up
as a proper step. It is for *code movement* — real findings still go through
`wb did`, which is the one that matters.
