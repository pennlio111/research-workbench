"""What to read next, and why it is next.

The fastest reading is the reading you do not do. A library of 137 papers with
81 marks in it is not short of material, it is short of an *order* — and the one
thing the app never offered was an opinion about which paper, of the ones you
already own, bears on what you are trying to answer this week.

Three signals, and they are deliberately different in kind:

  matches   the paper's text against the question the project is actually on —
            its current state, its open questions, the ideas on the board. This
            is the only signal that knows what you are doing right now.
  cited by  how many papers you have already read point at this one. A work
            your own collection keeps citing is load-bearing whether or not it
            matches any particular query; this is the collection's opinion
            rather than the question's.
  cost      pages. Between two papers that answer the question, the shorter one
            answers it sooner. Never a reason to rank a paper up, only a
            tie-break — a survey is long because it covers more.

The `why` line is not decoration. A queue that cannot say why a paper is at the
top is one you will scroll past, because you have no way to tell its judgement
from a shuffle.
"""

from __future__ import annotations

import math
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy import text as sql_text
from sqlalchemy.orm import Session

from ..models import Analysis, Idea, Paper, PaperLink, Project, ProjectPaper, TNode
from . import search

_WORD = re.compile(r"[a-z][a-z0-9\-]{3,}")

# Words that are in every research project's description of itself and therefore
# separate nothing. Kept short on purpose: an aggressive list throws away the
# domain terms that are the whole signal.
_STOP = {
    "this", "that", "with", "from", "have", "been", "were", "which", "their", "there",
    "would", "could", "should", "about", "where", "when", "what", "than", "then", "them",
    "these", "those", "into", "over", "under", "more", "most", "other", "such", "some",
    "also", "only", "very", "much", "many", "well", "still", "does", "using", "used",
    "make", "makes", "made", "work", "works", "paper", "papers", "project", "research",
    "study", "studies", "approach", "method", "methods", "result", "results", "show",
    "shows", "shown", "found", "need", "needs", "want", "like", "next", "first", "last",
    "current", "state", "step", "steps", "thing", "things", "here", "know", "look",
}


def situation(db: Session, project_id: str) -> dict[str, Any]:
    """What this project is currently trying to answer, in its own words.

    Assembled from the live state node, the most recent trajectory entries, the
    open ideas, and the open questions the parsed papers left behind — which is
    the same material the dashboard reads, used for a different purpose.
    """
    parts: list[tuple[str, float]] = []  # (text, weight)
    project = db.get(Project, project_id) if project_id else None
    if project is None:
        return {"text": "", "terms": [], "sources": []}

    sources: list[str] = []
    if project.description:
        parts.append((project.description, 1.0))
        sources.append("project description")

    nodes = db.scalars(
        select(TNode).where(TNode.project_id == project_id)
    ).all()
    by_node = {n.node_id: n for n in nodes}
    live = by_node.get(project.current_state or "")
    if live is not None:
        # The state you are standing on is the strongest statement of what the
        # project needs next, so it counts for more than its length suggests.
        parts.append((f"{live.title}\n{live.summary}", 3.0))
        sources.append("current state")

    recent = sorted(nodes, key=lambda n: n.created_at, reverse=True)[:8]
    for n in recent:
        if n is not live:
            parts.append((f"{n.title}\n{n.summary}", 1.0))
    if recent:
        sources.append(f"{len(recent)} recent steps")

    ideas = db.scalars(
        select(Idea).where(Idea.project_id == project_id,
                           Idea.status.in_(["seed", "exploring"]))
    ).all()
    for i in ideas[:10]:
        parts.append((f"{i.title}\n{i.hypothesis}\n{i.body}", 2.0))
    if ideas:
        sources.append(f"{len(ideas)} open ideas")

    # The open questions your own read papers left behind are the project's
    # unfinished business stated in the field's vocabulary rather than yours.
    pids = [r.paper_id for r in db.scalars(
        select(ProjectPaper).where(ProjectPaper.project_id == project_id)).all()]
    if pids:
        for a in db.scalars(select(Analysis).where(Analysis.paper_id.in_(pids))).all():
            for q in (a.open_questions or [])[:3]:
                parts.append((str(q), 1.5))
        sources.append("open questions from what you have read")

    weighted: dict[str, float] = {}
    for txt, w in parts:
        for word in _WORD.findall((txt or "").lower()):
            if word not in _STOP:
                weighted[word] = weighted.get(word, 0.0) + w
    ranked = sorted(weighted.items(), key=lambda kv: -kv[1])[:40]
    return {"text": "\n".join(t for t, _ in parts),
            "terms": [t for t, _ in ranked],
            "weights": dict(ranked),
            "sources": sources}


def _papers_matching(db: Session, term: str, *, project_id: str = "") -> set[str]:
    """Which papers contain this term at all — the set, not the tally."""
    expr = search.fts_expr(term, mode="any")
    if not expr:
        return set()
    scope_sql, args = ("", {})
    if project_id:
        scope_sql = " AND f.paper_id IN (SELECT paper_id FROM project_papers WHERE project_id = :prj)"
        args = {"prj": project_id}
    rows = db.execute(sql_text(
        f"SELECT DISTINCT f.paper_id FROM corpus_fts f "
        f"WHERE corpus_fts MATCH :q{scope_sql}"), {"q": expr, **args}).all()
    return {r[0] for r in rows}


def _read_state(paper: Paper) -> bool:
    """Has this paper actually been read, as opposed to processed?

    A machine parse is not reading. The question is whether *you* have been
    through it — a status you set, or marks you made.
    """
    if paper.status == "read":
        return True
    return any(a.origin == "human" for a in paper.annotations)


def next_up(db: Session, *, project_id: str = "", limit: int = 8,
            include_read: bool = False) -> dict[str, Any]:
    """The papers you own that most bear on where the project is now."""
    sit = situation(db, project_id)
    scope_ids = [r.paper_id for r in db.scalars(
        select(ProjectPaper).where(ProjectPaper.project_id == project_id)).all()] \
        if project_id else None

    stmt = select(Paper)
    if scope_ids is not None:
        if not scope_ids:
            return {"queue": [], "terms": [], "sources": sit["sources"],
                    "reason": "this project has no papers filed to it yet"}
        stmt = stmt.where(Paper.id.in_(scope_ids))
    papers = db.scalars(stmt).all()

    read = {p.id for p in papers if _read_state(p)}
    pool = papers if include_read else [p for p in papers if p.id not in read]
    if not pool:
        return {"queue": [], "terms": sit["terms"][:8], "sources": sit["sources"],
                "reason": "everything in scope has been read"}
    pool_ids = {p.id for p in pool}

    # --- signal 1: does it bear on the question the project is on -----------
    # Scored per paper per term, never per hit: counting hit rows ranks by
    # length, and a 90-page survey then wins every query in the library whether
    # or not it is about the question.
    #
    # Each term is weighted by how *rare* it is across the library, which is the
    # part that makes this work at all. A project describes itself in words like
    # "better" and "performance" as much as in words like "calibration"; the
    # first kind matches almost every paper and therefore separates nothing, and
    # no hand-written stop list is ever going to catch all of them. Rarity
    # catches them automatically, and adapts to a library about anything.
    matched: dict[str, float] = {}
    hit_terms: dict[str, set[str]] = {}
    weights = sit.get("weights") or {}
    n_pool = len(pool)
    for term in sit["terms"]:
        hits = _papers_matching(db, term, project_id=project_id)
        hits &= pool_ids
        df = len(hits)
        if df == 0 or df > n_pool * 0.4:
            continue  # in nothing, or in almost everything: no information either way
        idf = math.log(n_pool / df)
        gain = idf * math.log1p(weights.get(term, 1.0))
        for pid in hits:
            matched[pid] = matched.get(pid, 0.0) + gain
            hit_terms.setdefault(pid, set()).add(term)

    # --- signal 2: what your read papers keep pointing at --------------------
    cited_by_read: dict[str, int] = {}
    for link in db.scalars(select(PaperLink)).all():
        if link.src_paper_id in pool_ids and link.dst_paper_id in read:
            cited_by_read[link.src_paper_id] = cited_by_read.get(link.src_paper_id, 0) + 1

    # --- signal 3: cost ------------------------------------------------------
    def cost_penalty(p: Paper) -> float:
        n = p.page_count or 0
        if n <= 0:
            return 0.0
        return min(1.2, max(0.0, (n - 12) / 30.0))

    manual = {r.paper_id: r.relevance for r in db.scalars(
        select(ProjectPaper).where(ProjectPaper.project_id == project_id)).all()} \
        if project_id else {}

    scored = []
    for p in pool:
        m = matched.get(p.id, 0.0)
        c = cited_by_read.get(p.id, 0)
        rel = manual.get(p.id, 0)
        score = m + c * 1.5 + max(0, rel) * 1.2 - cost_penalty(p)
        if score <= 0:
            continue
        # Ordered by how much each term actually moved this paper up, so the
        # "why" line names the reason rather than the alphabet.
        terms = sorted(hit_terms.get(p.id, set()),
                       key=lambda t: -weights.get(t, 0.0))[:4]
        why = []
        if c:
            why.append(f"cited by {c} paper{'s' if c != 1 else ''} you have read")
        if terms:
            why.append("matches " + ", ".join(f"“{t}”" for t in terms))
        if rel > 0:
            why.append("you marked it core")
        if not why:
            continue
        scored.append({
            "paper_id": p.id,
            "title": p.title,
            "author_line": p.short_authors(),
            "year": p.year,
            "venue": p.venue,
            "pages": p.page_count or 0,
            "has_pdf": bool(p.pdf_path),
            "status": p.status,
            "guided": bool(((p.meta or {}).get("guide") or {}).get("beacons")),
            "score": round(score, 2),
            "matched_terms": terms,
            "cited_by_read": c,
            "why": " · ".join(why),
        })
    scored.sort(key=lambda r: (-r["score"], r["pages"] or 999))
    return {
        "queue": scored[:limit],
        "terms": sit["terms"][:8],
        "sources": sit["sources"],
        "unread": len(pool),
        "reason": "" if scored else
                  "nothing in the unread pile connects to where the project is — "
                  "the queue ranks what you own, so this usually means it is time to go and find more",
    }
