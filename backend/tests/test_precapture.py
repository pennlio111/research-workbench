"""Pre-capture: a new project's idea in, a starting reading list out.

The promise that has to hold is that every paper on the list came back from a
real index — the model chooses among them and cannot add to them — and that
the list still arrives, rougher, when no model answers.
"""

from __future__ import annotations

from datetime import date

import pytest

from backend.models import Paper
from backend.services import llm, metadata, precapture

THIS_YEAR = date.today().year


def _hit(title: str, year: int, cites: int, doi: str) -> dict:
    return {"title": title, "year": year, "citation_count": cites, "doi": doi, "arxiv_id": "",
            "authors": ["A. Author"], "venue": "NeurIPS", "abstract": f"About {title}.",
            "url": f"https://doi.org/{doi}", "pdf_url": "", "source": "openalex", "meta": {}}


CLASSIC = _hit("Mastering the game of Go without human knowledge", 2017, 9000, "10.1/go")
RECENT = _hit("Search at inference for language model reasoning", THIS_YEAR, 40, "10.1/new")
SURVEY = _hit("A survey of Monte Carlo tree search methods", 2012, 5000, "10.1/survey")
OLD_BUT_CALLED_RECENT = _hit("Bandit based Monte-Carlo planning", 2006, 3000, "10.1/uct")


@pytest.fixture()
def indexes(monkeypatch):
    calls = []

    def openalex(q, limit=12, *, since=""):
        calls.append((q, since))
        if q == CLASSIC["title"]:
            return [dict(CLASSIC)]
        if q == "A paper that does not exist":
            return [_hit("Something else entirely about cooking", 2020, 1, "10.1/cook")]
        return [dict(RECENT), dict(SURVEY), dict(OLD_BUT_CALLED_RECENT)]

    monkeypatch.setattr(metadata, "search_openalex", openalex)
    monkeypatch.setattr(metadata, "search_arxiv", lambda q, limit=12: [dict(RECENT)])
    return calls


def _model(monkeypatch, pick: dict):
    def fake(prompt, **kw):
        res = llm.ChatResult(text="", model="test-model", provider="test", usage={})
        if "Plan a literature search" in prompt:
            return {"queries": ["mcts language models"],
                    "landmarks": [{"title": CLASSIC["title"]}, {"title": "A paper that does not exist"}]}, res
        return pick, res

    monkeypatch.setattr(llm, "complete_json", fake)


def test_model_picks_only_from_what_the_indexes_returned(client, indexes, monkeypatch):
    _model(monkeypatch, {
        "reading": "Search at inference time.",
        "key": [{"n": 0, "why": "the landmark"}, {"n": 99, "why": "invented"}],
        "recent": [{"n": 1, "why": "frontier"}, {"n": 3, "why": "not actually recent"}],
        "popular": [{"n": 2, "why": "everyone cites it"}, {"n": 0, "why": "already used"}],
    })
    r = client.post("/api/papers/precapture", json={"idea": "Counting coral from drone video"})
    assert r.status_code == 200, r.text
    out = r.json()

    # Landmarks lead the candidate list; the guessed one that matched nothing is dropped.
    assert [p["title"] for p in out["key"]] == [CLASSIC["title"]]
    assert all("cooking" not in p["title"] for b in precapture.BUCKETS for p in out[b])
    # An out-of-range index, a stale "recent", and a repeat are all refused.
    assert [p["title"] for p in out["recent"]] == [RECENT["title"]]
    assert [p["title"] for p in out["popular"]] == [SURVEY["title"]]
    assert out["key"][0]["ref"] == "10.1/go"
    assert out["model"] == "test-model"
    # Each query is asked by relevance, and by relevance in the recent window —
    # never sorted by citations, which on a loose match returns famous noise.
    windows = {bool(since) for q, since in indexes if q == "mcts language models"}
    assert windows == {False, True}


def test_without_a_model_the_list_is_sorted_by_the_numbers(client, indexes, monkeypatch):
    def down(*a, **kw):
        raise llm.LLMError("no key")

    monkeypatch.setattr(llm, "complete_json", down)
    out = client.post("/api/papers/precapture", json={"idea": "mcts for language models"}).json()
    assert out["model"] == ""
    assert [p["title"] for p in out["recent"]] == [RECENT["title"]]
    titles = [p["title"] for b in ("key", "popular") for p in out[b]]
    assert titles[0] == SURVEY["title"]  # most cited of what is not recent


def test_papers_already_in_the_library_are_flagged(client, db, indexes, monkeypatch):
    p = Paper(title=SURVEY["title"], doi=SURVEY["doi"], authors=["x"], year=2012)
    db.add(p)
    db.commit()
    _model(monkeypatch, {"popular": [{"n": 2, "why": ""}]})
    out = client.post("/api/papers/precapture", json={"idea": "mcts for language models"}).json()
    assert out["popular"][0]["in_library"] == p.id


def test_a_blank_idea_is_refused(client):
    assert client.post("/api/papers/precapture", json={"idea": "  "}).status_code == 400
