"""What's new: recent work on a project's topic, kept only if a top venue, a
top lab or 50+ citations vouches for it, and ranked by those signals.

What has to hold: nothing outside the window comes back, nothing passes
without one of the three signals, the model can drop papers but never add one,
and the ranking puts the paper with more signals above the one with fewer.
"""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from backend.services import llm, metadata, whatsnew

TODAY = date.today()


def _hit(title: str, *, days_ago: int, cites: int = 0, venue: str = "arXiv (Cornell University)",
         insts: list[str] | None = None, doi: str = "") -> dict:
    return {
        "title": title, "year": (TODAY - timedelta(days=days_ago)).year, "citation_count": cites,
        "doi": doi or f"10.1/{abs(hash(title)) % 10**8}", "arxiv_id": "", "authors": ["A. Author"],
        "venue": venue, "abstract": f"About {title}.", "url": "", "pdf_url": "", "source": "openalex",
        "meta": {"publication_date": (TODAY - timedelta(days=days_ago)).isoformat(),
                 "institutions": insts or ["Some University"]},
    }


LAB_AND_VENUE = _hit("Tree search for LLM agents", days_ago=20, cites=60,
                     venue="Advances in Neural Information Processing Systems", insts=["Google DeepMind"])
LAB_ONLY = _hit("Agent self-play at scale", days_ago=30, insts=["OpenAI"])
CITED_ONLY = _hit("A benchmark for agent evaluation", days_ago=100, cites=120)
NO_SIGNAL = _hit("A small study of agents", days_ago=10, cites=3)
OFF_TOPIC = _hit("Protein folding with diffusion", days_ago=15, venue="ICML 2026", insts=["Stanford University"])


@pytest.fixture()
def project(client, request) -> str:
    name = f"Agent evals {request.node.name}"
    r = client.post("/api/projects", json={"name": name, "description": "Evaluating LLM agents"})
    assert r.status_code < 300, r.text
    return r.json()["id"]


@pytest.fixture()
def openalex(monkeypatch):
    seen = []

    def search(q, limit=12, *, since=""):
        seen.append(since)
        return [dict(h) for h in (NO_SIGNAL, LAB_ONLY, OFF_TOPIC, CITED_ONLY, LAB_AND_VENUE)]

    monkeypatch.setattr(metadata, "search_openalex", search)
    return seen


def _model(monkeypatch, keep_titles: list[str], extra: list[dict] | None = None):
    def fake(prompt, **kw):
        res = llm.ChatResult(text="", model="test-model", provider="test", usage={})
        if "Plan a literature search" in prompt:
            return {"queries": ["llm agent evaluation"], "landmarks": []}, res
        lines = [l for l in prompt.splitlines() if l.startswith("[")]
        keep = [{"n": int(l[1:l.index("]")]), "why": "on topic"} for l in lines
                if any(t in l for t in keep_titles)]
        return {"keep": keep + (extra or [])}, res

    monkeypatch.setattr(llm, "complete_json", fake)


def test_signals_are_read_off_the_record():
    assert whatsnew.top_venue("Advances in Neural Information Processing Systems") == "NeurIPS"
    assert whatsnew.top_venue("arXiv (Cornell University)") == ""
    assert whatsnew.top_labs(["Google DeepMind", "Google (United States)", "MIT"]) == ["Google DeepMind"]
    assert whatsnew.top_labs(["Massachusetts Institute of Technology"]) == ["MIT"]


def test_keeps_only_vouched_for_on_topic_papers_ranked_by_signal(client, project, openalex, monkeypatch):
    _model(monkeypatch, ["Tree search", "self-play", "benchmark", "small study"],
           extra=[{"n": 99, "why": "invented"}])
    out = client.post("/api/papers/whats-new", json={"project_id": project, "months": 6}).json()

    titles = [p["title"] for p in out["papers"]]
    # No signal never reaches the model; off topic is dropped by it; an
    # index the model made up is ignored.
    assert "A small study of agents" not in titles
    assert "Protein folding with diffusion" not in titles
    assert titles[0] == "Tree search for LLM agents"  # venue + lab + cites + newest
    assert set(titles) == {"Tree search for LLM agents", "Agent self-play at scale",
                           "A benchmark for agent evaluation"}

    top = out["papers"][0]
    assert top["top_venue"] == "NeurIPS" and top["labs"] == ["Google DeepMind"] and top["cited"]
    assert top["score"]["total"] == pytest.approx(sum(v for k, v in top["score"].items() if k != "total"), abs=0.02)
    scores = [p["score"]["total"] for p in out["papers"]]
    assert scores == sorted(scores, reverse=True)


def test_window_is_the_one_asked_for(client, project, openalex, monkeypatch):
    _model(monkeypatch, [])
    client.post("/api/papers/whats-new", json={"project_id": project, "months": 12})
    since = date.fromisoformat(openalex[-1])
    assert 360 <= (TODAY - since).days <= 370
    client.post("/api/papers/whats-new", json={"project_id": project, "months": 6})
    assert 180 <= (TODAY - date.fromisoformat(openalex[-1])).days <= 186


def test_without_a_model_the_vouched_for_list_still_arrives(client, project, openalex, monkeypatch):
    def down(prompt, **kw):
        raise llm.LLMError("no provider")

    monkeypatch.setattr(llm, "complete_json", down)
    out = client.post("/api/papers/whats-new", json={"project_id": project}).json()
    titles = {p["title"] for p in out["papers"]}
    assert "A small study of agents" not in titles
    assert {"Tree search for LLM agents", "Agent self-play at scale"} <= titles


# --- not adding the same paper twice, and remembering what you were shown ---

from backend.models import Paper  # noqa: E402
from backend.services import ingest  # noqa: E402


def test_an_arxiv_doi_finds_the_library_copy_filed_by_arxiv_id(client, db):
    db.add(Paper(title="Reasoning with tree search over agent rollouts", arxiv_id="2509.01234v2"))
    db.commit()
    # How OpenAlex hands back the same preprint: an arXiv DOI, no arXiv id,
    # the DOI in a different case and the title with a stray period.
    hit = {"title": "Reasoning with Tree Search over Agent Rollouts.", "doi": "10.48550/ARXIV.2509.01234",
           "arxiv_id": ""}
    dup = ingest.find_duplicate(db, hit)
    assert dup is not None and dup.arxiv_id == "2509.01234v2"


def test_different_papers_that_share_jargon_stay_apart(db):
    db.add(Paper(title="Sockbot: Pair ANY Laundry with Reinforcement Learning"))
    db.commit()
    assert ingest.find_duplicate(db, {"title": "Sockbot v1.0: Towards Harnessed Laundry RL"}) is None


def test_preprint_and_conference_version_are_one_row(client, project, monkeypatch):
    pre = _hit("Tree search for LLM agents", days_ago=40, insts=["Google DeepMind"], doi="10.48550/arxiv.2601.00001")
    conf = dict(LAB_AND_VENUE)

    monkeypatch.setattr(metadata, "search_openalex", lambda q, limit=12, *, since="": [dict(pre), dict(conf)])
    _model(monkeypatch, ["Tree search"])
    out = client.post("/api/papers/whats-new", json={"project_id": project}).json()
    assert [p["title"] for p in out["papers"]] == ["Tree search for LLM agents"]
    assert out["papers"][0]["top_venue"] == "NeurIPS"  # the version that counts wins


def test_a_paper_shown_before_is_marked_seen_next_time(client, project, openalex, monkeypatch):
    _model(monkeypatch, ["self-play"])
    first = client.post("/api/papers/whats-new", json={"project_id": project}).json()
    row = next(p for p in first["papers"] if p["title"] == "Agent self-play at scale")
    second = client.post("/api/papers/whats-new", json={"project_id": project}).json()
    again = next(p for p in second["papers"] if p["title"] == "Agent self-play at scale")
    # Earlier tests in this session may have shown it already; what has to hold
    # is that by the second run it is marked, and the count went up.
    assert again["seen"] is not None
    assert again["seen"]["times"] >= (row["seen"] or {"times": 0})["times"] + 1
