"""A new project can start a new repo: the folder, git init, a README."""

from __future__ import annotations

import shutil
import tempfile
import uuid
from pathlib import Path

import pytest


@pytest.fixture()
def where():
    d = Path(tempfile.mkdtemp(prefix="wb-newrepo-"))
    yield d
    shutil.rmtree(d, ignore_errors=True)


def test_a_new_project_starts_a_new_repo(client, where):
    target = where / "fresh"
    name = f"Fresh {uuid.uuid4().hex[:6]}"
    r = client.post("/api/projects", json={"name": name, "description": "An invented test project.",
                                           "repo_path": str(target), "new_repo": True, "hook": True})
    assert r.status_code == 201, r.text
    assert (target / ".git").is_dir()
    assert (target / "README.md").read_text().startswith(f"# {name}")
    assert r.json()["repo_path"]
    assert r.json()["hook"].startswith("installed")


def test_a_new_repo_will_not_overwrite_a_folder_with_things_in_it(client, where):
    (where / "busy").mkdir()
    (where / "busy" / "keep.txt").write_text("mine")
    r = client.post("/api/projects", json={"name": f"Busy {uuid.uuid4().hex[:6]}",
                                           "repo_path": str(where / "busy"), "new_repo": True})
    assert r.status_code == 400
    assert (where / "busy" / "keep.txt").read_text() == "mine"


def test_a_project_from_a_folder_keeps_the_description(client, where):
    (where / "old").mkdir()
    (where / "old" / "README.md").write_text("# Old\n\nSomething invented.\n")
    r = client.post("/api/projects/adopt", json={"repo_path": str(where / "old"), "name": f"Old {uuid.uuid4().hex[:6]}",
                                                 "description": "What it is for.", "hook": False})
    assert r.status_code == 201, r.text
    assert r.json()["project"]["description"] == "What it is for."


ROADMAP = """# Invented roadmap

## Baseline
Reproduce the reference numbers.

## Ablate the search depth
- depth 1, 2, 4
- report wall time too

## Write it up
"""


def test_roadmap_items_are_headings_or_bullets():
    from backend.services.roadmap_md import parse

    assert [t for t, _ in parse(ROADMAP)] == ["Baseline", "Ablate the search depth", "Write it up"]
    assert "depth 1, 2, 4" in parse(ROADMAP)[1][1]
    bullets = parse("- [ ] First thing\n  with a note\n- Second thing\n")
    assert bullets == [("First thing", "with a note"), ("Second thing", "")]


def test_a_new_project_keeps_its_readme_and_plans_its_roadmap(client, where):
    name = f"Planned {uuid.uuid4().hex[:6]}"
    r = client.post("/api/projects", json={
        "name": name, "readme": "# Planned\n\nAn invented project.", "roadmap": ROADMAP,
        "repo_path": str(where / "planned"), "new_repo": True})
    assert r.status_code == 201, r.text
    p = r.json()
    assert p["readme"].startswith("# Planned") and p["planned"] == 3
    assert (where / "planned" / "README.md").read_text().startswith("# Planned")
    assert (where / "planned" / "ROADMAP.md").exists()
    ideas = client.get("/api/ideas", params={"project": p["id"]}).json()
    chain = {i["title"]: i["after"] for i in ideas}
    first = next(i for i in ideas if i["title"] == "Baseline")
    assert chain["Baseline"] == "S1"
    assert chain["Ablate the search depth"] == first["id"]


def test_a_folder_lends_its_readme_without_being_touched(client, where):
    (where / "lent").mkdir()
    (where / "lent" / "README.md").write_text("# Lent\n\nInvented words.\n")
    r = client.post("/api/projects/adopt", json={"repo_path": str(where / "lent"), "name": f"Lent {uuid.uuid4().hex[:6]}", "hook": False})
    assert r.json()["project"]["readme"].startswith("# Lent")
    assert sorted(x.name for x in (where / "lent").iterdir()) == ["README.md"]


def test_the_readme_can_be_edited_later(client):
    p = client.post("/api/projects", json={"name": f"Later {uuid.uuid4().hex[:6]}"}).json()
    r = client.patch(f"/api/projects/{p['id']}", json={"readme": "Now it has one."})
    assert r.json()["readme"] == "Now it has one."


def test_a_hook_can_be_added_after_the_project_was_made(client, where):
    p = client.post("/api/projects", json={"name": f"Hooked {uuid.uuid4().hex[:6]}",
                                           "repo_path": str(where / "hooked"), "new_repo": True}).json()
    assert client.get(f"/api/projects/{p['id']}/repo").json()["hook"] is False
    assert client.post(f"/api/projects/{p['id']}/hook").json()["hook"].startswith("installed")
    assert client.get(f"/api/projects/{p['id']}/repo").json()["hook"] is True
