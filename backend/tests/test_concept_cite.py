"""Citing a concept in your own words: @ finds or makes it, the link is by id,
and the citation reaches the concept map and the concept's takes."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Annotation, Paper, Thought
from backend.services import core_concepts as cc


def test_ensure_finds_or_makes(client):
    db = SessionLocal()
    a, made = cc.ensure(db, "Foo Signal")
    assert made and a.origin == "mine"
    b, made2 = cc.ensure(db, "foo-signals")  # same key: the same entry
    assert not made2 and b.id == a.id
    db.commit()
    assert any(h["id"] == a.id for h in cc.search(db, "foo sig"))
    db.close()


def test_a_cited_concept_reaches_map_takes_and_related(client):
    db = SessionLocal()
    c, _ = cc.ensure(db, "bar shaping")
    d, _ = cc.ensure(db, "baz credit")
    p = Paper(title="Paper A")
    db.add(p)
    db.flush()
    link = cc.cite_link(c)
    assert cc.cited(f"so {link} matters") == [c.id]
    a = Annotation(paper_id=p.id, page=2, quote="q", comment=f"this is {link}")
    t = Thought(title="T", body=f"{cc.cite_link(c)} and {cc.cite_link(d)}")
    db.add_all([a, t])
    db.commit()

    g = cc.graph(db)
    node = next(x for x in g["concepts"] if x["id"] == c.id)
    assert node["papers"][0]["paper_id"] == p.id and node["papers"][0]["mark_id"] == a.id
    assert "](" not in node["papers"][0]["here"]

    tk = cc.takes(db, c.id)
    assert any(x["mark_id"] == a.id for x in tk["comments"])
    assert any(x["thought_id"] == t.id for x in tk["notes"])

    r = cc.related(db, c.id, exclude_mark=a.id)
    assert r["papers"][0]["paper_id"] == p.id and not r["comments"]

    # Merged away, the citation follows the kept entry.
    cc.merge(db, d.id, [c.id])
    db.commit()
    db.refresh(a)
    assert cc.cited(a.comment) == [d.id]
    db.close()


def test_api(client):
    r = client.post("/api/core-concepts", json={"name": "qux loop"}).json()
    assert r["made"] and r["link"].startswith("[@qux loop](#/concepts?c=")
    assert client.post("/api/core-concepts", json={"name": "Qux loops"}).json()["made"] is False
    assert client.get("/api/core-concepts/search", params={"q": "qux"}).json()[0]["name"] == "qux loop"
    assert client.get(f"/api/core-concepts/{r['concept']['id']}/related").status_code == 200
    assert client.post("/api/core-concepts", json={"name": "  "}).status_code == 400
