"""Round-trip a project's trajectory with the mcts-trajectory plugin format.

The plugin keeps `.ai_trajectory.json` next to the code it describes. The
workbench keeps the same tree in SQLite so it can be joined against the paper
library. Both directions are lossless for every field the plugin defines;
workbench-only fields ride along in `payload` and are re-emitted on export.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone  # noqa: F401  (used by read_trajectory_stats)
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from ..models import Paper, Project, RepoSync, TEdge, TNode, utcnow

# The fields of the plugin's schema that have a column of their own. Everything
# else in a node, known or not and empty or not, rides in `payload`.
STATE_COLS = {"id", "type", "title", "summary", "created_at", "parent_action", "status"}
ACTION_COLS = {"id", "type", "title", "from_state", "created_at", "status"}
OBS_COLS = {"id", "type", "title", "summary", "from_action", "created_at"}


class BadTrajectory(ValueError):
    """The file is there and is not a trajectory."""


def _rest(src: dict, columns: set[str]) -> dict:
    return {k: v for k, v in src.items() if k not in columns}


def parse(raw: str | bytes) -> dict[str, Any]:
    """Read a trajectory, or say what is wrong with it.

    Checked in full before anything is replaced: a half-written file, a merge
    conflict or an empty object must not cost the copy already loaded.
    """
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as e:
        raise BadTrajectory(f"not valid JSON: {e}") from e
    if not isinstance(data, dict):
        raise BadTrajectory("not a JSON object")
    for part in ("states", "actions", "observations"):
        coll = data.get(part) or {}
        if not isinstance(coll, dict) or not all(isinstance(v, dict) for v in coll.values()):
            raise BadTrajectory(f"'{part}' is not a map of ids to records")
    if not data.get("states"):
        raise BadTrajectory("it has no states")
    edges = data.get("edges") or []
    if not isinstance(edges, list) or not all(isinstance(e, dict) for e in edges):
        raise BadTrajectory("'edges' is not a list of records")
    return data


def load_file(path: str | Path) -> dict[str, Any]:
    p = Path(path).expanduser()
    if p.is_dir():
        p = p / ".ai_trajectory.json"
    if not p.exists():
        raise FileNotFoundError(f"no trajectory file at {p}")
    return parse(p.read_bytes())


def _records(data: dict[str, Any]):
    """Every node of a trajectory, as the columns and payload it is stored as."""
    for sid, s in (data.get("states") or {}).items():
        yield sid, dict(
            kind="state", title=str(s.get("title") or sid), summary=str(s.get("summary") or ""),
            parent=s.get("parent_action") or "", status=s.get("status") or "default",
            payload=_rest(s, STATE_COLS), created_at=s.get("created_at") or "")
    for aid, a in (data.get("actions") or {}).items():
        yield aid, dict(
            kind="action", title=str(a.get("title") or aid), summary=str(a.get("hypothesis") or ""),
            parent=a.get("from_state") or "", status=a.get("status") or "complete",
            payload=_rest(a, ACTION_COLS), created_at=a.get("created_at") or "")
    for oid, o in (data.get("observations") or {}).items():
        yield oid, dict(
            kind="observation", title=str(o.get("title") or oid), summary=str(o.get("summary") or ""),
            parent=o.get("from_action") or "", status=o.get("verdict") or "neutral",
            payload=_rest(o, OBS_COLS), created_at=o.get("created_at") or "")


def _same_step(old: dict[str, Any], new: dict[str, Any]) -> bool:
    """An id can be reused on another branch for a different step; a step can be
    retitled or redated. Both at once is a different step."""
    return old["kind"] == new["kind"] and (
        old["title"] == new["title"]
        or bool(new["created_at"]) and old["created_at"] == new["created_at"])


def sync_row(db: Session, project: Project) -> RepoSync:
    row = db.get(RepoSync, project.id)
    if row is None:
        row = RepoSync(project_id=project.id, removed=[], allow_log=0, allow_export=0, traj_hash="",
                       traj_loaded_at="", traj_raw="", db_digest="", traj_error="", card_hash="",
                       card_loaded_at="", card_raw="", card_error="")
        db.add(row)
        db.flush()
    return row


def import_into_project(db: Session, project: Project, data: dict[str, Any], *,
                        replace: bool = True, touch: bool = True) -> dict[str, Any]:
    """Load a plugin trajectory into a project. Replaces the project's tree by default.

    A step that is already here is updated in its row rather than deleted and
    made again: papers linked to it and notes anchored to it point at the row.
    """
    counts = {"state": 0, "action": 0, "observation": 0, "edges": 0}
    row = sync_row(db, project)
    have = {n.node_id: n for n in db.scalars(
        select(TNode).where(TNode.project_id == project.id, TNode.kind != "registry")).all()}
    incoming = dict(_records(data))

    removed = {r["row_id"]: r for r in (row.removed or [])}

    def drop(n: TNode) -> None:
        removed[n.id] = {"row_id": n.id, "node_id": n.node_id, "kind": n.kind, "title": n.title,
                         "created_at": n.created_at, "paper_ids": [p.id for p in n.papers]}
        db.delete(n)

    for nid, n in list(have.items()):
        rec = incoming.get(nid)
        was = {"kind": n.kind, "title": n.title, "created_at": n.created_at}
        if rec is None and replace or rec is not None and not _same_step(was, rec):
            drop(have.pop(nid))
    db.flush()   # before inserting: the ids may be taken up again

    for nid, rec in incoming.items():
        n = have.get(nid)
        if n is None:
            back = next((r for r in removed.values()
                         if r["node_id"] == nid and _same_step(r, rec)), None)
            n = TNode(project_id=project.id, node_id=nid)
            if back is not None:
                del removed[back["row_id"]]
                if db.get(TNode, back["row_id"]) is None:
                    n.id = back["row_id"]
                n.papers = [p for p in (db.get(Paper, x) for x in back["paper_ids"]) if p is not None]
            db.add(n)
        for k, v in rec.items():
            if k != "created_at":
                setattr(n, k, v)
        n.created_at = rec["created_at"] or n.created_at or utcnow()
        counts[rec["kind"]] += 1
    row.removed = list(removed.values())

    if replace:
        db.execute(delete(TEdge).where(TEdge.project_id == project.id))
        seen: set[tuple] = set()
    else:
        seen = {(e.src, e.dst, e.kind) for e in db.scalars(
            select(TEdge).where(TEdge.project_id == project.id)).all()}
    for e in data.get("edges") or _derive_edges(data):
        if not e.get("from") or not e.get("to"):
            continue
        key = (e["from"], e["to"], e.get("kind") or "transitions")
        if not replace and key in seen:
            continue
        db.add(TEdge(project_id=project.id, src=key[0], dst=key[1], kind=key[2],
                     note=str(e.get("note") or "")))
        counts["edges"] += 1

    project.current_state = data.get("current_state") or ""
    project.counters = data.get("counters") or _infer_counters(data)
    if touch:
        project.updated_at = utcnow()
    else:   # named in the UPDATE as it stands, or `onupdate` would move it
        flag_modified(project, "updated_at")

    db.flush()
    # Artifacts have no visual role yet but must survive a round-trip, so they
    # are parked verbatim rather than dropped.
    _stash_artifacts(db, project, data.get("artifacts") or {})
    db.flush()
    return counts


_ARTIFACT_NODE = "__artifacts__"


def _stash_artifacts(db: Session, project: Project, artifacts: dict) -> None:
    """Artifacts have no visual role yet, but must survive a round-trip."""
    existing = db.scalar(
        select(TNode).where(TNode.project_id == project.id, TNode.node_id == _ARTIFACT_NODE)
    )
    if existing is None:
        if not artifacts:
            return
        db.add(TNode(project_id=project.id, node_id=_ARTIFACT_NODE, kind="registry",
                     title="artifact registry", payload={"artifacts": artifacts}))
    else:
        existing.payload = {"artifacts": artifacts}


def _artifacts_of(db: Session, project: Project) -> dict:
    row = db.scalar(select(TNode).where(TNode.project_id == project.id, TNode.node_id == _ARTIFACT_NODE))
    return (row.payload or {}).get("artifacts", {}) if row else {}


def _derive_edges(data: dict) -> list[dict]:
    edges = []
    for aid, a in (data.get("actions") or {}).items():
        if a.get("from_state"):
            edges.append({"from": a["from_state"], "to": aid, "kind": "executes"})
    for oid, o in (data.get("observations") or {}).items():
        if o.get("from_action"):
            edges.append({"from": o["from_action"], "to": oid, "kind": "yields"})
        if o.get("leads_to_state"):
            edges.append({"from": oid, "to": o["leads_to_state"], "kind": "transitions"})
    return edges


def _infer_counters(data: dict) -> dict:
    def top(prefix, coll):
        best = 0
        for k in coll or {}:
            if k.startswith(prefix) and k[1:].isdigit():
                best = max(best, int(k[1:]))
        return best
    return {
        "S": top("S", data.get("states")),
        "A": top("A", data.get("actions")),
        "O": top("O", data.get("observations")),
    }


# --------------------------------------------------------------------------
# export
# --------------------------------------------------------------------------


def _emit(nid: str, n: dict[str, Any]) -> dict[str, Any]:
    """One stored node, as the plugin writes it. The inverse of `_records`."""
    p = dict(n["payload"])
    if n["kind"] == "state":
        return {
            "id": nid, "type": "state", "title": n["title"], "summary": n["summary"],
            "created_at": n["created_at"], "parent_action": n["parent"] or None,
            "status": n["status"] or "default",
            # Always present, even when empty: the plugin's schema expects it.
            "artifacts": p.get("artifacts", []),
            **p,
        }
    if n["kind"] == "action":
        out = {
            "id": nid, "type": "action", "title": n["title"], "from_state": n["parent"],
            "created_at": n["created_at"], "status": n["status"] or "complete", **p,
        }
        if n["summary"]:   # the column is what an edit changes
            out["hypothesis"] = n["summary"]
        return out
    return {
        "id": nid, "type": "observation", "title": n["title"], "summary": n["summary"],
        "from_action": n["parent"], "created_at": n["created_at"],
        # The verdict has a column; a copy in the payload must not outrank it.
        **p, "verdict": n["status"] or "neutral",
    }


def export_project(db: Session, project: Project) -> dict[str, Any]:
    nodes = db.scalars(select(TNode).where(TNode.project_id == project.id)).all()
    edges = db.scalars(select(TEdge).where(TEdge.project_id == project.id)).all()

    states, actions, observations = {}, {}, {}
    part = {"state": states, "action": actions, "observation": observations}
    for n in nodes:
        if n.kind in part:
            part[n.kind][n.node_id] = _emit(n.node_id, dict(
                kind=n.kind, title=n.title, summary=n.summary, parent=n.parent, status=n.status,
                payload=n.payload or {}, created_at=n.created_at))

    return {
        "version": "1.0",
        "repo": project.repo_path or project.name,
        "created_at": project.created_at,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "current_state": project.current_state or (sorted(states) [0] if states else "S1"),
        "counters": project.counters or {"S": len(states), "A": len(actions), "O": len(observations)},
        "states": states,
        "actions": actions,
        "observations": observations,
        "artifacts": _artifacts_of(db, project),
        "edges": [{"from": e.src, "to": e.dst, "kind": e.kind} for e in edges],
    }


def digest(db: Session, project: Project) -> str:
    """Identity of the tree as the database holds it — not of when, or where."""
    d = export_project(db, project)
    d = {k: d[k] for k in ("current_state", "counters", "states", "actions", "observations", "artifacts", "edges")}
    d["edges"] = sorted(d["edges"], key=lambda e: (e["from"], e["to"], e["kind"]))
    return hashlib.sha256(json.dumps(d, sort_keys=True).encode()).hexdigest()


def overlay(raw: dict[str, Any], mine: dict[str, Any]) -> dict[str, Any]:
    """The database's tree written over the file it came from.

    The database has a place for what the workbench understands. Anything else
    in the file — notes on an edge, a field from a newer plugin, the order of
    the keys — is the file's, and stays.
    """
    out = {**raw, **{k: mine[k] for k in ("updated_at", "current_state", "counters", "artifacts")}}
    for k in ("version", "repo", "created_at"):
        out.setdefault(k, mine[k])
    # What the file said, put through the same spelling as `mine`: where the two
    # agree nothing has changed, and the file's own spelling of it (null, "",
    # left out) is kept.
    read = {nid: _emit(nid, rec) for nid, rec in _records(raw)}
    for part in ("states", "actions", "observations"):
        was = raw.get(part) or {}
        out[part] = {}
        for nid in [*(i for i in was if i in mine[part]), *(i for i in mine[part] if i not in was)]:
            old, before, new = was.get(nid, {}), read.get(nid, {}), mine[part][nid]
            rec = {}
            for k in [*old, *(k for k in new if k not in old)]:
                if nid in was and k in before and before[k] == new.get(k):
                    if k in old:
                        rec[k] = old[k]
                elif k in new:
                    rec[k] = new[k]
            out[part][nid] = rec
    left = list(raw.get("edges") or [])
    out["edges"] = []
    for e in mine["edges"]:
        same = next((x for x in left if (x.get("from"), x.get("to"), x.get("kind") or "transitions")
                     == (e["from"], e["to"], e["kind"])), None)
        if same is not None:
            left.remove(same)
        out["edges"].append(same or e)
    return out


def dump(data: dict[str, Any]) -> bytes:
    """As the plugin writes it, so the two do not fight over the diff."""
    return (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


# --------------------------------------------------------------------------
# discovery
# --------------------------------------------------------------------------


def read_trajectory_stats(repo: Path) -> dict[str, Any] | None:
    """S/A/O counts for a repo's trajectory file, or None if it has none."""
    f = repo / ".ai_trajectory.json"
    if not f.exists():
        return None
    try:
        data = parse(f.read_bytes())
    except (ValueError, OSError):
        return None
    return {
        "states": len(data.get("states") or {}),
        "actions": len(data.get("actions") or {}),
        "observations": len(data.get("observations") or {}),
        "updated_at": data.get("updated_at", ""),
        "file_mtime": datetime.fromtimestamp(f.stat().st_mtime, timezone.utc).isoformat(timespec="seconds"),
    }


# What makes a directory look like somebody's project rather than a container.
# Deliberately not just `.git`: plenty of real work lives in a folder that was
# never `git init`-ed, and refusing to list it is how a repo becomes invisible.
PROJECT_MARKERS = (
    ".git", ".ai_trajectory.json", ".claude", ".gitignore", "README.md", "readme.md",
    "pyproject.toml", "package.json", "requirements.txt", "Cargo.toml", "go.mod",
)


def scan_repos(root: str | Path, max_depth: int = 2) -> list[dict[str, Any]]:
    """Every project folder under `root`, whether or not it has a trajectory yet.

    Listing only folders that already carry `.ai_trajectory.json` makes the
    dialog useless for the common case — a repo you have been working in for
    months and now want to track. Such a folder is a first-class row here; it
    simply offers to be connected rather than imported.
    """
    root = Path(root).expanduser()
    found: list[dict[str, Any]] = []
    if not root.exists():
        return found

    def walk(d: Path, depth: int):
        if depth > max_depth:
            return
        stats = read_trajectory_stats(d)
        is_repo = (d / ".git").exists()
        looks_like_project = any((d / m).exists() for m in PROJECT_MARKERS)
        if looks_like_project or stats:
            found.append({
                "repo_path": str(d),
                "name": d.name,
                "is_git": is_repo,
                "has_trajectory": stats is not None,
                "states": (stats or {}).get("states", 0),
                "actions": (stats or {}).get("actions", 0),
                "observations": (stats or {}).get("observations", 0),
                "updated_at": (stats or {}).get("updated_at", ""),
                "file_mtime": (stats or {}).get("file_mtime", ""),
            })
            return  # a repo is a leaf; do not descend into it
        try:
            entries = list(d.iterdir())
        except (PermissionError, OSError):
            return
        for e in entries:
            if e.is_dir() and not e.name.startswith("."):
                walk(e, depth + 1)

    walk(root, 0)
    # Repos carrying history first, then everything else by name.
    return sorted(found, key=lambda r: (not r["has_trajectory"], -r["states"], r["name"].lower()))

