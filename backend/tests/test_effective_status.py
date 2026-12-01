"""A project's status is its setting in the app; the repo's word is a note."""

from __future__ import annotations

import json
from types import SimpleNamespace


def _row(status: str):
    return SimpleNamespace(card_raw=json.dumps({"standard": "research-log/1.2", "status": status}))


def test_the_app_setting_is_the_status():
    from backend.services.repo_sync import effective_status, repo_state

    bound = lambda s: SimpleNamespace(status=s, repo_path="/somewhere")  # noqa: E731
    assert effective_status(bound("active"), _row("paused")) == "active"
    assert effective_status(bound("parked"), _row("active")) == "parked"
    assert effective_status(bound("done"), _row("active")) == "done"
    assert repo_state(_row("paused")) == "parked" and repo_state(_row("shipped")) == "done"
