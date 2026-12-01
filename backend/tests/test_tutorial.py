"""The tutorial project loads whole, once, and every page has something on it."""

from __future__ import annotations


def test_the_tutorial_loads_once_with_everything_on_it(client):
    first = client.post("/api/demo/tutorial").json()
    again = client.post("/api/demo/tutorial").json()
    assert first == again                     # a second click finds it, not a copy

    pid = first["id"]
    papers = client.get("/api/papers", params={"project": pid}).json()["papers"]
    states = {p["title"][:12]: p["status"] for p in papers}
    # One paper in every column of the reading board, and one left undecided.
    assert set(states.values()) == {"unread", "to_read", "reading", "paused", "read"}

    ideas = client.get("/api/ideas", params={"project": pid}).json()
    by = {i["title"]: i for i in ideas}
    assert by["Curriculum by carry-chain length"]["after"] == "S3"   # on the roadmap
    assert by["Carries might grok on their own schedule"]["origin"] == "reading"  # orange on the board

    # None of it is your work, so none of it is on your home page.
    made_up = set(states) and {p["title"] for p in papers}
    home = client.get("/api/home").json()
    assert home["tutorial"] == pid
    assert pid not in [p["id"] for p in home["projects"]]
    assert not made_up & {q["title"] for q in home["queue"]}
    assert not made_up & {a["title"] for a in home["added"]}
    assert not made_up & {r["title"] for r in home["resume"]}


def test_a_failed_job_can_be_dismissed_but_not_one_in_flight(client, db):
    from backend.models import Job

    failed = Job(kind="discussion", label="review", status="error", detail="boom")
    running = Job(kind="cluster", label="regroup", status="running")
    db.add_all([failed, running])
    db.commit()
    assert client.delete(f"/api/jobs/{running.id}").status_code == 409
    assert client.delete(f"/api/jobs/{failed.id}").json() == {"ok": True}
    assert client.delete(f"/api/jobs/{failed.id}").status_code == 404
