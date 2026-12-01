"""Plans hang off the trajectory: after a step, or after another plan."""

from __future__ import annotations

import uuid

import pytest

from backend.models import Idea, Project, TNode


@pytest.fixture()
def proj(client, db):
    p = Project(key=f"r-{uuid.uuid4().hex[:8]}", name="r", current_state="S1",
                counters={"S": 1, "A": 0, "O": 0})
    db.add(p)
    db.flush()
    db.add(TNode(project_id=p.id, node_id="S1", kind="state", title="start"))
    db.commit()
    return p.id


def test_a_plan_hangs_after_a_step_and_commits_there(client, proj):
    a = client.post("/api/ideas", json={"project_id": proj, "title": "try X", "after": "S1"}).json()
    assert a["after"] == "S1"
    b = client.post("/api/ideas", json={"project_id": proj, "title": "then Y", "after": a["id"]}).json()

    # The second cannot start before the first.
    r = client.post(f"/api/ideas/{b['id']}/promote", json={})
    assert r.status_code == 409

    na = client.post(f"/api/ideas/{a['id']}/promote", json={}).json()["node"]
    assert na["parent"] == "S1"
    nb = client.post(f"/api/ideas/{b['id']}/promote", json={}).json()["node"]
    assert nb["parent"] == na["node_id"]


def test_plans_refuse_loops_and_unknown_anchors(client, proj):
    a = client.post("/api/ideas", json={"project_id": proj, "title": "a", "after": "S1"}).json()
    b = client.post("/api/ideas", json={"project_id": proj, "title": "b", "after": a["id"]}).json()
    assert client.patch(f"/api/ideas/{a['id']}", json={"after": b["id"]}).status_code == 422
    assert client.post("/api/ideas", json={"project_id": proj, "title": "c", "after": "S99"}).status_code == 404


def test_deleting_a_plan_closes_the_gap(client, db, proj):
    a = client.post("/api/ideas", json={"project_id": proj, "title": "a", "after": "S1"}).json()
    b = client.post("/api/ideas", json={"project_id": proj, "title": "b", "after": a["id"]}).json()
    client.delete(f"/api/ideas/{a['id']}")
    db.expire_all()
    assert db.get(Idea, b["id"]).after == "S1"


def test_a_stress_test_is_tied_to_its_idea(client, db, proj):
    from backend.models import Discussion
    from backend.services import discussion as svc

    a = client.post("/api/ideas", json={"project_id": proj, "title": "try X"}).json()
    d = client.post("/api/discussions", json={"project_id": proj, "topic": "try X", "idea_id": a["id"]}).json()
    assert d["idea_id"] == a["id"]
    assert [r["id"] for r in client.get(f"/api/ideas/{a['id']}").json()["reviews"]] == [d["id"]]

    disc = db.get(Discussion, d["id"])
    disc.synthesis = {"next_actions": [{"title": "Fix the baseline first"}]}
    made = svc.actions_to_ideas(db, disc)
    db.commit()
    assert made[0].parent_id == a["id"]


def test_a_passage_goes_from_the_reader_to_the_bank(client, db, proj):
    from backend.models import Annotation, Paper, ProjectPaper

    paper = Paper(title="FooNet: Mastering Board Games", authors=["Li"], year=2020)
    db.add(paper)
    db.flush()
    db.add(ProjectPaper(project_id=proj, paper_id=paper.id))
    mark = Annotation(paper_id=paper.id, page=4, quote="oracle guiding speeds up RL", comment="try this for SGA+ gap\nwith a curriculum")
    db.add(mark)
    db.commit()

    # From another project: it still lands in the paper's own.
    r = client.post("/api/ideas/from-reading", json={"paper_id": paper.id, "mark_id": mark.id, "project_id": "elsewhere"}).json()
    idea = r["idea"]
    assert r["project"]["id"] == proj
    assert idea["kind"] == "intuition" and idea["origin"] == "reading"
    assert idea["title"] == "try this for SGA+ gap"
    assert "> oracle guiding speeds up RL" in idea["body"] and "p. 5" in idea["body"]
    # Sending the same mark twice does not double the bank.
    again = client.post("/api/ideas/from-reading", json={"paper_id": paper.id, "mark_id": mark.id}).json()
    assert again["already"] and again["idea"]["id"] == idea["id"]
