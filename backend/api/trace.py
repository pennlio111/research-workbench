"""The trace, in and out.

One endpoint takes events from the browser; the rest hand them back folded
into the three grains the activity page draws with. See `services/trace` for
why the folding happens on read rather than being stored.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends
from fastapi.responses import PlainTextResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import Discussion, Job, Paper, Project, TNode
from ..services import trace

router = APIRouter(tags=["activity"])


@router.post("/events")
def ingest(body: dict[str, Any] = Body(...)) -> dict[str, int]:
    """Take a batch of events from the browser.

    Batched rather than one request per event because the reader emits one
    every time a page settles, and a fetch per page turn would be the loudest
    thing this app does. Unknown verbs are dropped rather than rejected: an old
    tab left open across a deploy should lose the events it cannot express, not
    have its whole batch refused.
    """
    events = body.get("events")
    if not isinstance(events, list):
        return {"stored": 0}
    return {"stored": trace.record(events[:500])}


def _labels(db: Session, paper_ids: set[str], project_ids: set[str]) -> dict[str, dict[str, str]]:
    """Titles for the ids the trace carries.

    The trace stores ids and nothing else — deliberately, since it is mirrored
    to disk — so the page's own copy is joined back to the library here, on the
    way out, where the reader is the only audience.
    """
    papers, projects = {}, {}
    if paper_ids:
        for p in db.scalars(select(Paper).where(Paper.id.in_(list(paper_ids)[:500]))).all():
            papers[p.id] = {"title": p.title or "untitled", "year": str(p.year or "")}
    if project_ids:
        for p in db.scalars(select(Project).where(Project.id.in_(list(project_ids)[:200]))).all():
            projects[p.id] = {"title": p.name}
    return {"papers": papers, "projects": projects}


@router.get("/activity")
def activity(project: str = "", days: float = 14, actor: str = "",
             span: int = 14, limit: int = 3000, tz: int = 0,
             db: Session = Depends(get_db)) -> dict[str, Any]:
    """Everything the activity page draws, at all three grains.

    One request rather than four: the three views are folds of the same rows,
    and fetching them separately would mean three windows that could disagree
    about where the boundary of "the last fortnight" is.
    """
    rows = trace.events(db, days=days, project_id=project, actor=actor, limit=limit)
    eps = trace.episodes(rows)

    ids = {e.paper_id for e in rows if e.paper_id}
    pids = {e.project_id for e in rows if e.project_id}

    return {
        "window_days": days,
        "days": trace.days(rows, span=span, offset_min=tz),
        "totals": trace.totals(rows, eps),
        "episodes": eps[:400],
        "labels": _labels(db, ids, pids),
        "verbs": trace.VERBS,
        # A trace that has only just been switched on has nothing in it, and a
        # page that renders as blank in that case reads as broken rather than
        # as new. The count says which it is.
        "stored": len(rows),
    }


@router.get("/activity/legacy")
def legacy(project: str = "", limit: int = 30, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The pre-trace feed: jobs, trajectory steps and review rooms, interleaved.

    Kept because it reaches back before the trace existed — a library with two
    years of parsing behind it and a fortnight of trace has more history here
    than there, and the page offers it as "before this was recorded".
    """
    events: list[dict[str, Any]] = []

    for j in db.scalars(select(Job).order_by(Job.created_at.desc()).limit(limit)).all():
        if project and j.project_id and j.project_id != project:
            continue
        events.append({
            "at": j.finished_at or j.started_at or j.created_at,
            "kind": "job", "status": j.status, "title": j.label or j.kind,
            "detail": j.detail, "by": "workbench",
        })

    stmt = select(TNode).where(TNode.kind != "registry")
    if project:
        stmt = stmt.where(TNode.project_id == project)
    for n in db.scalars(stmt.order_by(TNode.created_at.desc()).limit(limit)).all():
        events.append({
            "at": n.created_at, "kind": "step", "status": n.status,
            "title": f"{n.node_id} · {n.title}", "detail": n.summary[:120], "by": "you",
        })

    for d in db.scalars(select(Discussion).order_by(Discussion.created_at.desc()).limit(8)).all():
        if project and d.project_id != project:
            continue
        events.append({
            "at": d.created_at, "kind": "review", "status": d.status,
            "title": d.topic[:100], "detail": f"{len(d.axes or [])} axes", "by": "room",
        })

    events.sort(key=lambda e: e["at"] or "", reverse=True)
    return {"events": events[:limit]}


@router.post("/activity/backfill")
def backfill(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Seed the trace from the history that was already lying around.

    Offered as a button rather than run at startup: it writes a few thousand
    rows and the reader should be the one to decide that is what they want.
    """
    return trace.backfill(db)


@router.get("/activity/folder")
def folder() -> dict[str, Any]:
    return trace.folder()


@router.post("/activity/sweep")
def sweep(body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    keep = body.get("keep_days")
    removed = trace.sweep(int(keep) if keep is not None else None)
    return {"removed": removed, **trace.folder()}


# --------------------------------------------------------------------------
# the point of all this
# --------------------------------------------------------------------------


@router.get("/activity/brief", response_class=PlainTextResponse)
def brief(project: str = "", days: float = 14, tz: int = 0,
          db: Session = Depends(get_db)) -> str:
    """The trace, written up for a model to act on.

    This is what the whole thing is for. A fortnight of raw events is a few
    thousand rows and reading them costs more attention than the answer is
    worth; what a model actually needs in order to say "here is why your
    reading is slow and here is what to change" is the shape — where the time
    went, which papers took a lot of it and gave nothing back, what you always
    do first, and what the workbench did while you waited.

    Deliberately anonymised the same way the folder on disk is, so pasting it
    somewhere is the same decision as sending the folder. Titles are the one
    exception and only when the trace stays local: `anonymise: off`.
    """
    rows = trace.events(db, days=days, project_id=project, limit=8000)
    eps = trace.episodes(rows)
    tot = trace.totals(rows, eps)
    level = str((trace.settings.load_config().get("activity") or {}).get("anonymise") or "hashed")
    named = level == "off"

    labels = _labels(db, {e.paper_id for e in rows if e.paper_id}, set())["papers"] if named else {}

    def name(pid: str) -> str:
        if not pid:
            return "—"
        if named:
            return (labels.get(pid, {}).get("title") or pid)[:70]
        return trace.pseudonym(pid, "pap")

    def mins(ms: int) -> str:
        """Never "0m" for time that was really spent — the whole document is an
        argument from durations, and rounding the small ones to nothing is how
        a reader concludes the instrument is broken."""
        if not ms:
            return "0"
        if ms < 60_000:
            return f"{round(ms / 1000)}s"
        return f"{ms / 60000:.0f}m"

    out: list[str] = []
    out.append(f"# Reading trace — last {days:g} days")
    out.append("")
    out.append(f"Anonymisation: {level}. Verb vocabulary: {', '.join(sorted(trace.VERBS))}.")
    out.append("")
    out.append("## Totals")
    out.append(f"- attention on papers: {mins(tot['read_ms'])} across {tot['episodes']} "
               f"episodes on {tot['papers']} papers "
               f"({tot['measured_episodes']} of those "
               f"{'episode was' if tot['measured_episodes'] == 1 else 'episodes were'} actually "
               f"timed — the rest were reconstructed from marks and notes that predate the trace, "
               f"and carry no duration)")
    out.append(f"- workbench time: {mins(tot['workbench_ms'])}")
    out.append(f"- marks {tot['marks']} · notes {tot['notes']} · questions {tot['asks']} "
               f"· searches {tot['searches']} · project steps {tot['steps']}")
    out.append(f"- minutes per paper: {tot['minutes_per_paper']}")
    depth = tot["by_depth"]
    out.append("- depth mix: " + (", ".join(f"{k} {v}" for k, v in sorted(depth.items())) or "none"))
    out.append(f"- opened and left unmarked: {tot['touched_away']}")
    out.append("")

    out.append("## Days")
    out.append("| day | you | workbench | papers | marks | questions |")
    out.append("|---|---|---|---|---|---|")
    for d in trace.days(rows, span=min(30, int(days) or 14), offset_min=tz):
        out.append(f"| {d['day']} | {mins(d['you_ms'])} | {mins(d['workbench_ms'])} "
                   f"| {d['papers']} | {d['marks']} | {d['asks']} |")
    out.append("")

    reading = [ep for ep in eps if ep["actor"] == "you" and ep["paper_id"]]
    out.append("## Longest episodes")
    out.append("")
    out.append("`attention` is measured time; `span` is first event to last. Where `timed` is no, "
               "the episode predates the trace and its attention was never recorded — read `span` "
               "as a lower bound and do not average the zero in.")
    out.append("")
    out.append("| paper | attention | span | timed | pages | marks | questions | depth |")
    out.append("|---|---|---|---|---|---|---|---|")
    # Ranked by whichever of the two is larger, so a long unmeasured stretch is
    # not sorted to the bottom by a zero that only means "unknown".
    for ep in sorted(reading, key=lambda e: -max(e["ms"], e["span_ms"]))[:25]:
        out.append(f"| {name(ep['paper_id'])} | {mins(ep['ms'])} | {mins(ep['span_ms'])} "
                   f"| {'yes' if ep['measured'] else 'no'} "
                   f"| {len(ep['pages'])} | {ep['marks']} | {ep['asks']} | {ep['depth']} |")
    out.append("")

    stalled = [ep for ep in reading if ep["depth"] in ("touched", "glanced") and ep["ms"] > 120_000]
    out.append("## Papers that took time and left no trace")
    out.append("")
    out.append("Real minutes went in and nothing came out — no highlight, no note, no question. "
               "The most likely place for the app to be getting in the way.")
    out.append("")
    if not stalled:
        out.append("_none in this window._")
    else:
        for ep in sorted(stalled, key=lambda e: -e["ms"])[:20]:
            out.append(f"- {name(ep['paper_id'])} — {mins(ep['ms'])} over "
                       f"{len(ep['pages'])} pages, {ep['events']} events")
    out.append("")

    order: dict[str, int] = {}
    for ep in reading:
        first = next((v for v in ("open", "read", "ask", "mark") if ep["verbs"].get(v)), "")
        if first:
            order[first] = order.get(first, 0) + 1
    out.append("## Habits")
    out.append(f"- episodes that opened with a question rather than reading: {order.get('ask', 0)}")
    out.append(f"- episodes ending in a project step: "
               f"{sum(1 for ep in reading if ep['verbs'].get('step'))}")
    revisits = sum(1 for e in rows if e.verb == "revisit")
    out.append(f"- papers returned to: {revisits}")
    out.append("")
    out.append("## Ask of a model")
    out.append("")
    out.append("Given the above: where is attention being spent without return, which of the "
               "workbench's automatic steps arrive too late to be useful, and what one change "
               "to the reading surface would move `minutes_per_paper` down without moving "
               "`depth mix` down with it?")
    return "\n".join(out)
