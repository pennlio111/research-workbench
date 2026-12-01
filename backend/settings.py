"""Filesystem layout and configuration for the research workbench.

Everything the workbench owns lives under one home directory so the whole
portfolio is a single backup-able folder:

    ~/.research-workbench/
        workbench.db        SQLite: projects, papers, notes, trees, ideas
        files/<paper_id>/   downloaded PDFs and rendered page assets
        exports/            .ai_trajectory.json exports, bibtex, reports
        activity/           the trace: one anonymised .jsonl per day
        config.json         provider keys + preferences (never committed)

Override the root with RESEARCH_WORKBENCH_HOME.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

DEFAULT_HOME = Path.home() / ".research-workbench"


def home() -> Path:
    return Path(os.environ.get("RESEARCH_WORKBENCH_HOME", str(DEFAULT_HOME))).expanduser()


def db_path() -> Path:
    return home() / "workbench.db"


def files_dir() -> Path:
    return home() / "files"


def exports_dir() -> Path:
    return home() / "exports"


def activity_dir() -> Path:
    """Where the trace lands, one file per day.

    A folder of its own rather than a table only, because the point of the
    trace is to be readable by something that is not this app — a model
    handed the last fortnight, a notebook, `jq`. A directory of dated JSONL
    is the format every one of those already speaks.
    """
    return home() / "activity"


def config_path() -> Path:
    return home() / "config.json"


def paper_dir(paper_id: str) -> Path:
    d = files_dir() / paper_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def ensure_layout() -> None:
    for d in (home(), files_dir(), exports_dir(), activity_dir()):
        d.mkdir(parents=True, exist_ok=True)


# --------------------------------------------------------------------------
# config
# --------------------------------------------------------------------------

DEFAULT_CONFIG: dict[str, Any] = {
    "chat_provider": "deepseek",
    # Route individual jobs to different back-ends. Empty means "use chat_provider".
    # Bulk work (summaries, per-paper analysis) is the natural fit for the local box;
    # keep a hosted model for the reasoning-heavy jobs if you want.
    "task_providers": {
        "summarize": "",
        "analyze": "",
        "brainstorm": "",
        "discussion": "",
        # The proposer in an evolve run: drafts a revision per round. Cheap and
        # plentiful, so a natural job for the local box; the challenger and the
        # judge stay on "discussion".
        "propose": "",
        "label": "",
        # A note you wrote, put into the log as a step: your own words given
        # shape, no reading of papers — light work for the local box.
        "log": "",
        # Guided reading. `guide` builds the story and the beacons in the
        # background; `ask` is the reader waiting on an answer, so it is the one
        # worth pointing at whichever model replies fastest.
        "guide": "",
        "ask": "",
        # The weekly discover feed: screening the finds and a quick comment on
        # each — search-heavy reading, the hosted model's work.
        "discover": "",
        # Which model is shown a screenshot. Most models cannot see one at all,
        # so this is less a preference than a fact about what is installed —
        # left empty, the workbench finds whichever configured model can.
        "vision": "",
        # A paper put into Chinese, page by page. Fidelity matters more than
        # speed; left empty it goes to chat_provider (DeepSeek).
        "translate": "",
        # Rewrite and tighten, on the long text boxes: your own words, edited.
        # Light and waited-on — left empty it goes to the local model if one
        # is configured (api/assist.py), else the default.
        "rewrite": "",
    },
    "providers": {
        "deepseek": {
            "api_key": "",
            # DeepSeek's alias for its newest Flash model (V4.1 as of 2026-09).
            # deepseek-chat and deepseek-reasoner were retired on 2026-07-24;
            # deepseek-v4-flash still answers, but only as a forward to this.
            "model": "deepseek-flash",
            "base_url": "https://api.deepseek.com/v1",
            "kind": "openai",
            # deepseek-flash thinks by default, and the budgets in this app were
            # set for a model that answers straight away. Turn it on here only
            # with a reasoning_headroom to pay for it.
            "extra_body": {"thinking": {"type": "disabled"}},
        },
        # Anything OpenAI-compatible on your own hardware: vLLM (:8000/v1),
        # Ollama (:11434/v1), LM Studio (:1234/v1), llama.cpp server (:8080/v1).
        # No API key needed; point base_url at the machine that runs it.
        "local": {
            "api_key": "",
            "model": "",
            "base_url": "http://localhost:11434/v1",
            "kind": "openai",
            "local": True,
            "label": "Local model",
            # Extra tokens granted on top of each prompt's budget, so a
            # reasoning model can think and still have room to answer.
            "reasoning_headroom": 1024,
        },
        "openai": {
            "api_key": "",
            "model": "gpt-4o-mini",
            "base_url": "https://api.openai.com/v1",
            "kind": "openai",
        },
        "anthropic": {
            "api_key": "",
            "model": "claude-sonnet-5",
            "base_url": "https://api.anthropic.com",
            "kind": "anthropic",
        },
    },
    # What the workbench does on its own. Everything here is opt-out: an import
    # that quietly spends API budget without being asked is not a good assistant.
    "automation": {
        "auto_parse": True,      # a new paper is read into an advance record
        "auto_guide": True,      # ...and gets the guided read: story, route, beacons
        "auto_cluster": True,    # the library regroups after new parses land
        "auto_maps": True,       # maps that have been read once take in new papers
        "auto_fetch_pdf": True,  # missing PDFs are retrieved before parsing
        # Reads nobody asked for wait for the provider's off-peak hours, where it
        # has them (DeepSeek: half price outside weekday 01–04 and 06–10 UTC).
        "offpeak_only": True,
        # Chinese public holidays (Beijing dates, YYYY-MM-DD): off-peak all day.
        # Announced each year, so kept here for you to add to.
        "holidays": [],
        # The off-peak sweep (services/sweep.py): on a schedule, find what the
        # library has fallen behind on and queue it for half-price hours.
        "sweep": {
            # Conservative by default: weekly, and only what changes call for.
            "every": "weekly",       # off | daily | weekly | biweekly
            # A paper is parsed and read once; the sweep never reads one again.
            # What recurs is the summary of the library, when it has changed.
            "maps": True,            # papers maps, concept maps, core concepts
            "unread": False,         # papers with a PDF never read: their one read
            "index": True,           # the search index (free)
            "limit": 10,             # never-read papers per sweep, at most
        },
        # Network-bound work, so this is about what the model server will take
        # in parallel rather than about cores. Raise it for a hosted API; match
        # it to the batch size your local box is serving.
        "workers": 8,
    },
    # The trace: what you and the workbench did, kept so it can be read back.
    #
    # `anonymise` decides what reaches the folder on disk, which is the copy
    # meant to leave the machine — pasted to a model, checked into a notebook.
    # The database keeps the un-redacted version either way; this is only about
    # the mirror.
    #
    #   hashed  ids become stable salted digests, free text is dropped, and the
    #           structure survives: durations, pages, counts, verbs. Enough to
    #           reason about how you read; not enough to say what you read.
    #   strict  the same, minus anything that could re-identify a paper by its
    #           shape — page counts, section names, tags.
    #   off     verbatim. Local-only, for when you are the only reader.
    "activity": {
        "log_to_disk": True,
        "anonymise": "hashed",
        # 0 keeps everything. Set a number of days to have the folder trimmed
        # on startup — the database is unaffected.
        "keep_days": 0,
    },
    # The lock on the door, for when the workbench is reachable from another
    # device. Both values are written by `services/auth.py` and read by nothing
    # else — see `public_config` for why they are the one section that never
    # reaches the browser.
    #
    #   passcode_hash  PBKDF2 digest, or "" for no lock at all
    #   secret         what sessions are signed with; rotating it signs every
    #                  device out, which is what a passcode change does
    "server": {"passcode_hash": "", "secret": ""},
    # Your rates, USD per 1M tokens, keyed by model-id prefix. Published
    # prices move, so these are editable rather than baked in.
    "pricing": {},
    "embedding": {"method": "tfidf", "dims": 64},
    "zotero": {"library_id": "", "library_type": "group", "api_key": ""},
    # Optional. Semantic Scholar stands in for OpenAlex when its daily quota is
    # out; a free key (semanticscholar.org/product/api) gives a rate of your own.
    "semantic_scholar": {"api_key": ""},
    "reader": {"highlight_colors": ["yellow", "green", "cyan", "magenta", "orange", "violet"]},
    # Things the app worked out for itself and would rather not pay to work out
    # again. Not settings; kept here because they have no better home.
    "derived": {},
}

# env var -> (config section path)
_ENV_MAP = [
    ("DEEPSEEK_API_KEY", ("providers", "deepseek", "api_key")),
    ("OPENAI_API_KEY", ("providers", "openai", "api_key")),
    ("ANTHROPIC_API_KEY", ("providers", "anthropic", "api_key")),
    ("LOCAL_LLM_BASE_URL", ("providers", "local", "base_url")),
    ("LOCAL_LLM_MODEL", ("providers", "local", "model")),
    ("LOCAL_LLM_API_KEY", ("providers", "local", "api_key")),
    ("ZOTERO_API_KEY", ("zotero", "api_key")),
    ("ZOTERO_LIBRARY_ID", ("zotero", "library_id")),
    ("SEMANTIC_SCHOLAR_API_KEY", ("semantic_scholar", "api_key")),
]


def _deep_merge(base: dict, over: dict) -> dict:
    out = dict(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _set_path(cfg: dict, path: tuple[str, ...], value: Any) -> None:
    node = cfg
    for key in path[:-1]:
        node = node.setdefault(key, {})
    node[path[-1]] = value


def load_config() -> dict[str, Any]:
    """Config file merged over defaults, with env vars winning over both."""
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    p = config_path()
    if p.exists():
        try:
            cfg = _deep_merge(cfg, json.loads(p.read_text("utf-8")))
        except (json.JSONDecodeError, OSError):
            pass
    for env, path in _ENV_MAP:
        val = os.environ.get(env)
        if val:
            _set_path(cfg, path, val)
    return cfg


def save_config(patch: dict[str, Any]) -> dict[str, Any]:
    """Merge `patch` into the stored config. Blank secrets are dropped so the
    UI can round-trip a masked config without wiping keys."""
    ensure_layout()
    stored: dict[str, Any] = {}
    p = config_path()
    if p.exists():
        try:
            stored = json.loads(p.read_text("utf-8"))
        except (json.JSONDecodeError, OSError):
            stored = {}
    patch = _strip_blank_secrets(patch)
    merged = _deep_merge(stored, patch)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(merged, indent=2), "utf-8")
    tmp.replace(p)
    try:
        p.chmod(0o600)
    except OSError:
        pass
    return load_config()


_SECRET_KEYS = {"api_key"}


def _strip_blank_secrets(node: Any) -> Any:
    if not isinstance(node, dict):
        return node
    out = {}
    for k, v in node.items():
        if k in _SECRET_KEYS and (v is None or v == ""):
            continue
        out[k] = _strip_blank_secrets(v) if isinstance(v, dict) else v
    return out


def public_config() -> dict[str, Any]:
    """Config safe to hand to the browser: secrets replaced by a boolean."""
    cfg = json.loads(json.dumps(load_config()))
    for name, prov in cfg.get("providers", {}).items():
        has_key = bool(prov.pop("api_key", ""))
        prov["has_key"] = has_key
        # A local server needs a URL and a model to ask for, not a key. The URL
        # alone is the default every install starts with, so it cannot count:
        # a fresh install would claim a model it does not have.
        prov["configured"] = (bool(prov.get("base_url") and prov.get("model"))
                              if prov.get("local") else has_key)
    z = cfg.get("zotero", {})
    z["has_key"] = bool(z.pop("api_key", ""))
    s2 = cfg.setdefault("semantic_scholar", {})
    s2["has_key"] = bool(s2.pop("api_key", ""))

    # The whole `server` section, replaced rather than masked.
    #
    # These two are a different kind of secret from an API key. A leaked
    # provider key spends someone's money; the signing secret *is* the lock —
    # anyone holding it can mint a session cookie and walk in, no passcode
    # involved, and the digest beside it is worth a dictionary attack against a
    # passcode short enough to type on a tablet.
    #
    # So this section is rebuilt from scratch on the way out, which means a key
    # added to it later cannot be leaked by being forgotten here. What the UI
    # actually needs is one boolean, and it is on `/auth/status` too.
    cfg["server"] = {"locked": bool((cfg.get("server") or {}).get("passcode_hash"))}
    return cfg


def provider_config(name: str | None = None) -> tuple[str, dict[str, Any]]:
    cfg = load_config()
    name = name or cfg.get("chat_provider") or "deepseek"
    prov = (cfg.get("providers") or {}).get(name)
    if not prov:
        raise KeyError(f"unknown provider '{name}'")
    return name, prov


def provider_for_task(task: str) -> str | None:
    """Which provider handles `task` ('summarize', 'analyze', ...).

    None means "fall back to the default chat provider".
    """
    cfg = load_config()
    chosen = (cfg.get("task_providers") or {}).get(task) or ""
    if chosen and chosen in (cfg.get("providers") or {}):
        return chosen
    return None
