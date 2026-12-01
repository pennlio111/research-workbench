"""Prepared materials in the Studio kitchen live with the project."""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Project


def _project(key: str) -> str:
    db = SessionLocal()
    try:
        pr = Project(key=key, name=key, meta={"keep": 1})
        db.add(pr)
        db.commit()
        return pr.id
    finally:
        db.close()


def test_prepared_cards_round_trip_and_keep_other_meta(client):
    pid = _project("kitchen-a")
    assert client.get(f"/api/projects/{pid}/kitchen").json() == {"cards": []}
    card = {"id": "paper-x", "kind": "paper", "text": "FooNet", "from": "2025", "paperId": "x",
            "prep": {"method": "reflective prompt evolution", "mine": "try on RL"}, "inPot": False,
            "potSections": ["method"]}
    r = client.put(f"/api/projects/{pid}/kitchen", json={"cards": [card]})
    assert r.status_code == 200
    back = client.get(f"/api/projects/{pid}/kitchen").json()["cards"]
    assert back[0]["from"] == "2025" and back[0]["prep"]["method"] == "reflective prompt evolution"
    assert back[0]["potSections"] == ["method"]
    db = SessionLocal()
    try:
        assert db.get(Project, pid).meta["keep"] == 1
    finally:
        db.close()
