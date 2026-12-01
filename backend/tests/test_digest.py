"""The digest, asked about one project and about all of them.

The portfolio page is the digest with no project named. It has to count every
project's log and ideas, not only the library's papers: it used to leave those
two empty, and a portfolio that says nothing has been logged and no idea is
open, above a table of projects that have both, is the one screen in the app
contradicting itself.
"""

from __future__ import annotations

from sqlalchemy import func, select

from backend.models import Idea, Project, TNode


def _project(db, key: str) -> str:
    """A project with one logged step, the state it left from, and one open idea."""
    p = Project(key=key, name=key.replace("-", " ").title())
    db.add(p)
    db.flush()
    db.add(TNode(project_id=p.id, node_id="S1", kind="state", title="Start"))
    db.add(TNode(project_id=p.id, node_id="A1", kind="action", title="Did it"))
    db.add(Idea(project_id=p.id, title=f"an open idea in {key}"))
    db.commit()
    return p.id


def _metric(digest: dict, stage: str) -> int:
    return next(s["metric"] for s in digest["stages"] if s["key"] == stage)


def test_one_project_counts_only_its_own_log_and_ideas(client, db):
    pid = _project(db, "digest-one")
    _project(db, "digest-other")

    d = client.get(f"/api/digest?project={pid}").json()

    assert d["project"]["id"] == pid
    assert _metric(d, "log") == 1
    assert _metric(d, "decide") == 1


def test_the_portfolio_counts_every_projects_log_and_ideas(client, db):
    _project(db, "digest-a")
    _project(db, "digest-b")

    d = client.get("/api/digest").json()

    steps = db.scalar(select(func.count()).select_from(TNode).where(TNode.kind == "action"))
    open_ideas = db.scalar(
        select(func.count()).select_from(Idea).where(Idea.status.in_(["seed", "exploring"]))
    )
    assert d["project"] is None
    assert steps >= 2 and open_ideas >= 2
    assert _metric(d, "log") == steps
    assert _metric(d, "decide") == open_ideas
