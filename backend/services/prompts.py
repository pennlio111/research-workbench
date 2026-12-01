"""Prompt registry.

Every model-facing instruction in the app lives here so prompts can be tuned
in one place. Markdown prompts return prose for a note; JSON prompts return a
strict object the backend parses.
"""

from __future__ import annotations

import re

from dataclasses import dataclass, field
from typing import Any

from . import structure


class _Safe(dict):
    def __missing__(self, key):  # noqa: ANN001
        return ""


@dataclass
class PromptSpec:
    key: str
    label: str
    description: str
    template: str
    system: str = ""
    kind: str = "markdown"  # markdown | json
    temperature: float = 0.3
    max_tokens: int = 3000
    task: str = "summarize"  # routing bucket, see settings.task_providers
    tags: list[str] = field(default_factory=list)

    def render(self, **vars: Any) -> str:
        return self.template.format_map(_Safe(vars))

    def to_dict(self) -> dict[str, Any]:
        return {"key": self.key, "label": self.label, "description": self.description,
                "kind": self.kind, "task": self.task, "tags": self.tags}


ANALYST_SYSTEM = (
    "You are a meticulous research analyst embedded in a lab. You read papers the way a "
    "senior PhD student reads them before a group meeting: you care about what actually "
    "changed relative to prior work, what the evidence supports, and what it does not. "
    "You never inflate claims, you name concrete numbers when the paper gives them, and "
    "you say 'not reported' when it does not. No marketing language."
)

REGISTRY: dict[str, PromptSpec] = {}


def register(spec: PromptSpec) -> PromptSpec:
    REGISTRY[spec.key] = spec
    return spec


# --------------------------------------------------------------------------
# note-writing prompts
# --------------------------------------------------------------------------

register(PromptSpec(
    key="one_pager",
    label="One-pager",
    description="Compact technical brief: claim, method, evidence, caveats.",
    system=ANALYST_SYSTEM,
    task="summarize",
    max_tokens=2200,
    template="""Write a one-page technical brief on the paper below, in Markdown.

{paper_context}

Use exactly these sections and nothing else:

## TL;DR
Two or three sentences. Lead with what is new, not what the area is about.

## Problem
What specifically was broken or unknown before this paper. One short paragraph.

## Method
The mechanism, concretely. Name the architecture, objective, algorithm, and any
non-obvious implementation choice that the result depends on. Bullets.

## Evidence
The results that matter, with the actual numbers and the baselines they beat.
If a number is not in the text, write "not reported" rather than guessing.

## What it changes
The single most important delta versus the prior state of the art, in one sentence,
followed by 2-4 bullets of concrete differences.

## Limitations & what I would check
Bullets. Include at least one thing a sceptical reviewer would attack, and one
experiment that would settle it.

## Keywords
5-8 comma-separated terms.
""",
))

register(PromptSpec(
    key="deep_dive",
    label="Deep dive",
    description="Long-form read: derivations, ablations, threats to validity.",
    system=ANALYST_SYSTEM,
    task="analyze",
    max_tokens=4000,
    temperature=0.25,
    template="""Write a thorough technical read of the paper below, in Markdown. Assume the
reader is a specialist in the area and wants the parts a skim would miss.

{paper_context}

Sections:

## Setting
The exact problem formulation: inputs, outputs, objective, assumptions. Be precise
about notation where the paper is precise.

## The mechanism, step by step
Walk through the method in order. Where there is a loss function, training loop,
or search procedure, describe it operationally — what happens on one step. Call out
the one or two design decisions the whole result hinges on.

## Why it should work
The authors' argument, and your own reading of the mechanism. Separate the two.

## Experimental design
Datasets, baselines, budgets, seeds, metrics. State what is controlled and what
is not.

## Results read closely
The headline numbers, then the ablations. Which ablation carries the most weight?
Where is the gain smaller than the abstract implies?

## Threats to validity
Confounds, tuning asymmetries, missing baselines, evaluation leakage, cherry-picked
settings. Be specific and fair.

## What this unlocks
Two or three concrete follow-on directions that are now cheaper to attempt than
they were before this paper.
""",
))

register(PromptSpec(
    key="story",
    label="Plain-language",
    description="Explain it to a smart non-specialist without dumbing down the mechanism.",
    system=(
        "You explain research clearly to smart people outside the subfield. You use "
        "concrete analogies, you never hide behind jargon, and you never sacrifice "
        "accuracy for a nice story."
    ),
    task="summarize",
    temperature=0.5,
    max_tokens=1800,
    template="""Explain the paper below in plain language, in Markdown, for a technically
literate reader who does not work in this subfield.

{paper_context}

Structure:

## The question
What were people stuck on, and why did it matter.

## The idea
The core trick, using one concrete analogy that actually maps onto the mechanism.
Say where the analogy breaks down.

## What they found
The result in terms a non-specialist can weigh, keeping the real numbers.

## Why it matters
What becomes possible now. Avoid hype; if the honest answer is "a modest step",
say that.
""",
))

register(PromptSpec(
    key="critique",
    label="Reviewer critique",
    description="Adversarial read: the strongest case against the paper.",
    system=(
        "You are a demanding but fair reviewer for a top venue. Your job is to find the "
        "weakest joint in the argument. You do not reject for style; you reject for "
        "claims the evidence does not support."
    ),
    task="analyze",
    temperature=0.4,
    max_tokens=2500,
    template="""Review the paper below as if for a top-tier venue, along the six axes a
critical review runs on. Markdown.

{paper_context}

## Claims
Enumerate the paper's claims as C1, C2, ... Each one sentence.

## ① Motivation
Is the pain real, or an artefact of the chosen setting? Has it been solved elsewhere
under another name? Verdict: sound / weak / broken, and why.

## ② Problem formulation
The modelling assumptions, including the unstated ones. Which breaks first outside the
reported setting, and what happens then. Does the formulation assume away the hard part?

## ③ Goal
Is the objective the real goal or a measurable proxy? Where do they come apart? Could
this have come out negative, and would anyone have known?

## ④ Solution
Trace the causal path from mechanism to claimed gain and find its weakest link. Could the
gain be compute, data, or tuning instead? What is the simplest baseline that captures most
of it, and was it run?

## ⑤ Results
Baseline tuning parity, seeds, variance, the ablation that carries the weight, and any
leakage or flattering metric choice. Say plainly where you cannot tell from the text.

## ⑥ Conclusion & further work
Quote any overreach in the abstract. State what is genuinely established, as narrowly as
the evidence requires. Name the result that would kill this line of work.

## Verdict
One paragraph, plus a score out of 10 for (a) novelty (b) evidence quality
(c) usefulness to someone building on it, and the single weakest axis by name.
""",
))


# --------------------------------------------------------------------------
# the structural extraction that drives the lineage forest
# --------------------------------------------------------------------------

register(PromptSpec(
    key="advance_record",
    label="Advance record",
    description="Parse the paper as one move in the search: prior state, action, observation, new state.",
    system=(
        ANALYST_SYSTEM
        + " You return only valid JSON, with no prose outside the object."
    ),
    kind="json",
    task="analyze",
    temperature=0.15,
    max_tokens=3500,
    template="""Read the paper below and record it as a single move in the search through this
research area: the state of the field it starts from, what it does, what it observes,
and the state it leaves the field in.

This record is NOT a summary of the paper — the reader has a separate brief for that.
It is a diff against prior work: what changed, relative to what, and where this paper
sits in the lineage. Write it as terse as a commit message. Every string is one short
sentence; lists are short; a field you would fill with something the brief already
says ("the authors propose a framework that...") is a field you have misread.

{paper_context}

Return JSON with exactly these keys:

{{
  "prior_state": "What the field could already do just before this paper, in the sub-problem it targets. At most 20 words. A capability, not history.",
  "problem": "The specific gap in that prior state this paper attacks. At most 18 words.",
  "action": "The mechanism, named concretely. At most 22 words.",
  "observation": "What was measured, with the headline number. At most 22 words.",
  "new_state": "What the field can do after this paper that it could not before. At most 20 words.",
  "key_advance": "The label on the edge of a lineage diagram from the prior work to this paper. At most 18 words.",
  "deltas": ["2-4 concrete differences versus the closest prior work, at most 14 words each, naming what changed: 'replaces the value head with a learned reward model' — not 'improves performance'."],
  "limitations": ["At most 3, at most 14 words each."],
  "open_questions": ["At most 2, at most 16 words each."],
  "methods": ["Named methods, architectures, algorithms used or introduced."],
  "datasets": ["Named datasets, benchmarks or environments."],
  "metrics": {{"metric_name": "at most 3 headline results, value as a short string, e.g. '78.4% on MMLU'"}},
  "keywords": ["5-8 precise terms."],
  "builds_on": [
    {{
      "title": "Exact title of a specific prior paper this one advances past. Only papers you are confident are real and are named or clearly referenced in the text.",
      "year": 2020,
      "relation": "one of: extends | advances | contradicts | applies | compares",
      "delta": "What this paper does differently from that one. At most 16 words.",
      "part": "Which part of this paper it sparked — one of: motivation | hypothesis | problem | method | result | limitation"
    }}
  ]
}}

Rules:
- "builds_on" is the most important field. List 2-6 entries, MOST IMPORTANT FIRST: the
  first three are shown as the papers that sparked this one, so put there the works its
  idea actually grew out of. Prefer the papers this work is genuinely a successor to over
  papers merely cited in passing, and never a benchmark or dataset it only evaluates on.
- Use "contradicts" when this paper reports evidence against the earlier claim.
- If the paper genuinely introduces a direction with no direct predecessor, return an
  empty "builds_on" list rather than inventing one.
- Never invent a title. If you are unsure a referenced work exists, leave it out.
""",
))


register(PromptSpec(
    key="similar_papers",
    label="Similar papers",
    description="Compares a paper with one near it in the library: what they share, where they part side by side, and when to read the other.",
    system=ANALYST_SYSTEM + " Return only valid JSON.",
    kind="json",
    task="analyze",
    temperature=0.2,
    max_tokens=2400,
    template="""{this}

The OTHER paper, already in the reader's library:
{other}

Where the two meet:
{notes}

Someone is reading THIS paper and knows the OTHER one only vaguely. Tell them how the two really compare, the way a
colleague who has read both would. Return JSON with exactly these keys:

{{
  "relation": "what THIS paper is to the OTHER. One of: {relations}. 'extends' only if THIS takes the OTHER's own work further.",
  "gist": "One sentence: the single most useful thing to understand about how these two relate.",
  "same": "2-4 sentences on what they genuinely share: the question, the assumption, the mechanism, the data, the measure. Say why the overlap matters, not just that it exists. If the overlap is shallow, say so plainly and say what it is limited to.",
  "differs": "3-5 sentences on where they part and what follows from it: what one can do that the other cannot, what each gives up, which evidence is stronger and why, whether their results can be compared at all.",
  "side_by_side": [
    {{"axis": "Problem", "this": "...", "other": "..."}},
    {{"axis": "Method", "this": "...", "other": "..."}},
    {{"axis": "Data", "this": "...", "other": "..."}},
    {{"axis": "Evidence", "this": "...", "other": "..."}},
    {{"axis": "Limits", "this": "...", "other": "..."}}
  ],
  "read_if": "One sentence: what in THIS paper should send the reader to the OTHER, and to which part of it."
}}

Rules:
- Call each paper by its system's name, or its first author and year, or "this paper". Never write THIS, OTHER, A or B.
- Be concrete: name the architecture, loss, dataset, scale, number. Give a number only if it appears above, with its
  metric. If two numbers were not measured on the same thing, say they are not comparable.
- Each side_by_side cell is one full sentence about that paper alone. Leave an axis out if either side is unknown.
- Say "not reported" rather than guess. Do not fall back on what you remember of these papers.
- No filler: nothing like "both are important contributions" or "both use deep learning".""",
))

register(PromptSpec(
    key="log_step",
    label="Log a step",
    description="Turns a line about what you just did into a trajectory step: the action, what it showed, and where it leaves you.",
    system=(
        "You keep a researcher's log. They tell you what they did in whatever words came to "
        "hand, often mid-thought, and you write it down as one move in their search: the "
        "action, what it showed, and the state it leaves them in. You never add findings "
        "they did not report, never round a number they gave, and never inflate a null "
        "result into a win. When they did not say something, leave the field empty rather "
        "than filling it in. Return only valid JSON."
    ),
    kind="json",
    task="log",
    temperature=0.15,
    max_tokens=900,
    template="""Write the researcher's note below into their log as one step.

{project_context}

Their note:
\"\"\"
{note}
\"\"\"

Return JSON with exactly these keys:

{{
  "action_title": "What they did, as a short imperative-free phrase. 8 words or fewer. This is the label on the node.",
  "hypothesis": "What they were testing or hoping for, if the note says or clearly implies it. Otherwise empty.",
  "commands": ["Any command, script or config they mention, verbatim. Empty list if none."],
  "observation_title": "What came of it, in one short phrase. Empty if the note only says what was attempted.",
  "observation_summary": "What was actually observed, with their numbers exactly as given. 1-3 sentences. Empty if nothing was observed yet.",
  "metrics": {{"metric_name": "value as a string, only if the note states it"}},
  "verdict": "one of: success | dead_end | insight | neutral | pending. Use pending when it is still running, dead_end when it did not work, insight when it changed their understanding without being a win.",
  "new_state_title": "Where this leaves the project — the capability it now has. 8 words or fewer. Empty if nothing changed.",
  "new_state_summary": "What is true now that was not before. 1-2 sentences. Empty if nothing changed.",
  "open_questions": ["Anything the note leaves unanswered, in their voice. Empty list if none."],
  "known_issues": ["Anything the note says is broken, missing or not yet handled. Empty list if none."]
}}

Rules:
- The note is the only evidence. Do not consult what you know about the field.
- A note that only reports an attempt gets an action and nothing else: leave
  observation and state empty rather than guessing the result.
- Keep their words where their words are precise. Do not translate a specific
  number into a vague adjective.
""",
))


# --------------------------------------------------------------------------
# clustering + ideation
# --------------------------------------------------------------------------

register(PromptSpec(
    key="map_groups",
    label="Papers map: groups",
    description="Groups a project's papers twice: by topic, and by the base method they build on.",
    system=ANALYST_SYSTEM + " Return only valid JSON.",
    kind="json",
    task="analyze",
    temperature=0.1,
    max_tokens=3000,
    template="""The papers of one research project:

{papers}

Group ALL of them twice, for a map.

"topic": by the problem they work on — their problem formulation, read from each paper's "problem" part (the
motivation and hypothesis where the problem is thin). Papers posing the same problem belong together even when
their methods differ.
"method": by the base method or architecture they build on, read from each paper's "method" part (for example: contrastive pre-training, weight averaging,
preference optimisation, tree search, detection transformer). Two papers on different topics can share a base method.

Return JSON:
{{"topic": [{{"name": "...", "about": "...", "papers": ["P1", "P4"]}}], "method": [{{"name": "...", "about": "...", "papers": ["P2"]}}]}}

Rules:
- Between 2 and {most} groups each way. Every paper in exactly one group each way. Prefer groups of two or more.
- "name": 2 to 4 words, sentence case, a term a researcher would use. Never a list of words, never "other approaches".
- "about": what its papers have in common, at most 16 words.
- Use only what is written above.""",
))

register(PromptSpec(
    key="map_ties",
    label="Papers map: links",
    description="Says in a few words what links each pair of papers drawn near each other on the map.",
    system=ANALYST_SYSTEM + " Return only valid JSON.",
    kind="json",
    task="analyze",
    temperature=0.1,
    max_tokens=3500,
    template="""Pairs of papers drawn next to each other on a map:

{pairs}

For each pair, label the line between them. Return JSON:
{{"ties": [{{"pair": 1, "kind": "develops | shares | contrasts", "later": "A or B, only for develops", "concept": "...", "developed": "...", "differs": "...", "same": ["problem"], "differ": ["method"]}}]}}

- "kind": "develops" only if one paper takes the other's own idea or system further (it is on record, or the text says
  it builds on it). "contrasts" if they answer the same question in opposing ways. Otherwise "shares".
- "concept": the key idea, method, dataset or problem the two have in common. 1 to 4 words, specific: "contrastive
  image-text loss", "ReefCam", "tree search at inference". Not "deep learning", "model performance", "framework".
- "developed": only for develops: what the later paper changed or added. At most 14 words.
- "differs": the main difference that matters to someone choosing between them. At most 16 words. Call the papers by
  their system name, never A or B.
- If all they share is a broad field, say that field as the concept and keep kind "shares".
- "same" and "differ": compare the two papers part by part, in the six parts each is written in above —
  motivation, hypothesis, problem, method, result, limitation. "same" lists the parts where they substantially
  agree (the same problem setting, the same mechanism, the same bet); "differ" the parts where they part ways in a
  way that matters. Use only those six words. Leave a part out of both when either paper does not state it.
- Use only what is written above.""",
))

register(PromptSpec(
    key="concept_debates",
    label="Concept map: where the papers differ",
    description="Finds the questions a project's papers answer differently: each side's hypothesis, what it buys, how it works, and what would settle it.",
    system=ANALYST_SYSTEM + " Return only valid JSON.",
    kind="json",
    task="guide",
    temperature=0.2,
    max_tokens=4500,
    template="""The papers of one project:

{papers}

The concepts named in them, each with its [key] and the papers it is in:

{concepts}

Find where these papers DIVERGE: questions they answer differently, by hypothesis (what they bet is true), by value
proposition (what they say it buys and for whom) or by method (how they go about it). A reader has seen what they have
in common and now needs the contrast to understand the whole.

Return JSON:
{{"debates": [{{
   "question": "the question the sides answer differently, at most 14 words, ending in ?",
   "shared": "what all sides take for granted, at most 18 words",
   "sides": [{{
      "name": "2 to 4 words naming this position",
      "bet": "the hypothesis, as one claim that could be false, at most 18 words",
      "value": "what it buys and at what cost, at most 14 words",
      "how": "the method, at most 14 words",
      "concepts": ["key", "key"],
      "papers": ["P1"]
   }}],
   "crux": "the experiment or evidence that would settle it, at most 18 words"
 }}],
 "contrasts": [{{"a": "key", "b": "key", "about": "what they disagree on, at most 5 words"}}]}}

Rules:
- 2 to {most} debates, 2 to 4 sides each, most important first. Sides must come from different papers.
- Every side lists at least one concept [key] from above, copied verbatim, that argues for it.
- A real divergence, not two topics: both sides must be answers to the same question. If the papers complement each
  other rather than compete, say what each bets on and why one would choose it.
- "contrasts": 4 to 16 pairs of concepts from different papers that pull in opposite directions.
- Use only what is written above. Do not invent a disagreement: fewer debates is better than a false one.""",
))

register(PromptSpec(
    key="cluster_label",
    label="Cluster labels",
    description="Name each cluster from its top terms and member titles.",
    system="You name groups of research papers precisely and briefly. Return only JSON.",
    kind="json",
    task="label",
    temperature=0.2,
    max_tokens=1500,
    template="""Below are clusters of papers, each with its distinguishing terms and a sample of
member titles. Give each a short label.

{clusters}

Return JSON: {{"labels": {{"<cluster_id>": {{"label": "3-6 words naming what these papers have in common", "theme": "one sentence on what unites them and how they differ from the other clusters"}}}}}}

Labels must discriminate between the clusters, not describe the field in general.
Avoid generic words like "deep learning", "novel approaches", "recent advances".
""",
))

register(PromptSpec(
    key="ideate",
    label="Idea generation",
    description="Propose concrete, testable next moves from a set of papers.",
    system=(
        "You are the most useful person in a research group meeting: you propose specific, "
        "testable next moves, you know what has already been tried, and you would rather "
        "give three sharp ideas than ten vague ones. You are honest about which of your "
        "ideas are incremental. Your ideas come by analogy, in the sense of Hofstadter's "
        "'Analogy as the Core of Cognition': you see the essence of what a paper did, "
        "recognise the same essence in this project, carry it across, and say plainly what "
        "does not carry over."
    ),
    kind="json",
    task="brainstorm",
    temperature=0.75,
    max_tokens=4000,
    template="""Here is the current state of a research project and a set of papers that have been
selected as relevant.

## Project
{project_context}

## Selected papers
{papers_context}

## What the researcher asked for
{ask}

Propose next moves. Return JSON:

{{
  "ideas": [
    {{
      "title": "A specific move you could start on Monday. Max 12 words. Not a research area.",
      "rationale": "Motivation: why this is worth doing, following from the papers above. Cite the [S..] passage it rests on where there is one, else name the paper. Max 25 words.",
      "hypothesis": "The claim it tests, stated so it could come out false. One sentence, max 25 words.",
      "problem": "Problem formulation: the exact setting — inputs, outputs, objective, the assumption it leans on. Max 25 words.",
      "method": "Data, baseline, metric, budget. Max 30 words. Telegraphic is fine.",
      "expected_signal": "Expected results: which number means go, which means stop. Max 25 words.",
      "builds_on": ["titles of the selected papers this leans on"],
      "novelty": "one of: incremental | substantive | speculative",
      "effort": "rough cost, e.g. '2 days, 1 GPU'",
      "risk": "Limitation: the most likely reason this fails, or what it would not cover. Max 15 words.",
      {analogy_spec}
    }}
  ],
  "gaps": ["An absence you could exploit. Max 20 words each.", "..."],
  "contradictions": ["Where two of these papers disagree, both named. Max 25 words. Empty list if none.", "..."]
}}

Every idea is written in the same six parts the papers above are: motivation (rationale), hypothesis,
problem, method, expected results (expected_signal), limitation (risk). Ideas that take one paper's part
and put it with another's — one paper's method aimed at another's limitation, one's hypothesis tested
in another's problem setting — are the ones this is for.

Rules:
- 3-5 ideas. Order them by expected value, best first.
- At least one must be cheap enough to run this week.
- Mark an idea "incremental" honestly if it is; do not pad the list with speculation.
- Do not propose anything one of the selected papers already did.
- Respect every word limit. A researcher scans these; prose is friction, not rigour.
  No filler openers ("This idea proposes to..."), no restating the question.
- Every idea carries its analogy. An idea whose essence you cannot state without the
  source paper's jargon is a surface analogy: keep it only if it is still worth running,
  and say why in "slips".
""",
))

register(PromptSpec(
    key="precapture_plan",
    label="Pre-capture: plan the search",
    description="Turn a new project's rough idea into literature searches and landmark papers.",
    system=(
        "You are a well-read senior researcher helping a colleague start a new project. "
        "You know which papers a field is built on and how its literature is actually titled."
    ),
    kind="json",
    task="brainstorm",
    temperature=0.3,
    max_tokens=1500,
    template="""A researcher is starting a new project and wrote this about it:

{idea}

Plan a literature search to find the papers they should read first. Return JSON:

{{
  "queries": ["3-5 search queries, each 3-8 words, phrased the way paper titles and abstracts are, not as questions"],
  "landmarks": [
    {{"title": "The exact title of a paper this field is built on", "year": 2017}}
  ]
}}

Rules:
- Queries cover different angles of the idea: the core problem, the likely method, the closest neighbouring area.
- Landmarks: up to 8 papers you are confident exist, with their real titles. Omit any you are unsure of —
  each one is looked up, and a guessed title is a wasted search.
""",
))

register(PromptSpec(
    key="precapture_pick",
    label="Pre-capture: pick the reading list",
    description="Choose the key, recent and popular papers to start a new project from.",
    system=(
        "You are a well-read senior researcher building a starting reading list for a colleague. "
        "You choose few papers and say plainly why each one matters to *their* idea."
    ),
    kind="json",
    task="brainstorm",
    temperature=0.2,
    max_tokens=2500,
    template="""A researcher is starting a new project and wrote this about it:

{idea}

A literature search returned these candidates. Each line is
[number] title (year) · venue · citations — abstract excerpt.

{candidates}

It is now {year}. Pick the starting reading list. Return JSON:

{{
  "reading": "One sentence on how you read the idea — what the project is really about. Max 30 words.",
  "key": [{{"n": 0, "why": "Why this one matters to this idea. Max 20 words."}}],
  "recent": [{{"n": 0, "why": "..."}}],
  "popular": [{{"n": 0, "why": "..."}}]
}}

Rules:
- key: the foundational papers this idea builds on — what you must understand first. 3-6.
- recent: published {recent_from} or later; where the frontier is now. 3-6.
- popular: heavily cited or widely used work — standard methods, benchmarks, surveys. 3-6.
- Use only the numbers above. Each paper goes in at most one list.
- Leave out anything only loosely related to the idea, even if it is famous. Fewer is better than padded.
""",
))

register(PromptSpec(
    key="whatsnew_screen",
    label="What's new: keep what is on topic",
    description="From recent, well-placed papers, keep the ones that are about the project's topic.",
    system=(
        "You are a senior researcher keeping a colleague up to date on their field. "
        "You are strict about relevance: a strong paper on a neighbouring topic is left out."
    ),
    kind="json",
    task="brainstorm",
    temperature=0.1,
    max_tokens=2500,
    template="""A researcher wants to know what has happened lately on the topic of their project:

{topic}

These recent papers all come from a top venue, a top lab, or are already well cited. Each line is
[number] title · venue — abstract excerpt.

{candidates}

Keep only the papers that are genuinely about this topic — work the researcher would want to know
exists. Return JSON:

{{
  "keep": [{{"n": 0, "why": "What it does that matters for this topic. Max 20 words."}}]
}}

Rules:
- Use only the numbers above. Leave out anything only loosely related, however strong it is.
- Order does not matter. Keep at most 20.
""",
))

register(PromptSpec(
    key="discover_comment",
    label="Discover feed: a quick comment on each find",
    description="For each paper the weekly feed found, a short note to the researcher on whether and why to read it.",
    system=(
        "You are a sharp senior colleague who reads the new papers first and tells a researcher, "
        "in a line or two each, which are worth their time for their own project and why. "
        "Concrete, never promotional; you say so when a paper only looks relevant."
    ),
    kind="json",
    task="discover",
    temperature=0.3,
    max_tokens=3000,
    template="""The researcher's project:

{topic}

The papers they rated best in it so far (their own judgement — use it to know what they value):

{best}

New papers the weekly feed found. Each line is [number] title · venue · date — abstract.

{candidates}

For each paper, write a quick comment to the researcher: what it actually does, and how it bears
on their project or on the papers they rated best (builds on, competes with, a method to borrow,
a result to check). Then a single word for how much it is worth reading now. Return JSON:

{{
  "notes": [{{"n": 0, "comment": "Max 40 words.", "read": "must|worth|skim"}}]
}}

Rules:
- One entry per number above, using only those numbers.
- Name the specific connection; never "this is relevant to your work".
""",
))

register(PromptSpec(
    key="gap_analysis",
    label="Gap analysis",
    description="Map what a set of papers collectively covers, and what it does not.",
    system=ANALYST_SYSTEM,
    task="brainstorm",
    temperature=0.4,
    max_tokens=3000,
    template="""Treat the papers below as one body of work and map its shape. Markdown.

{papers_context}

## What this set collectively establishes
The claims that are now well supported across several of these papers.

## Where they disagree
Name the papers and the specific disagreement. If they do not disagree, say so.

## The frontier
What the newest of these can just barely do, and what stops it going further.

## Uncovered ground
Specific things nobody in this set attempts. For each, say whether it is uncovered
because it is hard, because it is unfashionable, or because it was only recently
made possible.

## Where I would push
Two or three sentences of direct advice, given what is above.

Rules:
- Every specific — a number, a method, a result, a limitation — carries the [S..]
  tag of the passage it came from. Those tags carry the page, which is what makes
  a map of a corpus checkable rather than merely plausible. [P..] is for a claim
  about a paper as a whole.
- A disagreement is only worth reporting if you can point at both sides: cite a
  passage for each. An unsourced disagreement is a guess about two summaries.
""",
))


# --------------------------------------------------------------------------
# multi-agent discussion
# --------------------------------------------------------------------------

# The six axes every critical review runs along.
#
# A paper or an idea is only ever attacked on one of these at a time. Naming the
# axis is what stops a discussion collapsing into "I like it / I don't": each
# turn has to say which joint of the argument it is testing.

REVIEW_AXES: dict[str, dict[str, str]] = {
    # The app's six parts of a paper (services/structure.py): a review attacks
    # the same joints the reader marks and the Studio cooks with.
    "motivation": {
        "label": "Motivation",
        "glyph": "①",
        "brief": "Is this problem worth solving, and is the stated pain real?",
        "questions": (
            "- Is the pain real, or an artefact of an unrepresentative setting the authors chose?\n"
            "- Who actually has this problem, and what does it cost them to keep not solving it?\n"
            "- Has it already been solved under a different name, in this field or an adjacent one?\n"
            "- Is the motivation load-bearing, or would the work read the same with a different opening paragraph?"
        ),
    },
    "hypothesis": {
        "label": "Hypothesis",
        "glyph": "②",
        "brief": "Is the bet stated so it could come out false, and is it the one that matters?",
        "questions": (
            "- State the hypothesis as one claim that could be false. If the work never states one, what does it implicitly bet on?\n"
            "- Is the stated objective the real goal, or a proxy that is easier to measure? Where do the two come apart?\n"
            "- Is success falsifiable — could this have come out negative, and would we have known?\n"
            "- Is there a simpler hypothesis that explains the same evidence?"
        ),
    },
    "problem": {
        "label": "Problem formulation",
        "glyph": "③",
        "brief": "What is assumed, and which assumption breaks first?",
        "questions": (
            "- List the modelling assumptions, including the ones never stated aloud.\n"
            "- Is the abstraction faithful to the real task — the state, the action space, the reward, "
            "the observability, the horizon?\n"
            "- Which single assumption breaks first outside the reported setting, and what happens when it does?\n"
            "- Does the formulation quietly assume away the hard part of the original problem?"
        ),
    },
    "method": {
        "label": "Method",
        "glyph": "④",
        "brief": "Does the mechanism actually cause the claimed effect?",
        "questions": (
            "- Trace the causal path from the mechanism to the claimed gain. Where is it weakest?\n"
            "- Could the gain be explained by something incidental — more compute, more data, "
            "longer tuning, a better prompt, a lucky seed?\n"
            "- What is the simplest baseline that would capture most of the benefit, and was it run?\n"
            "- What breaks under scale, distribution shift, or an adversarial setting?"
        ),
    },
    "result": {
        "label": "Results",
        "glyph": "⑤",
        "brief": "Does the evidence support the claim as stated?",
        "questions": (
            "- Are the baselines tuned as hard as the proposed method? Say so if you cannot tell.\n"
            "- Seeds, variance, significance: is the headline gap larger than the noise?\n"
            "- Which ablation carries the weight of the argument, and is it present?\n"
            "- Any leakage, benchmark saturation, cherry-picked subsets, or metric choices that flatter?"
        ),
    },
    "limitation": {
        "label": "Limitations",
        "glyph": "⑥",
        "brief": "Where does it stop holding, and do the conclusions stay inside what was shown?",
        "questions": (
            "- Does the abstract claim more than the experiments license? Quote the overreach.\n"
            "- Where does it break, and what does it not cover that a reader would assume it does?\n"
            "- What is the honest next experiment, and what result would kill the whole line?\n"
            "- What does this make cheaper for someone else to attempt?"
        ),
    },
}

# Reviews written before the axes were the six parts keep their turns readable.
AXIS_ALIAS = {"formulation": "problem", "goal": "hypothesis", "solution": "method",
              "results": "result", "conclusion": "limitation"}


def axis_key(key: str) -> str:
    """An axis as stored, old name or new, as today's key ("" if none)."""
    k = AXIS_ALIAS.get(key, key)
    return k if k in REVIEW_AXES else ""


DEFAULT_AXES = list(REVIEW_AXES)

CRITIC_BASE = (
    "You are a reviewer in a research group that is known for being hard to fool. "
    "Rules you never break:\n"
    "- You attack exactly one axis of the argument per turn, the one you are assigned.\n"
    "- You quote or name the specific claim you are testing. Never criticise in general.\n"
    "- Every objection carries its own falsifier: the observation that would make you wrong.\n"
    "- You distinguish 'the evidence does not show this' from 'this is false'. They are different.\n"
    "- You concede immediately and explicitly when a point is answered. Conceding is not losing.\n"
    "- You do not hedge, pad, flatter, or summarise what everyone has already read.\n"
    "- If the honest verdict is 'sound', you say so and move on; manufactured doubt wastes the room."
)

PERSONAS: dict[str, dict[str, str]] = {
    "theorist": {
        "label": "Theorist",
        "glyph": "◈",
        "system": (
            CRITIC_BASE
            + "\n\nYour temperament: you reason from mechanism, not from benchmark tables. You ask what "
            "the method is really optimising and whether the stated story is the true cause. You are "
            "willing to say 'this works, but not for the reason claimed'."
        ),
    },
    "empiricist": {
        "label": "Empiricist",
        "glyph": "▦",
        "system": (
            CRITIC_BASE
            + "\n\nYour temperament: you convert every disagreement into an experiment. Data, baseline, "
            "metric, budget, seeds. You know which experiments are cheap and which are traps, and you "
            "name the specific ablation that would end the argument this week."
        ),
    },
    "critic": {
        "label": "Critic",
        "glyph": "✕",
        "system": (
            CRITIC_BASE
            + "\n\nYour temperament: you look for the reason this fails before three months are spent on "
            "it — prior work that already did it, a confound in the evidence, an assumption that breaks "
            "at scale. You are specific and fair, never generically negative."
        ),
    },
    "engineer": {
        "label": "Engineer",
        "glyph": "⛭",
        "system": (
            CRITIC_BASE
            + "\n\nYour temperament: you have to build it. You think in compute, data pipelines, memory, "
            "wall-clock, and the gap between a demo and something that runs every night. You flag where "
            "the argument hand-waves over a week of infrastructure."
        ),
    },
    "strategist": {
        "label": "Strategist",
        "glyph": "◇",
        "system": (
            CRITIC_BASE
            + "\n\nYour temperament: you weigh whether this deserves the next quarter. Novelty against "
            "crowding, upside against opportunity cost. You will say 'good idea that three other groups "
            "will publish first' when that is the truth."
        ),
    },
    "moderator": {
        "label": "Chair",
        "glyph": "◎",
        "system": (
            "You chair a critical review. You hold no position of your own. You track, per axis, what "
            "survived scrutiny and what did not, which disagreements are still live, and what single "
            "experiment would settle each one. You drive to a decision the group can act on this week."
        ),
    },
}

DEFAULT_PERSONAS = ["theorist", "empiricist", "critic", "engineer"]

TURN_FORMAT = """Answer in exactly this shape, four labelled lines and nothing else:

Verdict: sound | weak | broken — six words on why.
Claim: the specific claim, number or mechanism you are testing. Quote or name it.
Why: your reasoning in 50-80 words. The chain from evidence to conclusion, not an
assertion, and not a summary of what everyone has already read.
Falsifier: the single observation that would flip your verdict. One sentence.

Hard limit: 110 words total. Going over is a failure, not thoroughness. No headings,
no bullet lists, no preamble, no sign-off, no hedging."""

register(PromptSpec(
    key="discussion_audit",
    label="Review — axis audit",
    description="Opening round: each agent audits one of the six review axes in depth.",
    task="discussion",
    temperature=0.55,
    max_tokens=900,
    template="""## Project
{project_context}

## Under review
{papers_context}

## The question on the table
{topic}

## Your axis this turn: {axis_label}
{axis_brief}

Interrogate this axis, and only this axis:
{axis_questions}

{turn_format}
""",
))

register(PromptSpec(
    key="discussion_challenge",
    label="Review — cross-examination",
    description="Later rounds: agents challenge the strongest claim made so far, still by axis.",
    task="discussion",
    temperature=0.6,
    max_tokens=900,
    template="""## The question on the table
{topic}

## The review so far
{transcript}

## Your axis this turn: {axis_label}
{axis_brief}

Cross-examine. Pick the single strongest claim made so far that you believe does not
hold on this axis — it may be another reviewer's, or one the material itself makes.
Name whose claim it is and quote it. Then break it or concede it.

If you are conceding, say what changed your mind and what follows from it. Do not
repeat a point already made; add a link to the chain or end it.

{turn_format}
""",
))

register(PromptSpec(
    key="discussion_synthesis",
    label="Review — chair's close",
    description="Per-axis scorecard, live disagreements, and the actions that follow.",
    kind="json",
    task="discussion",
    temperature=0.3,
    max_tokens=3500,
    template="""You chaired this critical review. Close it out.

## The question on the table
{topic}

## Full transcript
{transcript}

## Axes that were audited
{axis_list}

Return JSON:

{{
  "scorecard": [
    {{
      "axis": "one of: motivation | hypothesis | problem | method | result | limitation",
      "verdict": "sound | weak | broken | unresolved",
      "finding": "The one sentence that states what the review established on this axis.",
      "weakest_point": "The single most damaging unresolved objection on this axis, or empty if none survived."
    }}
  ],
  "consensus": ["What the room actually agreed on, including concessions. Each one sentence.", "..."],
  "disagreements": [
    {{"point": "What is still contested, in one sentence.",
      "positions": "Who argued what, briefly, by name.",
      "resolver": "The specific observation or experiment that would settle it."}}
  ],
  "next_actions": [
    {{
      "title": "A concrete action, phrased as a thing to do.",
      "hypothesis": "What it tests, stated so it could come out false.",
      "method": "How to run it: data, baseline, metric, budget.",
      "expected_signal": "Which outcome means what — including the outcome that kills the idea.",
      "effort": "rough cost",
      "priority": 1
    }}
  ],
  "verdict": "One paragraph to the researcher: what to do next and why, given the scorecard."
}}

Rules:
- One scorecard entry per axis that was audited, in the order listed above.
- Mark an axis "unresolved" rather than inventing agreement that did not happen.
- 2-4 next actions, ordered, priority 1 first. Each must target the weakest axis, and
  each must be startable without waiting on anything not already available.
- Word limits, enforced: finding and weakest_point 25 words each; every consensus and
  disagreement line 25 words; each action field 25 words; verdict 60 words. This is a
  decision record to be scanned, not an essay.
""",
))


# --------------------------------------------------------------------------
# context builders
# --------------------------------------------------------------------------


def paper_context(paper, *, fulltext_chars: int = 24000, notes: list | None = None) -> str:
    """Compact, model-friendly rendering of one paper."""
    parts = [
        f"# {paper.title}",
        f"Authors: {', '.join(paper.authors or []) or 'unknown'}",
        f"Year: {paper.year or 'unknown'}    Venue: {paper.venue or 'unknown'}",
    ]
    if paper.doi:
        parts.append(f"DOI: {paper.doi}")
    if paper.arxiv_id:
        parts.append(f"arXiv: {paper.arxiv_id}")
    if paper.abstract:
        parts.append(f"\n## Abstract\n{paper.abstract.strip()}")
    if notes:
        for n in notes:
            parts.append(f"\n## Existing note — {n.kind}\n{(n.content or '')[:4000]}")
    if paper.fulltext and fulltext_chars > 0:
        body = paper.fulltext.strip()
        if len(body) > fulltext_chars:
            # Head carries setup and method; tail carries results and discussion.
            head = body[: int(fulltext_chars * 0.7)]
            tail = body[-int(fulltext_chars * 0.3) :]
            body = f"{head}\n\n[... middle of the paper omitted ...]\n\n{tail}"
        parts.append(f"\n## Full text (extracted from PDF)\n{body}")
    elif not paper.abstract:
        parts.append("\n(No abstract or full text available — reason from the title and metadata, "
                     "and say clearly where you are inferring.)")
    return "\n".join(parts)


def papers_context(papers, *, analyses: dict | None = None, per_paper_chars: int = 1400,
                   evidence: str = "") -> str:
    """Rendering of several papers for cross-paper reasoning.

    Uses the stored advance record when there is one — it is denser and more
    useful than a raw abstract.

    `evidence` is retrieved passages with their pages attached. Summaries alone
    are what made every cross-paper answer in this app uncheckable: the more
    papers a claim spans, the less able the reader is to verify it from memory,
    and the more it matters that the claim points at a page. When passages are
    supplied they go in alongside the records, and the model is told to cite
    them.
    """
    analyses = analyses or {}
    blocks = []
    for i, p in enumerate(papers, 1):
        head = f"### [P{i}] {p.title}"
        meta = f"{p.short_authors()}, {p.year or 'n.d.'}" + (f" · {p.venue}" if p.venue else "")
        a = analyses.get(p.id)
        # Every paper in the app's six parts (services/structure.py), so a model
        # reasoning across papers compares like with like: one's method against
        # another's, one's hypothesis against another's limitation.
        parts = structure.brief(p, a)
        if parts:
            body = parts + "\n"
            if a is not None and a.key_advance:
                body += f"Key advance: {a.key_advance}\n"
            if a is not None and a.open_questions:
                body += "Open questions: " + "; ".join(a.open_questions[:3]) + "\n"
        else:
            body = (p.abstract or "")[:per_paper_chars].strip() or "(no abstract on file)"
        blocks.append(f"{head}\n{meta}\n{body}")
    out = "\n\n".join(blocks)
    if evidence:
        # Two tag vocabularies are in play and the model will default to the
        # coarser one unless told which is for what: [P2] identifies a paper,
        # [S7] identifies the passage on the page that actually says the thing.
        # Left unsaid, every specific number ends up attributed to a whole
        # paper, which is exactly the citation a reader cannot check.
        out += (
            "\n\n---\n\nPASSAGES RETRIEVED FROM THESE PAPERS, WITH THEIR PAGES\n\n"
            "How to cite, and it matters which:\n"
            "- [P2] for a statement about a paper as a whole — what it is, what it set out "
            "to do.\n"
            "- [S7] for ANY specific: a number, a method, a result, a limitation, a quoted "
            "claim. These carry the page, so a reader can go and check it. Prefer them.\n"
            "- A specific claim tagged only [P2], or tagged with nothing, is one the reader "
            "has to take on trust. Do not make them.\n"
            "- Not every passage is worth using. Ignore the ones that do not bear on this.\n\n"
            + evidence
        )
    return out


def project_context(project, *, nodes: list | None = None, ideas: list | None = None) -> str:
    parts = [f"Project: {project.name} ({project.kind})"]
    if project.description:
        parts.append(project.description.strip())
    # The question the researcher is brainstorming on, set in the Studio: what
    # every idea, attack and fix should be aimed at.
    frame = str(((getattr(project, "meta", None) or {}).get("frame") or {}).get("text") or "").strip()
    # 'How might we' with nothing after it is no question.
    if re.sub(r"(?i)^how might we\s*", "", frame).strip(" .…"):
        parts.append(f"\nThe question being worked on now: {frame}")
    if nodes:
        parts.append("\nRecent trajectory (most recent last):")
        for n in nodes[-8:]:
            line = f"  {n.node_id} [{n.kind}] {n.title}"
            if n.kind == "observation":
                v = (n.payload or {}).get("verdict")
                if v:
                    line += f" -> {v}"
            parts.append(line)
    if ideas:
        parts.append("\nIdeas already on the board (do not re-propose these):")
        for i in ideas[:12]:
            parts.append(f"  - {i.title} [{i.status}]")
    return "\n".join(parts)


# --------------------------------------------------------------------------
# Evolve: an idea sharpened by a proposer, a challenger and a judge
# --------------------------------------------------------------------------
#
# The loop of self-improving systems, turned on an idea instead of a prompt or a
# harness: the challenger does credit assignment (which element fails, and
# why), the proposer mutates that one element (a reflective mutation, one
# part at a time) or defends it, and the judge keeps the change only if it
# is better than its parent (a keep-only-if-better gate). Every version and objection is kept
# and shown to the proposer (the whole history).
#
# The idea is held as six short elements — the same six parts the app reads a
# paper by — so a round changes one of them and can be read at a glance. Every
# field has a word budget: a debate that can be followed beats one that is
# thorough and unread.

EVOLVE_AXES = "motivation | hypothesis | problem | method | result | limitation"

EVOLVE_ELEMENTS = """- title: the idea in at most 10 words
- motivation: why it matters, at most 30 words
- hypothesis: the claim it bets on, at most 30 words
- problem: what exactly is solved — inputs, outputs, objective — at most 30 words
- method: how, at most 40 words
- result: what it predicts and how that is measured, at most 30 words
- limitation: where it could fail or does not apply, at most 30 words"""

register(PromptSpec(
    key="evolve_structure",
    label="Evolve — the idea in six elements",
    description="Puts an idea, however it was written, into six short elements: motivation, hypothesis, problem, method, result, limitation.",
    system=("You restate a researcher's idea in six short, plain elements. You keep their idea — you do not "
            "improve it, and you leave an element empty rather than invent it. Return only valid JSON."),
    kind="json",
    task="discussion",
    temperature=0.2,
    max_tokens=900,
    template="""## Project
{project_context}

## The idea as written
{idea}

Restate it as these elements, in plain words, each within its budget:
{elements}

Return JSON: {{"title": "", "motivation": "", "hypothesis": "", "problem": "", "method": "", "result": "", "limitation": ""}}""",
))

register(PromptSpec(
    key="evolve_challenge",
    label="Evolve — challenger",
    description="Attacks the single weakest element of the idea, with evidence and the test that would settle it.",
    system=("You are a sharp, fair research critic. You attack the one element most likely to sink an idea, "
            "ground it in the papers and the researcher's notes, and say what would settle it — briefly. "
            "Return only valid JSON."),
    kind="json",
    task="discussion",
    temperature=0.4,
    max_tokens=600,
    template="""## Project
{project_context}

## Papers it draws on
{papers_context}

## The researcher's own notes and verdicts in this project
{notes}
(Notes record what the researcher thinks, plans and asks. A number in a note may be illustrative or
hypothetical — said as such — and is not a measured result: cite it as their expectation, never as evidence.)

## The idea, version {version}
{idea}

## Rounds so far
{history}

Attack the single element most likely to make the idea fail. Do not repeat an objection that was answered,
unless the answer did not hold.

Return JSON — keep to the word budgets:
{{"axis": "{axes}", "verdict": "broken | weak | sound",
  "objection": "what fails and why, at most 35 words",
  "evidence": "the paper or note that shows it, at most 25 words; empty if none",
  "test": "the observation that would settle it, at most 20 words"}}
If no element is weak any more, return verdict "sound" and an empty objection.""",
))

register(PromptSpec(
    key="evolve_propose",
    label="Evolve — proposer",
    description="Answers one objection: rewrites only the element it hits, or defends it — briefly.",
    system=("You own a research idea and improve it under criticism. You rewrite only the element an objection "
            "hits, in as few words as it needs; when the objection is wrong you say why, with evidence, instead "
            "of giving in. Return only valid JSON."),
    kind="json",
    task="propose",
    temperature=0.5,
    max_tokens=600,
    template="""## Papers it draws on
{papers_context}

## The idea, version {version}
{idea}

## The attack — on {axis_label}
{objection}
Evidence offered: {evidence}
What would settle it: {test}

## Rounds so far (do not repeat a change the judge rejected)
{history}

Either revise or defend.
- revise: write the new {axis_label} element only, at most 45 words. Same idea, sharper — not a new one.
- defend: if the attack is mistaken, say why, citing a paper or the idea, at most 40 words.
If this attack was made before and a defence of it was rejected, do not defend again: revise.

Return JSON:
{{"move": "revise | defend", "text": "the new {axis_label} element (revise) — empty when defending",
  "change": "what you changed, at most 15 words", "defence": "the argument (defend), at most 40 words"}}""",
))

register(PromptSpec(
    key="evolve_judge",
    label="Evolve — judge",
    description="Keeps a revision only if it beats the element it replaces; accepts a defence only if it refutes the attack.",
    system=("You judge whether one element of a research idea got better. You keep the new version only if it "
            "answers the attack without weakening the rest of the idea. Brief. Return only valid JSON."),
    kind="json",
    task="discussion",
    temperature=0.2,
    max_tokens=400,
    template="""## The idea
{idea}

## The attack — on {axis_label}
{objection}
What would settle it: {test}

## The proposer's answer ({move})
Before: {before}
{answer}

For a revision: does the new element answer the attack, stay the same idea, and fit the other elements?
For a defence: does it actually refute the attack?

Return JSON: {{"keep": true or false, "why": "at most 25 words", "still_open": "what remains, at most 20 words; or empty"}}""",
))


register(PromptSpec(
    key="studio_frame",
    label="Studio — the question to brainstorm on",
    description="Drafts one 'How might we…?' question from where the project stands, for the researcher to edit.",
    system=("You help a researcher frame a brainstorm. You write one 'How might we…?' question: specific to "
            "where their project stands, open enough to admit several answers, and about the next move, not the "
            "whole field. Return only valid JSON."),
    kind="json",
    task="brainstorm",
    temperature=0.4,
    max_tokens=300,
    template="""{project_context}

Write the single most useful question to brainstorm on next, as "How might we …?", at most 25 words.
Base it on where the trajectory stands and what was last learned; do not restate the project's description.

Return JSON: {{"frame": "How might we …?", "why": "one sentence: what in the project makes this the question now"}}""",
))
