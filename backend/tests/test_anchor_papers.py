"""Anchor papers: ones you know well, used to explain a new paper by analogy."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Paper
from backend.services import anchors


def _papers(*titles: str, anchor: bool = False) -> list[str]:
    db = SessionLocal()
    try:
        ps = [Paper(title=t, abstract=f"{t} abstract about agents", anchor=int(anchor)) for t in titles]
        db.add_all(ps)
        db.commit()
        return [p.id for p in ps]
    finally:
        db.close()


def test_mark_filter_and_count(client):
    ids = _papers("Anchor-mark one", "Anchor-mark two")
    r = client.post("/api/papers/anchor", json={"paper_ids": ids, "anchor": True}).json()
    assert r["changed"] == 2
    listed = client.get("/api/papers", params={"anchor": True, "q": "Anchor-mark"}).json()
    rows = listed["papers"] if isinstance(listed, dict) else listed
    assert {p["id"] for p in rows} == set(ids) and all(p["anchor"] for p in rows)
    assert client.get("/api/health").json()["counts"]["anchors"] >= 2
    client.post("/api/papers/anchor", json={"paper_ids": ids, "anchor": False})


def test_compare_picks_at_most_three_and_writes_the_view(monkeypatch):
    anchor_ids = _papers("Known A", "Known B", "Known C", "Known D", anchor=True)
    [new_id] = _papers("The new one")

    seen = {}

    def fake(prompt, **kw):
        seen["prompt"] = prompt
        n = prompt.count("ANCHOR ")
        return ({
            "anchors": [{"relation": "variant of", "bridge": f"If you know {i}, this is it but…",
                         "same": "s", "differs": "d"} for i in range(n)],
            "axes": [{"axis": "learning signal", "new": "words", "anchors": ["x"] * n}],
            "takeaway": "carry the loop over",
        }, type("R", (), {"model": "m"})())

    monkeypatch.setattr(anchors, "complete_json", fake)
    db = SessionLocal()
    try:
        paper = db.get(Paper, new_id)
        view = anchors.compare(db, paper)
        assert len(view["anchors"]) == 3 and {r["paper_id"] for r in view["anchors"]} <= set(anchor_ids)
        assert view["axes"][0]["anchors"] == ["x", "x", "x"]
        assert db.get(Paper, new_id).meta["guide"]["anchor_view"]["takeaway"] == "carry the loop over"
        assert "The new one" in seen["prompt"]
        # An anchor is never compared with itself.
        assert all(a.id != anchor_ids[0] for a, _near in anchors.pick(db, db.get(Paper, anchor_ids[0])))
    finally:
        db.query(Paper).filter(Paper.id.in_(anchor_ids)).update({"anchor": 0}, synchronize_session=False)
        db.commit()
        db.close()


def test_no_anchors_means_no_call(monkeypatch):
    [pid] = _papers("Lonely paper")
    monkeypatch.setattr(anchors, "complete_json", lambda *a, **k: (_ for _ in ()).throw(AssertionError("called")))
    db = SessionLocal()
    try:
        db.query(Paper).update({"anchor": 0}, synchronize_session=False)
        db.commit()
        assert anchors.compare(db, db.get(Paper, pid)) is None
    finally:
        db.close()


def test_far_anchors_are_still_used_and_flagged(monkeypatch):
    far_ids = _papers("Quantum crystallography of ice", "Medieval tax ledgers", anchor=True)
    [new_id] = _papers("A paper about something else entirely")
    seen = {}

    def fake(prompt, **kw):
        seen["prompt"] = prompt
        return ({"anchors": [{"relation": "alternative to", "bridge": "b", "same": "little", "differs": "d"}] * 3,
                 "axes": [], "takeaway": "t"}, type("R", (), {"model": "m"})())

    monkeypatch.setattr(anchors, "complete_json", fake)
    db = SessionLocal()
    try:
        db.query(Paper).filter(Paper.id.notin_(far_ids)).update({"anchor": 0}, synchronize_session=False)
        db.commit()
        view = anchors.compare(db, db.get(Paper, new_id))
        assert {r["paper_id"] for r in view["anchors"]} == set(far_ids)
        assert all(not r["near"] for r in view["anchors"])
        assert "not close to the new paper" in seen["prompt"]
    finally:
        db.query(Paper).filter(Paper.id.in_(far_ids)).update({"anchor": 0}, synchronize_session=False)
        db.commit()
        db.close()
