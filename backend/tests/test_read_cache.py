"""The model is not asked what it has already answered."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.models import Analysis, ModelReply, Paper
from backend.services import debates, guide, jobs, llm, map_reading


@pytest.fixture()
def model(monkeypatch, db):
    """A model that counts what it is asked, and answers whatever it is told to."""
    m = SimpleNamespace(asked=[], answer={"ok": 1}, name="p", id="m1")

    def chat(msgs, **kw):
        m.asked.append(msgs[-1]["content"])
        a = m.answer(msgs[-1]["content"]) if callable(m.answer) else m.answer
        if isinstance(a, Exception):
            raise a
        return llm.ChatResult(text=json.dumps(a), model=kw.get("model") or m.id, provider=m.name)

    monkeypatch.setattr(llm, "get_provider", lambda *a, **k: SimpleNamespace(chat=chat, name=m.name, model=m.id))
    db.query(ModelReply).delete()
    db.commit()
    yield m
    db.query(ModelReply).delete()
    db.commit()


def test_the_same_question_is_asked_once(model):
    a, first = llm.complete_json("q", system="s", remember=True)
    b, second = llm.complete_json("q", system="s", remember=True)
    assert a == b and len(model.asked) == 1 and not first.cached and second.cached


@pytest.mark.parametrize("change", ["prompt", "system", "model", "provider", "again"])
def test_any_change_is_another_question(model, change):
    llm.complete_json("q", system="s", remember=True)
    if change == "provider":
        model.name = "other"
    llm.complete_json("q2" if change == "prompt" else "q", system="s2" if change == "system" else "s", remember=True,
                      model="m2" if change == "model" else None, again=change == "again")
    assert len(model.asked) == 2


def test_what_is_not_marked_is_always_asked(model):
    llm.complete_json("q")
    llm.complete_json("q")
    assert len(model.asked) == 2


def test_what_moves_by_itself_is_not_the_question(model):
    llm.complete_json("paper + names so far", remember="paper")
    llm.complete_json("paper + more names", remember="paper")
    assert len(model.asked) == 1


def test_a_reply_that_could_not_be_used_is_not_given_back(model):
    _, res = llm.complete_json("q", remember=True)
    llm.forget(res)
    llm.complete_json("q", remember=True)
    assert len(model.asked) == 2


# --- each reading ----------------------------------------------------------


@pytest.fixture()
def project(client, db):
    pid = client.post("/api/projects", json={"name": "Cached"}).json()["id"]
    ids = []
    for i in range(4):
        names = [f"Idea {i} {w}" for w in ("alpha", "beta")]
        p = Paper(title=f"Paper {i}", year=2020 + i, abstract=f"topic{i % 2} words about thing{i} " * 4, meta={"guide": {"chunks": [
            {"name": n, "key": guide.concept_key(n), "is": f"{n} is", "page": 1, "depends_on": []} for n in names]}})
        db.add(p)
        db.flush()
        db.add(Analysis(paper_id=p.id, problem=f"problem {i}", action=f"action {i}", key_advance=f"advance {i}", methods=["shared method"]))
        ids.append(p.id)
    db.commit()
    client.post(f"/api/projects/{pid}/papers", json={"paper_ids": ids})
    yield pid, ids
    client.delete(f"/api/projects/{pid}")
    for i in ids:
        db.delete(db.get(Paper, i))
    db.commit()


def concept_answer(prompt):
    k = [guide.concept_key(f"Idea {i} alpha") for i in range(4)]
    side = lambda n, key, p: {"name": n, "bet": "b", "value": "v", "how": "h", "concepts": [key], "papers": [p]}  # noqa: E731
    if '"debates"' in prompt:
        return {"debates": [{"question": "q?", "shared": "", "crux": "", "sides": [side("a", k[0], "P1"), side("b", k[1], "P2")]}], "contrasts": []}
    if '"stops"' in prompt:
        return {"opening": "o", "stops": [{"pattern": guide.concept_key("One group"), "title": "t", "say": "s"}], "closing": "", "gaps": []}
    return {"patterns": [{"name": "One group", "members": k[:2]}, {"name": "Two group", "members": k[2:]}]}


def test_the_concepts_are_read_once_until_something_changes(client, db, project, model):
    pid, ids = project
    model.answer = concept_answer
    debates.read(db, pid)
    assert len(model.asked) == 3
    assert debates.unchanged(db, pid)
    assert "unchanged, not asked again" in debates.read(db, pid)["detail"]
    assert len(model.asked) == 3
    # Through the button: no job at all. Unless it is meant.
    assert client.post("/api/concepts/read", json={"project": pid}).json() == {"job_id": "", "unchanged": True}
    debates.read(db, pid, again=True)
    assert len(model.asked) == 6
    # A concept whose paper was read differently is a change.
    p = db.get(Paper, ids[0])
    chunks = [dict(c) for c in p.meta["guide"]["chunks"]]
    chunks[0]["is"] = "something else now"
    p.meta = {**p.meta, "guide": {**p.meta["guide"], "chunks": chunks}}
    db.commit()
    assert not debates.unchanged(db, pid)


def test_another_model_is_another_reading(db, project, model):
    pid, _ = project
    model.answer = concept_answer
    debates.read(db, pid)
    assert not debates.unchanged(db, pid, model="bigger")


def test_a_retry_pays_only_for_what_failed(db, project, model):
    pid, _ = project
    model.answer = lambda p: llm.LLMError("down") if '"debates"' in p else concept_answer(p)
    assert "contrasts: down" in debates.read(db, pid)["detail"]
    n = len(model.asked)
    model.answer = concept_answer
    assert debates.read(db, pid)["detail"].startswith("contrasts read · groups, steps unchanged")
    assert len(model.asked) == n + 1


def map_answer(prompt):
    if '"topic"' in prompt:
        g = [{"name": "Left", "papers": ["P1", "P2"]}, {"name": "Right", "papers": ["P3", "P4"]}]
        return {"topic": g, "method": g}
    return {"ties": [{"pair": i + 1, "kind": "shares", "concept": "c"} for i in range(prompt.count("PAIR "))]}


def test_the_papers_map_is_read_once_until_a_paper_changes(client, db, project, model):
    pid, ids = project
    model.answer = map_answer
    map_reading.read(db, pid)
    n = len(model.asked)
    assert map_reading.unchanged(db, pid)
    assert client.post("/api/papermap/read", json={"project": pid}).json() == {"job_id": "", "unchanged": True}
    map_reading.read(db, pid)
    assert len(model.asked) == n
    # One paper parsed again: the groups, and only its own lines, are read again.
    db.query(Analysis).filter_by(paper_id=ids[0]).one().key_advance = "a different advance"
    db.commit()
    assert not map_reading.unchanged(db, pid)
    map_reading.read(db, pid)
    pairs = "".join(a for a in model.asked[n:] if "PAIR " in a)
    assert "a different advance" in pairs
    assert all("Paper 0" in block for block in pairs.split("PAIR ")[1:] if block.startswith(tuple("123456789")))
    assert map_reading.unchanged(db, pid)


def test_a_paper_is_parsed_once(client, db, project, model):
    _, ids = project
    model.answer = {"key_advance": "read", "action": "a", "builds_on": []}
    one = client.post(f"/api/papers/{ids[0]}/analyze", json={"mine_references": False}).json()
    two = client.post(f"/api/papers/{ids[0]}/analyze", json={"mine_references": False}).json()
    assert len(model.asked) == 1 and (one["unchanged"], two["unchanged"]) == (False, True)
    assert one["analysis"]["id"] == two["analysis"]["id"]
    client.post(f"/api/papers/{ids[0]}/analyze", json={"mine_references": False, "again": True})
    assert len(model.asked) == 2


def test_a_guided_read_is_not_repeated(client, db, project, model, monkeypatch):
    _, ids = project
    p = db.get(Paper, ids[0])
    p.fulltext = "Introduction. " + "words of the paper " * 200
    db.commit()
    model.answer = lambda q: ({"outline": []} if '"outline"' in q else
                              {"kind": "innovation", "one_line": "It does.", "takeaways": [], "skeleton": [], "chunks": [{"name": "New idea", "is": "x"}]})
    guide.generate(db, p)
    n = len(model.asked)
    saved = db.get(Paper, ids[0]).meta["guide"]
    # It has named a concept of its own since; the paper has not changed.
    assert guide.read_before(db, db.get(Paper, ids[0]))
    out = guide.generate(db, db.get(Paper, ids[0]))
    assert out["unchanged"] and len(model.asked) == n
    assert db.get(Paper, ids[0]).meta["guide"] == saved
    r = client.post(f"/api/papers/{ids[0]}/guide", json={}).json()
    assert r["unchanged"] and not r["queued"]
    guide.generate(db, db.get(Paper, ids[0]), again=True)
    assert len(model.asked) > n


def test_the_app_does_not_update_a_map_nothing_changed_on(client, db, project, model, monkeypatch):
    pid, ids = project
    model.answer = lambda q: map_answer(q) if ("PAIR " in q or '"topic"' in q) else concept_answer(q)
    map_reading.read(db, pid)
    debates.read(db, pid)
    asked = []
    monkeypatch.setattr(jobs, "enqueue", lambda kind, *a, **k: asked.append(kind) or True)
    assert jobs.refresh_maps(db, SimpleNamespace(id="x"), ids[0]) == [] and asked == []
