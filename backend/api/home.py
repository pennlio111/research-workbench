"""The home page: everything worth knowing at a glance, in one request.

The home page is the one screen above every project. It answers, in order:
how the week is going (time read, what was marked and written, what it cost),
what to pick up (the papers you were in the middle of), where each project
stands (its current state, its last step, its best open idea, its rhythm),
and what is waiting (new papers, open questions, the library's loose ends,
work held for off-peak hours). Each list is short and points to where the
rest of it lives.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import (Analysis, Annotation, Idea, Notice, Paper, Project, ProjectPaper, Thought, TNode)
from ..services import jobs, notices as notices_svc, sweep, trace, usage

router = APIRouter(tags=["home"])

SPAN = 14  # days in each rhythm strip


def _since(days: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")


def _day(iso: str, tz: int) -> str:
    try:
        t = datetime.fromisoformat(iso)
    except ValueError:
        return ""
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return (t + timedelta(minutes=tz)).date().isoformat()


def _demo(db: Session) -> tuple[str, set[str]]:
    """The tutorial project, and the papers that are only in it."""
    from .portability import TUTORIAL_KEY

    demo = db.scalar(select(Project).where(Project.key == TUTORIAL_KEY))
    if demo is None:
        return "", set()
    mine = set(db.scalars(select(ProjectPaper.paper_id).where(ProjectPaper.project_id == demo.id)).all())
    elsewhere = set(db.scalars(select(ProjectPaper.paper_id).where(ProjectPaper.project_id != demo.id,
                                                                   ProjectPaper.paper_id.in_(mine))).all())
    return demo.id, mine - elsewhere


@router.get("/home")
def home(tz: int = 0, db: Session = Depends(get_db)) -> dict[str, Any]:
    """`tz`: the browser's minutes east of UTC, so a day ends at midnight here."""
    today = (datetime.now(timezone.utc) + timedelta(minutes=tz)).date()
    # The tutorial is a made-up project to learn on: none of it is your work,
    # so none of it is on your home page. It lives on its own page.
    demo_pid, demo_papers = _demo(db)
    span_days = [(today - timedelta(days=SPAN - 1 - i)).isoformat() for i in range(SPAN)]
    week_ago = _since(7)

    # ---- your fortnight, from the trace -----------------------------------
    rows = trace.events(db, days=SPAN, actor="you", limit=20000)
    eps = trace.episodes(rows)
    reading = [ep for ep in eps if ep["paper_id"] and ep["paper_id"] not in demo_papers]
    read_ms_day: dict[str, int] = defaultdict(int)
    for ep in reading:
        read_ms_day[_day(ep["start"], tz)] += int(ep["ms"] or 0)
    wk = [e for e in rows if e.at >= week_ago]
    verbs: dict[str, int] = defaultdict(int)
    for e in wk:
        verbs[e.verb] += 1
    week_eps = [ep for ep in reading if ep["start"] >= week_ago]
    week = {
        "read_ms": sum(int(ep["ms"] or 0) for ep in week_eps),
        "papers": len({ep["paper_id"] for ep in week_eps}),
        "marks": verbs["mark"], "notes": verbs["note"], "asks": verbs["ask"], "compares": verbs["compare"],
        "ideas": db.scalar(select(func.count()).select_from(Idea).where(
            Idea.created_at >= week_ago, Idea.project_id != demo_pid)) or 0,
        "steps": db.scalar(select(func.count()).select_from(TNode).where(
            TNode.created_at >= week_ago, TNode.kind.in_(["action", "observation"]), TNode.project_id != demo_pid)) or 0,
        "added": db.scalar(select(func.count()).select_from(Paper).where(
            Paper.added_at >= week_ago, Paper.id.notin_(demo_papers))) or 0,
        "days": [{"day": d, "read_ms": read_ms_day.get(d, 0)} for d in span_days],
    }

    # ---- pick up where you left off ---------------------------------------
    last_open: dict[str, str] = {}
    spent: dict[str, int] = defaultdict(int)
    for ep in reading:
        last_open[ep["paper_id"]] = max(last_open.get(ep["paper_id"], ""), ep["end"] or ep["start"])
        spent[ep["paper_id"]] += int(ep["ms"] or 0)
    recent_ids = sorted(last_open, key=lambda k: last_open[k], reverse=True)
    papers = {p.id: p for p in db.scalars(select(Paper).where(Paper.id.in_(recent_ids[:30]))).all()} if recent_ids else {}
    marks_on = dict(db.execute(select(Annotation.paper_id, func.count()).where(
        Annotation.paper_id.in_(list(papers)), Annotation.origin != "ai").group_by(Annotation.paper_id)).all()) if papers else {}
    resume = []
    for pid in recent_ids:
        p = papers.get(pid)
        if p is None or p.status == "read":
            continue
        resume.append({"paper_id": pid, "title": p.title, "status": p.status, "last": last_open[pid],
                       "ms": spent[pid], "marks": int(marks_on.get(pid, 0)), "pages": p.page_count or 0,
                       "fine": bool((p.meta or {}).get("fine_read")), "starred": bool(p.starred)})
        if len(resume) >= 5:
            break

    # ---- projects: where each stands --------------------------------------
    proj_rows = [p for p in db.scalars(select(Project)).all() if p.id != demo_pid]
    nodes_by: dict[str, list[TNode]] = defaultdict(list)
    for n in db.scalars(select(TNode).where(TNode.kind != "registry").order_by(TNode.created_at)).all():
        nodes_by[n.project_id].append(n)
    ideas_by: dict[str, list[Idea]] = defaultdict(list)
    for i in db.scalars(select(Idea).where(Idea.status.notin_(["dropped", "done"])).order_by(Idea.updated_at.desc())).all():
        ideas_by[i.project_id].append(i)
    ev_by: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for e in rows:
        if e.project_id:
            ev_by[e.project_id][_day(e.at, tz)] += 1
    new_papers_by = dict(db.execute(select(ProjectPaper.project_id, func.count()).where(
        ProjectPaper.added_at >= week_ago).group_by(ProjectPaper.project_id)).all())
    projects = []
    for p in proj_rows:
        ns = nodes_by.get(p.id, [])
        cur = next((n for n in ns if n.node_id == p.current_state), None)
        last_step = next((n for n in reversed(ns) if n.kind in ("action", "observation")), None)
        top = ideas_by.get(p.id, [])
        # The idea most worth a look: one being explored, else the newest.
        pick = next((i for i in top if i.status in ("exploring", "promising", "testing")), top[0] if top else None)
        projects.append({
            "id": p.id, "key": p.key,
            "state": {"id": cur.node_id, "title": cur.title} if cur else None,
            "last_step": {"id": last_step.node_id, "kind": last_step.kind, "title": last_step.title,
                          "at": last_step.created_at} if last_step else None,
            "idea": {"id": pick.id, "title": pick.title, "status": pick.status} if pick else None,
            "rhythm": [ev_by[p.id].get(d, 0) for d in span_days],
            "new_papers": int(new_papers_by.get(p.id, 0)),
        })

    # ---- waiting for you --------------------------------------------------
    fresh = db.scalars(select(Paper).where(Paper.id.notin_(demo_papers)).order_by(Paper.added_at.desc()).limit(6)).all()
    homes: dict[str, list[str]] = defaultdict(list)
    names = {p.id: p.name for p in proj_rows}
    if fresh:
        for pp in db.scalars(select(ProjectPaper).where(ProjectPaper.paper_id.in_([p.id for p in fresh]))).all():
            homes[pp.paper_id].append(names.get(pp.project_id, ""))
    added = [{"paper_id": p.id, "title": p.title, "added_at": p.added_at, "year": p.year,
              "read": bool(((p.meta or {}).get("guide") or {}).get("beacons")), "status": p.status,
              "projects": [n for n in homes.get(p.id, []) if n]} for p in fresh]

    questions = [{"id": t.id, "title": t.title or (t.body or "")[:90], "project_id": t.project_id, "at": t.created_at}
                 for t in db.scalars(select(Thought).where(Thought.kind == "question", Thought.archived == 0,
                                                           Thought.answered_by == "", Thought.project_id != demo_pid)
                                     .order_by(Thought.created_at.desc()).limit(4)).all()]

    writing = []
    for t in db.scalars(select(Thought).where(Thought.archived == 0, Thought.kind != "question",
                                              Thought.project_id != demo_pid)
                        .order_by(Thought.updated_at.desc()).limit(4)).all():
        writing.append({"kind": "note", "id": t.id, "text": t.title or (t.body or "")[:120], "at": t.updated_at})
    for a in db.scalars(select(Annotation).where(Annotation.origin != "ai", Annotation.comment != "",
                                                 Annotation.paper_id.notin_(demo_papers))
                        .order_by(Annotation.updated_at.desc()).limit(4)).all():
        p = db.get(Paper, a.paper_id)
        writing.append({"kind": "mark", "id": a.id, "paper_id": a.paper_id, "role": a.role or "",
                        "text": " ".join((a.comment or "").split())[:140], "paper": (p.title if p else "")[:60],
                        "at": a.updated_at or a.created_at})
    writing.sort(key=lambda w: w["at"], reverse=True)

    # ---- the library's loose ends -----------------------------------------
    all_papers = [p for p in db.scalars(select(Paper)).all() if p.id not in demo_papers]
    filed = set(db.scalars(select(ProjectPaper.paper_id)).all())
    parsed = set(db.scalars(select(Analysis.paper_id)).all())
    library = {
        "papers": len(all_papers),
        "unfiled": sum(1 for p in all_papers if p.id not in filed),
        "no_pdf": sum(1 for p in all_papers if not p.pdf_path),
        "unread_ai": sum(1 for p in all_papers if p.pdf_path and not ((p.meta or {}).get("guide") or {}).get("beacons")),
        "unparsed": sum(1 for p in all_papers if p.id not in parsed),
        "to_read": sum(1 for p in all_papers if p.status == "to_read"),
        "reading": sum(1 for p in all_papers if p.status == "reading"),
        "read": sum(1 for p in all_papers if p.status == "read"),
    }

    # ---- the workbench itself ---------------------------------------------
    spend_week = usage.summary(db, days=7)["total"]
    spend_month = usage.summary(db, days=30)["total"]
    cfg = sweep.config()
    nxt = sweep.next_at(db, cfg)
    peak = usage.offpeak_from()
    system = {
        "spend_week": spend_week["cost_usd"], "calls_week": spend_week["calls"],
        "spend_month": spend_month["cost_usd"],
        "running": jobs.active_count(db), "held": len(jobs.held(db)),
        "unread": notices_svc.unread(db),
        "latest_notice": (lambda n: {"title": n.title, "at": n.created_at} if n else None)(
            db.scalar(select(Notice).order_by(Notice.created_at.desc()).limit(1))),
        "sweep": {"every": cfg.get("every", "off"), "next_at": nxt.isoformat(timespec="seconds") if nxt else ""},
        "peak": peak is not None, "offpeak_at": peak.isoformat(timespec="seconds") if peak else "",
    }
    # What to read next: your to-read queue, oldest decision first.
    queue = [{"paper_id": p.id, "title": p.title, "status": p.status, "starred": bool(p.starred)}
             for p in sorted((p for p in all_papers if p.status == "to_read"),
                             key=lambda p: (not p.starred, p.added_at or ""))[:8]]
    return {"week": week, "resume": resume, "projects": projects, "added": added, "questions": questions,
            "queue": queue, "queue_total": library["to_read"], "tutorial": demo_pid,
            "writing": writing[:5], "library": library, "system": system}
