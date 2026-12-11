"""The library: listing, adding and importing papers, and each paper's own record.

What a paper *has* lives beside this: its documents (documents.py), your marks
on it (marks.py), the model's reading of it (reading.py), and the concept maps
(concepts.py)."""

from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, defer, noload

from ..db import SessionLocal, get_db, is_transient
from ..models import (Analysis, Annotation, Job, Note, Paper, PaperLink, Project, ProjectPaper, Tag,
    paper_tags, utcnow)
from ..services import (bibtex, embed, ingest, jobs, lookup, metadata, precapture, structure,
    whatsnew, zotero_sync)
from ..services import predecessors as predecessors_svc
from ..services import similar as similar_svc
from ..services import standing as standing_svc
from ..services import share as share_svc

router = APIRouter(tags=["papers"])


def get_paper(db: Session, pid: str) -> Paper:
    p = db.get(Paper, pid)
    if p is None:
        raise HTTPException(404, f"no paper '{pid}'")
    return p


def _sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event)}\n\n"


# --------------------------------------------------------------------------
# listing
# --------------------------------------------------------------------------


# Every column in the library table can rank the list, and each ranks on exactly
# the numbers its own cell already draws — the state pip and the machine's
# badge, the height of the ply bars, the marks counted in the margin, the chips
# in the tag row. A click gathers up an order the column was already showing
# rather than inventing a second one to learn.
_STATE_FILL = {"unread": 0.0, "to_read": 0.1, "reading": 0.5, "paused": 0.5, "read": 1.0}

_AI_RANK = {"": 0, "partial": 1, "read": 2}


# Which way a column runs the first time you click it. Most of a library table
# is most-first — newest year, deepest lineage, most marks. The two that read as
# a list you work *down* are not: title runs A→Z, and state opens with what is
# left (untouched and unread at the top, finished at the bottom), because that
# is the question a library list is usually asked.
_DESC_BY_DEFAULT = {"title": False, "state": False}


@router.get("/papers")
def list_papers(
    project: str | None = None,
    q: str | None = None,
    status: str | None = None,
    tag: str | None = None,
    starred: bool | None = None,
    anchor: bool | None = None,
    has_pdf: bool | None = None,
    analyzed: bool | None = None,
    sort: str = "added",
    desc: bool | None = None,
    limit: int = 500,
    offset: int = 0,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    stmt = select(Paper)
    # When the list is one project's, the day a paper arrived is the day it
    # joined *that* project, which is not the day it entered the library: a
    # paper taken into a second project, or moved out of one, carries its own
    # date in each. Reading the membership rows here rather than only their ids
    # keeps both the column and the rank it offers scoped to the list on screen.
    joined: dict[str, str] = {}
    if project == UNFILED:
        # The papers no project has claimed. Not a project, but asked of the
        # library in exactly the same breath as one — "show me what is in X" and
        # "show me what is in nothing" are the same question about the same
        # column, and answering the second anywhere else would mean a second
        # route, a second filter, and a second place for the two to disagree.
        # Nothing joined these to anything, so `joined` stays empty and the
        # arrival date falls back to the library's own, which is what it is.
        stmt = stmt.where(Paper.id.not_in(select(ProjectPaper.paper_id)))
    elif project:
        links = db.scalars(
            select(ProjectPaper).where(ProjectPaper.project_id == project)).all()
        if not links:
            return {"total": 0, "papers": []}
        joined = {r.paper_id: r.added_at for r in links}
        stmt = stmt.where(Paper.id.in_(list(joined)))
    if q:
        like = f"%{q}%"
        stmt = stmt.where(or_(Paper.title.ilike(like), Paper.abstract.ilike(like),
                              Paper.venue.ilike(like)))
    if status:
        stmt = stmt.where(Paper.status == status)
    # The star shelf. Asked for in the same breath as a project and as the
    # unfiled pile — "what is in this project", "what is in none", "what did I
    # keep out on the desk" are one question about three slices of one column —
    # so it is answered here rather than by a route of its own.
    if starred is not None:
        stmt = stmt.where(Paper.starred != 0 if starred else Paper.starred == 0)
    if anchor is not None:
        stmt = stmt.where(Paper.anchor != 0 if anchor else Paper.anchor == 0)
    if has_pdf is not None:
        stmt = stmt.where(Paper.pdf_path != "" if has_pdf else Paper.pdf_path == "")

    # What a library list never shows, and therefore never loads. `fulltext` is
    # megabytes across a collection — 8.7 MB at 137 papers — and the notes and
    # marks are wanted only as counts, which a GROUP BY answers for the whole
    # library in one query rather than by marshalling every note body into
    # Python to call len() on the list.
    stmt = stmt.options(defer(Paper.fulltext), noload(Paper.notes), noload(Paper.annotations))
    rows = db.scalars(stmt).all()
    if tag:
        rows = [p for p in rows if any(t.name == tag for t in p.tags)]

    analyzed_ids = set(db.scalars(select(Analysis.paper_id)).all())
    if analyzed is not None:
        rows = [p for p in rows if (p.id in analyzed_ids) == analyzed]

    n_notes = dict(db.execute(
        select(Note.paper_id, func.count()).group_by(Note.paper_id)).all())
    n_marks = dict(db.execute(
        select(Annotation.paper_id, func.count()).group_by(Annotation.paper_id)).all())
    # Asked of SQLite rather than of Python: the comparison happens next to the
    # bytes instead of dragging them across the driver to be thrown away.
    has_text = set(db.scalars(select(Paper.id).where(Paper.fulltext != "")).all())

    # Ply ranks on the lineage depth the row draws, so the walk has to happen
    # before the sort rather than on the way out.
    depth = _lineage_depth(db)

    # The date the row shows and is ranked by: when this paper arrived in the
    # list being looked at. Across the whole library that is the library's own
    # date; a membership row written before this column existed, or by hand,
    # falls back to it too rather than showing a blank.
    def arrived(p: Paper) -> str:
        return joined.get(p.id) or p.added_at

    # Each key ends in the arrival date so an order is total: papers that tie on
    # the column still come back in a stable, meaningful sequence instead of
    # whatever order the rows arrived in.
    keys = {
        "added": arrived,
        "year": lambda p: ((p.year or 0), arrived(p)),
        "title": lambda p: ((p.title or "").lower(), arrived(p)),
        "rating": lambda p: (p.rating, arrived(p)),
        # Starred first — which is the shelf brought *into* whatever list you
        # are looking at, rather than shown instead of it. The scope button
        # answers "show me only the shelf"; this answers "keep the shelf on top
        # of this project", and the two are different questions.
        "star": lambda p: (bool(p.starred), arrived(p)),
        "cited": lambda p: (p.citation_count, arrived(p)),
        "state": lambda p: (_STATE_FILL.get(p.status, 0.0),
                            _AI_RANK.get(p.ai_state(), 0),
                            arrived(p)),
        "ply": lambda p: (depth.get(p.id, 0), arrived(p)),
        "standing": lambda p: ((standing_svc.summary(p) or {}).get("score", -1), arrived(p)),
        # What the margin holds, hand-made marks first — that is the number the
        # column is really about — with the machine's parse as the tiebreak.
        "marks": lambda p: (n_marks.get(p.id, 0) + n_notes.get(p.id, 0),
                            p.id in analyzed_ids,
                            arrived(p)),
        # How many chips the row wears, then which one leads, so equally tagged
        # papers fall into alphabetical runs rather than scattering.
        "tags": lambda p: (len(p.tags),
                           min((t.name.lower() for t in p.tags), default=""),
                           arrived(p)),
    }
    if sort not in keys:
        sort = "added"
    reverse = _DESC_BY_DEFAULT.get(sort, True) if desc is None else desc
    rows.sort(key=keys[sort], reverse=reverse)

    total = len(rows)
    page = rows[offset : offset + limit]
    filed = _filing(db, [p.id for p in page])
    # The one line that says what the paper did. It is not written here and it
    # is not summarised here — the parse already wrote it down as the advance,
    # and this hands the same sentence to the list that the record has been
    # keeping all along.
    #
    # Read for the page and not for the library: this is a paragraph of prose
    # per row, and `analyzed_ids` above already answers the only question the
    # off-page rows are asked (filter, and rank by whether a parse exists).
    advances = _advances(db, [p.id for p in page])
    return {
        "total": total,
        "papers": [
            p.to_dict(extra={"analyzed": p.id in analyzed_ids, "depth": depth.get(p.id, 0),
                             "added_here": arrived(p),
                             "note_count": n_notes.get(p.id, 0),
                             "annotation_count": n_marks.get(p.id, 0),
                             "has_fulltext": p.id in has_text,
                             "tldr": advances.get(p.id, ""),
                             "projects": filed.get(p.id, [])})
            for p in page
        ],
    }


def _advances(db: Session, paper_ids: list[str]) -> dict[str, str]:
    """The parsed key advance for each paper on this page, keyed by paper.

    Re-reading a paper replaces its parse rather than adding to it, so there is
    normally one row each. An import can bring in a second — the rows come back
    oldest-first so the later one lands last in the dict, which is the one the
    record itself shows.
    """
    if not paper_ids:
        return {}
    rows = db.execute(
        select(Analysis.paper_id, Analysis.key_advance)
        .where(Analysis.paper_id.in_(paper_ids))
        .order_by(Analysis.created_at)
    ).all()
    return {pid: (text or "").strip() for pid, text in rows}


UNFILED = "unfiled"


def _filing(db: Session, paper_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    """Which projects each paper on this page is filed under.

    Membership is the one thing about a paper the library could not show. It has
    always been a many-to-many — a paper is allowed to matter to two projects at
    once — but with the list scoped to one project at a time, the fact was only
    ever visible one project's worth at a time, and a paper filed in the wrong
    place looked exactly like a paper filed in the right one.

    Two queries for the whole page rather than two per row: the memberships, and
    the projects they name. Filing is drawn on every row of a 500-row page, so
    it has to cost the same whether the page holds one paper or all of them.
    """
    if not paper_ids:
        return {}
    links = db.scalars(
        select(ProjectPaper).where(ProjectPaper.paper_id.in_(paper_ids))).all()
    if not links:
        return {}
    projects = {
        p.id: {"id": p.id, "key": p.key, "name": p.name, "accent": p.accent}
        for p in db.scalars(
            select(Project).where(Project.id.in_({l.project_id for l in links}))).all()
    }
    out: dict[str, list[dict[str, Any]]] = {}
    for l in links:
        # A membership whose project has been deleted out from under it is
        # nothing to draw; the cascade normally takes these, but a row that
        # outlives its project must not put a blank chip on the paper.
        if (proj := projects.get(l.project_id)) is not None:
            out.setdefault(l.paper_id, []).append({**proj, "relevance": l.relevance,
                                                   "role": l.role})
    for rows in out.values():
        rows.sort(key=lambda r: r["name"].lower())
    return out


_DEPTH_CACHE: dict[str, Any] = {"key": None, "value": {}}


def _lineage_depth(db: Session) -> dict[str, int]:
    """How many advances deep each paper sits — shown as the ply bar in the table.

    Walked once per change to the lineage rather than once per library request.
    The whole forest has to be resolved to answer for any single paper, and the
    answer only moves when an edge does, so it is kept until one does.
    """
    key = db.execute(select(func.count(PaperLink.id),
                            func.max(PaperLink.created_at))).one()
    if _DEPTH_CACHE["key"] == key:
        return _DEPTH_CACHE["value"]
    value = _walk_lineage_depth(db)
    _DEPTH_CACHE.update(key=key, value=value)
    return value


def _walk_lineage_depth(db: Session) -> dict[str, int]:
    links = db.scalars(select(PaperLink).where(PaperLink.src_paper_id.isnot(None))).all()
    preds: dict[str, list[str]] = {}
    for l in links:
        if l.relation == "cites":
            continue
        preds.setdefault(l.dst_paper_id, []).append(l.src_paper_id)
    depth: dict[str, int] = {}

    def resolve(pid: str, seen: frozenset[str]) -> int:
        if pid in depth:
            return depth[pid]
        if pid in seen:
            return 0
        parents = preds.get(pid) or []
        d = 0 if not parents else 1 + max(resolve(p, seen | {pid}) for p in parents)
        depth[pid] = d
        return d

    for pid in preds:
        resolve(pid, frozenset())
    return depth


def prune_orphan_tags(db: Session) -> int:
    """Delete tag rows no paper carries any more.

    A tag is only ever born attached to a paper, so a row nothing references is
    always debris — left behind when the last paper wearing it was retagged or
    deleted. Nothing can put one back into use, and left alone they accumulate
    in every tag picker as choices that filter to an empty list.
    """
    dead = db.scalars(select(Tag).where(Tag.id.not_in(select(paper_tags.c.tag_id)))).all()
    for t in dead:
        db.delete(t)
    if dead:
        db.commit()
    return len(dead)


@router.get("/papers/tags")
def list_tags(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """Every tag the library actually carries right now, most-used first.

    The count is recomputed on each call rather than stored, so it can never
    drift from the papers; a tag that has fallen to zero is left out entirely,
    since picking it could only ever show nothing.
    """
    papers = db.scalars(select(Paper)).all()
    counts: dict[str, int] = {}
    for p in papers:
        for t in p.tags:
            counts[t.name] = counts.get(t.name, 0) + 1
    tags = db.scalars(select(Tag)).all()
    return sorted(
        [{**t.to_dict(), "count": counts[t.name]} for t in tags if counts.get(t.name)],
        key=lambda t: -t["count"],
    )


# --------------------------------------------------------------------------
# adding
# --------------------------------------------------------------------------


class AddIn(BaseModel):
    ref: str  # arXiv id/URL, DOI, OpenReview URL, any URL, or a title
    project_id: str = ""
    tags: list[str] = Field(default_factory=list)
    with_pdf: bool = True


@router.post("/papers/add", status_code=201)
def add_paper(body: AddIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        report = ingest.ingest_reference(db, body.ref, project_id=body.project_id or None,
                                         tags=body.tags, with_pdf=body.with_pdf)
    except metadata.ResolveError as e:
        raise HTTPException(400, str(e))
    paper = report.pop("paper")
    db.commit()
    if report.get("created"):
        jobs.on_paper_added(paper.id, paper.title, body.project_id)
    return {**report, "paper": paper.to_dict(full=True), "queued": report.get("created", False)}


class AddBatchIn(BaseModel):
    refs: list[str]
    project_id: str = ""
    tags: list[str] = Field(default_factory=list)
    with_pdf: bool = True
    concurrency: int = 6


_WRITE_BACKOFF = (0.05, 0.15, 0.4, 0.8, 1.5)


def _write_retrying(db: Session, write):  # noqa: ANN001, ANN202
    """Run `write` and commit it, starting over on a lost race.

    A streamed response never reaches the retry middleware in `main` — its
    first bytes are already on the wire — so a batch has to do for each of its
    writes what the middleware does for a whole request. Every paper the batch
    adds queues a parse, and those parses commit while the batch is still
    going: the batch's session has read, cannot upgrade to a write, and SQLite
    says "database is locked" at once. Rolling back drops the stale snapshot,
    and the next attempt usually goes straight through.
    """
    for attempt in range(len(_WRITE_BACKOFF) + 1):
        try:
            out = write()
            db.commit()
            return out
        except Exception as exc:
            db.rollback()
            if attempt == len(_WRITE_BACKOFF) or not is_transient(exc):
                raise
            time.sleep(_WRITE_BACKOFF[attempt])


@router.post("/papers/add-batch")
def add_batch(body: AddBatchIn) -> StreamingResponse:
    """Add many references at once, streaming progress.

    Metadata lookups and PDF downloads run concurrently — they are network-bound
    and independent. Database writes stay on this thread, in completion order.
    """

    def gen():
        db = SessionLocal()
        try:
            refs = [r.strip() for r in body.refs if r.strip()]
            total = len(refs)
            workers = max(1, min(body.concurrency, 12, total or 1))
            yield _sse({"type": "start", "total": total, "concurrency": workers})

            done = 0
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {
                    pool.submit(ingest.prefetch_reference, ref, body.with_pdf): ref
                    for ref in refs
                }
                for fut in as_completed(futures):
                    ref = futures[fut]
                    done += 1
                    try:
                        fetched = fut.result()
                        report = _write_retrying(db, lambda: ingest.persist_reference(
                            db, fetched, project_id=body.project_id or None, tags=body.tags,
                        ))
                        paper = report.pop("paper")
                        if report.get("created"):
                            jobs.on_paper_added(paper.id, paper.title, body.project_id)
                        yield _sse({"type": "item", "i": done, "total": total, "ok": True,
                                    "ref": ref, "paper": paper.to_dict(), **report})
                    except Exception as e:
                        db.rollback()
                        yield _sse({"type": "item", "i": done, "total": total, "ok": False,
                                    "ref": ref, "error": str(e)})

            resolved = _write_retrying(db, lambda: ingest.relink_library(db))
            yield _sse({"type": "done", "relinked": resolved})
        finally:
            db.close()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


class BibtexIn(BaseModel):
    text: str
    project_id: str = ""
    tags: list[str] = Field(default_factory=list)


@router.post("/papers/bibtex", status_code=201)
def add_bibtex(body: BibtexIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    entries = bibtex.parse(body.text)
    if not entries:
        raise HTTPException(400, "no BibTeX entries found in that text")
    created, updated = 0, 0
    out = []
    fresh: list[tuple[str, str]] = []
    for meta in entries:
        paper, was_new = ingest.create_paper(db, meta, project_id=body.project_id or None,
                                             tags=body.tags)
        created += was_new
        updated += (not was_new)
        if was_new:
            fresh.append((paper.id, paper.title))
        out.append(paper.to_dict())
    db.commit()
    for pid, title in fresh:
        jobs.on_paper_added(pid, title, body.project_id)
    return {"created": created, "updated": updated, "papers": out}


@router.post("/papers/upload", status_code=201)
async def upload_pdf(
    file: UploadFile = File(...),
    project_id: str = Form(""),
    title: str = Form(""),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    data = await file.read()
    if not data.startswith(b"%PDF"):
        raise HTTPException(400, "that file is not a PDF")

    filename_title = (file.filename or "Untitled").rsplit(".", 1)[0].replace("_", " ").strip()
    meta: dict[str, Any] = {"title": title or filename_title, "source": "pdf"}
    warnings: list[str] = []
    if not title:
        # The same reading a pasted PDF link gets: the paper's own front matter,
        # confirmed against the catalogues. A filename is what whoever
        # downloaded it happened to call it, and a PDF's embedded title is as
        # often the Word document it was exported from — neither is the paper.
        try:
            better = ingest.metadata_from_pdf(data)
        except Exception as e:
            warnings.append(f"could not read metadata out of the PDF: {e}")
        else:
            if better.get("title"):
                meta = {**better, "source": better.get("source") or "pdf"}

    # Shared with every other import path, so an uploaded file dedupes against
    # the library rather than becoming a second copy of a paper already in it.
    report = ingest.persist_reference(
        db,
        {"ref": file.filename or "", "meta": meta, "pdf": data, "warnings": warnings},
        project_id=project_id or None,
    )
    paper = report.pop("paper")
    db.commit()
    if report.get("created"):
        jobs.on_paper_added(paper.id, paper.title, project_id)
    return {**report, "paper": paper.to_dict(full=True)}


@router.get("/papers/search")
def search_external(q: str, source: str = "arxiv", limit: int = 12) -> dict[str, Any]:
    """Search outside the library, for adding papers you do not have yet."""
    try:
        hits = (metadata.search_arxiv(q, limit) if source == "arxiv"
                else metadata.search_openalex(q, limit))
    except metadata.ResolveError as e:
        raise HTTPException(502, str(e))
    return {"source": source, "query": q, "results": hits}


class PrecaptureIn(BaseModel):
    idea: str
    project_id: str = ""


@router.post("/papers/precapture")
def precapture_papers(body: PrecaptureIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """A starting reading list — key, recent, popular — from a project's idea."""
    if len(body.idea.strip()) < 8:
        raise HTTPException(400, "Say a little more about the idea — a sentence at least.")
    return precapture.run(db, body.idea, project_id=body.project_id)


class WhatsNewIn(BaseModel):
    project_id: str
    months: int = 6


@router.post("/papers/whats-new")
def whats_new(body: WhatsNewIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Recent work on a project's topic from top venues, top labs, or already well cited."""
    if not body.project_id:
        raise HTTPException(400, "Which project?")
    return whatsnew.run(db, body.project_id, months=body.months)


class LookupIn(BaseModel):
    query: str
    project_id: str = ""
    # Also search by description: DeepSeek's web search and a model's guess.
    ai: bool = False
    # Also list the library's own papers the words fit.
    library: bool = False


@router.post("/papers/lookup")
def lookup_papers(body: LookupIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """`/search` in the reader: a paper by name, id or link, or papers on a topic."""
    return lookup.search(db, body.query, project_id=body.project_id, ai=body.ai, library=body.library)


@router.get("/papers/{pid}/related")
def related_papers(pid: str, project_id: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """`/related` in the reader: the work that cites this paper, most cited first."""
    get_paper(db, pid)
    return lookup.related(db, pid, project_id=project_id)


# --------------------------------------------------------------------------
# Zotero
# --------------------------------------------------------------------------


class ZoteroIn(BaseModel):
    project_id: str = ""
    limit: int = 200
    tag: str = ""
    with_pdf: bool = True
    with_notes: bool = True


@router.get("/zotero/preview")
def zotero_preview(limit: int = 20, tag: str = "") -> dict[str, Any]:
    try:
        return zotero_sync.preview(limit=limit, tag=tag or None)
    except zotero_sync.ZoteroError as e:
        raise HTTPException(400, str(e))


@router.post("/zotero/import")
def zotero_import(body: ZoteroIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        report = zotero_sync.import_library(
            db, project_id=body.project_id or None, limit=body.limit,
            tag=body.tag or None, with_pdf=body.with_pdf, with_notes=body.with_notes,
        )
    except zotero_sync.ZoteroError as e:
        raise HTTPException(400, str(e))
    ingest.relink_library(db)
    db.commit()
    for p in report.pop("created_papers", []):
        jobs.on_paper_added(p["id"], p["title"], body.project_id)
    return report


class ParseMissingIn(BaseModel):
    project_id: str = ""
    limit: int = 200


@router.post("/papers/parse-missing")
def parse_missing(body: ParseMissingIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Queue an advance-record parse for everything in scope that lacks one.

    The catch-up button for a library imported before automation was on.
    """
    papers = ingest.project_papers(db, body.project_id or None)
    done = {a.paper_id for a in db.scalars(select(Analysis)).all()}
    todo = [p for p in papers if p.id not in done][: max(1, body.limit)]
    queued = 0
    for p in todo:
        if jobs.enqueue(
            "parse_paper",
            {"paper_id": p.id, "project_id": body.project_id},
            label=f"parse · {p.title[:60]}",
            project_id=body.project_id,
            coalesce_key=f"parse:{p.id}",
        ):
            queued += 1
    return {"queued": queued, "unparsed": len(todo)}


# --------------------------------------------------------------------------
# one paper
# --------------------------------------------------------------------------


def full_paper(db: Session, p: Paper) -> dict[str, Any]:
    """The whole record, including the things that live beside the row.

    Every endpoint that hands a single paper back goes through here. They used
    not to: editing one returned a payload without `analyzed`, so saving a typo
    in the title made the app believe the paper had never been parsed and offer
    to spend another model call on it.
    """
    analysis = ingest.analyses_for(db, [p.id]).get(p.id)
    preds = predecessors_svc.of(db, p, analysis)
    # The first time, the paper's citations were counted from its PDF and kept
    # on the paper; keep them for good.
    if db.is_modified(p):
        db.commit()
    return p.to_dict(full=True, extra={
        "analysis": analysis.to_dict() if analysis else None,
        # The same shape the listing draws its chips from. This used to be a
        # list of bare project ids, which could answer "is it in the project I
        # am looking at?" and nothing else — not what the others are called, so
        # not where else it lives, so not whether it is filed anywhere at all.
        "projects": _filing(db, [p.id]).get(p.id, []),
        "analyzed": analysis is not None,
        # The paper in the app's six parts — motivation, hypothesis, problem,
        # method, results, limitations — from the AI read, else the parse.
        "structure": structure.parts_of(p, analysis),
        # The (up to) three papers that sparked this one — services/predecessors.py.
        "predecessors": preds,
    })


@router.get("/papers/{pid}")
def read_paper(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return full_paper(db, get_paper(db, pid))


class PaperPatch(BaseModel):
    title: str | None = None
    authors: list[str] | None = None
    year: int | None = None
    venue: str | None = None
    abstract: str | None = None
    doi: str | None = None
    arxiv_id: str | None = None
    url: str | None = None
    pdf_url: str | None = None
    status: str | None = None
    rating: int | None = None
    starred: bool | None = None
    anchor: bool | None = None
    tags: list[str] | None = None


@router.patch("/papers/{pid}")
def patch_paper(pid: str, body: PaperPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    data = body.model_dump(exclude_none=True)
    tags = data.pop("tags", None)
    # A paper with no title is unfindable everywhere else in the app — the map,
    # the search, the reference matcher — so refuse rather than accept it.
    if "title" in data and not str(data["title"]).strip():
        raise HTTPException(400, "a paper needs a title")
    if "title" in data:
        data["title"] = str(data["title"]).strip()
    if "year" in data and data["year"] is not None and not (0 < int(data["year"]) < 2200):
        raise HTTPException(400, "year looks wrong")
    # The column is an int and the wire says true/false; store the int, so a
    # row written through this route sorts and filters like every other.
    if "starred" in data:
        data["starred"] = int(bool(data["starred"]))
    if "anchor" in data:
        data["anchor"] = int(bool(data["anchor"]))
    # Unread (undecided), and the work board's four columns. "skimmed" is read now.
    if "status" in data:
        data["status"] = {"skimmed": "read"}.get(data["status"], data["status"])
        if data["status"] not in _STATE_FILL:
            raise HTTPException(400, f"reading state is one of: {', '.join(_STATE_FILL)}")
    for k, v in data.items():
        setattr(p, k, v)
    if tags is not None:
        p.tags.clear()
        seen: set[str] = set()
        for name in tags:
            name = (name or "").strip()[:64]
            if not name:
                continue
            key = name.lower()
            if key in seen:
                continue
            seen.add(key)
            tag = (
                db.scalar(select(Tag).where(func.lower(Tag.name) == key)) or Tag(name=name)
            )
            db.add(tag)
            db.flush()
            p.tags.append(tag)
    p.updated_at = utcnow()
    db.commit()
    if tags is not None:
        prune_orphan_tags(db)
    return full_paper(db, p)


class StarIn(BaseModel):
    paper_ids: list[str] = Field(default_factory=list)
    starred: bool = True


@router.post("/papers/star")
def set_starred(body: StarIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Put a run of papers on the star shelf, or take them off it.

    One call rather than one PATCH per paper. The shelf is worked in handfuls —
    a keypress over a working set of a dozen rows — and a dozen round trips
    would leave the table visibly half-starred for as long as they took to
    land, in whatever order they happened to land in.

    The direction is given, never toggled per paper: a caller that means "star
    these" gets all of them starred, rather than a flip that turns half of them
    off because they were already on.
    """
    if not body.paper_ids:
        return {"changed": 0, "starred": body.starred, "missing": []}
    rows = db.scalars(select(Paper).where(Paper.id.in_(body.paper_ids))).all()
    changed = 0
    for p in rows:
        if bool(p.starred) == body.starred:
            continue
        p.starred = int(body.starred)
        p.updated_at = utcnow()
        changed += 1
    db.commit()
    return {
        "changed": changed,
        "starred": body.starred,
        "missing": sorted(set(body.paper_ids) - {p.id for p in rows}),
    }


class AnchorIn(BaseModel):
    paper_ids: list[str] = Field(default_factory=list)
    anchor: bool = True


@router.post("/papers/anchor")
def set_anchor(body: AnchorIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Mark papers as ones you know well — or unmark them. A direction, not a toggle."""
    rows = db.scalars(select(Paper).where(Paper.id.in_(body.paper_ids))).all() if body.paper_ids else []
    changed = 0
    for p in rows:
        if bool(p.anchor) != body.anchor:
            p.anchor = int(body.anchor)
            p.updated_at = utcnow()
            changed += 1
    db.commit()
    return {"changed": changed, "anchor": body.anchor}


class RefreshIn(BaseModel):
    """`ref` overrides what we resolve from; blank means "use what the paper
    already knows about itself"."""
    ref: str = ""
    overwrite: bool = True


@router.post("/papers/{pid}/refresh")
def refresh_paper(pid: str, body: RefreshIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Resolve this paper's metadata again and apply what comes back.

    The repair path for a record that landed badly — a bare URL where the title
    should be, no authors, no year — which happens when the source was
    unreachable at import time. Tries the most specific identifier first: an
    arXiv id or DOI names exactly one paper, a URL usually does, and the title
    is a last resort because it can match the wrong work.
    """
    p = get_paper(db, pid)
    ref = body.ref.strip() or p.arxiv_id or p.doi or p.url or p.pdf_url or p.title
    if not ref:
        raise HTTPException(400, "nothing to resolve this paper from")
    try:
        meta = metadata.resolve(ref)
    except metadata.ResolveError as e:
        meta = None
        if not ingest.pdf_abs_path(p):
            raise HTTPException(422, f"could not resolve: {e}")

    changed = ingest.refresh_paper(p, meta, overwrite=body.overwrite) if meta else []
    source = "web"

    # The stored file is the last authority, and often the best one: a paper
    # added as a bare PDF link has no landing page and no identifier to look up,
    # but the title is printed on its own first page.
    path = ingest.pdf_abs_path(p)
    if not changed and path is not None:
        try:
            from_file = ingest.metadata_from_pdf(path)
        except Exception as e:
            if meta is None:
                raise HTTPException(422, f"could not read metadata out of the PDF: {e}")
        else:
            more = ingest.refresh_paper(p, from_file, overwrite=body.overwrite)
            if more:
                changed, source = more, "pdf"

    db.commit()
    return {"paper": full_paper(db, p), "changed": changed,
            "resolved_from": ref, "via": source}


class DeleteBatchIn(BaseModel):
    paper_ids: list[str]


@router.post("/papers/delete-batch")
def delete_papers(body: DeleteBatchIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Delete several papers at once, with what went down with them.

    Highlights, notes and the parsed advance record cascade from the paper, so
    the counts come back in the response — the caller is expected to have shown
    them *before* asking, and this is what actually happened.
    """
    if not body.paper_ids:
        return {"deleted": 0, "marks": 0, "notes": 0, "analyses": 0, "missing": []}
    rows = db.scalars(select(Paper).where(Paper.id.in_(set(body.paper_ids)))).all()
    found = {p.id for p in rows}
    tally = {
        "deleted": len(rows),
        "marks": sum(len(p.annotations) for p in rows),
        "notes": sum(len(p.notes) for p in rows),
        "analyses": len(ingest.analyses_for(db, list(found))),
        "missing": [pid for pid in body.paper_ids if pid not in found],
    }
    for p in rows:
        db.delete(p)
    db.commit()
    prune_orphan_tags(db)
    return tally


@router.delete("/papers/{pid}")
def delete_paper(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    db.delete(p)
    db.commit()
    prune_orphan_tags(db)
    return {"deleted": pid}


@router.get("/papers/{pid}/similar")
def similar(pid: str, project: str | None = None, top: int = 8,
            db: Session = Depends(get_db)) -> dict[str, Any]:
    papers = ingest.project_papers(db, project)
    if all(p.id != pid for p in papers):
        papers = list(papers) + [get_paper(db, pid)]
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    return {"similar": embed.nearest(papers, pid, analyses, top=top)}


@router.get("/papers/{pid}/neighbours")
def neighbours(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The five papers in the library most like this one, and how they compare."""
    return {"neighbours": similar_svc.top(db, get_paper(db, pid))}


class ExplainIn(BaseModel):
    project_id: str = ""


@router.post("/papers/{pid}/neighbours/explain")
def explain_neighbours(pid: str, body: ExplainIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    paper = get_paper(db, pid)
    pid, title = paper.id, paper.title
    missing = any(not n["gist"] for n in similar_svc.top(db, paper))
    db.rollback()
    if not missing:
        return {"job_id": ""}
    jobs.enqueue("similar", {"paper_id": pid}, label=f"compare · {title[:60]}",
                 project_id=body.project_id, coalesce_key=f"similar:{pid}")
    running = db.scalar(select(Job).where(Job.coalesce_key == f"similar:{pid}")
                        .order_by(Job.created_at.desc()))
    return {"job_id": running.id if running else ""}


@router.get("/papers/{pid}/standing")
def paper_standing(pid: str, refresh: bool = False, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Venue, labs, citations and notable authors — looked up on OpenAlex (or
    Semantic Scholar when OpenAlex cannot answer) the first time it is asked
    for, and again once the record is old."""
    p = get_paper(db, pid)
    error = ""
    if refresh or standing_svc.stale(p):
        try:
            standing_svc.refresh(db, p)
        except metadata.ResolveError as e:
            db.rollback()
            error = ("OpenAlex's daily quota is used up and Semantic Scholar is busy; try again later."
                     if "429" in str(e) else f"The lookup did not answer ({e}).")
        except Exception as e:  # offline, timeout: show what is stored
            db.rollback()
            error = f"The lookup did not answer ({type(e).__name__})."
    return {"standing": standing_svc.summary(p), "error": error}


class ShareIn(BaseModel):
    paper_ids: list[str]


@router.post("/share")
def share_papers(body: ShareIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Each paper with a link, a byline and one sentence — for sending outside."""
    return {"papers": share_svc.entries(db, body.paper_ids[:200])}


class StandingFill(BaseModel):
    project: str = ""


@router.post("/standing/fill")
def fill_standing(body: StandingFill, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Look up every paper (in a project, or the library) that has no standing yet."""
    ids = standing_svc.missing(db, body.project)
    if not ids:
        return {"queued": 0}
    job = jobs.enqueue("standing", {"paper_ids": ids}, label=f"look up standing · {len(ids)} papers",
                       project_id=body.project, coalesce_key=f"standing:{body.project or 'all'}")
    return {"queued": len(ids) if job else 0}


@router.get("/papers/{pid}/bibtex", response_class=Response)
def paper_bibtex(pid: str, db: Session = Depends(get_db)) -> Response:
    return Response(bibtex.render(get_paper(db, pid)), media_type="text/plain")


# --------------------------------------------------------------------------
# PDF plumbing
# --------------------------------------------------------------------------


EDITIONS = ("", "zh", "fine")
