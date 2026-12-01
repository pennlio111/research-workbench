"""Marks, end to end, over the real app and a throwaway database.

The reader saves highlights constantly and in the background, so these paths
are the ones where a lost write costs the most: what disappears is something
the person had just finished drawing.
"""

from __future__ import annotations

from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from backend.models import Annotation, Paper
from backend.services.guide import _marks_context

MARK = {"page": 1, "kind": "highlight", "quote": "a sentence worth keeping"}
FLAG = {"page": 11, "kind": "bookmark", "rects": [{"x": 0, "y": 0.42, "w": 0.026, "h": 0.016}]}


def test_a_mark_survives_the_round_trip(client, paper):
    r = client.post(f"/api/papers/{paper}/annotations", json=MARK)
    assert r.status_code == 201
    aid = r.json()["id"]

    assert [a["id"] for a in client.get(f"/api/papers/{paper}/annotations").json()] == [aid]

    r = client.patch(f"/api/annotations/{aid}", json={"comment": "why it matters"})
    assert r.status_code == 200
    assert r.json()["comment"] == "why it matters"

    assert client.delete(f"/api/annotations/{aid}").status_code == 200
    assert client.get(f"/api/papers/{paper}/annotations").json() == []


def test_reading_a_paper_moves_it_out_of_unread(client, paper):
    assert client.get(f"/api/papers/{paper}").json()["status"] == "unread"
    client.post(f"/api/papers/{paper}/annotations", json=MARK)
    assert client.get(f"/api/papers/{paper}").json()["status"] == "reading"


def test_editing_a_mark_that_is_already_gone_says_so(client, paper):
    """The reader's debounced save can land just after a delete. That used to
    come back a 500; it is a plain 404, and the message is for a person."""
    aid = client.post(f"/api/papers/{paper}/annotations", json=MARK).json()["id"]
    client.delete(f"/api/annotations/{aid}")

    r = client.patch(f"/api/annotations/{aid}", json={"comment": "too late"})
    assert r.status_code == 404
    assert client.delete(f"/api/annotations/{aid}").status_code == 404


def test_an_unknown_kind_is_refused(client, paper):
    r = client.post(f"/api/papers/{paper}/annotations", json={**MARK, "kind": "scribble"})
    assert r.status_code == 400


def test_a_bookmark_is_a_mark_like_any_other(client, paper):
    """A bookmark needed no schema — a flag's rect and an optional name — so it
    is set, named and taken away on the same paths as a highlight."""
    r = client.post(f"/api/papers/{paper}/annotations", json=FLAG)
    assert r.status_code == 201
    made = r.json()
    assert (made["kind"], made["page"], made["rects"][0]["y"]) == ("bookmark", 11, 0.42)

    r = client.patch(f"/api/annotations/{made['id']}", json={"comment": "the ablation table"})
    assert r.json()["comment"] == "the ablation table"

    assert client.delete(f"/api/annotations/{made['id']}").status_code == 200
    assert client.get(f"/api/papers/{paper}/annotations").json() == []


def test_the_model_is_told_a_bookmark_is_a_place_not_a_note(paper, db):
    """A bookmark's words name a place. Handed on as "their note" they would
    read as an opinion about a passage the model has no quote of."""
    db.add(Annotation(paper_id=paper, page=4, kind="bookmark", comment="ablations",
                      rects=[{"x": 0, "y": 0.3, "w": 0.026, "h": 0.016}]))
    db.add(Annotation(paper_id=paper, page=6, kind="bookmark",
                      rects=[{"x": 0, "y": 0.5, "w": 0.026, "h": 0.016}]))
    db.commit()

    lines = _marks_context(db, db.get(Paper, paper)).splitlines()
    assert lines == ["(p5) bookmarked: ablations", "(p7) bookmarked"]


def test_a_highlight_is_not_lost_when_the_write_loses_a_race(client, paper, monkeypatch):
    """The bug this whole layer exists for.

    A background parse commits between the request's read and its write, and
    SQLite refuses the upgrade outright. Before, the mark was gone and the
    reader got a red toast. Now the request is simply done again.
    """
    state = {"failures": 0}
    real_commit = Session.commit

    def flaky_commit(self, *a, **kw):
        if state["failures"] < 2:
            state["failures"] += 1
            raise OperationalError("INSERT ...", {}, Exception("database is locked"))
        return real_commit(self, *a, **kw)

    monkeypatch.setattr(Session, "commit", flaky_commit)
    r = client.post(f"/api/papers/{paper}/annotations", json=MARK)
    monkeypatch.undo()

    assert r.status_code == 201, "the mark should have been saved on a later attempt"
    assert state["failures"] == 2, "it should have taken the two failures on the chin"

    # Exactly one mark: a retried write must not leave a duplicate behind.
    marks = client.get(f"/api/papers/{paper}/annotations").json()
    assert len(marks) == 1
    assert marks[0]["quote"] == MARK["quote"]
