"""Concepts: each one backed by a paper, every one of them on the map."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.models import Job, Paper, Project
from backend.services import debates, guide, jobs, llm


@pytest.fixture()
def shelf(client, db):
    pid = client.post("/api/projects", json={"name": "Conceptual"}).json()["id"]

    def paper(title, year, *chunks):
        p = Paper(title=title, year=year, meta={"guide": {"chunks": [
            {"name": n, "key": guide.concept_key(n), "is": f"{n} is", "page": 3, "depends_on": deps} for n, deps in chunks]}})
        db.add(p)
        db.commit()
        client.post(f"/api/projects/{pid}/papers", json={"paper_ids": [p.id]})
        return p.id

    ids = [
        paper("Harness: a survey", 2024, ("Six-component harness tuple", []), ("Completeness matrix", ["six-component harness"])),
        paper("Memory: a playbook", 2025, ("Delta updates", ["Something nobody here wrote"]), ("Grow and prune", ["Delta updates"])),
    ]
    yield pid, ids
    client.delete(f"/api/projects/{pid}")
    for i in ids:
        db.delete(db.get(Paper, i))
    db.commit()


def concepts(client, pid):
    return client.get(f"/api/concepts?project={pid}").json()


def test_every_concept_has_a_paper_behind_it(client, shelf):
    pid, _ = shelf
    d = concepts(client, pid)
    by = {c["name"]: c for c in d["concepts"]}
    assert set(by) == {"Six-component harness tuple", "Completeness matrix", "Delta updates", "Grow and prune"}
    assert all(c["papers"] for c in d["concepts"])
    # A dependency spelled shorter means the concept a paper here defines.
    assert by["Completeness matrix"]["links"] == [by["Six-component harness tuple"]["key"]]
    assert by["Six-component harness tuple"]["used_by"] == [by["Completeness matrix"]["key"]]
    assert by["Delta updates"]["links"] == []


def test_a_grouping_made_of_old_keys_still_draws_everything(client, db, shelf):
    pid, _ = shelf
    proj = db.get(Project, pid)
    proj.meta = {**(proj.meta or {}), "concept_patterns": {"at": "t", "patterns": [
        {"key": "formalize", "name": "Formalize", "is": "", "why": "", "tension": "", "members": ["six component harness"]},
        {"key": "remember", "name": "Remember", "is": "", "why": "", "tension": "", "members": [guide.concept_key("Delta updates"), "gone"]},
    ]}}
    db.commit()
    d = concepts(client, pid)
    by = {p["name"]: p for p in d["patterns"]}
    assert sorted(m for p in d["patterns"] for m in p["members"]) == sorted(c["key"] for c in d["concepts"])
    assert guide.concept_key("Completeness matrix") in by["Formalize"]["members"]
    assert guide.concept_key("Grow and prune") in by["Remember"]["placed"]
    assert d["fresh"] == 2
    assert sorted(d["order"]) == ["formalize", "remember"]


def test_no_grouping_is_no_groups(client, shelf):
    pid, _ = shelf
    d = concepts(client, pid)
    assert d["patterns"] == [] and d["order"] == [] and d["fresh"] == 0


def test_matching_does_not_join_neighbours():
    known = {k: set(k.split()) for k in ("tree search", "graph search inference", "six component harness tuple")}
    assert guide.match_key("tree search", known) == "tree search"
    assert guide.match_key("six component harness", known) == "six component harness tuple"
    assert guide.match_key("beam search", known) == ""
    assert guide.match_key("search", known) == ""


# --- where they differ -----------------------------------------------------


def answer(**over):
    side = lambda name, concept, paper: {"name": name, "bet": f"{name} is enough.", "value": "cheap", "how": "somehow",  # noqa: E731
                                         "concepts": [f"[{concept}]"], "papers": [paper]}
    d = {"question": "What should change between runs?", "shared": "the model is frozen", "crux": "an ablation",
         "sides": [side("The harness", "six component harness", "P1"), side("The memory", guide.concept_key("Delta updates"), "P2")]}
    return {"debates": [d | over], "contrasts": [
        {"a": "six component harness tuple", "b": guide.concept_key("Delta updates"), "about": "fixed or growing"},
        {"a": "six component harness tuple", "b": guide.concept_key("Completeness matrix"), "about": "same paper"},
        {"a": "nothing", "b": "nobody", "about": "x"}]}


def say(monkeypatch, ans):
    monkeypatch.setattr(llm, "complete_json", lambda *a, **k: (ans, SimpleNamespace(model="m", provider="p")))


def test_sides_stand_on_concepts_of_different_papers(client, db, shelf, monkeypatch):
    pid, ids = shelf
    say(monkeypatch, answer())
    debates.write(db, pid)
    c = concepts(client, pid)["contrast"]
    (d,) = c["debates"]
    assert [s["name"] for s in d["sides"]] == ["The harness", "The memory"]
    assert d["sides"][0]["members"] == ["six component harness tuple"] and d["sides"][0]["papers"] == [ids[0]]
    assert d["sides"][0]["bet"] == "The harness is enough"
    # One paper disagreeing with itself, and concepts nobody has, are not contrasts.
    assert [x["about"] for x in c["contrasts"]] == ["fixed or growing"]
    assert c["model"] == "m"


def test_one_paper_cannot_hold_both_sides(db, shelf, monkeypatch):
    pid, _ = shelf
    ans = answer()
    ans["debates"][0]["sides"][1] |= {"concepts": [guide.concept_key("Completeness matrix")], "papers": ["P1"]}
    say(monkeypatch, ans)
    with pytest.raises(llm.LLMError):
        debates.write(db, pid)


def test_a_side_named_by_paper_stands_on_its_concepts(client, db, shelf, monkeypatch):
    pid, _ = shelf
    ans = answer()
    ans["debates"][0]["sides"][1] |= {"concepts": ["made up"], "papers": ["P2"]}
    say(monkeypatch, ans)
    debates.write(db, pid)
    assert concepts(client, pid)["contrast"]["debates"][0]["sides"][1]["members"][0] == guide.concept_key("Delta updates")


def test_reading_keeps_what_landed(db, shelf, monkeypatch):
    pid, _ = shelf
    monkeypatch.setattr(guide, "consolidate", lambda *a, **k: {"model": "m"})

    def boom(*a, **k):
        raise llm.LLMError("down")

    monkeypatch.setattr(guide, "tour", boom)
    monkeypatch.setattr(debates, "write", lambda *a, **k: {"model": "m"})
    assert debates.read(db, pid)["detail"].startswith("groups, contrasts read · not steps: down")
    monkeypatch.setattr(guide, "consolidate", boom)
    with pytest.raises(RuntimeError):
        debates.read(db, pid)


def test_the_app_updates_only_maps_that_were_read_once(client, db, shelf, monkeypatch):
    pid, ids = shelf
    asked = []
    from backend.services import sweep

    # With the sweep on, maps wait for it; this is the path with it off.
    monkeypatch.setattr(sweep, "config", lambda: {**sweep.DEFAULTS, "every": "off"})
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: asked.append((kind, kw["offpeak"])) or True)
    job = SimpleNamespace(id="none")
    assert jobs.refresh_maps(db, job, ids[0]) == []
    proj = db.get(Project, pid)
    proj.meta = {**(proj.meta or {}), "map_reading": {"topic": [{"name": "x", "papers": []}]}, "concept_patterns": {
        "at": "t", "patterns": [{"key": "k", "name": "K", "is": "", "why": "", "tension": "", "members": ["six component harness"]}]}}
    db.commit()
    jobs.refresh_maps(db, job, ids[0])
    assert asked == [("map_reading", True), ("concept_reading", True)]
    # The last of a batch does it, not each of them.
    asked.clear()
    other = Job(kind="guide", status="queued", payload={})
    db.add(other)
    db.commit()
    assert jobs.refresh_maps(db, job, ids[0]) == []
    db.delete(other)
    db.commit()
    # And not at all when switched off.
    monkeypatch.setattr(jobs, "automation", lambda: {"auto_maps": False})
    assert jobs.refresh_maps(db, job, ids[0]) == [] and asked == []


def test_reading_the_concepts_is_a_job(client, shelf, monkeypatch):
    pid, _ = shelf
    monkeypatch.setattr("backend.api.concepts.provider_ready", lambda: True)
    asked = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: asked.append((kind, payload["project_id"])))
    assert client.post("/api/concepts/read", json={"project": pid}).status_code == 200
    assert asked == [("concept_reading", pid)]
    assert client.post("/api/concepts/read", json={"project": "nope"}).status_code == 404


def test_a_reading_run_by_the_queue_is_marked_done(client, db, shelf, monkeypatch):
    """Through the runner itself: its record of the job must outlive the reading."""
    pid, _ = shelf
    ans = answer() | {"patterns": [{"name": "All", "members": ["six component harness tuple"]},
                                   {"name": "Rest", "members": [guide.concept_key("Delta updates")]}], "stops": []}
    say(monkeypatch, ans)
    monkeypatch.setattr(guide, "complete_json", lambda *a, **k: (ans, SimpleNamespace(model="m", provider="p")))
    j = Job(kind="concept_reading", status="queued", payload={"project_id": pid}, project_id=pid)
    db.add(j)
    db.commit()
    jobs._run(j.id)
    db.expire_all()
    assert (j.status, bool(j.finished_at)) == ("done", True), j.detail
    assert j.detail.startswith("groups, steps, contrasts read")


def test_what_the_grouping_saw_and_could_not_place_is_not_new(client, db, shelf):
    pid, _ = shelf
    left = [guide.concept_key(n) for n in ("Delta updates", "Grow and prune")]
    proj = db.get(Project, pid)
    proj.meta = {**(proj.meta or {}), "concept_patterns": {"at": "t", "patterns": [
        {"key": "formalize", "name": "Formalize", "is": "", "why": "", "tension": "",
         "members": ["six component harness tuple", guide.concept_key("Completeness matrix")]},
        {"key": "unsorted", "name": "Not yet grouped", "is": "", "why": "", "tension": "", "members": left}]}}
    db.commit()
    assert concepts(client, pid)["fresh"] == 0
    assert debates.is_new(db, pid) == 0


def test_with_the_sweep_on_maps_wait_for_it(client, db, shelf, monkeypatch):
    from backend.services import sweep

    pid, ids = shelf
    monkeypatch.setattr(sweep, "config", lambda: {**sweep.DEFAULTS, "every": "weekly"})
    asked = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: asked.append(kind) or True)
    assert jobs.refresh_maps(db, SimpleNamespace(id="none"), ids[0]) == [] and asked == []
