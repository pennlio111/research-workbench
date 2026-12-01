"""◆ in a note: words marked `=={concept}…==` in your own note join your concept bank."""

from __future__ import annotations

import pytest

from backend.api.concepts import note_concepts
from backend.models import Paper, Thought
from backend.services import concept_space


def test_a_note_names_its_concepts_with_the_line_they_sit_in():
    body = "# Planning\n\nWhy =={concept}**value  backup**== beats rollouts, see [@A](#/paper/p1).\n=={concept}value backup== again"
    assert note_concepts(body) == [("value backup", "Why value backup beats rollouts, see @A.")]
    assert note_concepts("==plain mark== and =={green}pen==") == []


@pytest.fixture()
def noted(client, db, monkeypatch):
    monkeypatch.setattr(concept_space, "embed", lambda texts: None)   # no model in a test
    pid = client.post("/api/projects", json={"name": "Noted"}).json()["id"]
    p = Paper(title="Backups in search trees", year=2024)
    db.add(p)
    db.commit()
    t = client.post("/api/notebook/thoughts", json={
        "body": f"Tree search\n\n=={{concept}}Lazy expansion== is cheaper — [@Backups](#/paper/{p.id})",
        "project_id": pid}).json()
    yield pid, p.id, t["id"]
    client.delete(f"/api/notebook/thoughts/{t['id']}")
    client.delete(f"/api/projects/{pid}")
    db.delete(db.get(Paper, p.id))
    db.commit()


def test_a_concept_marked_in_a_note_is_in_the_bank(client, noted):
    pid, paper, note = noted
    for scope in ("", pid):
        mine = {c["key"]: c for c in client.get(f"/api/concepts/mine?project={scope}").json()["concepts"]}
        c = mine["lazy expansion"]
        assert c["name"] == "Lazy expansion"
        assert [n["id"] for n in c["notes"]] == [note]
        assert c["linked"] == [paper]
    other = client.post("/api/projects", json={"name": "Elsewhere"}).json()["id"]
    try:
        assert "lazy expansion" not in {c["key"] for c in client.get(f"/api/concepts/mine?project={other}").json()["concepts"]}
    finally:
        client.delete(f"/api/projects/{other}")


def test_a_concept_is_found_by_name(client, noted):
    found = client.get("/api/concepts/mine?q=lazy&light=true").json()["concepts"]
    assert [c["name"] for c in found] == ["Lazy expansion"]
    assert found[0]["notes"]
    assert client.get("/api/concepts/mine?q=nothing-like-it&light=true").json()["concepts"] == []
