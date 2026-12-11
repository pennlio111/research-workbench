"""A paper with no PDF link still gets one when a free copy exists.

Papers added by DOI arrive without a file even when the same paper sits on
arXiv or the ACL Anthology, and the reader cannot open a paper with no file.
"""

from __future__ import annotations

import pymupdf
import pytest

from backend.models import Paper
from backend.services import metadata


def _pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "A free copy of the paper.")
    return doc.tobytes()


PDF = _pdf()


@pytest.fixture()
def net(monkeypatch):
    got: list[str] = []

    def download(url):
        got.append(url)
        if "publisher" in url:
            raise metadata.ResolveError("PDF download HTTP 403")
        return PDF

    monkeypatch.setattr(metadata, "download_bytes", download)
    monkeypatch.setattr(metadata, "open_pdf_urls", lambda meta: (
        ["https://aclanthology.org/x.pdf", "https://arxiv.org/pdf/2405.16334"] if meta.get("doi") else []))
    return got


def test_known_link_first_and_no_lookup_when_it_works(net, monkeypatch):
    monkeypatch.setattr(metadata, "open_pdf_urls", lambda meta: pytest.fail("looked up needlessly"))
    assert metadata.download_any_pdf({"arxiv_id": "2303.11366"}) == (PDF, "https://arxiv.org/pdf/2303.11366")


def test_a_failing_link_falls_through_to_a_free_copy(net):
    data, url = metadata.download_any_pdf({"doi": "10.1/x", "pdf_url": "https://publisher.example/x.pdf"})
    assert url == "https://aclanthology.org/x.pdf"
    assert net == ["https://publisher.example/x.pdf", "https://aclanthology.org/x.pdf"]


def test_nothing_known_says_so(net):
    with pytest.raises(metadata.ResolveError, match="no free PDF"):
        metadata.download_any_pdf({"title": "Unfindable"})


def test_fetch_pdf_endpoint_uses_the_free_copy(client, db, net):
    p = Paper(title="ACL paper", doi="10.18653/v1/2024.acl-long.747", authors=["x"], year=2024)
    db.add(p)
    db.commit()
    r = client.post(f"/api/papers/{p.id}/fetch-pdf")
    assert r.status_code == 200, r.text
    assert r.json()["page_count"] == 1
    db.expire_all()
    stored = db.get(Paper, p.id)
    assert stored.pdf_path, r.text
    assert stored.pdf_url == "https://aclanthology.org/x.pdf"


def test_fetch_pdf_with_nothing_known_is_a_clear_400(client, db, net):
    p = Paper(title="Nowhere", authors=["x"], year=2024)
    db.add(p)
    db.commit()
    r = client.post(f"/api/papers/{p.id}/fetch-pdf")
    assert r.status_code == 400
    assert "no free PDF" in r.json()["detail"]


def test_uploading_the_file_to_a_title_only_paper(client, db):
    p = Paper(title="Title only", authors=["x"], year=2026)
    db.add(p)
    db.commit()
    before = db.query(Paper).count()
    r = client.post(f"/api/papers/{p.id}/pdf", files={"file": ("mine.pdf", PDF, "application/pdf")})
    assert r.status_code == 200, r.text
    assert r.json()["page_count"] == 1
    db.expire_all()
    stored = db.get(Paper, p.id)
    assert stored.pdf_path and "free copy" in (stored.fulltext or "")
    assert db.query(Paper).count() == before  # attached, not imported as a second paper


def test_uploading_something_that_is_not_a_pdf_is_a_400(client, db):
    p = Paper(title="Title only", authors=["x"], year=2026)
    db.add(p)
    db.commit()
    r = client.post(f"/api/papers/{p.id}/pdf", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert r.status_code == 400
    assert "not a PDF" in r.json()["detail"]
