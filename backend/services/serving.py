"""What each model provider is doing right now, for a glance from anywhere.

Settings tests a provider by asking it a question — a real call, slow on a
local box and billed on a hosted one. This asks only what is free: whether the
server answers its model list, and, for an Ollama server, which models it has
in memory (`/api/ps`) and which are installed (`/api/tags`). All providers at
once, a few seconds at most, so the panel can open on it.
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx

from .. import settings

WAIT = 3.0


def _get(url: str, key: str = "") -> tuple[Any, float] | None:
    t = time.monotonic()
    try:
        r = httpx.get(url, headers={"Authorization": f"Bearer {key}"} if key else {}, timeout=WAIT)
    except httpx.HTTPError:
        return None
    if r.status_code >= 400:
        return None
    try:
        return r.json(), (time.monotonic() - t) * 1000
    except ValueError:
        return None


def _ollama(root: str) -> dict[str, Any] | None:
    """Ollama's own view: version, what is loaded, what is installed. None for a
    server that is not Ollama (vLLM, LM Studio and llama.cpp lack these routes)."""
    v = _get(f"{root}/api/version")
    if not v:
        return None
    ps = _get(f"{root}/api/ps")
    tags = _get(f"{root}/api/tags")
    loaded = [{
        "name": m.get("name", ""),
        "vram_gb": round((m.get("size_vram") or 0) / 1e9, 1),
        "context": m.get("context_length") or None,
        "until": m.get("expires_at") or "",
    } for m in ((ps[0] if ps else {}) or {}).get("models") or []]
    installed = [{
        "name": m.get("name", ""),
        "size_gb": round((m.get("size") or 0) / 1e9, 1),
        "params": (m.get("details") or {}).get("parameter_size", ""),
        "quant": (m.get("details") or {}).get("quantization_level", ""),
    } for m in ((tags[0] if tags else {}) or {}).get("models") or []]
    return {"version": (v[0] or {}).get("version", ""), "loaded": loaded, "installed": installed}


def _one(name: str, cfg: dict[str, Any]) -> dict[str, Any]:
    local = bool(cfg.get("local"))
    base = (cfg.get("base_url") or "").rstrip("/")
    key = cfg.get("api_key") or ""
    out: dict[str, Any] = {
        "name": name, "label": cfg.get("label") or name, "local": local,
        "model": cfg.get("model") or "", "base_url": base if local else "",
        "configured": bool(base and cfg.get("model")) if local else bool(key),
        "up": False, "ms": None, "served": [],
    }
    if not out["configured"] or not base or cfg.get("kind") == "anthropic":
        return out
    got = _get(f"{base}/models", key)
    if got:
        data, ms = got
        items = data.get("data") if isinstance(data, dict) else data
        out["served"] = [it.get("id") if isinstance(it, dict) else str(it) for it in items or []]
        out["up"], out["ms"] = True, round(ms)
    if local and out["up"]:
        root = base[:-3] if base.endswith("/v1") else base
        out["ollama"] = _ollama(root)
    if out["model"] and out["served"]:
        # The model asked for, as the server spells it: Ollama adds ":latest".
        out["model_served"] = any(s == out["model"] or s.split(":")[0] == out["model"] for s in out["served"])
    return out


def status() -> dict[str, Any]:
    cfg = settings.load_config()
    names = list((cfg.get("providers") or {}).keys())
    configs = {}
    for n in names:
        try:
            configs[n] = settings.provider_config(n)[1]
        except KeyError:
            pass
    with ThreadPoolExecutor(max_workers=max(1, len(configs))) as pool:
        providers = list(pool.map(lambda kv: _one(*kv), configs.items()))
    return {
        "chat_provider": cfg.get("chat_provider") or "deepseek",
        "routes": {k: v for k, v in (cfg.get("task_providers") or {}).items()},
        "providers": providers,
    }
