"""The library as one thing: search it, ask it, and write out of it."""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text as sql_text
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..db import SessionLocal, get_db
from ..models import Note
from ..services import corpus, grep, jobs, queue, search
from ..services.llm import LLMError, get_provider

router = APIRouter(tags=["corpus"])


def _sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event)}\n\n"


# --------------------------------------------------------------------------
# search
# --------------------------------------------------------------------------


@router.get("/search")
def search_library(
    q: str = "",
    project: str = "",
    kind: str = "",
    limit: int = Query(60, ge=1, le=300),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Everything in the library that mentions this — pages, notes, marks, parses.

    The index catches up a few papers at a time inside the request and hands the
    rest to a job, so the first search after a big import answers from what is
    already there instead of blocking on a full rebuild.
    """
    kinds = tuple(k for k in kind.split(",") if k) if kind else ()
    out = search.search(db, q, project_id=project, kinds=kinds, limit=limit)
    if out.get("remaining"):
        jobs.enqueue("reindex", {}, label="index the library for search",
                     coalesce_key="reindex")
    return out


@router.get("/grep")
def grep_everything(
    q: str = "",
    regex: bool = False,
    case: bool = False,
    word: bool = False,
    project: str = "",
    kind: str = "",
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """⌘F across the workbench: every line containing this, exactly (services/grep)."""
    kinds = tuple(k for k in kind.split(",") if k)
    try:
        out = grep.grep(db, q, regex=regex, case=case, word=word, kinds=kinds, project_id=project)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if q.strip() and search.stale(db):
        jobs.enqueue("reindex", {}, label="index the library for search", coalesce_key="reindex")
        out["indexing"] = True
    return out


@router.get("/search/stats")
def search_stats(db: Session = Depends(get_db)) -> dict[str, Any]:
    return search.stats(db)


@router.post("/search/reindex")
def search_reindex(full: bool = False, db: Session = Depends(get_db)) -> dict[str, Any]:
    if full:
        search.ensure(db)
        db.execute(sql_text("DELETE FROM corpus_doc"))
        db.commit()
    job = jobs.enqueue("reindex", {}, label="index the library for search",
                       coalesce_key="reindex")
    return {"job_id": job.id if job else None, **search.stats(db)}


# --------------------------------------------------------------------------
# what to read next
# --------------------------------------------------------------------------


@router.get("/reading-queue")
def reading_queue(project: str = "", limit: int = Query(8, ge=1, le=40),
                  include_read: bool = False,
                  db: Session = Depends(get_db)) -> dict[str, Any]:
    return queue.next_up(db, project_id=project, limit=limit, include_read=include_read)


# --------------------------------------------------------------------------
# ask the library
# --------------------------------------------------------------------------


class CorpusAskIn(BaseModel):
    messages: list[dict] = Field(default_factory=list)
    project_id: str = ""
    paper_ids: list[str] = Field(default_factory=list)
    provider: str = ""
    model: str = ""
    limit: int = 18


@router.post("/ask")
def ask_library(body: CorpusAskIn) -> StreamingResponse:
    """Answer a question from across the library, citing the passages used.

    The sources are streamed *before* the answer, on purpose: the reader can see
    what was retrieved while the model is still writing, and can tell straight
    away when the answer is about to be built on the wrong four papers.
    """
    def gen():
        db = SessionLocal()
        try:
            provider = get_provider(body.provider or None, task="ask")
            msgs, sources, counts = corpus.ask_messages(
                db, body.messages, project_id=body.project_id,
                paper_ids=tuple(body.paper_ids), limit=body.limit)
            yield _sse({"type": "sources",
                        "sources": [{k: v for k, v in s.items() if k != "body"}
                                    for s in sources],
                        **counts})
            answer = []
            for chunk in provider.stream(msgs, temperature=0.3, max_tokens=1600,
                                         model=body.model or None):
                if chunk.kind == "content":
                    answer.append(chunk.text)
                    yield _sse({"type": "delta", "text": chunk.text})
                elif chunk.kind == "thought":
                    yield _sse({"type": "thinking", "text": chunk.text})
                else:
                    yield _sse({"type": chunk.kind})
            text = "".join(answer)
            if not text.strip():
                # A model that streams nothing — still loading, or a reasoning
                # model that spent its whole allowance thinking — must not look
                # like an answer of "". Silence is the one failure a reader
                # cannot distinguish from a bug in the app.
                yield _sse({"type": "error", "error":
                            f"{body.model or provider.model} returned nothing. If it is a "
                            f"local model it may still be loading — try again — or send this "
                            f"to a different model."})
                return
            yield _sse({"type": "done",
                        "model": body.model or provider.model,
                        "provider": provider.name,
                        "cited": corpus.cited(text, sources)})
        except LLMError as e:
            yield _sse({"type": "error", "error": str(e)})
        except Exception as e:
            yield _sse({"type": "error", "error": f"{type(e).__name__}: {e}"})
        finally:
            db.close()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# --------------------------------------------------------------------------
# write it out
# --------------------------------------------------------------------------


class SynthesisIn(BaseModel):
    question: str
    project_id: str = ""
    paper_ids: list[str] = Field(default_factory=list)
    provider: str = ""
    model: str = ""
    limit: int = 40
    # Filed as a note on nothing in particular is useless; a synthesis belongs
    # to the project it was asked for.
    save: bool = True


@router.post("/synthesis")
def write_synthesis(body: SynthesisIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The cited literature section, written out of the library.

    Synchronous rather than streamed: this is a document you go and get, not a
    conversation you sit in front of, and it wants the whole answer before it is
    worth reading.
    """
    from ..services.llm import complete

    prompt, sources, counts = corpus.synthesis_prompt(
        db, body.question, project_id=body.project_id,
        paper_ids=tuple(body.paper_ids), limit=body.limit)
    if not sources:
        return {"markdown": "", "sources": [], "detail":
                "nothing in the library matched that — try different words, or widen the scope",
                **counts}

    res = complete(prompt, system=corpus.SYNTH_SYSTEM, provider=body.provider or None,
                   task="analysis", temperature=0.3, max_tokens=3000)
    used = corpus.cited(res.text, sources)
    md = (f"# {body.question}\n\n{res.text.strip()}\n\n"
          f"## Sources\n\n{corpus.bibliography(used or sources, db)}\n\n"
          f"*Written from {counts['n_sources']} passages across {counts['papers']} papers "
          f"in your library, by {res.model}.*\n")

    note_id = ""
    if body.save:
        # Filed against the first paper it cites, so it is reachable from the
        # work it came out of rather than only from wherever it was asked.
        anchor = (used or sources)[0]["paper_id"]
        note = Note(paper_id=anchor, project_id=body.project_id, kind="synthesis",
                    title=body.question[:120], content=md, model=res.model)
        db.add(note)
        db.commit()
        note_id = note.id

    return {"markdown": md, "sources": used or sources, "note_id": note_id,
            "model": res.model, **counts}


@router.get("/export/synthesis")
def export_synthesis(q: str, project: str = "", provider: str = "",
                     db: Session = Depends(get_db)) -> Response:
    out = write_synthesis(SynthesisIn(question=q, project_id=project, provider=provider,
                                      save=False), db)
    name = "".join(c if c.isalnum() or c in "-_ " else "" for c in q)[:60].strip() or "synthesis"
    return Response(
        content=out["markdown"] or f"# {q}\n\n{out.get('detail', '')}\n",
        media_type="text/markdown",
        headers={"Content-Disposition": f'attachment; filename="{name}.md"'},
    )
