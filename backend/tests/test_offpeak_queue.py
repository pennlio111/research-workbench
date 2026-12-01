"""Off-peak, past the automatic holds: holidays, holds you choose, the batch
notice, run-now and cancel, and the sweep that finds what is behind."""

from __future__ import annotations

import pytest

from backend.db import SessionLocal
from backend.models import Job, Notice, Paper
from backend.services import jobs, sweep, usage

from .test_offpeak import _job, _utc, peak  # noqa: F401  (fixture)


def test_a_chinese_holiday_is_offpeak_all_day(monkeypatch):
    monkeypatch.setattr(usage, "holidays", lambda: {"2026-10-01"})
    # 02:00 UTC on Thursday 2026-10-01 is 10:00 in Beijing, on the holiday.
    assert usage.offpeak_from(_utc(2026, 10, 1, 2)) is None
    assert usage.offpeak_from(_utc(2026, 10, 2, 2)) == _utc(2026, 10, 2, 4)


def test_a_hold_you_chose_outlasts_switching_holding_off(peak, monkeypatch, client):
    mine = jobs.enqueue("translate_pdf", {"paper_id": "q1"}, coalesce_key="translate:q1-test", offpeak="asked")
    auto = jobs.enqueue("guide", {"paper_id": "q2"}, coalesce_key="guide:q2-test", offpeak=True)
    assert mine.run_after and auto.run_after
    monkeypatch.setattr(jobs, "automation", lambda: {"offpeak_only": False})
    jobs.release_held()
    assert auto.id in peak and mine.id not in peak
    assert _job(mine.id).payload.get("asked_offpeak")


def test_run_now_and_cancel(peak, client):
    a = jobs.enqueue("guide", {"paper_id": "q3"}, coalesce_key="guide:q3-test", offpeak=True)
    b = jobs.enqueue("guide", {"paper_id": "q4"}, coalesce_key="guide:q4-test", offpeak=True)
    assert jobs.run_now(a.id) and peak == [a.id]
    assert not jobs.run_now(a.id)  # already let go
    assert jobs.cancel_held(b.id) and _job(b.id).status == "skipped"


def test_a_released_batch_leaves_one_notice_when_it_lands(peak, client):
    db = SessionLocal()
    for j in db.query(Job).filter(Job.status == "queued").all():
        j.status = "skipped"  # a clean queue: only this batch is released
    db.commit()
    a = jobs.enqueue("guide", {"paper_id": "q5"}, coalesce_key="guide:q5-test", offpeak=True)
    b = jobs.enqueue("guide", {"paper_id": "q6"}, coalesce_key="guide:q6-test", offpeak=True)
    for j in (a, b):
        db.get(Job, j.id).run_after = "2000-01-01T00:00:00+00:00"
    db.commit()
    started = lambda: db.query(Notice).filter(Notice.kind == "offpeak_start").count()  # noqa: E731
    done0 = db.query(Notice).filter(Notice.kind == "offpeak_done").count()
    s0 = started()
    assert jobs.release_held() == 2
    assert started() == s0 + 1
    done = lambda: db.query(Notice).filter(Notice.kind == "offpeak_done").count() - done0  # noqa: E731
    for i, j in enumerate((a, b)):
        row = db.get(Job, j.id)
        db.refresh(row)
        row.status = "done"
        db.commit()
        jobs._batch_landed(db, row)
        assert done() == i  # nothing after the first; one after the last
    db.close()


def test_the_sweep_never_reads_a_paper_again(client, monkeypatch):
    """A paper is read once: only never-read papers are planned, within the cap."""
    db = SessionLocal()
    read = [Paper(title=f"Paper {c}", pdf_path=f"x/{c}.pdf", meta={"guide": {"beacons": [1]}}) for c in "ABC"]
    fresh = [Paper(title=f"Paper {c}", pdf_path=f"x/{c}.pdf") for c in "DEF"]
    db.add_all(read + fresh)
    db.commit()
    out = sweep.plan(db, {**sweep.DEFAULTS, "unread": True, "maps": False, "index": False, "limit": 1000})
    planned = {r["paper_id"] for r in out["reads"]}
    assert not planned & {p.id for p in read}
    assert {p.id for p in fresh} <= planned
    capped = sweep.plan(db, {**sweep.DEFAULTS, "unread": True, "maps": False, "index": False, "limit": 2})
    assert len(capped["reads"]) == 2 and capped["more"] >= 1
    # Off: nothing about papers at all.
    assert sweep.plan(db, {**sweep.DEFAULTS, "unread": False, "maps": False, "index": False})["reads"] == []
    db.close()


def test_a_parsed_paper_is_not_parsed_again(client, monkeypatch):
    from backend.models import Analysis
    from backend.services import ingest

    db = SessionLocal()
    p = Paper(title="Paper G")
    db.add(p)
    db.commit()
    db.add(Analysis(paper_id=p.id))
    db.commit()
    called = []
    monkeypatch.setattr(ingest, "analyze_paper", lambda *a, **k: called.append(1))
    job = Job(kind="parse_paper", payload={"paper_id": p.id})
    out = jobs._HANDLERS["parse_paper"](db, job, {"paper_id": p.id})
    assert out["skipped"] and called == []
    db.close()


def test_an_automatic_read_of_a_read_paper_is_skipped(client, monkeypatch):
    from backend.services import guide

    db = SessionLocal()
    p = Paper(title="Paper H", pdf_path="x/H.pdf", meta={"guide": {"beacons": [1]}})
    db.add(p)
    db.commit()
    monkeypatch.setattr(guide, "generate", lambda *a, **k: pytest.fail("read again"))
    out = jobs._HANDLERS["guide"](db, Job(kind="guide"), {"paper_id": p.id, "auto": True})
    assert out["skipped"]
    db.close()


def test_core_concepts_are_asked_once_per_paper(client):
    from backend.services import core_concepts

    p = Paper(title="Paper I", abstract="about foo")
    assert core_concepts.needs_core(p)
    p.meta = {"core_tried": "2026-01-01"}
    assert not core_concepts.needs_core(p)
    assert not core_concepts.needs_core(Paper(title="Paper J"))  # nothing to read it from


def test_the_schedule(client, monkeypatch):
    db = SessionLocal()
    monkeypatch.setattr(sweep, "config", lambda: {**sweep.DEFAULTS, "every": "off"})
    assert sweep.next_at(db) is None and not sweep.due(db)
    monkeypatch.setattr(sweep, "config", lambda: {**sweep.DEFAULTS, "every": "weekly"})
    monkeypatch.setattr(usage, "offpeak_from", lambda now=None: None)
    monkeypatch.setattr(sweep, "last", lambda db: None)
    # Never run: not at once, but on the coming Saturday (2026-10-28 is a Wednesday).
    assert not sweep.due(db, _utc(2026, 10, 28, 12))
    assert sweep.next_at(db, now=_utc(2026, 10, 28, 12)) == _utc(2026, 10, 31)
    assert sweep.due(db, _utc(2026, 10, 31, 0, 5))
    db.close()


def test_offpeak_state_endpoint(client):
    r = client.get("/api/offpeak").json()
    assert {"peak", "held", "sweep", "unread"} <= set(r)
    assert r["sweep"]["every"] in sweep.EVERY or r["sweep"]["every"] == "off"
    assert client.get("/api/notices").status_code == 200
