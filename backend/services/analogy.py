"""Ideas as analogies.

Hofstadter and Sander's *Analogy as the Core of Cognition* (also Hofstadter,
"Analogy as the Core of Cognition", 2001) argues that thinking is mostly seeing
one situation as another: you grasp the *essence* of a situation (its
conceptual skeleton, stripped of surface detail), recognise the same essence
somewhere else, and carry what you know across a set of *correspondences* —
with some things *slipping* because they do not fit the new place.

A research idea drawn from a paper is exactly that move, so each one keeps its
trace in those terms: which paper is the source, what the shared essence is,
what corresponds to what between the paper's situation and the project's, and
what slips. Written down, the analogy can be checked — a good one has a real
shared essence and few slippages; a weak one only shares vocabulary.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy.orm import Session

from ..models import Idea, Paper, Project
from . import ingest, matching
from .llm import complete_json

MOVES = ("transfer", "combine", "invert", "extend")

# Asked of the model with every idea, and on its own for ideas made before.
SPEC = """"analogy": how the idea was reached, as an analogy (Hofstadter: seeing the
  essence of one situation in another, carrying it across, and noting what slips).
  {
    "move":    "transfer" (same essence, new setting) | "combine" (two sources'
               essences joined) | "invert" (the opposite of what a source did) |
               "extend" (a source's essence pushed past where it stopped),
    "sources": [{"title": "the paper's title exactly as given",
                 "situation": "what it did, in its own setting. Max 18 words."}]
               — 1 or 2 papers, the ones the idea is really borrowed from,
    "essence": "the conceptual skeleton both situations share, with no domain words.
               Max 16 words. If you cannot say it without the paper's jargon, the
               analogy is surface-deep: say so in slips.",
    "target":  "the project's situation the essence is carried into. Max 18 words.",
    "mapping": [{"from": "a part of the source situation, max 5 words",
                 "to": "what plays that part in the project, max 5 words"}]
               — 2–4 pairs, the correspondences that make the analogy work,
    "slips":   "what does NOT carry over and has to change, and why it might break
               the analogy. Max 25 words."
  }"""

SYSTEM = (
    "You trace research ideas back to the analogy behind them, in the sense of Hofstadter's "
    "'Analogy as the Core of Cognition': what a paper did is seen as a pattern, the pattern is "
    "recognised in the reader's project, and what corresponds to what is spelled out. You are "
    "precise about the shared essence and honest when an analogy is only skin-deep."
)


def _words(x: Any, limit: int) -> str:
    return " ".join(str(x or "").split())[:limit]


def match_paper(title: str, papers: list[Paper]) -> Paper | None:
    """A source named by the model, matched to one of the papers it was shown."""
    name = re.sub(r"\s*\(\d{4}\)\s*$", "", title or "").strip()
    if not name:
        return None
    best, best_s = None, 0.0
    for p in papers:
        head = (p.title or "").split(":")[0].strip().lower()
        sc = 1.0 if head and head == name.lower() else matching.score(name, p.title or "")
        if sc > best_s:
            best, best_s = p, sc
    return best if best_s >= 0.6 else None


def clean(raw: Any, papers: list[Paper]) -> dict[str, Any]:
    """The analogy, held to shape, with each source tied to a paper where it can be."""
    if not isinstance(raw, dict):
        return {}
    sources = []
    for s in (raw.get("sources") or [])[:2]:
        if isinstance(s, str):
            s = {"title": s}
        if not isinstance(s, dict):
            continue
        title = _words(s.get("title"), 300)
        if not title:
            continue
        p = match_paper(title, papers)
        sources.append({"title": p.title if p else title, "paper_id": p.id if p else "",
                        "situation": _words(s.get("situation"), 220)})
    mapping = []
    for m in (raw.get("mapping") or [])[:4]:
        if isinstance(m, dict) and _words(m.get("from"), 80) and _words(m.get("to"), 80):
            mapping.append({"from": _words(m.get("from"), 80), "to": _words(m.get("to"), 80)})
    essence = _words(raw.get("essence"), 220)
    if not (sources and essence):
        return {}
    move = str(raw.get("move") or "").strip().lower()
    return {
        "move": move if move in MOVES else "transfer",
        "sources": sources,
        "essence": essence,
        "target": _words(raw.get("target"), 220),
        "mapping": mapping,
        "slips": _words(raw.get("slips"), 300),
    }


def source_ids(analogy: dict[str, Any]) -> list[str]:
    return [s["paper_id"] for s in analogy.get("sources") or [] if s.get("paper_id")]


def trace(db: Session, idea: Idea, *, provider: str | None = None) -> dict[str, Any]:
    """Work out the analogy behind an idea made before ideas carried one."""
    papers = (
        list(db.query(Paper).filter(Paper.id.in_(idea.source_paper_ids)).all())
        if idea.source_paper_ids else []
    )
    if not papers:
        raise ValueError("this idea is not attached to any paper, so there is no source to trace")
    project = db.get(Project, idea.project_id)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    listed = []
    for p in papers:
        tldr = ((p.meta or {}).get("guide") or {}).get("one_line") or ""
        adv = analyses[p.id].key_advance if p.id in analyses else ""
        listed.append(f"- {p.title} ({p.year or 'n.d.'})\n  {tldr or adv or (p.abstract or '')[:300]}")
    idea_text = "\n".join(f"{k}: {v}" for k, v in [
        ("Title", idea.title), ("Notes", idea.body), ("Starts from", idea.starts_from),
        ("Motivation", idea.rationale), ("Hypothesis", idea.hypothesis),
        ("Problem formulation", idea.problem or ""), ("Method", idea.method),
        ("Expected results", idea.expected_signal), ("Limitations / risk", idea.risk)] if v)
    prompt = f"""PROJECT: {project.name if project else ''}
{(project.description or '') if project else ''}

THE PAPERS THE IDEA WAS DRAWN FROM
{chr(10).join(listed)}

THE IDEA
{idea_text}

---

Return a JSON object with one key:

{SPEC}

Name as sources only the papers above the idea really borrows from."""
    data, _res = complete_json(prompt, system=SYSTEM, provider=provider, task="brainstorm",
                               temperature=0.3, max_tokens=1200)
    out = clean(data.get("analogy") or data, papers)
    if not out:
        raise ValueError("the model could not trace an analogy for this idea")
    idea.analogy = out
    db.commit()
    return out
