# Projects: papers map, Studio, review room, trajectory, roadmap, Discover

[← README](../README.md)

## Papers map — what sits near what, and what grew out of what

Parsing a paper reads it as one move in the search: the state of the field
before it, the action it took, what it observed, the state it left behind, and
— the important part — the specific prior works it advances past, each with the
concrete difference.

The **Papers map** draws the library two ways, switched in its toolbar:

- **Over time** — lines of work as trees on a real time axis: what grew out of
  what, from the parse, the citations and the predecessors each paper names.
  Predecessors you do *not* own appear too — the frontier just outside your
  collection, usually the papers you actually needed to read next.
- **Proximity** — what sits near what, and why. TF-IDF → SVD → KMeans with *k*
  chosen by silhouette, laid out with t-SNE: no API key and no model download,
  and it works the moment you have three papers with abstracts. A "shared
  vocabulary" mode groups by literal term overlap instead of latent structure,
  and the model names each cluster if one is configured.

## Studio — ideas, and a room that argues about them

The Studio is a kitchen. Papers, your notes, the highlights you sent from
reading and the open ends of the trajectory sit in the **pantry**. Click one to
**prep** it into a card — a paper's six parts, drafted from the guided read for
you to rewrite; a note's own sections, one per heading — and put the whole
card, one section or single points into the **pot**. Clicking a selected item
again takes it back out.

**Cook** hands the pot to the model, which serves ideas at **the pass**, each
saying what it was made from. Only cooked ideas are **Served**: a highlight is
an ingredient, not a dish. Drag a good one to **Exploring**, and from there it
graduates to the trajectory; ⊕ puts one back in the pot to cook again.
Dishes served since your last visit say *new*; **clear tasted** sets aside every
one you have seen and not used. Nothing is deleted — *n set aside* brings them
back.

Pick papers anywhere in the app and they collect into a **working set** that
survives navigation; in Studio it scopes gap analysis across the set and the
review room.

---

## The review room

Discussion is not free-form. A paper or an idea is put through **six axes**:

| | Axis | The question |
|---|---|---|
| ① | Motivation | Is the pain real, or an artefact of the chosen setting? |
| ② | Problem formulation | What is assumed, and which assumption breaks first? |
| ③ | Goal | Is the objective the real goal, or a measurable proxy? |
| ④ | Solution | Does the mechanism actually cause the claimed effect? |
| ⑤ | Results | Does the evidence support the claim as stated? |
| ⑥ | Conclusion & further work | Are the conclusions inside what was shown? |

Round one audits every selected axis exactly once — axes are assigned in code,
not left to the model, so coverage is guaranteed rather than hoped for. Later
rounds cross-examine, aimed at whichever axes came out worst.

Every turn carries a **verdict** (sound / weak / broken) and its own
**falsifier**: the observation that would overturn it. Reviewers have different
temperaments — Theorist, Empiricist, Critic, Engineer, Strategist — so the
arguments differ even when the axis does not.

The chair closes with a per-axis scorecard, the disagreements still live and
what would settle each, and 2–4 next actions aimed at the weakest axis. One
click puts those actions on the idea board; one more commits an idea to the
trajectory as an action node.

---

## Trajectory

Each project keeps the plugin's State → Action → Observation tree. Dead ends
stay on the map on purpose — that is the point of keeping a tree rather than a
log.

Long histories are the hard case, so the map has three controls:

- **Grain** — the full S→A→O chain, or states only.
- **Detail** — `trunk + excursions` keeps the line that reached where you are
  now and folds each excursion off it into one marker; `blocks` folds straight
  runs into phases; `auto` folds only while you are zoomed out; `all` draws
  everything. Click a folded block to open it.
- **Orientation** — depth runs down the page or across it. Both maps have this.

A 190-node history reads as a straight trunk with a handful of markers beside
it, and opens up as you zoom in.

The **Trajectory** draws one mark a step — what was tried, what it showed and
where it led — at three distances: bird's eye, cards, detail. A failed idea is *ruled out* when something
live came of it later, and a *dead end* where the line stopped. Ask of it by
outcome, topic, open questions, words or a stretch of the timeline, and either
highlight the answers or draw only those; point at a step to light what led to
it and what came of it. Keys: arrows walk, `/` search, `n` next match, `1 2 3`
distance, `f` fit. **map | list** switches to the same steps as a dated log.

A project bound to a repo with an `.ai_trajectory.json` **displays** that file:
it is loaded when the project is opened and again whenever its contents change
(compared by hash), steps are updated in place so linked papers stay linked, and
a broken or missing file leaves the last good copy on screen with the reason.
Logging and `Export to repo` are off for it; each is turned on per project in
its settings. An export refuses a file it has not loaded, shows both sides, and
puts the old file in `~/.research-workbench/backups/trajectory/` first. With
`.research/project.json` (the `research-log/1` standard) the Overview shows the
repo's focus, board, notes and links, and Studio its ideas, all read-only. A
project with no repo, or whose repo has no trajectory, works as it always has.

### Roadmap

The trajectory records what was done; the **Roadmap** (Track › Roadmap) is the
road ahead, read from the repo's `.research/roadmap.json`: one north star with
how it is measured and the target, lanes of work, and items that are done,
active, planned, blocked, parked or rejected, each with what it depends on. The
page leads with progress toward the north star and what is being resolved now,
then lays every lane out in dependency order; hover an item to light up what it
needs and what it unlocks, click it for its evidence and next step. Refs to
trajectory steps open there.

The file belongs to the repo and the workbench never writes it: it is kept with
the mcts-trajectory CLI (`trajectory roadmap init / set`, or a step's `roadmap`
block, so a step and the item it moves are committed together). What the
workbench does is check it: structure (ids, statuses, dependencies, cycles) and clarity — a north
star with no target, open work that leads nowhere, an active item with no next
step, a roadmap left stale while steps pile up. Those show on the page and in
`wb here`, so whoever works in the repo sees them at the start of a session.

## Discover

Track › Discover looks each week for new papers near the project, steered by the
papers you rated best in it, and shows them one at a time: what it does, why it
might matter here, the whole abstract. Keep (`K`) or dismiss (`D`); `J` and
`←` / `→` step through without deciding. It can be turned off per project, and
"look now" runs it at once.
