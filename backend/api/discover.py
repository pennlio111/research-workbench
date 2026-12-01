"""The discover feed's routes: what it found for each project, and your call
on each find (services/discover)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import FeedItem, Job, Project, utcnow
from ..services import discover, discover_related, ingest, jobs, metadata

router = APIRouter(tags=["discover"])


def _project_row(db: Session, p: Project, items: list[FeedItem], lib: "_Library",
                 near: dict[str, list[dict[str, Any]]] | None = None) -> dict[str, Any]:
    run = (p.meta or {}).get("discover") or {}
    nxt = discover.next_run(p)
    busy = db.scalar(select(Job).where(Job.kind == "discover", Job.project_id == p.id,
                                       Job.status.in_(["queued", "running"])))
    mine = [i for i in items if i.project_id == p.id]
    return {
        "id": p.id, "key": p.key, "name": p.name, "accent": p.accent,
        "last_at": run.get("at", ""), "next_at": nxt.isoformat(timespec="seconds") if nxt and discover.watching(p) else "",
        "watching": discover.watching(p),
        "best": run.get("best", []), "running": bool(busy and busy.status == "running"),
        "queued": bool(busy and busy.status == "queued"),
        "counts": {s: sum(1 for i in mine if i.stage == s) for s in FeedItem.STAGES},
        "items": [_with_library(lib, i, (near or {}).get(i.id, [])) for i in sorted(mine, key=lambda i: (i.run_at, (i.score or {}).get("total", 0)),
                                                       reverse=True)],
    }


class _Library:
    """The library's papers by DOI, arXiv id and normalised title, read once
    per request — a find is matched against them in memory."""

    def __init__(self, db: Session) -> None:
        from ..models import Paper
        from ..services import matching

        self.norm = matching.norm
        self.doi: dict[str, str] = {}
        self.arxiv: dict[str, str] = {}
        self.title: dict[str, str] = {}
        for pid, doi, arxiv, title in db.execute(select(Paper.id, Paper.doi, Paper.arxiv_id, Paper.title)).all():
            d, a, _ = ingest.identity({"doi": doi or "", "arxiv_id": arxiv or "", "title": title or ""})
            if d:
                self.doi.setdefault(d, pid)
            if a:
                self.arxiv.setdefault(a, pid)
            if title and len(title) > 12:
                self.title.setdefault(self.norm(title), pid)

    def find(self, item: FeedItem) -> str:
        k = item.key or ""
        d, a, _ = ingest.identity({"title": item.title, "doi": k[4:] if k.startswith("doi:") else "",
                                   "arxiv_id": k[6:] if k.startswith("arxiv:") else ""})
        return (self.doi.get(d) if d else None) or (self.arxiv.get(a) if a else None) \
            or self.title.get(self.norm(item.title or "")) or ""


def _with_library(lib: "_Library", i: FeedItem, also: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """A find, and whether the paper is already in your library — found since,
    or added some other way — so it says so rather than offering to add it."""
    d = i.to_dict()
    d["in_library"] = i.paper_id or (lib.find(i) if i.stage in ("new", "seen") else "")
    # The other projects it may belong to (services/discover_related).
    d["also"] = also or []
    return d


@router.get("/discover")
def feed(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Every watched project's feed — or one project's, watched or not, so
    its own tab can say it is off and offer to turn it on."""
    projects = discover._eligible(db, include_off=bool(project))
    if project:
        projects = [p for p in projects if p.id == project or p.key == project]
    ids = [p.id for p in projects]
    items = list(db.scalars(select(FeedItem).where(FeedItem.project_id.in_(ids)))) if ids else []
    lib = _Library(db)
    waiting = [i for i in items if i.stage in ("new", "seen")]
    try:
        near = discover_related.related(db, waiting)
    except Exception:  # noqa: BLE001 - a hint, never a reason the feed fails
        near = {}
    return {"projects": [_project_row(db, p, items, lib, near) for p in projects], "every_days": discover.EVERY_DAYS}


@router.post("/discover/{pid}/pull")
def pull(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Run this project's feed now, rather than waiting for the week."""
    p = db.get(Project, pid) or db.scalar(select(Project).where(Project.key == pid))
    if p is None:
        raise HTTPException(404, "no such project")
    job = jobs.enqueue("discover", {"project_id": p.id}, label=f"discover feed · {p.name}",
                       project_id=p.id, coalesce_key=f"discover:{p.id}")
    return {"queued": bool(job), "job_id": job.id if job else ""}


class WatchIn(BaseModel):
    on: bool


@router.post("/discover/{pid}/watch")
def watch(pid: str, body: WatchIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Turn this project's weekly feed on or off. Off, nothing runs on its
    own and it leaves Home's Discover; what it already found is kept, and
    "look now" still works."""
    p = db.get(Project, pid) or db.scalar(select(Project).where(Project.key == pid))
    if p is None:
        raise HTTPException(404, "no such project")
    p.meta = {**(p.meta or {}), "discover_off": not body.on}
    db.commit()
    return {"watching": body.on}


class StageIn(BaseModel):
    stage: str


@router.patch("/discover/items/{iid}")
def set_stage(iid: str, body: StageIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your call on a find: seen, kept (into the library and the project, to
    read) or dismissed (never brought back). Back to new undoes either."""
    item = db.get(FeedItem, iid)
    if item is None:
        raise HTTPException(404, "no such find")
    if body.stage not in FeedItem.STAGES:
        raise HTTPException(400, f"a find is {', '.join(FeedItem.STAGES)}, not '{body.stage}'")
    queued = False
    if body.stage == "kept" and not item.paper_id:
        try:
            report = ingest.ingest_reference(db, item.ref or item.title, project_id=item.project_id,
                                             tags=["discover"], with_pdf=True)
        except metadata.ResolveError as e:
            raise HTTPException(400, f"could not add it: {e}")
        paper = report.pop("paper")
        if paper.status in ("unread", ""):
            paper.status = "to_read"
        item.paper_id = paper.id
        queued = bool(report.get("created"))
        db.commit()
        if queued:
            jobs.on_paper_added(paper.id, paper.title, item.project_id)
    item.stage = body.stage
    item.updated_at = utcnow()
    db.commit()
    return {**item.to_dict(), "added": queued}

