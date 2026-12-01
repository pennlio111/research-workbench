"""Rewrite and tighten: the edited text comes back clean, and nothing is sent
for an empty box. The model is stubbed — a test never calls one."""

from __future__ import annotations

from types import SimpleNamespace


def test_rewrite_returns_the_edited_text(client, monkeypatch):
    from backend.services import llm

    seen = {}

    class Fake:
        is_local = True
        cfg: dict = {}

        def chat(self, messages, **kw):
            seen.update(kw, prompt=messages[-1]["content"], extra=self.cfg.get("extra_body"))
            return SimpleNamespace(text="<think>hm</think>\n\"Tighter words.\"", model="m", provider="local")

    monkeypatch.setattr(llm, "get_provider", lambda name=None, task=None: (seen.update(task=task), Fake())[1])
    r = client.post("/api/assist/rewrite", json={"text": "Some long and wordy words here.", "mode": "tighten", "what": "README"})
    assert r.status_code == 200, r.text
    assert r.json()["text"] == "Tighter words."
    assert seen["task"] == "rewrite" and "README" in seen["prompt"]
    assert seen["extra"] == {"reasoning_effort": "none"}   # a local model is asked not to think


def test_nothing_to_rewrite(client):
    assert client.post("/api/assist/rewrite", json={"text": "  "}).status_code == 400
    assert client.post("/api/assist/rewrite", json={"text": "x", "mode": "poem"}).status_code == 400
