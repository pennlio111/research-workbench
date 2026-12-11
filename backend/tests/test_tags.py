"""Tagging, including the race that used to lose it.

Tags are worked in handfuls — pick a run of rows in the library, give them all
the same new tag. That fires one PATCH per paper at the same instant, and the
losers used to come back 500 with their tags dropped.
"""

from __future__ import annotations

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.models import Paper


def _paper(db, title: str) -> str:
    p = Paper(title=title, authors=["Tester, T."], year=2026)
    db.add(p)
    db.commit()
    return p.id


def test_tags_are_set_and_replaced(client, paper):
    r = client.patch(f"/api/papers/{paper}", json={"tags": ["rl", "eval"]})
    assert r.status_code == 200
    assert sorted(r.json()["tags"]) == ["eval", "rl"]

    r = client.patch(f"/api/papers/{paper}", json={"tags": ["eval"]})
    assert r.json()["tags"] == ["eval"]


def test_a_shared_tag_is_one_row_not_two(client, db):
    a, b = _paper(db, "First"), _paper(db, "Second")
    client.patch(f"/api/papers/{a}", json={"tags": ["shared-topic"]})
    client.patch(f"/api/papers/{b}", json={"tags": ["shared-topic"]})

    for pid in (a, b):
        assert client.get(f"/api/papers/{pid}").json()["tags"] == ["shared-topic"]
    names = [t["name"] for t in client.get("/api/papers/tags").json()]
    assert names.count("shared-topic") == 1


def test_the_second_paper_to_claim_a_new_tag_still_gets_it(client, db, monkeypatch):
    """Two PATCHes inventing the same tag at once: one commits first, the other
    hits UNIQUE. It used to 500 and drop the tag. Now it tries again and, on
    the second look, simply finds the tag the winner made."""
    pid = _paper(db, "The loser of the race")
    state = {"failed": False}
    real_commit = Session.commit

    def flaky_commit(self, *a, **kw):
        if not state["failed"]:
            state["failed"] = True
            raise IntegrityError(
                "INSERT INTO tags", {}, Exception("UNIQUE constraint failed: tags.name")
            )
        return real_commit(self, *a, **kw)

    monkeypatch.setattr(Session, "commit", flaky_commit)
    r = client.patch(f"/api/papers/{pid}", json={"tags": ["contested"]})
    monkeypatch.undo()

    assert state["failed"], "the race should have been provoked"
    assert r.status_code == 200
    assert r.json()["tags"] == ["contested"]


def test_a_paper_still_needs_a_title(client, paper):
    assert client.patch(f"/api/papers/{paper}", json={"title": "   "}).status_code == 400


def test_case_is_resolved_to_one_stored_spelling(client, db):
    a, b = _paper(db, "First"), _paper(db, "Second")
    client.patch(f"/api/papers/{a}", json={"tags": ["Widget"]})
    client.patch(f"/api/papers/{b}", json={"tags": ["widget"]})

    for pid in (a, b):
        assert client.get(f"/api/papers/{pid}").json()["tags"] == ["Widget"]
    names = [t["name"] for t in client.get("/api/papers/tags").json()]
    assert names.count("Widget") == 1
    assert names.count("widget") == 0


def test_blanks_and_case_duplicates_collapse(client, db):
    pid = _paper(db, "Case-insensitive list")
    client.patch(f"/api/papers/{pid}", json={"tags": ["x", "X", " "]})
    assert client.get(f"/api/papers/{pid}").json()["tags"] == ["x"]
