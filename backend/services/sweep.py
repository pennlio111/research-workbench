"""The off-peak sweep: bulk work the library needs but nobody is waiting on.

DeepSeek charges half outside its weekday peak hours (01–04 and 06–10 UTC),
which is most of the week. Work that can wait is gathered here on a schedule
(daily, weekly or every two weeks) and queued *held for off-peak*, so it runs at
half price. Asking for any of it yourself still runs it at once.

What recurs and what does not: a paper is parsed and read **once** — the sweep
never reads a paper again, whatever has changed in the prompt or the model
(Re-read in the reader is for that, when you want it). What recurs is the
summary of the library: a project's papers map, concept map and core concepts
are brought up to date when the papers under them have changed since they were
last read — and not otherwise. Optionally, papers never read at all get their
one read, a capped number per sweep.

The sweep itself spends nothing: it decides what is behind and queues it.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import settings
from ..models import Analysis, Job, Paper, ProjectPaper

EVERY = {"daily": 1, "weekly": 7, "biweekly": 14}

DEFAULTS: dict[str, Any] = {
    # Conservative by default: once a week, only what the library's changes
    # call for. Turn it up (or off) in Settings → Automation.
    "every": "weekly",         # off | daily | weekly | biweekly
    "maps": True,              # papers maps, concept maps, core concepts — only when their papers changed
    "unread": False,           # papers with a PDF never read: their one read
    "index": True,             # the search index (free: no model calls)
    "limit": 10,               # never-read papers read in one sweep, at most
}


def config() -> dict[str, Any]:
    auto = settings.load_config().get("automation") or {}
    return {**DEFAULTS, **(auto.get("sweep") or {})}


def _when(stamp: str) -> datetime | None:
    try:
        t = datetime.fromisoformat(stamp)
    except (TypeError, ValueError):
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def last(db: Session) -> Job | None:
    """The last sweep that actually queued work (a dry run is only a look)."""
    for j in db.scalars(select(Job).where(Job.kind == "sweep").order_by(Job.created_at.desc()).limit(20)):
        if not (j.payload or {}).get("dry"):
            return j
    return None


def next_at(db: Session, cfg: dict[str, Any] | None = None, now: datetime | None = None) -> datetime | None:
    """When the schedule next lets a sweep go (it then waits for off-peak)."""
    cfg = cfg or config()
    days = EVERY.get(cfg.get("every") or "off")
    if not days:
        return None
    prev = last(db)
    at = _when(prev.created_at) if prev else None
    if at:
        # A little slack, so a daily sweep does not creep later each day.
        return at + timedelta(days=days) - timedelta(hours=2)
    # Never run: not the moment it is switched on. A daily sweep starts at the
    # next midnight UTC; a weekly one on the coming Saturday, all of which is
    # off-peak.
    now = now or datetime.now(timezone.utc)
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    if days == 1:
        return today if now.hour < 1 else today + timedelta(days=1)
    return today + timedelta(days=(5 - today.weekday()) % 7)  # this Saturday, or today if it is one


def due(db: Session, now: datetime | None = None) -> bool:
    from . import usage

    now = now or datetime.now(timezone.utc)
    at = next_at(db, now=now)
    return at is not None and now >= at and usage.offpeak_from(now) is None


def _priority(db: Session) -> list[Paper]:
    """Papers in the order worth spending on: those in a project, starred,
    being read or planned, then the newest."""
    in_project = set(db.scalars(select(ProjectPaper.paper_id)).all())
    papers = [p for p in db.scalars(select(Paper)).all() if p.pdf_path]
    rank = {"reading": 0, "to_read": 1}
    papers.sort(key=lambda p: p.added_at or "", reverse=True)  # newest first within each band
    papers.sort(key=lambda p: (p.id not in in_project, not p.starred, not p.anchor, rank.get(p.status, 2)))
    return papers


def plan(db: Session, cfg: dict[str, Any] | None = None, *,
         progress: Callable[[str], None] | None = None) -> dict[str, Any]:
    """What is behind, capped at the per-run limit: nothing is queued here."""
    from . import jobs, search

    cfg = cfg or config()
    limit = max(0, int(cfg.get("limit") or 0))
    reads: list[dict[str, Any]] = []
    more = 0
    if cfg.get("unread"):
        # Only papers never read. A paper already read is never read again here.
        parsed = set(db.scalars(select(Analysis.paper_id)).all())
        papers = _priority(db)
        for i, p in enumerate(papers):
            if progress and i % 40 == 0:
                progress(f"looking over the library · {i}/{len(papers)}")
            if ((p.meta or {}).get("guide") or {}).get("beacons"):
                continue
            if len(reads) >= limit:
                more += 1
                continue
            reads.append({"paper_id": p.id, "title": p.title, "why": "unread", "parsed": p.id in parsed})

    maps: list[dict[str, str]] = []
    if cfg.get("maps"):
        from ..models import Project

        for proj in db.scalars(select(Project)).all():
            for kind, label, key in jobs.maps_behind(db, proj.id):
                maps.append({"kind": kind, "label": label, "key": key, "project_id": proj.id})

    stale = len(search.stale(db)) if cfg.get("index") else 0
    return {"reads": reads, "more": more, "maps": maps, "index": stale}


def run(db: Session, *, dry: bool = False, progress: Callable[[str], None] | None = None,
        batch: str = "") -> dict[str, Any]:
    """Queue what `plan` finds, every model call held for off-peak. What it
    queues is one batch, so it is announced once when the last of it lands."""
    from . import jobs

    p = plan(db, progress=progress)
    counts = {"unread": len(p["reads"])}
    queued = 0
    if not dry:
        for r in p["reads"]:
            title = r["title"][:56]
            if not r["parsed"]:
                # The parse reads the advance record and then hands on to the
                # guided read, itself held for off-peak.
                job = jobs.enqueue("parse_paper", {"paper_id": r["paper_id"], "batch": batch}, label=f"parse · {title}",
                                   coalesce_key=f"parse:{r['paper_id']}", offpeak=True)
            else:
                job = jobs.enqueue("guide", {"paper_id": r["paper_id"], "batch": batch, "auto": True},
                                   label=f"read · {title}", coalesce_key=f"guide:{r['paper_id']}", offpeak=True)
            queued += bool(job)
        for m in p["maps"]:
            queued += bool(jobs.enqueue(m["kind"], {"project_id": m["project_id"], "batch": batch}, label=m["label"],
                                        project_id=m["project_id"], coalesce_key=m["key"], offpeak=True))
        if p["index"]:
            queued += bool(jobs.enqueue("reindex", {"batch": batch}, label="bring the search index up to date",
                                        coalesce_key="reindex"))

    parts = []
    if counts["unread"]:
        parts.append(f"{counts['unread']} never-read paper{'s' if counts['unread'] != 1 else ''}")
    if p["maps"]:
        parts.append(f"{len(p['maps'])} map{'s' if len(p['maps']) != 1 else ''} behind")
    if p["index"]:
        parts.append(f"{p['index']} paper{'s' if p['index'] != 1 else ''} to index")
    found = ", ".join(parts) or "nothing behind"
    if p["more"]:
        found += f" (+{p['more']} more for later sweeps)"
    detail = (f"would queue: {found}" if dry else
              f"{found} · queued for off-peak" if queued else found)
    return {"detail": detail, "dry": dry, "queued": queued, **counts,
            "maps": len(p["maps"]), "index": p["index"], "more": p["more"],
            "reads": [{k: r[k] for k in ("paper_id", "title", "why")} for r in p["reads"]],
            "map_labels": [m["label"] for m in p["maps"]]}


def tick() -> bool:
    """Called each minute by the release loop: start the scheduled sweep when
    its day has come and it is off-peak."""
    from ..db import SessionLocal
    from . import jobs

    db = SessionLocal()
    try:
        if not due(db):
            return False
        busy = db.scalar(select(Job).where(Job.kind == "sweep", Job.status.in_(["queued", "running"])))
        if busy:
            return False
    finally:
        db.close()
    return bool(jobs.enqueue("sweep", {"scheduled": True}, label="off-peak sweep", coalesce_key="sweep"))
