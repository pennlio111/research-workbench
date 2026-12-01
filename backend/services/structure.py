"""The shape of a paper: six parts, the same everywhere in the app.

Every place that takes a paper apart — the AI read in the reader, the cards in
the Studio, the review axes, an idea being cooked, and the papers map when it
says what two papers share and where they part — uses these six parts, in this
order, under these names:

    motivation   why anyone should care: the gap, cost or failure before this
    hypothesis   what the authors bet is true, stated so it could come out false
    problem      the exact formulation: inputs, outputs, objective, assumptions
    method       what was actually done: the mechanism
    result       what came out of it, with the numbers that carry it
    limitation   where it breaks, what it does not cover, what is conceded

One vocabulary is what lets the pieces meet: a card's "method" brick, a review
turn "on method", and a map line saying "same problem, different method" all
point at the same joint of the same argument. Older words that meant one of
these — the survey's "approach", the review's "solution", the Studio's
"findings", the parse's prior state / action / observation — are read as their
part here, so nothing already stored is lost.
"""

from __future__ import annotations

from typing import Any

PARTS: list[tuple[str, str, str]] = [
    ("motivation", "Motivation", "Why it matters: the gap, cost or failure before this work."),
    ("hypothesis", "Hypothesis", "What the authors bet is true — a claim that could come out false."),
    ("problem", "Problem formulation", "The exact setting: inputs, outputs, objective, assumptions."),
    ("method", "Method", "What was actually done: the mechanism."),
    ("result", "Results", "What came out of it, with the numbers that carry it."),
    ("limitation", "Limitations", "Where it breaks, what it does not cover, what is conceded."),
]
KEYS = [k for k, _, _ in PARTS]
LABEL = {k: label for k, label, _ in PARTS}

# Older or neighbouring words for the same parts.
ALIAS = {
    "approach": "method", "solution": "method", "methods": "method",
    "comparison": "result", "results": "result", "findings": "result", "observation": "result",
    "pattern": "hypothesis", "goal": "hypothesis", "bet": "hypothesis",
    "formulation": "problem",
    "limitations": "limitation", "conclusion": "limitation", "risk": "limitation",
}


def part_key(word: str) -> str:
    """A role, axis or field name as one of the six keys, or "" if it is none."""
    w = (word or "").strip().lower()
    w = ALIAS.get(w, w)
    return w if w in LABEL else ""


def _empty() -> dict[str, dict[str, Any]]:
    return {k: {"key": k, "label": LABEL[k], "headline": "", "points": [], "where": "", "source": ""} for k in KEYS}


def _read_marks(paper: Any) -> list[Any]:
    """The AI read's marks on a paper that name a part, first page first."""
    from sqlalchemy import select
    from sqlalchemy.orm import object_session

    from ..models import Annotation

    db = object_session(paper) if paper is not None else None
    if db is None or not getattr(paper, "id", None):
        return []
    return list(db.scalars(select(Annotation).where(
        Annotation.paper_id == paper.id, Annotation.origin == "ai", Annotation.role != "")
        .order_by(Annotation.page, Annotation.seq)).all())


def parts_of(paper: Any, analysis: Any = None) -> list[dict[str, Any]]:
    """The paper's six parts, in order, each filled from the best source it has.

    The AI read's skeleton first: it is the read of the whole paper, each part
    anchored to where it is shown. The parse fills whatever the read left
    empty — a paper read before hypotheses were always asked for still gets its
    method and results from the parse rather than a blank. A part neither
    source says anything about stays empty rather than being made up.
    """
    out = _empty()
    guide = ((getattr(paper, "meta", None) or {}).get("guide") or {})
    for item in guide.get("skeleton") or []:
        if not isinstance(item, dict):
            continue
        k = part_key(item.get("role", ""))
        if not k or out[k]["headline"]:
            continue
        out[k].update(
            headline=str(item.get("headline") or ""),
            points=[str(x) for x in (item.get("points") or []) if x][:4],
            where=str(item.get("where") or ""),
            source="read",
        )
    # The read also marks passages by part (its beacons). A part its skeleton
    # left out — often the hypothesis — is filled from the passage it marked
    # as that part, so a part the read did find is not shown as missing.
    if any(not out[k]["headline"] for k in KEYS):
        for m in _read_marks(paper):
            k = part_key(m.role or "")
            if not k or out[k]["headline"]:
                continue
            out[k].update(headline=" ".join((m.comment or m.quote or "").split()),
                          points=[" ".join(m.quote.split())] if m.comment and m.quote else [],
                          where=f"p. {m.page + 1}" if isinstance(m.page, int) else "", source="read")
    if analysis is not None:
        a = analysis
        fallback = {
            "motivation": (a.prior_state or "", []),
            "problem": (a.problem or "", []),
            "method": (a.action or "", list(a.methods or [])[:4]),
            "result": (a.observation or a.key_advance or "",
                       [a.key_advance] if a.key_advance and a.observation and a.key_advance != a.observation else []),
            "limitation": ((a.limitations or [""])[0] or "", list(a.limitations or [])[1:4]),
        }
        for k, (headline, points) in fallback.items():
            if not out[k]["headline"] and headline:
                out[k].update(headline=headline, points=[p for p in points if p], source="parse")
    return [out[k] for k in KEYS]


def part_texts(paper: Any, analysis: Any = None) -> dict[str, str]:
    """Each part as one run of text, for comparing papers part by part."""
    return {p["key"]: " ".join([p["headline"], *p["points"]]).strip() for p in parts_of(paper, analysis)}


def brief(paper: Any, analysis: Any = None, width: int = 220) -> str:
    """The six parts as labelled lines, for handing a paper to a model."""
    lines = []
    for p in parts_of(paper, analysis):
        text = " ".join([p["headline"], *p["points"]]).strip()
        if text:
            lines.append(f"{p['label']}: {text[:width]}")
    return "\n".join(lines)
