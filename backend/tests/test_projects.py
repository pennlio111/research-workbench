"""Deleting a project: the project goes, nothing you wrote or collected does."""

from __future__ import annotations

from backend.models import Idea, Note, Paper, ProjectPaper, Thought, TNode


def test_delete_keeps_papers_notes_and_thoughts(client, db, paper):
    r = client.post("/api/projects", json={"name": "Doomed project", "start_title": "Where it began"})
    assert r.status_code == 201, r.text
    pid = r.json()["id"]
    assert client.post(f"/api/projects/{pid}/papers", json={"paper_ids": [paper]}).status_code == 200
    db.add(Idea(project_id=pid, title="An idea"))
    note = Note(paper_id=paper, project_id=pid, title="My note", content="Worth keeping.")
    thought = Thought(project_id=pid, title="A thought")
    db.add_all([note, thought])
    db.commit()
    note_id, thought_id = note.id, thought.id

    r = client.delete(f"/api/projects/{pid}")
    assert r.status_code == 200, r.text
    assert r.json()["papers_unfiled"] == 1
    assert client.get(f"/api/projects/{pid}").status_code == 404

    db.expire_all()
    assert db.query(TNode).filter_by(project_id=pid).count() == 0
    assert db.query(Idea).filter_by(project_id=pid).count() == 0
    assert db.query(ProjectPaper).filter_by(project_id=pid).count() == 0
    assert db.get(Paper, paper) is not None
    assert db.get(Note, note_id).project_id == ""
    assert db.get(Thought, thought_id).project_id == ""


def test_delete_an_unknown_project_is_a_404(client):
    assert client.delete("/api/projects/no-such-project").status_code == 404


def test_steps_count_what_was_done_not_every_record(client, db):
    pid = client.post("/api/projects", json={"name": "Counted", "start_title": "S"}).json()["id"]
    had = client.get(f"/api/projects/{pid}").json()
    for i in (1, 2):
        db.add(TNode(project_id=pid, node_id=f"A9{i}", kind="action", title="did it"))
        db.add(TNode(project_id=pid, node_id=f"O9{i}", kind="observation", title="saw it"))
    db.commit()
    now = client.get(f"/api/projects/{pid}").json()
    assert now["step_count"] == had["step_count"] + 2
    assert now["node_count"] == had["node_count"] + 4
    log = next(s for s in client.get(f"/api/digest?project={pid}").json()["stages"] if s["key"] == "log")
    assert log["metric"] == now["step_count"]
