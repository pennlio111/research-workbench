"""What a project's repo says, loaded and kept as the copy on screen.

The repo holds the record; the workbench displays it (`research-log/1`). Three
things follow, and they are this file:

  the file wins     `refresh` reloads whenever the bytes on disk are not the
                    bytes last loaded — compared by hash, never by date.
  nothing is lost   a file that cannot be read leaves the last good copy where
                    it is; a tree about to be replaced by one it did not come
                    from is written to backups/ first; a step logged here and
                    not yet in the repo stops the reload until you choose.
  nobody is fooled  a write that the next reload would erase is refused, with
                    the reason, rather than accepted and dropped.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import settings
from ..db import SessionLocal, is_transient
from ..models import Idea, Project, RepoSync, TNode, utcnow
from . import ideas as idea_svc
from . import repo, trajectory_io

#: Any 1.x: a later minor version only adds fields, and unknown ones are ignored.
STANDARD = re.compile(r"research-log/1(\.\d+)?")
TRAJECTORY = ".ai_trajectory.json"
CARD = ".research/project.json"
BOARD_STATES = ("todo", "doing", "blocked", "done")
NOTE_SUFFIXES = {".md", ".markdown", ".txt"}
NOTE_LIMIT = 2_000_000
#: The working history, shown before the ledgers it was written from.
FIRST_KINDS = ("decisions", "reflection", "ideas")

_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)


class ReadOnly(RuntimeError):
    """The project's record is in its repo, and this would not reach it."""


class ExportRefused(RuntimeError):
    def __init__(self, message: str, detail: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.detail = {"message": message, **(detail or {})}


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _read(path: Path) -> bytes | None:
    """The bytes, or None for a file that is not there."""
    try:
        return path.read_bytes()
    except (FileNotFoundError, NotADirectoryError):
        return None


def _mtime(path: Path) -> str:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(timespec="seconds")
    except OSError:
        return ""


def _inside(root: Path, rel: str) -> Path | None:
    """`rel` under `root`, or None if it leads anywhere else — by `..`, by being
    absolute, or through a symlink."""
    if not rel or not isinstance(rel, str) or "\0" in rel or Path(rel).is_absolute():
        return None
    base = Path(os.path.realpath(root))
    full = Path(os.path.realpath(base / rel))
    return full if full.is_relative_to(base) and full != base else None


def find(db: Session, pid: str) -> Project | None:
    return db.get(Project, pid) or db.scalar(select(Project).where(Project.key == pid))


def configured_folder(p: Project) -> Path | None:
    """The folder the project was pointed at, as set."""
    return Path(p.repo_path).expanduser() if p.repo_path else None


def folder_of(p: Project) -> Path | None:
    """The folder to read the project from: the one it was pointed at, or the
    same folder in one of the repo's git worktrees when that copy's record is
    the newer one — see `follow`."""
    root = configured_folder(p)
    return follow(root)[0] if root is not None else None


# --------------------------------------------------------------------------
# worktrees
#
# A project is often worked on in a git worktree — a second checkout of the
# repo on its own branch, which is where an agent working on it writes its
# steps. Read only from the folder it was pointed at, the project shows the
# main checkout's record and stops at whatever was last merged, however much
# the work has moved on. So the same folder is looked for in every worktree of
# the repo, and the copy whose record says it was updated last is the one
# read. "Last" is the record's own `updated_at`, never a file date: a checkout
# stamps every file with the time it was made, which would make a fresh
# worktree of an old branch look newest. When the worktree goes — merged, or
# removed — the folder it was pointed at is read again, with no repointing.
# --------------------------------------------------------------------------

_WT_TTL = 20.0
_wt_cache: dict[str, tuple[float, list[Path], Path | None]] = {}
_stamp_cache: dict[tuple[str, float], str] = {}


def _worktrees(root: Path) -> tuple[list[Path], Path | None]:
    """(every worktree's top folder, the top folder `root` is in), or ([], None)."""
    key = str(root)
    hit = _wt_cache.get(key)
    if hit and time.monotonic() - hit[0] < _WT_TTL:
        return hit[1], hit[2]
    tops: list[Path] = []
    here: Path | None = None
    try:
        import subprocess

        run = lambda *a: subprocess.run(["git", "-C", str(root), *a], capture_output=True, text=True, timeout=3)  # noqa: E731
        top = run("rev-parse", "--show-toplevel")
        if top.returncode == 0:
            here = Path(top.stdout.strip())
            listed = run("worktree", "list", "--porcelain")
            if listed.returncode == 0:
                tops = [Path(line[len("worktree "):].strip()) for line in listed.stdout.splitlines()
                        if line.startswith("worktree ")]
    except (OSError, ValueError, Exception):  # noqa: BLE001 — no git, no worktrees
        tops, here = [], None
    _wt_cache[key] = (time.monotonic(), tops, here)
    return tops, here


def _stamp(path: Path) -> str:
    """The record's own `updated_at`, or "" when there is no readable record."""
    try:
        mt = path.stat().st_mtime
    except OSError:
        return ""
    key = (str(path), mt)
    if key not in _stamp_cache:
        try:
            data = json.loads(path.read_text("utf-8"))
            _stamp_cache[key] = str(data.get("updated_at") or data.get("created_at") or "")
        except (OSError, ValueError):
            _stamp_cache[key] = ""
    return _stamp_cache[key]


def follow(root: Path) -> tuple[Path, str]:
    """(the folder to read, the branch of the worktree it is in — "" when it is
    the folder as set)."""
    tops, here = _worktrees(root)
    if len(tops) < 2 or here is None:
        return root, ""
    try:
        rel = root.resolve().relative_to(here.resolve())
    except ValueError:
        return root, ""
    best, best_stamp = root, _stamp(root / TRAJECTORY)
    for top in tops:
        cand = top / rel
        if cand.resolve() == root.resolve():
            continue
        stamp = _stamp(cand / TRAJECTORY)
        if stamp and stamp > best_stamp:
            best, best_stamp = cand, stamp
    if best == root:
        return root, ""
    branch = ""
    try:
        head = (best / ".git") if (best / ".git").exists() else None
        import subprocess

        out = subprocess.run(["git", "-C", str(best), "branch", "--show-current"],
                             capture_output=True, text=True, timeout=3)
        branch = out.stdout.strip() if out.returncode == 0 else ""
        del head
    except Exception:  # noqa: BLE001
        branch = ""
    return best, branch or best.name


def _card(row: RepoSync | None) -> dict[str, Any] | None:
    """The last good project.json, if it is one this version understands."""
    if row is None or not row.card_raw:
        return None
    data = json.loads(row.card_raw)
    return data if STANDARD.fullmatch(str(data.get("standard"))) else None


def status_of(row: RepoSync | None) -> str:
    """The status a repo's project.json gives itself, as written ("" for none)."""
    return str((_card(row) or {}).get("status") or "").strip().lower()


_PAUSED = {"paused", "parked", "on hold", "on-hold", "hold", "blocked", "dormant", "stalled"}
_DONE = {"done", "shipped", "complete", "completed", "archived", "finished", "closed"}


def repo_state(row: RepoSync | None) -> str:
    """A repo's own status word mapped onto the app's: active | parked | done."""
    said = status_of(row)
    return "parked" if said in _PAUSED else "done" if said in _DONE else "active" if said else ""


def effective_status(project: "Project", row: RepoSync | None) -> str:
    """active | parked | done. The project's setting in the app is the one
    truth; a repo's own word is shown beside it when they disagree, never
    instead of it."""
    return project.status if project.status in ("parked", "done") else "active"


def parent_of(row: RepoSync | None) -> str:
    """The parent project a sub-project's project.json names, as written ("" for none)."""
    return str((_card(row) or {}).get("parent") or "").strip()


# --------------------------------------------------------------------------
# sub-projects (research-log/1.2): a folder inside a bound repo with its own
# .research/project.json naming a `parent`. Found, not registered: landing the
# file is the whole act.
# --------------------------------------------------------------------------

#: Never searched: hidden folders (.git, .claude worktrees, .venv) and these.
SKIP_DIRS = frozenset({"node_modules", "outputs", "data", "third_party", "build", "dist",
                       "venv", "__pycache__", "site-packages"})
SUB_DEPTH = 2
_SCAN_TTL = 10.0
_scans: dict[str, tuple[float, list[tuple[Path, dict[str, Any]]]]] = {}


def child_folders(root: Path) -> list[tuple[Path, dict[str, Any]]]:
    """Folders up to SUB_DEPTH below `root` whose project.json is research-log/1
    and names a parent, with that card. The root's own card is not one of them.
    Cached for a few seconds: the project list asks on every poll."""
    base = Path(os.path.realpath(root))
    hit = _scans.get(str(base))
    if hit and time.monotonic() - hit[0] < _SCAN_TTL:
        return hit[1]
    found: list[tuple[Path, dict[str, Any]]] = []
    frontier = [base]
    for _ in range(SUB_DEPTH):
        nxt: list[Path] = []
        for d in frontier:
            try:
                entries = list(os.scandir(d))
            except OSError:
                continue
            for e in entries:
                if (e.name.startswith(".") or e.name in SKIP_DIRS
                        or not e.is_dir(follow_symlinks=False)):
                    continue
                sub = Path(e.path)
                nxt.append(sub)
                try:
                    data = json.loads((sub / CARD).read_bytes())
                except (OSError, ValueError):
                    continue
                if (isinstance(data, dict) and STANDARD.fullmatch(str(data.get("standard")))
                        and str(data.get("parent") or "").strip()):
                    found.append((sub, data))
        frontier = nxt
    _scans[str(base)] = (time.monotonic(), found)
    return found


def refresh_card(pid: str) -> None:
    """Reload only project.json (small), for the project list: enough to keep
    `parent`, focus and board fresh without re-reading every trajectory."""
    try:
        with SessionLocal() as db:
            p = find(db, pid)
            if p is None or not p.repo_path:
                return
            _load_card(db, p, folder_of(p))
            db.commit()
    except Exception:  # noqa: BLE001 — the list must still render
        pass


def trajectory_file(p: Project, row: RepoSync | None) -> Path | None:
    root = folder_of(p)
    if root is None:
        return None
    named = (_card(row) or {}).get("trajectory")
    return (_inside(root, named) if named else None) or root / TRAJECTORY


# --------------------------------------------------------------------------
# binding
# --------------------------------------------------------------------------


def set_repo(db: Session, p: Project, path: str) -> None:
    """Bind a project to a folder, as the disk spells it.

    Another folder is another record: what was loaded from the old one no
    longer says anything about this one, so it starts over — including the
    permission to write, which was given for that repo.
    """
    path = path.strip()
    new = str(repo.real_spelling(path)) if path else ""
    if p.repo_path and new and repo.same_folder(p.repo_path, new):
        p.repo_path = new
        return
    p.repo_path = new
    row = db.get(RepoSync, p.id)
    if row is not None:
        for f in ("traj_hash", "traj_loaded_at", "traj_raw", "db_digest", "traj_error",
                  "card_hash", "card_loaded_at", "card_raw", "card_error"):
            setattr(row, f, "")
        row.allow_log = row.allow_export = 0


# --------------------------------------------------------------------------
# reload
# --------------------------------------------------------------------------


def backup(p: Project, label: str, raw: bytes) -> Path:
    d = settings.home() / "backups" / "trajectory" / re.sub(r"[^\w.-]", "-", p.key)
    d.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y-%m-%d_%H%M%S_%f")
    out = d / f"{stamp}_{label}.json"
    out.write_bytes(raw)
    return out


def _load_card(db: Session, p: Project, root: Path) -> None:
    row = db.get(RepoSync, p.id)
    path = _inside(root, CARD)
    try:
        raw = _read(path) if path else None
    except OSError as e:
        raw, err = None, f"cannot be read ({e.strerror})"
    else:
        err = "" if raw is not None else "not found"
    if raw is None:
        if row is None or not row.card_hash:
            return   # never had one, which is not an error
        if row.card_error != err:
            row.card_error = err
        return
    h = _sha(raw)
    if row is not None and row.card_hash == h:
        if row.card_error:
            row.card_error = ""
        return
    row = trajectory_io.sync_row(db, p)
    try:
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("not a JSON object")
        row.card_raw, row.card_hash = raw.decode("utf-8"), h
        row.card_loaded_at, row.card_error = utcnow(), ""
    except ValueError as e:   # JSONDecodeError and UnicodeDecodeError are both this
        if row.card_error != f"not valid: {e}":
            row.card_error = f"not valid: {e}"


def _load_trajectory(db: Session, p: Project, *, force: bool) -> dict[str, int] | None:
    row = db.get(RepoSync, p.id)
    path = trajectory_file(p, row)
    assert path is not None
    try:
        raw = _read(path)
        err = "" if raw is not None else "the file is not there"
    except OSError as e:
        raw, err = None, f"the file cannot be read ({e.strerror})"
    if raw is None:
        if row is not None and row.traj_hash and row.traj_error != err:
            row.traj_error = err
        return None

    h = _sha(raw)
    if row is not None and row.traj_hash == h and not force:
        if row.traj_error:
            row.traj_error = ""
        return None
    row = trajectory_io.sync_row(db, p)
    try:
        data = trajectory_io.parse(raw)
    except trajectory_io.BadTrajectory as e:
        if row.traj_error != str(e):
            row.traj_error = str(e)
        return None

    before = trajectory_io.digest(db, p)
    unsaved = bool(row.traj_hash) and before != row.db_digest
    if unsaved and not force:
        if row.traj_error:
            row.traj_error = ""
        return None   # two sides changed; `state` says so and you choose

    strangers = not row.traj_hash or unsaved   # the tree here is not from this file
    had = db.scalar(select(func.count()).select_from(TNode).where(TNode.project_id == p.id))
    old = trajectory_io.dump(trajectory_io.export_project(db, p)) if strangers and had else b""

    counts = trajectory_io.import_into_project(db, p, data, touch=False)
    row.db_digest = trajectory_io.digest(db, p)
    if old and row.db_digest != before:
        backup(p, "workbench-before-load", old)
    row.traj_hash, row.traj_raw = h, raw.decode("utf-8")
    row.traj_loaded_at, row.traj_error = utcnow(), ""
    return counts


def refresh(pid: str, *, force: bool = False) -> dict[str, int] | None:
    """Bring a project in step with its repo, if the repo has moved.

    In a session of its own, and to be called before the caller's has read
    anything, so that the caller sees the result. `force` answers a standoff in
    the repo's favour; the workbench's side is backed up first. Returns what
    was loaded, or None.
    """
    with SessionLocal() as db:
        p = find(db, pid)
        if p is None or not p.repo_path:
            return None
        pid = p.id
    with _locks[pid]:
        for attempt in range(4):
            with SessionLocal() as db:
                try:
                    p = db.get(Project, pid)
                    if p is None or not p.repo_path:
                        return None
                    root = folder_of(p)
                    _load_card(db, p, root)
                    db.commit()
                    counts = _load_trajectory(db, p, force=force)
                    db.commit()
                    return counts
                except Exception as e:  # noqa: BLE001
                    db.rollback()
                    if is_transient(e) and attempt < 3:
                        time.sleep(0.05 * (attempt + 1))
                        continue
                    # A file that parses and cannot be stored is a bad file. It
                    # must not take down the page that shows the last good one.
                    _note_error(pid, f"could not be loaded: {type(e).__name__}: {str(e)[:300]}")
                    return None
    return None


def _note_error(pid: str, message: str) -> None:
    try:
        with SessionLocal() as db:
            p = db.get(Project, pid)
            if p is not None:
                trajectory_io.sync_row(db, p).traj_error = message
                db.commit()
    except Exception:  # noqa: BLE001 — reporting a failure must not be another
        pass


# --------------------------------------------------------------------------
# where the two copies stand
# --------------------------------------------------------------------------


def writable(db: Session, p: Project) -> bool:
    """Whether steps may be logged here.

    A project is displayed rather than kept here from the moment its repo has a
    trajectory, and stays so if the file then goes missing. A bound repo that
    never had one has nowhere else to keep its log.
    """
    if not p.repo_path:
        return True
    row = db.get(RepoSync, p.id)
    if row is not None and row.allow_log:
        return True
    return not (row is not None and row.traj_hash) and not trajectory_file(p, row).exists()


def require_writable(db: Session, p: Project) -> None:
    if not writable(db, p):
        raise ReadOnly(
            f"{p.name} is read-only here: its record is {trajectory_file(p, db.get(RepoSync, p.id))}, "
            "and the next reload would erase this. Log it in the repo with the trajectory CLI, or turn "
            "on “Log steps here” in the project's settings.")


def state(db: Session, p: Project) -> dict[str, Any]:
    row = db.get(RepoSync, p.id)
    path = trajectory_file(p, row)
    loaded = row.traj_hash if row else ""
    try:
        raw = _read(path)
    except OSError:
        raw = None
    unsaved = bool(loaded) and trajectory_io.digest(db, p) != row.db_digest
    if raw is None:
        is_ = "missing" if loaded else "no_file"
    elif not loaded:
        is_ = "never_loaded"
    else:
        moved = _sha(raw) != loaded
        is_ = {(False, False): "same", (True, False): "repo_changed",
               (False, True): "workbench_changed", (True, True): "both_changed"}[(moved, unsaved)]
    return {
        "state": is_,
        "unsaved": unsaved,
        "newer": {"repo_changed": "repo", "never_loaded": "repo", "workbench_changed": "workbench",
                  "both_changed": "both"}.get(is_, ""),
        "trajectory_path": str(path),
        # Set when the record is read from a git worktree rather than the
        # folder as set: the branch, and the folder it was pointed at.
        "worktree": (follow(configured_folder(p))[1] if configured_folder(p) else ""),
        "configured_path": str(configured_folder(p) or ""),
        "trajectory_mtime": _mtime(path),
        "loaded_at": row.traj_loaded_at if row else "",
        "error": row.traj_error if row else "",
        "writable": writable(db, p),
        "allow_log": bool(row and row.allow_log),
        "allow_export": bool(row and row.allow_export),
    }


def _side(d: dict[str, Any]) -> dict[str, Any]:
    ids = {nid for k in ("states", "actions", "observations") for nid in (d.get(k) or {})}
    return {"states": len(d.get("states") or {}), "actions": len(d.get("actions") or {}),
            "observations": len(d.get("observations") or {}), "ids": ids}


def both_sides(db: Session, p: Project, target: Path) -> dict[str, Any]:
    """The file and the workbench next to each other, as what each has alone."""
    here = _side(trajectory_io.export_project(db, p))
    try:
        raw = _read(target)
        there = _side(trajectory_io.parse(raw)) if raw is not None else None
        problem = "" if raw is not None else "the file is not there"
    except (OSError, ValueError) as e:
        there, problem = None, str(e)
    a, b = here.pop("ids"), there.pop("ids") if there else set()
    order = lambda x: (x[:1], int(x[1:]) if x[1:].isdigit() else 0, x)  # noqa: E731
    return {"file": there, "file_problem": problem, "file_mtime": _mtime(target), "workbench": here,
            "only_in_workbench": sorted(a - b, key=order), "only_in_file": sorted(b - a, key=order)}


# --------------------------------------------------------------------------
# export
# --------------------------------------------------------------------------


def export(db: Session, p: Project, path: str = "") -> dict[str, Any]:
    """Write the tree into the repo — over the file it came from, or not at all."""
    row = db.get(RepoSync, p.id)
    bound = trajectory_file(p, row)
    if not path and bound is None:
        raise ValueError("this project has no repo folder and no path was given")
    target = Path(path).expanduser() if path else bound
    if target.is_dir():
        target = target / TRAJECTORY
    home = bound is not None and (target == bound or repo.same_folder(target.parent, bound.parent)
                                  and target.name.casefold() == bound.name.casefold())
    if p.repo_path and not (row and row.allow_export):
        raise ReadOnly(f"Export to the repo is off for {p.name}. Turn it on in the project's settings.")
    if not target.parent.is_dir():
        raise ValueError(f"no such folder: {target.parent}")

    expected = row.traj_hash if home and row else ""

    def check() -> bytes | None:
        raw = _read(target)
        if (_sha(raw) if raw is not None else "") != expected:
            raise ExportRefused(
                f"{target} is not the file that was last loaded, so it was not overwritten.",
                both_sides(db, p, target))
        return raw

    old = check()
    data = trajectory_io.export_project(db, p)
    if home and row and row.traj_raw:
        data = trajectory_io.overlay(trajectory_io.parse(row.traj_raw), data)
    out = trajectory_io.dump(data)
    kept = backup(p, "file-before-export", old) if old is not None else None
    tmp = target.with_name(target.name + ".wb-tmp")
    try:
        tmp.write_bytes(out)
        check()   # it may have been written while we were preparing ours
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    if home:
        row = trajectory_io.sync_row(db, p)
        row.traj_hash, row.traj_raw = _sha(out), out.decode("utf-8")
        row.traj_loaded_at, row.traj_error = utcnow(), ""
        row.db_digest = trajectory_io.digest(db, p)
    return {"written": str(target), "backup": str(kept) if kept else ""}


# --------------------------------------------------------------------------
# the status page
# --------------------------------------------------------------------------


def _text(x: Any) -> str:
    return x if isinstance(x, str) else "" if x is None else str(x)


def _derived_board(db: Session, p: Project) -> list[dict[str, Any]]:
    """What the trajectory alone says is open, under way and settled."""
    out: list[dict[str, Any]] = []
    for n in db.scalars(select(TNode).where(TNode.project_id == p.id, TNode.kind != "registry")
                        .order_by(TNode.created_at.desc())).all():
        for i, q in enumerate((n.payload or {}).get("open_questions") or []):
            out.append({"id": f"{n.node_id}-q{i}", "text": _text(q), "state": "todo", "who": "",
                        "ref": n.node_id, "why": ""})
        if n.kind != "observation":
            continue
        st = {"pending": "doing", "success": "done", "dead_end": "done"}.get(n.status)
        if st:
            out.append({"id": n.node_id, "text": n.title, "state": st, "who": "", "ref": n.node_id,
                        "why": "", "verdict": n.status})
    return out


def _graduated(db: Session, p: Project) -> list[dict[str, Any]]:
    """Ideas graduated from the Studio: work to do, until they become a step.

    Only these reach the Work board from the Studio — sparks and ideas still
    being explored stay in the Studio. One that has been made a step of the
    trajectory is on the board as that step instead.
    """
    rows = db.scalars(select(Idea).where(Idea.project_id == p.id, Idea.status != "dropped",
                                         Idea.promoted_node == "")
                      .order_by(Idea.updated_at.desc())).all()
    return [{"id": f"idea-{i.id}", "text": i.title, "state": "todo", "who": "", "ref": "", "why": "",
             "idea": i.id}
            for i in rows if i.status == "committed" or i.after]


def _items(card: dict[str, Any], key: str) -> list[dict[str, Any]]:
    v = card.get(key)
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def research(db: Session, p: Project) -> dict[str, Any]:
    root = folder_of(p)
    if root is None:
        return {"source": "none"}
    row = db.get(RepoSync, p.id)
    out: dict[str, Any] = {
        "source": "derived", "name": p.name, "one_line": "", "status": "", "focus": "", "updated": "",
        "board": [], "notes": [], "links": [], "text": "",
        "repo_path": p.repo_path, "repo_exists": root.is_dir(),
        "card_mtime": _mtime(root / CARD), "card_loaded_at": row.card_loaded_at if row else "",
        "card_error": row.card_error if row else "",
        "sync": state(db, p),
    }
    card = _card(row)
    if card is None and row is not None and row.card_raw:
        return out | {"source": "text", "text": row.card_raw}
    if card is None:
        return out | {"board": _graduated(db, p) + _derived_board(db, p)}

    board = []
    for i, b in enumerate(_items(card, "board")):
        board.append({"id": _text(b.get("id")) or f"item-{i}", "text": _text(b.get("text")),
                      "state": b.get("state") if b.get("state") in BOARD_STATES else "todo",
                      "who": _text(b.get("who")), "ref": _text(b.get("ref")), "why": _text(b.get("why"))})
    board = _graduated(db, p) + board
    notes = []
    for n in _items(card, "notes"):
        rel = _text(n.get("path"))
        full = _inside(root, rel)
        ok = full is not None and full.suffix.lower() in NOTE_SUFFIXES and full.is_file()
        notes.append({"title": _text(n.get("title")) or rel, "path": rel, "kind": _text(n.get("kind")),
                      "available": ok, "mtime": _mtime(full) if ok else ""})
    notes.sort(key=lambda n: FIRST_KINDS.index(n["kind"]) if n["kind"] in FIRST_KINDS else len(FIRST_KINDS))
    links = [{"title": _text(x.get("title")) or _text(x.get("url")), "url": _text(x.get("url"))}
             for x in _items(card, "links")
             if re.match(r"https?://", _text(x.get("url")), re.I)]
    return out | {"source": "file", "name": _text(card.get("name")) or p.name,
                  "one_line": _text(card.get("one_line")), "status": _text(card.get("status")),
                  "focus": _text(card.get("focus")), "updated": _text(card.get("updated")),
                  "board": board, "notes": notes, "links": links}


def note(db: Session, p: Project, rel: str) -> dict[str, Any]:
    """One note the repo chose to show. Only those: this is a reading room for
    what project.json lists, not a file server for the folder."""
    root = folder_of(p)
    card = _card(db.get(RepoSync, p.id))
    listed = next((n for n in _items(card or {}, "notes") if n.get("path") == rel), None)
    full = _inside(root, rel) if root is not None and listed else None
    if full is None or full.suffix.lower() not in NOTE_SUFFIXES or not full.is_file():
        raise FileNotFoundError(f"no note '{rel}' in this project")
    raw = full.read_bytes()
    text = raw[:NOTE_LIMIT].decode("utf-8", "replace")
    return {"title": _text(listed.get("title")) or rel, "path": rel, "mtime": _mtime(full),
            "text": text, "truncated": len(raw) > NOTE_LIMIT, "node_ids": _mentioned(db, p, text)}


def _mentioned(db: Session, p: Project, text: str) -> list[str]:
    """The step ids a text names that this trajectory has: S37, A41."""
    said = set(re.findall(r"\b[SAO]\d+\b", text))
    if not said:
        return []
    return sorted(db.scalars(select(TNode.node_id).where(
        TNode.project_id == p.id, TNode.kind != "registry", TNode.node_id.in_(said))).all())


def parse_ideas(text: str) -> list[dict[str, str]]:
    """One idea per `##` heading; what is above the first is about the file."""
    out: list[dict[str, Any]] = []
    fence = ""
    for line in text.splitlines():
        mark = re.match(r"\s*(```|~~~)", line)
        if mark and (not fence or fence == mark[1]):
            fence = "" if fence else mark[1]
        head = None if fence else re.match(r"(#{1,2})\s+(.+?)\s*#*\s*$", line)
        if head:
            out.append({"title": head[2], "lines": [], "idea": len(head[1]) == 2})
        elif out:
            out[-1]["lines"].append(line)
    return [{"title": x["title"], "body": "\n".join(x["lines"]).strip()} for x in out if x["idea"]]


def ideas(db: Session, p: Project) -> list[dict[str, Any]]:
    """Ideas the repo keeps. Read, and never put on the board by themselves."""
    card = _card(db.get(RepoSync, p.id))
    board = {i.origin_ref: i.id for i in db.scalars(select(Idea).where(
        Idea.project_id == p.id, Idea.origin == "repo")).all()}
    out: list[dict[str, Any]] = []
    for n in _items(card or {}, "notes"):
        if n.get("kind") != "ideas":
            continue
        try:
            found = note(db, p, _text(n.get("path")))
        except OSError:
            continue
        for x in parse_ideas(found["text"]):
            out.append(x | {"path": found["path"], "node_ids": _mentioned(db, p, x["body"]),
                            "idea_id": board.get(x["title"], "")})
    return out


def copy_idea(db: Session, p: Project, title: str) -> Idea:
    """Put one of them on the board — because it was asked for, and once."""
    x = next((i for i in ideas(db, p) if i["title"] == title), None)
    if x is None:
        raise FileNotFoundError(f"no idea '{title}' in this project's repo")
    if x["idea_id"]:
        return db.get(Idea, x["idea_id"])
    head, body = idea_svc.fit(x["title"], x["body"])
    idea = Idea(project_id=p.id, kind="spark", title=head, body=body, origin="repo", origin_ref=title)
    db.add(idea)
    return idea
