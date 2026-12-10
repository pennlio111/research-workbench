"""Projects and their S -> A -> O trajectories."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import (ClusterRun, Idea, Note, Paper, Project, ProjectPaper, RepoSync, TEdge,
                      Thought, TNode, utcnow)
from ..services import graphlayout, repo, repo_log, repo_sync, roadmap_json, roadmap_md, trajectory_io

router = APIRouter(tags=["projects"])

ARTIFACT_NODE = "__artifacts__"


def slugify(s: str) -> str:
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", (s or "").lower())).strip("-") or "project"


def get_project(db: Session, pid: str) -> Project:
    p = db.get(Project, pid)
    if p is None:
        p = db.scalar(select(Project).where(Project.key == pid))
    if p is None:
        raise HTTPException(404, f"no project '{pid}'")
    return p


def _writable(db: Session, p: Project) -> None:
    try:
        repo_sync.require_writable(db, p)
    except repo_sync.ReadOnly as e:
        raise HTTPException(409, str(e))


def _project_stats(db: Session, p: Project) -> dict[str, Any]:
    nodes = db.scalar(
        select(func.count()).select_from(TNode)
        .where(TNode.project_id == p.id, TNode.kind != "registry")
    ) or 0
    # What was done. States and observations surround it and are not steps.
    steps = db.scalar(
        select(func.count()).select_from(TNode)
        .where(TNode.project_id == p.id, TNode.kind == "action")
    ) or 0
    papers = db.scalar(
        select(func.count()).select_from(ProjectPaper).where(ProjectPaper.project_id == p.id)
    ) or 0
    ideas = db.scalar(
        select(func.count()).select_from(Idea)
        .where(Idea.project_id == p.id, Idea.status.in_(["seed", "exploring"]))
    ) or 0
    # The star shelf, narrowed to this project. A star is one column on the
    # paper and means the same thing wherever it is filed, so this is not a
    # second kind of star — it is the same shelf asked about one project. It
    # rides with the other counts because the button that offers it is only
    # worth drawing when there is something behind it.
    starred = db.scalar(
        select(func.count()).select_from(ProjectPaper)
        .join(Paper, Paper.id == ProjectPaper.paper_id)
        .where(ProjectPaper.project_id == p.id, Paper.starred != 0)
    ) or 0
    # Thoughts filed under no project are counted for every project, because
    # they are: an unfiled thought is one you decided belongs to you rather
    # than to a piece of work, and it is exactly as relevant here as anywhere.
    thoughts = db.scalar(
        select(func.count()).select_from(Thought)
        .where(Thought.archived == 0, Thought.seen_in(p.id),
               Thought.tags.notlike('%"verdict"%'))  # a take is not a note
    ) or 0
    # When work last happened in it: a step logged, a paper filed, an idea
    # touched. `updated_at` is the project row's own and moves only when the
    # project is renamed or re-described, which is not what "recent" means.
    last_active = max(filter(None, [
        p.updated_at,
        db.scalar(select(func.max(TNode.created_at)).where(TNode.project_id == p.id)),
        db.scalar(select(func.max(ProjectPaper.added_at)).where(ProjectPaper.project_id == p.id)),
        db.scalar(select(func.max(Idea.updated_at)).where(Idea.project_id == p.id)),
    ]), default="")
    return {"node_count": int(nodes), "step_count": int(steps), "paper_count": int(papers), "open_ideas": int(ideas),
            "starred_count": int(starred), "thought_count": int(thoughts), "last_active": last_active,
            "log_here": repo_sync.writable(db, p), "parent": _parent_key(db, p),
            "parent_source": _parent_source(db, p),
            # The app's status and the repo's own word, read together.
            "state": repo_sync.effective_status(p, db.get(RepoSync, p.id)),
            "repo_status": repo_sync.status_of(db.get(RepoSync, p.id)) if p.repo_path else "",
            "repo_state": repo_sync.repo_state(db.get(RepoSync, p.id)) if p.repo_path else ""}


def _resolve(db: Session, ref: str) -> Project | None:
    """A project named by key, by its slug, or by name — how a project.json may spell it."""
    if not ref:
        return None
    return (db.scalar(select(Project).where(Project.key == ref))
            or db.scalar(select(Project).where(Project.key == slugify(ref)))
            or db.scalar(select(Project).where(Project.name == ref)))


#: Set in the project's settings, `meta["parent"]` wins over what a repo's
#: .research/project.json says: a parent's key, or "" for none on purpose.
#: Absent, the repo's word stands.
def _parent_ref(db: Session, p: Project) -> str:
    meta = p.meta or {}
    if "parent" in meta:
        return str(meta.get("parent") or "")
    return repo_sync.parent_of(db.get(RepoSync, p.id)) if p.repo_path else ""


def _parent_key(db: Session, p: Project) -> str:
    """The key of the project this one is a sub-project of, or "". A parent that
    does not exist, or names the project itself, is no parent."""
    ref = _parent_ref(db, p)
    if not ref:
        return ""
    parent = _resolve(db, ref)
    return parent.key if parent is not None and parent.id != p.id else ""


def _parent_source(db: Session, p: Project) -> str:
    """Where the parent comes from: "settings", "repo", or "" (none)."""
    if "parent" in (p.meta or {}):
        return "settings"
    return "repo" if _parent_key(db, p) else ""


def _set_parent(db: Session, p: Project, ref: str | None) -> None:
    """Make `p` a sub-project of `ref` ("" none; None follow the repo again).
    Refuses itself and anything below it — a project cannot sit inside its own
    sub-project."""
    meta = dict(p.meta or {})
    if ref is None:
        meta.pop("parent", None)
        p.meta = meta
        return
    if ref:
        parent = _resolve(db, ref)
        if parent is None:
            raise HTTPException(404, f"no project '{ref}'")
        up, seen = parent, set()
        while up is not None and up.id not in seen:
            if up.id == p.id:
                raise HTTPException(400, f"{parent.name} is inside {p.name} — that would make a loop")
            seen.add(up.id)
            k = _parent_key(db, up)
            up = _resolve(db, k) if k else None
        ref = parent.key
    meta["parent"] = ref
    p.meta = meta


def _discover_children(db: Session) -> list[str]:
    """Adopt every sub-project folder that has landed in a bound repo and is not
    a project yet. A sub-project is a folder with its own .research/project.json
    naming a `parent` that exists (research-log/1.2). Returns the new keys."""
    made: list[str] = []
    bound = [p for p in db.scalars(select(Project).where(Project.repo_path != "")).all()]
    for p in bound:
        root = repo_sync.folder_of(p)
        if root is None or not root.is_dir():
            continue
        for sub, card in repo_sync.child_folders(root):
            parent = _resolve(db, str(card.get("parent")).strip())
            if parent is None:
                continue   # names nothing here (yet): not adopted, not an error
            if any(q.repo_path and repo.same_folder(q.repo_path, sub)
                   for q in db.scalars(select(Project).where(Project.repo_path != "")).all()):
                continue
            q, _, _ = _adopt_folder(db, sub, str(card.get("name") or ""), "research")
            made.append(q.key)
    return made


# --------------------------------------------------------------------------
# CRUD
# --------------------------------------------------------------------------


class ProjectIn(BaseModel):
    name: str
    key: str | None = None
    description: str = ""
    kind: str = "research"
    repo_path: str = ""
    accent: str = "cyan"
    # Where the work actually stands today. A project that starts from a node
    # called "Start" with nothing in it teaches the model nothing and gives you
    # nothing to branch from — most real projects begin mid-stream.
    start_title: str = ""
    start_summary: str = ""
    known_issues: list[str] = Field(default_factory=list)
    #: Make `repo_path` as a new repo (folder, git init, README) first.
    new_repo: bool = False
    #: Fold commits in that repo into the log (a post-commit hook).
    hook: bool = False
    #: Markdown, both optional: the README kept with the project, and a
    #: roadmap whose items become planned steps after the starting state.
    readme: str = ""
    roadmap: str = ""
    #: Make it a sub-project of this one (a key), from the start.
    parent: str = ""


class ProjectPatch(BaseModel):
    name: str | None = None
    description: str | None = None
    kind: str | None = None
    repo_path: str | None = None
    status: str | None = None
    accent: str | None = None
    current_state: str | None = None
    readme: str | None = None
    #: A parent project's key, "" for none, "@repo" to follow the repo again.
    parent: str | None = None


README_MAX = 40_000


def _set_readme(p: Project, text: str) -> None:
    # A new dict, so the JSON column sees the change.
    p.meta = {**(p.meta or {}), "readme": (text or "").strip()[:README_MAX]}


@router.get("/projects")
def list_projects(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    # A sub-project that landed in a bound repo shows up with no command run,
    # and every card is re-read (by hash) so `parent` and the board stay fresh.
    if _discover_children(db):
        db.expire_all()
    for p in db.scalars(select(Project).where(Project.repo_path != "")).all():
        repo_sync.refresh_card(p.id)
    db.expire_all()
    rows = db.scalars(select(Project)).all()
    out = [p.to_dict(_project_stats(db, p)) for p in rows]
    # Most recently worked on first, so the portfolio and the rail lead with
    # where you were.
    return sorted(out, key=lambda d: d["last_active"], reverse=True)


@router.post("/projects", status_code=201)
def create_project(body: ProjectIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    key = slugify(body.key or body.name)
    if db.scalar(select(Project).where(Project.key == key)):
        raise HTTPException(409, f"a project with key '{key}' already exists")
    if body.new_repo:
        if not body.repo_path.strip():
            raise HTTPException(400, "say where the new repo goes")
        try:
            repo.start_repo(Path(body.repo_path).expanduser(), body.name, body.description,
                            readme=body.readme, roadmap=body.roadmap)
        except ValueError as e:
            raise HTTPException(400, str(e))
    p = Project(key=key, name=body.name, description=body.description, kind=body.kind,
                accent=body.accent)
    db.add(p)
    db.flush()
    repo_sync.set_repo(db, p, body.repo_path)
    # Every project starts from a state, so the first action has somewhere to hang.
    db.add(TNode(
        project_id=p.id, node_id="S1", kind="state",
        title=body.start_title or "Start",
        summary=body.start_summary or body.description or "Initial state.",
        status="default",
        payload={"known_issues": [k for k in body.known_issues if k.strip()]},
    ))
    p.current_state = "S1"
    p.counters = {"S": 1, "A": 0, "O": 0}
    if body.readme.strip():
        _set_readme(p, body.readme)
    if body.parent.strip():
        _set_parent(db, p, body.parent.strip())
    db.flush()
    planned = roadmap_md.add(db, p, body.roadmap) if body.roadmap.strip() else 0
    db.commit()
    loaded = repo_sync.refresh(p.id)
    db.expire_all()
    hook = ""
    if body.hook and p.repo_path and repo_sync.writable(db, p):
        hook = repo.install_commit_hook(Path(p.repo_path).expanduser())
    return p.to_dict(_project_stats(db, p) | {"loaded": loaded, "hook": hook, "planned": planned})


@router.get("/projects/{pid}")
def read_project(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    return p.to_dict(_project_stats(db, p))


@router.patch("/projects/{pid}")
def patch_project(pid: str, body: ProjectPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    data = body.model_dump(exclude_none=True)
    path = data.pop("repo_path", None)
    if "readme" in data:
        _set_readme(p, data.pop("readme"))
    if "parent" in data:
        ref = data.pop("parent")
        _set_parent(db, p, None if ref == "@repo" else ref)
    if "current_state" in data:
        _writable(db, p)
    for k, v in data.items():
        setattr(p, k, v)
    if path is not None:
        repo_sync.set_repo(db, p, path)
    p.updated_at = utcnow()
    db.commit()
    if path:
        repo_sync.refresh(p.id)
        db.expire_all()
    return p.to_dict(_project_stats(db, p))


@router.delete("/projects/{pid}")
def delete_project(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The project goes; nothing you wrote or collected goes with it.

    Its trajectory, ideas and discussions cascade away. Its papers stay in the
    library, only unfiled from it. Notes and thoughts hold no foreign key to
    the project, so they are unfiled explicitly rather than left pointing at
    a project that no longer exists, which no view would ever show again.
    """
    p = get_project(db, pid)
    papers = db.scalar(
        select(func.count()).select_from(ProjectPaper).where(ProjectPaper.project_id == p.id)
    ) or 0
    db.execute(update(Note).where(Note.project_id == p.id).values(project_id=""))
    # A note filed here and elsewhere keeps its other projects; only one
    # filed here alone becomes unfiled.
    for t in db.scalars(select(Thought).where(Thought.filed_in(p.id))).all():
        t.file_under([f.project_id for f in t.filings if f.project_id != p.id])
    db.flush()
    db.execute(delete(ClusterRun).where(ClusterRun.project_id == p.id))
    db.delete(p)
    db.commit()
    return {"deleted": p.id, "papers_unfiled": int(papers)}


# --------------------------------------------------------------------------
# membership
# --------------------------------------------------------------------------


class MembershipIn(BaseModel):
    paper_ids: list[str]
    relevance: int = 0
    role: str = ""


@router.post("/projects/{pid}/papers")
def add_papers(pid: str, body: MembershipIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    added = 0
    for paper_id in body.paper_ids:
        if db.get(Paper, paper_id) is None:
            continue
        link = db.get(ProjectPaper, {"project_id": p.id, "paper_id": paper_id})
        if link is None:
            db.add(ProjectPaper(project_id=p.id, paper_id=paper_id,
                                relevance=body.relevance, role=body.role))
            added += 1
        else:
            link.relevance = body.relevance or link.relevance
            link.role = body.role or link.role
    db.commit()
    return {"added": added, "project": p.key}


@router.delete("/projects/{pid}/papers/{paper_id}")
def remove_paper(pid: str, paper_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    db.execute(delete(ProjectPaper).where(ProjectPaper.project_id == p.id,
                                          ProjectPaper.paper_id == paper_id))
    db.commit()
    return {"removed": paper_id}


class MoveIn(BaseModel):
    paper_ids: list[str]
    from_project: str = ""  # "" — put it on this desk, leave the other desks alone


@router.post("/projects/{pid}/papers/move")
def move_papers(pid: str, body: MoveIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Carry a paper's membership from one project to another.

    A client could do this with the two calls it already has — add here, remove
    there — and it would be wrong twice over. Between the calls the paper is in
    both projects, or in neither if the second one fails, and a shelf that is
    briefly lying about itself is a shelf you stop trusting. And the membership
    row carries `relevance` and `role`: the judgement of why this paper is on
    this project's desk, which is the part that took thought. Add-then-remove
    drops it on the floor and hands you a blank membership. A move keeps it.
    """
    target = get_project(db, pid)
    source = get_project(db, body.from_project) if body.from_project else None
    if source is not None and source.id == target.id:
        raise HTTPException(400, "that is the project it is already in")

    moved = merged = 0
    for paper_id in body.paper_ids:
        if db.get(Paper, paper_id) is None:
            continue
        old = (db.get(ProjectPaper, {"project_id": source.id, "paper_id": paper_id})
               if source is not None else None)
        link = db.get(ProjectPaper, {"project_id": target.id, "paper_id": paper_id})
        if link is None:
            db.add(ProjectPaper(project_id=target.id, paper_id=paper_id,
                                relevance=old.relevance if old is not None else 0,
                                role=old.role if old is not None else ""))
            moved += 1
        else:
            # Already on the destination's desk. What the destination decided
            # about the paper stands; the arriving judgement fills only what it
            # left unset, so a move can never quietly overwrite a rating.
            if old is not None:
                link.relevance = link.relevance or old.relevance
                link.role = link.role or old.role
            merged += 1
        if old is not None:
            db.delete(old)
    db.commit()
    return {"moved": moved, "merged": merged, "total": moved + merged,
            "project": target.key, "name": target.name}


# --------------------------------------------------------------------------
# trajectory
# --------------------------------------------------------------------------


def _next_id(p: Project, kind_letter: str) -> str:
    counters = dict(p.counters or {"S": 0, "A": 0, "O": 0})
    counters[kind_letter] = int(counters.get(kind_letter, 0)) + 1
    p.counters = counters
    return f"{kind_letter}{counters[kind_letter]}"


@router.get("/projects/{pid}/trajectory")
def trajectory(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    nodes = db.scalars(
        select(TNode).where(TNode.project_id == p.id, TNode.kind != "registry")
        .order_by(TNode.created_at)
    ).all()
    edges = db.scalars(select(TEdge).where(TEdge.project_id == p.id)).all()

    node_dicts = [n.to_dict() for n in nodes]
    by_id = {n["node_id"]: n for n in node_dicts}
    edge_dicts = [e.to_dict() for e in edges
                  if e.src in by_id and e.dst in by_id]
    if not edge_dicts:  # derive the spine from parent pointers
        for n in node_dicts:
            if n["parent"] and n["parent"] in by_id:
                kind = {"action": "executes", "observation": "yields"}.get(n["kind"], "transitions")
                edge_dicts.append({"src": n["parent"], "dst": n["node_id"], "kind": kind})

    # The graph is keyed on the human-facing id (S12/A7), not the row id — the
    # edges reference those. Spread first so `id` is not clobbered.
    laid = graphlayout.layout(
        [{**n, "id": n["node_id"], "db_id": n["id"]} for n in node_dicts],
        edge_dicts, x_gap=220, y_gap=76,
    )
    return {
        "project": p.to_dict(_project_stats(db, p)),
        "sync": repo_sync.state(db, p) if p.repo_path else None,
        "nodes": laid["nodes"],
        "edges": laid["edges"],
        "layers": laid["layers"],
        "depth": laid["depth"],
        "size": laid["size"],
    }


class NodeIn(BaseModel):
    kind: str  # state | action | observation
    title: str
    summary: str = ""
    parent: str = ""
    status: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    paper_ids: list[str] = Field(default_factory=list)


@router.post("/projects/{pid}/nodes", status_code=201)
def add_node(pid: str, body: NodeIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    _writable(db, p)
    letter = {"state": "S", "action": "A", "observation": "O"}.get(body.kind)
    if not letter:
        raise HTTPException(400, "kind must be state, action or observation")
    node = TNode(
        project_id=p.id, node_id=_next_id(p, letter), kind=body.kind, title=body.title,
        summary=body.summary, parent=body.parent or (p.current_state if body.kind == "action" else ""),
        status=body.status or ("default" if body.kind == "state" else "complete"),
        payload=body.payload,
    )
    db.add(node)
    db.flush()
    _link_papers(db, node, body.paper_ids)
    if node.parent:
        kind = {"action": "executes", "observation": "yields"}.get(body.kind, "transitions")
        db.add(TEdge(project_id=p.id, src=node.parent, dst=node.node_id, kind=kind))
    if body.kind == "state":
        p.current_state = node.node_id
    p.updated_at = utcnow()
    db.commit()
    return node.to_dict()


def _link_papers(db: Session, node: TNode, paper_ids: list[str]) -> None:
    for pid_ in paper_ids or []:
        paper = db.get(Paper, pid_)
        if paper is not None and paper not in node.papers:
            node.papers.append(paper)


class SpentIn(BaseModel):
    """Hours that were measured or noted. One left out was not recorded."""

    human_h: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    agent_h: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    machine_h: float | None = Field(default=None, ge=0, allow_inf_nan=False)


class AdvanceIn(BaseModel):
    """Log one full step: an action taken from a state, what was observed, and
    the state it left behind. Mirrors the plugin's `trajectory sync`."""

    from_state: str = ""
    action_title: str
    hypothesis: str = ""
    commands: list[str] = Field(default_factory=list)
    observation_title: str = ""
    observation_summary: str = ""
    metrics: dict[str, Any] = Field(default_factory=dict)
    verdict: str = "neutral"  # success | dead_end | insight | neutral | pending
    new_state_title: str = ""
    new_state_summary: str = ""
    # What the step leaves unresolved. These surface as the project's loose
    # ends, which is how a log stops being a diary and starts being a to-do.
    open_questions: list[str] = Field(default_factory=list)
    known_issues: list[str] = Field(default_factory=list)
    paper_ids: list[str] = Field(default_factory=list)
    idea_id: str = ""
    spent: SpentIn | None = None


@router.post("/projects/{pid}/advance", status_code=201)
def advance(pid: str, body: AdvanceIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    return apply_advance(db, get_project(db, pid), body)


def apply_advance(db: Session, p: Project, body: AdvanceIn) -> dict[str, Any]:
    """Write one step into the trajectory.

    Shared with the background logger, so a step typed into the capture box and
    a step posted by a script land as exactly the same thing.
    """
    _writable(db, p)
    from_state = body.from_state or p.current_state
    if not from_state or db.scalar(
        select(TNode).where(TNode.project_id == p.id, TNode.node_id == from_state)
    ) is None:
        raise HTTPException(400, f"from_state '{from_state}' does not exist in this project")

    action = TNode(project_id=p.id, node_id=_next_id(p, "A"), kind="action",
                   title=body.action_title, summary=body.hypothesis, parent=from_state,
                   status="complete",
                   payload={"hypothesis": body.hypothesis, "commands": body.commands})
    spent = body.spent.model_dump(exclude_none=True) if body.spent else {}
    if spent:
        action.payload = {**action.payload, "spent": spent}
    db.add(action)
    db.flush()
    _link_papers(db, action, body.paper_ids)
    db.add(TEdge(project_id=p.id, src=from_state, dst=action.node_id, kind="executes"))
    made = {"action": action.node_id}

    if body.observation_title:
        obs = TNode(project_id=p.id, node_id=_next_id(p, "O"), kind="observation",
                    title=body.observation_title, summary=body.observation_summary,
                    parent=action.node_id, status=body.verdict,
                    payload={"metrics": body.metrics, "verdict": body.verdict})
        db.add(obs)
        db.flush()
        db.add(TEdge(project_id=p.id, src=action.node_id, dst=obs.node_id, kind="yields"))
        made["observation"] = obs.node_id

        if body.new_state_title:
            st = TNode(project_id=p.id, node_id=_next_id(p, "S"), kind="state",
                       title=body.new_state_title, summary=body.new_state_summary,
                       parent=action.node_id,
                       status="dead_end" if body.verdict == "dead_end" else "default",
                       payload={"open_questions": body.open_questions,
                                "known_issues": body.known_issues})
            db.add(st)
            db.flush()
            db.add(TEdge(project_id=p.id, src=obs.node_id, dst=st.node_id, kind="transitions"))
            obs.payload = {**(obs.payload or {}), "leads_to_state": st.node_id}
            p.current_state = st.node_id
            made["state"] = st.node_id

    if body.idea_id:
        idea = db.get(Idea, body.idea_id)
        if idea is not None:
            idea.status = "committed"
            idea.promoted_node = action.node_id

    p.updated_at = utcnow()
    db.commit()
    return {"created": made, "current_state": p.current_state}


class NodePatch(BaseModel):
    title: str | None = None
    summary: str | None = None
    status: str | None = None
    payload: dict[str, Any] | None = None
    paper_ids: list[str] | None = None


@router.patch("/projects/{pid}/nodes/{node_id}")
def patch_node(pid: str, node_id: str, body: NodePatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    _writable(db, p)
    node = db.scalar(select(TNode).where(TNode.project_id == p.id, TNode.node_id == node_id))
    if node is None:
        raise HTTPException(404, f"no node '{node_id}' in {p.key}")
    data = body.model_dump(exclude_none=True)
    paper_ids = data.pop("paper_ids", None)
    for k, v in data.items():
        setattr(node, k, v)
    if paper_ids is not None:
        node.papers.clear()
        _link_papers(db, node, paper_ids)
    p.updated_at = utcnow()
    db.commit()
    return node.to_dict()


@router.delete("/projects/{pid}/nodes/{node_id}")
def delete_node(pid: str, node_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    _writable(db, p)
    node = db.scalar(select(TNode).where(TNode.project_id == p.id, TNode.node_id == node_id))
    if node is None:
        raise HTTPException(404, f"no node '{node_id}'")
    children = db.scalars(select(TNode).where(TNode.project_id == p.id, TNode.parent == node_id)).all()
    if children:
        raise HTTPException(
            409,
            f"{node_id} has {len(children)} child node(s): "
            + ", ".join(c.node_id for c in children)
            + ". Delete or reparent them first — history is not silently dropped.",
        )
    db.execute(delete(TEdge).where(TEdge.project_id == p.id,
                                   (TEdge.src == node_id) | (TEdge.dst == node_id)))
    db.delete(node)
    if p.current_state == node_id:
        p.current_state = node.parent or ""
    db.commit()
    return {"deleted": node_id}


@router.post("/projects/{pid}/jump/{node_id}")
def jump(pid: str, node_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Backtrack: make an earlier state the one new actions branch from."""
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    _writable(db, p)
    node = db.scalar(select(TNode).where(TNode.project_id == p.id, TNode.node_id == node_id))
    if node is None or node.kind != "state":
        raise HTTPException(400, f"'{node_id}' is not a state in this project")
    p.current_state = node_id
    p.updated_at = utcnow()
    db.commit()
    return {"current_state": node_id, "title": node.title}


# --------------------------------------------------------------------------
# plugin interop
# --------------------------------------------------------------------------


class ImportIn(BaseModel):
    path: str
    replace: bool = True


@router.post("/projects/{pid}/import-trajectory")
def import_trajectory(pid: str, body: ImportIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    try:
        data = trajectory_io.load_file(body.path)
    except (OSError, ValueError) as e:
        raise HTTPException(400, str(e))
    src = Path(body.path).expanduser()
    src = src / repo_sync.TRAJECTORY if src.is_dir() else src
    if not p.repo_path and body.replace and src.name == repo_sync.TRAJECTORY:
        repo_sync.set_repo(db, p, str(src.parent))
        db.commit()
    bound = repo_sync.trajectory_file(p, db.get(RepoSync, p.id))
    if body.replace and bound is not None and repo.same_folder(bound, src):
        # The project's own file: loaded as the file, whatever is here.
        pid = p.id
        db.rollback()   # let go of the snapshot before another session writes
        counts = repo_sync.refresh(pid, force=True)
        db.expire_all()
        if counts is None:
            raise HTTPException(400, repo_sync.state(db, p)["error"] or "the file could not be loaded")
    else:
        _writable(db, p)
        repo_sync.backup(p, "workbench-before-import",
                         trajectory_io.dump(trajectory_io.export_project(db, p)))
        counts = trajectory_io.import_into_project(db, p, data, replace=body.replace)
        db.commit()
    return {"imported": counts, "current_state": p.current_state, "repo_path": p.repo_path}


class ExportIn(BaseModel):
    path: str = ""


@router.post("/projects/{pid}/export-trajectory")
def export_trajectory(pid: str, body: ExportIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    try:
        out = repo_sync.export(db, p, body.path)
    except repo_sync.ReadOnly as e:
        raise HTTPException(409, str(e))
    except repo_sync.ExportRefused as e:
        raise HTTPException(409, e.detail)
    except (OSError, ValueError) as e:
        raise HTTPException(400, str(e))
    db.commit()
    return out


@router.get("/trajectory/scan")
def scan(root: str = "~/GitHub", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Every project folder under `root`, and what it is already connected to."""
    found = trajectory_io.scan_repos(root)
    bound = [p for p in db.scalars(select(Project)).all() if p.repo_path]
    for f in found:
        match = next((p for p in bound if repo.same_folder(p.repo_path, f["repo_path"])), None)
        f["bound_project"] = (
            {"id": match.id, "key": match.key, "name": match.name} if match else None
        )
        f["already_imported"] = match is not None
    return {"root": root, "found": found}


class BindIn(BaseModel):
    repo_path: str


@router.post("/projects/{pid}/bind")
def bind_repo(pid: str, body: BindIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Point a project at a folder, so exports and the `wb` CLI know where it is."""
    p = get_project(db, pid)
    path = Path(body.repo_path).expanduser()
    if body.repo_path and not path.exists():
        raise HTTPException(400, f"no such directory: {path}")
    repo_sync.set_repo(db, p, body.repo_path)
    p.updated_at = utcnow()
    db.commit()
    loaded = repo_sync.refresh(p.id)
    db.expire_all()
    return p.to_dict(_project_stats(db, p) | {
        "trajectory": trajectory_io.read_trajectory_stats(path) if p.repo_path else None,
        "loaded": loaded,
    })


@router.post("/projects/{pid}/hook")
def install_hook(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Fold this project's commits into its log: the post-commit hook that
    setting up from a repo offers, for a project bound afterwards."""
    p = get_project(db, pid)
    if not p.repo_path:
        raise HTTPException(400, "this project has no repo folder")
    if not repo_sync.writable(db, p):
        return {"hook": "the repo keeps its own trajectory — no hook needed"}
    return {"hook": repo.install_commit_hook(Path(p.repo_path).expanduser())}


@router.get("/projects/{pid}/repo")
def repo_status(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Whether the bound folder exists, and how its trajectory compares with ours.

    By content: dates cannot say, since a rename moves the project's and a
    checkout moves the file's without either tree having changed.
    """
    repo_sync.refresh(pid)
    p = get_project(db, pid)
    if not p.repo_path:
        return {"bound": False}
    path = Path(p.repo_path).expanduser()
    s = repo_sync.state(db, p)
    out = {
        "bound": True,
        "repo_path": str(path),
        "exists": path.exists(),
        "is_git": repo.is_git_repo(path) if path.exists() else False,
        "hook": repo.hook_installed(path) if path.exists() else False,
        "trajectory": trajectory_io.read_trajectory_stats(path),
        "project_updated_at": p.updated_at,
        **s,
    }
    if s["state"] == "both_changed":
        out["sides"] = repo_sync.both_sides(db, p, Path(s["trajectory_path"]))
    return out


@router.post("/projects/{pid}/reload")
def reload_from_repo(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Take the repo's side: load its file, with ours put in backups first."""
    pid = get_project(db, pid).id
    db.rollback()
    loaded = repo_sync.refresh(pid, force=True)
    db.expire_all()
    p = get_project(db, pid)
    if not p.repo_path:
        raise HTTPException(400, "this project has no repo folder")
    if loaded is None:
        raise HTTPException(400, repo_sync.state(db, p)["error"] or "there is no trajectory file to load")
    return {"loaded": loaded, **repo_sync.state(db, p)}


class WritesIn(BaseModel):
    allow_log: bool | None = None
    allow_export: bool | None = None


@router.post("/projects/{pid}/repo-writes")
def set_repo_writes(pid: str, body: WritesIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    if not p.repo_path:
        raise HTTPException(400, "this project has no repo folder")
    row = trajectory_io.sync_row(db, p)
    for k, v in body.model_dump(exclude_none=True).items():
        setattr(row, k, int(v))
    db.commit()
    return repo_sync.state(db, p)


@router.get("/projects/{pid}/research")
def research(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Where the work stands, as the repo tells it."""
    repo_sync.refresh(pid)
    return repo_sync.research(db, get_project(db, pid))


@router.get("/projects/{pid}/roadmap")
def roadmap(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The roadmap to the north star, as the repo's .research/roadmap.json has it."""
    repo_sync.refresh(pid)
    return roadmap_json.read(db, get_project(db, pid))


@router.get("/projects/{pid}/research/note")
def research_note(pid: str, path: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        return repo_sync.note(db, get_project(db, pid), path)
    except OSError as e:
        raise HTTPException(404, str(e))


@router.get("/projects/{pid}/log")
def project_log(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """What was done and when, from the repo's own record."""
    repo_sync.refresh(pid)
    return repo_log.entries(db, get_project(db, pid))


@router.get("/projects/{pid}/research/ideas")
def research_ideas(pid: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    repo_sync.refresh(pid)
    return repo_sync.ideas(db, get_project(db, pid))


class CopyIdeaIn(BaseModel):
    title: str


@router.post("/projects/{pid}/research/ideas/copy", status_code=201)
def copy_research_idea(pid: str, body: CopyIdeaIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    repo_sync.refresh(pid)
    try:
        idea = repo_sync.copy_idea(db, get_project(db, pid), body.title)
    except OSError as e:
        raise HTTPException(404, str(e))
    db.commit()
    return idea.to_dict()


class AdoptIn(BaseModel):
    repo_path: str
    name: str = ""
    kind: str = "research"
    hook: bool = True
    description: str = ""
    readme: str = ""
    roadmap: str = ""


@router.post("/projects/adopt", status_code=201)
def adopt(body: AdoptIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Set a repo up as a tracked project — the whole job, in one call.

    Any folder qualifies, not only one that already carries a trajectory: a
    repo you have worked in for months is the common case, and requiring a
    project to exist first is what made this two steps and a terminal. History
    is imported when there is some; otherwise the opening state is taken from
    the repo's README, because a state that says "Start" is worth nothing.
    """
    src = Path(body.repo_path).expanduser()
    if not src.is_dir():
        raise HTTPException(400, f"no such folder: {src}")

    for existing in db.scalars(select(Project).where(Project.repo_path != "")).all():
        if repo.same_folder(existing.repo_path, src):
            return {"project": existing.to_dict(_project_stats(db, existing)),
                    "imported": {}, "hook": "", "already": True}

    p, counts, summary = _adopt_folder(db, src, body.name, body.kind)
    if body.description.strip():
        p.description = body.description.strip()
    # The README you wrote, else the folder's own (read, never written).
    own = body.readme.strip()
    if not own:
        f = next((src / n for n in ("README.md", "readme.md", "Readme.md") if (src / n).is_file()), None)
        own = f.read_text(encoding="utf-8", errors="replace") if f else ""
    if own.strip():
        _set_readme(p, own)
    planned = roadmap_md.add(db, p, body.roadmap) if body.roadmap.strip() else 0
    db.commit()

    hook = ""
    if body.hook:
        # A repo that keeps its own trajectory is not logged to from commits.
        hook = (repo.install_commit_hook(src) if repo_sync.writable(db, p)
                else "the repo keeps its own trajectory — no hook needed")
    return {"project": p.to_dict(_project_stats(db, p)), "imported": counts,
            "hook": hook, "from_readme": not counts and bool(summary), "planned": planned}


def _adopt_folder(db: Session, src: Path, name: str, kind: str) -> tuple[Project, dict[str, int], str]:
    """Create a project bound to `src` and load what it holds. The caller has
    checked that no project is bound there already."""
    name = name or repo.pretty_name(src)
    key = base = slugify(name)
    for n in range(2, 50):   # two repos can legitimately share a folder name
        if not db.scalar(select(Project).where(Project.key == key)):
            break
        key = f"{base}-{n}"

    p = Project(key=key, name=name, kind=kind)
    db.add(p)
    db.flush()
    repo_sync.set_repo(db, p, str(src))
    summary = repo.readme_summary(src)
    db.add(TNode(
        project_id=p.id, node_id="S1", kind="state",
        title="Where this repo stands today",
        summary=summary or f"Opened from {src}. Nothing recorded yet.",
        status="default", payload={"known_issues": []},
    ))
    p.current_state = "S1"
    p.counters = {"S": 1, "A": 0, "O": 0}
    db.commit()
    counts = repo_sync.refresh(p.id) or {}
    db.expire_all()
    return p, counts, summary
