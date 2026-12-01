"""The reader's /search and /related: what comes back is real, checked against
the library before anything is added, and the paper you named comes first."""

from __future__ import annotations

import pytest

from backend.models import Paper
from backend.services import lookup, metadata


def _hit(title: str, *, doi: str = "", arxiv: str = "", cites: int = 0) -> dict:
    return {"title": title, "year": 2026, "citation_count": cites, "doi": doi, "arxiv_id": arxiv,
            "authors": ["A. Author"], "venue": "arXiv (Cornell University)", "abstract": "",
            "url": "", "pdf_url": "", "source": "openalex", "meta": {"institutions": []}}


@pytest.fixture()
def indexes(monkeypatch):
    target = _hit("FooNet: Learning Fast Rankings for Invented Agents",
                  doi="10.48550/arxiv.2602.00001", cites=196)
    noise = _hit("SkillOS: Learning Skill Curation for Self-Evolving Agents", doi="10.48550/arxiv.2605.06614", cites=900)
    # OpenAlex ranks the louder neighbour first; arXiv returns the target again.
    monkeypatch.setattr(metadata, "search_openalex", lambda q, limit=12, *, since="": [dict(noise), dict(target)])
    monkeypatch.setattr(metadata, "search_arxiv", lambda q, limit=12: [_hit(target["title"], arxiv="2602.00001v1")])
    return target


def test_the_named_paper_comes_first_once_and_adds_by_arxiv_id(client, indexes):
    out = client.post("/api/papers/lookup", json={
        "query": "Foonet: Learning fast rankings for invented agents"}).json()
    titles = [r["title"] for r in out["results"]]
    assert titles[0].startswith("FooNet")
    assert len([t for t in titles if t.startswith("FooNet")]) == 1  # OpenAlex + arXiv = one row
    top = out["results"][0]
    assert top["ref"] == "2602.00001" and top["url"] == "https://arxiv.org/abs/2602.00001"


def test_a_paper_already_in_the_library_says_so(client, db, indexes):
    db.add(Paper(title="FooNet: Learning Fast Rankings for Invented Agents",
                 arxiv_id="2602.00001"))
    db.commit()
    out = client.post("/api/papers/lookup", json={"query": "foonet"}).json()
    row = next(r for r in out["results"] if r["title"].startswith("FooNet"))
    assert row["in_library"] and row["seen"] is None


def test_an_id_is_resolved_outright(client, monkeypatch):
    called = []
    monkeypatch.setattr(metadata, "resolve", lambda ref: called.append(ref) or _hit("ReAct", arxiv="2210.03629"))
    monkeypatch.setattr(metadata, "search_openalex", lambda *a, **k: pytest.fail("should not search"))
    out = client.post("/api/papers/lookup", json={"query": "2210.03629"}).json()
    assert called == ["2210.03629"] and out["results"][0]["title"] == "ReAct"


def test_related_says_plainly_when_the_paper_is_unknown(client, db, monkeypatch):
    p = Paper(title="An unindexed workshop note")
    db.add(p)
    db.commit()
    monkeypatch.setattr(lookup, "_openalex_id", lambda paper: "")
    out = client.get(f"/api/papers/{p.id}/related").json()
    assert out["results"] == [] and "OpenAlex" in out["error"]


def test_a_hand_typed_reference_is_loosened_until_found(client, monkeypatch):
    """The reference from the screenshot: a misspelt name, a year, a comma."""
    asked = []
    real = _hit("FooNet: Learning Fast Rankings for Invented Agents", arxiv="2602.00001")

    def openalex(q, limit=12, *, since=""):
        asked.append(q)
        return [dict(real)] if not q.lower().startswith("emskill") else []

    monkeypatch.setattr(metadata, "search_openalex", openalex)
    out = client.post("/api/papers/lookup", json={
        "query": "emskill: Learning and evolving memory skills for self-evolving agents, 2026"}).json()
    assert out["results"][0]["title"].startswith("FooNet")
    assert asked[-1] == "Learning and evolving memory skills for self-evolving agents"


def test_when_openalex_is_out_of_quota_the_search_still_answers(client, monkeypatch):
    def limited(*a, **k):
        raise metadata.ResolveError("OpenAlex HTTP 429")

    monkeypatch.setattr(metadata, "search_openalex", limited)
    monkeypatch.setattr(metadata, "search_datacite", lambda q, limit=8: [
        _hit("FooNet: Learning Fast Rankings for Invented Agents",
             doi="10.48550/arxiv.2602.00001")] if "emskill" not in q.lower() else [])
    monkeypatch.setattr(metadata, "search_arxiv", lambda *a, **k: pytest.fail("arXiv is the last resort"))
    out = client.post("/api/papers/lookup", json={"query": "emskill: memory skills for self-evolving agents"}).json()
    assert out["results"][0]["ref"] == "2602.00001"
    assert "quota" in out["note"]


def test_seen_means_seen_on_an_earlier_search_not_this_one(client, monkeypatch):
    fresh = _hit("A paper nobody has been shown before", doi="10.1/never-shown")
    monkeypatch.setattr(metadata, "search_openalex", lambda q, limit=12, *, since="": [dict(fresh)])
    first = client.post("/api/papers/lookup", json={"query": "nobody shown before"}).json()
    assert first["results"][0]["seen"] is None
    again = client.post("/api/papers/lookup", json={"query": "nobody shown before"}).json()
    assert again["results"][0]["seen"]["times"] == 1


def test_diagram_mode_tells_the_model_to_draw(client, db):
    from backend.services import guide

    p = Paper(title="A paper with a pipeline", year=2026)
    db.add(p)
    db.commit()
    history = [{"role": "user", "content": "/diagram the training pipeline"}]
    plain, _ = guide.ask_messages(db, p, history)
    drawn, _ = guide.ask_messages(db, p, history, mode="diagram")
    assert not any(m["content"] == guide.ASK_DIAGRAM for m in plain)
    assert any(m["content"] == guide.ASK_DIAGRAM for m in drawn)
    assert "```diagram" in guide.ASK_DIAGRAM
