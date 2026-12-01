"""The papers map, read: groups two ways, and a few words on each line."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.models import Analysis, Paper, PaperTie, Project
from backend.services import ingest, jobs, map_reading


@pytest.fixture()
def shelf(client, db):
    db.query(Paper).delete()
    db.commit()
    pid = client.post("/api/projects", json={"name": "Mapped"}).json()["id"]
    ids = []
    for i in range(6):
        coral = i < 3
        p = Paper(title=f"{'Coral spotting' if coral else 'Protein folding'} {i}", year=2020 + i,
                  abstract=("reef coral drone video goals camera " if coral else "protein residue contact energy ") * 4 + f"v{i}")
        db.add(p)
        db.flush()
        db.add(Analysis(paper_id=p.id, problem="p", action="a",
                        methods=["contrastive loss" if i % 2 else "weight averaging", "ReefNet head" if coral else "EvoFormer"]))
        ids.append(p.id)
    db.commit()
    client.post(f"/api/projects/{pid}/papers", json={"paper_ids": ids})
    yield pid, ids
    client.delete(f"/api/projects/{pid}")
    db.query(PaperTie).delete()
    db.query(Paper).delete()
    db.commit()


def order(db, pid):
    return [p.id for p in ingest.project_papers(db, pid)]


def fake(monkeypatch, groups=None, ties=None):
    calls = []

    def complete(prompt, **kw):
        calls.append(prompt)
        ans = groups if '"topic"' in prompt else ties
        if isinstance(ans, Exception):
            raise ans
        return (ans(prompt) if callable(ans) else ans), SimpleNamespace(model="m")

    monkeypatch.setattr("backend.services.llm.complete_json", complete)
    return calls


GROUPS = {w: [{"name": f"First {w}.", "about": "x", "papers": ["P1", "P2", "P3"]},
              {"name": f"Second {w}", "about": "", "papers": ["P3", "P4", "P5", 6, "P99"]}] for w in ("topic", "method")}


def test_before_a_reading_the_groups_are_arithmetic(client, shelf):
    pid, ids = shelf
    d = client.get(f"/api/papermap?project={pid}").json()
    for way in ("topic", "method"):
        g = d["groupings"][way]
        assert g["source"] == "words"
        assert sorted(x for gr in g["groups"] for x in gr["papers"]) == sorted(ids)
        assert all(gr["name"] for gr in g["groups"])
    assert all(e["tie"] is None for e in d["edges"])
    assert d["reading"]["unread"] == len(d["edges"])


def test_a_reading_names_groups_and_lines(client, db, shelf, monkeypatch):
    pid, ids = shelf
    names = order(db, pid)
    fake(monkeypatch, GROUPS, lambda p: {"ties": [
        {"pair": i + 1, "kind": "shares", "concept": "contrastive loss.", "differs": "one is bigger"}
        for i in range(p.count("PAIR "))]})
    r = map_reading.read(db, pid)
    assert "groups read" in r["detail"]
    d = client.get(f"/api/papermap?project={pid}").json()
    assert d["groupings"]["topic"]["source"] == "model"
    by = {g["name"]: g["papers"] for g in d["groupings"]["method"]["groups"]}
    # A paper named twice stays where it was first put; a number is as good as P<n>.
    assert by["First method"] == names[:3] and by["Second method"] == names[3:]
    assert d["edges"] and all(e["tie"]["concept"] == "contrastive loss" for e in d["edges"])
    assert d["reading"]["unread"] == 0 and d["reading"]["model"] == "m"


def test_nothing_is_asked_twice(db, shelf, monkeypatch):
    pid, _ = shelf
    calls = fake(monkeypatch, GROUPS, lambda p: {"ties": [{"pair": i + 1, "concept": "c"} for i in range(p.count("PAIR "))]})
    map_reading.read(db, pid)
    n = len(calls)
    assert map_reading.read(db, pid)["detail"] == "nothing has changed, not asked again"
    assert len(calls) == n
    map_reading.read(db, pid, again=True)
    assert len(calls) == 2 * n


def test_an_earlier_paper_cannot_develop_a_later_one(db, shelf):
    pid, ids = shelf
    by_id = {p.id: p for p in ingest.project_papers(db, pid)}
    analyses = ingest.analyses_for(db, ids)
    old, new = ids[0], ids[4]

    def one(a, b, later, monkey):
        fake(monkey, None, {"ties": [{"pair": 1, "kind": "develops", "later": later, "concept": "c", "developed": "adds x"}]})
        return map_reading.read_ties([{"a": a, "b": b, "shared": []}], by_id, analyses)[0]

    with pytest.MonkeyPatch.context() as m:
        t = one(old, new, "B", m)
        assert (t.kind, t.later, t.developed) == ("develops", new, "adds x")
    with pytest.MonkeyPatch.context() as m:
        t = one(old, new, "A", m)
        assert (t.kind, t.later, t.developed) == ("shares", "", "")


def test_a_paper_added_later_goes_beside_its_nearest(client, db, shelf, monkeypatch):
    pid, ids = shelf
    names = order(db, pid)
    coral = [f"P{names.index(i) + 1}" for i in ids[:3]]
    protein = [f"P{names.index(i) + 1}" for i in ids[3:]]
    g = [{"name": "Coral", "papers": coral}, {"name": "Protein", "papers": protein}]
    fake(monkeypatch, {"topic": g, "method": g}, {"ties": []})
    map_reading.read(db, pid)
    p = Paper(title="Coral spotting again", year=2026, abstract="reef coral drone video goals camera " * 4)
    db.add(p)
    db.commit()
    client.post(f"/api/projects/{pid}/papers", json={"paper_ids": [p.id]})
    d = client.get(f"/api/papermap?project={pid}").json()
    assert p.id in next(x for x in d["groupings"]["topic"]["groups"] if x["name"] == "Coral")["papers"]
    assert d["reading"]["late"] == 1


def test_a_model_that_gives_out_keeps_what_landed(db, shelf, monkeypatch):
    pid, _ = shelf
    fake(monkeypatch, GROUPS, RuntimeError("down"))
    r = map_reading.read(db, pid)
    assert "groups read" in r["detail"] and "down" in r["detail"]
    with pytest.raises(RuntimeError):
        map_reading.read(db, pid)


def test_a_grouping_that_leaves_papers_out_is_refused(db, shelf, monkeypatch):
    pid, _ = shelf
    fake(monkeypatch, {"topic": [{"name": "One", "papers": ["P1"]}], "method": []}, {"ties": []})
    with pytest.raises(RuntimeError):
        map_reading.read(db, pid)
    assert "map_reading" not in (db.get(Project, pid).meta or {})


def test_reading_is_a_job(client, db, shelf, monkeypatch):
    pid, _ = shelf
    monkeypatch.setattr("backend.api.knowledge.provider_ready", lambda: True)
    asked = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: asked.append((kind, payload)))
    assert client.post("/api/papermap/read", json={"project": pid}).status_code == 200
    assert asked == [("map_reading", {"project_id": pid, "again": False})]
    assert client.post("/api/papermap/read", json={"project": "nope"}).status_code == 404
