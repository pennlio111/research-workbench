"""Notes filed like papers: under several projects, moved, taken out; and a
paper's own notes listed under it."""

from __future__ import annotations

import uuid

import pytest


@pytest.fixture()
def two_projects(client) -> tuple[str, str]:
    ids = []
    for name in ("Filing A", "Filing B"):
        r = client.post("/api/projects", json={"name": f"{name} {uuid.uuid4().hex[:6]}"})
        assert r.status_code in (200, 201), r.text
        ids.append(r.json()["id"])
    return ids[0], ids[1]


def _note(client, **kw) -> dict:
    r = client.post("/api/notebook/thoughts", json={"title": "a note", "body": "words", **kw})
    assert r.status_code == 201, r.text
    return r.json()


def test_a_new_note_is_filed_where_it_was_written(client, two_projects):
    a, _ = two_projects
    t = _note(client, project_id=a)
    assert t["projects"] == [a]


def test_a_note_sits_in_two_projects_and_moves(client, two_projects):
    a, b = two_projects
    t = _note(client, project_id=a)
    r = client.post("/api/notebook/thoughts/file", json={"ids": [t["id"]], "project_id": b, "op": "add"})
    assert sorted(r.json()["thoughts"][0]["projects"]) == sorted([a, b])
    in_b = client.get("/api/notebook/thoughts", params={"project": b}).json()["thoughts"]
    assert t["id"] in {x["id"] for x in in_b}

    r = client.post("/api/notebook/thoughts/file", json={"ids": [t["id"]], "project_id": b, "op": "move"})
    moved = r.json()["thoughts"][0]
    assert moved["projects"] == [b] and moved["project_id"] == b

    r = client.post("/api/notebook/thoughts/file", json={"ids": [t["id"]], "project_id": b, "op": "remove"})
    gone = r.json()["thoughts"][0]
    assert gone["projects"] == [] and gone["project_id"] == ""


def test_deleting_a_project_keeps_the_note_in_its_other_one(client, two_projects):
    a, b = two_projects
    t = _note(client, project_id=a)
    client.post("/api/notebook/thoughts/file", json={"ids": [t["id"]], "project_id": b, "op": "add"})
    assert client.delete(f"/api/projects/{a}").status_code == 200
    after = client.get(f"/api/notebook/thoughts/{t['id']}").json()
    assert after["projects"] == [b] and after["project_id"] == b


def test_a_papers_own_notes_are_listed_under_it(client, paper):
    local = _note(client, anchors=[{"target_kind": "paper", "target_id": paper}])
    _note(client, title="my take", tags=["verdict"], anchors=[{"target_kind": "paper", "target_id": paper}])
    by = client.get("/api/notebook/by-paper").json()
    assert [n["id"] for n in by[paper]] == [local["id"]]
    listed = client.get("/api/notebook/thoughts").json()["thoughts"]
    assert next(x for x in listed if x["id"] == local["id"])["paper_ids"] == [paper]


def test_a_paper_note_turned_into_a_project_note(client, paper):
    t = _note(client, anchors=[{"target_kind": "paper", "target_id": paper}])
    assert t["id"] in {n["id"] for n in client.get("/api/notebook/by-paper").json().get(paper, [])}
    r = client.patch(f"/api/notebook/thoughts/{t['id']}", json={"scope": "global"})
    assert r.json()["scope"] == "global" and r.json()["paper_ids"] == [paper]   # the paper stays linked
    assert t["id"] not in {n["id"] for n in client.get("/api/notebook/by-paper").json().get(paper, [])}


def test_a_project_note_started_from_a_paper(client, paper, two_projects):
    a, _ = two_projects
    r = client.post("/api/notebook/thoughts/from-paper", json={"paper_id": paper, "project_id": a})
    assert r.status_code == 201, r.text
    t = r.json()
    assert t["scope"] == "global" and t["projects"] == [a] and t["paper_ids"] == [paper]
    assert t["body"].startswith("# Notes on") and f"#/paper/{paper}" in t["body"]
