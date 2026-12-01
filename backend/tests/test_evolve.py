"""Evolve: the idea as six elements; a round touches one; a rejected fix never lands."""

import json

from backend.services import evolve, llm


class _Res:
    def __init__(self, model):
        self.model = model


def test_rounds_change_one_element_and_only_what_the_judge_keeps(client, monkeypatch):
    pid = client.post("/api/projects", json={"name": "Loop test", "kind": "research"}).json()["id"]
    disc = client.post("/api/discussions", json={
        "project_id": pid, "topic": "Gate prompt edits on a held-out batch.", "mode": "evolve", "rounds": 3}).json()
    assert disc["mode"] == "evolve"

    script = iter([
        # structure
        {"title": "Gate prompt edits", "motivation": "Reflection overfits.", "hypothesis": "A gate helps.",
         "problem": "Pick edits.", "method": "Keep an edit if a batch improves.", "result": "Higher test score.",
         "limitation": "Costs evaluations."},
        # round 1: method weak → revise → kept
        {"axis": "method", "verdict": "weak", "objection": "No held-out split.", "evidence": "", "test": "Name it"},
        {"move": "revise", "text": "Keep an edit only if a fixed 50-task held-out batch improves.", "change": "named the batch"},
        {"keep": True, "why": "answers it", "still_open": ""},
        # round 2: result broken → revise → rejected
        {"axis": "result", "verdict": "broken", "objection": "No effect size.", "evidence": "", "test": "Predict +3"},
        {"move": "revise", "text": "Something unrelated.", "change": "rewrote"},
        {"keep": False, "why": "a different idea", "still_open": "effect size"},
        # round 3: nothing left
        {"axis": "", "verdict": "sound", "objection": ""},
    ])
    tasks = []

    def fake(prompt, *, system="", task=None, **kw):
        tasks.append(task)
        return next(script), _Res("small" if task == "propose" else "big")

    monkeypatch.setattr(llm, "complete_json", fake)
    monkeypatch.setattr(evolve, "pick_papers", lambda *a, **k: [])

    from backend.db import SessionLocal
    from backend.models import Discussion, Project
    db = SessionLocal()
    d = db.get(Discussion, disc["id"])
    events = list(evolve.run(db, d, db.get(Project, pid)))
    assert events[-1]["type"] == "done"
    s = d.synthesis
    assert s["final_parts"]["method"] == "Keep an edit only if a fixed 50-task held-out batch improves."
    assert s["final_parts"]["result"] == "Higher test score."          # the rejected rewrite never landed
    assert s["start_parts"]["method"] == "Keep an edit if a batch improves."
    assert s["versions"] == 2
    assert [r["kept"] for r in s["changelog"]] == [True, False]
    assert s["changelog"][0]["before"] == "Keep an edit if a batch improves."
    assert s["next_actions"] == [{"title": "Predict +3", "hypothesis": "No effect size.", "effort": ""}]
    assert tasks == ["discussion"] + ["discussion", "propose", "discussion"] * 2 + ["discussion"]
    db.refresh(d)
    assert [t.agent for t in d.turns] == ["idea"] + ["challenger", "proposer", "judge"] * 2 + ["challenger"]
    assert json.loads(d.turns[2].content)["after"].startswith("Keep an edit only")
    db.close()

    kept = client.post(f"/api/discussions/{disc['id']}/keep").json()["idea"]
    assert kept["title"] == "Gate prompt edits" and "50-task" in kept["method"]


def test_audit_and_sharpen_hand_over_to_each_other(client, monkeypatch):
    from backend.db import SessionLocal
    from backend.models import Discussion, Project

    pid = client.post("/api/projects", json={"name": "Handoff test", "kind": "research"}).json()["id"]
    parts = {"title": "Gate edits", "motivation": "m", "hypothesis": "h", "problem": "p",
             "method": "Keep an edit if a held-out batch improves.", "result": "r", "limitation": "l"}

    # A sharpened run, done.
    db = SessionLocal()
    sharp = Discussion(project_id=pid, topic="Gate edits", mode="evolve", status="done",
                       synthesis={"mode": "evolve", "final_parts": parts})
    review = Discussion(project_id=pid, topic="Gate edits", mode="review", status="done",
                        synthesis={"scorecard": [
                            {"axis": "method", "verdict": "weak", "finding": "No split.", "weakest_point": "Name it."},
                            {"axis": "result", "verdict": "broken", "finding": "No effect size."},
                            {"axis": "motivation", "verdict": "sound", "finding": "Fine."}]})
    db.add_all([sharp, review])
    db.commit()
    sid, rid = sharp.id, review.id
    db.close()

    audit = client.post(f"/api/discussions/{sid}/follow", json={"kind": "audit"}).json()
    assert audit["mode"] == "review" and audit["parent_id"] == sid
    assert "Keep an edit if a held-out batch improves." in audit["topic"]   # the last version is what is audited

    again = client.post(f"/api/discussions/{rid}/follow", json={"kind": "sharpen"}).json()
    assert again["mode"] == "evolve" and again["parent_id"] == rid
    assert [s["axis"] for s in again["seed"]] == ["result", "method"]       # broken first; sound left out

    # Sharpening on from a sharpened run starts from its last version — no restating call.
    on = client.post(f"/api/discussions/{sid}/follow", json={"kind": "sharpen"}).json()
    prompts_seen = []

    def fake(prompt, *, system="", task=None, **kw):
        prompts_seen.append(prompt)
        return {"axis": "", "verdict": "sound", "objection": ""}, type("R", (), {"model": "big"})()

    monkeypatch.setattr(llm, "complete_json", fake)
    monkeypatch.setattr(evolve, "pick_papers", lambda *a, **k: [])
    db = SessionLocal()
    d = db.get(Discussion, on["id"])
    list(evolve.run(db, d, db.get(Project, pid)))
    assert len(prompts_seen) == 1 and "Keep an edit if a held-out batch improves." in prompts_seen[0]
    assert d.synthesis["final_parts"]["method"] == parts["method"]
    db.close()

    # The audit's weak points reach the challenger, worst first.
    seen = []
    monkeypatch.setattr(llm, "complete_json", lambda prompt, **kw: (seen.append(prompt) or (
        {"title": "t", "method": "x"} if len(seen) == 1 else {"axis": "", "verdict": "sound", "objection": ""}),
        type("R", (), {"model": "big"})()))
    db = SessionLocal()
    d = db.get(Discussion, again["id"])
    list(evolve.run(db, d, db.get(Project, pid)))
    assert "attack these first" in seen[1] and seen[1].index("No effect size") < seen[1].index("No split")
    db.close()


def test_challengers_take_turns_and_threads_read_back(client, monkeypatch):
    from backend.db import SessionLocal
    from backend.models import Discussion, Project

    pid = client.post("/api/projects", json={"name": "Seats test", "kind": "research"}).json()["id"]
    disc = client.post("/api/discussions", json={"project_id": pid, "topic": "An idea.", "mode": "evolve",
                                                  "rounds": 2, "personas": ["empiricist", "critic"]}).json()
    systems = []
    replies = iter([
        {"title": "t", "method": "m"},
        {"axis": "method", "verdict": "weak", "objection": "o1", "test": "t1"},
        {"move": "defend", "defence": "d"}, {"keep": True, "why": "w"},
        {"axis": "", "verdict": "sound", "objection": ""},
    ])

    def fake(prompt, *, system="", **kw):
        systems.append(system)
        return next(replies), type("R", (), {"model": "big"})()

    monkeypatch.setattr(llm, "complete_json", fake)
    monkeypatch.setattr(evolve, "pick_papers", lambda *a, **k: [])
    db = SessionLocal()
    d = db.get(Discussion, disc["id"])
    list(evolve.run(db, d, db.get(Project, pid)))
    assert "experiment" in systems[1]          # round 1: the empiricist's temperament
    assert systems[4] != systems[1]            # round 2: the critic's
    assert d.synthesis["changelog"][0]["persona"] == "empiricist"
    db.close()

    on = client.post(f"/api/discussions/{disc['id']}/follow", json={"kind": "audit"}).json()
    thread = client.get(f"/api/discussions/{on['id']}/thread").json()
    assert [t["id"] for t in thread] == [disc["id"], on["id"]]


def test_save_as_idea_is_one_card_and_idempotent(client):
    from backend.db import SessionLocal
    from backend.models import Discussion

    pid = client.post("/api/projects", json={"name": "Keep test", "kind": "research"}).json()["id"]
    parts = {"title": "One card", "motivation": "m", "hypothesis": "h", "problem": "p", "method": "x",
             "result": "r", "limitation": "l"}
    db = SessionLocal()
    d = Discussion(project_id=pid, topic="t", mode="evolve", status="done", synthesis={"final_parts": parts})
    db.add(d)
    db.commit()
    did = d.id
    db.close()
    a = client.post(f"/api/discussions/{did}/keep").json()["idea"]
    b = client.post(f"/api/discussions/{did}/keep").json()["idea"]
    assert a["id"] == b["id"]
    assert a["hypothesis"] == "h" and a["method"] == "x" and a["expected_signal"] == "r"
    assert "**Motivation:** m" in a["body"] and "**Limitations:** l" in a["body"]


def test_saving_along_a_thread_advances_one_card(client):
    from backend.db import SessionLocal
    from backend.models import Discussion

    pid = client.post("/api/projects", json={"name": "Thread keep", "kind": "research"}).json()["id"]
    v1 = {"title": "Idea", "hypothesis": "h1", "method": "m1"}
    v2 = {"title": "Idea, sharper", "hypothesis": "h2", "method": "m2"}
    db = SessionLocal()
    a = Discussion(project_id=pid, topic="t", mode="evolve", status="done", synthesis={"final_parts": v1})
    db.add(a)
    db.commit()
    b = Discussion(project_id=pid, topic="t", mode="evolve", status="done", parent_id=a.id, synthesis={"final_parts": v2})
    other = Discussion(project_id=pid, topic="u", mode="evolve", status="done", synthesis={"final_parts": v1})
    db.add_all([b, other])
    db.commit()
    ids = a.id, b.id, other.id
    db.close()
    first = client.post(f"/api/discussions/{ids[0]}/keep").json()["idea"]
    later = client.post(f"/api/discussions/{ids[1]}/keep").json()["idea"]
    assert later["id"] == first["id"] and later["title"] == "Idea, sharper" and later["method"] == "m2"
    separate = client.post(f"/api/discussions/{ids[2]}/keep").json()["idea"]
    assert separate["id"] != first["id"]                     # another thread, its own card


def test_sharpening_a_board_idea_improves_it_in_place(client):
    from backend.db import SessionLocal
    from backend.models import Discussion

    pid = client.post("/api/projects", json={"name": "In place", "kind": "research"}).json()["id"]
    idea = client.post("/api/ideas", json={"project_id": pid, "title": "Rough idea", "body": "b"}).json()
    db = SessionLocal()
    d = Discussion(project_id=pid, topic="Rough idea", mode="evolve", status="done", idea_id=idea["id"],
                   synthesis={"final_parts": {"title": "Sharp idea", "hypothesis": "h", "method": "m", "result": "r"},
                              "changelog": [{"kept": True}]})
    db.add(d)
    db.commit()
    did = d.id
    db.close()
    kept = client.post(f"/api/discussions/{did}/keep").json()["idea"]
    assert kept["id"] == idea["id"] and kept["title"] == "Sharp idea" and kept["method"] == "m"


def test_frame_is_stored_and_reaches_the_prompts(client):
    from backend.db import SessionLocal
    from backend.models import Project
    from backend.services import prompts

    pid = client.post("/api/projects", json={"name": "Framed", "kind": "research"}).json()["id"]
    assert client.get(f"/api/projects/{pid}/frame").json()["text"] == ""
    client.put(f"/api/projects/{pid}/frame", json={"text": "How might we halve the games needed?"})
    assert client.get(f"/api/projects/{pid}/frame").json()["text"] == "How might we halve the games needed?"
    db = SessionLocal()
    assert "How might we halve the games needed?" in prompts.project_context(db.get(Project, pid))
    db.close()
