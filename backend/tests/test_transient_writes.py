"""The retry layer, and the three lost races it exists to settle.

Each of these reproduces something the running workbench actually logged:
a highlight lost to "database is locked", a tag lost to a UNIQUE violation
when several papers were tagged at once, and a mark edited a moment after it
was deleted.
"""

from __future__ import annotations

import json

import pytest
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm.exc import StaleDataError

from backend.db import is_transient, transient_kind
from backend.main import RetryTransientWrites


def _locked() -> OperationalError:
    return OperationalError("INSERT ...", {}, Exception("database is locked"))


def _dup() -> IntegrityError:
    return IntegrityError("INSERT ...", {}, Exception("UNIQUE constraint failed: tags.name"))


# --------------------------------------------------------------------------
# which failures count as a lost race
# --------------------------------------------------------------------------

def test_recognises_the_three_lost_races():
    assert is_transient(_locked())
    assert is_transient(_dup())
    assert is_transient(StaleDataError("0 rows matched"))


def test_leaves_real_errors_alone():
    assert not is_transient(ValueError("a real bug"))
    assert not is_transient(OperationalError("x", {}, Exception("no such column: nope")))
    assert not is_transient(IntegrityError("x", {}, Exception("NOT NULL constraint failed")))


def test_names_the_kind():
    assert transient_kind(_locked()) == "locked"
    assert transient_kind(_dup()) == "conflict"
    assert transient_kind(StaleDataError("x")) == "stale"


# --------------------------------------------------------------------------
# the middleware itself, driven over a stub app
# --------------------------------------------------------------------------

class Flaky:
    """An ASGI app that fails `fails` times before answering, echoing the body
    it was given so a replayed request can be checked for fidelity."""

    def __init__(self, exc, fails: int):
        self.exc, self.fails, self.calls = exc, fails, 0
        self.bodies: list[bytes] = []

    async def __call__(self, scope, receive, send):
        self.calls += 1
        body = b""
        while True:
            m = await receive()
            body += m.get("body", b"")
            if not m.get("more_body"):
                break
        self.bodies.append(body)
        if self.calls <= self.fails:
            raise self.exc() if callable(self.exc) else self.exc
        await JSONResponse({"ok": True, "saw": body.decode()})(scope, receive, send)


def _client(app) -> TestClient:
    return TestClient(RetryTransientWrites(app), raise_server_exceptions=False)


def test_a_write_that_lost_the_race_is_simply_done_again():
    flaky = Flaky(_locked, fails=2)
    r = _client(flaky).post("/api/papers/p1/annotations", json={"page": 3})
    assert r.status_code == 200
    assert flaky.calls == 3, "should have retried until it won"


def test_the_retry_is_given_the_same_body():
    flaky = Flaky(_locked, fails=1)
    r = _client(flaky).post("/x", json={"quote": "the same words"})
    assert r.status_code == 200
    assert flaky.bodies[0] == flaky.bodies[1], "replay must be byte-identical"
    assert json.loads(flaky.bodies[1])["quote"] == "the same words"


def test_a_duplicate_tag_resolves_on_the_second_try():
    flaky = Flaky(_dup, fails=1)
    assert _client(flaky).patch("/api/papers/p1", json={"tags": ["rl"]}).status_code == 200
    assert flaky.calls == 2


def test_reads_are_never_replayed():
    flaky = Flaky(_locked, fails=1)
    r = _client(flaky).get("/api/papers")
    assert r.status_code == 500
    assert flaky.calls == 1, "a GET has nothing to lose and must not be repeated"


def test_a_real_bug_is_not_retried_or_swallowed():
    flaky = Flaky(lambda: ValueError("a real bug"), fails=99)
    r = _client(flaky).post("/x", json={})
    assert r.status_code == 500
    assert flaky.calls == 1


@pytest.mark.parametrize(
    "exc, status, says",
    [
        (_locked, 503, "busy"),
        (_dup, 409, "created that first"),
        (lambda: StaleDataError("0 rows"), 404, "removed while you were editing"),
    ],
)
def test_when_it_really_cannot_win_it_says_so_plainly(exc, status, says):
    flaky = Flaky(exc, fails=99)
    r = _client(flaky).post("/x", json={})
    assert r.status_code == status
    detail = r.json()["detail"]
    assert says in detail
    # The one thing the person holding the mouse needs to know.
    assert "nothing was saved" in detail


def test_it_does_not_try_to_take_back_a_response_already_sent():
    """If the failure lands after the first byte is out, the request is over."""

    class LateFailure:
        calls = 0

        async def __call__(self, scope, receive, send):
            LateFailure.calls += 1
            await send({"type": "http.response.start", "status": 200, "headers": []})
            raise _locked()

    r = _client(LateFailure()).post("/x", json={})
    assert LateFailure.calls == 1
    assert r.status_code == 200


# --------------------------------------------------------------------------
# what must never be buffered
# --------------------------------------------------------------------------

def test_an_upload_is_streamed_not_replayed():
    """A PDF is megabytes. Buffering it here to make it replayable would undo
    the spooling that keeps it off the heap, and the write it ends in is a
    single insert that races with nothing."""
    flaky = Flaky(_locked, fails=1)
    r = TestClient(RetryTransientWrites(flaky), raise_server_exceptions=False).post(
        "/api/papers/upload", files={"file": ("p.pdf", b"%PDF-1.4 ...", "application/pdf")}
    )
    assert r.status_code == 500
    assert flaky.calls == 1


def test_a_body_too_big_to_hold_is_handed_straight_through():
    flaky = Flaky(_locked, fails=1)
    big = b"x" * (RetryTransientWrites.MAX_REPLAYABLE + 1024)
    r = TestClient(RetryTransientWrites(flaky), raise_server_exceptions=False).post(
        "/x", content=big, headers={"Content-Type": "application/octet-stream"}
    )
    assert r.status_code == 500
    assert flaky.calls == 1
    assert flaky.bodies[0] == big, "it must still arrive whole"


def test_an_ordinary_json_write_is_still_replayable():
    flaky = Flaky(_locked, fails=1)
    r = _client(flaky).post("/api/papers/p1/annotations", json={"page": 2})
    assert r.status_code == 200
    assert flaky.calls == 2


# --------------------------------------------------------------------------
# a streamed batch, which the middleware cannot retry
# --------------------------------------------------------------------------

class _Session:
    def __init__(self) -> None:
        self.commits = 0
        self.rollbacks = 0

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1


def test_a_batch_write_that_loses_the_race_is_tried_again(monkeypatch):
    """Pre-capture lost paper 16 of a batch to "database is locked": a parse
    queued by an earlier paper committed underneath the batch's session."""
    from backend.api import papers

    monkeypatch.setattr(papers.time, "sleep", lambda s: None)
    db = _Session()
    tries = []

    def write():
        tries.append(1)
        if len(tries) < 3:
            raise _locked()
        return "saved"

    assert papers._write_retrying(db, write) == "saved"
    assert (len(tries), db.rollbacks, db.commits) == (3, 2, 1)


def test_a_batch_write_that_is_really_broken_is_not_retried(monkeypatch):
    from backend.api import papers

    monkeypatch.setattr(papers.time, "sleep", lambda s: None)
    db = _Session()
    tries = []

    def write():
        tries.append(1)
        raise ValueError("a real bug")

    with pytest.raises(ValueError):
        papers._write_retrying(db, write)
    assert len(tries) == 1 and db.rollbacks == 1
