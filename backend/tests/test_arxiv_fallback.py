"""An arXiv link still resolves when the arXiv API will not answer.

The export API rate-limits, and took fifteen seconds to say so; adding a
single arXiv link sat on a spinner and then failed. The abstract page carries
the same record and answers when the API does not.
"""

from __future__ import annotations

import httpx
import pytest

from backend.services import metadata

ABS = {
    "title": "LLM-Based Multi-Agent System for Simulating Consumer Behavior",
    "authors": ["Chu, Man-Lin", "Terhorst, Lucian"],
    "year": 2025, "venue": "arXiv.org", "abstract": "Simulating consumer decision-making...",
    "doi": "", "arxiv_id": "", "url": "https://arxiv.org/abs/2510.18155", "pdf_url": "",
    "source": "landing", "meta": {}, "citation_count": 0,
}


class _Resp:
    def __init__(self, status: int, text: str = "") -> None:
        self.status_code = status
        self.text = text


def _abs_page(monkeypatch, record):
    seen = []

    def landing(url):
        seen.append(url)
        return dict(record, meta={}) if record else None

    monkeypatch.setattr(metadata, "from_landing_page", landing)
    return seen


def test_a_rate_limited_api_falls_back_to_the_abstract_page(monkeypatch):
    monkeypatch.setattr(metadata, "_get", lambda url, **kw: _Resp(429))
    seen = _abs_page(monkeypatch, ABS)

    d = metadata.resolve("https://arxiv.org/abs/2510.18155")

    assert seen == ["https://arxiv.org/abs/2510.18155"]
    assert d["title"] == ABS["title"]
    assert d["arxiv_id"] == "2510.18155"
    assert d["source"] == "arxiv"
    assert d["pdf_url"] == "https://arxiv.org/pdf/2510.18155"


def test_a_stalled_api_falls_back_too(monkeypatch):
    def stall(url, **kw):
        raise httpx.ReadTimeout("slow")

    monkeypatch.setattr(metadata, "_get", stall)
    _abs_page(monkeypatch, ABS)

    assert metadata.from_arxiv("2510.18155")["title"] == ABS["title"]


def test_the_api_is_asked_on_a_short_leash(monkeypatch):
    asked = {}

    def get(url, **kw):
        asked.update(kw)
        return _Resp(503)

    monkeypatch.setattr(metadata, "_get", get)
    _abs_page(monkeypatch, ABS)
    metadata.from_arxiv("2510.18155")

    assert asked["timeout"].read <= 10


def test_when_neither_answers_the_error_says_so(monkeypatch):
    monkeypatch.setattr(metadata, "_get", lambda url, **kw: _Resp(429))
    _abs_page(monkeypatch, None)

    with pytest.raises(metadata.ResolveError, match="arXiv HTTP 429"):
        metadata.from_arxiv("2510.18155")
