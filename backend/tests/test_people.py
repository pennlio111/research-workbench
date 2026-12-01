"""The library by its people: who is who, the map, the list, the lookup."""

from backend.db import SessionLocal
from backend.models import Paper
from backend.services import metadata, people


def _add(db, title, authors, year=2020, doi="", meta=None):
    p = Paper(title=title, authors=authors, year=year, doi=doi, meta=meta or {})
    db.add(p)
    db.commit()
    return p.id


def test_name_key_folds_accents_and_initials():
    assert people.name_key("Jürgen  Schmidhuber") == "jurgen schmidhuber"
    assert people._initial_key(people.name_key("Ada-Mae Quill")) == "a m quill"
    assert people.display_name("Quill, Ada") == "Ada Quill"


def test_graph_joins_initials_and_counts_ties(client):
    db = SessionLocal()
    ids = []
    try:
        ids.append(_add(db, "Widget Learning I", ["Ada Quill", "Bo Tern"], 2019))
        ids.append(_add(db, "Widget Learning II", ["A. Quill", "Bo Tern", "Cy Vale"], 2021))
        ids.append(_add(db, "Unrelated", ["Cy Vale"], 2022))
        g = people.graph(db, min_papers=2)
        byname = {n["name"]: n for n in g["nodes"]}
        assert byname["Ada Quill"]["count"] == 2           # "A. Quill" is the same person
        assert byname["Cy Vale"]["first"] == 2021 and byname["Cy Vale"]["last"] == 2022
        tie = {(e["a"], e["b"]): e["w"] for e in g["edges"]}
        a, b = sorted([byname["Ada Quill"]["id"], byname["Bo Tern"]["id"]])
        assert tie[(a, b)] == 2
        listed = people.authors(db, q="quill")["authors"]
        assert [r["name"] for r in listed] == ["Ada Quill"] and len(listed[0]["papers"]) == 2
    finally:
        db.query(Paper).filter(Paper.id.in_(ids)).delete(synchronize_session=False)
        db.commit()
        db.close()


def test_labs_come_from_looked_up_authorships(client):
    db = SessionLocal()
    shp = [{"name": "Ada Quill", "id": "https://openalex.org/A1", "labs": ["Lab North"]},
           {"name": "Bo Tern", "id": "https://openalex.org/A2", "labs": ["Lab South"]}]
    ids = [_add(db, f"Shared {i}", ["Ada Quill", "Bo Tern"], meta={"authorships": shp}) for i in range(2)]
    try:
        g = people.graph(db, kind="labs", min_papers=2)
        names = {n["name"] for n in g["nodes"]}
        assert {"Lab North", "Lab South"} <= names
        assert any({e["a"], e["b"]} == {"Lab North", "Lab South"} and e["w"] == 2 for e in g["edges"])
    finally:
        db.query(Paper).filter(Paper.id.in_(ids)).delete(synchronize_session=False)
        db.commit()
        db.close()


def test_enrich_keeps_authorships_by_doi(client, monkeypatch):
    db = SessionLocal()
    pid = _add(db, "Looked Up", ["Ada Quill"], doi="10.9999/widget.1")

    class R:
        status_code = 200

        def json(self):
            return {"results": [{"doi": "https://doi.org/10.9999/widget.1", "authorships": [
                {"author": {"id": "https://openalex.org/A1", "display_name": "Ada Quill"},
                 "institutions": [{"display_name": "Lab North"}]}]}]}

    monkeypatch.setattr(metadata, "_get", lambda *a, **k: R())
    try:
        got = people.enrich(db)
        assert got["done"] >= 1
        db.expire_all()
        assert db.get(Paper, pid).meta["authorships"][0]["labs"] == ["Lab North"]
    finally:
        db.query(Paper).filter(Paper.id == pid).delete(synchronize_session=False)
        db.commit()
        db.close()


def test_people_endpoints_answer(client):
    assert "nodes" in client.get("/api/people/graph?kind=labs").json()
    assert "authors" in client.get("/api/people/authors?q=zzzz-nobody").json()
