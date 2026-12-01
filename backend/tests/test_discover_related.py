"""A find says which other projects it may belong to."""

from __future__ import annotations

import uuid


def test_the_same_find_in_two_feeds_is_marked_found_there_too(client, db, monkeypatch):
    from backend.models import FeedItem, Paper, ProjectPaper
    from backend.services import concept_space, discover_related

    monkeypatch.setattr(concept_space, "embed", lambda texts: None)   # no model in a test
    discover_related._MEMO.clear()
    a = client.post("/api/projects", json={"name": f"A {uuid.uuid4().hex[:6]}"}).json()
    b = client.post("/api/projects", json={"name": f"B {uuid.uuid4().hex[:6]}"}).json()
    for p in (a, b):
        pp = Paper(title=f"Invented paper for {p['name']}")
        db.add(pp)
        db.flush()
        db.add(ProjectPaper(project_id=p["id"], paper_id=pp.id))
    key = f"doi:10.0000/{uuid.uuid4().hex[:8]}"
    db.add(FeedItem(project_id=a["id"], key=key, title="An invented find", stage="new"))
    db.add(FeedItem(project_id=b["id"], key=key, title="An invented find", stage="new"))
    db.commit()
    row = client.get("/api/discover", params={"project": a["id"]}).json()["projects"][0]
    item = next(i for i in row["items"] if i["title"] == "An invented find")
    assert [x["id"] for x in item["also"]] == [b["id"]]
    assert item["also"][0]["why"] == "found there too"
