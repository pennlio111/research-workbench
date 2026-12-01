# Reading: search, the library, the reader and the guided read

[← README](../README.md)

## Search — the library as one thing

Everything else in the app is scoped to one paper: the reader, the guide, the
grounded chat. That is the right unit for reading and the wrong one for *using*
a collection, because the question you have mid-task — "what do I already know
about distillation?" — is asked of all of it at once.

`⌘K` searches the text of every paper you have stored, plus your own notes,
your highlights and the parsed records. Not titles and abstracts: the pages. A
hit carries the page it is on and a line of context, and clicking it opens the
reader there. Filter to *your* words alone when the question is really "did I
already write this down".

The index is SQLite's own FTS5 — no key, no model, no download, and it builds
itself in the background. It stems, so *distilled* finds *distillation*, and it
loosens to any-of-these-words rather than returning nothing when all of them
never co-occur.

**Ask the library.** Beside the results, the same question put to a model —
which is handed the retrieved passages, not summaries of the papers, and told to
cite them. Every claim comes back tagged `[S3]`, and every tag is a link to that
page of that PDF. The passages stay on screen next to the answer on purpose: the
honest failure of any such answer is being built confidently on the wrong four
papers, and seeing what was retrieved is the cheap defence.

**Writing out of it.** A synthesis is the same machinery with more patience: ask
a question, get a cited literature section organised by idea rather than paper by
paper, ending in what the papers disagree about and what is still open. It is
saved as a note, so it is yours to edit.

Everything cross-paper now runs on retrieved passages — gap analysis, idea
generation, the review room. A reviewer arguing that the evidence does not
support the claim needs the evidence, not a paraphrase of it.

## What to read next

A hundred-paper library is not short of material, it is short of an *order*. The
dashboard ranks what you already own against what the project is currently trying
to answer — its live state, its open questions, the ideas on the board — and says
why each paper is where it is: *cited by 3 papers you have read · matches
"retrieval", "ranking"*.

Terms are weighted by how rare they are across your library, which is the part
that makes it work. A project describes itself in words like "performance" as
much as in words like "distillation"; the first kind is in every paper and
separates nothing, and no hand-written stop list catches them all. Rarity does,
and adapts to a library about anything.

A queue that cannot say why a paper is at the top is one you scroll past, so the
reason is the point, not decoration. `wb next` asks the same thing from a
terminal.

## Library — Zotero-shaped, with a reader

Add papers by arXiv id, DOI, OpenReview link, plain URL, a direct PDF link,
pasted BibTeX, a dropped-in local PDF, or a whole Zotero library. Metadata comes from arXiv, Crossref and OpenAlex
— all keyless. PDFs are fetched, stored, and text-extracted so they can be
analysed and clustered.

A pasted link is resolved in the order that things can be trusted. A landing
page carries the whole record in its `<head>` (the Highwire `citation_*` tags
that the ACL Anthology, NeurIPS, PMLR, IEEE and most journals publish), so that
is read first — including the direct PDF link. A bare `…/paper.pdf` has no such
page, so the file is downloaded and **read for its own front matter**: the title
is the largest run of horizontal text near the top, and the arXiv id or DOI
printed in the body identifies the paper exactly. Only then does a guessed title
become a catalogue search, and only a close match is accepted — an unchecked
first hit is how a library ends up with the wrong authors on the right file.

A link to a file on a hosting service points at the *viewer*, not at the bytes:
a GitHub blob URL ends in `.pdf` and serves HTML. Those are rewritten to the
file behind them — GitHub and GitLab to their raw paths, Hugging Face to
`/resolve/`, Drive to its download endpoint, Dropbox to `?dl=1` — so the link
you are looking at is the link you can paste. Their page titles are discarded
rather than adopted, since a blob page is named after the repository and not
after the paper; a link that names no extension is asked, once, whether it
serves a PDF. Uploading a PDF from disk runs the identical reading, so a file
called `download_v2_FINAL.pdf` still arrives under its real title — and dedupes
against the paper if the library already has it.

**Managing what is in there.** Every record is editable — title, authors, year,
venue, DOI, arXiv id, URLs, abstract — because resolution fails in ordinary ways
and a library you cannot correct is one you stop trusting. `refresh` re-runs
resolution, falling back to the stored PDF's own first page. Papers can be taken
out of a project without leaving the library, or deleted outright; deletion asks
first and counts what goes with them, since highlights, notes and the parsed
advance record all hang off the paper.

**Which project a paper is in.** Membership has always been a many-to-many — a
paper is allowed to matter to two projects at once, and the row joining them
carries the relevance and role you gave it — but the library only ever drew one
project at a time, from the outside. Nothing on a row said where else a paper
lived, or whether it lived anywhere, so a paper filed in the wrong place looked
exactly like a paper filed in the right one.

So filing is a column, beside the tags, because that is what it is: chips in
each project's own ink, naming every project the paper is in. In a project's own
list the current project is left off — it is true of every row there and
therefore says nothing — and what is drawn instead is the *other* projects the
paper also belongs to. A paper in none is marked `unfiled` rather than left
blank, because "in the library and in nobody's work" is a fact about a paper,
not an absence of one. Clicking the cell opens the list of projects with the
paper's memberships ticked; ticking files it, unticking takes it out.

**unfiled** in the toolbar is that same fact asked of the whole library, and it
is the pile that grows on its own — capture is one click and filing used to be a
different screen. It appears only when there is something in it, and counts what
it holds.

**Moving between projects.** A paper filed in the wrong place is the ordinary
case, not the exception. Tick it and use *Move to …* in the working set, or drag
the row onto a project in the rail — every project that can take it lights up,
and the one it came from does not. Holding ⌥ on the drop, or *keep it in …* in
the menu, leaves the original where it is: a paper is allowed to matter to more
than one project. Either way the relevance and role you recorded travel with it,
and the destination's own judgement is never overwritten by an arrival.

A move is one call, not an add followed by a remove: between two calls the paper
is in both projects, or in neither if the second fails, and the judgement on the
membership row would be dropped on the floor and replaced by a blank one.

The reader renders the PDF as vector (PDF.js), so it stays sharp at any zoom,
and lays the real text layer over it — selection is the browser's own. Selecting
text marks nothing: it selects, and an action bar offers what to do with it. The
toolbar carries the page you are on and how many there are: a scrollbar gives a
9-page note and a 111-page survey the same thumb, so the count is the only
honest answer to "how far in am I?".

**Moving through it.** `N` shows the pages as thumbnails down the side — see the
figure you want, click it, you are there. `PageDown` / `PageUp` (or `⇧↓` /
`⇧↑`) step a page, `Home` / `End` go to the ends, and `⌥` + scroll crosses a long
paper five times faster. **⇥ panel** hides the right-hand panel so the pages
take the whole width — on a paper, and on each paper in another window.

**Marking.** Seven tools, each on a single key: `V` select · `H` highlight ·
`A` text (a box of your own words) · `P` ink · `E` eraser · `R` region (box a
figure and it captures the text under it) · `I` snip & ask. With words
selected, `H`, `U` and `S` mark them directly. Six pens on `1`–`6`.
Freehand strokes made in one sitting collect into a single mark, so a written
word undoes as a word. `⌘Z` / `⇧⌘Z` undo and redo everything, including a
deleted mark — which comes back under its original id. `⌘F` finds text in the
document (hyphens broken across lines are rejoined first); `⌘+` / `⌘−` / `⌘0`
and ctrl-scroll zoom.

**Following references.** A paper's own cross-references are already compiled
into the PDF, so citations, figure and table references, and footnotes are
live: hover one and it underlines, click and you land on it. `L` reveals every
reference at once, which turns a page into a map of what it leans on. Because a
citation drops you twelve pages into a bibliography, every jump — reference,
search hit, mark, table of contents — remembers where you were, and a **← back
to p*n*** pill returns you to the exact line. `⌘[` / `⌘]` (or `⌥←` / `⌥→`) walk
the history.

**Bookmarks.** `B` bookmarks the line you are reading — the same line the page
counter and the back pill measure from, so going to a bookmark puts that line
back exactly where it was. It leaves a flag at the left edge of the page in the
pen you are holding; click the flag to name the place, recolour it or remove
it, and a name is written in the margin like any note. `B` again while you are
at one takes it away (`⌘Z` puts it back), and the ⚑ beside the page number does
the same without a keyboard — it is lit whenever you are at one. `[` and `]`
step to the previous and next bookmark: the unmodified half of `⌘[` / `⌘]`,
which walk where you have *been* rather than where you meant to come back to.
Each step is a jump, so the back pill works on them too. Bookmarks are listed
at the top of the contents rail (`O`), by name or else by the section they fall
in, and drawn across the map. Setting one opens nothing — most are never named,
and a bubble that took the keyboard every time would make one keystroke two.

**Linked notes — one idea, every place it turns up.** A mark's note belongs to
one place. What a careful reader actually writes in a margin is as often "same
trick as on p3" or "this is what §5 quietly contradicts": a note whose whole
content is that several places belong together. A tag gathers passages but has
nothing to say about them; a mark's note says something, but only about that
mark. A linked note is both — a name and your words, held by every passage that
shares it, in this paper and in others.

Select a passage and press `K` (or **⛓ link** in the bar) and name the note, or
open any mark and type a name into the link field under its tags. Whatever you
link to, you are then *holding*, and a pill at the foot of the reader says so:
`K` on the next selection, or on an open mark, links it straight in without
asking. Holding is what makes linking cheap — the gesture is "this, and this,
and this", not a dialog per passage — and a held note stays in hand when you
open another paper, which is how a note reaches a second paper.

Every passage a note holds carries the note's name in the margin, under the
mark's own note if it has one, so a passage you come back to says what it
belongs to; click the slip to pick the note up. While you hold a note its
passages are ringed on the page and lit on the map with everything else dimmed,
and `{` / `}` step between them (the shifted half of `[` `]`, which step between
bookmarks). The **Notes on it** tab is where a note is worked on: its name and your
words, its passages here and in other papers — open that paper at the passage,
or ⧉ hold it beside this one — ⊟ to put one passage in the second view next to
another, and **in common? ✦**, which hands every passage to Ask and asks what
they share. Nothing the model says goes into the note.

A linked note is not a new kind of object. It is a notebook thought — a
*synthesis*, "several things, said as one" — whose anchors land on marks, so it
is in the Notebook with everything else and joins the graph like any thought. Deleting a mark leaves its link standing, with
the words the passage had when it was linked; undo restores a mark under its
original id, and the passage comes back with it.

**Contents, beside the pages.** `O` opens a rail on the left carrying the
paper's own table of contents — the PDF's embedded outline where it has one,
and otherwise the headings read off the pages, which is also how you can see
what the guided read saw. It used to be a tab in the right-hand panel, which is
the one place a table of contents cannot do its job: a tab is somewhere you go
*instead* of where you are, so consulting it meant leaving your marks and then
remembering which tab to come back to. Contents are not a view of the paper,
they are the frame around it.

The section you are actually in is marked and kept in view as you scroll, which
is the difference between a list of links and a sense of place — without it you
can jump anywhere and still never know where you landed. Drag its edge to
resize; between them the two rails can never squeeze the pages below their
floor.

**Comparing across pages.** A paper is not read front to back, it is read
against itself: the method in §4 means something next to the figure on p3 it is
defined over, and a number in a table is a number until you can see the
baseline it beats. `C` opens the same paper again in a second window, scrolled
and zoomed independently — sit at 2× on one figure while the first reads at
fit-width. `C` again closes it.

Holding `⌥` turns every jump in the app into a *send*: ⌥-click a beacon, an
outline entry, a search hit, a mark or a cross-reference and it opens in the
pane instead, and the page you are reading never moves. **↥ take main here**
swaps the other way. The pane costs no second load — it shares the parsed
document and your marks — and it comes back with the paper, because setting up
a comparison is work you should only do once.

**Your take.** What you made of the paper, in one box: each line starts with `+`
(what holds up), `=` (fair enough) or `-` (what does not), and is shown in
green, yellow or red, always in that order. Under it, the paper's own claims and
the challenges you marked each get an answer — a claim *holds*, *partly* holds
or *fails*; a challenge *survives*, *partly* or *falls* — kept in step with the
marks on the paper, so a claim you remove leaves the take too. A **compare** row
sets the paper against another one: what is similar, what is different. The
take is stamped on the paper's cover as a short, model-condensed list of pluses
and minuses — beneath the page's text, the same size at any zoom.

Marks carry a role of your own — **claim**, **challenge**, **dig** or
**example** — for the points the guided read missed.

## Guided reading — 30 minutes down to 5

It runs on its own now, when a paper arrives (Settings → Automation, `auto_guide`).
It used to wait to be asked, per paper, which meant the reader who most needed it
— the one who has not opened the paper yet — was the one who never got it: a
time-saver you have to remember to invoke only ever runs on the papers you were
going to read anyway. *Read N papers properly* on a project's page catches up a
library that predates the change.


The slow part of meeting a new paper is not reading words. It is finding the
load-bearing ones, and holding them together before you have a frame to hang
them on. Four things attack that, and they are deliberately in this order.

**The story.** Why anyone wanted this, what they claim, how they did it, what
happened, what it changes — in plain language, with the actual numbers, and
kept to about 400 words with a hard ceiling of 600. A story you have to scroll
is one you read *instead of* the paper, which is the opposite of the point. Read
*before* the paper it acts as an advance organiser: the details you then meet
have somewhere to land instead of arriving as a list. It is written into the
notes, so it is there next time too.

**The chunks.** The paper compressed into 3–6 named ideas, each with what it
*is*, the problem it exists to solve, and — where there is one — a hook onto
something you already know ("scaled dot-product attention, but with multiple
heads in parallel"). They are drawn as a chain, because the dependencies *are*
the understanding: knowing multi-head attention is built out of scaled
dot-product attention is most of what it means to know either. A chunk you can
name, explain in a sentence, and then use without re-deriving is a chunk that
fits in your head; the point of the panel is the forest, not the trees.

**The route.** The shortest way through *this* paper to its point, written as an
itinerary rather than a set of bookmarks. Each stop carries two lines: *why here,
now* — what the previous stop left unanswered and this one settles — and the
takeaway, what you come away knowing, stated as a claim and not a topic, because
"explains the attention mechanism" tells a reader deciding whether to read on
precisely nothing.

The two interlock, and that is the point: read straight down, each takeaway
answers the question its own "why here" raised and leaves the one the next picks
up. If two stops could be swapped without either line reading oddly, the order
was carrying no argument and the model has written a table of contents. Every
reference is a link, so following the route is clicking down it.

The abstract is used but never shown. It is the paper's own compression of
itself, so it makes a good checklist — every claim it leads with should be
reachable from the takeaways read in order — but pasting it under the card would
hand back the dense paragraph the card exists to replace, and invite you to check
a summary against a summary. The mapping is meant to be felt, not audited.

The Guide ends with the papers most similar to this one in your library, each
with what it shares and how it differs.

**The beacons.** Machine-placed marks on the *paragraphs* carrying the argument,
labelled by role, with one line each on why to stop there. Knowing where the
load is carried is what lets you skip the rest without the nagging sense you are
missing something.

There are two vocabularies, because there are two shapes of paper, and the guide
picks one before it reads. A paper making a **contribution** argues in one line —
motivation, problem, hypothesis, method, result, limitation. A **survey** does
not: it has no method of its own and no single hypothesis, and forcing it into
that frame files somebody else's method under this paper's name and turns a
comparison table into a result the authors never produced. So a survey is mapped
as one — motivation, the several *problem formulations* the field poses, their
*key hypotheses*, the families of *approach* each attracted, the *history and
common patterns* across them (omitted rather than manufactured), the *results
compared*, and *limitations and where it goes next*.

The four roles they share are what lets both kinds still recall together under
one tag, and a slot keeps its hue across them: cyan is always "how the work is
done", whether this paper does it or reports on everyone who did; green is
always "what came out". A beacon in the other frame — from a guide written
before the paper was recognised — is shown under its own heading rather than
dropped, since a mark you can see is one you can judge.

The panel lists them in the order of whichever frame applies — motivation first,
limitations last —
and inside each part strictly front to back, so a group is that part of the paper
read in the order it is written. Papers are built in this frame, so following the
list never sends you backwards; each row carries the section it sits in, and the
count beside each heading is the shape of the paper before you read a word.

A model cannot give coordinates, but it can quote, so each beacon carries a
verbatim anchor that is searched for in the PDF and expanded to its enclosing
paragraph. Anchors that cannot be found are dropped rather than parked
somewhere plausible: a marker pointing at the wrong paragraph is worse than no
marker, because the whole proposition is that you can trust it enough to skip
what it does not cover.

Beacons are ordinary annotations with `origin='ai'`, which is what lets the
machine's map and your own marks live in one space, sort together and recall
together under a shared tag — while never being mistakable for each other. A
beacon is a bracket down a margin; your ink is laid over words. Form says who
made it, hue says what it is.

**Ask.** A dialog docked beside the paper, preloaded with the text, the story,
and — first — everything you have marked and written, because your attention is
the strongest signal of what a question is really about. It says what it was
given, answers cite pages, and the citations are clickable. Select a passage and
`ask ✦` puts it straight into the conversation. `⌘J` opens it.

The conversation is disposable — it lives in the browser and `clear` is one
click away — but the two or three answers in it that turned out to be the
reading are not. **`✎ keep`** under any answer files it, with the question that
prompted it, as a note on the paper; **`✎ keep all`** does the same for the
whole thread as one document. From there it is an ordinary note: markdown you
own, editable by hand, and it says which model wrote it.

**Show it the figure.** The text layer of a paper does not contain its figures,
so a question about a plot, an architecture diagram or a table drawn as vector
art was being answered from the caption — the one part that never says what the
figure shows. A question can now carry a picture: paste a screenshot into the
box, drop an image file on the panel, or take the **snip** tool (`I`), drag a
box around a figure, and the crop goes straight into the conversation. The crop
is cut from a fresh render of the page, so it does not depend on your zoom.

Which model looks at it is not left to chance. Most cannot see, and a model that
cannot see does not say so — Ollama drops the image and answers from the words
with exactly the same confidence. So the picture picks the model: capability is
worked out from the model id before the call, and a question with an attachment
goes to whatever is configured that can read one. The panel says so both before
("llama3.1:8b cannot see — the picture will go to qwen3-vl:8b") and after, on
the context line. Pin it with **Settings → Routing → Pictures**, or force a
model this list has not heard of with `"vision": true` in its provider config.

**Concepts across a project.** A library indexed by paper answers "what have I
read". It cannot answer "what do I now know", because an idea does not live in
one paper. The **Concepts** view indexes by idea instead.

The connection between papers is rarely a shared name — a paper's chunks are
what *it* contributes, and honest naming keeps them distinct. What connects them
is dependency: each guided read is handed the concepts already named around this
paper and asked what its chunks are *built on*, naming an existing concept where
the idea comes from prior work. So "Chain-of-thought prompting" ends up carrying
eight ideas built on it across three papers, and the map shows both directions —
what an idea stands on, and what has since been built on it, which is the
direction the papers themselves never point.

**Recall.** The learning research this borrows from is blunt about the failure
mode: trying to retrieve material is far more effective than rereading it, and
highlighting on its own can leave the feeling of having learned something
without the learning. A tool made of highlights and summaries is a machine for
producing that illusion.

So the second mode of the Concepts view gives you a chunk's *name* and asks for
the rest before it shows you anything. Questions are interleaved across papers,
because practising one paper's chunks together teaches the chunks but not when
to reach for them — the situation always tells you which one is coming. Chunks
you could not produce come round sooner. And every chunk carries `when` and
`not_when`, because context is where top-down and bottom-up learning meet:
knowing how a technique works is half of it, knowing when to reach for it
instead of another is the half that makes it usable.

Runs in the background on whichever model you point it at — the cheap hosted one
or the box under your desk. About ten seconds and a fraction of a cent per paper.

**Recall — the reason to tag anything.** A tag is not a label, it is a question
you can ask later. Click one and the paper collapses to just the passages
carrying it, shown as real cropped page excerpts with the ink still on them.
Tags are library-wide, so the same click reaches across every paper you have
read: *baselines* gathers what six authors each called a baseline. Scope it to
one paper or the whole library; combine tags with any/all.

Your notes on a paper are notebook notes tied to it: the reader's **Notes on
it** tab lists them, with **+ new note on this paper**. Answers kept out of Ask
and earlier AI write-ups fold at the foot of the Guide, so the model's words and
yours never share a list.

The Markdown includes **math** — `$\hat\beta$` inline, `$$…$$` on its own
lines — because on these papers the symbol usually *is* the sentence, and a
note is unreadable if it has to be decoded first. It renders everywhere prose
does, so a model's analysis of an estimator arrives in the notation the paper
used.

A note written while reading also **remembers the page**. It is taken when the
pad opens, shown as `⚑ p12` so it can be corrected, cleared, or re-aimed at
wherever you have scrolled to since — and afterwards it is a button: in the
reader it scrolls there, in the library it opens the paper at that page. The
sentence that records a thought almost never records the place, and "the
estimator is doing the work here" is unusable a week later if *here* is gone.

Batch adds and batch analysis run **concurrently** (they are network-bound), so
a hundred-paper library is minutes rather than an hour.


### Fine read — the paper as a short paper

The **Fine read** tab retells a paper in its own order — its sections, each
paragraph boiled down to the sentence that carries it, in plain words, about
five hundred words, most of them on what the paper did and found — so it reads start to end as one argument. Its key concepts are
in bold. It is set like a paper: title, authors and venue, an abstract, numbered
sections, each linked to the page it starts on. **⇩ PDF** typesets it as one
(LuaLaTeX when installed, else PyMuPDF) and keeps it beside the paper's PDF,
made again only when the fine read is rewritten.
**⤢ read on pages** opens that PDF in the reader as an edition of the paper,
like 中文: zoom, find, highlights, comments and @-cited concepts all work on it,
and its marks are kept with the fine read, apart from the paper's. A link to
one of those marks opens the fine read; its `p.N` lead back to the paper.
