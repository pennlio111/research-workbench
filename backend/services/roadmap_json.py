"""The repo's roadmap to its north star, as the repo tells it.

An agent working in the repo keeps `.research/roadmap.json` (the mcts-trajectory
skill's "Roadmap to north star"): a north star, the lanes of work, and items
that are done, active, planned, blocked, parked or rejected, each with what it
depends on. The record of what was done is the trajectory; this is the forward
view. The workbench only shows it — nothing here writes to the file.

The file is read as it is on every ask, because the thing writing it is usually
an agent in another window. A file that does not hold together (a duplicate id,
an unknown status, a dependency on nothing, a cycle) is still shown, with what
is wrong said beside it, rather than hidden.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Project, TNode
from . import repo_sync

ROADMAP = ".research/roadmap.json"
STATUSES = ("done", "active", "planned", "blocked", "parked", "rejected")
LIMIT = 2_000_000


def _text(x: Any) -> str:
    return x.strip() if isinstance(x, str) else ""


def _ids(x: Any) -> list[str]:
    return [i.strip() for i in x if isinstance(i, str) and i.strip()] if isinstance(x, list) else []


def problems(north: dict[str, Any], nodes: list[dict[str, Any]]) -> list[str]:
    """What does not hold together: the same checks `trajectory roadmap` makes."""
    out: list[str] = []
    if not north.get("title"):
        out.append("north star has no title")
    seen: dict[str, dict[str, Any]] = {}
    for n in nodes:
        if n["id"] in seen:
            out.append(f"{n['id']} is used twice")
        seen[n["id"]] = n
        if n["status"] not in STATUSES:
            out.append(f"{n['id']}: unknown status “{n['status']}”")
        if not n["title"]:
            out.append(f"{n['id']} has no title")
    for n in nodes:
        out += [f"{n['id']} depends on {d}, which is not on the roadmap" for d in n["depends"] if d not in seen]
    out += [f"the north star depends on {d}, which is not on the roadmap" for d in north.get("depends", []) if d not in seen]
    state: dict[str, int] = {}

    def walk(i: str, path: list[str]) -> None:
        if state.get(i) == 1:
            out.append("cycle: " + " → ".join(path + [i]))
            return
        if state.get(i) == 2 or i not in seen:
            return
        state[i] = 1
        for d in seen[i]["depends"]:
            walk(d, path + [i])
        state[i] = 2

    for i in seen:
        walk(i, [])
    return out


OPEN = ("active", "planned", "blocked")
STALE_STEPS = 3


def advice(north: dict[str, Any], nodes: list[dict[str, Any]], steps_since: int, updated: str) -> list[dict[str, str]]:
    """What would make the picture clearer, beyond holding together: the habits
    that keep a roadmap readable at a glance. Each is {"id", "text"}, the id
    naming the item it is about ("" for the whole file)."""
    out: list[dict[str, str]] = []
    if not north.get("metric") or not north.get("target"):
        out.append({"id": "", "text": "The north star has no "
                    + " or ".join(k for k in ("metric", "target") if not north.get(k))
                    + ": say how it is measured and what counts as reaching it."})
    if nodes and not any(n["status"] == "active" for n in nodes):
        out.append({"id": "", "text": "Nothing is active: mark what is being worked on now."})
    # Open work should be on the road to the north star: something it unlocks
    # leads, step by step, to the star. If not, either link it or park it.
    unlocks: dict[str, list[str]] = {}
    for n in nodes:
        for d in n["depends"]:
            unlocks.setdefault(d, []).append(n["id"])
    star = north.get("id") or "NS"
    for d in north.get("depends", []):
        unlocks.setdefault(d, []).append(star)
    memo: dict[str, bool] = {}

    def leads(i: str, stack: frozenset[str] = frozenset()) -> bool:
        if i == star:
            return True
        if i in memo:
            return memo[i]
        if i in stack:
            return False
        memo[i] = any(leads(j, stack | {i}) for j in unlocks.get(i, []))
        return memo[i]

    adrift = [n["id"] for n in nodes if n["status"] in OPEN and not leads(n["id"])]
    if adrift:
        out.append({"id": "", "text": f"Not on the road to the north star: {', '.join(adrift)}. "
                    "Name what each unlocks in that item's `depends`, or park it."})
    for n in nodes:
        if n["status"] == "active" and not n["next"]:
            out.append({"id": n["id"], "text": f"{n['id']} is active with no `next`: say the next concrete step."})
        if n["status"] == "blocked" and not (n["next"] or n["evidence"]):
            out.append({"id": n["id"], "text": f"{n['id']} is blocked: say by what (`evidence`) and what would unblock it (`next`)."})
        if n["status"] in OPEN and not n["why"]:
            out.append({"id": n["id"], "text": f"{n['id']} has no `why`: name its link to the north star."})
        if n["status"] == "rejected" and not n["evidence"]:
            out.append({"id": n["id"], "text": f"{n['id']} is rejected with no `evidence`: say what showed it does not work."})
    if steps_since >= STALE_STEPS:
        out.append({"id": "", "text": f"{steps_since} steps were logged after the roadmap was last updated ({updated}): "
                    "bring statuses, evidence and next up to date."})
    return out


def _local_day(at: str) -> str:
    try:
        return datetime.fromisoformat(str(at).replace("Z", "+00:00")).astimezone().date().isoformat()
    except ValueError:
        return str(at)[:10]


def _depth(nodes: list[dict[str, Any]]) -> dict[str, int]:
    """How many steps of dependency sit under each item (0 = needs nothing).
    Cycles and missing ids count as nothing, so a broken file still lays out."""
    by = {n["id"]: n for n in nodes}
    memo: dict[str, int] = {}

    def d(i: str, stack: frozenset[str]) -> int:
        if i in memo:
            return memo[i]
        if i not in by or i in stack:
            return -1
        v = 1 + max((d(x, stack | {i}) for x in by[i]["depends"]), default=-1)
        memo[i] = v
        return v

    return {i: d(i, frozenset()) for i in by}


def read(db: Session, p: Project) -> dict[str, Any]:
    root = repo_sync.folder_of(p)
    if root is None:
        return {"source": "none"}
    f = root / ROADMAP
    base: dict[str, Any] = {"source": "missing", "path": ROADMAP, "mtime": repo_sync._mtime(f)}
    try:
        raw = f.read_bytes()
    except (FileNotFoundError, NotADirectoryError):
        return base
    except OSError as e:
        return base | {"source": "error", "error": str(e)}
    if len(raw) > LIMIT:
        return base | {"source": "error", "error": "the file is too large to show"}
    try:
        data = json.loads(raw.decode("utf-8", "replace"))
    except ValueError as e:
        return base | {"source": "error", "error": f"not JSON: {e}"}
    if not isinstance(data, dict):
        return base | {"source": "error", "error": "not a roadmap (expected an object)"}

    ns = data.get("north_star") if isinstance(data.get("north_star"), dict) else {}
    north = {"id": _text(ns.get("id")) or "NS", "title": _text(ns.get("title")), "metric": _text(ns.get("metric")),
             "target": _text(ns.get("target")), "depends": _ids(ns.get("depends"))}
    nodes = []
    for i, n in enumerate(x for x in data.get("nodes") or [] if isinstance(x, dict)):
        nodes.append({
            "id": _text(n.get("id")) or f"#{i + 1}", "lane": _text(n.get("lane")),
            "status": _text(n.get("status")) or "planned", "kind": _text(n.get("kind")),
            "title": _text(n.get("title")), "resolving": _text(n.get("resolving")), "why": _text(n.get("why")),
            "evidence": _text(n.get("evidence")), "next": _text(n.get("next")),
            "refs": _ids(n.get("refs")), "depends": _ids(n.get("depends")),
        })
    lanes = _ids(data.get("lanes"))
    # Lanes an item names but the list leaves out still get a row, after the listed ones.
    lanes += [ln for ln in dict.fromkeys(n["lane"] for n in nodes) if ln not in lanes]
    depth = _depth(nodes)
    for n in nodes:
        n["depth"] = max(depth.get(n["id"], 0), 0)

    # Which refs are steps of this project's trajectory, so they can open there.
    said = {r for n in nodes for r in n["refs"] if re.fullmatch(r"[SAO]\d+", r)}
    steps = sorted(db.scalars(select(TNode.node_id).where(
        TNode.project_id == p.id, TNode.kind != "registry", TNode.node_id.in_(said))).all()) if said else []

    updated = _text(data.get("updated"))
    since = 0
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", updated):
        # `updated` is the writer's local date; step times are UTC. Compared as
        # local days, as `trajectory roadmap` does, so both say the same.
        since = sum(1 for at in db.scalars(select(TNode.created_at).where(
            TNode.project_id == p.id, TNode.kind == "state")) if _local_day(at) > updated)

    return base | {
        "source": "file", "updated": _text(data.get("updated")), "policy": _text(data.get("policy")),
        "north_star": north, "lanes": lanes, "nodes": nodes, "steps": steps,
        "problems": problems(north, nodes), "advice": advice(north, nodes, since, updated),
    }
