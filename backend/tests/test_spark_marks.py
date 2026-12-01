"""A passage sent to the Studio stays highlighted, and the two point at each other."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Annotation, Idea, Paper, Project, ProjectPaper
from backend.services import pdf


def _paper_in_project(key: str) -> tuple[str, str]:
    db = SessionLocal()
    try:
        pr = Project(key=key, name=key)
        p = Paper(title=f"Paper for {key}", pdf_path=f"{key}.pdf")
        db.add_all([pr, p])
        db.flush()
        db.add(ProjectPaper(project_id=pr.id, paper_id=p.id))
        db.commit()
        return pr.id, p.id
    finally:
        db.close()


def test_sending_a_mark_tags_it_and_links_the_idea(client):
    _pr, pid = _paper_in_project("spark-a")
    mark = client.post(f"/api/papers/{pid}/annotations", json={
        "page": 2, "kind": "highlight", "rects": [{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.02}],
        "color": "orange", "quote": "a sentence worth an idea"}).json()
    r = client.post("/api/ideas/from-reading", json={"paper_id": pid, "mark_id": mark["id"]}).json()
    back = {a["id"]: a for a in client.get(f"/api/papers/{pid}/annotations").json()}[mark["id"]]
    assert "idea" in back["tags"]
    assert back["refs"][0]["idea_id"] == r["idea"]["id"] and back["refs"][0]["project_key"] == "spark-a"
    # Sending the same passage again finds the idea it already became.
    again = client.post("/api/ideas/from-reading", json={"paper_id": pid, "mark_id": mark["id"]}).json()
    assert again["already"] and again["idea"]["id"] == r["idea"]["id"]


def test_words_alone_are_found_on_the_page_and_marked(client, monkeypatch, tmp_path):
    _pr, pid = _paper_in_project("spark-b")
    from backend.services import ingest
    monkeypatch.setattr(ingest, "pdf_abs_path", lambda paper: tmp_path / "x.pdf")
    monkeypatch.setattr(pdf, "locate_phrase", lambda path, q, pages=(0,), min_tokens=3:
                        {"page": pages[0], "rects": [{"x": 0.1, "y": 0.3, "w": 0.4, "h": 0.02}]})
    r = client.post("/api/ideas/from-reading", json={"paper_id": pid, "quote": "the words that gave it", "page": 4}).json()
    marks = client.get(f"/api/papers/{pid}/annotations").json()
    assert len(marks) == 1 and marks[0]["page"] == 4 and marks[0]["color"] == "orange"
    assert marks[0]["refs"][0]["idea_id"] == r["idea"]["id"]


def test_old_sparks_are_marked_once_when_the_paper_is_opened(client, monkeypatch, tmp_path):
    pr, pid = _paper_in_project("spark-c")
    db = SessionLocal()
    try:
        db.add(Idea(project_id=pr, title="old spark", origin="reading", origin_ref=f"{pid}#p3",
                    source_paper_ids=[pid], starts_from="an old passage from page three"))
        db.add(Idea(project_id=pr, title="lost spark", origin="reading", origin_ref=f"{pid}#p9",
                    source_paper_ids=[pid], starts_from="words that are not there"))
        db.commit()
    finally:
        db.close()
    from backend.services import ingest
    monkeypatch.setattr(ingest, "pdf_abs_path", lambda paper: tmp_path / "x.pdf")
    monkeypatch.setattr(pdf, "locate_phrase", lambda path, q, pages=(0,), min_tokens=3:
                        {"page": 2, "rects": [{"x": 0, "y": 0, "w": 1, "h": 0.01}]} if "old" in q else None)
    assert len(client.get(f"/api/papers/{pid}/annotations").json()) == 1
    assert len(client.get(f"/api/papers/{pid}/annotations").json()) == 1  # not placed twice
    db = SessionLocal()
    try:
        refs = sorted(i.origin_ref for i in db.query(Idea).filter(Idea.project_id == pr))
        assert refs[0].startswith("ann_") and refs[1].endswith("#unplaced")
        assert db.query(Annotation).filter_by(paper_id=pid).one().tags == ["idea"]
    finally:
        db.close()
