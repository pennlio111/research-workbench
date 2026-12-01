"""The fine read as a short paper: LaTeX that escapes what the model wrote,
and a PDF either way."""

from __future__ import annotations

import pymupdf

from backend.models import Paper
from backend.services import fine_read_pdf as f

READ = {
    "sections": [
        {"heading": "Abstract", "level": 1, "page": 1, "text": "**FooNet** cuts cost by 50% & keeps $x_1$."},
        {"heading": "1 Introduction", "level": 1, "page": 1, "text": "Why *now*: see [@BarEnv](#/paper/p1).\n\nSecond {para} ~ ^ \\ #"},
        {"heading": "3.2 The Proposer", "level": 2, "page": 4, "text": "It reads traces."},
    ],
    "model": "m", "words": 30, "created_at": "2026-01-01T00:00:00+00:00",
}


def test_headings_split():
    assert f.split_heading("3.2 The Proposer") == ("3.2", "The Proposer")
    assert f.split_heading("A Appendix") == ("A", "Appendix")
    assert f.split_heading("Abstract") == ("", "Abstract")


def test_latex_escapes_and_bolds():
    tex = f.to_latex(Paper(title="Paper A: 100% & more", authors=["Doe, Jane"], year=2026), READ)
    assert r"\textbf{FooNet}" in tex and r"50\%" in tex and r"\&" in tex and r"\$x\_1\$" in tex
    assert r"\emph{now}" in tex and "BarEnv" in tex and "#/paper" not in tex
    assert r"\textbackslash{}" in tex and r"\#" in tex
    assert r"\begin{abstract}" in tex and r"\subsection*{3.2\quad The Proposer" in tex
    assert "Jane Doe" in tex and r"Paper A: 100\% \& more" in tex


def test_without_latex_it_still_makes_a_pdf(tmp_path, monkeypatch):
    monkeypatch.setattr(f, "_latex", lambda *a: False)
    monkeypatch.setattr(f, "path_for", lambda p: tmp_path / "x.pdf")
    out, engine = f.build(Paper(title="Paper A"), READ)
    assert engine == "pymupdf" and pymupdf.open(out).page_count >= 1


def test_the_fine_read_is_an_edition_of_the_paper(client, monkeypatch):
    from backend.db import SessionLocal

    monkeypatch.setattr(f, "_latex", lambda *a: False)
    db = SessionLocal()
    p = Paper(title="Paper B", meta={"fine_read": READ})
    db.add(p)
    db.commit()
    pid = p.id
    db.close()
    doc = client.get(f"/api/papers/{pid}/doc", params={"ed": "fine"}).json()
    assert doc["page_count"] >= 1
    r = client.post(f"/api/papers/{pid}/annotations", json={"page": 0, "kind": "highlight", "color": "yellow",
                                                             "rects": [], "quote": "q", "edition": "fine"}).json()
    assert [a["id"] for a in client.get(f"/api/papers/{pid}/annotations", params={"ed": "fine"}).json()] == [r["id"]]
    assert client.get(f"/api/papers/{pid}/annotations").json() == []
