"""Retrying a failed job runs it once."""

from __future__ import annotations

import pytest

from backend.models import Job
from backend.services import jobs


@pytest.fixture()
def handed(monkeypatch):
    """What the pool was given, instead of running it."""
    out = []

    class Pool:
        def submit(self, fn, job_id):
            out.append(job_id)

    monkeypatch.setattr(jobs, "pool", lambda kind="": Pool())
    return out


def failed(db, **kw):
    j = Job(**({"kind": "guide", "label": "read", "status": "error", "detail": "broke", "payload": {"paper_id": "p"},
                "coalesce_key": "guide:p"} | kw))
    db.add(j)
    db.commit()
    return j


def test_pressing_it_many_times_runs_it_once(client, db, handed):
    j = failed(db)
    before = db.query(Job).count()
    said = [client.post(f"/api/jobs/{j.id}/retry").json()["queued"] for _ in range(3)]
    assert said == [True, False, False]
    assert handed == [j.id]
    db.expire_all()
    assert db.query(Job).count() == before
    assert (j.status, j.detail, j.payload, j.coalesce_key) == ("queued", "", {"paper_id": "p"}, "guide:p")
    db.delete(j)
    db.commit()


def test_it_does_not_run_beside_the_same_work(client, db, handed):
    j = failed(db)
    other = failed(db, status="running", detail="")
    assert client.post(f"/api/jobs/{j.id}/retry").json() == {"queued": False}
    assert handed == []
    db.expire_all()
    assert j.status == "error"
    for x in (j, other):
        db.delete(x)
    db.commit()


@pytest.mark.parametrize("status", ["done", "running", "queued", "skipped"])
def test_only_a_failure_is_retried(client, db, handed, status):
    j = failed(db, status=status, coalesce_key="")
    assert client.post(f"/api/jobs/{j.id}/retry").json() == {"queued": False}
    assert handed == []
    db.delete(j)
    db.commit()


def test_a_job_that_is_not_there(client):
    assert client.post("/api/jobs/nope/retry").status_code == 404
