"""Every job kind runs its own handler."""

from backend.services import jobs


def test_parse_missing_has_its_own_handler():
    assert jobs._HANDLERS["parse_missing"] is jobs._parse_missing
    assert jobs._HANDLERS["guide"] is jobs._guide


def test_parse_missing_queues_only_unparsed(client, monkeypatch):
    from backend.db import SessionLocal
    from backend.models import Analysis, Job, Paper

    db = SessionLocal()
    a, b = Paper(title="Paper A"), Paper(title="Paper B")
    db.add_all([a, b])
    db.flush()
    db.add(Analysis(paper_id=a.id))
    db.commit()
    asked = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, payload, **kw: asked.append(payload["paper_id"]) or True)
    out = jobs._parse_missing(db, Job(kind="parse_missing"), {"limit": 500})
    assert b.id in asked and a.id not in asked and out["queued"] == len(asked)
    db.close()
