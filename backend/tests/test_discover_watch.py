"""Discover can be turned off per project: local work has no frontier."""

from __future__ import annotations

import uuid


def test_a_project_can_stop_watching(client, db, paper):
    from backend.models import Project, ProjectPaper
    from backend.services import discover

    p = client.post("/api/projects", json={"name": f"Local {uuid.uuid4().hex[:6]}"}).json()
    db.add(ProjectPaper(project_id=p["id"], paper_id=paper))
    db.commit()
    assert p["id"] in {x["id"] for x in client.get("/api/discover").json()["projects"]}

    assert client.post(f"/api/discover/{p['id']}/watch", json={"on": False}).json() == {"watching": False}
    db.expire_all()
    assert p["id"] not in {x.id for x in discover._eligible(db)}           # the weekly run skips it
    assert p["id"] not in {x["id"] for x in client.get("/api/discover").json()["projects"]}  # Home drops it
    own = client.get("/api/discover", params={"project": p["id"]}).json()["projects"][0]
    assert own["watching"] is False and own["next_at"] == ""                 # its own tab says so
    assert client.get(f"/api/projects/{p['id']}").json()["discover"] is False

    client.post(f"/api/discover/{p['id']}/watch", json={"on": True})
    assert p["id"] in {x["id"] for x in client.get("/api/discover").json()["projects"]}
    assert db.get(Project, p["id"]) is not None
