"""Sub-projects set by hand: a parent, none, or the repo's word; no loops."""

from __future__ import annotations

import uuid


def _new(client, name, **kw):
    r = client.post("/api/projects", json={"name": f"{name} {uuid.uuid4().hex[:6]}", **kw})
    assert r.status_code == 201, r.text
    return r.json()


def test_a_project_is_made_and_moved_under_another(client):
    top = _new(client, "Top")
    kid = _new(client, "Kid", parent=top["key"])
    assert kid["parent"] == top["key"] and kid["parent_source"] == "settings"

    other = _new(client, "Other")
    r = client.patch(f"/api/projects/{kid['id']}", json={"parent": other["key"]})
    assert r.json()["parent"] == other["key"]

    r = client.patch(f"/api/projects/{kid['id']}", json={"parent": ""})
    assert r.json()["parent"] == "" and r.json()["parent_source"] == "settings"

    r = client.patch(f"/api/projects/{kid['id']}", json={"parent": "@repo"})
    assert r.json()["parent"] == "" and r.json()["parent_source"] == ""


def test_no_loops(client):
    a = _new(client, "A")
    b = _new(client, "B", parent=a["key"])
    assert client.patch(f"/api/projects/{a['id']}", json={"parent": b["key"]}).status_code == 400
    assert client.patch(f"/api/projects/{a['id']}", json={"parent": a["key"]}).status_code == 400
