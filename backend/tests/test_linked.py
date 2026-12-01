"""Linked notes: one idea, tied to every passage it turns up in.

A linked note is a thought whose anchors land on marks. The reader asks it a
question nothing else in the notebook does — where, exactly, is each passage —
and these are the answers that have to stay right: across papers, after a
mark is deleted, and after undo brings it back.
"""

from __future__ import annotations

import pytest

from backend.models import Paper, Thought


@pytest.fixture(autouse=True)
def _empty_notebook(db):
    """Counts are asserted below, and the suite shares one database."""
    db.query(Thought).delete()
    db.commit()
    yield
    db.query(Thought).delete()
    db.commit()


@pytest.fixture()
def other(db) -> str:
    p = Paper(title="Another Paper", authors=["Other, O."], year=2025)
    db.add(p)
    db.commit()
    return p.id


def _mark(client, paper: str, page: int, y: float, quote: str) -> dict:
    r = client.post(f"/api/papers/{paper}/annotations", json={
        "page": page, "kind": "highlight", "quote": quote,
        "rects": [{"x": 0.1, "y": y, "w": 0.6, "h": 0.012}],
    })
    assert r.status_code == 201, r.text
    return r.json()


def _note(client, title: str, *marks: dict) -> str:
    r = client.post("/api/notebook/thoughts", json={
        "title": title, "kind": "synthesis",
        "anchors": [{"target_kind": "mark", "target_id": m["id"]} for m in marks],
    })
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _linked(client, paper: str = "") -> list[dict]:
    r = client.get("/api/notebook/linked", params={"paper": paper} if paper else {})
    assert r.status_code == 200, r.text
    return r.json()["notes"]


def test_a_note_brings_every_passage_it_holds_wherever_it_is(client, paper, other):
    late = _mark(client, paper, 8, 0.6, "reward hacking, again")
    early = _mark(client, paper, 2, 0.3, "the agent learns to exploit the grader")
    away = _mark(client, other, 11, 0.5, "specification gaming")
    tid = _note(client, "reward hacking", late, away, early)

    [note] = _linked(client, paper)
    assert (note["id"], note["title"], note["kind"]) == (tid, "reward hacking", "synthesis")
    # The paper asked about first, in reading order; the other one after it,
    # named, so the reader can say where it is without a second request.
    assert [(p["mark_id"], p["page"], p["y"]) for p in note["passages"]] == [
        (early["id"], 2, 0.3), (late["id"], 8, 0.6), (away["id"], 11, 0.5)]
    assert [p["paper_title"] for p in note["passages"]] == [
        "A Test Paper", "A Test Paper", "Another Paper"]
    assert all(p["alive"] for p in note["passages"])
    assert note["passages"][0]["quote"] == "the agent learns to exploit the grader"


def test_a_note_that_holds_nothing_here_is_offered_but_not_listed(client, paper, other):
    _note(client, "only elsewhere", _mark(client, other, 0, 0.1, "not in this paper"))
    assert _linked(client, paper) == []
    # From anywhere it is on offer, which is how a note reaches a new paper.
    assert [n["title"] for n in _linked(client)] == ["only elsewhere"]


def test_a_deleted_passage_keeps_its_words_and_undo_brings_it_back(client, paper):
    m = _mark(client, paper, 4, 0.2, "the passage that goes away")
    _note(client, "fragile", m)
    assert client.delete(f"/api/annotations/{m['id']}").status_code == 200

    # Gone from this paper, but not from the note — and still legible there.
    assert _linked(client, paper) == []
    [p] = _linked(client)[0]["passages"]
    assert (p["alive"], p["label"]) == (False, "the passage that goes away")

    # Undo re-creates the mark under its original id; the link was never cut.
    r = client.post(f"/api/papers/{paper}/annotations", json={
        "id": m["id"], "page": 4, "kind": "highlight", "quote": m["quote"], "rects": m["rects"]})
    assert r.status_code == 201, r.text
    [note] = _linked(client, paper)
    assert note["passages"][0]["alive"] is True


def test_linking_a_passage_twice_is_one_link(client, paper):
    m = _mark(client, paper, 1, 0.4, "once is enough")
    tid = _note(client, "twice", m)
    r = client.post(f"/api/notebook/thoughts/{tid}/anchors",
                    json={"target_kind": "mark", "target_id": m["id"]})
    assert r.status_code == 200
    assert len(_linked(client, paper)[0]["passages"]) == 1


def test_the_note_last_linked_into_is_offered_first(client, paper, db):
    older = _note(client, "older", _mark(client, paper, 0, 0.1, "a"))
    newer = _note(client, "newer", _mark(client, paper, 0, 0.2, "b"))
    # Stamps are to the second, so the order is set by hand rather than raced.
    for tid, when in ((older, "2026-01-01T00:00:00+00:00"), (newer, "2026-02-01T00:00:00+00:00")):
        db.get(Thought, tid).updated_at = when
    db.commit()
    assert [n["id"] for n in _linked(client)] == [newer, older]

    r = client.post(f"/api/notebook/thoughts/{older}/anchors",
                    json={"target_kind": "mark", "target_id": _mark(client, paper, 1, 0.5, "c")["id"]})
    assert r.status_code == 201
    assert [n["id"] for n in _linked(client)] == [older, newer]


def test_an_archived_note_is_not_offered(client, paper):
    tid = _note(client, "retired", _mark(client, paper, 0, 0.1, "old news"))
    client.patch(f"/api/notebook/thoughts/{tid}", json={"archived": True})
    assert _linked(client, paper) == []
    assert _linked(client) == []
