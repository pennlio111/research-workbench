"""A job always reports back: no row is left saying "running" with nothing behind it."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy.exc import OperationalError

from backend.models import Job
from backend.services import jobs


def _ago(seconds: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat(timespec="seconds")


@pytest.fixture()
def kind(client):
    name = "test_stranded"
    jobs._HANDLERS[name] = lambda db, job, payload: {"detail": "fine"}
    yield name
    jobs._HANDLERS.pop(name, None)


def row(db, **kw):
    j = Job(**({"kind": "test_stranded", "label": "x", "status": "queued", "payload": {}} | kw))
    db.add(j)
    db.commit()
    return j


def test_a_job_runs_to_done(db, kind):
    j = row(db)
    jobs._run(j.id)
    db.expire_all()
    assert (j.status, j.detail) == ("done", "fine")
    assert j.started_at and j.finished_at


def test_a_locked_database_at_the_last_write_does_not_strand_it(db, kind, monkeypatch):
    j = row(db)
    real = jobs._write
    calls = {"n": 0}

    def flaky(job_id, change, **kw):
        calls["n"] += 1
        if calls["n"] == 2:  # the write that records the outcome, first try
            def locked(job):
                raise OperationalError("UPDATE jobs", {}, Exception("database is locked"))
            try:
                real(job_id, locked, tries=1)
            except OperationalError:
                pass
        return real(job_id, change, **kw)

    monkeypatch.setattr(jobs, "_write", flaky)
    jobs._run(j.id)
    db.expire_all()
    assert j.status == "done"


def test_write_starts_over_on_a_transient_lock(db, kind):
    j = row(db, status="running")
    tries = {"n": 0}

    def change(job):
        tries["n"] += 1
        if tries["n"] == 1:
            raise OperationalError("UPDATE jobs", {}, Exception("database is locked"))
        job.detail = "written"

    assert jobs._write(j.id, change) is not None
    db.expire_all()
    assert (tries["n"], j.detail) == (2, "written")


def test_anything_escaping_the_runner_closes_the_job(db, kind, monkeypatch):
    j = row(db, status="running", started_at=_ago(5))

    def boom(job_id):
        raise RuntimeError("runner broke")

    monkeypatch.setattr(jobs, "_run", boom)
    jobs._inflight.add(j.id)
    jobs._guarded(j.id)
    db.expire_all()
    assert j.status == "error" and "runner broke" in j.detail
    assert j.id not in jobs._inflight


def test_the_reaper_closes_rows_with_no_worker(db, kind):
    lost = row(db, status="running", started_at=_ago(3600))
    never = row(db, status="queued", created_at=_ago(3600))
    live = row(db, status="running", started_at=_ago(3600))
    fresh = row(db, status="queued")
    held = row(db, status="queued", created_at=_ago(3600), run_after="2099-01-01T00:00:00+00:00")
    jobs._inflight.add(live.id)
    try:
        jobs.reap_lost()
    finally:
        jobs._inflight.discard(live.id)
    db.expire_all()
    assert lost.status == "error" and never.status == "error"
    assert "retry" in lost.detail
    assert (live.status, fresh.status, held.status) == ("running", "queued", "queued")
    for x in (lost, never, live, fresh, held):
        db.delete(x)
    db.commit()
