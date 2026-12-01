"""Reading a paper with the model: the guided read, the fine read, Ask,
notes, summaries and the advance record."""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import SessionLocal, get_db
from ..models import Analysis, Note, Paper, PaperLink, utcnow
from ..services import cited, guide, ingest, jobs, prompts, webread
from ..services.llm import LLMError, complete, vision_route
from ..services.llm import get_provider as llm_provider
from .papers import _sse, _write_retrying, get_paper

router = APIRouter(tags=["reading"])


# --------------------------------------------------------------------------
# guided reading
# --------------------------------------------------------------------------


class GuideIn(BaseModel):
    provider: str = ""
    # One server often serves several models; which one is a per-job decision.
    model: str = ""
    background: bool = True
    # Ask even though nothing it is read from has changed.
    again: bool = False
    # Wait for the provider's off-peak hours (half price) rather than run now.
    offpeak: bool = False


@router.get("/papers/{pid}/guide")
def read_guide(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return guide.stored(db, get_paper(db, pid))


@router.post("/papers/{pid}/guide")
def make_guide(pid: str, body: GuideIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Build the story and place the beacons.

    Backgrounded by default: it is a single large call, and the point of the
    feature is that the reader starts reading immediately while the map is drawn
    behind them.
    """
    p = get_paper(db, pid)
    if not body.again and guide.read_before(db, p, provider=body.provider or None, model=body.model or None):
        saved = p.meta["guide"]
        return {"queued": False, "unchanged": True, "model": saved.get("model", ""), "at": saved.get("created_at", "")}
    if body.background:
        job = jobs.enqueue(
            "guide",
            {"paper_id": p.id, "provider": body.provider, "model": body.model, "again": body.again},
            label=f"guiding · {p.title[:48]}",
            coalesce_key=f"guide:{p.id}",
            offpeak="asked" if body.offpeak else False,
        )
        return {"queued": True, "job_id": job.id if job else "", "already_running": job is None,
                "held_until": job.run_after if job else ""}
    try:
        return {"queued": False, **guide.generate(db, p, provider=body.provider or None,
                                                  model=body.model or None, again=body.again)}
    except LLMError as e:
        raise HTTPException(502, str(e))


@router.post("/papers/{pid}/guide/anchor-view")
def make_anchor_view(pid: str, body: GuideIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Explain this paper through the anchors most like it. One call, no re-read."""
    p = get_paper(db, pid)
    if not (p.meta or {}).get("guide"):
        raise HTTPException(409, "read the paper first: the comparison is written into its guide")
    job = jobs.enqueue(
        "guide",
        {"paper_id": p.id, "provider": body.provider, "model": body.model, "only": "anchor_view"},
        label=f"through your anchors · {p.title[:44]}",
        coalesce_key=f"guide:{p.id}",
    )
    return {"queued": True, "job_id": job.id if job else "", "already_running": job is None}


@router.post("/papers/{pid}/guide/anchors")
def make_anchors(pid: str, body: GuideIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The research question and anchor questions, for a guide written before them."""
    p = get_paper(db, pid)
    if not (p.meta or {}).get("guide"):
        raise HTTPException(409, "read the paper first: the anchors are written into its guide")
    job = jobs.enqueue(
        "guide",
        {"paper_id": p.id, "provider": body.provider, "model": body.model, "only": "upgrade"},
        label=f"add questions & notes · {p.title[:44]}",
        coalesce_key=f"guide:{p.id}",
    )
    return {"queued": True, "job_id": job.id if job else "", "already_running": job is None}


@router.get("/papers/{pid}/fine-read")
def read_fine_read(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    from ..services import fine_read, fine_read_pdf

    p = get_paper(db, pid)
    return {"fine_read": fine_read.stored(p),
            # The title block it is typeset under, like the paper's own.
            "paper": {"title": p.title, "authors": fine_read_pdf._authors(p), "venue": fine_read_pdf._venue(p)}}


@router.get("/papers/{pid}/fine-read/pdf")
def fine_read_pdf_file(pid: str, again: bool = False, db: Session = Depends(get_db)):
    """The fine read typeset as a short paper (LaTeX when installed), kept
    beside the paper's PDF and made again only when the read changes."""
    from ..services import fine_read, fine_read_pdf

    p = get_paper(db, pid)
    if not fine_read.stored(p):
        raise HTTPException(404, "this paper has no fine read yet")
    out = fine_read_pdf.ensure(db, p, force=again)
    name = re.sub(r'[\\/:*?"<>|]+', " ", p.title or p.id).strip()[:100] or p.id
    return FileResponse(out, media_type="application/pdf", filename=f"{name} — fine read.pdf",
                        content_disposition_type="inline")


@router.post("/papers/{pid}/fine-read")
def make_fine_read(pid: str, body: GuideIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The paper retold as a short story, section by section. Always in the
    background: two model calls, about half a minute."""
    p = get_paper(db, pid)
    job = jobs.enqueue(
        "fine_read",
        {"paper_id": p.id, "provider": body.provider, "model": body.model},
        label=f"fine read · {p.title[:48]}",
        coalesce_key=f"fine_read:{p.id}",
        offpeak="asked" if body.offpeak else False,
    )
    return {"queued": True, "job_id": job.id if job else "", "already_running": job is None,
            "held_until": job.run_after if job else ""}


@router.delete("/papers/{pid}/guide")
def drop_guide(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    n = guide.clear(db, p)
    meta = dict(p.meta or {})
    meta.pop("guide", None)
    p.meta = meta
    db.commit()
    return {"removed": n}


class AskIn(BaseModel):
    # Not `dict[str, str]` any more: a question can carry the picture it is
    # about, under `images`, as `{"media_type": ..., "data": "<base64>"}`.
    messages: list[dict[str, Any]]
    provider: str = ""
    model: str = ""
    # "diagram" for /diagram: the answer is a Mermaid diagram plus a few notes.
    mode: str = ""


# A picture costs orders of magnitude more than the sentence beside it, and a
# reader can paste a twelve-megapixel retina screenshot without noticing they
# did. The panel downsamples before it sends; these are the backstop for
# everything that does not come from the panel.
MAX_ASK_IMAGES = 4

MAX_IMAGE_BYTES = 6_000_000

IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}


def _with_images(messages: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int, int]:
    """The thread, with the pictures kept on the question actually being asked.

    Earlier turns keep their words and lose their images. Re-sending every
    screenshot in a conversation on every question is how a local box with an
    8k window runs out of room to read the paper — and it buys nothing: what
    was said about an image two questions ago is still in the transcript, and
    that is what the model needs to follow the thread, not the image again.

    Returns the cleaned messages, how many pictures survived, and how many were
    turned away — the second number is worth showing, because a screenshot that
    silently did not arrive looks exactly like a model that ignored it.
    """
    last_user = max((i for i, m in enumerate(messages) if m.get("role") == "user"), default=-1)
    out: list[dict[str, Any]] = []
    kept = dropped = 0
    for i, m in enumerate(messages):
        msg: dict[str, Any] = {"role": str(m.get("role") or ""),
                               "content": str(m.get("content") or "")}
        raw = m.get("images") or []
        if raw and i == last_user:
            good = []
            for img in raw[:MAX_ASK_IMAGES]:
                data = str((img or {}).get("data") or "")
                mt = str((img or {}).get("media_type") or "image/png").lower()
                # base64 is 4 characters per 3 bytes; near enough to reject on.
                if not data or mt not in IMAGE_TYPES or len(data) // 4 * 3 > MAX_IMAGE_BYTES:
                    dropped += 1
                    continue
                good.append({"data": data, "media_type": mt})
            dropped += max(0, len(raw) - MAX_ASK_IMAGES)
            if good:
                msg["images"] = good
                kept += len(good)
        elif raw and not msg["content"]:
            # An older picture, remembered as the fact that there was one.
            plural = "" if len(raw) == 1 else "s"
            msg["content"] = f"({len(raw)} screenshot{plural}, shown earlier)"
        out.append(msg)
    return out, kept, dropped


@router.post("/papers/{pid}/ask")
def ask_paper(pid: str, body: AskIn) -> StreamingResponse:
    """Answer a question about this paper, streamed.

    Streamed because the reader is sitting in front of it waiting: a cheap model
    takes ten seconds to finish an answer whose first sentence usually settles
    the question.
    """
    def gen():
        db = SessionLocal()
        try:
            p = db.get(Paper, pid)
            if p is None:
                yield _sse({"type": "error", "error": f"no paper '{pid}'"})
                return
            history, pictures, dropped = _with_images(body.messages)
            # Resolved before the context is built, because how much of the
            # paper can be sent is a property of the model that will read it.
            provider = llm_provider(body.provider or None, task="ask")
            model = body.model or provider.model
            swapped = ""
            if pictures:
                # A model that cannot see does not say so — it answers from the
                # words and sounds exactly as sure of itself. So the picture
                # decides which model gets the question, and the reader is told
                # when that was not the one in the picker.
                name, seeing, swapped = vision_route(provider.name, model)
                if name != provider.name or seeing != model:
                    provider = llm_provider(name)
                    model = seeing or provider.model
            mode = body.mode if body.mode in ("diagram",) else ""
            # Links in the question are read before the model is asked: "here
            # is the repo, how large is the MLP?" is a question about the repo.
            question = next((str(m.get("content") or "") for m in reversed(history)
                             if m.get("role") == "user"), "")
            pages: list[dict[str, Any]] = []
            if webread.urls_in(question):
                yield _sse({"type": "reading", "urls": webread.urls_in(question)})
                pages = webread.read_all(question)
            # @-citations in the thread — another paper, a comment, a note, an
            # idea, a concept — are read in, so a question can reach past this paper.
            cited_text, cited_read = cited.context(
                db, [str(m.get("content") or "") for m in history[-10:] if m.get("role") == "user"], skip_paper=pid)
            msgs, counts = guide.ask_messages(db, p, history, provider=provider.name, model=model,
                                              mode=mode, web=webread.as_context(pages) if pages else "",
                                              cited=cited_text)
            if cited_read:
                counts["cited"] = cited_read
            if pages:
                counts["web"] = [{"url": x["url"], "label": x.get("label", ""),
                                  "files": len(x.get("files") or []), "error": x.get("error", "")}
                                 for x in pages]
            yield _sse({"type": "context", **counts,
                        **({"images": pictures, "seen_by": model} if pictures else {}),
                        **({"images_dropped": dropped} if dropped else {}),
                        **({"vision_note": swapped} if swapped else {})})
            said = []
            # A diagram is code plus notes; the code alone can run past the
            # budget a prose answer needs, and a cut-off diagram does not parse.
            for chunk in provider.stream(msgs, temperature=0.2 if mode else 0.3,
                                          max_tokens=2600 if mode else 1400,
                                          model=model or None):
                if chunk.kind == "content":
                    said.append(chunk.text)
                    yield _sse({"type": "delta", "text": chunk.text})
                elif chunk.kind == "thought":
                    # Forwarded so a long silence reads as work rather than a
                    # hang, and so there is something to interrupt: the stop
                    # button only reaches the model on the next frame sent.
                    yield _sse({"type": "thinking", "text": chunk.text})
                else:
                    yield _sse({"type": chunk.kind})
            if not "".join(said).strip():
                # Same reason as the library-wide ask: an empty stream that ends
                # cleanly reads as "the model had nothing to say about your
                # paper", which is almost never what happened.
                yield _sse({"type": "error", "error":
                            f"{model or provider.model} returned nothing. A local model "
                            f"may still be loading — try again — or send this to another one."})
                return
            yield _sse({"type": "done", "model": model or provider.model,
                        "provider": provider.name})
        except LLMError as e:
            yield _sse({"type": "error", "error": str(e)})
        except Exception as e:  # a broken stream must still close cleanly
            yield _sse({"type": "error", "error": f"{type(e).__name__}: {e}"})
        finally:
            db.close()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# --------------------------------------------------------------------------
# notes
# --------------------------------------------------------------------------


class NoteIn(BaseModel):
    kind: str = "manual"
    title: str = ""
    content: str = ""
    project_id: str = ""
    # Set when the note came out of a conversation with a model rather than
    # from the reader's own hand — the note is theirs either way, but which
    # model said it is part of reading it back.
    model: str = ""
    # The page it is about, 1-based; 0 for a note about the paper as a whole.
    anchor_page: int = 0


@router.get("/papers/{pid}/notes")
def list_notes(pid: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    return [n.to_dict() for n in sorted(get_paper(db, pid).notes,
                                        key=lambda n: n.created_at, reverse=True)]


@router.post("/papers/{pid}/notes", status_code=201)
def add_note(pid: str, body: NoteIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    get_paper(db, pid)
    note = Note(paper_id=pid, kind=body.kind, title=body.title, content=body.content,
                project_id=body.project_id, model=body.model, anchor_page=body.anchor_page)
    db.add(note)
    db.commit()
    return note.to_dict()


class NotePatch(BaseModel):
    title: str | None = None
    content: str | None = None
    pinned: bool | None = None
    # 0 is a real value here — it is how a note is unpinned from its page — so
    # this has to be nullable rather than defaulted, or clearing an anchor
    # would be indistinguishable from not mentioning it.
    anchor_page: int | None = None


@router.patch("/notes/{nid}")
def patch_note(nid: str, body: NotePatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    note = db.get(Note, nid)
    if note is None:
        raise HTTPException(404, f"no note '{nid}'")
    data = body.model_dump(exclude_none=True)
    if "pinned" in data:
        data["pinned"] = int(data["pinned"])
    for k, v in data.items():
        setattr(note, k, v)
    note.updated_at = utcnow()
    db.commit()
    return note.to_dict()


@router.delete("/notes/{nid}")
def delete_note(nid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    note = db.get(Note, nid)
    if note is None:
        raise HTTPException(404, f"no note '{nid}'")
    db.delete(note)
    db.commit()
    return {"deleted": nid}


class SummarizeIn(BaseModel):
    prompt: str = "one_pager"
    provider: str = ""
    save: bool = True


@router.post("/papers/{pid}/summarize")
def summarize(pid: str, body: SummarizeIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    spec = prompts.REGISTRY.get(body.prompt)
    if spec is None or spec.kind != "markdown":
        raise HTTPException(400, f"'{body.prompt}' is not a note-writing prompt")
    ctx = prompts.paper_context(p, fulltext_chars=26000)
    try:
        res = complete(spec.render(paper_context=ctx), system=spec.system,
                       provider=body.provider or None, task=spec.task,
                       temperature=spec.temperature, max_tokens=spec.max_tokens)
    except LLMError as e:
        raise HTTPException(400, str(e))
    note = None
    if body.save:
        note = Note(paper_id=p.id, kind=body.prompt,
                    title=f"{spec.label} — {p.title[:80]}",
                    content=res.text, model=res.model)
        db.add(note)
        db.commit()
    return {"content": res.text, "model": res.model,
            "note": note.to_dict() if note else None}


# --------------------------------------------------------------------------
# analysis
# --------------------------------------------------------------------------


class AnalyzeIn(BaseModel):
    provider: str = ""
    again: bool = False
    mine_references: bool = True


@router.post("/papers/{pid}/analyze")
def analyze(pid: str, body: AnalyzeIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    try:
        analysis = ingest.analyze_paper(db, p, provider=body.provider or None, again=body.again)
    except ingest.IngestError as e:
        raise HTTPException(400, str(e))
    unchanged = getattr(analysis, "was_cached", False)
    cited = ingest.links_from_references(db, p) if body.mine_references else 0
    db.commit()
    links = db.scalars(select(PaperLink).where(PaperLink.dst_paper_id == p.id)).all()
    return {"analysis": analysis.to_dict(),
            "links": [l.to_dict() for l in links],
            "cited_matches": cited, "unchanged": unchanged}


class AnalyzeBatchIn(BaseModel):
    paper_ids: list[str] = Field(default_factory=list)
    project_id: str = ""
    only_missing: bool = True
    provider: str = ""
    mine_references: bool = True
    concurrency: int = 4


@router.post("/papers/analyze-batch")
def analyze_batch(body: AnalyzeBatchIn) -> StreamingResponse:
    """Parse many papers into advance records, streaming one event per paper.

    One model call per paper, and the calls are independent, so they run
    concurrently — a hundred-paper library is minutes rather than an hour.
    Prompts are built and results are written on this thread; only the HTTP
    call is farmed out.
    """

    def gen():
        db = SessionLocal()
        try:
            if body.paper_ids:
                papers = db.scalars(select(Paper).where(Paper.id.in_(body.paper_ids))).all()
            else:
                papers = ingest.project_papers(db, body.project_id or None)
            if body.only_missing:
                already = {a.paper_id for a in db.scalars(select(Analysis)).all()}
                papers = [p for p in papers if p.id not in already]

            total = len(papers)
            workers = max(1, min(body.concurrency, 8, total or 1))
            yield _sse({"type": "start", "total": total, "concurrency": workers})

            requests = {p.id: ingest.analysis_request(p) for p in papers}
            by_id = {p.id: p for p in papers}
            done = 0
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {
                    pool.submit(ingest.analysis_call, sys_p, user_p, body.provider or None): pid
                    for pid, (sys_p, user_p) in requests.items()
                }
                for fut in as_completed(futures):
                    pid = futures[fut]
                    paper = by_id[pid]
                    done += 1
                    try:
                        data, model, cached = fut.result()
                        if not cached or pid not in ingest.analyses_for(db, [pid]):
                            ingest.persist_analysis(db, paper, data, model)
                        if body.mine_references:
                            ingest.links_from_references(db, paper)
                        db.commit()
                        yield _sse({"type": "item", "i": done, "total": total, "ok": True,
                                    "paper_id": pid, "title": paper.title})
                    except Exception as e:
                        db.rollback()
                        yield _sse({"type": "item", "i": done, "total": total, "ok": False,
                                    "paper_id": pid, "title": paper.title, "error": str(e)})

            resolved = _write_retrying(db, lambda: ingest.relink_library(db))
            yield _sse({"type": "done", "relinked": resolved})
        finally:
            db.close()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.get("/papers/{pid}/analysis")
def read_analysis(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    get_paper(db, pid)
    analysis = ingest.analyses_for(db, [pid]).get(pid)
    if analysis is None:
        raise HTTPException(404, "this paper has not been analysed yet")
    return analysis.to_dict()
