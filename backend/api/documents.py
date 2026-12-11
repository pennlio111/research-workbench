"""A paper's documents: its PDF and editions (the Chinese translation, the
fine read typeset as a short paper), page images, words, links, and find."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import Job, Paper
from ..services import ingest, jobs, metadata, pdf
from ..services import translate as translate_svc
from .papers import EDITIONS, get_paper

router = APIRouter(tags=["documents"])


def _doc_path(p: Paper, ed: str = ""):
    """The file a reader is looking at: the paper as published, its Chinese
    edition (the same pages), or its fine read typeset as a short paper (pages
    of its own). Every page-addressed call works on any of them. None when
    that edition does not exist."""
    if ed not in EDITIONS:
        raise HTTPException(400, f"unknown edition '{ed}'")
    if ed == "fine":
        from sqlalchemy.orm import object_session

        from ..services import fine_read_pdf

        return fine_read_pdf.ensure(object_session(p), p)
    src = ingest.pdf_abs_path(p)
    if not ed or src is None:
        return src
    out = translate_svc.output_path(src)
    return out if out.exists() else None


@router.get("/papers/{pid}/pdf")
def serve_pdf(pid: str, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), db: Session = Depends(get_db)):
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    return FileResponse(path, media_type="application/pdf", filename=f"{p.id}.pdf")


# --------------------------------------------------------------------------
# Chinese edition
# --------------------------------------------------------------------------


class TranslateIn(BaseModel):
    provider: str = ""
    # Ask the model afresh rather than reuse the replies kept from last time.
    again: bool = False
    # Wait for the provider's off-peak hours (half price) rather than run now.
    offpeak: bool = False


def _translation_job(db: Session, pid: str) -> Job | None:
    return db.scalar(select(Job).where(Job.coalesce_key == f"translate:{pid}").order_by(Job.created_at.desc()).limit(1))


@router.get("/papers/{pid}/translation")
def translation_state(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Whether the Chinese edition exists, and how far along it is if not."""
    p = get_paper(db, pid)
    src = ingest.pdf_abs_path(p)
    out = translate_svc.output_path(src) if src else None
    ready = bool(out and out.exists())
    job = _translation_job(db, pid)
    held = bool(job and job.status == "queued" and job.run_after)
    running = bool(job and job.status in ("queued", "running")) and not held
    state = "held" if held else "running" if running else "ready" if ready else "error" if job and job.status == "error" else "none"
    return {
        "state": state,
        "ready": ready,
        "has_pdf": src is not None,
        # The original replaced since it was translated: the edition is of another file.
        "stale": bool(ready and src and out.stat().st_mtime < src.stat().st_mtime),
        "progress": translate_svc.progress(pid) if running else None,
        "error": job.detail if job and job.status == "error" else "",
        "job_id": job.id if job else "",
        "held_until": job.run_after if held else "",
        "result": (job.result or {}) if job and job.status == "done" else {},
    }


@router.post("/papers/{pid}/translate")
def translate_paper(pid: str, body: TranslateIn | None = None, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Queue the Chinese edition. Backgrounded: a paper is a few hundred
    passages, a minute or two of model calls."""
    body = body or TranslateIn()
    p = get_paper(db, pid)
    if ingest.pdf_abs_path(p) is None:
        raise HTTPException(400, "no PDF stored for this paper — fetch or upload it first")
    if (why := translate_svc.too_long(ingest.pdf_abs_path(p))):
        raise HTTPException(400, why)
    job = jobs.enqueue(
        "translate_pdf",
        {"paper_id": p.id, "provider": body.provider, "again": body.again},
        label=f"translate · {p.title[:56]}",
        coalesce_key=f"translate:{p.id}",
        offpeak="asked" if body.offpeak else False,
    )
    return {"queued": job is not None, "job_id": job.id if job else "", "already_running": job is None,
            "held_until": job.run_after if job else ""}


@router.get("/papers/{pid}/pdf/zh")
def serve_pdf_zh(pid: str, db: Session = Depends(get_db)):
    p = get_paper(db, pid)
    src = ingest.pdf_abs_path(p)
    out = translate_svc.output_path(src) if src else None
    if out is None or not out.exists():
        raise HTTPException(404, "this paper has not been translated yet")
    name = re.sub(r'[\\/:*?"<>|]+', " ", p.title or p.id).strip()[:120] or p.id
    return FileResponse(out, media_type="application/pdf", filename=f"{name} (中文).pdf",
                        content_disposition_type="inline")


@router.post("/papers/{pid}/fetch-pdf")
def fetch_pdf(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    try:
        ingest.fetch_pdf(p)
    except (metadata.ResolveError, ingest.IngestError) as e:
        raise HTTPException(400, f"{e} — add a PDF link in the details panel, or upload the file")
    chars = ingest.extract_fulltext(p)
    db.commit()
    return {"pdf": True, "fulltext_chars": chars, "page_count": p.page_count}


@router.post("/papers/{pid}/pdf")
async def attach_pdf(pid: str, file: UploadFile = File(...), db: Session = Depends(get_db)) -> dict[str, Any]:
    """The file itself, for a paper whose PDF cannot be fetched (paywalled,
    offline, a title-only record): stored on this paper, not imported as a
    new one, and read for its text like a fetched PDF."""
    p = get_paper(db, pid)
    data = await file.read()
    try:
        ingest.store_pdf_bytes(p, data)
    except ingest.IngestError as e:
        raise HTTPException(400, str(e))
    chars = ingest.extract_fulltext(p)
    db.commit()
    return {"pdf": True, "fulltext_chars": chars, "page_count": p.page_count}


@router.post("/papers/{pid}/extract")
def extract(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    chars = ingest.extract_fulltext(p)
    if not chars:
        raise HTTPException(400, "no PDF stored for this paper")
    db.commit()
    return {"fulltext_chars": chars, "page_count": p.page_count}


@router.get("/papers/{pid}/page/{n}")
def page_png(pid: str, n: int, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), scale: float = Query(2.0, ge=0.5, le=4.0),
             clip: str = Query("", description="x,y,w,h, page-normalised — a figure, not the page"),
             db: Session = Depends(get_db)) -> Response:
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    region = None
    if clip:
        try:
            x, y, w, h = (float(v) for v in clip.split(","))
        except ValueError:
            raise HTTPException(400, "clip is x,y,w,h")
        region = {"x": x, "y": y, "w": w, "h": h}
    try:
        png = pdf.render_page(path, n, scale, region)
    except IndexError as e:
        raise HTTPException(404, str(e))
    return Response(png, media_type="image/png",
                    headers={"Cache-Control": "public, max-age=86400"})


@router.get("/papers/{pid}/words/{n}")
def page_words(pid: str, n: int, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    try:
        return {"page": n, "words": pdf.page_words(path, n)}
    except IndexError as e:
        raise HTTPException(404, str(e))


@router.get("/papers/{pid}/doc")
def doc_meta(pid: str, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    sizes = pdf.page_sizes(path)
    return {"pages": sizes, "outline": pdf.outline(path),
            "page_count": len(sizes) if ed else p.page_count}


@router.get("/papers/{pid}/search")
def search_in_doc(pid: str, q: str, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), limit: int = Query(400, ge=1, le=2000),
                  db: Session = Depends(get_db)) -> dict[str, Any]:
    """Find `q` inside this PDF, with a rect per hit so the reader can point at it."""
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    hits = pdf.search_doc(path, q, limit=limit)
    return {"q": q, "count": len(hits), "truncated": len(hits) >= limit, "hits": hits}


@router.get("/papers/{pid}/links")
def doc_links(pid: str, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), db: Session = Depends(get_db)) -> dict[str, Any]:
    """The paper's own cross-references — citations, figures, tables, footnotes.

    Served for the whole document in one call rather than per page: the links
    are read from the file's annotations, which is cheap, and the reader needs
    them wherever the eye lands next, not only on the page it is rendering.
    """
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    links = pdf.doc_links(path)
    return {"count": len(links), "links": links}


class RegionIn(BaseModel):
    page: int
    x: float
    y: float
    w: float
    h: float


@router.post("/papers/{pid}/region-text")
def region_text(pid: str, body: RegionIn, ed: str = Query("", description="edition: \"\" the original, \"zh\" the Chinese edition"), db: Session = Depends(get_db)) -> dict[str, Any]:
    """The text under a dragged region, so a boxed figure still carries a quote."""
    p = get_paper(db, pid)
    path = _doc_path(p, ed)
    if path is None:
        raise HTTPException(404, "no PDF stored for this paper")
    try:
        return {"text": pdf.region_text(path, body.page, body.x, body.y, body.w, body.h)}
    except IndexError as e:
        raise HTTPException(404, str(e))
