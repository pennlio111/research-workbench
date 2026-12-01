"""Ideas: keeping all of the words, and all of the dates."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Idea, IdeaEntry, TNode

#: As much as reads as a heading. Anything longer is a paragraph.
TITLE_MAX = 140


def fit(title: str, body: str = "") -> tuple[str, str]:
    """A heading that reads as one, and a body that loses nothing.

    An idea typed as one long line has no title in it. Every writer used to cut
    the line at some length and drop the rest, which threw away the half of the
    sentence that held the idea. Now a short heading is taken from the front and
    the whole line is kept, verbatim, at the top of the body.
    """
    title, body = " ".join(title.split()), body.strip()
    if len(title) <= TITLE_MAX:
        return title, body

    head = title[:TITLE_MAX]
    # A whole sentence if one ends soon enough, else the last whole word.
    stops = [head.rfind(s) for s in (". ", "? ", "! ")]
    if max(stops) >= 20:
        short = head[:max(stops) + 1]
    else:
        short = (head.rsplit(" ", 1)[0] if " " in head else head).rstrip(" ,;:-") + "…"
    return short, f"{title}\n\n{body}".strip()


def trace(db: Session, idea: Idea) -> list[dict[str, Any]]:
    """The idea's life in order, oldest first.

    What was recorded about it, plus the two things that happen to it somewhere
    else: an idea branched off it, and a result on the trajectory. Those already
    have a home and a date, so they are read from there rather than copied.
    """
    out = [e.to_dict() for e in db.scalars(
        select(IdeaEntry).where(IdeaEntry.idea_id == idea.id).order_by(IdeaEntry.id)).all()]

    for c in db.scalars(select(Idea).where(Idea.parent_id == idea.id)).all():
        out.append({"id": c.id, "at": c.created_at, "kind": "branched", "text": c.title,
                    "changes": {}, "inferred": False, "ref": c.id})

    if idea.promoted_node:
        for o in db.scalars(select(TNode).where(
                TNode.project_id == idea.project_id, TNode.kind == "observation",
                TNode.parent == idea.promoted_node)).all():
            out.append({"id": o.id, "at": o.created_at, "kind": "observed", "text": o.title,
                        "changes": {}, "inferred": False, "ref": o.node_id,
                        "status": o.status})

    out.sort(key=lambda e: e["at"])  # stable, so same-second entries keep their order
    return out


def board_trace(db: Session, idea_ids: list[str]) -> dict[str, dict[str, Any]]:
    """What a card needs of the trace, for a whole board in one query."""
    out: dict[str, dict[str, Any]] = {
        i: {"notes": [], "status_at": "", "entries": 0} for i in idea_ids}
    for e in db.scalars(select(IdeaEntry).where(IdeaEntry.idea_id.in_(idea_ids))
                        .order_by(IdeaEntry.id)).all():
        row = out[e.idea_id]
        row["entries"] += 1
        if e.kind == "note":
            row["notes"].append({"at": e.at, "text": e.text})
        elif e.kind == "status" and "status" in (e.changes or {}):
            row["status_at"] = e.at
    return out


def backfill(db: Session) -> int:
    """Give ideas older than the trace the dates that were still known.

    When it was written down, always. When it was committed, if the trajectory
    still has the node. Where it stands now, as of its last touch. Marked as
    inferred, and idempotent: an idea with any entry is left alone.
    """
    have = set(db.scalars(select(IdeaEntry.idea_id).distinct()).all())
    made = 0
    for i in db.scalars(select(Idea)).all():
        if i.id in have:
            continue
        db.add(IdeaEntry(idea_id=i.id, at=i.created_at, kind="captured", inferred=1))
        made += 1
        if i.status == "seed":
            continue
        node = db.scalar(select(TNode).where(
            TNode.project_id == i.project_id,
            TNode.node_id == i.promoted_node)) if i.promoted_node else None
        changes = {"status": {"from": "", "to": i.status}}
        if i.promoted_node:
            changes["promoted_node"] = {"from": "", "to": i.promoted_node}
        db.add(IdeaEntry(idea_id=i.id, kind="status", inferred=1, changes=changes,
                         at=node.created_at if node is not None else i.updated_at))
    db.commit()
    return made


# --------------------------------------------------------------------------
# an intuition and the words that gave it
# --------------------------------------------------------------------------

IDEA_TAG = "idea"
IDEA_COLOR = "orange"  # the Studio's intuition sticky


def link_mark(mark, idea: Idea, project_key: str) -> None:
    """Make the passage say it became an idea, and the idea point at the passage."""
    tags = [t for t in (mark.tags or []) if isinstance(t, str)]
    if IDEA_TAG not in tags:
        mark.tags = tags + [IDEA_TAG]
    refs = [r for r in (mark.refs or []) if isinstance(r, dict) and r.get("idea_id") != idea.id]
    mark.refs = refs + [{"title": idea.title, "paper_id": "", "idea_id": idea.id, "project_key": project_key}]
    idea.origin_ref = mark.id


UNSENT = "unsent:"


def _worked_on(db: Session, idea: Idea) -> bool:
    """Whether you have done anything with an idea beyond sending it."""
    if idea.status != "seed" or idea.promoted_node or idea.parent_id:
        return True
    if any((getattr(idea, f, "") or "").strip() for f in ("hypothesis", "problem", "method", "expected_signal",
                                                          "rationale", "risk")):
        return True
    return db.scalar(select(Idea.id).where(Idea.parent_id == idea.id)) is not None


def unsend(db: Session, mark_id: str) -> dict[str, int]:
    """The passage stopped being an idea — its mark deleted, or 💡 taken off it.

    What was only sent goes back: removed from Studio. An idea you have worked
    on since (moved past seed, written its hypothesis, built on it) is yours
    now, not the passage's: it stays in the idea bank, no longer tied to the
    mark and no longer in the pantry as something sent from reading."""
    removed = kept = 0
    for idea in db.scalars(select(Idea).where(Idea.origin == "reading", Idea.origin_ref == mark_id)).all():
        if _worked_on(db, idea):
            idea.origin_ref = UNSENT + mark_id
            kept += 1
        else:
            db.delete(idea)
            removed += 1
    return {"removed": removed, "kept": kept}


def unsend_orphans(db: Session) -> dict[str, int]:
    """Ideas sent from marks that no longer exist (deleted before un-sending
    was a thing): the same as if the mark were deleted now."""
    from ..models import Annotation

    out = {"removed": 0, "kept": 0}
    for idea in db.scalars(select(Idea).where(Idea.origin == "reading", Idea.origin_ref.like("ann_%"))).all():
        if db.get(Annotation, idea.origin_ref) is None:
            r = unsend(db, idea.origin_ref)
            out["removed"] += r["removed"]
            out["kept"] += r["kept"]
    db.commit()
    return out


def place_passage(db: Session, paper, quote: str, page: int):
    """Highlight the passage an intuition came from, when only its words were sent."""
    from ..models import Annotation
    from . import ingest, pdf

    path = ingest.pdf_abs_path(paper)
    if path is None or not (quote or "").strip():
        return None
    words = " ".join(quote.replace("…", " ").split())
    pages = tuple(p for p in (page, page - 1, page + 1) if p >= 0)
    try:
        found = pdf.locate_phrase(path, words, pages=pages, min_tokens=4)
    except Exception:
        found = None
    if not found or not found["rects"]:
        return None
    mark = Annotation(paper_id=paper.id, page=found["page"], kind="highlight", rects=found["rects"],
                      color=IDEA_COLOR, quote=quote[:2000], origin="human")
    db.add(mark)
    db.flush()
    return mark


def mark_sent_passages(db: Session, paper) -> int:
    """Intuitions sent from this paper before they left a highlight behind.

    Sent as bare words, they are found on the page they came from and marked
    now, once; the idea then points at the mark like any sent since.
    """
    from ..models import Project

    ideas = db.scalars(select(Idea).where(Idea.origin == "reading")).all()
    mine = [i for i in ideas if paper.id in (i.source_paper_ids or [])
            and (i.origin_ref or "").startswith(f"{paper.id}#p")]
    made = 0
    for idea in mine:
        try:
            page = int(idea.origin_ref.split("#p", 1)[1]) - 1
        except ValueError:
            continue
        quote = (idea.starts_from or idea.title or "").strip()
        mark = place_passage(db, paper, quote, page)
        if mark is None:
            idea.origin_ref = f"{idea.origin_ref}#unplaced"  # looked once; not again
            continue
        project = db.get(Project, idea.project_id)
        link_mark(mark, idea, project.key if project else "")
        made += 1
    if mine:
        db.commit()
    return made
