"""Reads nobody asked for wait for DeepSeek's off-peak hours; asking lets them go.

Peak is 01–04 and 06–10 UTC on weekdays, at twice the price. An import of
thirty papers at 07:00 UTC should not pay double for reads that nobody is
waiting on — but a paper you open and ask about should not wait for 10:00.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from backend.db import SessionLocal
from backend.models import Job
from backend.services import jobs


def _utc(*a) -> datetime:
    return datetime(*a, tzinfo=timezone.utc)


def test_peak_windows():
    # Wednesday 2026-10-28
    assert jobs.offpeak_from(_utc(2026, 10, 28, 0, 59)) is None
    assert jobs.offpeak_from(_utc(2026, 10, 28, 1, 0)) == _utc(2026, 10, 28, 4)
    assert jobs.offpeak_from(_utc(2026, 10, 28, 4, 0)) is None
    assert jobs.offpeak_from(_utc(2026, 10, 28, 9, 30)) == _utc(2026, 10, 28, 10)
    assert jobs.offpeak_from(_utc(2026, 10, 28, 10, 0)) is None
    # Saturday 2026-10-31: all day off-peak
    assert jobs.offpeak_from(_utc(2026, 10, 31, 7, 0)) is None


@pytest.fixture()
def peak(monkeypatch):
    """It is peak hour, the provider is DeepSeek, and nothing actually runs."""
    ran: list[str] = []
    monkeypatch.setattr(jobs, "offpeak_from", lambda now=None: _utc(2099, 1, 1, 10))
    monkeypatch.setattr(jobs, "_peak_priced", lambda kind, payload: True)
    monkeypatch.setattr(jobs, "pool", lambda kind="": type("P", (), {"submit": lambda self, fn, jid: ran.append(jid)})())
    return ran


def _job(jid: str) -> Job:
    db = SessionLocal()
    try:
        return db.get(Job, jid)
    finally:
        db.close()


def test_automatic_read_is_held_and_an_ask_releases_it(peak):
    held = jobs.enqueue("guide", {"paper_id": "p1"}, coalesce_key="guide:p1-test", offpeak=True)
    assert held is not None and held.run_after.startswith("2099-01-01T10")
    assert peak == []

    # A second automatic request is the same work: dropped.
    assert jobs.enqueue("guide", {"paper_id": "p1"}, coalesce_key="guide:p1-test", offpeak=True) is None

    # Asking for it is not: the held job goes now, with the request as made.
    now = jobs.enqueue("guide", {"paper_id": "p1", "model": "m"}, coalesce_key="guide:p1-test")
    assert now is not None and now.id == held.id
    assert peak == [held.id]
    j = _job(held.id)
    assert j.run_after == "" and j.payload["model"] == "m"


def test_release_lets_go_only_what_is_due(peak):
    due = jobs.enqueue("guide", {"paper_id": "p2"}, coalesce_key="guide:p2-test", offpeak=True)
    later = jobs.enqueue("guide", {"paper_id": "p3"}, coalesce_key="guide:p3-test", offpeak=True)
    db = SessionLocal()
    db.get(Job, due.id).run_after = "2000-01-01T00:00:00+00:00"
    db.commit()
    db.close()

    assert jobs.release_held() == 1
    assert peak == [due.id]
    assert _job(due.id).run_after == "" and _job(later.id).run_after != ""
    assert jobs.release_held() == 0  # claimed once, not twice


def test_spend_counts_cached_input_and_offpeak_hours():
    from backend.services import usage

    peak, night = _utc(2026, 10, 28, 7), _utc(2026, 10, 28, 20)
    # 1M in (all fresh) + 1M out at peak: the headline rates.
    assert usage.estimate_cost("deepseek-flash", 1_000_000, 1_000_000, False, at=peak) == pytest.approx(1.50)
    # Same call off-peak: half.
    assert usage.estimate_cost("deepseek-flash", 1_000_000, 1_000_000, False, at=night) == pytest.approx(0.75)
    # 900k of the 1M input served from cache: 0.1M fresh, 0.9M at the cached rate.
    assert usage.estimate_cost("deepseek-flash", 1_000_000, 0, False, cached_tokens=900_000, at=peak) \
        == pytest.approx(0.03 + 0.9 * 0.006)
    # A model with no cached or off-peak rate is charged as before.
    assert usage.estimate_cost("gpt-4o", 1_000_000, 0, False, cached_tokens=500_000, at=night) == pytest.approx(2.50)
    # Each provider's name for the cached part.
    assert usage.cached_tokens({"prompt_cache_hit_tokens": 7}) == 7
    assert usage.cached_tokens({"prompt_tokens_details": {"cached_tokens": 5}}) == 5
    assert usage.cached_tokens({"cache_read_input_tokens": 3}) == 3


def test_spend_is_priced_at_the_time_of_the_call():
    # No `at`: the clock is read, which is the path every real call takes.
    from backend.services import usage

    assert usage.estimate_cost("deepseek-flash", 1_000_000, 0, False) in (pytest.approx(0.30), pytest.approx(0.15))
