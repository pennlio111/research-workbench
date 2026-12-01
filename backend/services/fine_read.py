"""A fine read: the paper retold as a short story, in its own order.

The guide says what a paper is *for*; this is the paper itself at a smaller
scale. Its sections and subsections, in order, each paragraph boiled down to
the one sentence that carries it, and the whole thing written so that a
newcomer can read it start to end as one argument.

Two passes, because one cannot do both jobs. Asked to compress *and* to tell a
connected story in plain words, a small model does neither: it paraphrases
paragraph by paragraph at full length. So the first pass only compresses — the
paper's structure, its core claims, its key concepts under their own names —
and the second retells that short digest as a story, within a word budget,
keeping every key concept by name and in bold. The second pass reads a page,
not the paper, so it is cheap.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy.orm import Session

from ..models import Paper, utcnow
from . import guide, llm

TASK = "guide"
# How long the story is: about two minutes' reading. The digest is written a
# little shorter, since the retelling spends words on links and explanations.
TARGET = 500
# Of that, what the setting-up sections (abstract, introduction, related work,
# background) may take in all: the reader came for what the paper did.
BACKGROUND_SHARE = 0.2
_BACKGROUND = re.compile(r"abstract|introduc|related|background|prelimin|motivation|overview|problem (setting|statement)", re.I)

COMPRESS_SYSTEM = """You write a fine-grained digest of a research paper: the paper retold at a smaller scale, in its own order.

Rules:
- Follow the paper's own structure: its sections and subsections, with their headings, in the order they appear. Skip front matter, references, acknowledgements, checklists and appendices.
- Inside each section, go paragraph by paragraph, but be brief: a paragraph becomes at most one short sentence, and most sections need only 1-3 sentences in all. Keep only the core information: the claim, the mechanism, or the one number that carries it. Drop asides, hedges, setup details, citations and anything repeated; merge or skip a paragraph that adds nothing new to the story.
- Short sentences: one idea each, at most 25 words. Never chain clauses with semicolons or dashes to pack a paragraph into one sentence; cut the detail instead.
- A heading that only groups subsections gets no text of its own (an empty list).
- Aim for about 400 words in all. Spend them on what the paper did and found: the method, the experiments, the results, the limits. The setting-up sections are short: the abstract one or two sentences, the introduction at most three, related work ONE sentence in all (its subsections get an empty list), background or preliminaries at most two.
- Read as a whole, the digest should give the high-level idea of the paper: what problem, what bet, what was built, what came out, what it does not cover. Keep exact numbers only where they are the main evidence: the headline result, not every row."""

COMPRESS_PROMPT = """{doc}

---

Return a JSON object:
{{
  "concepts": ["<the paper's exact term>", ...],
  "sections": [
    {{"heading": "<the paper's own heading, with its number>", "level": 1 or 2, "page": <page number where it starts, from the [[page N]] marks>,
      "paragraphs": ["<1 sentence for the paper's paragraph 1>", "<... paragraph 2>", ...]}}
  ]
}}
"concepts": the 8-15 key concepts a reader must come away knowing — the ideas the paper introduces or argues with, its named method and components, and the main baselines, benchmarks or measures it relies on — named exactly as the paper names them. Use each concept by that exact name in the sections, never a paraphrase.
Every section and subsection of the paper's body appears, in order. Before answering, read the digest end to end: it must flow as one text and give the gist of the whole paper."""

STORY_SYSTEM = """You turn a compressed digest of a research paper into a story a newcomer can follow from start to end.

You are given the digest, section by section. Rewrite each section's text; keep the same sections, in the same order, and the same facts. Add nothing the digest does not say, except a few plain words explaining a term.

How it must read:
- One argument unfolding, not a list of compressed facts. Each sentence answers a question the one before raised: why does that matter, what goes wrong, so what is tried, how does it work, did it work, what is still open.
- Make the logic visible with connecting words: because, so, but, which means, to check this, this is why, in other words, as a result. A reader should never wonder why a sentence comes next.
- Each section's first sentence ties back to where the story is (what the last section left open, or what we now need to know).
- Key concepts: you are given the paper's key concepts. Every one must appear under its exact name — never a paraphrase — in **bold** the first time, then the same name each time. Do not paste a definition after it; let the sentence around it make clear what it is.
- Plain language. Explain a technical term in a few everyday words only where the story cannot be followed without it, and never in the abstract; prefer short words and concrete pictures; no stacked jargon, no telegraphic noun piles.
- Natural sentences of 10-25 words, like a good teacher explaining the paper aloud. Present tense, third person ("the paper", or the method's name), never "we". No praise words.
- No filler: never end a section with a sentence that only announces the next one ("The next section...", "The next question asks...") or only praises ("This is a key advantage"). Close instead on the open issue that the next section answers, stated as content.
- Vary the links. Never reuse a stock phrase such as "which raises the question" or "the next question is"; most sentences connect through their content (because, so, but, instead), not a formula. Explain each term once only.
- Hard word budget: each section has its own, given as [≈N words] after its heading — keep to it, and the total to the overall budget. Background (abstract, introduction, related work) is kept to a sentence or two each: the story's words go to the method and the findings. Pay for every connection by cutting: setup details, minor baselines, secondary numbers, hyperparameters."""

STORY_PROMPT = """Paper: {title}

KEY CONCEPTS
{concepts}

DIGEST ({n} words)
{digest}

WORD BUDGET: about {budget} words in total — between {low} and {budget_hi}.

---
Return a JSON object: {{"sections": [{{"heading": "<same heading>", "level": 1 or 2, "text": "<the rewritten section>"}}]}}
Parent headings with no text keep an empty text. Before answering, read your text end to end as a newcomer: every sentence follows from the one before, every term is understood."""


TRIM_SYSTEM = """You cut a short retelling of a research paper down to its word budget without losing its thread.

Keep every section and heading, in order; keep each key concept that is in **bold**, still in bold; keep the connecting words that make one sentence follow from the last. Cut, in this order: background and motivation, explanations of terms a reader can infer, secondary numbers, setup details, repetition. Each section has its own budget, given as [≈N words] after its heading: keep to it."""

TRIM_PROMPT = """WORD BUDGET: about {budget} words in total.

{sections}

---
Return a JSON object: {{"sections": [{{"heading": "<same heading, without the budget>", "level": 1 or 2, "text": "<the section, cut to its budget>"}}]}}"""


def _sections(raw: Any) -> list[dict[str, Any]]:
    out = []
    for s in raw if isinstance(raw, list) else []:
        if not isinstance(s, dict) or not str(s.get("heading") or "").strip():
            continue
        try:
            page = int(s.get("page") or 0)
        except (TypeError, ValueError):
            page = 0
        out.append({
            # The budget the prompt gave it, if the model kept it in the heading.
            "heading": re.sub(r"\s*\[≈?\s*\d+\s*words?\]\s*$", "", str(s["heading"])).strip(),
            "level": 2 if s.get("level") == 2 else 1,
            "page": max(0, page),
            "paragraphs": [str(x).strip() for x in (s.get("paragraphs") or []) if str(x).strip()],
            "text": str(s.get("text") or "").strip(),
        })
    return out


def section_budgets(sections: list[dict[str, Any]], total: int = TARGET) -> list[int]:
    """Words for each section: the setting-up ones share a fifth of the total
    (the abstract the most of them), the rest share what is left by how much
    the digest found in each. A heading with no text gets none."""
    back = is_background(sections)
    size = [len(" ".join(s["paragraphs"]).split()) for s in sections]
    out = [0] * len(sections)
    b_idx = [i for i, b in enumerate(back) if b and size[i]]
    c_idx = [i for i, b in enumerate(back) if not b and size[i]]
    b_total = int(total * BACKGROUND_SHARE) if c_idx else total
    # Inside a setting-up section, its subsections get nothing of their own:
    # related work is one sentence under its own heading.
    b_idx = [i for i in b_idx if sections[i]["level"] == 1]
    if b_idx:
        weight = {i: (2 if re.search("abstract|introduc", sections[i]["heading"], re.I) else 1) for i in b_idx}
        w = sum(weight.values())
        for i in b_idx:
            out[i] = max(15, round(b_total * weight[i] / w))
    rest = total - sum(out)
    c_size = sum(size[i] for i in c_idx) or 1
    for i in c_idx:
        out[i] = max(20, round(rest * size[i] / c_size))
    return out


def is_background(sections: list[dict[str, Any]]) -> list[bool]:
    """Which sections set the paper up rather than say what it did. A
    subsection is what its section is: "Text optimizers" under Related Work
    is related work, whatever it is called."""
    out, parent = [], False
    for s in sections:
        mine = bool(_BACKGROUND.search(s["heading"]))
        if s["level"] == 1:
            parent = mine
            out.append(mine)
        else:
            out.append(mine or parent)
    return out


_SENT = re.compile(r"(?<=[.!?])\s+(?=[A-Z*\"(])")


def fit(sections: list[dict[str, Any]], budgets: list[int]) -> list[dict[str, Any]]:
    """The last word on length, when the model has not kept to it: a section
    well over its budget keeps its first sentences — the ones that tie back
    to the story — up to the budget; one with no budget loses its text."""
    out = []
    for s, b in zip(sections, budgets + [0] * (len(sections) - len(budgets))):
        text = s["text"]
        n = len(text.split())
        if b == 0 and text:
            text = ""
        elif n > b * 1.3:
            keep, used = [], 0
            for sent in _SENT.split(text):
                w = len(sent.split())
                if keep and used + w > b * 1.1:
                    break
                keep.append(sent)
                used += w
            text = " ".join(keep)
        out.append({**s, "text": text})
    return out


def _digest_text(sections: list[dict[str, Any]], budgets: list[int] | None = None) -> str:
    def head(i: int, s: dict[str, Any]) -> str:
        tail = f" [≈{budgets[i]} words]" if budgets and budgets[i] else ""
        return ("## " if s["level"] == 1 else "### ") + s["heading"] + tail
    return "\n\n".join(head(i, s) + "\n" + " ".join(s["paragraphs"]) for i, s in enumerate(sections))


def _story_text(sections: list[dict[str, Any]], budgets: list[int]) -> str:
    by = {i: b for i, b in enumerate(budgets)}
    return "\n\n".join(("## " if s["level"] == 1 else "### ") + s["heading"]
                        + (f" [≈{by[i]} words]" if by.get(i) else "") + "\n" + s["text"]
                        for i, s in enumerate(sections))


def embolden(sections: list[dict[str, Any]], concepts: list[str]) -> list[dict[str, Any]]:
    """Every key concept in bold where it first appears, whether or not the
    model remembered to: the highlight is the point, so it is not left to it."""
    for name in sorted(concepts, key=len, reverse=True):
        if not name.strip():
            continue
        bold = re.compile(r"\*\*[^*]*" + re.escape(name) + r"[^*]*\*\*", re.I)
        if any(bold.search(s["text"]) for s in sections):
            continue
        plain = re.compile(r"(?<![\w*])(" + re.escape(name) + r")(?![\w*])", re.I)
        for s in sections:
            # Not inside a span that is already bold.
            parts = re.split(r"(\*\*[^*]+\*\*)", s["text"])
            done = False
            for i, part in enumerate(parts):
                if part.startswith("**") or not plain.search(part):
                    continue
                parts[i] = plain.sub(r"**\1**", part, count=1)
                done = True
                break
            if done:
                s["text"] = "".join(parts)
                break
    return sections


def generate(db: Session, paper: Paper, *, provider: str | None = None, model: str | None = None) -> dict[str, Any]:
    """Write the paper's fine read and keep it with the paper."""
    body = guide._body_for(paper)
    doc = guide.doc_prefix(paper, body)
    first, res1 = llm.complete_json(COMPRESS_PROMPT.format(doc=doc), system=COMPRESS_SYSTEM, provider=provider,
                                    task=TASK, model=model, max_tokens=8000, temperature=0.2, cache_prefix=doc)
    digest = _sections(first.get("sections"))
    if not digest:
        raise llm.LLMError("the model returned no sections for this paper")
    concepts = [str(c.get("name") if isinstance(c, dict) else c).strip() for c in (first.get("concepts") or [])]
    concepts = [c for c in concepts if c][:15]

    budgets = section_budgets(digest)
    text = _digest_text(digest, budgets)
    words = len(text.split())
    second, res2 = llm.complete_json(
        STORY_PROMPT.format(title=paper.title, concepts="\n".join(f"- {c}" for c in concepts),
                            n=words, digest=text, budget=TARGET, low=int(TARGET * 0.85), budget_hi=int(TARGET * 1.1)),
        system=STORY_SYSTEM, provider=provider, task=TASK, model=model, max_tokens=4000, temperature=0.3)
    story = _sections(second.get("sections"))
    # Over budget — the model often is — it is cut once more, section by
    # section to the same budgets, background first.
    if sum(len(x["text"].split()) for x in story) > TARGET * 1.2:
        cut, _ = llm.complete_json(
            TRIM_PROMPT.format(budget=TARGET, sections=_story_text(story, budgets)),
            system=TRIM_SYSTEM, provider=provider, task=TASK, model=model, max_tokens=4000, temperature=0.2)
        trimmed = _sections(cut.get("sections"))
        if trimmed and sum(len(x["text"].split()) for x in trimmed) < sum(len(x["text"].split()) for x in story):
            story = trimmed
    # The story keeps the digest's sections; where it lost one, or its
    # headings drifted, the digest's own version stands in.
    by_heading = {s["heading"].lower(): s for s in story}
    out = []
    for i, d in enumerate(digest):
        s = by_heading.get(d["heading"].lower()) or (story[i] if i < len(story) else None)
        text_i = (s or {}).get("text") or ("" if not d["paragraphs"] else " ".join(d["paragraphs"]))
        out.append({"heading": d["heading"], "level": d["level"], "page": d["page"], "text": text_i})
    out = fit(out, budgets)
    # A setting-up subsection left with nothing to say is not shown as an
    # empty heading: related work is one sentence under its own.
    back = is_background(digest)
    out = [x for i, x in enumerate(out) if x["text"] or not (back[i] and x["level"] == 2)]
    out = embolden(out, concepts)

    saved = {
        "sections": out,
        "concepts": concepts,
        "model": res2.model or res1.model,
        "words": sum(len(s["text"].split()) for s in out),
        "created_at": utcnow(),
    }
    meta = dict(paper.meta or {})
    meta["fine_read"] = saved
    paper.meta = meta
    db.commit()
    return saved


def stored(paper: Paper) -> dict[str, Any] | None:
    return (paper.meta or {}).get("fine_read") or None
