"""A paper's standing: venue, labs, citations, notable authors — offline."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Paper
from backend.services import standing


def _paper(**kw) -> str:
    db = SessionLocal()
    try:
        p = Paper(title=kw.pop("title", "A paper about standing"), **kw)
        db.add(p)
        db.commit()
        return p.id
    finally:
        db.close()


def test_nothing_known_is_none():
    db = SessionLocal()
    try:
        assert standing.summary(db.get(Paper, _paper())) is None
    finally:
        db.close()


def test_venue_alone_counts_before_any_lookup():
    db = SessionLocal()
    try:
        s = standing.summary(db.get(Paper, _paper(venue="Advances in Neural Information Processing Systems")))
        assert s["venue"] == "NeurIPS" and s["parts"]["venue"] == 3.0 and not s["found"]
    finally:
        db.close()


def test_summary_reads_the_stored_record():
    rec = {
        "fetched_at": standing._now(), "found": True, "citations": 1200,
        "venues": ["arXiv", "International Conference on Learning Representations"],
        "institutions": [],
        "authors": [
            {"name": "A. Famous", "h_index": 80, "cited": 90000, "institutions": ["OpenAI (United States)"]},
            {"name": "B. Student", "h_index": 3, "cited": 40, "institutions": ["Stanford University"]},
        ],
    }
    db = SessionLocal()
    try:
        p = db.get(Paper, _paper(meta={"standing": rec}))
        s = standing.summary(p)
        assert s["venue"] == "ICLR"
        # No affiliations on the paper's record: read off the authors', and say so.
        assert s["labs"] == ["OpenAI", "Stanford"] and s["labs_via"] == "authors"
        assert [a["name"] for a in s["notable"]] == ["A. Famous"]
        assert s["citations"] == 1200 and s["tier"] == "strong"
        assert not standing.stale(p)
    finally:
        db.close()


def test_endpoint_looks_up_once_then_serves_the_record(client, monkeypatch):
    calls = []

    def fake_fetch(paper):
        calls.append(paper.id)
        return {"fetched_at": standing._now(), "found": True, "citations": 60, "venues": [],
                "institutions": ["Google DeepMind"], "authors": []}

    monkeypatch.setattr(standing, "fetch", fake_fetch)
    pid = _paper()
    r = client.get(f"/api/papers/{pid}/standing").json()
    assert r["error"] == "" and r["standing"]["labs"] == ["Google DeepMind"]
    assert r["standing"]["labs_via"] == "paper"
    client.get(f"/api/papers/{pid}/standing")
    assert calls == [pid]  # fresh: not asked again
    assert client.get(f"/api/papers/{pid}").json()["standing"]["citations"] == 60


def test_quota_is_reported_not_raised(client, monkeypatch):
    def out_of_quota(paper):
        raise standing.metadata.ResolveError("OpenAlex HTTP 429")

    monkeypatch.setattr(standing, "fetch", out_of_quota)
    r = client.get(f"/api/papers/{_paper()}/standing").json()
    assert "quota" in r["error"] and r["standing"] is None
