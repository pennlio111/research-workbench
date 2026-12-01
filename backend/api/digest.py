"""The journey view of a project — or, naming none, of the whole portfolio.

Service-design framing, applied literally. A researcher's arc has stages —
capture something, digest it, connect it to what they know, decide what to do,
log what happened, and later revisit and reconstruct why. Each stage has its own
friction, and the app's job is to show where the reader currently is and what the
single most useful next move would be.

Two other ideas from the same place shape this endpoint:

  - The line of visibility. Parsing, linking and clustering are back-stage. The
    reader should see *evidence* that the work happened, not have to drive each
    step. `since` is that evidence.
  - The revisit is a moment of truth. Coming back after two weeks and being able
    to reconstruct what happened is the thing a research log usually fails at,
    so it gets first-class support rather than being left to memory.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import (
    Discussion, Idea, Job, PaperLink, Project, ProjectPaper, TNode,
)
from ..services import ingest, repo_sync

router = APIRouter(tags=["digest"])


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _ago(stamp: str) -> float:
    """Days since an ISO stamp; large number when unknown."""
    if not stamp:
        return 9999.0
    try:
        t = datetime.fromisoformat(stamp)
    except ValueError:
        return 9999.0
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - t).total_seconds() / 86400.0


@router.get("/digest")
def digest(project: str = "", since_days: float = 7.0, db: Session = Depends(get_db)) -> dict[str, Any]:
    if project:
        repo_sync.refresh(project)
    proj = db.get(Project, project) if project else None
    papers = ingest.project_papers(db, project or None)
    paper_ids = {p.id for p in papers}
    analyses = ingest.analyses_for(db, list(paper_ids))

    # Naming no project asks about the whole portfolio: every paper, and every
    # project's log and ideas together. The log and ideas used to come back
    # empty instead — harmless while nothing asked, and wrong the moment the
    # portfolio page did: "no open ideas, nothing logged" above a table of
    # projects that have both.
    node_q = select(TNode).where(TNode.kind != "registry").order_by(TNode.created_at)
    idea_q = select(Idea)
    if project:
        node_q = node_q.where(TNode.project_id == project)
        idea_q = idea_q.where(Idea.project_id == project)
    nodes = db.scalars(node_q).all()
    ideas = db.scalars(idea_q).all()
    links = [l for l in db.scalars(select(PaperLink)).all() if l.dst_paper_id in paper_ids]
    connected = {l.src_paper_id for l in links if l.src_paper_id} | {l.dst_paper_id for l in links}

    unparsed = [p for p in papers if p.id not in analyses]
    # A paper with a PDF and no guided read is the largest pile of unrealised
    # value in the app: the parse is what draws the maps, but the guide is what
    # makes the paper cheap to actually read.
    unguided = [p for p in papers
                if p.pdf_path and not ((p.meta or {}).get("guide") or {}).get("beacons")]
    unread = [p for p in papers if p.status == "unread"]
    no_pdf = [p for p in papers if not p.pdf_path]
    orphans = [p for p in papers if p.id not in connected]
    open_ideas = [i for i in ideas if i.status in ("seed", "exploring")]
    ghosts = [l for l in links if not l.src_paper_id and l.src_title]

    last_node = nodes[-1] if nodes else None
    days_since_step = _ago(last_node.created_at) if last_node else 9999.0

    # ---- what happened while you were away -------------------------------
    cutoff = _iso(datetime.now(timezone.utc) - timedelta(days=since_days))
    recent_jobs = db.scalars(
        select(Job).where(Job.finished_at > cutoff, Job.status == "done")
        .order_by(Job.finished_at.desc()).limit(12)
    ).all()
    try:
        from ..services import queue as queue_svc

        up_next = queue_svc.next_up(db, project_id=project, limit=5)
    except Exception:
        up_next = {"queue": [], "terms": [], "sources": []}

    since = {
        "papers_added": sum(1 for p in papers if p.added_at > cutoff),
        "papers_parsed": sum(1 for a in analyses.values() if a.created_at > cutoff),
        "steps_logged": sum(1 for n in nodes if n.kind == "action" and n.created_at > cutoff),
        "ideas_captured": sum(1 for i in ideas if i.created_at > cutoff),
        "jobs": [{"kind": j.kind, "label": j.label, "detail": j.detail} for j in recent_jobs],
        "window_days": since_days,
    }

    # ---- the stages ------------------------------------------------------
    stages = [
        {
            "key": "capture",
            "label": "Capture",
            "blurb": "Get it in the door — a paper, a link, a half-formed idea.",
            "metric": len(papers),
            "metric_label": "papers",
            "attention": 0,
        },
        {
            "key": "digest",
            "label": "Digest",
            "blurb": "Turn raw material into something you can reason over.",
            "metric": sum(1 for p in papers
                          if ((p.meta or {}).get("guide") or {}).get("beacons")),
            "metric_label": "read",
            "attention": len(unguided),
            "attention_label": "not read yet",
        },
        {
            "key": "connect",
            "label": "Connect",
            "blurb": "See how it relates to what you already know.",
            "metric": len(links),
            "metric_label": "advance edges",
            "attention": len(orphans),
            "attention_label": "unattached",
        },
        {
            "key": "decide",
            "label": "Decide",
            "blurb": "Choose the next move, and know why it is the next move.",
            "metric": len(open_ideas),
            "metric_label": "open ideas",
            "attention": sum(1 for i in open_ideas if _ago(i.updated_at) > 14),
            "attention_label": "gone quiet",
        },
        {
            "key": "log",
            "label": "Log",
            "blurb": "Record what you actually did, including the dead ends.",
            "metric": sum(1 for n in nodes if n.kind == "action"),
            "metric_label": "steps",
            "attention": 1 if days_since_step > 7 and nodes else 0,
            "attention_label": "no step logged lately",
        },
    ]

    # ---- the single most useful next move --------------------------------
    # Ordered by what unblocks the most downstream value, not by stage order.
    #
    # A nudge that can be handed to a model carries the job that does it, so the
    # reader can either go and do it themselves or delegate it and walk away.
    # `uses_model` decides whether they are offered a choice of model at all —
    # moving finished actions onto the board is bookkeeping, not thinking.
    nudges: list[dict[str, Any]] = []
    if not papers:
        nudges.append({
            "stage": "capture", "route": "/library", "action": "add_papers",
            "text": "Add the first paper — an arXiv id or a DOI is enough.",
            "why": "Everything else keys off the library.",
        })
    if unparsed:
        nudges.append({
            "stage": "digest", "route": "/library", "action": "parse_missing",
            "text": f"Read {len(unparsed)} paper{'s' if len(unparsed) != 1 else ''} into advance records.",
            "why": "Parsing is what draws the lineage map and sharpens the clusters.",
            "job": {
                "kind": "parse_missing",
                "label": f"read {len(unparsed)} papers",
                "payload": {"project_id": project, "limit": len(unparsed)},
                # The fan-out job finishes in a second; the reading it sets off
                # does not. Both count as "still working".
                "tracks": ["parse_paper"],
                "uses_model": True,
                "verb": "Read them",
                "estimate": f"{len(unparsed)} model call{'s' if len(unparsed) != 1 else ''}",
            },
        })
    if unguided:
        nudges.append({
            "stage": "digest", "route": "/library", "action": "",
            "text": f"Read {len(unguided)} paper{'s' if len(unguided) != 1 else ''} properly — "
                    f"story, route and beacons.",
            "why": "This is the half-hour-to-five-minutes one. A parse draws the maps; "
                   "the guided read is what makes the paper itself quick.",
            "job": {
                "kind": "guide_missing",
                "label": f"read {len(unguided)} papers",
                "payload": {"project_id": project, "limit": len(unguided)},
                "tracks": ["guide"],
                "uses_model": True,
                "verb": "Read them",
                "estimate": f"{len(unguided) * 2} model call{'s' if len(unguided) != 1 else ''}",
            },
        })
    if len(papers) >= 3 and len(links) == 0 and not unparsed:
        nudges.append({
            "stage": "connect", "route": "/lineage", "action": "",
            "text": "Open the lineage map — the advances are parsed but unseen.",
            "why": "The shape of the literature is the point of having parsed it.",
        })
    if ghosts:
        wanted = min(len({l.src_title.strip() for l in ghosts}), 10)
        nudges.append({
            "stage": "connect", "route": "/lineage", "action": "",
            "text": f"{len(ghosts)} referenced works are not in your library yet.",
            "why": "These are the papers your collection says you should read next.",
            "job": {
                "kind": "import_ghosts",
                "label": f"fetch {wanted} cited works",
                "payload": {"project_id": project, "limit": wanted},
                # Deliberately not tracking the parses this sets off: reading is
                # the other suggestion's business, and a row should only ever
                # report on its own errand.
                "tracks": ["fetch_pdf"],
                "uses_model": True,
                "verb": "Go and get them",
                "estimate": f"the {wanted} most-cited, with PDFs",
            },
        })
    # The next two are one project's next move — log a step, propose the next
    # one — and a portfolio has no board to put either on.
    if project and open_ideas and days_since_step > 7:
        nudges.append({
            "stage": "log", "route": "/trajectory", "action": "",
            "text": f"{len(open_ideas)} ideas are open and nothing has been logged in "
                    f"{int(days_since_step)} days.",
            "why": "An idea board that only grows is a backlog, not a plan.",
        })
    if project and len(papers) >= 4 and not open_ideas:
        nudges.append({
            "stage": "decide", "route": "/studio", "action": "",
            "text": "Put the library in front of the review room.",
            "why": "You have material and no next move on the board.",
            "job": {
                "kind": "ideate",
                "label": "propose next moves",
                "payload": {
                    "project_id": project,
                    "paper_ids": [p.id for p in papers[:12]],
                    "ask": "What should I try next, given where this project stands?",
                },
                "uses_model": True,
                "verb": "Ask the room",
                "estimate": f"reads {min(len(papers), 12)} papers",
            },
        })

    # A finished review whose actions never reached the board is the most
    # common way this loop leaks: the thinking happened and then evaporated.
    if project:
        reviewed = db.scalars(
            select(Discussion).where(Discussion.project_id == project, Discussion.status == "done")
        ).all()
        idea_titles = {i.title.strip().lower() for i in ideas}
        orphaned = [
            d for d in reviewed
            if any(
                str(a.get("title", "")).strip().lower() not in idea_titles
                for a in (d.synthesis or {}).get("next_actions") or []
            )
        ]
        if orphaned:
            nudges.insert(0, {
                "stage": "decide", "route": "/studio", "action": "",
                "text": f"A review finished with actions that never reached the board "
                        f"({orphaned[-1].topic[:60]}…).",
                "why": "The thinking already happened — one click turns it into work you can commit.",
                "job": {
                    "kind": "commit_actions",
                    "label": "move review actions to the board",
                    "payload": {"project_id": project, "discussion_ids": [d.id for d in orphaned]},
                    # Bookkeeping over a synthesis that already exists: no model
                    # is involved, so there is nothing to choose.
                    "uses_model": False,
                    "verb": "Put them on the board",
                    "estimate": "no model needed",
                },
            })

    # ---- loose ends: the app's own to-do list ----------------------------
    loose: list[dict[str, Any]] = []
    for n in nodes:
        for q in (n.payload or {}).get("open_questions") or []:
            loose.append({"kind": "question", "text": q, "source": n.node_id, "route": "/trajectory"})
        for k in (n.payload or {}).get("known_issues") or []:
            loose.append({"kind": "issue", "text": k, "source": n.node_id, "route": "/trajectory"})
    for pid, a in analyses.items():
        for q in (a.open_questions or [])[:2]:
            title = next((p.title for p in papers if p.id == pid), "")
            loose.append({"kind": "question", "text": q, "source": title[:60], "route": "/library"})

    return {
        "project": proj.to_dict() if proj else None,
        "stages": stages,
        "nudges": nudges[:4],
        "up_next": up_next,
        "since": since,
        "loose_ends": loose[:40],
        "counts": {
            "papers": len(papers),
            "unparsed": len(unparsed),
            "unguided": len(unguided),
            "unread": len(unread),
            "no_pdf": len(no_pdf),
            "orphans": len(orphans),
            "ghosts": len(ghosts),
            "links": len(links),
            "ideas": len(ideas),
            "open_ideas": len(open_ideas),
            "nodes": len(nodes),
            "days_since_step": None if days_since_step > 9000 else round(days_since_step, 1),
        },
    }


@router.get("/projects/{pid}/membership")
def membership(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Which papers belong to this project — used by the capture bar to decide
    whether a newly captured paper needs adding here as well."""
    rows = db.scalars(select(ProjectPaper).where(ProjectPaper.project_id == pid)).all()
    return {"paper_ids": [r.paper_id for r in rows]}
