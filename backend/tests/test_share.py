"""Sharing papers outside: a link that opens each one, and a sentence of context."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Paper
from backend.services import share


def test_link_prefers_a_real_doi_then_arxiv():
    assert share.link(Paper(title="t", doi="10.1145/1", arxiv_id="2101.00001")) == "https://doi.org/10.1145/1"
    assert share.link(Paper(title="t", doi="10.48550/arXiv.2101.00001", arxiv_id="2101.00001v2")) \
        == "https://arxiv.org/abs/2101.00001"
    assert share.link(Paper(title="t", url="https://x.org/p")) == "https://x.org/p"


def test_endpoint_uses_the_tldr_then_the_abstract(client):
    db = SessionLocal()
    try:
        a = Paper(title="Read one", authors=["Doe, J."], year=2025, arxiv_id="2501.00001",
                  meta={"guide": {"one_line": "It does the thing, and it works."}})
        b = Paper(title="Unread one", abstract="First sentence here. Second sentence.")
        db.add_all([a, b])
        db.commit()
        ids = [a.id, b.id, "pap_missing"]
    finally:
        db.close()
    rows = client.post("/api/share", json={"paper_ids": ids}).json()["papers"]
    assert [r["title"] for r in rows] == ["Read one", "Unread one"]
    assert rows[0]["description"] == "It does the thing, and it works." and rows[0]["source"] == "tldr"
    assert rows[0]["link"] == "https://arxiv.org/abs/2501.00001"
    assert rows[1]["description"] == "First sentence here." and rows[1]["source"] == "abstract"
