"""Health, configuration, provider probes, prompt registry."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import settings
from ..db import get_db
from ..models import (Analysis, Discussion, Idea, Job, Note, Paper, PaperLink, Project,
                      ProjectPaper, Thought)
from ..services import jobs, llm, prompts, repo_sync, serving, usage
from ..services import notices as notices_svc

router = APIRouter(tags=["system"])


@router.get("/health")
def health(db: Session = Depends(get_db)) -> dict[str, Any]:
    cfg = settings.public_config()
    ready = {
        name: bool(p.get("configured"))
        for name, p in (cfg.get("providers") or {}).items()
    }
    return {
        "ok": True,
        "home": str(settings.home()),
        "db": str(settings.db_path()),
        "chat_provider": cfg.get("chat_provider"),
        "providers_ready": ready,
        "any_provider": any(ready.values()),
        "counts": _counts(db),
    }


def _counts(db: Session) -> dict[str, int]:
    def n(model) -> int:
        return int(db.scalar(select(func.count()).select_from(model)) or 0)

    # Papers no project has claimed. It rides with the counts rather than
    # living on its own route because it changes on exactly the events that
    # already reload them — a paper added, filed, moved or deleted — and a
    # number fetched on a different schedule than the numbers beside it is a
    # number that will eventually contradict them.
    unfiled = int(db.scalar(
        select(func.count()).select_from(Paper)
        .where(Paper.id.not_in(select(ProjectPaper.paper_id)))
    ) or 0)

    # What is on the star shelf. Rides with the counts for the same reason the
    # unfiled tally does: it changes on the events that already reload them, and
    # a number fetched on its own schedule eventually contradicts its neighbours.
    starred = int(db.scalar(
        select(func.count()).select_from(Paper).where(Paper.starred != 0)
    ) or 0)

    anchors = int(db.scalar(select(func.count()).select_from(Paper).where(Paper.anchor != 0)) or 0)

    return {
        "projects": n(Project), "papers": n(Paper), "notes": n(Note),
        "analyses": n(Analysis), "links": n(PaperLink), "ideas": n(Idea),
        "discussions": n(Discussion), "unfiled": unfiled, "starred": starred,
        "anchors": anchors,
        # Your own notes, for the rail's "All notes" (the `notes` above are the
        # model's write-ups kept on papers).
        "thoughts": int(db.scalar(select(func.count()).select_from(Thought).where(
            Thought.archived == 0, Thought.tags.notlike('%"verdict"%'))) or 0),
    }


@router.get("/config")
def get_config() -> dict[str, Any]:
    return _with_sight(settings.public_config())


def _with_sight(cfg: dict[str, Any]) -> dict[str, Any]:
    """Tag each provider with whether the model it is set to can read a picture.

    Display only, and named apart from the `vision` config key that can force
    the answer, so that round-tripping the settings form never freezes a
    capability the model list works out for itself.
    """
    for name, prov in (cfg.get("providers") or {}).items():
        prov["can_see"] = llm.can_see(name)
    return cfg


class ConfigPatch(BaseModel):
    chat_provider: str | None = None
    task_providers: dict[str, str] | None = None
    providers: dict[str, dict[str, Any]] | None = None
    automation: dict[str, Any] | None = None
    embedding: dict[str, Any] | None = None
    zotero: dict[str, Any] | None = None
    semantic_scholar: dict[str, Any] | None = None
    reader: dict[str, Any] | None = None
    # USD per 1M tokens, keyed by model-id prefix. Yours to correct.
    pricing: dict[str, dict[str, float]] | None = None


@router.put("/config")
def put_config(patch: ConfigPatch) -> dict[str, Any]:
    body = {k: v for k, v in patch.model_dump().items() if v is not None}
    # `has_key`/`configured`/`can_see` are display-only; never write them back.
    for prov in (body.get("providers") or {}).values():
        prov.pop("has_key", None)
        prov.pop("configured", None)
        prov.pop("can_see", None)
    for section in ("zotero", "semantic_scholar"):
        if section in body:
            body[section].pop("has_key", None)
    settings.save_config(body)
    return _with_sight(settings.public_config())


@router.get("/providers/{name}/models")
def provider_models(name: str) -> dict[str, Any]:
    try:
        # `vision` is a subset of `models`: one box commonly serves a mix, and
        # which of them can be shown a screenshot is not guessable from the name
        # by anyone who has not memorised the model zoo.
        return {"provider": name, "models": llm.list_models(name),
                "vision": llm.vision_models(name)}
    except KeyError:
        raise HTTPException(404, f"unknown provider '{name}'")
    except llm.LLMError as e:
        raise HTTPException(400, str(e))


@router.get("/providers/status")
def providers_status() -> dict[str, Any]:
    """Every provider at a glance: up, how fast, what it serves and has loaded.
    No model is asked anything — only the free listing routes."""
    return serving.status()


@router.post("/providers/{name}/test")
def provider_test(name: str) -> dict[str, Any]:
    try:
        return llm.check_provider(name)
    except KeyError:
        raise HTTPException(404, f"unknown provider '{name}'")


# --------------------------------------------------------------------------
# background work
# --------------------------------------------------------------------------


@router.get("/jobs")
def list_jobs(project: str = "", limit: int = 40, db: Session = Depends(get_db)) -> dict[str, Any]:
    rows = jobs.recent(db, limit=limit, project_id=project)
    return {
        "active": jobs.active_count(db),
        "jobs": [j.to_dict() for j in rows],
        # For the inbox on the top bar, which rides this poll rather than its own.
        "unread": notices_svc.unread(db),
        "held": len(jobs.held(db)),
    }


class JobIn(BaseModel):
    kind: str
    payload: dict[str, Any] = {}
    label: str = ""
    project_id: str = ""


@router.post("/jobs", status_code=201)
def create_job(body: JobIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    if body.kind == "log_step":
        # Said now, to whoever typed it, rather than later in the job list.
        project = db.get(Project, str(body.payload.get("project_id") or body.project_id))
        try:
            if project is not None:
                repo_sync.require_writable(db, project)
        except repo_sync.ReadOnly as e:
            raise HTTPException(409, str(e))
    db.rollback()
    try:
        job = jobs.enqueue(body.kind, body.payload, label=body.label, project_id=body.project_id)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"queued": job is not None, "job": job.to_dict() if job else None}


@router.post("/jobs/{jid}/retry")
def retry_job(jid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    job = db.get(Job, jid)
    if job is None:
        raise HTTPException(404, f"no job '{jid}'")
    db.rollback()
    return {"queued": jobs.retry(jid)}


@router.delete("/jobs/{jid}")
def dismiss_job(jid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Put away one finished job — a failure you have read and will not retry.

    Work still queued or running is not this call's to drop: it is in flight.
    """
    job = db.get(Job, jid)
    if job is None:
        raise HTTPException(404, f"no job '{jid}'")
    if job.status in ("queued", "running"):
        raise HTTPException(409, "that job is still under way")
    db.delete(job)
    db.commit()
    return {"ok": True}


@router.post("/jobs/clear")
def clear_jobs(db: Session = Depends(get_db)) -> dict[str, Any]:
    rows = db.scalars(select(Job).where(Job.status.in_(["done", "error", "skipped"]))).all()
    for r in rows:
        db.delete(r)
    db.commit()
    return {"cleared": len(rows)}


# --------------------------------------------------------------------------
# what the models cost
# --------------------------------------------------------------------------


@router.get("/usage")
def usage_summary(project: str = "", days: float = 0, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Tokens and cost, with local and hosted kept apart.

    They are different resources — one is slow and free, the other fast and
    billed — and the only decision this data supports is which work to move
    where, which a combined total would hide.
    """
    out = usage.summary(db, project_id=project, days=days or None)
    out["local_model"] = usage.live_local_model(db)
    return out


@router.get("/usage/recent")
def usage_recent(project: str = "", limit: int = 25, db: Session = Depends(get_db)) -> dict[str, Any]:
    return {"calls": usage.recent(db, limit=limit, project_id=project)}


@router.get("/prompts")
def list_prompts() -> dict[str, Any]:
    return {
        "prompts": [s.to_dict() for s in prompts.REGISTRY.values()],
        "personas": [
            {"key": k, "label": v["label"], "glyph": v["glyph"]}
            for k, v in prompts.PERSONAS.items()
        ],
        "default_personas": prompts.DEFAULT_PERSONAS,
        "axes": [
            {"key": k, "label": v["label"], "glyph": v["glyph"], "brief": v["brief"]}
            for k, v in prompts.REVIEW_AXES.items()
        ],
        "default_axes": prompts.DEFAULT_AXES,
    }


@router.get("/prompts/{key}")
def get_prompt(key: str) -> dict[str, Any]:
    spec = prompts.REGISTRY.get(key)
    if spec is None:
        raise HTTPException(404, f"no prompt '{key}'")
    return {**spec.to_dict(), "system": spec.system, "template": spec.template}


# --------------------------------------------------------------------------
# off-peak: what is held, the sweep, and the notices it leaves
# --------------------------------------------------------------------------


@router.get("/offpeak")
def offpeak_state(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Whether it is peak now, what is waiting for off-peak, and the sweep."""
    from ..services import sweep, usage

    until = usage.offpeak_from()
    cfg = sweep.config()
    last = sweep.last(db)
    nxt = sweep.next_at(db, cfg)
    return {
        "peak": until is not None,
        "offpeak_at": until.isoformat(timespec="seconds") if until else "",
        # Off-peak: when it ends, so the badge can say how long half price lasts.
        "peak_at": (lambda t: t.isoformat(timespec="seconds") if t else "")(usage.peak_from()),
        # Whether the default provider charges by the hour at all.
        "priced": jobs._peak_priced("guide", {}),
        "holding": bool(jobs.automation().get("offpeak_only", True)),
        "held": [j.to_dict() for j in jobs.held(db)],
        "sweep": {
            **cfg,
            "last": last.to_dict() if last else None,
            "next_at": nxt.isoformat(timespec="seconds") if nxt else "",
            "running": bool(db.scalar(select(Job).where(Job.kind == "sweep", Job.status.in_(["queued", "running"])))),
        },
        "holidays": sorted(usage.holidays()),
        "unread": notices_svc.unread(db),
    }


@router.post("/jobs/{jid}/now")
def run_job_now(jid: str) -> dict[str, Any]:
    """Let a held job go now, at peak price if it is peak."""
    return {"ok": jobs.run_now(jid)}


@router.post("/jobs/{jid}/cancel")
def cancel_job(jid: str) -> dict[str, Any]:
    return {"ok": jobs.cancel_held(jid)}


@router.post("/offpeak/now")
def run_all_now(db: Session = Depends(get_db)) -> dict[str, Any]:
    ids = [j.id for j in jobs.held(db)]
    db.rollback()
    return {"started": sum(jobs.run_now(i) for i in ids)}


class SweepIn(BaseModel):
    dry: bool = False


@router.post("/sweep")
def start_sweep(body: SweepIn | None = None) -> dict[str, Any]:
    """Look over the library now; what it finds is queued for off-peak (or,
    with `dry`, only counted)."""
    body = body or SweepIn()
    job = jobs.enqueue("sweep", {"dry": body.dry}, label="look for what is behind" if body.dry else "off-peak sweep",
                       coalesce_key="sweep")
    return {"queued": job is not None, "job_id": job.id if job else ""}


@router.get("/notices")
def list_notices(limit: int = 50, db: Session = Depends(get_db)) -> dict[str, Any]:
    return {"notices": [n.to_dict() for n in notices_svc.recent(db, limit)], "unread": notices_svc.unread(db)}


class ReadIn(BaseModel):
    ids: list[str] = []


@router.post("/notices/read")
def read_notices(body: ReadIn | None = None, db: Session = Depends(get_db)) -> dict[str, Any]:
    return {"marked": notices_svc.mark_read(db, (body or ReadIn()).ids or None)}
