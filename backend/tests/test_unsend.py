"""A passage that stops being an idea takes its idea out of Studio, and the
pantry reads every paper by one rule."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Annotation, Idea, Paper, Project, ProjectPaper
from backend.services import ideas as idea_svc


def _setup():
    db = SessionLocal()
    import uuid

    proj = Project(key=f"proj-{uuid.uuid4().hex[:6]}", name="Project A")
    p = Paper(title="Paper A")
    db.add_all([proj, p])
    db.flush()
    db.add(ProjectPaper(project_id=proj.id, paper_id=p.id))
    a = Annotation(paper_id=p.id, page=0, quote="q", comment="why", tags=["idea"])
    db.add(a)
    db.flush()
    i = Idea(project_id=proj.id, title="T", origin="reading", origin_ref=a.id, source_paper_ids=[p.id])
    db.add(i)
    db.commit()
    return db, proj, p, a, i


def test_deleting_the_mark_unsends_a_seed(client):
    db, _, _, a, i = _setup()
    iid = i.id
    r = client.delete(f"/api/annotations/{a.id}").json()
    assert r["unsent"] == {"removed": 1, "kept": 0}
    db.expire_all()
    assert db.get(Idea, iid) is None
    db.close()


def test_an_idea_worked_on_stays_but_leaves_the_pantry(client):
    db, _, _, a, i = _setup()
    i.hypothesis = "if FooNet then BarEnv"
    db.commit()
    aid, iid = a.id, i.id
    client.delete(f"/api/annotations/{aid}")
    db.expire_all()
    kept = db.get(Idea, iid)
    assert kept is not None and kept.origin_ref == f"unsent:{aid}"
    db.close()


def test_taking_the_bulb_off_unsends(client):
    db, _, _, a, i = _setup()
    aid, iid = a.id, i.id
    out = client.patch(f"/api/annotations/{aid}", json={"tags": []}).json()
    assert "idea" not in out["tags"]
    db.expire_all()
    assert db.get(Idea, iid) is None
    db.close()


def test_orphans_are_unsent(client):
    db, proj, p, _, _ = _setup()
    o = Idea(project_id=proj.id, title="O", origin="reading", origin_ref="ann_gone000000", source_paper_ids=[p.id])
    db.add(o)
    db.commit()
    idea_svc.unsend_orphans(db)
    db.expire_all()
    assert db.get(Idea, o.id) is None
    db.close()


def test_pantry_reading_lists_every_mark_that_says_something(client):
    db, proj, p, a, i = _setup()
    db.add_all([
        Annotation(paper_id=p.id, page=1, quote="c", role="challenge"),
        Annotation(paper_id=p.id, page=2, quote="plain"),  # says nothing: not listed
        Annotation(paper_id=p.id, page=3, quote="ai", comment="x", origin="ai"),
        Annotation(paper_id=p.id, page=4, quote="FooNet", tags=["concept:FooNet"], edition="fine"),
    ])
    db.commit()
    r = client.get(f"/api/projects/{proj.id}/pantry-reading").json()
    got = {(y["page"], y["role"], y["concept"], y["edition"]) for y in r["yours"]}
    assert got == {(1, "", "", ""), (2, "challenge", "", ""), (5, "", "FooNet", "fine")}
    db.close()
