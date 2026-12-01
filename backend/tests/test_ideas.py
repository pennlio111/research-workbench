"""An idea keeps every word you wrote, and a date for everything that happened to it."""

from __future__ import annotations

import pytest

from backend.db import new_id
from backend.models import Idea, IdeaEntry, TNode
from backend.services import ideas as svc

LONG = (
    "currently most agent evaluation needs two agents: the target agent to be evolved during the "
    "feedback loop and a critic/eval agent (usually more advanced) to provide the feedback. i want "
    "to explore if one agent can play both parts, and whether the gap between them is the signal"
)


@pytest.fixture()
def project(client) -> str:
    r = client.post("/api/projects", json={"name": new_id("ideas"), "start_title": "Here"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _make(client, project: str, **kw) -> dict:
    r = client.post("/api/ideas", json={"project_id": project, "title": "An idea", **kw})
    assert r.status_code == 201, r.text
    return r.json()


def _trace(client, iid: str) -> list[dict]:
    return client.get(f"/api/ideas/{iid}").json()["trace"]


def test_a_long_first_line_is_kept_whole(client, project):
    i = _make(client, project, title=LONG, body="- and a bullet")
    assert len(i["title"]) <= svc.TITLE_MAX + 1
    assert i["body"] == f"{LONG}\n\n- and a bullet"


def test_a_short_title_is_left_alone():
    assert svc.fit("Short title", " body ") == ("Short title", "body")


def test_a_heading_is_cut_at_a_sentence_when_one_ends_in_time():
    line = "Two heads beat one on disagreement. " + "word " * 60
    title, body = svc.fit(line)
    assert title == "Two heads beat one on disagreement."
    assert body.startswith(line.strip())


def test_one_unbroken_run_is_still_kept():
    title, body = svc.fit("x" * 400)
    assert title.endswith("…") and body == "x" * 400


def test_an_idea_needs_words(client, project):
    assert client.post("/api/ideas", json={"project_id": project, "title": "  "}).status_code == 422


def test_the_trace_follows_an_idea(client, project):
    i = _make(client, project, title="First wording")
    client.patch(f"/api/ideas/{i['id']}", json={"title": "Second wording"})
    client.post(f"/api/ideas/{i['id']}/notes", json={"text": "  saw a counterexample "})
    client.patch(f"/api/ideas/{i['id']}", json={"status": "exploring"})

    t = _trace(client, i["id"])
    assert [e["kind"] for e in t] == ["captured", "edited", "note", "status"]
    assert t[0]["at"] == i["created_at"]
    assert t[1]["changes"] == {"title": {"from": "First wording", "to": "Second wording"}}
    assert t[2]["text"] == "saw a counterexample"
    assert t[3]["changes"]["status"] == {"from": "seed", "to": "exploring"}
    assert not any(e["inferred"] for e in t)


def test_a_save_that_changes_nothing_leaves_no_entry(client, project):
    i = _make(client, project)
    client.patch(f"/api/ideas/{i['id']}", json={"title": i["title"], "status": "seed"})
    assert [e["kind"] for e in _trace(client, i["id"])] == ["captured"]


def test_committing_and_its_result_are_on_the_trace(client, db, project):
    i = _make(client, project)
    r = client.post(f"/api/ideas/{i['id']}/promote", json={})
    assert r.status_code == 200, r.text
    node = r.json()["node"]["node_id"]
    db.add(TNode(project_id=project, node_id="O9", kind="observation", title="It held",
                 parent=node, status="success"))
    db.commit()
    t = _trace(client, i["id"])
    assert [e["kind"] for e in t] == ["captured", "status", "observed"]
    assert t[1]["changes"]["promoted_node"]["to"] == node
    assert t[2]["text"] == "It held"


def test_a_branch_shows_on_its_parent(client, project):
    i = _make(client, project)
    kid = _make(client, project, title="A child", parent_id=i["id"])
    assert _trace(client, i["id"])[-1]["ref"] == kid["id"]
    assert client.post("/api/ideas", json={"project_id": project, "title": "x",
                                           "parent_id": "idea_nope"}).status_code == 404


def test_the_board_carries_notes_and_dates(client, project):
    i = _make(client, project)
    client.post(f"/api/ideas/{i['id']}/notes", json={"text": "a note"})
    client.patch(f"/api/ideas/{i['id']}", json={"status": "exploring"})
    row = next(x for x in client.get(f"/api/ideas?project={project}").json() if x["id"] == i["id"])
    assert [n["text"] for n in row["notes"]] == ["a note"]
    assert row["status_at"] and row["entries"] == 3


def test_deleting_an_idea_takes_its_trace(client, db, project):
    i = _make(client, project)
    assert client.delete(f"/api/ideas/{i['id']}").status_code == 200
    assert db.query(IdeaEntry).filter_by(idea_id=i["id"]).count() == 0


def test_older_ideas_are_dated_once_and_marked(client, db, project):
    old = Idea(project_id=project, title="Old", status="exploring",
               created_at="2026-01-01T09:00:00+00:00", updated_at="2026-01-05T09:00:00+00:00")
    db.add(old)
    db.commit()
    db.query(IdeaEntry).filter_by(idea_id=old.id).delete()
    db.commit()

    svc.backfill(db)
    svc.backfill(db)
    t = _trace(client, old.id)
    assert [(e["kind"], e["at"][:10], e["inferred"]) for e in t] == [
        ("captured", "2026-01-01", True), ("status", "2026-01-05", True)]


def test_a_bundle_keeps_the_dates_and_the_history(client, db, project):
    i = _make(client, project, title="Travels", method="run it", risk="may not")
    client.post(f"/api/ideas/{i['id']}/notes", json={"text": "on the way"})
    db.query(Idea).filter_by(id=i["id"]).update({"created_at": "2026-02-02T02:02:02+00:00"})
    db.commit()
    bundle = client.get(f"/api/export/bundle?project={project}").json()
    client.delete(f"/api/projects/{project}")

    r = client.post("/api/import/bundle", json={"bundle": bundle})
    assert r.status_code == 200, r.text
    db.expire_all()
    back = db.query(Idea).filter_by(title="Travels").one()
    assert (back.created_at[:10], back.method, back.risk) == ("2026-02-02", "run it", "may not")
    assert [e["kind"] for e in _trace(client, back.id)] == ["captured", "note"]
