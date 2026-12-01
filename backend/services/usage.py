"""What the models cost, per project, split by where they ran.

Two numbers matter and they are not the same number. Tokens on the local box are
free and slow; tokens on a hosted API are fast and billed. Rolling them together
hides the only decision this data supports — which work to move where — so
everything here keeps them apart.

Prices are *your* configured rates, not quoted vendor prices: they live in
config under `pricing` and are editable, because published rates change and a
stale hard-coded number is worse than an obviously-yours one.
"""

from __future__ import annotations

import contextvars
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select

from .. import settings

# USD per 1M tokens, matched by longest model-id prefix. Starting points only —
# edit them in Settings once you know what you are actually being charged.
#
# Optional, where a provider has them: `cached`, the rate for input the provider
# already holds from an earlier call (otherwise charged as `in`), and `offpeak`,
# what every rate is multiplied by outside the peak hours below.
DEFAULT_PRICING: dict[str, dict[str, float]] = {
    "deepseek": {"in": 0.27, "out": 1.10},
    # DeepSeek's published rates, 2026-10: peak, with off-peak at half.
    # deepseek-v4-flash is the retired name, served and billed as Flash.
    "deepseek-flash": {"in": 0.30, "out": 1.20, "cached": 0.006, "offpeak": 0.5},
    "deepseek-v4-flash": {"in": 0.30, "out": 1.20, "cached": 0.006, "offpeak": 0.5},
    "deepseek-v4-pro": {"in": 1.32, "out": 3.96, "cached": 0.044, "offpeak": 0.5},
    "gpt-4o-mini": {"in": 0.15, "out": 0.60},
    "gpt-4o": {"in": 2.50, "out": 10.00},
    "gpt-4.1": {"in": 2.00, "out": 8.00},
    "o3": {"in": 2.00, "out": 8.00},
    "claude-haiku": {"in": 0.80, "out": 4.00},
    "claude-sonnet": {"in": 3.00, "out": 15.00},
    "claude-opus": {"in": 15.00, "out": 75.00},
}


@dataclass
class Scope:
    project_id: str = ""
    task: str = ""


_scope: contextvars.ContextVar[Scope] = contextvars.ContextVar("usage_scope", default=Scope())


class track:
    """Attribute every model call inside this block to a project and a task.

    A context manager rather than a parameter threaded through twenty call
    sites: the LLM layer should not have to know about projects to be counted.
    """

    def __init__(self, project_id: str = "", task: str = ""):
        self._scope = Scope(project_id or "", task or "")
        self._token: contextvars.Token | None = None

    def __enter__(self) -> Scope:
        self._token = _scope.set(self._scope)
        return self._scope

    def __exit__(self, *exc: Any) -> None:
        if self._token is not None:
            _scope.reset(self._token)


def current() -> Scope:
    return _scope.get()


def pricing() -> dict[str, dict[str, float]]:
    cfg = settings.load_config().get("pricing")
    return {**DEFAULT_PRICING, **(cfg or {})}


def rate_for(model: str) -> dict[str, float] | None:
    """Longest matching prefix wins, so `claude-sonnet-5` beats `claude`."""
    table = pricing()
    best: tuple[int, dict[str, float]] | None = None
    low = (model or "").lower()
    for prefix, rate in table.items():
        if low.startswith(prefix.lower()) and (best is None or len(prefix) > best[0]):
            best = (len(prefix), rate)
    return best[1] if best else None


# DeepSeek's peak hours, in UTC, Monday to Friday: 09–12 and 14–18 in Beijing.
# Everything else is off-peak — weekends, and Chinese public holidays in full.
# The holidays move every year and are announced late, so they are a list in
# the settings (`automation.holidays`, Beijing dates) rather than a rule here.
PEAK_UTC = ((1, 4), (6, 10))
BEIJING = timezone(timedelta(hours=8))


def holidays() -> set[str]:
    days = (settings.load_config().get("automation") or {}).get("holidays") or []
    return {str(d).strip()[:10] for d in days if str(d).strip()}


def offpeak_from(now: datetime | None = None) -> datetime | None:
    """When the current peak window ends, or None when it is off-peak now."""
    now = now or datetime.now(timezone.utc)
    if now.weekday() >= 5 or now.astimezone(BEIJING).date().isoformat() in holidays():
        return None
    for start, end in PEAK_UTC:
        if start <= now.hour < end:
            return now.replace(hour=end, minute=0, second=0, microsecond=0)
    return None


def peak_from(now: datetime | None = None) -> datetime | None:
    """When the next peak window starts, or None during one. Peak windows
    start on the hour, so stepping hour by hour finds it; a week covers every
    case short of a holiday run longer than that."""
    now = now or datetime.now(timezone.utc)
    if offpeak_from(now) is not None:
        return None
    t = now.replace(minute=0, second=0, microsecond=0)
    for _ in range(24 * 14):
        t += timedelta(hours=1)
        if offpeak_from(t) is not None:
            return t
    return None


def estimate_cost(model: str, prompt_tokens: int, completion_tokens: int, is_local: bool,
                  *, cached_tokens: int = 0, at: datetime | None = None) -> float:
    if is_local:
        return 0.0  # your own electricity is not a line item here
    rate = rate_for(model)
    if not rate:
        return 0.0
    cached = min(cached_tokens, prompt_tokens)
    cost = ((prompt_tokens - cached) / 1e6) * rate.get("in", 0.0) \
        + (cached / 1e6) * rate.get("cached", rate.get("in", 0.0)) \
        + (completion_tokens / 1e6) * rate.get("out", 0.0)
    if "offpeak" in rate and offpeak_from(at) is None:
        cost *= rate["offpeak"]
    return cost


def cached_tokens(u: dict[str, Any]) -> int:
    """Input the provider served from its cache, under whichever name it uses:
    DeepSeek's own field, OpenAI's, or Anthropic's."""
    return int(u.get("prompt_cache_hit_tokens")
               or (u.get("prompt_tokens_details") or {}).get("cached_tokens")
               or u.get("cache_read_input_tokens") or 0)


def record(*, provider: str, model: str, is_local: bool, prompt_tokens: int,
           completion_tokens: int, cached_tokens: int = 0, estimated: bool = False,
           seconds: float = 0.0) -> None:
    """Persist one call. Never raises: accounting must not break the work."""
    from ..db import SessionLocal
    from ..models import Usage

    scope = current()
    try:
        db = SessionLocal()
        try:
            db.add(Usage(
                project_id=scope.project_id,
                provider=provider,
                model=model,
                task=scope.task,
                is_local=1 if is_local else 0,
                prompt_tokens=int(prompt_tokens or 0),
                completion_tokens=int(completion_tokens or 0),
                cached_tokens=int(cached_tokens or 0),
                estimated=1 if estimated else 0,
                cost_usd=estimate_cost(model, prompt_tokens or 0, completion_tokens or 0, is_local,
                                       cached_tokens=cached_tokens or 0),
                seconds=round(seconds, 2),
            ))
            db.commit()
        finally:
            db.close()
    except Exception:
        pass


def approx_tokens(text: str) -> int:
    """Rough count for providers that do not report usage. ~4 chars per token."""
    return max(1, len(text or "") // 4)


# --------------------------------------------------------------------------
# reporting
# --------------------------------------------------------------------------


def summary(db, *, project_id: str = "", days: float | None = None) -> dict[str, Any]:

    from ..models import Project, Usage

    stmt = select(Usage)
    if project_id:
        stmt = stmt.where(Usage.project_id == project_id)
    if days:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")
        stmt = stmt.where(Usage.created_at >= cutoff)
    rows = list(db.scalars(stmt).all())

    def bucket(items: list) -> dict[str, Any]:
        return {
            "calls": len(items),
            "prompt_tokens": sum(r.prompt_tokens for r in items),
            "completion_tokens": sum(r.completion_tokens for r in items),
            "total_tokens": sum(r.prompt_tokens + r.completion_tokens for r in items),
            "cost_usd": round(sum(r.cost_usd for r in items), 4),
            "seconds": round(sum(r.seconds for r in items), 1),
            "estimated_calls": sum(1 for r in items if r.estimated),
        }

    local = [r for r in rows if r.is_local]
    cloud = [r for r in rows if not r.is_local]

    by_model: dict[str, dict[str, Any]] = {}
    for r in rows:
        key = f"{r.provider}:{r.model}"
        entry = by_model.setdefault(key, {
            "provider": r.provider, "model": r.model, "is_local": bool(r.is_local),
            "calls": 0, "total_tokens": 0, "cost_usd": 0.0, "seconds": 0.0,
        })
        entry["calls"] += 1
        entry["total_tokens"] += r.prompt_tokens + r.completion_tokens
        entry["cost_usd"] = round(entry["cost_usd"] + r.cost_usd, 4)
        entry["seconds"] = round(entry["seconds"] + r.seconds, 1)

    by_task: dict[str, dict[str, Any]] = {}
    for r in rows:
        entry = by_task.setdefault(r.task or "other", {
            "task": r.task or "other", "calls": 0, "total_tokens": 0, "cost_usd": 0.0,
        })
        entry["calls"] += 1
        entry["total_tokens"] += r.prompt_tokens + r.completion_tokens
        entry["cost_usd"] = round(entry["cost_usd"] + r.cost_usd, 4)

    by_project: list[dict[str, Any]] = []
    if not project_id:
        names = {p.id: p.name for p in db.scalars(select(Project)).all()}
        seen: dict[str, list] = {}
        for r in rows:
            seen.setdefault(r.project_id, []).append(r)
        for pid, items in seen.items():
            by_project.append({
                "project_id": pid,
                "name": names.get(pid, "unattributed" if not pid else "(deleted)"),
                **bucket(items),
                "local_tokens": sum(x.prompt_tokens + x.completion_tokens for x in items if x.is_local),
                "cloud_tokens": sum(x.prompt_tokens + x.completion_tokens for x in items if not x.is_local),
            })
        by_project.sort(key=lambda p: -p["cost_usd"] or -p["total_tokens"])

    return {
        "total": bucket(rows),
        "local": bucket(local),
        "cloud": bucket(cloud),
        "by_model": sorted(by_model.values(), key=lambda m: -m["total_tokens"]),
        "by_task": sorted(by_task.values(), key=lambda t: -t["total_tokens"]),
        "by_project": by_project,
        "pricing": pricing(),
        "window_days": days,
    }


def recent(db, limit: int = 25, project_id: str = "") -> list[dict[str, Any]]:
    from ..models import Usage

    stmt = select(Usage)
    if project_id:
        stmt = stmt.where(Usage.project_id == project_id)
    return [r.to_dict() for r in db.scalars(stmt.order_by(Usage.created_at.desc()).limit(limit)).all()]


def live_local_model(db) -> dict[str, Any] | None:
    """Which model the local box last actually served, and when."""
    from ..models import Usage

    row = db.scalars(
        select(Usage).where(Usage.is_local == 1).order_by(Usage.created_at.desc()).limit(1)
    ).first()
    if row is None:
        return None
    calls = db.scalar(
        select(func.count()).select_from(Usage).where(Usage.is_local == 1, Usage.model == row.model)
    )
    return {"model": row.model, "provider": row.provider, "last_used": row.created_at,
            "calls": int(calls or 0)}
