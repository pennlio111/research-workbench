"""A review must finish, fail visibly, or resume — never hang as "running".

The room once died on its first turn with `NameError: name 'disc' is not
defined` and was left marked running, so the browser watching it waited for a
turn that was never coming. These run the whole review against a fake model.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.models import Discussion, Project
from backend.services import discussion as svc
from backend.services.llm import LLMError


class Fake:
    model = "fake"

    def __init__(self, fail_at: set[int] | None = None):
        self.calls = 0
        self.fail_at = fail_at or set()

    def stream(self, messages, **_):
        self.calls += 1
        if self.calls in self.fail_at:
            raise LLMError("connection dropped")
        yield SimpleNamespace(kind="content", text="Verdict: weak\nClaim: x\nWhy: y\nFalsifier: z")

    def chat(self, messages, **_):
        self.calls += 1
        if self.calls in self.fail_at:
            raise LLMError("connection dropped")
        return SimpleNamespace(text=json.dumps({"verdict": "ok", "scorecard": [], "next_actions": []}))


@pytest.fixture()
def room(client, db):
    import uuid

    p = Project(key=f"t-{uuid.uuid4().hex[:8]}", name="t")
    db.add(p)
    db.commit()
    d = Discussion(project_id=p.id, topic="Is it worth it?", paper_ids=[],
                   personas=["theorist", "critic"], axes=["motivation", "goal"], rounds=2)
    db.add(d)
    db.commit()
    return p, d


def _run(db, p, d, fake, monkeypatch):
    monkeypatch.setattr(svc, "get_provider", lambda *a, **k: fake)
    db.refresh(d)  # as the job sees it: freshly loaded, with its turns
    out = list(svc.run(db, d, p))
    db.refresh(d)
    return out


def test_review_runs_to_the_end(db, room, monkeypatch):
    p, d = room
    events = _run(db, p, d, Fake(), monkeypatch)
    assert events[-1]["type"] == "done"
    assert d.status == "done"
    # 2 axis audits + 2 cross-examinations + the chair
    assert len(d.turns) == 5


def test_one_dropped_call_is_retried(db, room, monkeypatch):
    p, d = room
    events = _run(db, p, d, Fake(fail_at={2}), monkeypatch)
    assert events[-1]["type"] == "done"


def test_a_failure_says_why_and_a_retry_resumes(db, room, monkeypatch):
    p, d = room
    # Turn 3 fails twice: the review stops, marked as such, with the reason.
    first = Fake(fail_at={3, 4})
    events = _run(db, p, d, first, monkeypatch)
    assert events[-1]["type"] == "error"
    assert d.status == "error"
    assert "connection dropped" in d.synthesis["error"]
    assert len(d.turns) == 2

    # The retry pays only for what is missing, and numbers it on from there.
    again = Fake()
    events = _run(db, p, d, again, monkeypatch)
    assert d.status == "done"
    assert again.calls == 3  # two turns + the chair
    assert [t.seq for t in d.turns] == [1, 2, 3, 4, 5]


def test_a_review_with_no_job_behind_it_is_settled(db, room):
    from backend.models import Job

    _p, d = room
    d.status = "running"
    db.add(Job(kind="discussion", coalesce_key=f"discussion:{d.id}", status="error",
               detail="NameError: name 'disc' is not defined",
               payload={"discussion_id": d.id}))
    db.commit()
    assert svc.settle(db, d)
    assert d.status == "error"
    assert "NameError" in d.synthesis["error"]
