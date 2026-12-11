"""A small in-process job queue — the thing that makes the workbench act
without being told.

Importing a paper should not mean clicking three more buttons. The import
enqueues a parse; a finished parse enqueues a re-cluster; the reader watches one
activity feed instead of driving each step. Jobs are persisted, so a failure
leaves a record you can read and retry, and a restart does not lose the history.

Deliberately not Celery: this is one desktop process doing I/O-bound work, and a
thread pool plus a table is the whole requirement.
"""

from __future__ import annotations

import os
import threading
import traceback
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select, update

from .. import settings
from ..db import SessionLocal
from . import usage
from ..models import Analysis, Job, Paper, Project, utcnow

Handler = Callable[[Any, Job, dict], dict]

_HANDLERS: dict[str, Handler] = {}
_pool: ThreadPoolExecutor | None = None
_fast_pool: ThreadPoolExecutor | None = None
_lock = threading.Lock()
# Jobs this process has handed to a worker and not yet heard back from. A row
# that says queued or running but is not in here has no thread behind it.
_inflight: set[str] = set()
_listeners: list[Callable[[dict], None]] = []

# Work you are waiting on, kept off the queue that bulk reading fills. Logging a
# sentence must not sit behind thirty papers being parsed — the whole point of
# one-sentence logging is that it costs nothing to do it now.
INTERACTIVE = {"log_step", "commit_actions", "ideate", "similar", "map_reading", "concept_reading", "fine_read"}


def register(kind: str) -> Callable[[Handler], Handler]:
    def deco(fn: Handler) -> Handler:
        _HANDLERS[kind] = fn
        return fn

    return deco


def pool(kind: str = "") -> ThreadPoolExecutor:
    """The bulk pool, or the small one kept clear for interactive work."""
    global _pool, _fast_pool
    with _lock:
        if kind in INTERACTIVE:
            if _fast_pool is None:
                _fast_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="wb-now")
            return _fast_pool
        if _pool is None:
            # These threads spend their lives blocked on someone else's HTTP
            # response, so the useful number is set by what the model server
            # will take in parallel, not by this machine's cores. Eight was a
            # CPU-shaped ceiling on network-shaped work.
            workers = int((settings.load_config().get("automation") or {}).get("workers") or 8)
            _pool = ThreadPoolExecutor(max_workers=max(1, min(workers, 64)), thread_name_prefix="wb-job")
    return _pool


def automation() -> dict[str, Any]:
    return settings.load_config().get("automation") or {}


def on_change(fn: Callable[[dict], None]) -> None:
    """Register a listener for the activity stream."""
    _listeners.append(fn)


def _notify(job: Job) -> None:
    payload = job.to_dict()
    for fn in list(_listeners):
        try:
            fn(payload)
        except Exception:
            pass


# --------------------------------------------------------------------------


def enqueue(kind: str, payload: dict, *, label: str = "", project_id: str = "",
            coalesce_key: str = "", offpeak: bool | str = False) -> Job | None:
    """Queue a job. Returns None when an equivalent one is already pending.

    `offpeak` is for work nobody is waiting on — the reads an import sets off.
    Bound for a provider that charges more at peak hours, it is held until they
    end. Asking for the same work again without it lets the held job go now.
    """
    if kind not in _HANDLERS:
        raise ValueError(f"no handler registered for job kind '{kind}'")

    # offpeak="asked": you chose to wait for off-peak for this one.
    hold = held_until(kind, payload, asked=offpeak == "asked") if offpeak else ""
    if hold and offpeak == "asked":
        payload = {**payload, "asked_offpeak": True}
    db = SessionLocal()
    try:
        if coalesce_key:
            existing = db.scalar(
                select(Job).where(
                    Job.coalesce_key == coalesce_key,
                    Job.status.in_(["queued", "running"]),
                )
            )
            if existing is None:
                pass
            elif existing.run_after and not hold:
                # Someone wants it now. The request they made is the one to run.
                existing.run_after = ""
                existing.payload = payload
                existing.label = label or existing.label
                db.commit()
                _notify(existing)
                _submit(kind, existing.id)
                return existing
            else:
                return None

        job = Job(kind=kind, payload=payload, label=label or kind.replace("_", " "),
                  project_id=project_id, coalesce_key=coalesce_key, status="queued",
                  run_after=hold)
        db.add(job)
        db.commit()
        job_id = job.id
        _notify(job)
    finally:
        db.close()

    if not hold:
        _submit(kind, job_id)
    return job


def retry(job_id: str) -> bool:
    """Run a failed job again: the same row, so that it happens once however
    many times it is asked for. False when it is not there to be retried, or the
    same work is already under way."""
    db = SessionLocal()
    try:
        job = db.get(Job, job_id)
        if job is None:
            return False
        if job.coalesce_key and db.scalar(select(Job.id).where(
                Job.coalesce_key == job.coalesce_key, Job.status.in_(["queued", "running"]), Job.run_after == "")):
            return False
        # Claimed in one statement: two presses a moment apart cannot both win.
        won = db.execute(update(Job).where(Job.id == job_id, Job.status == "error").values(
            status="queued", detail="", result={}, created_at=utcnow(), started_at="", finished_at="", run_after="")).rowcount
        db.commit()
        if not won:
            return False
        db.refresh(job)
        kind = job.kind
        _notify(job)
    finally:
        db.close()
    _submit(kind, job_id)
    return True


# --------------------------------------------------------------------------
# off-peak
# --------------------------------------------------------------------------

# The hours DeepSeek charges double are kept with the prices, in usage.
offpeak_from = usage.offpeak_from

# Which routing task a held kind's model call is made under.
_TASK = {"parse_paper": "analyze", "guide": "guide", "map_reading": "analyze", "concept_reading": "guide",
         "core_concepts": "analyze", "fine_read": "guide", "translate_pdf": "translate"}


def _peak_priced(kind: str, payload: dict) -> bool:
    """Whether the provider this job will call bills by the hour of day."""
    cfg = settings.load_config()
    name = (payload.get("provider") or settings.provider_for_task(_TASK.get(kind, kind))
            or cfg.get("chat_provider") or "deepseek")
    base = ((cfg.get("providers") or {}).get(name) or {}).get("base_url") or ""
    return "deepseek.com" in base


def held_until(kind: str, payload: dict, *, asked: bool = False) -> str:
    """The UTC time to hold this job until, or "" to run it now. `asked`: you
    chose off-peak for this one, so it is held whatever the setting says."""
    if not (asked or automation().get("offpeak_only", True)) or not _peak_priced(kind, payload):
        return ""
    at = offpeak_from()
    return at.isoformat(timespec="seconds") if at else ""


def release_held() -> int:
    """Hand the pool every held job whose hour has come — all of them, once
    holding is switched off. Each is claimed by clearing its hold where it is
    still set, so two callers cannot both start one.

    What is let go together is one batch: you get one notice when it starts and
    one when the last of it lands, not a toast per paper at three in the morning."""
    from ..models import new_id

    db = SessionLocal()
    try:
        holding = automation().get("offpeak_only", True)
        now = _stamp()
        # With holding switched off, what an import held goes at once; what you
        # chose to hold yourself still waits for its hour.
        due = [j for j in db.scalars(select(Job).where(Job.status == "queued", Job.run_after != "")).all()
               if j.run_after <= now or (not holding and not (j.payload or {}).get("asked_offpeak"))]
        batch = new_id("bat")
        started = []
        for j in due:
            claimed = db.execute(
                update(Job).where(Job.id == j.id, Job.run_after == j.run_after).values(run_after="")
            ).rowcount
            db.commit()
            if claimed:
                db.refresh(j)
                j.payload = {**(j.payload or {}), "batch": batch}
                db.commit()
                started.append(j)
        if started:
            from . import notices

            notices.add(db, "offpeak_start",
                        f"Off-peak hours began: {len(started)} held job{'s' if len(started) != 1 else ''} started",
                        body="Work held for half-price hours is running now.",
                        items=[_item(j) for j in started])
        for j in started:
            _notify(j)
            _submit(j.kind, j.id)
        return len(started)
    finally:
        db.close()


def _item(j: Job) -> dict[str, Any]:
    pid = (j.payload or {}).get("paper_id") or (j.result or {}).get("paper_id") or ""
    link = f"/paper/{pid}" if pid else (f"/project/{j.project_id}" if j.project_id else "")
    return {"id": j.id, "label": j.label or j.kind, "status": j.status, "detail": (j.detail or "")[:200], "link": link}


def _batch_landed(db, job: Job) -> None:
    """When the last job of a batch finishes, leave one notice for all of it."""
    batch = (job.payload or {}).get("batch")
    if not batch:
        return
    from . import notices

    rows = db.scalars(select(Job).where(func.json_extract(Job.payload, "$.batch") == batch)).all()
    if any(j.status in ("queued", "running") for j in rows):
        return
    ok = sum(j.status == "done" for j in rows)
    bad = sum(j.status == "error" for j in rows)
    title = (f"Off-peak work done: {ok} finished" + (f", {bad} failed" if bad else "")) if rows else "Off-peak work done"
    notices.add(db, "offpeak_done", title, items=[_item(j) for j in rows])


def run_now(job_id: str) -> bool:
    """Let one held job go at once, at whatever the hour costs."""
    db = SessionLocal()
    try:
        claimed = db.execute(update(Job).where(Job.id == job_id, Job.status == "queued", Job.run_after != "")
                             .values(run_after="")).rowcount
        db.commit()
        if claimed:
            j = db.get(Job, job_id)
            _notify(j)
            _submit(j.kind, job_id)
        return bool(claimed)
    finally:
        db.close()


def cancel_held(job_id: str) -> bool:
    """Drop a held job before it runs. Nothing was spent on it."""
    db = SessionLocal()
    try:
        j = db.get(Job, job_id)
        if j is None or j.status != "queued" or not j.run_after:
            return False
        j.status = "skipped"
        j.run_after = ""
        j.detail = "cancelled before off-peak hours"
        j.finished_at = utcnow()
        db.commit()
        _notify(j)
        return True
    finally:
        db.close()


def held(db) -> list[Job]:
    return list(db.scalars(select(Job).where(Job.status == "queued", Job.run_after != "")
                           .order_by(Job.run_after, Job.created_at)).all())


def start_release_loop(every: float = 60.0) -> None:
    """Check once a minute for held work whose hour has come, and whether the
    scheduled sweep is due. A timer per job would be lost on a restart; the
    rows are not."""

    def loop() -> None:
        from . import discover, sweep

        while True:
            try:
                release_held()
            except Exception:
                traceback.print_exc()
            try:
                reap_lost()
            except Exception:
                traceback.print_exc()
            try:
                sweep.tick()
            except Exception:
                traceback.print_exc()
            try:
                discover.tick()
            except Exception:
                traceback.print_exc()
            threading.Event().wait(every)

    threading.Thread(target=loop, name="wb-offpeak", daemon=True).start()


def _submit(kind: str, job_id: str) -> None:
    """Hand a job to its pool, guarded so that it always reports back."""
    with _lock:
        _inflight.add(job_id)
    pool(kind).submit(_guarded, job_id)


def _guarded(job_id: str) -> None:
    """A pool swallows whatever a task raises into a Future nobody reads, so a
    failure outside the handler (a status commit that met a locked database)
    used to vanish and leave the row saying "running" for ever. Anything that
    escapes `_run` is logged here and the job is closed out as an error."""
    try:
        _run(job_id)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        try:
            _settle(job_id, "error", f"the job runner failed: {type(e).__name__}: {e}"[:600],
                    only_if=("queued", "running"))
        except Exception:  # noqa: BLE001 - the reaper will close it out
            traceback.print_exc()
    finally:
        with _lock:
            _inflight.discard(job_id)


def _write(job_id: str, change: Callable[[Job], bool | None], *, tries: int = 6) -> Job | None:
    """Apply `change` to the job row in a fresh session and commit, starting
    over on a transient failure. SQLite answers a session that read before
    another commit landed with "database is locked" at once — busy_timeout is
    never consulted — so a new snapshot, not waiting, is what gets it through.
    `change` may return False to leave the row alone."""
    from ..db import is_transient

    for attempt in range(tries):
        db = SessionLocal()
        try:
            job = db.get(Job, job_id)
            if job is None or change(job) is False:
                return None
            db.commit()
            db.refresh(job)
            db.expunge(job)
            return job
        except Exception as e:
            db.rollback()
            if not is_transient(e) or attempt == tries - 1:
                raise
        finally:
            db.close()
        threading.Event().wait(0.2 * (attempt + 1))
    return None


def _settle(job_id: str, status: str, detail: str, *, result: dict | None = None,
            only_if: tuple[str, ...] = ("running",)) -> Job | None:
    def change(job: Job) -> bool:
        if job.status not in only_if:
            return False
        job.status = status
        job.detail = detail
        if result is not None:
            job.result = result
        job.finished_at = utcnow()
        return True

    job = _write(job_id, change)
    if job is not None:
        _notify(job)
    return job


def _run(job_id: str) -> None:
    def claim(job: Job) -> bool:
        if job.status != "queued":
            return False
        job.status = "running"
        job.started_at = utcnow()
        return True

    if _write(job_id, claim) is None:
        return
    db = SessionLocal()
    try:
        job = db.get(Job, job_id)
        if job is None:
            return
        _notify(job)

        handler = _HANDLERS.get(job.kind)
        try:
            # Everything the handler spends is charged to this project.
            with usage.track(project_id=job.project_id, task=job.kind):
                result = handler(db, job, job.payload or {}) if handler else {}
            # Whatever the handler left uncommitted is its own business; the
            # outcome is written in a session of its own, so a lock on the
            # handler's session cannot strand the row as "running".
            try:
                db.commit()
            except Exception:  # noqa: BLE001
                db.rollback()
                raise
            outcome = ("done", str((result or {}).get("detail") or ""), result or {})
        except Exception as e:  # a failed job must not take the worker with it
            db.rollback()
            outcome = ("error", f"{type(e).__name__}: {e}"[:600],
                       {"traceback": traceback.format_exc()[-2000:]})
    finally:
        db.close()

    status, detail, result = outcome
    job = _settle(job_id, status, detail, result=result)
    if job is None:
        return
    db = SessionLocal()
    try:
        _batch_landed(db, db.get(Job, job_id) or job)
    except Exception:  # a notice must never fail the work it is about
        db.rollback()
    finally:
        db.close()


def reap_lost(grace: float = 120.0) -> int:
    """Close out rows that say queued or running with no worker behind them.

    Only one process runs the queue, so `_inflight` is the whole truth about
    what is under way; a row missing from it, past a short grace for the moment
    between writing the row and handing it over, will never move again. Held
    off-peak jobs are not in flight by design and are left alone."""
    cutoff = (datetime.now(timezone.utc).timestamp() - grace)
    db = SessionLocal()
    try:
        rows = db.scalars(select(Job).where(Job.status.in_(["queued", "running"]), Job.run_after == "")).all()
        with _lock:
            live = set(_inflight)

        def old(stamp: str) -> bool:
            try:
                return datetime.fromisoformat(stamp).timestamp() < cutoff
            except (TypeError, ValueError):
                return True

        lost = [j.id for j in rows if j.id not in live and old(j.started_at or j.created_at)]
    finally:
        db.close()
    for jid in lost:
        _settle(jid, "error", "stopped without reporting back — retry when you like",
                only_if=("queued", "running"))
    return len(lost)

def recent(db, limit: int = 40, project_id: str = "") -> list[Job]:
    stmt = select(Job)
    if project_id:
        stmt = stmt.where(Job.project_id == project_id)
    return list(db.scalars(stmt.order_by(Job.created_at.desc()).limit(limit)).all())


def active_count(db) -> int:
    """Work in flight. A job held for off-peak hours is not: nothing is
    happening to it, and counting it would keep the feed polling all night."""
    return len(
        db.scalars(select(Job).where(Job.status.in_(["queued", "running"]),
                                     Job.run_after == "")).all()
    )


def _stamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# --------------------------------------------------------------------------
# handlers
# --------------------------------------------------------------------------


@register("parse_paper")
def _parse_paper(db, job: Job, payload: dict) -> dict:
    """Read one paper into an advance record and link it into the lineage."""
    from ..models import Paper
    from . import ingest

    paper = db.get(Paper, payload["paper_id"])
    if paper is None:
        return {"detail": "paper was removed before parsing"}
    # A paper is parsed once. Whatever queued it again — a re-import, a sweep,
    # a catch-up button — finds it done and spends nothing.
    if not payload.get("again") and db.scalar(select(Analysis.paper_id).where(Analysis.paper_id == paper.id)):
        return {"paper_id": paper.id, "skipped": True, "detail": "already parsed — a paper is parsed once"}

    job.label = f"parse · {paper.title[:60]}"
    db.commit()

    if not paper.pdf_path and automation().get("auto_fetch_pdf", True):
        try:
            if ingest.fetch_pdf(paper):
                ingest.extract_fulltext(paper)
                db.commit()
        except Exception:
            db.rollback()  # a missing PDF is not a reason to skip the parse

    analysis = ingest.analyze_paper(db, paper, provider=payload.get("provider") or None)
    cited = ingest.links_from_references(db, paper)
    ingest.relink_library(db)
    db.commit()

    if automation().get("auto_cluster", True):
        schedule_cluster(payload.get("project_id", ""))

    # A paper nobody can search is a paper you do not have, so this is not
    # optional the way spending on a model is: it costs nothing but disk.
    try:
        from . import search as search_svc

        search_svc.index_paper(db, paper)
    except Exception:
        db.rollback()  # an unreadable PDF must not fail the parse behind it

    # The guided read is the expensive half and the useful half. Automatic
    # because the reader who most needs it is the one who has not opened the
    # paper yet, and a time-saver you have to remember to ask for is one you
    # only ever use on the papers you were going to read anyway.
    if automation().get("auto_guide", True) and paper.pdf_path:
        enqueue(
            "guide",
            {"paper_id": paper.id, "project_id": payload.get("project_id", ""),
             "provider": payload.get("provider") or "", "auto": True,
             **({"batch": payload["batch"]} if payload.get("batch") else {})},
            label=f"read · {paper.title[:60]}",
            project_id=payload.get("project_id", ""),
            coalesce_key=f"guide:{paper.id}",
            offpeak=True,
        )

    return {
        "detail": analysis.key_advance[:200],
        "paper_id": paper.id,
        "cited_matches": cited,
    }


@register("fetch_pdf")
def _fetch_pdf(db, job: Job, payload: dict) -> dict:
    from ..models import Paper
    from . import ingest

    paper = db.get(Paper, payload["paper_id"])
    if paper is None:
        return {"detail": "paper was removed"}
    job.label = f"pdf · {paper.title[:60]}"
    db.commit()
    try:
        ingest.fetch_pdf(paper)
    except (ingest.IngestError, ingest.metadata.ResolveError) as e:
        return {"detail": str(e)}
    chars = ingest.extract_fulltext(paper)
    db.commit()
    return {"detail": f"{paper.page_count} pages, {chars:,} characters"}


@register("cluster")
def _cluster(db, job: Job, payload: dict) -> dict:
    """Regroup a scope after enough of it has changed to matter."""
    from ..models import ClusterRun
    from . import embed, ingest, prompts
    from .llm import LLMError, complete_json, provider_ready

    project_id = payload.get("project_id") or ""
    papers = ingest.project_papers(db, project_id or None)
    if len(papers) < 3:
        return {"detail": "fewer than three papers — nothing to group yet"}

    analyses = ingest.analyses_for(db, [p.id for p in papers])
    try:
        result = embed.cluster(papers, analyses, method=payload.get("method") or "tfidf")
    except embed.NotEnoughData as e:
        return {"detail": str(e)}

    if payload.get("label", True) and provider_ready():
        try:
            by_id = {p.id: p for p in papers}
            blocks = []
            for c in result["clusters"]:
                members = [by_id[pt["paper_id"]].title for pt in result["points"]
                           if pt["cluster"] == c["id"] and pt["paper_id"] in by_id][:8]
                blocks.append(
                    f"Cluster {c['id']} ({c['size']} papers)\n"
                    f"Distinguishing terms: {', '.join(c['terms'])}\n"
                    "Titles:\n" + "\n".join(f"  - {t}" for t in members)
                )
            spec = prompts.REGISTRY["cluster_label"]
            data, _ = complete_json(spec.render(clusters="\n\n".join(blocks)), system=spec.system,
                                    task=spec.task, temperature=spec.temperature,
                                    max_tokens=spec.max_tokens)
            labels = data.get("labels") or {}
            for c in result["clusters"]:
                entry = labels.get(str(c["id"])) or labels.get(c["id"]) or {}
                if isinstance(entry, dict) and entry.get("label"):
                    c["label"] = str(entry["label"])[:80]
                    c["theme"] = str(entry.get("theme") or "")
        except LLMError:
            pass  # unnamed clusters are still useful

    db.add(ClusterRun(
        project_id=project_id, scope="project" if project_id else "all",
        method=result["method"], params=result["params"], k=result["k"],
        silhouette=result["silhouette"], clusters=result["clusters"], points=result["points"],
    ))
    db.commit()
    return {"detail": f"k={result['k']} over {len(papers)} papers", "k": result["k"]}


@register("discussion")
def _discussion(db, job: Job, payload: dict) -> dict:
    """Run a full review detached from any browser connection.

    Turns are persisted as they finish, so closing the tab or walking to another
    view costs nothing — the room keeps talking and you can rejoin it.
    """
    from ..models import Discussion, Project
    from . import discussion as discussion_svc

    disc = db.get(Discussion, payload["discussion_id"])
    if disc is None:
        return {"detail": "discussion was removed"}
    project = db.get(Project, disc.project_id)
    if project is None:
        return {"detail": "project was removed"}

    job.label = f"{'evolve' if disc.mode == 'evolve' else 'review'} · {disc.topic[:56]}"
    db.commit()

    turns = 0
    try:
        if (disc.mode or "review") == "evolve":
            from . import evolve
            events = evolve.run(db, disc, project)
        else:
            events = discussion_svc.run(db, disc, project, provider=payload.get("provider") or None)
        for event in events:
            if event.get("type") == "turn_end":
                turns += 1
            elif event.get("type") == "error":
                raise RuntimeError(event.get("message", "the review failed"))
    except Exception as e:
        # Whatever went wrong, the room must not be left saying "running": the
        # browser watching it would wait forty minutes for a turn that never comes.
        if disc.status != "error":
            discussion_svc.fail(disc, db, f"{type(e).__name__}: {e}")
        raise

    scorecard = (disc.synthesis or {}).get("scorecard") or []
    worst = [r.get("axis") for r in scorecard if r.get("verdict") in ("broken", "weak")]
    return {
        "detail": f"{turns} turns" + (f" · weakest: {', '.join(worst[:3])}" if worst else ""),
        "discussion_id": disc.id,
    }


def _evidence_with_sources(db, project_id: str, paper_ids: list[str], *, question: str = "",
                           limit: int = 20) -> tuple[str, list[dict]]:
    """Page-cited passages for a cross-paper prompt, and their tag table.

    The query is the reader's own question when there is one, and otherwise the
    project's current situation — which is the closest thing to a question that
    exists when the job is "tell me what is missing across these papers".
    """
    from . import corpus, queue as queue_svc

    try:
        q = question.strip()
        if not q and project_id:
            q = " ".join((queue_svc.situation(db, project_id).get("terms") or [])[:12])
        if not q:
            return "", []
        return corpus.library_evidence(db, q, project_id=project_id,
                                       paper_ids=tuple(paper_ids), limit=limit)
    except Exception:
        return "", []  # evidence improves the prompt, it is never a precondition


def _evidence_for(db, project_id: str, paper_ids: list[str], *, question: str = "",
                  limit: int = 20) -> str:
    """Just the passages, for callers that do not keep what the model wrote."""
    return _evidence_with_sources(db, project_id, paper_ids,
                                  question=question, limit=limit)[0]


@register("gap_analysis")
def _gap_analysis(db, job: Job, payload: dict) -> dict:
    from ..models import Paper
    from . import corpus, ingest, prompts
    from .llm import complete

    ids = payload.get("paper_ids") or []
    papers = (
        db.scalars(select(Paper).where(Paper.id.in_(ids))).all()
        if ids
        else ingest.project_papers(db, payload.get("project_id") or None)
    )
    if len(papers) < 2:
        return {"detail": "needs at least two papers"}

    job.label = f"gap analysis · {len(papers)} papers"
    db.commit()
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    spec = prompts.REGISTRY["gap_analysis"]
    # Retrieved against what the project is currently trying to answer, so the
    # gaps are named against real passages rather than against summaries of
    # summaries — and so each one can be followed back to a page.
    evidence, sources = _evidence_with_sources(db, payload.get("project_id") or "",
                                               [p.id for p in papers])
    res = complete(
        spec.render(papers_context=prompts.papers_context(papers, analyses=analyses,
                                                          evidence=evidence)),
        system=spec.system, provider=payload.get("provider") or None, task=spec.task,
        temperature=spec.temperature, max_tokens=spec.max_tokens,
    )
    # The prose is full of [S7] and [P3], and both are numbered by the order
    # things went into this one prompt. Stored without the key, a map of the
    # corpus reverts to the thing it was built to stop being: plausible, and
    # uncheckable. The key is small — no passage bodies, just where each tag
    # points — so it travels with the answer.
    return {
        "detail": f"{len(papers)} papers read across",
        "content": res.text,
        "model": res.model,
        "sources": corpus.tag_table(sources),
        "papers": [{"tag": f"P{i}", "paper_id": p.id, "title": p.title,
                    "author_line": p.short_authors(), "year": p.year}
                   for i, p in enumerate(papers, 1)],
    }


@register("ideate")
def _ideate(db, job: Job, payload: dict) -> dict:
    from ..api.studio import generate_ideas_sync

    job.label = f"plan from {payload['after']}" if payload.get("after") else "generate ideas"
    db.commit()
    out = generate_ideas_sync(
        db,
        project_id=payload["project_id"],
        paper_ids=payload.get("paper_ids") or [],
        ask=payload.get("ask") or "What should I try next?",
        provider=payload.get("provider") or None,
        after=payload.get("after") or "",
    )
    return {
        "detail": (f"{len(out['saved'])} steps planned from {payload['after']}" if payload.get("after")
                   else f"{len(out['saved'])} ideas on the board"),
        "gaps": out["gaps"],
        "contradictions": out["contradictions"],
        "model": out["model"],
    }


@register("summarize")
def _summarize(db, job: Job, payload: dict) -> dict:
    from ..models import Note, Paper
    from . import prompts
    from .llm import complete

    paper = db.get(Paper, payload["paper_id"])
    if paper is None:
        return {"detail": "paper was removed"}
    spec = prompts.REGISTRY[payload.get("prompt") or "one_pager"]
    job.label = f"{spec.label.lower()} · {paper.title[:52]}"
    db.commit()
    res = complete(spec.render(paper_context=prompts.paper_context(paper, fulltext_chars=26000)),
                   system=spec.system, provider=payload.get("provider") or None, task=spec.task,
                   temperature=spec.temperature, max_tokens=spec.max_tokens)
    db.add(Note(paper_id=paper.id, kind=spec.key, title=f"{spec.label} — {paper.title[:80]}",
                content=res.text, model=res.model))
    db.commit()
    return {"detail": f"{len(res.text):,} characters via {res.model}"}


# --------------------------------------------------------------------------
# delegated work: the jobs behind "what would help most"
#
# Each of these is something the reader would otherwise do by hand, one item at
# a time, watching it happen. Handed over, it runs on whichever model they point
# it at and reports back through the same activity feed as everything else.
# --------------------------------------------------------------------------


def _translate_in_child(pid: str, path, title: str, payload: dict) -> dict:
    """Run the translation in a process of its own (services/translate_worker)
    and relay its progress, so its PDF work never holds up the server."""
    import json
    import subprocess
    import sys
    import time
    from pathlib import Path

    from . import translate as translate_svc

    progress_file = Path(path).with_name(Path(path).stem + ".zh.progress.json")
    progress_file.unlink(missing_ok=True)
    args = json.dumps({
        "path": str(path), "title": title, "pid": pid, "progress_file": str(progress_file),
        "provider": payload.get("provider") or "", "again": bool(payload.get("again")),
        "workers": int(automation().get("workers") or 8),
    })
    root = Path(__file__).resolve().parents[2]
    child = subprocess.Popen([sys.executable, "-m", "backend.services.translate_worker", args],
                             cwd=str(root), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                             env={**os.environ, "PYTHONUNBUFFERED": "1"})
    try:
        while child.poll() is None:
            try:
                translate_svc._set_progress(pid, **json.loads(progress_file.read_text("utf-8")))
            except (OSError, ValueError):
                pass
            time.sleep(0.5)
        out, err = child.communicate()
    finally:
        if child.poll() is None:
            child.kill()
        progress_file.unlink(missing_ok=True)
    line = next((ln for ln in reversed(out.splitlines()) if ln.startswith("RESULT ")), "")
    if child.returncode != 0 or not line:
        tail = [ln for ln in err.strip().splitlines() if ln.strip()][-1:] or ["the translator stopped"]
        raise ValueError(tail[0][-400:])
    return json.loads(line[len("RESULT "):])


@register("translate_pdf")
def _translate_pdf(db, job: Job, payload: dict) -> dict:
    """Write the Chinese edition of a paper's PDF beside the original."""
    from . import ingest
    from . import translate as translate_svc

    paper = db.get(Paper, payload.get("paper_id") or "")
    if paper is None:
        raise ValueError(f"no paper '{payload.get('paper_id')}'")
    path = ingest.pdf_abs_path(paper)
    if path is None:
        raise ValueError("no PDF stored for this paper")
    job.label = f"translate · {paper.title[:56]}"
    db.commit()
    if (why := translate_svc.too_long(path)):
        raise ValueError(why)
    try:
        out = _translate_in_child(paper.id, path, paper.title, payload)
    finally:
        translate_svc.clear_progress(paper.id)
    left = out["untranslated"]
    return {
        "paper_id": paper.id,
        **{k: v for k, v in out.items() if k != "path"},
        "detail": f"{out['passages']} passages, {out['formulas']} formulas kept as drawn"
                  + (f" · {left} left in English" if left else ""),
    }


@register("guide")
def _guide(db, job: Job, payload: dict) -> dict:
    """Build a paper's reading guide in the background.

    Backgrounded on purpose: the reader opens the paper and starts on page one
    while the map is drawn behind them, rather than watching a spinner decide
    whether they are allowed to begin.
    """
    from . import guide as guide_svc

    paper = db.get(Paper, payload.get("paper_id") or "")
    if paper is None:
        raise ValueError(f"no paper '{payload.get('paper_id')}'")
    # A read nobody asked for is for a paper never read. One already read is
    # not read again on its own — only when you ask (Re-read).
    if payload.get("auto") and ((paper.meta or {}).get("guide") or {}).get("beacons"):
        return {"paper_id": paper.id, "skipped": True, "detail": "already read — a paper is read once"}
    if payload.get("only") == "anchor_view":
        from . import anchors as anchors_svc

        view = anchors_svc.compare(db, paper, provider=payload.get("provider") or None,
                                   model=payload.get("model") or None)
        n = len((view or {}).get("anchors") or [])
        marked = db.scalar(select(func.count()).select_from(Paper).where(Paper.anchor != 0)) or 0
        return {"paper_id": paper.id,
                "detail": (f"compared with {n} paper{'s' if n != 1 else ''} — anchors and the ones it grew out of" if n
                           else "none of your anchor papers is close to this one" if marked
                           else "no anchor papers marked, and no papers it grew out of")}
    if payload.get("only") in ("anchors", "upgrade"):
        got = guide_svc.upgrade(db, paper, provider=payload.get("provider") or None,
                                model=payload.get("model") or None)
        return {"paper_id": paper.id,
                "detail": f"{got['anchors']} opening questions · {got['notes']} abstract notes"}
    out = guide_svc.generate(db, paper, provider=payload.get("provider") or None,
                             model=payload.get("model") or None, again=bool(payload.get("again")))
    if out.get("unchanged"):
        return {"paper_id": paper.id, "beacons": len(out.get("beacons") or []), "model": out.get("model", ""),
                "unchanged": True, "detail": f"nothing has changed since {out.get('model') or 'it'} read it, not asked again"}
    beacons = len(out.get("beacons") or [])
    try:
        from . import search as search_svc

        search_svc.index_paper(db, paper)  # the note and the beacons it just wrote
    except Exception:
        db.rollback()
    try:
        refresh_maps(db, job, payload["paper_id"])
    except Exception:  # a map that cannot be queued must not cost the read
        db.rollback()
    return {
        "paper_id": paper.id,
        "beacons": beacons,
        "model": out.get("model", ""),
        "one_line": out.get("one_line", "")[:160],
        # What the activity feed says when this lands. Which model read it
        # belongs there: on a re-read it is usually the only thing that changed.
        "detail": f"{beacons} beacons placed · {out.get('model', '')}".rstrip(" ·"),
    }


@register("sweep")
def _sweep(db, job: Job, payload: dict) -> dict:
    """Find what the library has fallen behind on and queue it for off-peak
    (services/sweep). Spends nothing itself."""
    from . import notices, sweep

    def progress(msg: str) -> None:
        job.detail = msg
        db.commit()
        _notify(job)

    out = sweep.run(db, dry=bool(payload.get("dry")), progress=progress, batch=job.id)
    if not payload.get("dry"):
        notices.add(db, "sweep", ("Scheduled sweep: " if payload.get("scheduled") else "Sweep: ") + out["detail"],
                    body=", ".join(out.get("map_labels") or []),
                    items=[{"label": f"{r['why']} · {r['title'][:70]}", "status": "queued", "detail": "",
                            "link": f"/paper/{r['paper_id']}"} for r in out["reads"]])
    return out


@register("discover")
def _discover(db, job: Job, payload: dict) -> dict:
    """This week's discover feed for one project (services/discover): recent,
    well-placed papers near its thread and your best-rated papers, each with
    a quick comment. Nothing goes into the library until you keep it."""
    from . import discover, notices

    def progress(msg: str) -> None:
        job.detail = msg
        db.commit()
        _notify(job)

    out = discover.run(db, payload["project_id"], progress=progress)
    if out.get("found"):
        notices.add(db, "discover", ("This week's finds: " if payload.get("scheduled") else "Discover: ") + out["detail"],
                    body="; ".join(t[:80] for t in out.get("titles") or []), link="/")
        db.commit()
    return out


@register("fine_read")
def _fine_read(db, job: Job, payload: dict) -> dict:
    """The paper retold as a short story, in its own order (services/fine_read)."""
    from . import fine_read

    paper = db.get(Paper, payload.get("paper_id") or "")
    if paper is None:
        raise ValueError(f"no paper '{payload.get('paper_id')}'")
    out = fine_read.generate(db, paper, provider=payload.get("provider") or None,
                             model=payload.get("model") or None)
    return {"paper_id": paper.id,
            "detail": f"{len(out['sections'])} sections · {out['words']:,} words · {out['model']}".rstrip(" ·")}


@register("parse_missing")
def _parse_missing(db, job: Job, payload: dict) -> dict:
    """Read everything in scope that has no advance record yet."""
    from ..models import Analysis
    from . import ingest

    project_id = payload.get("project_id") or ""
    papers = ingest.project_papers(db, project_id or None)
    done = {a.paper_id for a in db.scalars(select(Analysis)).all()}
    todo = [p for p in papers if p.id not in done][: max(1, int(payload.get("limit") or 40))]

    queued = 0
    for p in todo:
        if enqueue(
            "parse_paper",
            {"paper_id": p.id, "project_id": project_id, "provider": payload.get("provider") or ""},
            label=f"parse · {p.title[:60]}",
            project_id=project_id,
            coalesce_key=f"parse:{p.id}",
        ):
            queued += 1
    if not todo:
        return {"detail": "everything in scope is already parsed"}
    return {"detail": f"{queued} paper{'' if queued == 1 else 's'} handed to the reader", "queued": queued}


@register("reindex")
def _reindex(db, job: Job, payload: dict) -> dict:
    """Bring the search index up to date with the library.

    Reads every changed paper's PDF, so it is real work rather than bookkeeping
    — but only for papers whose stored form has actually moved since they were
    last indexed, which on a normal day is none of them.
    """
    from . import search as search_svc

    total = 0
    while True:
        step = search_svc.sync(db, budget=20)
        total += step["indexed"]
        if step["remaining"] == 0 or step["indexed"] == 0:
            break
        job.detail = f"{total} indexed, {step['remaining']} to go"
        db.commit()
    stats = search_svc.stats(db)
    if not total:
        return {"detail": "the index was already current", **stats}
    return {"detail": f"{total} paper{'' if total == 1 else 's'} indexed · "
                      f"{stats['rows']:,} passages searchable", **stats}


@register("guide_missing")
def _guide_missing(db, job: Job, payload: dict) -> dict:
    """Run the guided read on everything in scope that has not had one.

    The counterpart to `parse_missing`, and the more valuable of the two: an
    advance record is what the maps are drawn from, but the guide is what makes
    a paper cheap to actually read.
    """
    from . import ingest

    project_id = payload.get("project_id") or ""
    papers = ingest.project_papers(db, project_id or None)
    from . import guide as guide_svc

    if payload.get("only") == "upgrade":
        todo = [p for p in papers if p.pdf_path and guide_svc.needs_upgrade(db, p)]
    else:
        todo = [p for p in papers
                if p.pdf_path and not ((p.meta or {}).get("guide") or {}).get("beacons")]
    todo = todo[: max(1, int(payload.get("limit") or 40))]

    queued = 0
    for p in todo:
        if enqueue(
            "guide",
            {"paper_id": p.id, "project_id": project_id, "auto": payload.get("only") != "upgrade",
             "provider": payload.get("provider") or "", "model": payload.get("model") or "",
             **({"only": "upgrade"} if payload.get("only") == "upgrade" else {})},
            label=(f"add questions & notes · {p.title[:44]}" if payload.get("only") == "upgrade"
                   else f"read · {p.title[:60]}"),
            project_id=project_id,
            coalesce_key=f"guide:{p.id}",
        ):
            queued += 1
    if not todo:
        return {"detail": "every paper with a PDF in scope has been read"}
    return {"detail": f"{queued} paper{'' if queued == 1 else 's'} handed to the reader",
            "queued": queued}


@register("import_ghosts")
def _import_ghosts(db, job: Job, payload: dict) -> dict:
    """Go and get the referenced works the library keeps pointing at.

    A ghost is a paper your collection cites but does not contain. Resolving one
    from a title alone is guesswork, so every hit is checked against the title it
    came from and dropped when it does not match — a wrong paper in the library
    is worse than a missing one.
    """
    from ..models import PaperLink
    from . import ingest, matching, metadata

    project_id = payload.get("project_id") or ""
    limit = max(1, min(int(payload.get("limit") or 10), 40))

    papers = ingest.project_papers(db, project_id or None)
    scope = {p.id for p in papers}
    counts: dict[str, int] = {}
    for l in db.scalars(select(PaperLink).where(PaperLink.src_paper_id.is_(None))).all():
        if not l.src_title or (scope and l.dst_paper_id not in scope):
            continue
        counts[l.src_title.strip()] = counts.get(l.src_title.strip(), 0) + 1

    wanted = [t for t, _ in sorted(counts.items(), key=lambda kv: -kv[1])][:limit]
    if not wanted:
        return {"detail": "no missing references to chase"}

    job.label = f"fetch {len(wanted)} referenced works"
    db.commit()

    added: list[tuple[str, str]] = []
    missed: list[str] = []
    for title in wanted:
        try:
            fetched = ingest.prefetch_reference(title, with_pdf=False)
        except (metadata.ResolveError, OSError):
            missed.append(title)
            continue
        # A search engine always returns *something*. Judge the match before
        # anything touches the database or the disk.
        if matching.score(str(fetched["meta"].get("title") or ""), title) < 0.62:
            missed.append(title)
            continue
        url = metadata.best_pdf_url(fetched["meta"])
        if url:
            try:
                fetched["pdf"] = metadata.download_bytes(url)
            except (metadata.ResolveError, OSError) as e:
                fetched["warnings"].append(f"PDF not retrieved: {e}")
        try:
            report = ingest.persist_reference(db, fetched, project_id=project_id or None,
                                              tags=["cited"])
        except Exception:
            db.rollback()
            missed.append(title)
            continue
        paper = report.pop("paper")
        db.commit()
        if report.get("created"):
            added.append((paper.id, paper.title))

    if added:
        ingest.relink_library(db)
        db.commit()
    for pid, title in added:
        on_paper_added(pid, title, project_id, provider=payload.get("provider") or "")

    detail = f"{len(added)} added to the library"
    if missed:
        detail += f" · {len(missed)} could not be resolved"
    return {"detail": detail, "added": len(added), "missed": missed[:10]}


@register("log_step")
def _log_step(db, job: Job, payload: dict) -> dict:
    """Write a line about what just happened into the trajectory as a step.

    The whole point is that logging costs one sentence. You type what you did in
    whatever words you have; the model puts it in the right shape — action, what
    it showed, where it leaves you — and the log stays honest because the note is
    the only evidence it is allowed to use.
    """
    from ..api.projects import AdvanceIn, apply_advance
    from ..models import Project, TNode
    from . import prompts, repo_sync
    from .llm import complete_json

    project = db.get(Project, payload["project_id"])
    if project is None:
        return {"detail": "project was removed"}
    note = (payload.get("note") or "").strip()
    if not note:
        return {"detail": "nothing to log"}
    db.commit()   # let go of this session's snapshot before another one writes
    repo_sync.refresh(project.id)
    db.expire_all()
    if not repo_sync.writable(db, project):   # before a model is paid to write it up
        raise RuntimeError(f"not logged: {project.name} is read-only here, its repo keeps the record")

    job.label = f"log · {note.splitlines()[0][:56]}"
    db.commit()

    nodes = list(db.scalars(
        select(TNode).where(TNode.project_id == project.id, TNode.kind != "registry")
        .order_by(TNode.created_at)
    ).all())
    if not project.current_state or not nodes:
        return {"detail": "this project has no starting state to branch from yet"}

    spec = prompts.REGISTRY["log_step"]
    data, res = complete_json(
        spec.render(project_context=prompts.project_context(project, nodes=nodes), note=note),
        system=spec.system, provider=payload.get("provider") or None, task=spec.task,
        temperature=spec.temperature, max_tokens=spec.max_tokens,
    )

    body = AdvanceIn(
        action_title=str(data.get("action_title") or note.splitlines()[0])[:200],
        hypothesis=str(data.get("hypothesis") or ""),
        commands=[str(c) for c in (data.get("commands") or [])][:8],
        observation_title=str(data.get("observation_title") or ""),
        observation_summary=str(data.get("observation_summary") or ""),
        metrics={str(k): str(v) for k, v in (data.get("metrics") or {}).items()},
        verdict=str(data.get("verdict") or "neutral"),
        new_state_title=str(data.get("new_state_title") or ""),
        new_state_summary=str(data.get("new_state_summary") or ""),
        open_questions=[str(q) for q in (data.get("open_questions") or [])][:8],
        known_issues=[str(k) for k in (data.get("known_issues") or [])][:8],
        paper_ids=payload.get("paper_ids") or [],
        idea_id=payload.get("idea_id") or "",
    )
    made = apply_advance(db, project, body)
    ids = " · ".join(v for v in made["created"].values())
    return {"detail": f"{body.action_title[:70]} → {ids}", "created": made["created"],
            "model": res.model}


@register("similar")
def _similar(db, job: Job, payload: dict) -> dict:
    """Say how a paper compares with its nearest neighbours in the library."""
    from . import similar as similar_svc

    paper = db.get(Paper, payload.get("paper_id") or "")
    if paper is None:
        return {"detail": "paper was removed"}
    return similar_svc.explain(db, paper, provider=payload.get("provider") or None)


@register("people_enrich")
def _people_enrich(db, job: Job, payload: dict) -> dict:
    """Look the papers up in OpenAlex for their authors' ids and labs."""
    from . import people

    def progress(text: str) -> None:
        job.detail = text
        db.commit()

    return people.enrich(db, project=payload.get("project") or "", again=bool(payload.get("again")),
                         progress=progress)


@register("map_reading")
def _map_reading(db, job: Job, payload: dict) -> dict:
    """Group a project's papers and say what links them."""
    from . import map_reading

    return map_reading.read(db, payload.get("project_id") or "", again=bool(payload.get("again")),
                            provider=payload.get("provider") or None)


@register("concept_reading")
def _concept_reading(db, job: Job, payload: dict) -> dict:
    """Group a project's concepts, order them, and find where the papers differ."""
    from . import debates

    return debates.read(db, payload.get("project_id") or "", provider=payload.get("provider") or None,
                        model=payload.get("model") or None, again=bool(payload.get("again")))


@register("core_concepts")
def _core_concepts(db, job: Job, payload: dict) -> dict:
    """Read papers for their core concepts in the shared vocabulary, then merge
    entries that turned out to be one idea."""
    from . import core_concepts

    def progress(text: str) -> None:
        job.detail = text
        db.commit()

    return core_concepts.run(db, payload.get("project_id") or "", again=bool(payload.get("again")),
                             provider=payload.get("provider") or None, model=payload.get("model") or None,
                             progress=progress)


def refresh_maps(db, job: Job, paper_id: str) -> list[str]:
    """Bring the maps a newly read paper is on up to date.

    Only maps that have been read once: the first reading is asked for. And only
    when the last of a batch lands, so that thirty papers are one update. The
    work is nobody's to wait for, so it keeps to off-peak hours.
    """
    from ..models import ProjectPaper

    if not automation().get("auto_maps", True):
        return []
    # With the sweep on, maps are brought up to date there, at the pace set
    # for it — not after every batch of reads as well.
    from . import sweep

    if sweep.config().get("every", "off") != "off" and sweep.config().get("maps"):
        return []
    busy = db.scalar(select(func.count()).select_from(Job).where(
        Job.kind.in_(["guide", "parse_paper"]), Job.status.in_(["queued", "running"]), Job.id != job.id, Job.run_after == ""))
    if busy:
        return []
    queued = []
    for pid in db.scalars(select(ProjectPaper.project_id).where(ProjectPaper.paper_id == paper_id)).all():
        for kind, label, key in maps_behind(db, pid):
            if enqueue(kind, {"project_id": pid}, label=label, project_id=pid, coalesce_key=key, offpeak=True):
                queued.append(key)
    return queued


def maps_behind(db, pid: str) -> list[tuple[str, str, str]]:
    """The maps of a project that are behind its papers: (kind, label, key).

    Only maps that have been read once — the first reading is asked for — and
    only where reading again would say something new.
    """
    from . import core_concepts, debates, guide, ingest, map_reading

    proj = db.get(Project, pid)
    if proj is None:
        return []
    out = []
    if map_reading.is_read(proj) and not map_reading.unchanged(db, pid):
        out.append(("map_reading", f"update the papers map · {proj.name[:50]}", f"map_reading:{pid}"))
    if guide.stored_patterns(db, pid).get("patterns") and debates.is_new(db, pid) >= debates.ENOUGH_NEW:
        out.append(("concept_reading", f"update the concept map · {proj.name[:50]}", f"concept_reading:{pid}"))
    # Core concepts: once a project has been read for them, a newly read paper
    # joins the shared vocabulary too (only papers not yet read).
    papers = ingest.project_papers(db, pid)
    if any(core_concepts.core_of(p) for p in papers) and any(core_concepts.needs_core(p) for p in papers):
        out.append(("core_concepts", f"core concepts · {proj.name[:50]}", f"core_concepts:{pid}"))
    return out


@register("commit_actions")
def _commit_actions(db, job: Job, payload: dict) -> dict:
    """Move the actions a finished review produced onto the idea board.

    The most common way this loop leaks: the room does the thinking, the
    synthesis scrolls off screen, and none of it becomes work.
    """
    from ..models import Discussion
    from . import discussion as discussion_svc

    project_id = payload.get("project_id") or ""
    ids = payload.get("discussion_ids") or ([payload["discussion_id"]] if payload.get("discussion_id") else [])
    if not ids:
        rows = db.scalars(
            select(Discussion).where(Discussion.project_id == project_id, Discussion.status == "done")
        ).all()
        ids = [d.id for d in rows]

    made = 0
    for did in ids:
        disc = db.get(Discussion, did)
        if disc is None or not (disc.synthesis or {}).get("next_actions"):
            continue
        made += len(discussion_svc.actions_to_ideas(db, disc))
    db.commit()
    if not made:
        return {"detail": "every action from those reviews is already on the board"}
    return {"detail": f"{made} action{'' if made == 1 else 's'} on the board as proposals", "created": made}


# --------------------------------------------------------------------------
# the automatic bits
# --------------------------------------------------------------------------


@register("standing")
def _standing(db, job: Job, payload: dict) -> dict:
    from . import standing

    return standing.fill(db, payload.get("paper_ids") or [])


def on_paper_added(paper_id: str, title: str, project_id: str = "", provider: str = "") -> None:
    """Called whenever a paper enters the library. The parse does nothing
    unless the reader has asked for it, so an import never surprises them with
    API spend. Its standing is looked up regardless: OpenAlex is free."""
    try:
        if os.environ.get("WORKBENCH_NO_AUTO_LOOKUP"):  # the test suite stays offline
            raise LookupError
        enqueue("standing", {"paper_ids": [paper_id]}, label=f"standing · {title[:60]}",
                project_id=project_id, coalesce_key=f"standing:{paper_id}")
    except Exception:
        pass
    auto = automation()
    if not auto.get("auto_parse", True):
        return
    enqueue(
        "parse_paper",
        {"paper_id": paper_id, "project_id": project_id, "provider": provider},
        label=f"parse · {title[:60]}",
        project_id=project_id,
        coalesce_key=f"parse:{paper_id}",
        offpeak=True,
    )


def schedule_cluster(project_id: str = "", *, method: str = "tfidf") -> None:
    """Coalesced: importing thirty papers re-clusters once, not thirty times."""
    enqueue(
        "cluster",
        {"project_id": project_id, "method": method},
        label="regroup clusters",
        project_id=project_id,
        coalesce_key=f"cluster:{project_id}",
    )
