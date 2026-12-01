"""A repo-bound project: loaded by itself, read-only by default, never lost.

The standard is research-log/1. Every repo here is a throwaway folder and every
database is the suite's own — see conftest.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

from backend import settings
from backend.models import Idea, Job, Paper, Project, RepoSync, TNode
from backend.services import jobs, repo, repo_sync, trajectory_io

ROOT = Path(__file__).resolve().parents[2]


def tree(n: int = 2) -> dict:
    """A file with everything the workbench has no column for."""
    d = {
        "version": "1.0", "repo": "/somewhere/else", "created_at": "2026-01-01T00:00:00+00:00",
        "updated_at": "2026-01-02T00:00:00+00:00", "x_future": {"kept": True},
        "current_state": f"S{n}", "counters": {"S": n, "A": n - 1, "O": n - 1, "P": 7},
        "states": {}, "actions": {}, "observations": {},
        "artifacts": {"art1": {"path": "a/b.pt", "kind": "model"}}, "edges": [],
    }
    for i in range(1, n + 1):
        at = f"2026-01-0{i}T00:00:00+00:00"
        d["states"][f"S{i}"] = {
            "id": f"S{i}", "type": "state", "title": f"State {i} 嚎宅", "summary": "", "created_at": at,
            "parent_action": f"A{i - 1}" if i > 1 else None, "status": "default",
            "artifacts": [], "known_issues": [], "git.commit": "abc", "amend_history": []}
        if i < n:
            d["actions"][f"A{i}"] = {
                "id": f"A{i}", "type": "action", "title": f"Try {i}", "from_state": f"S{i}", "created_at": at,
                "status": "complete", "hypothesis": "h", "commands": [], "tags": []}
            d["observations"][f"O{i}"] = {
                "id": f"O{i}", "type": "observation", "title": f"Saw {i}", "summary": "s", "from_action": f"A{i}",
                "created_at": at, "verdict": "pending", "metrics": {}, "leads_to_state": None,
                "open_questions": [f"why {i}?"]}
            d["edges"] += [
                {"from": f"S{i}", "to": f"A{i}", "kind": "executes"},
                {"from": f"A{i}", "to": f"O{i}", "kind": "yields", "note": "说明"},
                {"from": f"O{i}", "to": f"S{i + 1}", "kind": "transitions"}]
    return d


def write(folder: Path, d) -> Path:
    f = folder / ".ai_trajectory.json"
    f.write_text(d if isinstance(d, str) else json.dumps(d, ensure_ascii=False, indent=2) + "\n", "utf-8")
    return f


def card(folder: Path, d) -> None:
    (folder / ".research").mkdir(exist_ok=True)
    (folder / ".research" / "project.json").write_text(d if isinstance(d, str) else json.dumps(d), "utf-8")


@pytest.fixture()
def folder(tmp_path) -> Path:
    d = tmp_path / "MyRepo"
    d.mkdir()
    return d


@pytest.fixture()
def make(client):
    def _make(path: str = "") -> str:
        r = client.post("/api/projects", json={"name": f"P {uuid.uuid4().hex[:8]}", "repo_path": str(path)})
        assert r.status_code == 201, r.text
        return r.json()["id"]
    return _make


def ids(client, pid) -> set[str]:
    return {n["node_id"] for n in client.get(f"/api/projects/{pid}/trajectory").json()["nodes"]}


def backups(client, pid) -> list[Path]:
    key = client.get(f"/api/projects/{pid}").json()["key"]
    return sorted((settings.home() / "backups" / "trajectory" / key).glob("*.json"))


# ---- 1. one folder, however it is spelled ---------------------------------


def other_case(folder: Path) -> Path:
    alt = folder.parent / folder.name.swapcase()
    if not alt.exists():
        pytest.skip("case-sensitive disk")
    return alt


def test_spelling_does_not_matter(client, make, folder):
    alt = other_case(folder)
    assert repo.same_folder(alt, folder)
    assert repo.real_spelling(alt) == folder.resolve()
    write(folder, tree())
    pid = make(alt)
    assert client.get(f"/api/projects/{pid}").json()["repo_path"] == str(folder.resolve())
    found = client.get("/api/trajectory/scan", params={"root": str(folder.parent)}).json()["found"]
    assert found[0]["bound_project"]["id"] == pid
    r = client.post("/api/projects/adopt", json={"repo_path": str(alt), "hook": False}).json()
    assert r["already"] and r["project"]["id"] == pid


def test_different_folders_are_different(tmp_path):
    assert not repo.same_folder(tmp_path, tmp_path.parent)
    assert not repo.same_folder("", tmp_path)
    assert repo.same_folder(tmp_path / "gone", tmp_path / "gone")


def test_patch_and_bind_store_the_real_spelling(client, make, folder):
    alt = other_case(folder)
    for send in (lambda p: client.patch(f"/api/projects/{p}", json={"repo_path": str(alt)}),
                 lambda p: client.post(f"/api/projects/{p}/bind", json={"repo_path": str(alt)})):
        pid = make()
        assert send(pid).json()["repo_path"] == str(folder.resolve())
        client.delete(f"/api/projects/{pid}")


# ---- 2. the file wins ------------------------------------------------------


def test_loads_on_create_and_again_on_every_change(client, db, make, folder):
    write(folder, tree(2))
    pid = make(folder)
    assert ids(client, pid) == {"S1", "S2", "A1", "O1"}
    before = db.get(Project, pid).updated_at = "2020-01-01T00:00:00+00:00"
    db.commit()
    f = write(folder, tree(4))
    os.utime(f, (1, 1))   # an old date is not an old file
    assert "S4" in ids(client, pid)
    s = client.get(f"/api/projects/{pid}/repo").json()
    assert s["state"] == "same" and s["newer"] == ""
    assert client.get(f"/api/projects/{pid}").json()["updated_at"] == before
    write(folder, tree(2))
    assert ids(client, pid) == {"S1", "S2", "A1", "O1"}   # and steps can go


def test_a_rename_does_not_make_the_workbench_newer(client, make, folder):
    write(folder, tree())
    pid = make(folder)
    client.patch(f"/api/projects/{pid}", json={"name": "Renamed"})
    assert client.get(f"/api/projects/{pid}/repo").json()["newer"] == ""


def test_links_and_rows_survive_a_reload(client, db, make, folder, paper):
    write(folder, tree(3))
    pid = make(folder)
    n = db.query(TNode).filter_by(project_id=pid, node_id="A2").one()
    n.papers.append(db.get(Paper, paper))
    db.commit()
    row = n.id
    d = tree(3)
    d["actions"]["A2"]["title"] = "Reworded"
    write(folder, d)
    ids(client, pid)
    db.expire_all()
    n = db.query(TNode).filter_by(project_id=pid, node_id="A2").one()
    assert (n.id, n.title, [p.id for p in n.papers]) == (row, "Reworded", [paper])
    write(folder, tree(2))   # another branch, without it …
    assert "A2" not in ids(client, pid)
    write(folder, tree(3))   # … and back
    ids(client, pid)
    db.expire_all()
    n = db.query(TNode).filter_by(project_id=pid, node_id="A2").one()
    assert (n.id, [p.id for p in n.papers]) == (row, [paper])


def test_a_reused_id_does_not_inherit_links(client, db, make, folder, paper):
    write(folder, tree(3))
    pid = make(folder)
    n = db.query(TNode).filter_by(project_id=pid, node_id="A2").one()
    n.papers.append(db.get(Paper, paper))
    db.commit()
    d = tree(3)
    d["actions"]["A2"] |= {"title": "Something else", "created_at": "2026-05-05T00:00:00+00:00"}
    write(folder, d)
    ids(client, pid)
    db.expire_all()
    assert db.query(TNode).filter_by(project_id=pid, node_id="A2").one().papers == []


def test_first_load_backs_up_what_was_here(client, make, folder):
    pid = make()
    client.post(f"/api/projects/{pid}/advance", json={"action_title": "only here"})
    write(folder, tree())
    client.post(f"/api/projects/{pid}/bind", json={"repo_path": str(folder)})
    assert ids(client, pid) == {"S1", "S2", "A1", "O1"}
    saved = json.loads(backups(client, pid)[0].read_text("utf-8"))
    assert saved["actions"]["A1"]["title"] == "only here"


# ---- 3. read-only, and the guarded export ----------------------------------


def test_every_writer_is_refused(client, db, make, folder):
    write(folder, tree())
    pid = make(folder)
    db.add(Idea(project_id=pid, title="i"))
    db.commit()
    iid = db.query(Idea).filter_by(project_id=pid).one().id
    u = f"/api/projects/{pid}"
    before = trajectory_io.digest(db, db.get(Project, pid))
    for r in (
        client.post(f"{u}/advance", json={"action_title": "x"}),
        client.post(f"{u}/nodes", json={"kind": "action", "title": "x"}),
        client.patch(f"{u}/nodes/S1", json={"title": "x"}),
        client.delete(f"{u}/nodes/S2"),
        client.post(f"{u}/jump/S1"),
        client.patch(u, json={"current_state": "S1"}),
        client.post(f"/api/ideas/{iid}/promote", json={}),
        client.post("/api/jobs", json={"kind": "log_step", "payload": {"project_id": pid, "note": "x"}}),
        client.post(f"{u}/export-trajectory", json={}),
    ):
        assert r.status_code == 409, (r.request.url, r.text)
    db.expire_all()
    assert trajectory_io.digest(db, db.get(Project, pid)) == before
    assert client.get(u).json()["log_here"] is False


def test_the_log_job_stops_before_the_model(client, db, make, folder, monkeypatch):
    write(folder, tree())
    pid = make(folder)
    monkeypatch.setattr("backend.services.llm.complete_json",
                        lambda *a, **k: pytest.fail("a model was asked"))
    with pytest.raises(RuntimeError, match="read-only"):
        jobs._log_step(db, Job(kind="log_step"), {"project_id": pid, "note": "x"})


def test_a_repo_with_no_file_still_logs(client, make, folder):
    pid = make(folder)
    assert client.get(f"/api/projects/{pid}").json()["log_here"] is True
    assert client.post(f"/api/projects/{pid}/advance", json={"action_title": "x"}).status_code == 201
    f = write(folder, tree())          # from the first load on, it does not …
    ids(client, pid)
    f.unlink()                         # … not even if the file goes away
    assert client.post(f"/api/projects/{pid}/advance", json={"action_title": "x"}).status_code == 409


def test_no_repo_works_as_before(client, make):
    pid = make()
    assert client.post(f"/api/projects/{pid}/advance", json={"action_title": "x"}).status_code == 201
    assert client.get(f"/api/projects/{pid}/research").json() == {"source": "none"}
    r = client.post(f"/api/projects/{pid}/export-trajectory", json={})
    assert r.status_code == 400   # it used to land in the server's own folder
    assert not (Path.cwd() / ".ai_trajectory.json").exists()


def allow(client, pid, **kw):
    assert client.post(f"/api/projects/{pid}/repo-writes", json=kw).status_code == 200


def test_export_is_lossless(client, make, folder):
    f = write(folder, tree(3))
    was = json.loads(f.read_text("utf-8"))
    pid = make(folder)
    allow(client, pid, allow_export=True)
    r = client.post(f"/api/projects/{pid}/export-trajectory", json={})
    assert r.status_code == 200, r.text
    raw = f.read_text("utf-8")
    now = json.loads(raw)
    assert {**now, "updated_at": 0} == {**was, "updated_at": 0}
    assert list(now["states"]["S1"]) == list(was["states"]["S1"])
    assert "嚎宅" in raw and "说明" in raw
    assert json.loads(Path(r.json()["backup"]).read_text("utf-8")) == was


def test_a_logged_step_is_written_over_the_file(client, make, folder):
    f = write(folder, tree(2))
    pid = make(folder)
    allow(client, pid, allow_log=True, allow_export=True)
    assert client.post(f"/api/projects/{pid}/advance",
                       json={"action_title": "new", "observation_title": "o"}).status_code == 201
    assert client.get(f"/api/projects/{pid}/repo").json()["state"] == "workbench_changed"
    assert client.post(f"/api/projects/{pid}/export-trajectory", json={}).status_code == 200
    now = json.loads(f.read_text("utf-8"))
    assert now["actions"]["A2"]["title"] == "new" and now["x_future"] == {"kept": True}
    assert now["states"]["S1"] == tree(2)["states"]["S1"]
    assert client.get(f"/api/projects/{pid}/repo").json()["state"] == "same"


def test_both_changed_waits_for_you(client, make, folder):
    f = write(folder, tree(2))
    pid = make(folder)
    allow(client, pid, allow_log=True, allow_export=True)
    client.post(f"/api/projects/{pid}/advance", json={"action_title": "mine"})
    write(folder, tree(4))
    disk = f.read_bytes()
    assert "S4" not in ids(client, pid)                         # not reloaded over mine
    s = client.get(f"/api/projects/{pid}/repo").json()
    assert s["state"] == "both_changed"
    r = client.post(f"/api/projects/{pid}/export-trajectory", json={})
    assert r.status_code == 409 and f.read_bytes() == disk      # nor mine over it
    assert "S4" in r.json()["detail"]["only_in_file"]
    assert client.post(f"/api/projects/{pid}/reload").status_code == 200
    assert "S4" in ids(client, pid)
    assert any("mine" in b.read_text("utf-8") for b in backups(client, pid))


def test_export_never_overwrites_a_file_it_did_not_load(client, make, folder, tmp_path):
    pid = make(folder)
    client.post(f"/api/projects/{pid}/repo-writes", json={"allow_export": True})
    elsewhere = tmp_path / "other.json"
    elsewhere.write_text("{}")
    r = client.post(f"/api/projects/{pid}/export-trajectory", json={"path": str(elsewhere)})
    assert r.status_code == 409 and elsewhere.read_text() == "{}"
    f = write(folder, tree(4))   # appeared since, never opened here
    disk = f.read_bytes()
    assert client.post(f"/api/projects/{pid}/export-trajectory", json={}).status_code == 409
    assert f.read_bytes() == disk


def test_rebinding_takes_the_permission_back(client, make, folder, tmp_path):
    write(folder, tree())
    pid = make(folder)
    allow(client, pid, allow_log=True, allow_export=True)
    other = tmp_path / "second"
    other.mkdir()
    write(other, tree(4))
    r = client.post(f"/api/projects/{pid}/bind", json={"repo_path": str(other)}).json()
    assert r["log_here"] is False and r["loaded"]["state"] == 4


def test_adopt_leaves_hooks_alone_when_the_repo_keeps_its_log(client, folder):
    subprocess.run(["git", "init", "-q", str(folder)], check=True)
    write(folder, tree(3))
    r = client.post("/api/projects/adopt", json={"repo_path": str(folder)}).json()
    assert r["imported"]["state"] == 3
    assert not (folder / ".git" / "hooks" / "post-commit").exists()


# ---- 4. project.json --------------------------------------------------------


CARD = {
    "standard": "research-log/1", "name": "n", "trajectory": ".ai_trajectory.json", "updated": "2026-11-22",
    "focus": "f", "unknown_field": 1,
    "board": [{"id": "a", "text": "t", "state": "blocked", "who": "agent", "ref": "S1", "why": "w"},
              {"id": "b", "text": "odd", "state": "someday"}, "junk"],
    "notes": [{"title": "Ledger", "path": "notes/a.md", "kind": "ledger"},
              {"title": "Up", "path": "../secret.md", "kind": "notes"},
              {"title": "Link", "path": "notes/out.md", "kind": "notes"},
              {"title": "Env", "path": ".env", "kind": "notes"}],
    "links": [{"title": "ok", "url": "https://example.com"}, {"title": "bad", "url": "javascript:alert(1)"}],
}


def test_the_card_is_shown(client, make, folder):
    write(folder, tree())
    (folder / "notes").mkdir()
    (folder / "notes" / "a.md").write_text("# Hello")
    (folder / "notes" / "unlisted.md").write_text("private")
    (folder.parent / "secret.md").write_text("secret")
    (folder / ".env").write_text("KEY=1")
    (folder / "notes" / "out.md").symlink_to(folder.parent / "secret.md")
    card(folder, CARD)
    pid = make(folder)
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["source"] == "file" and r["focus"] == "f"
    assert [(b["id"], b["state"]) for b in r["board"]] == [("a", "blocked"), ("b", "todo")]
    assert [x["url"] for x in r["links"]] == ["https://example.com"]
    assert [n["available"] for n in r["notes"]] == [True, False, False, False]
    get = lambda p: client.get(f"/api/projects/{pid}/research/note", params={"path": p})  # noqa: E731
    assert get("notes/a.md").json()["text"] == "# Hello"
    for p in ("../secret.md", "notes/out.md", ".env", "notes/unlisted.md",
              str(folder.parent / "secret.md"), "notes/../notes/a.md", ".ai_trajectory.json", ""):
        assert get(p).status_code == 404, p


def test_no_card_derives_a_board_and_writes_nothing(client, make, folder):
    d = tree(3)
    d["observations"]["O2"]["verdict"] = "dead_end"
    f = write(folder, d)
    disk = f.read_bytes()
    pid = make(folder)
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["source"] == "derived"
    by = {b["id"]: b["state"] for b in r["board"]}
    assert by == {"O1": "doing", "O2": "done", "O1-q0": "todo", "O2-q0": "todo"}
    assert f.read_bytes() == disk and not (folder / ".research").exists()


def test_only_graduated_ideas_reach_the_work_board(client, make, folder):
    write(folder, tree(3))
    pid = make(folder)
    made = {}
    for title, status in [("a spark", "seed"), ("being explored", "exploring"), ("graduated", "committed")]:
        made[title] = client.post("/api/ideas", json={"project_id": pid, "title": title, "status": status}).json()["id"]
    r = client.get(f"/api/projects/{pid}/research").json()
    from_studio = [b for b in r["board"] if b.get("idea")]
    assert [(b["text"], b["state"]) for b in from_studio] == [("graduated", "todo")]
    assert from_studio[0]["idea"] == made["graduated"]


def test_an_unknown_version_is_text(client, make, folder):
    write(folder, tree())
    card(folder, {"standard": "research-log/9", "trajectory": "../../elsewhere.json"})
    pid = make(folder)
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["source"] == "text" and "research-log/9" in r["text"]


@pytest.mark.parametrize("v,source", [("research-log/1", "file"), ("research-log/1.1", "file"), ("research-log/1.12", "file"),
                                      ("research-log/10", "text"), ("research-log/2", "text"), ("", "text"), (1, "text")])
def test_a_later_minor_version_is_read(client, make, folder, v, source):
    write(folder, tree())
    card(folder, CARD | {"standard": v})
    assert client.get(f"/api/projects/{make(folder)}/research").json()["source"] == source


def test_a_trajectory_path_cannot_leave_the_repo(client, make, folder, tmp_path):
    write(tmp_path, tree(4))
    write(folder, tree(2))
    card(folder, CARD | {"trajectory": "../.ai_trajectory.json"})
    assert "S4" not in ids(client, make(folder))


# ---- 5. a bad file erases nothing -------------------------------------------


@pytest.mark.parametrize("bad", [
    "", "{", "[]", "{}", "<<<<<<< HEAD\n{}", '{"states": []}', '{"states": {}}', '{"states": {"S1": 3}}',
    '{"states": {"S1": {}}, "edges": 4}',
    '{"states": {"S1": {"title": "t", "parent_action": {"not": "storable"}}}}',
])
def test_a_broken_file_keeps_the_last_good_copy(client, make, folder, bad):
    write(folder, tree(3))
    pid = make(folder)
    good = ids(client, pid)
    write(folder, bad)
    r = client.get(f"/api/projects/{pid}/trajectory")
    assert r.status_code == 200
    assert {n["node_id"] for n in r.json()["nodes"]} == good
    assert r.json()["sync"]["error"]
    write(folder, tree(4))
    r = client.get(f"/api/projects/{pid}/trajectory").json()
    assert len(r["nodes"]) == 10 and r["sync"]["error"] == ""


def test_bytes_that_are_not_text(client, make, folder):
    f = write(folder, tree(3))
    pid = make(folder)
    good = ids(client, pid)
    f.write_bytes(b"\xff\xfe\x00")
    assert ids(client, pid) == good


def test_a_missing_folder_keeps_everything(client, make, folder):
    write(folder, tree(3))
    card(folder, CARD)
    pid = make(folder)
    good = ids(client, pid)
    folder.rename(folder.parent / "moved")
    assert ids(client, pid) == good
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["focus"] == "f" and r["card_error"] and r["sync"]["state"] == "missing"
    assert r["repo_exists"] is False


@pytest.mark.parametrize("bad", ["", "{", "[]", "null"])
def test_a_broken_card_keeps_the_last_good_one(client, make, folder, bad):
    write(folder, tree())
    card(folder, CARD)
    pid = make(folder)
    assert client.get(f"/api/projects/{pid}/research").json()["focus"] == "f"
    card(folder, bad)
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["focus"] == "f" and r["card_error"]
    card(folder, CARD | {"focus": "g"})
    r = client.get(f"/api/projects/{pid}/research").json()
    assert r["focus"] == "g" and r["card_error"] == ""


def test_deleting_the_project_takes_its_sync_row(client, db, make, folder):
    write(folder, tree())
    pid = make(folder)
    assert db.get(RepoSync, pid) is not None
    client.delete(f"/api/projects/{pid}")
    db.expire_all()
    assert db.query(RepoSync).filter_by(project_id=pid).count() == 0


# ---- the command line --------------------------------------------------------


@pytest.fixture()
def wb(client, monkeypatch):
    """`wb`, talking to the app in this process."""
    spec = importlib.util.spec_from_file_location("wb_cli", ROOT / "cli" / "wb.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["wb_cli"] = mod
    spec.loader.exec_module(mod)

    def call(path, method="GET", body=None, raw=False):
        r = client.request(method, f"/api{path}", json=body)
        if r.status_code >= 400:
            raise SystemExit(f"wb: {r.status_code} — {r.json()['detail']}")
        return r.json()

    monkeypatch.setattr(mod, "call", call)
    return mod


def test_wb_finds_the_project_and_will_not_log_to_it(client, wb, make, folder, monkeypatch, capsys):
    subprocess.run(["git", "init", "-q", str(folder)], check=True)
    subprocess.run(["git", "-C", str(folder), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                    "--allow-empty", "-m", "c"], check=True)
    write(folder, tree())
    pid = make(folder)
    monkeypatch.chdir(other_case(folder))
    assert wb.detect_project()["id"] == pid
    from types import SimpleNamespace as A
    sync = dict(project="", every=1, write_up=False, model="")
    assert wb.cmd_sync(A(**sync, hook=False, quiet=True)) == 0
    assert wb.cmd_sync(A(**sync, hook=False, quiet=False)) == 1
    assert wb.cmd_sync(A(**sync, hook=True, quiet=False)) == 1
    assert "read-only" in capsys.readouterr().out
    assert not (folder / ".git" / "wb-sync").exists()
    assert not (folder / ".git" / "hooks" / "post-commit").exists()
    with pytest.raises(SystemExit, match="read-only"):
        wb.cmd_did(A(project="", text=["x"], model=""))
    with pytest.raises(SystemExit, match="read-only"):
        wb.cmd_step(A(project="", metric=[], action="x", hypothesis="", observation="", detail="",
                      verdict="neutral", state="", From="", human_h=None, agent_h=None, machine_h=None))


def test_wb_init_loads_the_trajectory(client, wb, folder, monkeypatch, capsys):
    write(folder, tree(3))
    monkeypatch.chdir(folder)
    from types import SimpleNamespace as A
    assert wb.cmd_init(A(name=["Init", uuid.uuid4().hex[:6]], kind="research", summary="", state="")) == 0
    assert "3 states" in capsys.readouterr().out
    assert wb.detect_project()["log_here"] is False


def test_the_digest_is_stable_across_reads(client, db, make, folder):
    write(folder, copy.deepcopy(tree(4)))
    pid = make(folder)
    p = db.get(Project, pid)
    assert trajectory_io.digest(db, p) == db.get(RepoSync, pid).db_digest
    assert repo_sync.state(db, p)["state"] == "same"


# ---- the working history ------------------------------------------------------


IDEAS = """# Ideas not tried

About the file.

## First idea
- Why: S1 said so
- Ref: A1, S99

```
## not a heading
```

## Second idea
body
# Appendix
not an idea
"""


def test_working_history_comes_first_and_names_its_steps(client, make, folder):
    write(folder, tree())
    for n in ("a", "ideas", "reflection", "decisions"):
        (folder / f"{n}.md").write_text("S1 and A1, not S99 or O7x")
    card(folder, CARD | {"notes": [{"title": n, "path": f"{n}.md", "kind": k} for n, k in
                                   (("a", "ledger"), ("ideas", "ideas"), ("reflection", "reflection"),
                                    ("decisions", "decisions"))]})
    pid = make(folder)
    r = client.get(f"/api/projects/{pid}/research").json()
    assert [n["kind"] for n in r["notes"]] == ["decisions", "reflection", "ideas", "ledger"]
    n = client.get(f"/api/projects/{pid}/research/note", params={"path": "a.md"}).json()
    assert n["node_ids"] == ["A1", "S1"]


def test_repo_ideas_are_copied_only_when_asked(client, db, make, folder):
    write(folder, tree())
    (folder / "ideas.md").write_text(IDEAS)
    card(folder, CARD | {"notes": [{"title": "i", "path": "ideas.md", "kind": "ideas"},
                                   {"title": "gone", "path": "gone.md", "kind": "ideas"}]})
    pid = make(folder)
    u = f"/api/projects/{pid}/research/ideas"
    got = client.get(u).json()
    assert [i["title"] for i in got] == ["First idea", "Second idea"]
    assert "## not a heading" in got[0]["body"] and got[0]["node_ids"] == ["A1", "S1"]
    assert got[1]["body"] == "body"
    assert db.query(Idea).filter_by(project_id=pid).count() == 0
    one = client.post(f"{u}/copy", json={"title": "First idea"})
    two = client.post(f"{u}/copy", json={"title": "First idea"})
    assert one.status_code == 201 and one.json()["id"] == two.json()["id"]
    assert db.query(Idea).filter_by(project_id=pid).count() == 1
    assert client.get(u).json()[0]["idea_id"] == one.json()["id"]
    client.delete(f"/api/ideas/{one.json()['id']}")
    assert client.get(u).json()[0]["idea_id"] == ""
    assert client.post(f"{u}/copy", json={"title": "Nope"}).status_code == 404
    assert (folder / "ideas.md").read_text() == IDEAS


# ---- hours spent -------------------------------------------------------------


def test_hours_are_logged_kept_and_exported(client, make, folder):
    f = write(folder, tree(2))
    d = tree(2)
    d["actions"]["A1"]["spent"] = {"human_h": 1.5}
    write(folder, d)
    pid = make(folder)
    allow(client, pid, allow_log=True, allow_export=True)
    adv = lambda **kw: client.post(f"/api/projects/{pid}/advance", json={"action_title": "x"} | kw)  # noqa: E731
    assert adv(spent={"human_h": 0, "agent_h": None, "machine_h": None}).status_code == 201
    assert adv(spent={"human_h": None, "machine_h": None}).status_code == 201
    assert adv().status_code == 201
    for bad in ({"human_h": -1}, {"machine_h": "lots"}, "2 weeks"):
        assert adv(spent=bad).status_code == 422, bad
    got = {n["node_id"]: n["payload"].get("spent") for n in
           client.get(f"/api/projects/{pid}/trajectory").json()["nodes"] if n["kind"] == "action"}
    assert got == {"A1": {"human_h": 1.5}, "A2": {"human_h": 0.0}, "A3": None, "A4": None}
    assert client.post(f"/api/projects/{pid}/export-trajectory", json={}).status_code == 200
    out = json.loads(f.read_text("utf-8"))["actions"]
    assert out["A1"]["spent"] == {"human_h": 1.5} and out["A2"]["spent"] == {"human_h": 0.0}
    assert "spent" not in out["A3"]


def test_a_links_note_reaches_the_map(client, make, folder):
    d = tree(3)
    d["edges"].append({"from": "S2", "to": "A1", "kind": "transitions", "note": "informed by"})
    write(folder, d)
    pid = make(folder)
    edges = client.get(f"/api/projects/{pid}/trajectory").json()["edges"]
    assert [e["note"] for e in edges if (e["src"], e["dst"]) == ("S2", "A1")] == ["informed by"]
