"""The discover feed: your verdicts steer it, a find is brought once, and your
call on it sticks."""

from __future__ import annotations

from types import SimpleNamespace

from backend.db import SessionLocal
from backend.models import FeedItem, Project
from backend.services import discover, llm, precapture, whatsnew


def test_take_score_reads_a_verdict_as_the_app_does():
    body = "\n".join([
        "Verdict — A paper",
        "- [@Claim: one](#/paper/p?mark=a) → ✓ holds",
        "- [@Claim: two](#/paper/p?mark=b) → ✗ doesn’t hold",
        "- [@Challenge: three](#/paper/p?mark=c) → ◐ partly",
        "- [@Challenge: four](#/paper/p?mark=d) → ✓ survives",
        "- [@Compare: five](#/paper/p?mark=e) → vs [B](#/paper/q)",
        "- [@Claim: six](#/paper/p?mark=f) → holds? ✓ — the numbers check out",
        "- [@Claim: seven](#/paper/p?mark=g) → not judged yet",
    ])
    # held 3 (one, four, six), partly 1 (three), failed 1 (two): 5 judged
    assert discover.take_score(body) == round(5 * (3 + 0.5) / 5, 1)
    assert discover.take_score("Verdict — nothing judged\n\n**Notes**\n+ nice") is None


def _cand(title: str, *, venue: str = "NeurIPS", year: int = 2026, abstract: str = "") -> dict:
    return {"title": title, "venue": venue, "year": year, "abstract": abstract, "authors": ["A. Author"],
            "citation_count": 3, "url": "", "doi": "", "arxiv_id": "",
            "meta": {"publication_date": f"{year}-10-01", "institutions": []}}


def test_a_run_keeps_finds_once_and_a_dismissal_sticks(client, monkeypatch):
    pid = client.post("/api/projects", json={"name": "Feed test", "key": "feedtest",
                                             "description": "curriculum learning for reasoning models"}).json()["id"]
    from backend.models import Paper, ProjectPaper
    db0 = SessionLocal()
    paper = Paper(title="Adaptive curriculum for reasoning", abstract="curriculum difficulty schedule for reasoning")
    db0.add(paper)
    db0.flush()
    db0.add(ProjectPaper(project_id=pid, paper_id=paper.id))
    db0.commit()
    db0.close()

    cands = [
        _cand("Curriculum schedules that track difficulty", abstract="curriculum difficulty reasoning schedule"),
        _cand("A vision transformer for satellites", abstract="satellite imagery transformers"),
    ]
    monkeypatch.setattr(precapture, "_plan", lambda topic: (["curriculum"], [], "planner"))
    monkeypatch.setattr(whatsnew, "_gather", lambda queries, since: [dict(c) for c in cands])
    monkeypatch.setattr(whatsnew, "_screen", lambda topic, cs: ([(i, "on topic") for i, _ in enumerate(cs)], "screen"))

    def fake_json(prompt, **kw):
        return ({"notes": [{"n": 0, "comment": "Directly extends your best paper.", "read": "must"},
                           {"n": 1, "comment": "Off topic.", "read": "skim"}]},
                SimpleNamespace(model="commenter"))
    monkeypatch.setattr(llm, "complete_json", fake_json)

    db = SessionLocal()
    try:
        out = discover.run(db, pid)
        assert out["found"] == 2
        items = {i.title: i for i in db.query(FeedItem).filter(FeedItem.project_id == pid)}
        near = items["Curriculum schedules that track difficulty"]
        far = items["A vision transformer for satellites"]
        # Closer to the paper you have in it: it ranks higher, and says why.
        assert near.score["like_yours"] > far.score["like_yours"]
        assert near.comment.startswith("Directly extends") and near.signals["read"] == "must"
        assert near.stage == "new" and (db.get(Project, pid).meta or {}).get("discover", {}).get("at")

        # Dismiss one; the next run brings neither back.
        r = client.patch(f"/api/discover/items/{far.id}", json={"stage": "dismissed"})
        assert r.status_code == 200 and r.json()["stage"] == "dismissed"
        again = discover.run(db, pid)
        assert again["found"] == 0
        assert db.query(FeedItem).filter(FeedItem.project_id == pid).count() == 2
    finally:
        db.close()

    feed = client.get("/api/discover", params={"project": pid}).json()["projects"][0]
    assert feed["counts"]["new"] == 1 and feed["counts"]["dismissed"] == 1
    assert client.patch(f"/api/discover/items/{near.id}", json={"stage": "nonsense"}).status_code == 400


def test_the_week_queues_only_what_is_due(monkeypatch):
    from datetime import datetime, timedelta, timezone

    from backend.services import jobs

    queued: list[str] = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: queued.append(payload["project_id"]) or object())
    db = SessionLocal()
    try:
        eligible = discover._eligible(db)
        if not eligible:
            return
        recent = eligible[0]
        recent.meta = {**(recent.meta or {}), "discover": {"at": datetime.now(timezone.utc).isoformat()}}
        for other in eligible[1:]:
            other.meta = {**(other.meta or {}), "discover": {
                "at": (datetime.now(timezone.utc) - timedelta(days=8)).isoformat()}}
        db.commit()
    finally:
        db.close()
    discover.tick()
    assert recent.id not in queued
