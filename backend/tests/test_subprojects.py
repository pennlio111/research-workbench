"""Sub-projects (research-log/1.2): a folder inside a bound repo with its own
.research/project.json naming a `parent`. Landing the file is the whole act:
the project list finds it, adopts it, and nests it under its parent.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest

from backend.services import repo_sync

from .test_repo_sync import card, tree, wb, write  # noqa: F401  (wb is a fixture)


@pytest.fixture(autouse=True)
def _no_scan_cache():
    repo_sync._scans.clear()
    yield
    repo_sync._scans.clear()


def _parent(client, folder: Path) -> dict:
    name = f"Parent {uuid.uuid4().hex[:6]}"
    write(folder, tree(3))
    card(folder, {"standard": "research-log/1", "name": name, "trajectory": ".ai_trajectory.json",
                  "updated": "2026-11-24"})
    r = client.post("/api/projects/adopt", json={"repo_path": str(folder), "name": name, "hook": False})
    assert r.status_code == 201, r.text
    return r.json()["project"]


def _child(folder: Path, parent: str, name: str = "", standard: str = "research-log/1") -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    write(folder, tree(2))
    card(folder, {"standard": standard, "name": name or f"kid {uuid.uuid4().hex[:6]}", "parent": parent,
                  "trajectory": ".ai_trajectory.json", "updated": "2026-11-24"})
    return folder


def _by_folder(client, folder: Path) -> dict | None:
    for p in client.get("/api/projects").json():
        if p["repo_path"] and Path(p["repo_path"]).resolve() == folder.resolve():
            return p
    return None


def test_a_landed_sub_project_appears_nested(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    kid = _child(root / "glasses", par["key"])
    p = _by_folder(client, kid)
    assert p is not None, "not adopted from the list call"
    assert p["parent"] == par["key"]
    assert p["log_here"] is False            # its trajectory is in the repo
    nodes = client.get(f"/api/projects/{p['id']}/trajectory").json()["nodes"]
    assert {"S1", "S2"} <= {n["node_id"] for n in nodes}
    assert _by_folder(client, root)["parent"] == ""
    # Adopted once, not on every poll.
    repo_sync._scans.clear()
    assert sum(1 for q in client.get("/api/projects").json()
               if q["repo_path"] and Path(q["repo_path"]).resolve() == kid.resolve()) == 1


def test_parent_may_be_spelled_as_the_name(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    kid = _child(root / "sub", par["name"])
    assert _by_folder(client, kid)["parent"] == par["key"]


def test_two_levels_deep_is_found_three_is_not(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    assert _by_folder(client, _child(root / "apps" / "glasses", par["key"])) is not None
    assert _by_folder(client, _child(root / "a" / "b" / "c", par["key"])) is None


@pytest.mark.parametrize("where", [".claude/worktrees/w1/glasses", "node_modules/x", "outputs/run", "data/x"])
def test_hidden_and_bulk_folders_are_not_searched(client, tmp_path, where):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    assert _by_folder(client, _child(root / where, par["key"])) is None


def test_a_parent_that_names_nothing_is_not_adopted(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    _parent(client, root)
    assert _by_folder(client, _child(root / "orphan", f"nobody-{uuid.uuid4().hex[:6]}")) is None


def test_an_unknown_standard_is_not_adopted(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    assert _by_folder(client, _child(root / "x", par["key"], standard="something/2")) is None


def test_a_changed_parent_shows_on_the_next_list(client, tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir()
    b.mkdir()
    pa, pb = _parent(client, a), _parent(client, b)
    kid = _child(a / "kid", pa["key"])
    assert _by_folder(client, kid)["parent"] == pa["key"]
    data = json.loads((kid / ".research" / "project.json").read_text())
    data["parent"] = pb["key"]
    (kid / ".research" / "project.json").write_text(json.dumps(data))
    assert _by_folder(client, kid)["parent"] == pb["key"]


def test_a_project_is_not_its_own_parent(client, tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    data = json.loads((root / ".research" / "project.json").read_text())
    data["parent"] = par["key"]
    (root / ".research" / "project.json").write_text(json.dumps(data))
    assert _by_folder(client, root)["parent"] == ""


# ---- the command line ---------------------------------------------------------


def test_wb_finds_the_deepest_bound_folder(client, wb, tmp_path, monkeypatch):  # noqa: F811
    root = tmp_path / "repo"
    root.mkdir()
    par = _parent(client, root)
    kid = _child(root / "glasses", par["key"])
    sub = _by_folder(client, kid)
    (kid / "tools").mkdir()
    monkeypatch.chdir(kid / "tools")
    assert wb.detect_project()["id"] == sub["id"]
    monkeypatch.chdir(root)
    assert wb.detect_project()["id"] == par["id"]


def test_wb_binds_a_sub_project_folder_not_the_git_root(wb, tmp_path, monkeypatch):  # noqa: F811
    import subprocess
    root = tmp_path / "repo"
    (root / "glasses").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    monkeypatch.chdir(root / "glasses")
    assert Path(wb.bind_target()).resolve() == root.resolve()
    assert Path(wb.bind_target(here=True)).resolve() == (root / "glasses").resolve()
    card(root / "glasses", {"standard": "research-log/1", "name": "g", "trajectory": ".ai_trajectory.json",
                            "updated": "2026-11-24"})
    assert Path(wb.bind_target()).resolve() == (root / "glasses").resolve()
