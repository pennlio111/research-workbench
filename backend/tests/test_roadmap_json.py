"""The repo's .research/roadmap.json, shown read-only on Track › Roadmap.

Every repo here is a throwaway folder and every roadmap an invented one.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest

from backend.tests.test_repo_sync import tree, write


@pytest.fixture()
def folder(tmp_path) -> Path:
    d = tmp_path / "SockRepo"
    d.mkdir()
    return d


@pytest.fixture()
def make(client):
    def _make(path: str = "") -> str:
        r = client.post("/api/projects", json={"name": f"P {uuid.uuid4().hex[:8]}", "repo_path": str(path)})
        assert r.status_code == 201, r.text
        return r.json()["id"]
    return _make

ROADMAP = {
    "updated": "2026-01-05",
    "north_star": {"id": "NS", "title": "A toy robot sorts every sock in the basket", "metric": "socks paired per hour",
                   "target": "100 % paired", "depends": ["M1"]},
    "lanes": ["Vision", "Grip"],
    "nodes": [
        {"id": "V1", "lane": "Vision", "status": "done", "title": "See a sock", "resolving": "r", "why": "w",
         "refs": ["S1", "S99", "HC01"]},
        {"id": "G1", "lane": "Grip", "status": "active", "title": "Pick it up", "depends": ["V1"], "next": "n"},
        {"id": "M1", "lane": "Grip", "status": "planned", "kind": "milestone", "title": "Pair them",
         "depends": ["G1", "V1"]},
        {"id": "X1", "lane": "Folding", "status": "parked", "title": "Fold them too"},
        "junk",
    ],
    "policy": "one sock at a time",
}


def put(folder, d) -> None:
    (folder / ".research").mkdir(exist_ok=True)
    (folder / ".research" / "roadmap.json").write_text(d if isinstance(d, str) else json.dumps(d), "utf-8")


def test_no_repo_no_roadmap(client, make):
    assert client.get(f"/api/projects/{make()}/roadmap").json() == {"source": "none"}


def test_a_repo_without_one_says_so(client, make, folder):
    assert client.get(f"/api/projects/{make(folder)}/roadmap").json()["source"] == "missing"


def test_the_roadmap_is_shown(client, make, folder):
    write(folder, tree())
    put(folder, ROADMAP)
    r = client.get(f"/api/projects/{make(folder)}/roadmap").json()
    assert r["source"] == "file" and r["problems"] == []
    assert r["north_star"]["title"].startswith("A toy robot") and r["policy"] == "one sock at a time"
    assert r["lanes"] == ["Vision", "Grip", "Folding"]          # a lane only an item names still gets a row
    by = {n["id"]: n for n in r["nodes"]}
    assert set(by) == {"V1", "G1", "M1", "X1"}
    assert (by["V1"]["depth"], by["G1"]["depth"], by["M1"]["depth"]) == (0, 1, 2)
    assert r["steps"] == ["S1"]                                  # only refs this trajectory has


def test_a_broken_roadmap_is_shown_with_what_is_wrong(client, make, folder):
    bad = json.loads(json.dumps(ROADMAP))
    bad["nodes"][0]["depends"] = ["M1"]                          # a cycle
    bad["nodes"][1]["status"] = "someday"
    bad["nodes"].append({"id": "G1", "title": "again", "depends": ["Z9"]})
    put(folder, bad)
    r = client.get(f"/api/projects/{make(folder)}/roadmap").json()
    assert r["source"] == "file" and len(r["nodes"]) == 5
    said = " | ".join(r["problems"])
    assert "cycle" in said and "someday" in said and "G1 is used twice" in said and "Z9" in said


def test_not_json(client, make, folder):
    put(folder, "{not json")
    r = client.get(f"/api/projects/{make(folder)}/roadmap").json()
    assert r["source"] == "error" and "not JSON" in r["error"]


def test_advice_names_what_would_make_it_clearer(client, make, folder):
    d = json.loads(json.dumps(ROADMAP))
    d["north_star"]["target"] = ""
    d["nodes"][1]["next"] = ""                                   # G1 active, no next
    d["nodes"].append({"id": "V2", "lane": "Vision", "status": "planned", "title": "See colours", "why": "w"})
    d["nodes"].append({"id": "V3", "lane": "Vision", "status": "blocked", "title": "See in the dark",
                       "why": "w", "depends": ["V1"]})
    d["nodes"].append({"id": "G0", "lane": "Grip", "status": "rejected", "title": "Suction", "why": "w"})
    put(folder, d)
    r = client.get(f"/api/projects/{make(folder)}/roadmap").json()
    said = [a["text"] for a in r["advice"]]
    assert any("target" in t for t in said)
    assert any(t.startswith("G1 is active with no `next`") for t in said)
    adrift = next(t for t in said if t.startswith("Not on the road"))
    assert "V2" in adrift and "V3" in adrift and "G1" not in adrift and "X1" not in adrift   # parked is fine
    assert any(t.startswith("V3 is blocked") for t in said)
    assert any(t.startswith("G0 is rejected") for t in said)
    assert any(t.startswith("M1 has no `why`") for t in said)


def test_a_clean_roadmap_has_no_advice_but_goes_stale(client, make, folder):
    d = json.loads(json.dumps(ROADMAP))
    for n in d["nodes"]:
        if isinstance(n, dict):
            n.update(why="w", next="n")
    d["nodes"][3]["depends"] = ["M1"]
    put(folder, d)
    pid = make(folder)
    assert client.get(f"/api/projects/{pid}/roadmap").json()["advice"] == []
    write(folder, tree(5))                                       # steps dated after "updated"
    d["updated"] = "2025-12-01"
    put(folder, d)
    said = [a["text"] for a in client.get(f"/api/projects/{pid}/roadmap").json()["advice"]]
    assert any("steps were logged after" in t for t in said)
