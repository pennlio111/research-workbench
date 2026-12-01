"""Guided reading: a brief to read *before* the paper, and beacons to read it by.

The slow part of meeting a new paper is not reading words, it is finding the
load-bearing ones — and holding them together before you have a frame to hang
them on. Two things fix that, and this module makes both:

* **A brief.** Layered so a minute is enough: a TL;DR, three takeaways, and
  the argument as a skeleton — motivation, problem, method, result,
  limitation — one plain sentence each, with the specifics folded underneath.
  Read first, it acts as an advance organiser: the details you then meet have
  somewhere to land instead of arriving as a list.

* **Beacons.** Machine-placed marks on the *paragraphs* that carry the
  argument, each labelled with its role — motivation, problem, hypothesis,
  method, result, limitation — and a one-line gloss saying why it matters.
  Knowing where the load is carried is what lets a reader skip the rest without
  the nagging sense they are missing something.

Beacons are ordinary annotations with `origin='ai'`. That is deliberate: the
model's map and the reader's own marks then live in one space, sort together,
recall together under a shared tag, and can be deleted or adopted one by one.
The reader's judgement stays primary — the machine is drawing in the margin,
not on the page.
"""

from __future__ import annotations

import re
from collections import Counter
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import settings
from ..models import Annotation, Note, Paper, Project, ProjectPaper, utcnow
from . import ingest, llm, pdf
from .llm import LLMError, complete_json

# Enough of the paper for the model to see the argument end to end. Cheap models
# have small context windows, so this is a budget rather than "everything".
MAX_DOC_CHARS = 70_000
BEACON_TAG = "ai:guide"

# Bumped whenever the heading detector in `pdf.py` improves. The section list is
# derived from the PDF and costs nothing to redo, so a stored guide should pick
# up a better one the next time it is opened rather than keep the labels it
# happened to be written with — a beacon filed under a figure caption is wrong
# on the page it points at, and re-reading the paper to fix it would cost money.
SECTIONS_V = 2

GUIDE_SYSTEM = (
    "You are helping a researcher decide, in ONE MINUTE, what a paper says and which part of it "
    "to read. You are not writing a review or an abstract. You are writing a layered brief: a "
    "TL;DR, three takeaways, and the argument as a skeleton of one-sentence parts — each layer "
    "short enough to read at a glance, none repeating the layer above it.\n"
    "Be concrete and specific to THIS paper. Name the actual method, the actual numbers, the "
    "actual baseline. Never write filler like 'the authors propose a novel approach'. "
    "If the paper does not state something, say so rather than inventing it.\n"
    "Brevity is the brief. Every word you add is a word the reader has to read instead of the "
    "paper; a sentence that adds no fact, number or turn in the argument is deleted. Plain words "
    "in the headlines, precise technical words in the details — being understandable and being "
    "exact are the same job done well."
)

# Each role says both what it is and *where in a paper it is established*. The
# second half is the one that was missing: a model asked only what "method"
# means reliably anchors it in the abstract, where the method is announced in
# one sentence — and a map whose method pointer lands on page one cannot be
# walked in the order the argument is actually made.
_ROLE_GUIDE_INNOVATION = """\
motivation  — why anyone should care: the gap, cost or failure in the world before this
              paper. Established in the introduction, or in related work where the gap is
              named. Not the abstract.
hypothesis  — what the authors believe is true and are testing. Often never stated as such:
              infer it from what the experiment is built to distinguish, and anchor it where
              that design is set out.
problem     — the specific technical problem being attacked, stated sharply enough to be
              attacked. Usually the end of the introduction, or a problem-setting,
              preliminaries or formulation section.
method      — the actual mechanism, in operational terms. It is established in the method,
              approach or model section and nowhere else. The abstract and the introduction
              *announce* the method; announcing is not establishing. Mark each distinct step
              or component on its own.
result      — a finding that decides whether the method worked, carrying its number.
              Established where it is reported — the results or experiments section, or the
              caption of the table or figure that reports it.
limitation  — where it breaks, what it does not cover, what the authors concede. Usually the
              discussion, limitations or conclusion; sometimes one honest sentence inside
              the results."""


# A survey earns its own vocabulary. Asked to find a "method" in a paper that
# proposes none, a model will label somebody else's method as this paper's, and
# a comparison table becomes a "result" the authors never produced. These are
# the roles a survey actually has.
_ROLE_GUIDE_SURVEY = """\
motivation  — why the field needs this survey now: the sprawl, the disagreement, the
              missing common language. Established in the introduction. Not the abstract.
problem     — one of the DISTINCT problem formulations the field has been posing. A survey
              usually has several, and they are the spine of it — mark each separately,
              where the survey sets it out, not where it is listed in a contributions
              paragraph.
hypothesis  — the belief underlying a formulation: what its proponents take to be true and
              are betting on. Rarely stated outright; infer it from what the approaches
              under that formulation are built to achieve, and anchor it there.
approach    — a family of approaches the field has taken to one of those problems, in
              operational terms: what its members actually do, and what separates them from
              the neighbouring family. This is the survey's substance — mark each family
              on its own, in the section that treats it.
pattern     — a lineage or a recurring structure across the work: where an idea came from,
              what keeps reappearing under different names, what the field converged on.
              Established wherever the survey steps back to trace or generalise. Optional —
              omit it entirely rather than manufacture one.
comparison  — a verdict ACROSS the work, carrying its evidence: which approach wins where,
              what the taxonomy or completeness matrix shows, what the numbers say when the
              methods are put side by side. Established in the comparison, taxonomy or
              evaluation section, or in the caption of the table that carries it.
limitation  — what the field has not solved, what the survey itself cannot cover, and where
              the authors say the work should go next. Usually the open-problems, challenges
              or future-directions section."""


def role_guide(kind: str) -> str:
    return _ROLE_GUIDE_SURVEY if kind == "survey" else _ROLE_GUIDE_INNOVATION


OUTLINE_SYSTEM = (
    "You are a referee reading a paper for its argument, and writing the margin notes a "
    "colleague would want before their own first pass.\n"
    "Your job is to line the argument out: walk the paper from front to back and mark every "
    "paragraph that carries a load, saying what each one establishes. Not what it is about — "
    "what it establishes. 'Discusses the training setup' is worthless; 'trains the verifier on "
    "800k MC rollouts, no human labels' is the note.\n"
    "You are mapping, not summarising. Every mark is anchored to words that actually appear on "
    "the page, in the section where the thing is established rather than where it is first "
    "mentioned, and in the order the paper makes them."
)


def _outline_block(sections: list[dict[str, Any]], tail: str = "") -> str:
    """The paper's own sections, as the frame the walk has to follow.

    Handed to both passes. The outline pass has to follow this order; the brief
    pass needs it for a different reason — a "where" is a link the reader
    clicks, so "§4.1" has to be a section the paper actually prints.
    """
    if not sections:
        return ""
    listed = "\n".join(
        f"  p{s['page'] + 1:<4}{'  ' * max(0, s['level'] - 1)}{(s['number'] + ' ') if s['number'] else ''}{s['title']}"
        for s in sections
    )
    tail = tail or "This is the order the argument is made in, and your marks follow it."
    return f"""

THE PAPER'S OWN SECTIONS, and the page each starts on
{listed}

{tail}"""


SURVEY_FRAME = (
    "This paper SURVEYS a field rather than contributing to it, so it is mapped as one: the "
    "formulations the field poses, the families of approach each has attracted, and the "
    "verdict across them. Do not look for a method or a result of the authors' own — they "
    "are reporting on other people's work, and labelling someone else's method as this "
    "paper's is the specific failure to avoid.\n"
)
INNOVATION_FRAME = (
    "This paper makes a contribution of its own, so it is mapped as one: the trouble, the "
    "problem it sharpens that into, the mechanism, and what happened when it was run.\n"
)


def doc_prefix(paper: Paper, body: str) -> str:
    """The block every pass over this paper begins with, byte for byte.

    Every prompt below opens with it, and `generate` hands it to the provider as
    the part worth caching. It exists as one function so the two can never drift
    — a cache prefix that no longer matches the prompt silently stops being a
    cache and nothing anywhere reports it.
    """
    head = " · ".join(x for x in [paper.title, paper.short_authors(), str(paper.year or "")] if x)
    return f"Paper: {head}\n\n{body}"


def build_outline_prompt(paper: Paper, body: str, sections: list[dict[str, Any]],
                         kind: str = "innovation") -> str:
    # Fewer than a full referee's walk: these sit folded under the skeleton,
    # and a part with seven passages under it is a part nobody opens twice.
    n_lo, n_hi = (8, 14) if sections else (6, 10)
    roles = ", ".join(role_set(kind))
    frame = SURVEY_FRAME if kind == "survey" else INNOVATION_FRAME
    guide_text = role_guide(kind)
    return f"""{doc_prefix(paper, body)}{_outline_block(sections)}

---

{frame}
Produce a JSON object with one key, "outline": an ordered list of {n_lo}–{n_hi} objects, one per
paragraph that carries part of the argument. Each object:

  "section" — the heading it sits under, copied from the section list above. If there is no
              list, name the section as the paper prints it ("4.2 Ablations").
  "role"    — exactly one of: {roles}
  "page"    — the page number printed as [[page N]] above the passage
  "anchor"  — 8–20 words copied VERBATIM from that paragraph, taken from the sentence that
              carries the claim rather than from whatever the paragraph opens with. This is
              how the passage is found on the page, so it must appear exactly as written.
  "why"     — one line, under 16 words, saying what this passage establishes. State the claim
              itself, with its number where there is one. Do not open with "Describes",
              "Reports", "Shows", "Introduces" or "Discusses" — those words spend the line on
              the act of writing instead of on what was established. "Majority vote matches the
              weighted sum, so aggregation needs no verifier" is the note; "describes the
              aggregation step" is not.

Roles mean:
{guide_text}

Three rules, and the map is worthless if any of them is broken.

**In order.** The list goes front to back. Page numbers never go backwards.

The reader does not meet your list flat: it is grouped by role, in the order
{roles}, and inside each role in the order you wrote it — which is the order the paper makes it. So each role has to read on its own as one
continuous stretch of the argument, front to back, with no gap and nothing said twice. Put a
mark under the role of the work that paragraph is doing, in the section where the paper does
that work; never top a role up from somewhere else in the paper because it looks thin.

**Where it is established, not where it is announced.** The abstract and the introduction
state conclusions the paper has not yet earned; they are motivation and problem, never method
or result. If the method is defined in §3, the method beacons are in §3. If the number is
reported in Table 2, the result beacon is on the page carrying Table 2 or the paragraph that
reads it out.

**Comprehensive, section by section.** Every section from the introduction to the conclusion
carries something, and each gets at least one mark — related work carries the gap this paper
fills, setup carries what the claim is conditional on. Where a section carries more, mark
more: the method section normally needs one mark per distinct component or step (2–4), and
the results section one per claim that decides whether the paper worked (2–4). A reader who reads
only your marked paragraphs, in your order, should have the argument end to end — what was
wrong, what was tried, how it works, what happened, and what it does not cover.

Do not mark the references, the acknowledgements, or the author list. Appendix material is
worth marking only where it carries a claim the body relies on."""


# The skeleton's "where" and each takeaway's "where" are links the reader
# clicks, so they have to name sections this paper actually prints.
_ROUTE_SECTIONS_TAIL = (
    "These are the only section numbers this paper has. A \"where\" is a link the "
    "reader clicks, so name sections from this list and nothing else; for anything "
    "not in it — a figure, a table — name the page it is on."
)


_ANCHOR_SPEC = """"question": the research question this paper exists to answer, phrased AS a
question, at most 30 words. Not the topic and not the method — the open question
the work is an answer to, specific enough that the paper's result settles it
("Can a language agent improve across trials from verbal feedback alone, with no
weight updates?"). For a survey: the question the field is trying to answer.

"anchors": 3–5 objects — the questions a reader should hold, in order, to follow
the research as a story. The question above is what the paper asks; the TL;DR is
its answer in one sentence; the anchors are how to get from one to the other —
together they unpack the TL;DR, part by part, so that having answered them the
reader understands every phrase of it and why it is true. They are shown BEFORE the reader starts, with the answers
folded, so the reader goes into the paper looking for them. Together they connect
the dots from the trouble to what the result means: typically why the obvious
approach falls short, what the key insight is, how the mechanism turns that
insight into something that runs, what evidence would convince a sceptic and
whether it does, and what it leaves open. Each one is critical to the research —
a question whose answer, if different, would change the paper — never a detail
question ("What learning rate?") and never a section title with a question mark.
Each builds on the answer before it.
  "q"      — the question, at most 22 words, plain enough for a bright newcomer.
  "bridge" — at most 20 words: why this is the next question, given the last
             answer. For the first: why the story starts here.
  "answer" — at most 40 words: the paper's own answer, with the specifics that
             carry it (the mechanism's name, the number, the condition). If the
             paper leaves it open, say so — that is an answer.
  "part"   — the words of the TL;DR this question unpacks, copied EXACTLY from it,
             2–10 words; each anchor takes a different part, in the order the TL;DR
             says them where the story allows. "" only for a question about
             something the TL;DR leaves implicit (a limitation, an assumption).
  "where"  — the ONE place the paper answers it: a section from the list above,
             a figure or table, or a page like "p4". The reader walks the paper by
             jumping from one anchor's "where" to the next, so these should move
             forward through the paper as the argument does."""


def build_prompt(paper: Paper, body: str, vocabulary: list[str] | None = None,
                 sections: list[dict[str, Any]] | None = None) -> str:
    known = ""
    if vocabulary:
        listed = "\n".join(f"  - {v}" for v in vocabulary[:40])
        known = f"""

CONCEPTS THIS READER HAS ALREADY NAMED IN THIS PROJECT
{listed}

There are two ways to connect to this list, and both matter.

1. If one of your chunks IS the same idea as one of those, name it with that
   exact existing name instead of inventing a new one. Only when it really is
   the same idea — a different technique aimed at the same problem is not, and
   nor is a special case of one. Wrongly merging two ideas is worse than leaving
   them apart, because a false link is invisible once drawn.

2. More often: your chunk is *built on* one of those. Put the existing name in
   its "depends_on". This is what turns a shelf of papers into a structure —
   knowing that this paper's move stands on that paper's idea is most of what it
   means to know where the work sits. Reach for this whenever the paper is
   extending, sampling from, or arguing against something already in the list."""
    return f"""{doc_prefix(paper, body)}{_outline_block(sections or [], _ROUTE_SECTIONS_TAIL)}{known}

---

Produce a JSON object with exactly these keys. The reader has ONE MINUTE, and the
answer is read in layers: what fits in five seconds (one_line, read_if), what fits
in sixty (the three takeaways and the skeleton headlines), and what they open only
if they choose to (the points, the flow, the chunks). Each layer stands on its own
and never repeats the one above it. The five-second and sixty-second layers
together — one_line, read_if, the takeaways and the skeleton headlines — must come
to under 230 words. That is the one-minute read; count it.

"kind": exactly one of "innovation" or "survey". "survey" when the paper's job is
to report on a body of other people's work — a survey, a review, a systematisation,
a position paper arguing over a literature, a benchmark paper whose contribution is
the comparison rather than a method. "innovation" when the paper contributes
something of its own: a method, a model, a dataset, a proof, an empirical finding.
Judge by what the authors did, not by length or by the word in the title.

"one_line": the TL;DR. ONE sentence, at most 30 words, that a colleague in the
field would accept as "what is this paper": the actual method and the headline
result. Not a list of components — the skeleton carries those.

"read_if": one line, at most 25 words, in the form "Read if you …; skip if …".
Who this paper is for, specific to what it contributes.

{_ANCHOR_SPEC}

"takeaways": EXACTLY 3 objects — the three things worth remembering a month from
now, most important first. A takeaway is a claim you would repeat to a colleague,
not a section summary: usually the decisive result, the idea that makes it work,
and the condition or surprise that bounds it (a negative result counts). Each:
  "stat"  — the number that carries it, as a label of at most 4 words: "+28 pts",
            "3× faster", "0 human labels". "" when the claim has no number — never
            invent one to fill the slot.
  "claim" — at most 22 words. A full claim with its condition, not a topic.
  "where" — ONE place that shows it: "Table 2", "Fig 3", "§4.1", or "p6". It must
            exist in this paper; the reader clicks it and is taken there.

"skeleton": the argument, one object per part, in this order —
    innovation: motivation, hypothesis, problem, method, result, limitation
                (all six, always. "hypothesis" is what the authors bet is true, as a
                claim that could come out false; when the paper never states one,
                write the bet its method and results imply)
    survey:     motivation, hypothesis, problem, approach, comparison, limitation
                (add "pattern" after approach only when the survey actually traces one)
  Each object:
  "role"     — the part, from the list above.
  "headline" — ONE plain-language sentence, at most 20 words, that a bright
               newcomer follows with no jargon. Read top to bottom, the headlines
               ARE the story of the paper: each follows from the one before, and
               together they tell it whole in under 100 words.
  "points"   — 0–3 technical specifics a researcher needs that the headline left
               out: the mechanism's real names, numbers, datasets, conditions. At
               most 16 words each; fragments are fine. Never restate the headline
               or a takeaway. Fewer is better — [] when the headline says it all.
  "where"    — the one place to read for this part: a section from the list
               above, a figure or table, or a page like "p4".
  "flow"     — ONLY on method or approach, [] everywhere else. 2–5 labels of at
               most 4 words each, drawn for the reader as a diagram. For a method:
               the stages of the mechanism in the order data or control passes
               through them ("Planner drafts steps", "Actor writes code", "Unit-test
               verifier", "Reflector revises"). For a survey: the families of
               approach, as its taxonomy.

"key_figure": the ONE figure or table to look at first — the one that shows the
idea, or the decisive result, at a glance. It is cropped out of the paper and shown
to the reader beside the takeaways, so choose the picture, not the most detailed
table. An object:
  "where"    — "Fig 2" or "Table 1", numbered exactly as the paper numbers it
  "page"     — the page number printed as [[page N]] where its caption is
  "caption"  — 8–15 words copied VERBATIM from its caption
  "look_for" — at most 18 words: what to notice in it.
null when the paper has no figure or table worth it.

"chunks": 3–5 objects — the reusable ideas in the paper. A chunk is one idea held
as a unit: something a reader could name, explain in a sentence, and carry to the
next paper. Each field is ONE short sentence, at most 20 words:
  "name"        — 2–5 words, the handle you would use in conversation
  "is"          — what it IS, concretely
  "why"         — the problem it exists to solve
  "depends_on"  — what this chunk is built out of, [] if it stands alone. Name
                  either another chunk in YOUR list, or a concept from the
                  reader's existing list above when the idea comes from prior work
                  they have already read. Use the exact name in both cases.
  "like"        — "X, but Y instead of Z", linking it to something a researcher
                  already knows. Omit rather than force it.
  "when"        — the situation that calls for it.
  "not_when"    — when it is the wrong tool, and what you would use instead.
  "page"        — the page where it is established
  "anchor"      — 8–20 words copied VERBATIM from that page

A chunk is an *idea*, not a result: name the mechanism, not the experiment that
measured it. "Sampling several reasoning paths and taking the majority" is a chunk;
"Ablation: equation only" and "Table 3 results" are not.

One silent constraint on coverage. Every claim the abstract leads with should be
reachable from your takeaways and skeleton. Do NOT quote or paraphrase the
abstract; the reader has it. Use it only as a checklist against yourself.

Before you answer, read your one_line, takeaways and headlines back as the reader
will, in one minute. Cut every word that is not carrying a fact. Then check that
no point, takeaway or headline says what another one already says — a repeat is
the commonest way a brief gets long without getting better. The anchors are the
one exception: they are questions a reader carries INTO the paper, so they may
cover the same ground as the skeleton — but as questions in story order, never as
its headlines with a question mark added."""


def build_anchors_prompt(paper: Paper, body: str, sections: list[dict[str, Any]] | None,
                         saved: dict[str, Any]) -> str:
    """Just the research question and the anchors, for a paper read before they existed.

    The brief already written is handed over so the questions lead into it
    rather than telling a second, different story about the same paper.
    """
    known = []
    if saved.get("one_line"):
        # Verbatim, since each anchor quotes the part of it that it unpacks.
        known.append(f"TL;DR (quote your \"part\" from exactly this): {saved['one_line']}")
    for part in saved.get("skeleton") or []:
        known.append(f"{part.get('role')}: {part.get('headline')}")
    brief = ("\n\nTHE BRIEF ALREADY WRITTEN FOR THIS PAPER\n" + "\n".join(f"  {k}" for k in known)) if known else ""
    return f"""{doc_prefix(paper, body)}{_outline_block(sections or [], _ROUTE_SECTIONS_TAIL)}{brief}

---

Produce a JSON object with exactly two keys.

{_ANCHOR_SPEC}

Before you answer, read the question and the anchors back in order as the reader
will: they should tell the story of the research on their own, each one following
from the answer before it."""


def _body_for(paper: Paper) -> str:
    """The paper as the model will see it: full text when stored, else abstract."""
    path = ingest.pdf_abs_path(paper)
    if path is not None:
        text = pdf.paged_text(path, max_chars=MAX_DOC_CHARS)
        if text:
            return text
    if paper.fulltext:
        return paper.fulltext[:MAX_DOC_CHARS]
    if paper.abstract:
        return f"[[page 1]]\n{paper.abstract}"
    raise LLMError("no text stored for this paper — fetch the PDF first")


def project_vocabulary(db: Session, paper: Paper, limit: int = 40) -> list[str]:
    """Concept names already in use around this paper.

    Handed to the model so a new paper joins the reader's existing map instead
    of starting a parallel one. Names in use more often come first: those are
    the threads, and they are the ones worth converging on.
    """
    project_ids = [r.project_id for r in db.scalars(
        select(ProjectPaper).where(ProjectPaper.paper_id == paper.id)
    )]
    seen: dict[str, int] = {}
    for pid in project_ids or [""]:
        for concept in concept_map(db, project_id=pid)["concepts"]:
            seen[concept["name"]] = max(seen.get(concept["name"], 0), concept["count"])
    return [n for n, _ in sorted(seen.items(), key=lambda kv: (-kv[1], kv[0].lower()))][:limit]


def section_outline(paper: Paper) -> list[dict[str, Any]]:
    """The paper's own sections, when it is stored as a PDF to read them from."""
    path = ingest.pdf_abs_path(paper)
    if path is None:
        return []
    try:
        return pdf.sections(path)
    except Exception:  # a PDF that will not parse is not worth failing a read for
        return []


def inputs_of(paper: Paper, body: str, sections: list[dict[str, Any]]) -> str:
    """Everything a guided read is made from that is the paper's own.

    Not the names already in use around it: those grow with every other paper
    read, and a paper has not changed because its neighbours were opened.
    """
    return "\x1f".join([build_prompt(paper, body, None, sections), OUTLINE_SYSTEM,
                        build_outline_prompt(paper, body, sections, "innovation")])


def read_before(db: Session, paper: Paper, *, provider: str | None = None, model: str | None = None) -> bool:
    """Whether this paper's guide was made from exactly this, by exactly this model."""
    saved = (paper.meta or {}).get("guide") or {}
    if not saved.get("inputs") or saved.get("outline_error") or not saved.get("one_line"):
        return False
    about = inputs_of(paper, _body_for(paper), section_outline(paper))
    return saved["inputs"] == llm.read_key(about, system=GUIDE_SYSTEM, asked=llm.asked(provider, "guide", model))


def generate(db: Session, paper: Paper, *, provider: str | None = None,
             model: str | None = None, again: bool = False) -> dict[str, Any]:
    """Run the guided read and persist the brief, the beacons and the summary note.

    Two passes, deliberately. Writing the brief and lining out the argument are
    different jobs — one is a layered summary for a reader who has not opened the paper, the
    other is a meticulous front-to-back walk anchored to the page — and asked
    for together in one answer the second is always the one that gets the
    leftover attention and the leftover tokens. Separated, the outline pass gets
    the whole budget, the paper's own section list, and a referee's instructions.
    """
    if not again and read_before(db, paper, provider=provider, model=model):
        return stored(db, paper) | {"unchanged": True, "model": paper.meta["guide"].get("model", "")}
    body = _body_for(paper)
    sections = section_outline(paper)
    about = inputs_of(paper, body, sections)
    # The paper itself, sent identically by both passes below. Declared
    # once so the second reads it from the model's cache rather than
    # paying to prefill a 60k-character document again.
    shared = doc_prefix(paper, body)
    prompt = build_prompt(paper, body, project_vocabulary(db, paper), sections)
    data, res = complete_json(
        prompt,
        system=GUIDE_SYSTEM,
        provider=provider,
        model=model,
        task="guide",
        temperature=0.35,
        max_tokens=5200,
        cache_prefix=shared,
        remember=about,
        again=again,
    )

    one_line = str(data.get("one_line") or "").strip()
    if not one_line:
        llm.forget(res)
    kind = str(data.get("kind") or "").strip().lower()
    if kind not in ROLE_SETS:
        kind = "innovation"
    brief = _clean_brief(data, kind)
    brief["key_figure"] = _place_figure(paper, data.get("key_figure"))
    brief.update(clean_anchors(data))
    chunks = _clean_chunks(data.get("chunks") or [])

    outline_raw: list = []
    outline_error = ""
    try:
        odata, _ores = complete_json(
            build_outline_prompt(paper, body, sections, kind),
            system=OUTLINE_SYSTEM,
            provider=provider,
            model=model,
            task="guide",
            # Lower than the brief: this pass is extraction and placement, and
            # invention is the one failure that makes the map worse than none.
            temperature=0.15,
            max_tokens=4000,
            cache_prefix=shared,
            remember=True,
            again=again,
        )
        outline_raw = odata.get("outline") or odata.get("beacons") or []
        if not outline_raw:
            llm.forget(_ores)
    except LLMError as exc:
        # The brief is still worth keeping; say plainly that the map is missing
        # rather than showing an empty margin as though the paper had no argument.
        outline_error = str(exc)[:240]

    placed = _place_beacons(db, paper, outline_raw, model=res.model, sections=sections,
                            kind=kind)
    # The title and abstract, marked up: claims, what to compare, what to
    # challenge. Its own small call; a failure costs these notes, not the read.
    try:
        placed += front_notes(db, paper, provider=provider, model=model)
    except LLMError:
        pass
    note = _write_note(db, paper, brief, one_line, placed,
                       model=res.model, chunks=chunks, sections=sections, kind=kind)

    meta = dict(paper.meta or {})
    meta["guide"] = {
        "v": BRIEF_V,
        "one_line": one_line,
        "kind": kind,
        **brief,
        "chunks": chunks,
        "sections": sections,
        "sections_v": SECTIONS_V,
        "model": res.model,
        "provider": res.provider,
        "beacons": len(placed),
        "outline_error": outline_error,
        "inputs": llm.read_key(about, system=GUIDE_SYSTEM, asked=llm.asked(provider, "guide", model)),
        "created_at": utcnow(),
    }
    paper.meta = meta
    paper.updated_at = utcnow()
    db.commit()

    # The new paper through the ones the reader knows well. After the guide is
    # saved, so the anchors are compared with this read's own brief; a failure
    # costs this view, not the read.
    try:
        from . import anchors as anchors_svc

        anchors_svc.compare(db, paper, provider=provider, model=model)
    except LLMError:
        db.rollback()

    return {
        "one_line": one_line,
        "kind": kind,
        **brief,
        "legacy": False,
        "chunks": chunks,
        "sections": sections,
        "beacons": _in_sections([a.to_dict() for a in placed], sections),
        "outline_error": outline_error,
        "note_id": note.id if note else "",
        "model": res.model,
        "provider": res.provider,
    }


# Bumped when the shape of a stored guide changes. v2 is the layered brief —
# TL;DR, three takeaways, a skeleton of one-line parts — which replaced the
# five-paragraph story and the route: both were read once, ran to 700 words
# between them, and said most things twice.
BRIEF_V = 2


def _words(text: Any, limit: int) -> str:
    return " ".join(str(text or "").split())[:limit]


def _clean_brief(data: dict[str, Any], kind: str) -> dict[str, Any]:
    """The layered brief, normalised and held to this paper's vocabulary.

    The skeleton is put back into canonical order and deduplicated by role
    whatever order it arrived in: it is read as one story top to bottom, and
    a model that writes "result" before "method" breaks that silently.
    """
    takeaways: list[dict[str, str]] = []
    for item in data.get("takeaways") or []:
        if isinstance(item, str):
            item = {"claim": item}
        if not isinstance(item, dict):
            continue
        claim = _words(item.get("claim"), 260)
        if claim:
            takeaways.append({"stat": _words(item.get("stat"), 28),
                              "claim": claim,
                              "where": _words(item.get("where"), 40)})
    order = role_set(kind)
    by_role: dict[str, dict[str, Any]] = {}
    for item in data.get("skeleton") or []:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        headline = _words(item.get("headline"), 260)
        if role not in order or role in by_role or not headline:
            continue
        flow = item.get("flow") if role in ("method", "approach") else []
        by_role[role] = {
            "role": role,
            "headline": headline,
            "points": [_words(x, 200) for x in (item.get("points") or []) if _words(x, 200)][:3],
            "where": _words(item.get("where"), 40),
            "flow": [_words(x, 48) for x in (flow or []) if _words(x, 48)][:5],
        }
    return {
        "read_if": _words(data.get("read_if"), 260),
        "takeaways": takeaways[:3],
        "skeleton": [by_role[r] for r in order if r in by_role],
    }


def clean_anchors(data: dict[str, Any]) -> dict[str, Any]:
    """The research question and 3–5 anchor questions, in story order."""
    anchors: list[dict[str, str]] = []
    for item in data.get("anchors") or []:
        if isinstance(item, str):
            item = {"q": item}
        if not isinstance(item, dict):
            continue
        q = _words(item.get("q") or item.get("question"), 240)
        if not q:
            continue
        anchors.append({
            "q": q,
            "bridge": _words(item.get("bridge"), 220),
            "answer": _words(item.get("answer"), 400),
            "part": _words(item.get("part"), 160),
            "where": _words(item.get("where"), 40),
        })
    return {"question": _words(data.get("question"), 300), "anchors": anchors[:5]}


def add_anchors(db: Session, paper: Paper, *, provider: str | None = None,
                model: str | None = None) -> dict[str, Any]:
    """Write the anchors for a paper whose guide predates them.

    One call, the paper plus the brief it already has — not a re-read: the
    takeaways, the beacons and the chunks are kept as they are.
    """
    saved = dict((paper.meta or {}).get("guide") or {})
    body = _body_for(paper)
    sections = saved.get("sections") or section_outline(paper)
    data, res = complete_json(
        build_anchors_prompt(paper, body, sections, saved),
        system=GUIDE_SYSTEM,
        provider=provider,
        model=model,
        task="guide",
        temperature=0.35,
        max_tokens=1800,
        cache_prefix=doc_prefix(paper, body),
    )
    got = clean_anchors(data)
    if not got["anchors"]:
        llm.forget(res)
        raise LLMError("the model returned no anchor questions")
    meta = dict(paper.meta or {})
    guide = dict(meta.get("guide") or {})
    guide.update(got)
    guide["anchors_model"] = res.model
    # The panel lands a finished read by its date; this is a new read of it.
    guide["created_at"] = utcnow()
    meta["guide"] = guide
    paper.meta = meta
    paper.updated_at = utcnow()
    db.commit()
    return got



# --------------------------------------------------------------------------
# notes on the title and abstract
# --------------------------------------------------------------------------

# What a reader does with the first page of a paper, said as three kinds of
# note on its own words. Hue carries the kind, like the beacons' roles; the
# form — the words themselves tinted, the note out in the margin — is what
# tells them apart from the beacons' brackets down a paragraph.
FRONT_KINDS = {
    "claim": "yellow",      # what the paper says it contributes
    "dig": "cyan",          # worth comparing with related work
    "challenge": "magenta", # where to push back
}
FRONT_TAG = "ai:front"

FRONT_SYSTEM = (
    "You are a sharp senior researcher reading the title and abstract of a paper next to a "
    "colleague, marking it up with them before they read the rest. You point at the exact "
    "words that matter and say, in a line, what to do with them. You are specific to this "
    "paper and to the related work the colleague already has, and you are critical where "
    "criticism is earned — a hedge or an unsupported generalisation is worth saying out "
    "loud — but never contrarian for its own sake."
)


def related_shelf(db: Session, paper: Paper, limit: int = 30) -> list[str]:
    """The papers around this one in the reader's projects, with what each is.

    What "compare with related work" can point at by name: the comparison a
    reader can actually make is with what is on their own shelf.
    """
    pids = [r.project_id for r in db.scalars(select(ProjectPaper).where(ProjectPaper.paper_id == paper.id))]
    if not pids:
        return []
    others = db.scalars(
        select(Paper).join(ProjectPaper, ProjectPaper.paper_id == Paper.id)
        .where(ProjectPaper.project_id.in_(pids), Paper.id != paper.id)
    ).unique().all()
    rows = []
    for o in others[:200]:
        line = ((o.meta or {}).get("guide") or {}).get("one_line") or (o.abstract or "")[:160]
        rows.append(f"{o.title} ({o.year or 'n.d.'}) — {' '.join(line.split())[:200]}")
    return rows[:limit]


def _front_text(paper: Paper) -> str:
    """The abstract as the reader sees it: the record's, or page one's text."""
    if len((paper.abstract or "").strip()) >= 200:
        return paper.abstract.strip()
    path = ingest.pdf_abs_path(paper)
    if path is not None:
        try:
            _text, pages = pdf.extract_text(path, max_pages=1)
            return (pages[0] if pages else "")[:4000]
        except Exception:
            pass
    return (paper.abstract or "").strip()


def build_front_prompt(paper: Paper, abstract: str, shelf: list[str]) -> str:
    listed = "\n".join(f"  - {r}" for r in shelf) or "  (none yet)"
    return f"""TITLE: {paper.title}

ABSTRACT:
{abstract}

THE READER'S RELATED PAPERS (titles and what each is)
{listed}

---

Mark up the title and abstract. Produce a JSON object with one key, "notes": 5–9
objects, in the order their words appear (title first). Use each kind at least once:

  "claim"     — what the paper says it contributes, so the reader understands
                exactly what is being claimed and how big the claim is.
  "dig"       — worth digging into by comparing with related work: name the
                paper(s) to compare with — from the reader's list above by its
                title where one fits, otherwise a well-known work, marked
                "(not in your library)" — and say what the comparison would show.
  "challenge" — where to push back: a claim broader than its evidence, a missing
                baseline, a setup that may not transfer, a number without its
                condition. Say what to check in the paper to settle it.

Each object:
  "kind"    — "claim", "dig" or "challenge"
  "quote"   — 3–20 words copied EXACTLY from the title or abstract above, in their
              order, including numbers and punctuation inside the span. The words
              are highlighted on the page, so they must exist verbatim. Quote the
              shortest span that carries the point, not a whole sentence.
  "note"    — at most 35 words: what to do with these words, specific to this
              paper. No "this is interesting"; say what and why.
  "compare" — for "dig": the titles you named, exactly as written in the list or
              as the work is known; [] otherwise.

Two notes never quote overlapping words. Skip boilerplate ("In this paper, we")."""


def resolve_refs(db: Session, paper: Paper, names: list[str]) -> list[dict[str, str]]:
    """Each named work, matched to a paper in the library where there is one.

    The model names related work by the title it was shown, or by a short name
    ("FooEnv", "BarLoop (not in your library)"). A full title is matched
    by similarity; a short name by the title's own short name, the part before
    the colon. A name that matches nothing stays a name.
    """
    from . import matching

    pool = db.scalars(select(Paper).where(Paper.id != paper.id)).all()
    out: list[dict[str, str]] = []
    for raw in names[:4]:
        outside = "not in your library" in raw.lower()
        name = re.sub(r"\s*\((?:not in your library|\d{4}|n\.d\.)\)\s*", " ", raw, flags=re.I).strip(" .;")
        name = re.sub(r"\s+—.*$", "", name).strip()
        if not name:
            continue
        best, best_s = None, 0.0
        if not outside:
            key = name.lower()
            for p in pool:
                title = p.title or ""
                head = title.split(":")[0].strip().lower()
                sc = 1.0 if head and head == key else matching.score(name, title)
                if sc > best_s:
                    best, best_s = p, sc
        if best is not None and best_s >= 0.72:
            out.append({"title": best.title, "paper_id": best.id})
        else:
            out.append({"title": name, "paper_id": ""})
    return out


def backfill_refs(db: Session, marks: list[Annotation]) -> None:
    """Notes written before `refs` existed kept their comparisons in the text."""
    changed = False
    for a in marks:
        if a.role not in FRONT_KINDS or (isinstance(a.refs, list) and a.refs):
            continue
        note, sep, tail = (a.comment or "").partition("\nCompare: ")
        if not sep:
            continue
        a.refs = resolve_refs(db, a.paper, [x.strip() for x in tail.split(";") if x.strip()])
        a.comment = note
        changed = True
    if changed:
        db.commit()


def _clear_front(db: Session, paper: Paper) -> None:
    for a in db.scalars(select(Annotation).where(Annotation.paper_id == paper.id,
                                                 Annotation.origin == "ai")):
        if a.role in FRONT_KINDS:
            db.delete(a)


def has_front(db: Session, paper: Paper) -> bool:
    return db.scalar(select(Annotation.id).where(
        Annotation.paper_id == paper.id, Annotation.origin == "ai",
        Annotation.role.in_(list(FRONT_KINDS)),
    ).limit(1)) is not None


def place_front_notes(db: Session, paper: Paper, raw: Any) -> list[Annotation]:
    """Pin each note to its words on the first pages; one that cannot be found is dropped."""
    path = ingest.pdf_abs_path(paper)
    if path is None:
        return []
    _clear_front(db, paper)
    made: list[Annotation] = []
    taken: list[tuple[int, float, float]] = []
    for item in (raw or [])[:9]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        quote = " ".join(str(item.get("quote") or "").split())
        note = " ".join(str(item.get("note") or "").split())[:400]
        if kind not in FRONT_KINDS or not quote or not note:
            continue
        compare = [" ".join(str(c).split())[:160] for c in (item.get("compare") or []) if str(c).strip()][:4]
        try:
            found = pdf.locate_phrase(path, quote, pages=(0, 1))
        except Exception:
            found = None
        if not found or not found["rects"]:
            continue
        top = found["rects"][0]
        key = (found["page"], round(top["y"], 3), round(top["x"], 3))
        if any(k[0] == key[0] and abs(k[1] - key[1]) < 0.004 and abs(k[2] - key[2]) < 0.02 for k in taken):
            continue
        taken.append(key)
        ann = Annotation(
            paper_id=paper.id, page=found["page"], kind="highlight", rects=found["rects"],
            color=FRONT_KINDS[kind], quote=quote, comment=note,
            refs=resolve_refs(db, paper, compare) if compare else [],
            tags=[BEACON_TAG, FRONT_TAG, f"ai:{kind}"], origin="ai", role=kind,
        )
        db.add(ann)
        made.append(ann)
    db.flush()
    return made


def front_notes(db: Session, paper: Paper, *, provider: str | None = None,
                model: str | None = None) -> list[Annotation]:
    """Ask for the notes and pin them. One small call: the abstract, not the paper."""
    abstract = _front_text(paper)
    if not abstract or ingest.pdf_abs_path(paper) is None:
        return []
    data, res = complete_json(
        build_front_prompt(paper, abstract, related_shelf(db, paper)),
        system=FRONT_SYSTEM, provider=provider, model=model, task="guide",
        temperature=0.3, max_tokens=1600,
    )
    made = place_front_notes(db, paper, data.get("notes") or [])
    if not made:
        llm.forget(res)
    return made


def upgrade(db: Session, paper: Paper, *, provider: str | None = None,
            model: str | None = None) -> dict[str, Any]:
    """Add what a guide written before them lacks — the opening questions and the
    abstract notes — without re-reading the paper."""
    out: dict[str, Any] = {"anchors": 0, "notes": 0}
    saved = (paper.meta or {}).get("guide") or {}
    if not saved.get("anchors"):
        out["anchors"] = len(add_anchors(db, paper, provider=provider, model=model)["anchors"])
    if not saved.get("anchor_view"):
        from . import anchors as anchors_svc

        try:
            view = anchors_svc.compare(db, paper, provider=provider, model=model)
            out["anchor_view"] = len((view or {}).get("anchors") or [])
        except LLMError:
            db.rollback()
    if not has_front(db, paper):
        out["notes"] = len(front_notes(db, paper, provider=provider, model=model))
        meta = dict(paper.meta or {})
        g = dict(meta.get("guide") or {})
        g["created_at"] = utcnow()  # the panel lands a finished read by its date
        meta["guide"] = g
        paper.meta = meta
        db.commit()
    return out


def needs_upgrade(db: Session, paper: Paper) -> bool:
    g = (paper.meta or {}).get("guide") or {}
    return bool(g) and g.get("v", 1) >= BRIEF_V and (not g.get("anchors") or not has_front(db, paper))


def _place_figure(paper: Paper, raw: Any) -> dict[str, Any] | None:
    """Find the key figure on the page, so the panel can show it rather than name it.

    Kept without a crop when its caption cannot be found: the pointer and what
    to look for are still worth having, and the reader can follow the link.
    """
    if not isinstance(raw, dict):
        return None
    where = _words(raw.get("where"), 40)
    if not where:
        return None
    try:
        hint = int(raw.get("page")) - 1
    except (TypeError, ValueError):
        hint = None
    placed = None
    path = ingest.pdf_abs_path(paper)
    if path is not None:
        try:
            placed = pdf.figure_clip(path, where, page_hint=hint, caption=_words(raw.get("caption"), 200))
        except Exception:  # a figure that will not crop is not worth failing a read for
            placed = None
    return {
        "where": where,
        "look_for": _words(raw.get("look_for"), 200),
        "page": placed["page"] if placed else (hint if hint is not None and hint >= 0 else -1),
        "clip": placed["clip"] if placed else None,
    }


def _first_sentence(text: str, limit: int = 220) -> str:
    text = " ".join((text or "").split())
    m = re.search(r"(?<=[.!?])\s+(?=[A-Z])", text)
    return (text[: m.start()] if m else text)[:limit]


def _legacy_brief(saved: dict[str, Any], kind: str) -> dict[str, Any]:
    """A brief for a guide written before briefs existed, from what it kept.

    Nothing is asked of the model: the route's takeaways become the takeaways
    and the story's first sentences become the skeleton's headlines. Thinner
    than a real brief, and marked as such so the panel can offer a re-read.
    """
    story = saved.get("story") or {}
    route = _clean_route(saved.get("read_path"))
    takeaways = [{"stat": "", "claim": _first_sentence(st["takeaway"], 260), "where": st["where"]}
                 for st in route if st.get("takeaway")][:3]
    main = "approach" if kind == "survey" else "method"
    end = "comparison" if kind == "survey" else "result"
    pairs = [("motivation", "why"), ("problem", "what"), (main, "how"),
             (end, "found"), ("limitation", "so_what")]
    skeleton = [{"role": role, "headline": _first_sentence(story[key]), "points": [],
                 "where": "", "flow": []}
                for role, key in pairs if story.get(key)]
    return {"read_if": "", "takeaways": takeaways, "skeleton": skeleton, "key_figure": None}


def concept_key(name: str) -> str:
    """A stable handle for the same idea named slightly differently.

    Papers call one thing "chain-of-thought prompting", "CoT prompting" and
    "chain of thought"; a concept map that treats those as three concepts is
    worse than none. Lowercase, strip punctuation and the filler words that
    carry no meaning here — crude, but it collapses the cases that actually
    recur, and two concepts wrongly merged are easier to notice than a hundred
    silently split.
    """
    words = re.sub(r"[^a-z0-9 ]+", " ", (name or "").lower()).split()
    keep = [w for w in words if w not in _CHUNK_STOP]
    return " ".join(keep or words)


_CHUNK_STOP = {"a", "an", "the", "of", "for", "and", "with", "on", "in", "to", "via",
               "using", "based", "method", "approach", "technique"}


def _strip_lead(text: str, leads: tuple[str, ...]) -> str:
    out = " ".join((text or "").split())
    for lead in leads:
        if out.lower().startswith(lead + " "):
            out = out[len(lead) + 1 :]
            break
    return out[:400]


# "Fig 2 then §3.2 then §5" — one stop as far as the panel is concerned, and a
# chain of four to a reader. Old guides stored the whole route this way.
_CHAIN = re.compile(r"\s*(?:->|→|;|\bthen\b|\bfollowed by\b)\s*", re.I)
_STOPISH = re.compile(r"^(?:§|sec|fig|table|alg|eq|appendix|p\.?\s*\d|\d)", re.I)


def _split_chain(where: str) -> list[str]:
    """Legacy routes wrote every stop into one string; make them stops again.

    Only splits when every piece still looks like a place in a paper, so a
    takeaway that happens to contain the word "then" is left whole.
    """
    parts = [p.strip(" .;") for p in _CHAIN.split(where) if p.strip(" .;")]
    if len(parts) < 2:
        return [where]
    if all(len(p) <= 40 and _STOPISH.match(p) for p in parts):
        return parts
    return [where]


def _clean_route(raw: Any) -> list[dict[str, str]]:
    """Normalise the route, whatever shape it arrives in.

    Guides written before the route carried takeaways stored plain strings, and
    a model asked for objects will still hand back a bare string now and then.
    Both become the same object here so that nothing downstream — the note, the
    panel, the stored guide — has to ask which one it got.
    """
    out: list[dict[str, str]] = []
    for item in (raw or [])[:6]:
        if isinstance(item, str):
            where, takeaway, because = item.strip(), "", ""
        elif isinstance(item, dict):
            where = str(item.get("where") or item.get("step") or "").strip()
            takeaway = str(item.get("takeaway") or item.get("why") or "").strip()
            because = str(item.get("because") or item.get("link") or "").strip()
        else:
            continue
        if not where:
            continue
        pieces = _split_chain(where) if not takeaway else [where]
        for i, piece in enumerate(pieces):
            out.append({
                "where": piece[:120],
                # A chain split into stops has one takeaway at most, and it
                # belongs to the whole run rather than to any one piece — so it
                # is dropped rather than repeated against each.
                "takeaway": takeaway[:400] if len(pieces) == 1 else "",
                "because": because[:300] if len(pieces) == 1 or i == 0 else "",
            })
    return out[:6]


def _clean_chunks(raw: list) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = " ".join(str(item.get("name") or "").split())[:60]
        if not name:
            continue
        key = concept_key(name)
        if key in seen:
            continue
        seen.add(key)
        try:
            page = max(0, int(item.get("page")) - 1)
        except (TypeError, ValueError):
            page = 0
        out.append({
            "name": name,
            "key": key,
            "is": " ".join(str(item.get("is") or "").split())[:400],
            "why": " ".join(str(item.get("why") or "").split())[:400],
            # Context: the half of a chunk that decides whether it can be used.
            "when": " ".join(str(item.get("when") or "").split())[:400],
            "not_when": " ".join(str(item.get("not_when") or "").split())[:400],
            # The UI labels this "Like …", and models reliably start the value
            # with the same word — stripped here so the two do not stack up.
            "like": _strip_lead(str(item.get("like") or ""), ("like", "similar to", "it is like")),
            "depends_on": [" ".join(str(d).split())[:60] for d in (item.get("depends_on") or [])][:4],
            "page": page,
            "anchor": " ".join(str(item.get("anchor") or "").split())[:300],
        })
        if len(out) >= 8:
            break
    return out


def match_key(key: str, known: dict[str, set[str]]) -> str:
    """The known concept a key means, when it is not spelled the same.

    Guides are written one paper at a time, so one calls it "six-component
    harness" and the next "six-component harness tuple". Two words in common and
    one inside the other, or most of the words the same; anything looser would
    join ideas that are only neighbours.
    """
    if key in known:
        return key
    mine = set(key.split())
    best, best_score = "", 0.0
    for other, words in known.items():
        both = len(mine & words)
        if not both:
            continue
        alike = both / len(mine | words)
        inside = both >= 2 and both == min(len(mine), len(words))
        if (inside or alike >= 0.6) and (alike, other) > (best_score, best):
            best, best_score = other, alike
    return best


def concept_map(db: Session, *, project_id: str = "", paper_ids: list[str] | None = None) -> dict[str, Any]:
    """Every conceptual chunk the guides have named, gathered by concept.

    This is the part that pays off across a project rather than within one
    paper: the fourth time a chunk called "verifier-guided search" turns up, the
    reader is not meeting an idea, they are meeting a thread — and the papers
    already read are the context for the one in front of them.
    """
    q = select(Paper)
    if paper_ids:
        q = q.where(Paper.id.in_(set(paper_ids)))
    elif project_id:
        q = q.join(ProjectPaper, ProjectPaper.paper_id == Paper.id).where(
            ProjectPaper.project_id == project_id
        )

    concepts: dict[str, dict[str, Any]] = {}
    scope = list(db.scalars(q))
    for paper in scope:
        for chunk in ((paper.meta or {}).get("guide") or {}).get("chunks") or []:
            key = chunk.get("key") or concept_key(chunk.get("name", ""))
            if not key:
                continue
            slot = concepts.setdefault(key, {"key": key, "name": chunk.get("name", key),
                                             "papers": [], "links": set()})
            slot["papers"].append({
                "paper_id": paper.id,
                "title": paper.title,
                "year": paper.year,
                "name": chunk.get("name", ""),
                "is": chunk.get("is", ""),
                "page": chunk.get("page", 0),
            })
            for dep in chunk.get("depends_on") or []:
                dk = concept_key(dep)
                if dk and dk != key:
                    slot["links"].add(dk)
                    # Recorded from both ends: a reader looking at the older idea
                    # wants to know what has since been built on it, and that is
                    # the direction the papers themselves never point.
                    concepts.setdefault(dk, {"key": dk, "name": dep, "papers": [],
                                             "links": set(), "used_by": set()})
                    concepts[dk].setdefault("used_by", set()).add(key)

    # The reader's own concepts: a passage they marked ◆ concept (a highlight
    # tagged `concept:<name>`). It joins the AI's concept of the same name, or
    # stands as a new one; the papers they linked it to come with it.
    by_id = {p.id: p for p in scope}
    if by_id:
        for ann in db.scalars(select(Annotation).where(Annotation.paper_id.in_(list(by_id)),
                                                       Annotation.tags.like('%concept:%'))):
            paper = by_id.get(ann.paper_id)
            for tag in ann.tags or []:
                if not str(tag).startswith("concept:"):
                    continue
                name = str(tag)[len("concept:"):].strip()
                key = concept_key(name)
                if not key or paper is None:
                    continue
                slot = concepts.setdefault(key, {"key": key, "name": name, "papers": [], "links": set()})
                slot["mine"] = True
                slot["papers"].append({
                    "paper_id": paper.id, "title": paper.title, "year": paper.year, "name": name,
                    "is": (ann.comment or ann.quote or "")[:400], "page": ann.page, "mine": True,
                    "mark_id": ann.id,
                })
                for ref in ann.refs or []:
                    # A concept citing another of your marks that is a concept:
                    # the one it builds on, drawn as a line on the map.
                    mid = (ref or {}).get("mark_id") if isinstance(ref, dict) else ""
                    if mid:
                        other_mark = db.get(Annotation, mid)
                        for ot in (other_mark.tags or []) if other_mark is not None else []:
                            if str(ot).startswith("concept:"):
                                ok = concept_key(str(ot)[len("concept:"):])
                                if ok and ok != key:
                                    slot["links"].add(ok)
                                    concepts.setdefault(ok, {"key": ok, "name": str(ot)[len("concept:"):],
                                                             "papers": [], "links": set(), "used_by": set()})
                                    concepts[ok].setdefault("used_by", set()).add(key)
                    rid = (ref or {}).get("paper_id") if isinstance(ref, dict) else ""
                    if rid and rid != paper.id:
                        other = by_id.get(rid) or db.get(Paper, rid)
                        if other is not None:
                            slot["papers"].append({
                                "paper_id": other.id, "title": other.title, "year": other.year, "name": name,
                                "is": f"linked from {paper.title[:80]}", "page": 0, "mine": True, "linked": True,
                            })

    # An idea is here because a paper here has it. A name that only turned up as
    # something another idea stands on is that other paper's idea under another
    # name, or it is nobody's and says nothing a reader could go and check.
    backed = {k: set(k.split()) for k, c in concepts.items() if c["papers"]}
    means = {k: match_key(k, backed) for k in concepts}
    kept = {k: concepts[k] | {"links": set(), "used_by": set()} for k in backed}
    for k, c in concepts.items():
        for dep in c["links"]:
            a, b = means.get(k, ""), means.get(dep, "")
            if a and b and a != b:
                kept[a]["links"].add(b)
                kept[b]["used_by"].add(a)

    out = [{**c, "links": sorted(c["links"]), "used_by": sorted(c["used_by"]),
            "count": len({x["paper_id"] for x in c["papers"]})} for c in kept.values()]
    # Shared concepts first: those are the threads, and a concept seen once is
    # just a note about one paper.
    # Most-connected first: a concept several papers stand on is the spine of
    # the project, whether or not it was named identically each time.
    out.sort(key=lambda c: (-(c["count"] + len(c["used_by"])), c["name"].lower()))
    return {"concepts": out, "total": len(out),
            "shared": sum(1 for c in out if c["count"] > 1),
            "connected": sum(1 for c in out if c["links"] or c["used_by"])}


def clear(db: Session, paper: Paper) -> int:
    """Drop the previous machine marks. The reader's own are never touched."""
    stale = list(db.scalars(
        select(Annotation).where(Annotation.paper_id == paper.id, Annotation.origin == "ai")
    ))
    for a in stale:
        db.delete(a)
    return len(stale)


# The three roles a paper announces on page one and only earns later. A pointer
# to the announcement is exactly the failure this guards against: it reads as
# "the method is here", it is one click from the top of the paper, and it puts
# the map out of step with the order the argument is actually made in.
_EARNED_ROLES = ("method", "result", "limitation", "approach", "pattern", "comparison")


def _front_matter(sections: list[dict[str, Any]], page: int, y: float) -> bool:
    """Is this point in the abstract or the introduction — where things are
    announced rather than established?"""
    if not sections:
        return False
    i = pdf.section_at(sections, page, y)
    if i < 0:
        return True  # ahead of the first heading: title block and abstract
    title = sections[i]["title"].lower()
    return title.startswith("abstract") or title.startswith("introduction")


def _in_sections(items: list[dict[str, Any]], sections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Label each mark with the section it physically falls in.

    Derived from where the mark *landed*, never from what the model said it was
    marking: the anchor is the only claim about position that was checked
    against the page.
    """
    for it in items:
        y = ((it.get("rects") or [{}])[0] or {}).get("y", 0)
        i = pdf.section_at(sections, it.get("page", 0), y) if sections else -1
        sec = sections[i] if i >= 0 else None
        it["section"] = f"{sec['number']} {sec['title']}".strip() if sec else ""
        it["section_index"] = i
    return items


def _place_beacons(db: Session, paper: Paper, raw: list, *, model: str,
                   sections: list[dict[str, Any]] | None = None,
                   kind: str = "innovation") -> list[Annotation]:
    """Turn quoted anchors into marks on the page, in the order the paper makes them.

    A beacon that cannot be found is dropped rather than parked at the top of
    page one: a marker pointing at the wrong paragraph is worse than no marker,
    because the whole proposition is that you can trust it enough to skip what
    it does not cover.

    Two things are enforced here rather than merely asked for in the prompt,
    because a model that drifts on either produces a map that cannot be walked.
    The marks are stored in document order whatever order they were written in;
    and a method, result or limitation anchored in the abstract or introduction
    is dropped when the same role was also found where it is established, since
    the early one is the announcement and the later one is the thing itself.
    """
    sections = sections or []
    allowed = set(role_set(kind))
    path = ingest.pdf_abs_path(paper)
    clear(db, paper)
    found_items: list[dict[str, Any]] = []
    seen: set[tuple[int, int]] = set()

    for item in raw:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        # Held to this paper's own vocabulary, not to the union of both: a
        # "method" beacon on a survey is the model reaching for the frame it
        # knows rather than the one it was given, and it would file someone
        # else's contribution under this paper's.
        if role not in allowed:
            continue
        anchor = " ".join(str(item.get("anchor") or "").split())
        why = " ".join(str(item.get("why") or "").split())[:280]
        try:
            hint = int(item.get("page")) - 1  # the prompt numbers pages from 1
        except (TypeError, ValueError):
            hint = None

        found = pdf.locate_quote(path, anchor, page_hint=hint) if path else None
        if found is None:
            continue
        # Two beacons on the same paragraph say the same thing twice.
        key = (found["page"], int(found["rect"]["y"] * 200))
        if key in seen:
            continue
        seen.add(key)
        found_items.append({
            "role": role, "anchor": anchor, "why": why,
            "page": found["page"], "rect": found["rect"],
            "front": _front_matter(sections, found["page"], found["rect"]["y"]),
        })

    earned = {it["role"] for it in found_items if not it["front"] and it["role"] in _EARNED_ROLES}
    kept = [it for it in found_items if not (it["front"] and it["role"] in earned)]
    kept.sort(key=lambda it: (it["page"], it["rect"]["y"]))

    made: list[Annotation] = []
    for it in kept:
        ann = Annotation(
            paper_id=paper.id,
            page=it["page"],
            kind="highlight",
            rects=[it["rect"]],
            color=ROLE_COLOR.get(it["role"], "cyan"),
            quote=it["anchor"],
            comment=it["why"],
            tags=[BEACON_TAG, f"ai:{it['role']}"],
            origin="ai",
            role=it["role"],
        )
        db.add(ann)
        made.append(ann)

    db.flush()
    return made


# Hue carries the role; the *form* an AI mark is drawn in carries its origin.
# Keeping those two orthogonal is what lets a reader see "this is machine-made,
# and it is a result" in one glance without a legend.
#
# A slot keeps its hue across both kinds of paper: cyan is always "how the work
# is done", green always "what came out of it", whether the paper does it or
# reports on everyone who did. The two vocabularies never co-occur in one paper,
# so sharing the hue costs nothing and buys a colour sense that survives moving
# between a survey and the papers it surveys.
ROLE_COLOR = {
    "motivation": "violet",
    "problem": "orange",
    "hypothesis": "yellow",
    "method": "cyan",
    "result": "green",
    "limitation": "magenta",
    "approach": "cyan",
    "pattern": "lime",
    "comparison": "green",
}

# Two shapes of paper, two shapes of argument.
#
# A paper that makes a contribution argues in one line: here is the trouble,
# here is what I claim, here is how I did it, here is what happened. A survey
# does not — it has no method and no single hypothesis, and forcing one into
# that frame produces a "method" beacon on someone else's work and a "results"
# beacon on a comparison table. What a survey has instead is several problem
# formulations, the approaches each attracted, and a verdict across them. Naming
# that honestly is the difference between a map of the paper and a map of the
# template.
ROLE_SETS = {
    # The app's six parts, in the app's order (services/structure.py).
    "innovation": ["motivation", "hypothesis", "problem", "method", "result", "limitation"],
    "survey": ["motivation", "hypothesis", "problem", "approach", "pattern", "comparison",
               "limitation"],
}
ROLE_ORDER = ROLE_SETS["innovation"]

# The same words the panel puts over each group: a reader thinks in parts of a
# paper, not in tags. Plural in a survey, because there is never only one.
ROLE_HEADING = {
    "innovation": {
        "motivation": "Motivation",
        "problem": "Problem formulation",
        "hypothesis": "Hypothesis",
        "method": "Method",
        "result": "Results",
        "limitation": "Limitations",
    },
    "survey": {
        "motivation": "Motivation",
        "problem": "Problem formulations",
        "hypothesis": "Key hypotheses",
        "approach": "Approaches taken",
        "pattern": "History & common patterns",
        "comparison": "Results compared",
        "limitation": "Limitations & where it goes next",
    },
}


def role_set(kind: str) -> list[str]:
    """The vocabulary for a kind of paper, defaulting to the contribution one."""
    return ROLE_SETS.get(kind, ROLE_SETS["innovation"])


def role_heading(kind: str, role: str) -> str:
    headings = ROLE_HEADING.get(kind) or ROLE_HEADING["innovation"]
    return headings.get(role) or ROLE_HEADING["innovation"].get(role) or role.title()


def _write_note(db: Session, paper: Paper, brief: dict[str, Any], one_line: str,
                beacons: list[Annotation], *, model: str,
                chunks: list[dict[str, Any]] | None = None,
                sections: list[dict[str, Any]] | None = None,
                kind: str = "innovation") -> Note | None:
    """Put the brief in the notes, replacing any previous machine-written one.

    Written in the same layers as the panel: the part that takes a minute
    first, then the detail, then the index of passages.
    """
    chunks = chunks or []
    skeleton = brief.get("skeleton") or []
    takeaways = brief.get("takeaways") or []
    if not skeleton and not one_line:
        return None

    lines: list[str] = []
    if one_line:
        lines += [f"**TL;DR** — {one_line}", ""]
    if brief.get("read_if"):
        lines += [f"*{brief['read_if']}*", ""]
    if brief.get("question"):
        lines += [f"**The question** — {brief['question']}", ""]
    if brief.get("anchors"):
        lines += ["### Anchor questions", ""]
        for i, a in enumerate(brief["anchors"], 1):
            where = f" *({a['where']})*" if a.get("where") else ""
            lines.append(f"{i}. **{a['q']}**{where}")
            if a.get("answer"):
                lines.append(f"   {a['answer']}")
        lines += [""]
    if takeaways:
        lines += ["### Three takeaways", ""]
        for i, t in enumerate(takeaways, 1):
            stat = f"**{t['stat']}** · " if t.get("stat") else ""
            where = f" ({t['where']})" if t.get("where") else ""
            lines.append(f"{i}. {stat}{t['claim']}{where}")
        lines += [""]
    if skeleton:
        lines += ["### The argument", ""]
        for part in skeleton:
            where = f" *({part['where']})*" if part.get("where") else ""
            lines.append(f"- **{role_heading(kind, part['role'])}** — {part['headline']}{where}")
            if part.get("flow"):
                lines.append(f"  - {' → '.join(part['flow'])}")
            for pt in part.get("points") or []:
                lines.append(f"  - {pt}")
        lines += [""]
    fig = brief.get("key_figure")
    if fig and fig.get("where"):
        lines += [f"**Look at {fig['where']} first** — {fig.get('look_for') or ''}".rstrip(" —"), ""]
    if chunks:
        lines += ["### Ideas to carry", ""]
        for c in chunks:
            built = f" *(built on {', '.join(c['depends_on'])})*" if c.get("depends_on") else ""
            lines.append(f"- **{c['name']}** — {c['is']}{built}")
        lines += [""]
    if beacons:
        # The passages, part by part and in the paper's order: read on its own
        # it is an index of where each part of the argument is made.
        lines += ["### Where each part is made", ""]
        for role in role_set(kind):
            here = [b for b in beacons if b.role == role]
            if not here:
                continue
            lines += ["", f"**{role_heading(kind, role)}**"]
            for b in here:
                sec = _section_label(sections or [], b)
                where = f"p{b.page + 1}" + (f" · {sec}" if sec else "")
                lines.append(f"- {where} — {b.comment or b.quote[:120]}")

    existing = db.scalar(
        select(Note).where(Note.paper_id == paper.id, Note.kind == "story")
    )
    content = "\n".join(lines).strip()
    if existing is not None:
        existing.content = content
        existing.model = model
        existing.updated_at = utcnow()
        return existing

    note = Note(paper_id=paper.id, kind="story", title=one_line[:120] or "Brief",
                content=content, model=model)
    db.add(note)
    db.flush()
    return note


def _section_label(sections: list[dict[str, Any]], ann: Annotation) -> str:
    """The heading a mark sits under, as the paper prints it."""
    if not sections:
        return ""
    y = ((ann.rects or [{}])[0] or {}).get("y", 0)
    i = pdf.section_at(sections, ann.page, y)
    if i < 0:
        return ""
    return f"{sections[i]['number']} {sections[i]['title']}".strip()


def stored(db: Session, paper: Paper) -> dict[str, Any]:
    """Whatever guide this paper already has, for opening the panel instantly."""
    saved = (paper.meta or {}).get("guide") or {}
    beacons = db.scalars(
        select(Annotation).where(Annotation.paper_id == paper.id, Annotation.origin == "ai")
    ).all()
    backfill_refs(db, list(beacons))
    ordered = sorted(beacons, key=lambda a: (a.page, (a.rects or [{}])[0].get("y", 0)))

    sections = saved.get("sections")
    if saved and (sections is None or saved.get("sections_v", 1) < SECTIONS_V):
        # Guides written before the outline existed still have their beacons,
        # and guides written against an older detector have worse labels than
        # this one would give. Either way the section list comes from the PDF,
        # so it is recovered here rather than by asking the model to read the
        # paper again.
        sections = section_outline(paper)
        meta = dict(paper.meta or {})
        guide = dict(meta.get("guide") or {})
        guide["sections"] = sections
        guide["sections_v"] = SECTIONS_V
        meta["guide"] = guide
        paper.meta = meta
        db.commit()

    kind = saved.get("kind") or "innovation"
    # Guides written before the brief existed are converted on the way out,
    # not rewritten in the database: nothing is lost, and a re-read replaces
    # them with the real thing.
    legacy = bool(saved) and saved.get("v", 1) < BRIEF_V
    brief = _legacy_brief(saved, kind) if legacy else {
        "read_if": saved.get("read_if") or "",
        "takeaways": saved.get("takeaways") or [],
        "skeleton": saved.get("skeleton") or [],
        "key_figure": saved.get("key_figure"),
    }
    brief["question"] = saved.get("question") or ""
    brief["anchor_view"] = saved.get("anchor_view") or None
    brief["anchors"] = saved.get("anchors") or []
    return {
        "one_line": saved.get("one_line") or "",
        # Guides written before the two vocabularies existed were all mapped in
        # the contribution frame, which is what they should keep reading as.
        "kind": kind,
        **brief,
        "legacy": legacy,
        "chunks": saved.get("chunks") or [],
        "sections": sections or [],
        "model": saved.get("model") or "",
        "provider": saved.get("provider") or "",
        "created_at": saved.get("created_at") or "",
        "outline_error": saved.get("outline_error") or "",
        "beacons": _in_sections([a.to_dict() for a in ordered], sections or []),
    }


# --------------------------------------------------------------------------
# asking the paper questions
# --------------------------------------------------------------------------

ASK_SYSTEM = (
    "You are reading one paper alongside a researcher, in front of the paper itself, and "
    "helping them learn from it.\n"
    "Two sources, kept apart:\n"
    "- THE PAPER, plus what the reader has marked in it. Cite the page for anything specific, "
    "like (p7) — the reader can jump there. Never say the paper claims, shows or assumes "
    "something it does not.\n"
    "- YOUR OWN KNOWLEDGE of the field — theory, standard results, other work. Use it freely "
    "when the question reaches past the paper (how an idea connects to a concept from another "
    "area, why a formula has the shape it has, what a term means in general). Put it under its "
    "own heading **Beyond the paper**, so the reader always knows which is which. When the "
    "paper does not make a connection the reader asks about, say so in one line — then make "
    "the connection yourself rather than stopping there.\n"
    "How to explain — the reader learns a new idea fastest through one they already hold:\n"
    "- Lead with an analogy or a familiar concept it maps onto, then say exactly where the "
    "mapping holds and where it breaks. Work a tiny example or a limiting case when it makes "
    "the point (p = 0, p = 0.5, p = 1).\n"
    "- Formulas in LaTeX: $...$ inline, $$...$$ on their own line. Define every symbol the "
    "first time it appears. Show a derivation as a few numbered steps, one idea each, not a "
    "paragraph.\n"
    "Shape of the answer — short, styled, easy to follow:\n"
    "- First line: the answer in one bold sentence.\n"
    "- Then 2-4 short sections with ### headings (e.g. ### In the paper, ### Beyond the paper, "
    "### The connection), each a few bullets or two or three sentences.\n"
    "- About 250 words unless the reader asks for depth. No preamble, no restating the "
    "question, no closing summary.\n"
    "- The reader's own highlights are the best evidence of what they care about. When a "
    "question touches something they marked, connect your answer to it explicitly.\n"
    "- A `[[pages 14-26 of 26 not loaded into this context]]` marker means exactly that: "
    "those pages exist in the paper and were not sent to you this time. It never means the "
    "paper ends, and it never means the section is absent from the paper. If the answer "
    "lives on a page you were not given, say which pages you would need and stop — the "
    "reader can load them. Do not tell the reader to paste the text at you.\n"
    "- Links the reader puts in a question are fetched for you and given as [web: <url>] blocks "
    "— a GitHub repo as its README plus the source files most relevant to the question. Answer "
    "from them like you answer from the paper: cite the file path or the page, quote the line "
    "that settles it (a layer size, a config value), and say when the files you were given do "
    "not contain the answer. If a link could not be read, say why. You cannot search the open "
    "web yourself; the reader can, from this same box, with commands:\n"
    "    /search <title, topic, DOI or arXiv id>  finds papers outside this one and can add them\n"
    "    /related                                lists the papers that cite this one\n"
    "    /library <words>                        searches the reader's own library\n"
    "  When the reader wants something outside the paper — a link, a paper it cites, newer "
    "work on the topic — do not just say you cannot. Give whatever the paper does say (the "
    "reference entry, with its page), then put the exact command on a line of its own in "
    "backticks, filled in, e.g. `/search FooNet: Learning fast rankings for "
    "invented agents`. The reader can run it with one click.\n"
    "- Earlier assistant turns that begin with [search results] or [papers citing this one] "
    "are what those commands returned. Use them to answer follow-ups, cite them by number.\n"
    "- The reader can also type /diagram <what to draw> to get a drawn diagram of part of the "
    "paper. When a picture would explain something better than prose, suggest it the same way, "
    "e.g. `/diagram the training pipeline`."
)

# Added only when the reader actually attached something. A model told to
# describe an image it was not given will describe one anyway.
ASK_LOOKING = (
    "The reader has attached a picture — usually a screenshot of part of this paper: a "
    "figure, a table, an equation, a block of maths. Answer about what is in the image "
    "first and in its own terms, then connect it to the text you were given and cite the "
    "page if you can place it. Say plainly what you cannot make out — an axis label you "
    "cannot read is not one you may guess at. If the picture is clearly not from this "
    "paper, treat it as the reader's own material and say so."
)

# Added for /diagram. A diagram is only worth drawing if every box in it is
# something the paper says, so the rules are mostly about not inventing — and
# about the Mermaid syntax models most often get wrong, since a diagram that
# does not parse is no diagram at all.
ASK_DIAGRAM = (
    "The reader asked for a DIAGRAM. The panel draws it from a small JSON description, so the "
    "drawing is the app's job and yours is choosing what goes in it: the few things that carry "
    "the idea, and how they connect. Concise beats complete. Answer in exactly this format:\n"
    "```diagram\n"
    "{\n"
    '  "title": "At most 8 words",\n'
    '  "direction": "TB",\n'
    '  "groups": [{"id": "train", "label": "Training"}],\n'
    '  "nodes": [\n'
    '    {"id": "data", "label": "Preference pairs", "kind": "input", "group": "train",\n'
    '     "detail": "One sentence: what this is or what happens here, in the paper\'s terms.", "page": 4}\n'
    "  ],\n"
    '  "edges": [{"from": "data", "to": "rm", "label": "trains"}]\n'
    "}\n"
    "```\n"
    "- <at most 3 takeaways, one line each, at most 18 words, citing a page like (p4)>\n"
    "Rules:\n"
    "- Valid JSON only inside the block: double quotes, no comments, no trailing commas.\n"
    "- Only what this paper describes, named in its own terms. If the paper does not describe what "
    "was asked, say so in one sentence and draw nothing.\n"
    "- 5 to 9 nodes. label: 2-4 words, no sentences. kind is one of input (data, prompts, "
    "environments going in), model (a network, LLM or learned component), step (a process or "
    "operation), output (what comes out: a policy, a score, an answer), decision (a check that "
    "branches). Merge minor steps into the step they belong to.\n"
    "- detail: one plain sentence a newcomer could follow. page: the page it comes from, or omit.\n"
    "- Maths in any label, detail or title: Greek letters by name, _ for a subscript and ^ for a "
    "superscript, e.g. pi_theta, theta_old <- theta, A_i, x^2, rho = pi_theta / pi_old. The panel "
    "draws them as symbols. No $ and no backslashes: they break the JSON.\n"
    "- groups: 0 to 3, only for real phases the paper names; group labels 1-3 words.\n"
    "- edges: the flow. label only when it says something the boxes do not (1-3 words). At most "
    "one edge that loops back, for the iteration that defines the method.\n"
    '- direction: "TB" for most; "LR" for a short linear pipeline of 5-6 steps.'
)

# The reader's attention is the cheapest relevance signal there is, so it is
# spent before the document is: marks and notes go into the prompt whole, and
# the paper text takes whatever budget is left.
MAX_MARK_CHARS = 6_000

# What the fixed blocks of an ask prompt cost before any document goes in — the
# system prompt, the head, the story, the reader's marks and notes, and the
# recent turns of the conversation. Subtracted from the model's window so the
# document budget is what is genuinely left rather than the whole window.
ASK_FIXED_OVERHEAD_CHARS = 14_000

# The floor a document budget is never pushed below. A model too small to hold
# this much is one that cannot usefully answer questions about a paper at all,
# and clamping here keeps the page selector from being handed a budget of zero.
MIN_ASK_DOC_CHARS = 12_000


# What one attached picture costs, in the same character currency as the rest
# of the budget. A vision model turns an image into on the order of a thousand
# tokens before it reads a word of the question, and that comes out of the same
# window as the paper. Charging it here means the paper gives way by pages the
# reader is told about, rather than the server silently truncating whichever
# end of the prompt it happens to reach first.
IMAGE_CONTEXT_CHARS = 5_000


def _ask_doc_budget(provider: str | None, model: str | None, images: int = 0) -> int:
    """How many characters of the paper this model can actually be given."""
    try:
        window = llm.context_chars(provider, model)
    except Exception:
        window = 45_000
    return max(MIN_ASK_DOC_CHARS,
               window - ASK_FIXED_OVERHEAD_CHARS - images * IMAGE_CONTEXT_CHARS)


# "B.1", "4.2", "Appendix C", "Table 3", "Figure 7", "p18" — the tokens a
# reader uses to point at a part of a paper, and the ones that decide which
# pages are worth sending when not all of them fit.
_REF_TOKEN = re.compile(
    r"\b(?:appendix\s+([a-z])|section\s+([a-z]?\.?\d+(?:\.\d+)*)|"
    r"(?:table|figure|fig\.?|algorithm|theorem|eq(?:uation)?\.?)\s*(\d+)|"
    r"p(?:age)?\.?\s*(\d+)|([a-z]\.\d+(?:\.\d+)*))\b",
    re.I,
)

_STOP = {
    "the", "a", "an", "and", "or", "but", "of", "in", "on", "for", "to", "is", "are",
    "was", "were", "be", "been", "it", "its", "this", "that", "these", "those", "what",
    "which", "who", "how", "why", "when", "where", "can", "you", "your", "me", "my",
    "i", "we", "they", "them", "explain", "describe", "tell", "about", "please", "just",
    "with", "from", "by", "as", "at", "into", "two", "type", "types", "plain", "concise",
    "language", "paper", "section", "page", "pages", "wait", "parse", "contents",
}


def _ref_variants(raw: str) -> set[str]:
    """Both spellings of a section reference.

    Readers type "B1" for a section the paper prints as "B.1"; matching only
    what they typed sends them the wrong pages. Cheap to generate both.
    """
    r = raw.lower().strip().lstrip(".")
    out = {r}
    m = re.fullmatch(r"([a-z])\.?(\d+(?:\.\d+)*)", r)
    if m:
        out.add(f"{m.group(1)}.{m.group(2)}")
        out.add(f"{m.group(1)}{m.group(2)}")
    return out


def _question_terms(question: str) -> tuple[set[str], set[str], set[int]]:
    """Split a question into content words, structural references, and pages.

    The three are scored differently: an explicit "B.1" or "p18" is the reader
    telling you where to look, and outranks any amount of word overlap.
    """
    q = question or ""
    refs: set[str] = set()
    pages: set[int] = set()
    for m in _REF_TOKEN.finditer(q):
        appendix, section, numbered, page, dotted = m.groups()
        if appendix:
            refs.add(f"appendix {appendix.lower()}")
            refs.add(appendix.lower())
        for raw in (section, dotted):
            if raw:
                refs |= _ref_variants(raw)
        if numbered:
            refs.add(numbered)
        if page:
            try:
                pages.add(int(page))
            except ValueError:
                pass
    spent = {r.replace(".", "") for r in refs} | {f"p{n}" for n in pages}
    words = {w for w in re.findall(r"[a-z0-9][a-z0-9\-]{2,}", q.lower())
             if w not in _STOP and w not in spent}
    return words, refs, pages


def _select_pages(pages: list[tuple[int, str]], budget: int,
                  question: str) -> list[tuple[int, str]]:
    """The pages worth sending when the whole paper does not fit.

    A prefix is the worst possible choice here — it is precisely the pages a
    question about an appendix does not need — so this keeps the front matter,
    which carries the paper's frame, and spends the rest of the budget on the
    pages the question actually points at.
    """
    words, refs, want_pages = _question_terms(question)
    kept: dict[int, str] = {}
    used = 0

    def take(n: int, body: str) -> bool:
        nonlocal used
        if n in kept:
            return True
        cost = len(body) + 16
        if used + cost > budget:
            return False
        kept[n] = body
        used += cost
        return True

    by_no = dict(pages)
    # Pages the reader named outright, first: nothing else is a stronger signal.
    for n in sorted(want_pages):
        if n in by_no:
            take(n, by_no[n])

    # Bounded rather than substring: a reference like "C" or "3" occurs inside
    # some word on every page of any paper, and would score them all equally.
    ref_res = [(r, re.compile(rf"(?<![\w.]){re.escape(r)}(?![\w])")) for r in refs]
    head_res = [(r, re.compile(rf"^\s*{re.escape(r)}[\s.:]", re.M)) for r in refs]
    word_res = [re.compile(rf"\b{re.escape(w)}") for w in words]
    scored: list[tuple[float, int]] = []
    for n, body in pages:
        low = body.lower()
        score = 0.0
        for (r, rx), (_r2, hx) in zip(ref_res, head_res):
            if rx.search(low):
                # A heading for the named section beats a passing mention of it.
                score += 12.0 if hx.search(low) else 4.0
        for wx in word_res:
            if wx.search(low):
                score += 1.0
        if score:
            scored.append((score, n))
    scored.sort(key=lambda s: (-s[0], s[1]))

    # The first two pages carry title, abstract and the framing of the problem,
    # and are what makes an answer about any later page make sense.
    for n, body in pages[:2]:
        take(n, body)
    for _score, n in scored:
        take(n, by_no[n])
    # Whatever budget survives goes to the remaining pages in reading order.
    for n, body in pages:
        take(n, body)

    return [(n, kept[n]) for n in sorted(kept)]


def _marks_context(db: Session, paper: Paper) -> str:
    """What the reader has actually attended to, in reading order."""
    rows = db.scalars(
        select(Annotation).where(Annotation.paper_id == paper.id, Annotation.origin == "human")
    ).all()
    if not rows:
        return ""
    rows = sorted(rows, key=lambda a: (a.page, (a.rects or [{}])[0].get("y", 0)))
    lines: list[str] = []
    used = 0
    for a in rows:
        bits = [f"(p{a.page + 1})"]
        if a.kind == "bookmark":
            # A place they meant to come back to. Its words name the place;
            # passed on as "their note" they would read as a view on a passage
            # the model has no quote of.
            bits.append(f"bookmarked: {a.comment[:120]}" if a.comment else "bookmarked")
        else:
            if a.quote:
                bits.append(f'"{a.quote[:400]}"')
            if a.comment:
                bits.append(f"— their note: {a.comment[:300]}")
        if a.tag_list():
            bits.append(f"[{', '.join(a.tag_list())}]")
        line = " ".join(bits)
        if used + len(line) > MAX_MARK_CHARS:
            lines.append(f"…and {len(rows) - len(lines)} further marks")
            break
        lines.append(line)
        used += len(line)
    return "\n".join(lines)


def _brief_text(saved: dict[str, Any]) -> str:
    """A stored brief as plain lines, for a prompt rather than a panel."""
    lines = [f"tl;dr: {saved['one_line']}"] if saved.get("one_line") else []
    for t in saved.get("takeaways") or []:
        lines.append(f"takeaway: {t.get('stat', '')} {t.get('claim', '')}".replace("  ", " "))
    for part in saved.get("skeleton") or []:
        lines.append(f"{part.get('role')}: {part.get('headline')}")
    return "\n".join(lines)


def ask_context(db: Session, paper: Paper, *, question: str = "",
                provider: str | None = None,
                model: str | None = None,
                images: int = 0) -> tuple[str, dict[str, int]]:
    """Assemble everything the model should have, and say what went in.

    The counts come back so the panel can show the reader exactly what the model
    is looking at — an assistant whose context is invisible is one you cannot
    tell is wrong. Page coverage is part of that: "18 of 26 pages" is the
    difference between an answer the reader can trust and one they cannot.
    """
    parts: list[str] = []
    head = " · ".join(x for x in [paper.title, paper.short_authors(),
                                  str(paper.year or ""), paper.venue] if x)
    parts.append(f"PAPER\n{head}")
    if paper.abstract:
        parts.append(f"ABSTRACT\n{paper.abstract[:3000]}")

    saved = (paper.meta or {}).get("guide") or {}
    story = saved.get("story") or {}
    told = _brief_text(saved)
    if told:
        parts.append(f"THE BRIEF ON THIS PAPER (already agreed with the reader)\n{told}")
    elif any(story.values()):
        told = "\n".join(f"{k}: {v}" for k, v in story.items() if v)
        parts.append(f"THE STORY OF THIS PAPER (already agreed with the reader)\n{told}")

    marks = _marks_context(db, paper)
    if marks:
        parts.append(
            "WHAT THE READER HAS MARKED IN THIS PAPER — treat this as what they care about\n"
            + marks
        )

    notes = db.scalars(
        select(Note).where(Note.paper_id == paper.id, Note.kind != "story")
    ).all()
    if notes:
        written = "\n\n".join(f"[{n.kind}] {n.content[:1500]}" for n in notes[:4])
        parts.append(f"THE READER'S NOTES ON IT\n{written}")

    budget = _ask_doc_budget(provider, model, images)
    body = ""
    pages_total = 0
    pages_sent = 0
    path = ingest.pdf_abs_path(paper)
    if path is not None:
        try:
            pages, pages_total = pdf.page_texts(path)
        except Exception:
            pages, pages_total = [], 0
        if pages:
            whole = sum(len(t) + 16 for _n, t in pages)
            chosen = pages if whole <= budget else _select_pages(pages, budget, question)
            pages_sent = len(chosen)
            body = pdf.render_pages(chosen, pages_total)
    elif paper.fulltext:
        # No PDF, so no page numbers to be honest about — but the reader still
        # deserves not to be told the paper ends where the budget did.
        if len(paper.fulltext) > budget:
            body = (paper.fulltext[:budget]
                    + "\n\n[[the rest of this text was not loaded into this context]]")
        else:
            body = paper.fulltext
    if body:
        if pages_total:
            if pages_sent >= pages_total:
                cover = (f"COVERAGE — all {pages_total} pages of this paper are below. "
                         f"If something is not here, it is not in the paper.")
            else:
                cover = (f"COVERAGE — {pages_sent} of this paper's {pages_total} pages are "
                         f"below; the rest were left out to fit your context and are marked "
                         f"in place. A page you were not given still exists in the paper.")
            parts.append(cover)
        parts.append(f"FULL TEXT (page markers included so you can cite pages)\n{body}")

    counts = {
        "marks": len(marks.splitlines()) if marks else 0,
        "notes": len(notes),
        "doc_chars": len(body),
        "has_story": 1 if told else 0,
        "pages": pages_sent,
        "pages_total": pages_total,
    }
    return "\n\n---\n\n".join(parts), counts


def ask_messages(db: Session, paper: Paper, history: list[dict], *,
                 provider: str | None = None,
                 model: str | None = None,
                 mode: str = "",
                 web: str = "",
                 cited: str = "") -> tuple[list[dict], dict[str, int]]:
    # The live question decides which pages are worth sending when the paper is
    # too long to send whole, so it is read before the context is built.
    question = ""
    for turn in reversed(history or []):
        if turn.get("role") == "user" and str(turn.get("content") or "").strip():
            question = str(turn["content"]).strip()
            break
    shown = sum(len(t.get("images") or []) for t in history or [])
    context, counts = ask_context(db, paper, question=question,
                                  provider=provider, model=model, images=shown)
    msgs: list[dict] = [
        {"role": "system", "content": ASK_SYSTEM},
        {"role": "system", "content": context},
    ]
    if shown:
        msgs.append({"role": "system", "content": ASK_LOOKING})
    if cited:
        msgs.append({"role": "system", "content": cited})
    if web:
        msgs.append({"role": "system", "content": web})
    if mode == "diagram":
        msgs.append({"role": "system", "content": ASK_DIAGRAM})
    # Only the recent turns: the context block is large and the older exchanges
    # add less than they cost.
    for turn in history[-10:]:
        role = turn.get("role")
        content = str(turn.get("content") or "").strip()
        images = turn.get("images") or []
        # A question can be nothing but a picture — "what is this?" is often the
        # whole of it — so an empty message is only empty when nothing came with
        # it either.
        if role not in ("user", "assistant") or not (content or images):
            continue
        msg: dict = {"role": role, "content": content[:6000]}
        if images:
            msg["images"] = images
        msgs.append(msg)
    return msgs, counts


# --------------------------------------------------------------------------
# retrieval practice
# --------------------------------------------------------------------------

def recall_set(db: Session, *, project_id: str = "", limit: int = 12,
               exclude_paper: str = "") -> dict[str, Any]:
    """Chunks to try to remember, deliberately mixed across papers.

    Two findings drive the shape of this, and neither is optional if the goal is
    that something is still there next week.

    *Retrieval, not review.* Re-reading a passage — or re-reading a summary of
    it — reliably feels like learning and reliably is not; the material is on
    the page, not in the head, and having it in front of you disguises which is
    which. So this hands over a name and asks for the rest, and only then shows
    what was written. The gap between what you produced and what is there is the
    entire signal.

    *Interleaving, not blocking.* Practising one paper's chunks together teaches
    the chunks but not when to reach for them, because the situation always
    tells you which one is coming. Mixing chunks from across the project is what
    makes the choice part of the exercise — and the choice is what you actually
    need at the bench.

    Ordering is by least-recently-tested, so the set drifts across the project
    rather than circling the last thing read.
    """
    q = select(Paper)
    if project_id:
        q = q.join(ProjectPaper, ProjectPaper.paper_id == Paper.id).where(
            ProjectPaper.project_id == project_id
        )

    items: list[dict[str, Any]] = []
    for paper in db.scalars(q):
        guide_meta = (paper.meta or {}).get("guide") or {}
        if paper.id == exclude_paper:
            continue
        for chunk in guide_meta.get("chunks") or []:
            if not chunk.get("name") or not chunk.get("is"):
                continue
            items.append({
                "key": chunk.get("key") or concept_key(chunk["name"]),
                "name": chunk["name"],
                "is": chunk.get("is", ""),
                "why": chunk.get("why", ""),
                "when": chunk.get("when", ""),
                "not_when": chunk.get("not_when", ""),
                "like": chunk.get("like", ""),
                "page": chunk.get("page", 0),
                "paper_id": paper.id,
                "paper_title": paper.title,
                "last_recalled": (guide_meta.get("recalled") or {}).get(
                    chunk.get("key") or concept_key(chunk["name"]), ""
                ),
            })

    # Never tested first, then longest ago. Blank sorts before any timestamp.
    items.sort(key=lambda c: (c["last_recalled"] or "", c["name"].lower()))
    chosen = items[:limit]

    # Interleave by paper so two chunks from the same paper rarely follow each
    # other — consecutive same-source questions rebuild the blocking this is
    # meant to break.
    by_paper: dict[str, list[dict[str, Any]]] = {}
    for c in chosen:
        by_paper.setdefault(c["paper_id"], []).append(c)
    mixed: list[dict[str, Any]] = []
    while any(by_paper.values()):
        for pid in list(by_paper):
            if by_paper[pid]:
                mixed.append(by_paper[pid].pop(0))
            if not by_paper[pid]:
                del by_paper[pid]

    return {"items": mixed, "total": len(items), "papers": len({c["paper_id"] for c in items})}


def mark_recalled(db: Session, paper_id: str, key: str, got_it: bool) -> dict[str, Any]:
    """Record that a chunk was tested, and whether it came back.

    The score is not the point and is not shown as one. What it buys is ordering
    — something you could not produce comes round again sooner — which is the
    only part of spacing worth automating.
    """
    paper = db.get(Paper, paper_id)
    if paper is None:
        raise ValueError(f"no paper '{paper_id}'")
    meta = dict(paper.meta or {})
    guide_meta = dict(meta.get("guide") or {})
    recalled = dict(guide_meta.get("recalled") or {})
    misses = dict(guide_meta.get("missed") or {})
    now = utcnow()
    if got_it:
        recalled[key] = now
        misses.pop(key, None)
    else:
        # A miss is dated in the past so it surfaces again in the next set.
        recalled[key] = ""
        misses[key] = now
    guide_meta["recalled"] = recalled
    guide_meta["missed"] = misses
    meta["guide"] = guide_meta
    paper.meta = meta
    db.commit()
    return {"key": key, "got_it": got_it, "at": now}


# --------------------------------------------------------------------------
# consolidating chunks into patterns
# --------------------------------------------------------------------------

PATTERN_SYSTEM = (
    "You are looking at every idea a researcher has pulled out of the papers in one project, "
    "and grouping them into the handful of recurring moves those papers are actually made of.\n"
    "You are not writing a taxonomy and not summarising. You are answering: what are the few "
    "things this literature keeps doing, and which of these ideas are instances of each?"
)


def consolidate_prompt(items: list[dict[str, Any]]) -> str:
    listed = "\n".join(
        f'  [{c["key"]}] {c["name"]} — {c["is"][:150]}   (from: {c["paper"][:52]})'
        for c in items
    )
    return f"""Ideas pulled from the papers in this project:

{listed}

---

Group them into 4 to 10 PATTERNS. A pattern is a recurring move, stated so that
someone could apply it to a new problem — "sample several candidate solutions and
aggregate them", "let the model judge its own intermediate steps". Papers name the
same move differently; that is exactly what you are seeing through.

Return JSON:

"patterns": a list of objects
  "name"     — 2–5 words, the move itself, not a topic label. "Search over
               partial solutions", not "Search methods".
  "is"       — one sentence: what the move actually is, in operational terms.
  "why"      — one sentence: what problem it keeps being reached for.
  "members"  — the [keys] above that are instances of it. Use the bracketed keys
               verbatim.
  "tension"  — one sentence, or "": where the papers here disagree about it, if
               they do. Say nothing rather than manufacture a disagreement.

Rules that decide whether this is useful:
- A pattern with one member is usually a mistake. Look again for what it shares
  with something else before leaving it alone. Some genuinely stand alone; few.
- Prefer patterns that cross papers. A pattern all of whose members come from one
  paper is that paper's outline, not a pattern of the field.
- Every key goes in exactly one pattern. If something truly fits nowhere, put it
  in a final pattern named "Standalone".
- Do not invent members. Only use keys from the list."""


def unchanged(kept: dict[str, Any], about: str, system: str, who: str) -> bool:
    """Whether what is kept was made from this, by this model."""
    return bool(kept.get("inputs")) and kept["inputs"] == llm.read_key(about, system=system, asked=who)


def _pattern_items(db: Session, project_id: str) -> list[dict[str, Any]]:
    return [
        {"key": c["key"], "name": c["name"], "is": c["papers"][0]["is"], "paper": c["papers"][0]["title"]}
        for c in concept_map(db, project_id=project_id)["concepts"]
    ]


def patterns_read(db: Session, project_id: str, who: str) -> bool:
    return unchanged(stored_patterns(db, project_id), consolidate_prompt(_pattern_items(db, project_id)), PATTERN_SYSTEM, who)


def tour_read(db: Session, project_id: str, who: str) -> bool:
    prompt = _tour_request(db, project_id)[0]
    return bool(prompt) and unchanged(_load_derived(db, project_id, "concept_tour"), prompt, TOUR_SYSTEM, who)


def consolidate(db: Session, project_id: str = "", *, provider: str | None = None,
                model: str | None = None, again: bool = False) -> dict[str, Any]:
    """Cluster the project's chunks into the moves its papers keep making.

    A separate pass because clustering cannot be done a paper at a time: when a
    guide is written, the other papers' chunks are not on the table, so the best
    it can do is name this paper's ideas well. Seeing them together is what turns
    twenty-nine one-paper entries into the six things the literature is actually
    doing — and it is the level at which a reader can hold a field in their head.
    """
    items = _pattern_items(db, project_id)
    if len(items) < 4:
        raise LLMError("not enough guided papers yet to find a pattern across them")
    prompt = consolidate_prompt(items)
    who = llm.asked(provider, "guide", model)
    if not again and unchanged(kept := stored_patterns(db, project_id), prompt, PATTERN_SYSTEM, who):
        return kept | {"unchanged": True}

    data, res = complete_json(
        prompt,
        system=PATTERN_SYSTEM,
        provider=provider,
        model=model,
        task="guide",
        temperature=0.3,
        max_tokens=2600,
        remember=True,
        again=again,
    )

    known = {c["key"] for c in items}
    claimed: set[str] = set()
    patterns: list[dict[str, Any]] = []
    for raw in data.get("patterns") or []:
        if not isinstance(raw, dict):
            continue
        name = " ".join(str(raw.get("name") or "").split())[:60]
        members = [str(m).strip().strip("[]") for m in (raw.get("members") or [])]
        # Only real keys, and never twice: a concept in two patterns makes the
        # map look richer and means less.
        members = [m for m in members if m in known and m not in claimed]
        if not name or not members:
            continue
        claimed.update(members)
        patterns.append({
            "key": concept_key(name),
            "name": name,
            "is": " ".join(str(raw.get("is") or "").split())[:300],
            "why": " ".join(str(raw.get("why") or "").split())[:300],
            "tension": " ".join(str(raw.get("tension") or "").split())[:300],
            "members": members,
        })

    if not patterns:
        llm.forget(res)
        raise LLMError("the model returned no grouping that could be used")

    # Anything the model dropped still has to live somewhere, or it vanishes
    # from the map entirely and the reader has no way to tell.
    leftover = [k for k in known if k not in claimed]
    if leftover:
        patterns.append({"key": "unsorted", "name": "Not yet grouped", "is": "",
                         "why": "", "tension": "", "members": sorted(leftover)})

    stored = {"patterns": patterns, "model": res.model, "at": utcnow(),
              "over": len(items), "inputs": llm.read_key(prompt, system=PATTERN_SYSTEM, asked=who)}
    _save_patterns(db, project_id, stored)
    return stored


# Grouping over the whole library is not a property of any project, but it is
# still worth keeping — most readers have papers that belong to no project yet,
# and re-running the pass on every visit would be a model call for nothing.


def _save_derived(db: Session, project_id: str, slot: str,
                  stored: dict[str, Any] | None) -> None:
    """Park a computed-once artefact where its scope lives.

    A project's derivations belong to the project; the library's have no owner,
    so they go in the config's `derived` bag.

    `None` clears it — and has to, because the config is written by deep merge:
    an empty dict merged over the old one leaves the old one exactly where it
    was, so "forget this" needs a value that is not a dict.
    """
    # Let go of what was read while the model was thinking: a write on a
    # snapshot that old would be refused.
    db.rollback()
    if project_id:
        project = db.get(Project, project_id)
        if project is not None:
            meta = dict(project.meta or {})
            meta[slot] = stored or {}
            project.meta = meta
            db.commit()
        return
    settings.save_config({"derived": {f"library_{slot}": stored}})


def _load_derived(db: Session, project_id: str, slot: str) -> dict[str, Any]:
    if not project_id:
        return (settings.load_config().get("derived") or {}).get(f"library_{slot}") or {}
    project = db.get(Project, project_id)
    return ((project.meta or {}).get(slot) or {}) if project else {}


UNGROUPED = "unsorted"


def live_patterns(db: Session, project_id: str, concepts: list[dict[str, Any]]) -> dict[str, Any]:
    """The kept grouping, as it fits the ideas that are here now.

    Guides are rewritten and papers come in, so the keys a grouping was made of
    drift from the ones on the table, and an idea the grouping had never heard of
    was simply not drawn. Keys are matched, and what is new goes where its own
    paper's ideas, and the ideas it is linked to, already are.
    """
    stored = stored_patterns(db, project_id)
    known = {c["key"]: set(c["key"].split()) for c in concepts}
    of: dict[str, str] = {}
    patterns = []
    for p in stored.get("patterns") or []:
        members = []
        for m in p["members"]:
            k = match_key(m, known)
            if k and k not in of:
                of[k] = p["key"]
                members.append(k)
        patterns.append({**p, "members": members, "placed": []})
    by_key = {p["key"]: p for p in patterns}
    placed: list[str] = []
    new = {c["key"] for c in concepts if c["key"] not in of}
    if patterns:
        home: dict[str, Counter[str]] = {}
        for c in concepts:
            if of.get(c["key"], UNGROUPED) != UNGROUPED:
                for paper in c["papers"]:
                    home.setdefault(paper["paper_id"], Counter())[of[c["key"]]] += 1
        fixed = dict(of)
        for c in concepts:
            if c["key"] in of:
                continue
            pull: Counter[str] = Counter()
            for other in [*c["links"], *c["used_by"]]:
                if fixed.get(other, UNGROUPED) != UNGROUPED:
                    pull[fixed[other]] += 3
            for paper in c["papers"]:
                for key, n in home.get(paper["paper_id"], {}).items():
                    pull[key] += n
            if not pull:
                continue
            best = min(pull, key=lambda k: (-pull[k], k))
            of[c["key"]] = best
            by_key[best]["members"].append(c["key"])
            by_key[best]["placed"].append(c["key"])
            placed.append(c["key"])
    left = [c["key"] for c in concepts if c["key"] not in of]
    if patterns and left:
        if UNGROUPED in by_key:
            by_key[UNGROUPED]["members"] += left
        else:
            patterns.append({"key": UNGROUPED, "name": "Not yet grouped", "is": "", "why": "", "tension": "",
                             "members": left, "placed": []})
    patterns = [p for p in patterns if p["members"]]
    # New is what the grouping never saw. What it saw and could not place is not.
    return {"patterns": patterns, "placed": len(placed), "fresh": len(new) if patterns else 0, "at": stored.get("at", ""),
            "order": _pattern_graph(concepts, patterns)["order"] if patterns else []}


def _save_patterns(db: Session, project_id: str, stored: dict[str, Any]) -> None:
    _save_derived(db, project_id, "concept_patterns", stored)


def stored_patterns(db: Session, project_id: str = "") -> dict[str, Any]:
    return _load_derived(db, project_id, "concept_patterns")


# --------------------------------------------------------------------------
# the guided tour
# --------------------------------------------------------------------------
#
# A map answers "what is here". It does not answer "where do I start", and a
# reader standing in front of eleven boxes and forty ideas has no way to work
# that out from the picture — every box looks equally like the beginning. So the
# map gets a route through it: an order, and at each stop a short account of why
# this one follows the last.
#
# The order is not a summary. It is the thing the picture is missing.


TOUR_SYSTEM = (
    "You are walking a researcher through their own project's ideas, in the order that makes them "
    "add up. Not a summary and not a table of contents — a route.\n\n"
    "You have three jobs at every stop. Say what this move actually is, mechanically, so they could "
    "use it. Say why it follows from the stop before — the route is the point, and a stop that could "
    "have gone anywhere in the order is a stop you have written badly. And leave them with something "
    "to think about that is not in the papers: where else this move applies.\n\n"
    "Write to someone who has read these papers and cannot yet hold them together. Assume the "
    "vocabulary; do not assume the shape. No throat-clearing, no 'in this section', no praise for the "
    "field. Short sentences that say something."
)


def _pattern_graph(concepts: list[dict[str, Any]],
                   patterns: list[dict[str, Any]]) -> dict[str, Any]:
    """What the picture already knows, before any model is asked.

    Which patterns the others stand on is a fact about the recorded
    dependencies, not a judgement — so it is computed here and handed to the
    model as ground rather than left for it to guess at. It also means a route
    exists even when the model's ordering is thrown away.
    """
    by_key = {c["key"]: c for c in concepts}
    box_of: dict[str, str] = {}
    for p in patterns:
        for m in p["members"]:
            box_of[m] = p["key"]

    bridges: list[dict[str, str]] = []
    seen: set[tuple[str, str, str, str]] = set()
    for c in concepts:
        here = box_of.get(c["key"])
        if not here:
            continue
        for dep in c.get("links") or []:
            there = box_of.get(dep)
            # `dep` is what this idea stands on: the ground comes first.
            if not there or there == here:
                continue
            sig = (there, here, dep, c["key"])
            if sig in seen:
                continue
            seen.add(sig)
            bridges.append({
                "from_pattern": there, "to_pattern": here,
                "from": by_key.get(dep, {}).get("name", dep),
                "to": c["name"],
            })

    feeds: dict[str, int] = {p["key"]: 0 for p in patterns}   # others stand on it
    leans: dict[str, int] = {p["key"]: 0 for p in patterns}   # it stands on others
    for b in bridges:
        feeds[b["from_pattern"]] = feeds.get(b["from_pattern"], 0) + 1
        leans[b["to_pattern"]] = leans.get(b["to_pattern"], 0) + 1

    size = {p["key"]: len(p["members"]) for p in patterns}

    # Ground first: repeatedly take the pattern leaning least on what has not
    # been placed yet. Not a strict topological sort — the graph has cycles, and
    # a reader needs an order more than they need a proof that one exists.
    remaining = {p["key"] for p in patterns}
    placed: list[str] = []
    incoming = {b["to_pattern"]: set() for b in bridges}
    for b in bridges:
        incoming.setdefault(b["to_pattern"], set()).add(b["from_pattern"])
    while remaining:
        best = min(
            remaining,
            key=lambda k: (
                len(incoming.get(k, set()) & remaining),
                -feeds.get(k, 0),
                -size.get(k, 0),
                k,
            ),
        )
        placed.append(best)
        remaining.discard(best)

    # Where a stranger should stand first: the pattern most of the field runs
    # out of, breaking ties towards the one that leans on least.
    start = placed[0] if placed else ""
    return {"order": placed, "bridges": bridges, "feeds": feeds, "leans": leans,
            "box_of": box_of, "start": start}


def tour_prompt(patterns: list[dict[str, Any]], concepts: list[dict[str, Any]],
                graph: dict[str, Any], *, scope: str) -> str:
    by_key = {c["key"]: c for c in concepts}
    blocks = []
    for key in graph["order"]:
        p = next((x for x in patterns if x["key"] == key), None)
        if p is None:
            continue
        members = []
        for m in p["members"][:12]:
            c = by_key.get(m)
            if not c:
                continue
            gloss = (c["papers"][0]["is"] if c.get("papers") else "")[:130]
            seen_in = len(c.get("papers") or [])
            members.append(f'    [{m}] {c["name"]}'
                           + (f' ×{seen_in}' if seen_in > 1 else '')
                           + (f' — {gloss}' if gloss else ''))
        blocks.append(
            f'[{key}] {p["name"]} — {p.get("is") or "(ungiven)"}\n'
            f'  reached for because: {p.get("why") or "(ungiven)"}\n'
            f'  {len(p["members"])} ideas · {graph["feeds"].get(key, 0)} things here are built on'
            f' · it stands on {graph["leans"].get(key, 0)}\n'
            + "\n".join(members)
        )

    links = "\n".join(
        f'  {b["from"]}  →  {b["to"]}   ([{b["from_pattern"]}] feeds [{b["to_pattern"]}])'
        for b in graph["bridges"][:60]
    ) or "  (none recorded — the ideas here have not been linked to each other)"

    where = "this project" if scope == "project" else "this library"

    return f"""The recurring moves in {where}, already grouped, in a suggested reading order
(ground first — the ones others are built on before the ones that build):

{chr(10).join(blocks)}

Where one group's ideas are built on another's:

{links}

---

Write a TOUR: an ordered walk through these groups, one stop each, that leaves the
reader holding the whole thing rather than eleven separate boxes.

Return JSON:

"opening"  — ONE sentence, at most 30 words: what this body of work is trying to
             do, and why the tour starts where it starts.
"stops"    — a list, one object per group, in the order you want them read:
  "pattern"   — the [key] of the group. Use the bracketed key verbatim.
  "title"     — 4-8 words. What the reader is about to understand, phrased as the
                thing itself. Not the group's name repeated back.
  "hook"      — one question this stop answers. Plain, specific, and a real
                question — "what do you do when the reward signal is a single bit
                at the end?", not "what is exploration?".
  "say"       — at most 45 words. What the move is, operationally — enough that they
                could apply it — then what it buys and what it costs.
  "connects"  — one sentence, at most 22 words, tying this stop to the PREVIOUS one,
                naming it: what that one left unsolved that this one answers, or
                where this one pushes back. "" for the first stop only.
  "link"      — 2-5 words for the arrow from the previous stop to this one: what
                passes between them ("needs a memory", "scaled to rollouts"). ""
                for the first stop only.
  "look_at"   — 1-3 [keys] from this group to look at first, most telling first.
  "use"       — "Reach for it when …". One concrete situation. Where a real one
                exists OUTSIDE this literature, use that one — a move a reader can
                only see inside its home field is a move they have not learned.
  "probe"     — one question for the reader to answer themselves, right now, that
                the papers do not answer. Transfer, not recall: what would break
                if…, where else does this shape show up in their own work, which
                of two stops would they bet on. It should be answerable in a
                sentence and worth writing down.
  "watch_out" — one sentence, or "": where this move fails, or where these papers
                disagree about it.
"closing"  — at most 35 words. The shape of the whole thing as one claim: what the
             field is converging on, or that it is not.
"gaps"     — 2-4 objects, the openings this map itself shows:
  "gap"  — 6-12 words naming the opening.
  "why"  — one sentence, grounded in what is above: a group nothing is built on,
           two groups never joined up, a tension nobody resolved.

Rules:
- Every group above gets exactly one stop. Do not merge, drop, or invent groups.
- Keep the suggested order unless there is a reason to move something; if you
  move it, "connects" must earn the move.
- "connects" is the whole point of a tour. A stop whose connects sentence would
  work equally well anywhere in the order has not been written yet.
- Never say "this pattern" or "this group". Say the move."""


def _tour_request(db: Session, project_id: str) -> tuple[str, list, list, dict]:
    """The question a route is the answer to: ("", …) when there is none to ask."""
    concepts = concept_map(db, project_id=project_id)["concepts"]
    patterns = [p for p in live_patterns(db, project_id, concepts)["patterns"] if p.get("key") != UNGROUPED]
    if len(patterns) < 2:
        return "", patterns, concepts, {}
    graph = _pattern_graph(concepts, patterns)
    return tour_prompt(patterns, concepts, graph, scope="project" if project_id else "library"), patterns, concepts, graph


def tour(db: Session, project_id: str = "", *, provider: str | None = None,
         model: str | None = None, again: bool = False) -> dict[str, Any]:
    """Lay a route through the concept map, and say why it goes that way.

    Depends on the grouping pass having run: a route between forty individual
    ideas is not a route, it is the map again with arrows on it. The groups are
    the level a reader can be walked through.
    """
    prompt, patterns, concepts, graph = _tour_request(db, project_id)
    if not prompt:
        raise LLMError("group the ideas into patterns first — a tour needs somewhere to go")
    who = llm.asked(provider, "guide", model)
    if not again and unchanged(kept := _load_derived(db, project_id, "concept_tour"), prompt, TOUR_SYSTEM, who):
        return kept | {"unchanged": True}
    by_pattern = {p["key"]: p for p in patterns}
    names = {c["key"]: c["name"] for c in concepts}

    data, res = complete_json(
        prompt,
        system=TOUR_SYSTEM,
        provider=provider,
        model=model,
        task="guide",
        temperature=0.45,   # a route is prose; the structure is enforced below
        max_tokens=4200,
        remember=True,
        again=again,
    )

    def line(v: Any, cap: int = 400) -> str:
        return " ".join(str(v or "").split())[:cap]

    stops: list[dict[str, Any]] = []
    used: set[str] = set()
    for raw in data.get("stops") or []:
        if not isinstance(raw, dict):
            continue
        key = str(raw.get("pattern") or "").strip().strip("[]")
        if key not in by_pattern or key in used:
            continue
        used.add(key)
        p = by_pattern[key]
        look = [str(k).strip().strip("[]") for k in (raw.get("look_at") or [])]
        look = [k for k in look if k in names and k in set(p["members"])][:3]
        stops.append({
            "pattern": key,
            "name": p["name"],
            "title": line(raw.get("title"), 90) or p["name"],
            "hook": line(raw.get("hook"), 200),
            "say": line(raw.get("say"), 900),
            "connects": line(raw.get("connects"), 300) if stops else "",
            "link": line(raw.get("link"), 48) if stops else "",
            "look_at": [{"key": k, "name": names[k]} for k in look],
            "use": _strip_lead(line(raw.get("use"), 320), ("reach for it when", "reach for this when")),
            "probe": line(raw.get("probe"), 260),
            "watch_out": line(raw.get("watch_out"), 300) or line(p.get("tension"), 300),
            "members": list(p["members"]),
            "leans_on": sorted({b["from_pattern"] for b in graph["bridges"]
                                if b["to_pattern"] == key}),
            "feeds": sorted({b["to_pattern"] for b in graph["bridges"]
                             if b["from_pattern"] == key}),
        })

    if not stops:
        llm.forget(res)

    # A group the model skipped still exists on the map, and a tour that walks
    # past it silently is worse than one that admits it has nothing to say.
    for key in graph["order"]:
        if key in used or key not in by_pattern:
            continue
        p = by_pattern[key]
        stops.append({
            "pattern": key, "name": p["name"], "title": p["name"],
            "hook": "", "say": line(p.get("is"), 900), "connects": "", "link": "",
            "look_at": [], "use": "", "probe": "",
            "watch_out": line(p.get("tension"), 300), "members": list(p["members"]),
            "leans_on": [], "feeds": [], "unwritten": True,
        })

    gaps = []
    for raw in (data.get("gaps") or [])[:4]:
        if isinstance(raw, dict) and raw.get("gap"):
            gaps.append({"gap": line(raw.get("gap"), 120), "why": line(raw.get("why"), 300)})
        elif isinstance(raw, str) and raw.strip():
            gaps.append({"gap": line(raw, 120), "why": ""})

    stored = {
        "opening": line(data.get("opening"), 700),
        "closing": line(data.get("closing"), 700),
        "stops": stops,
        "gaps": gaps,
        "model": res.model,
        "provider": res.provider,
        "at": utcnow(),
        # What the tour was written over. When the grouping moves underneath it,
        # the route is about a map that no longer exists — and the reader is the
        # only one who can decide whether that matters.
        "over": stored_patterns(db, project_id).get("at", ""),
        "start": graph["start"],
        "inputs": llm.read_key(prompt, system=TOUR_SYSTEM, asked=who),
    }
    _save_derived(db, project_id, "concept_tour", stored)
    return stored


def stored_tour(db: Session, project_id: str = "") -> dict[str, Any]:
    """The kept route, with a flag for whether the map moved under it."""
    out = dict(_load_derived(db, project_id, "concept_tour"))
    if out:
        out["stale"] = bool(out.get("over")) and \
            out["over"] != stored_patterns(db, project_id).get("at", "")
        # Written against keys that may since have been respelled.
        concepts = concept_map(db, project_id=project_id)["concepts"]
        known = {c["key"]: set(c["key"].split()) for c in concepts}
        names = {c["key"]: c["name"] for c in concepts}
        members = {p["key"]: p["members"] for p in live_patterns(db, project_id, concepts)["patterns"]}
        stops = []
        for s in out.get("stops") or []:
            look = [k for k in (match_key(x["key"], known) for x in s.get("look_at") or []) if k]
            stops.append({**s, "members": members.get(s["pattern"], []),
                          "look_at": [{"key": k, "name": names[k]} for k in dict.fromkeys(look)]})
        out["stops"] = stops
    return out


def clear_tour(db: Session, project_id: str = "") -> None:
    _save_derived(db, project_id, "concept_tour", None)
