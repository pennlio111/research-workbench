"""Ideas carry the analogy they came from: source, essence, mapping, slips."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Idea, Paper, Project
from backend.services import analogy, prompts


def test_clean_ties_sources_to_papers_and_holds_shape():
    a = Paper(id="pap_a", title="FooNet: Learning Policies from Hints")
    b = Paper(id="pap_b", title="BarEnv: An Open-Ended Environment")
    out = analogy.clean({
        "move": "teleport",
        "sources": [{"title": "FooNet", "situation": "guides search agents"},
                    {"title": "Some Paper Not Shown", "situation": "x"}, {"title": "third"}],
        "essence": "a little guidance unlocks exploration where reward is sparse",
        "target": "CLI agent on Terminal-Bench",
        "mapping": [{"from": "search agent", "to": "CLI agent"}, {"from": "only one side"}],
        "slips": "shell actions are longer-horizon",
    }, [a, b])
    assert out["move"] == "transfer"
    assert [s["paper_id"] for s in out["sources"]] == ["pap_a", ""]
    assert out["sources"][0]["title"] == a.title
    assert out["mapping"] == [{"from": "search agent", "to": "CLI agent"}]
    assert analogy.source_ids(out) == ["pap_a"]
    assert analogy.clean({"sources": [{"title": "x"}]}, [a]) == {}  # no essence, no analogy


def test_ideate_prompt_asks_for_the_analogy():
    text = prompts.REGISTRY["ideate"].render(analogy_spec=analogy.SPEC, project_context="p",
                                             papers_context="q", ask="r")
    assert '"essence"' in text and '"mapping"' in text and "Hofstadter" in prompts.REGISTRY["ideate"].system


def test_trace_endpoint_fills_an_old_idea(client, monkeypatch):
    db = SessionLocal()
    try:
        pr = Project(key="analogy-proj", name="Analogy project")
        db.add(pr)
        db.flush()
        p = Paper(title="Verbalix: Agents That Remember Their Failures")
        db.add(p)
        db.flush()
        idea = Idea(project_id=pr.id, title="Verbal memory for CLI agents", source_paper_ids=[p.id])
        db.add(idea)
        db.commit()
        iid, pid = idea.id, p.id
    finally:
        db.close()

    monkeypatch.setattr(analogy, "complete_json", lambda *a, **k: ({"analogy": {
        "move": "transfer", "sources": [{"title": "Verbalix", "situation": "s"}],
        "essence": "remember failures in words", "mapping": [{"from": "a", "to": "b"}]}}, None))
    r = client.post(f"/api/ideas/{iid}/analogy", json={}).json()
    assert r["analogy"]["sources"][0]["paper_id"] == pid
    assert client.get(f"/api/ideas/{iid}").json()["analogy"]["essence"] == "remember failures in words"
