"""The concept maps: the guided read's concepts, the shared vocabulary of
core concepts, and the concept tour."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import Job, Project
from ..services import debates, guide, jobs
from ..services.llm import LLMError, provider_ready

router = APIRouter(tags=["concepts"])


@router.get("/concepts")
def concept_map(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """The conceptual chunks named across a project's guides, gathered.

    The point of the aggregate: within one paper a chunk is a study aid, across
    a project it is a thread — and the papers already read become the context
    for the next one rather than a pile behind it.
    """
    out = guide.concept_map(db, project_id=project)
    live = guide.live_patterns(db, project, out["concepts"])
    out["patterns"], out["order"], out["fresh"] = live["patterns"], live["order"], live["fresh"]
    out["consolidated_at"] = live["at"]
    out["contrast"] = debates.stored(db, project, out["concepts"])
    return out


class ConsolidateIn(BaseModel):
    project: str = ""
    provider: str = ""
    model: str = ""
    #: Ask even though nothing it is read from has changed.
    again: bool = False


@router.post("/concepts/consolidate")
def consolidate_concepts(body: ConsolidateIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Group the project's chunks into the moves its papers keep making.

    Separate from writing a guide because it cannot be done a paper at a time:
    when one paper's ideas are named, the others are not on the table.
    """
    try:
        return guide.consolidate(db, body.project, provider=body.provider or None,
                                 model=body.model or None)
    except LLMError as e:
        raise HTTPException(502, str(e))


@router.post("/concepts/read")
def read_concepts(body: ConsolidateIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Have the app's model group the concepts, order them, and find where they differ."""
    proj = db.get(Project, body.project) if body.project else None
    if body.project and proj is None:
        raise HTTPException(404, "no such project")
    if not body.again and debates.unchanged(db, body.project, provider=body.provider or None, model=body.model or None):
        return {"job_id": "", "unchanged": True}
    if not provider_ready():
        raise HTTPException(400, "no model configured — set one in Settings")
    name = proj.name if proj else "the library"
    db.rollback()
    key = f"concept_reading:{body.project or 'library'}"
    jobs.enqueue("concept_reading", {"project_id": body.project, "provider": body.provider, "model": body.model, "again": body.again},
                 label=f"read the concepts · {name[:60]}", project_id=body.project, coalesce_key=key)
    job = db.scalar(select(Job).where(Job.coalesce_key == key).order_by(Job.created_at.desc()))
    return {"job_id": job.id if job else ""}


@router.get("/core-concepts")
def core_concept_map(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """The concept map drawn from the shared vocabulary of core concepts."""
    from ..services import core_concepts

    out = core_concepts.graph(db, project)
    job = db.scalar(select(Job).where(Job.kind == "core_concepts", Job.status.in_(("queued", "running")))
                    .order_by(Job.created_at.desc()))
    out["job"] = {"id": job.id, "status": job.status, "detail": job.detail} if job else None
    return out


class CoreRunIn(BaseModel):
    #: '' reads the whole library.
    project: str = ""
    #: Read papers again that already have core concepts.
    again: bool = False
    provider: str = ""
    model: str = ""


@router.post("/core-concepts/run")
def run_core_concepts(body: CoreRunIn) -> dict[str, Any]:
    """Have the app's model find each paper's core concepts, as a job."""
    job = jobs.enqueue("core_concepts", {"project_id": body.project, "again": body.again,
                                         "provider": body.provider, "model": body.model},
                       label="core concepts" + (" · again" if body.again else ""),
                       project_id=body.project, coalesce_key=f"core_concepts:{body.project}")
    return {"job_id": job.id if job else "", "already": job is None}


class CoreMergeIn(BaseModel):
    keep: str
    drop: list[str]


@router.post("/core-concepts/merge")
def merge_core_concepts(body: CoreMergeIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Two names for one idea, made one by hand."""
    from ..services import core_concepts

    n = core_concepts.merge(db, body.keep, body.drop)
    db.commit()
    return {"merged": n}


@router.get("/core-concepts/search")
def core_concepts_search(q: str = "", limit: int = 8, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """Concepts in the shared vocabulary by name, for the @ picker."""
    from ..services import core_concepts

    return core_concepts.search(db, q, limit=max(1, min(limit, 30)))


class ConceptIn(BaseModel):
    name: str
    gist: str = ""


@router.post("/core-concepts")
def core_concept_ensure(body: ConceptIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """A concept cited by name: the entry it already is, or a new one of yours."""
    from ..services import core_concepts

    try:
        c, made = core_concepts.ensure(db, body.name, body.gist)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.commit()
    return {"concept": c.to_dict(), "made": made, "link": core_concepts.cite_link(c)}


@router.get("/core-concepts/{cid}/related")
def core_concept_related(cid: str, project: str = "", mark: str = "", thought: str = "",
                         db: Session = Depends(get_db)) -> dict[str, Any]:
    """Papers, comments and notes about a concept you cite — and look-alikes."""
    from ..services import core_concepts

    return core_concepts.related(db, cid, project_id=project, exclude_mark=mark, exclude_thought=thought)


@router.get("/core-concepts/{cid}/takes")
def core_concept_takes(cid: str, project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your verdicts, comments and notes that touch a concept."""
    from ..services import core_concepts

    return core_concepts.takes(db, cid, project)


@router.get("/core-concepts/same")
def core_concepts_same(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """Entries whose names look alike, for merging by hand."""
    from ..services import core_concepts

    return core_concepts.suggest_same(db)


@router.get("/concepts/tour")
def concept_tour(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """The kept route through the concept map, if one has been laid."""
    return guide.stored_tour(db, project)


@router.post("/concepts/tour")
def build_concept_tour(body: ConsolidateIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Order the patterns into a walk, and say why it goes that way.

    A map says what is there and cannot say where to start; with eleven boxes on
    screen every one of them looks equally like the beginning. This is the part
    the picture is missing.
    """
    try:
        return guide.tour(db, body.project, provider=body.provider or None,
                          model=body.model or None)
    except LLMError as e:
        raise HTTPException(502, str(e))


@router.delete("/concepts/tour")
def drop_concept_tour(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    guide.clear_tour(db, project)
    return {"cleared": True}


# ---- your concepts --------------------------------------------------------
#
# A concept of yours is a mark you labelled ◆ concept (tag `concept:<name>`),
# or words you marked ◆ in a note of your own (`=={concept}<name>==`).
# The bank lists them; the map arranges papers around them. Nothing here is
# the model's: a concept points at a paper because you marked it there, linked
# it there, or the paper names it.

import re as _re  # noqa: E402

from ..models import Annotation, Paper, ProjectPaper, Thought  # noqa: E402

_LINK = _re.compile(r"#/paper/([A-Za-z0-9_]+)")
#: A ◆ concept marked in a note: `=={concept}credit assignment==`.
_NOTE_CONCEPT = _re.compile(r"==\{concept\}(?=\S)([^\n]*?\S)==")


def note_concepts(body: str) -> list[tuple[str, str]]:
    """The concepts a note marks ◆, each with the line it sits in."""
    out: list[tuple[str, str]] = []
    for m in _NOTE_CONCEPT.finditer(body or ""):
        name = " ".join(_re.sub(r"[*_~`$]", "", m.group(1)).split())
        if not name or any(n == name for n, _ in out):
            continue
        start = body.rfind("\n", 0, m.start()) + 1
        end = body.find("\n", m.end())
        line = body[start:end if end >= 0 else len(body)]
        line = _re.sub(r"==(?:\{[a-z]+\})?|\*\*|__|~~", "", line)
        line = _re.sub(r"\[(@[^\]]+)\]\([^)]*\)", r"\1", line).strip().lstrip("#>-*+ ").strip()
        out.append((name[:120], " ".join(line.split())[:300]))
    return out


def _norm(name: str) -> str:
    return " ".join(_re.sub(r"[^\w\s\-]", " ", name.lower()).split())


@router.get("/concepts/mine")
def my_concepts(project: str = "", q: str = "", light: bool = False,
                db: Session = Depends(get_db)) -> dict[str, Any]:
    """Every concept you labelled, with the papers it points at:

        marked   the papers where you marked it (with the passage and your note)
        linked   papers its note links to (@-links, ⛓ links)
        names    papers in scope whose title or abstract names it

    `project` scopes it to that project's papers; empty is everything.
    """
    scope: set[str] | None = None
    if project:
        p = db.get(Project, project) or db.scalar(select(Project).where(Project.key == project))
        if p is None:
            raise HTTPException(404, "no such project")
        scope = set(db.scalars(select(ProjectPaper.paper_id).where(ProjectPaper.project_id == p.id)).all())

    concepts: dict[str, dict[str, Any]] = {}
    for a in db.scalars(select(Annotation).where(Annotation.origin != "ai", Annotation.tags.ilike("%concept:%"))
                        .order_by(Annotation.created_at)).all():
        for t in a.tags or []:
            if not (isinstance(t, str) and t.startswith("concept:")):
                continue
            name = t[len("concept:"):].strip()
            # Tags were once cut at 48 characters, so a long concept's name
            # stopped mid-word at 40. Where the marked words begin with the
            # cut name, they are its whole name.
            if len(name) == 40 and a.quote:
                whole = " ".join(a.quote.split()).rstrip(".,;:")
                if _norm(whole).replace(" ", "").startswith(_norm(name).replace(" ", "")) and len(whole) <= 120:
                    name = whole + (")" if whole.count("(") > whole.count(")") else "")
            key = _norm(name)
            if not key:
                continue
            c = concepts.setdefault(key, {"key": key, "name": name, "marks": [], "marked": [], "linked": [],
                                          "names": [], "created_at": a.created_at})
            c["marks"].append({"id": a.id, "paper_id": a.paper_id, "page": a.page, "quote": (a.quote or "")[:300],
                               "comment": a.comment or "", "edition": a.edition or ""})
            if a.paper_id not in c["marked"]:
                c["marked"].append(a.paper_id)
            for r in a.refs or []:
                pid = (r or {}).get("paper_id") if isinstance(r, dict) else None
                if pid and pid not in c["linked"]:
                    c["linked"].append(pid)
            for pid in _LINK.findall(a.comment or ""):
                if pid not in c["linked"]:
                    c["linked"].append(pid)

    # ◆ in your own notes: the note is where you named it; the papers the
    # note links to are papers the concept points at.
    in_project: set[str] = set()
    for t in db.scalars(select(Thought).where(Thought.archived == 0, Thought.body.like("%=={concept}%"))
                        .order_by(Thought.created_at)).all():
        for name, line in note_concepts(t.body):
            key = _norm(name)
            if not key:
                continue
            c = concepts.setdefault(key, {"key": key, "name": name, "marks": [], "marked": [], "linked": [],
                                          "names": [], "created_at": t.created_at})
            c.setdefault("notes", []).append({"id": t.id, "title": _re.sub(r"^#+\s*", "", t.title or ""), "line": line,
                                              "project_id": t.project_id or ""})
            for pid in _LINK.findall(t.body or ""):
                if pid not in c["linked"]:
                    c["linked"].append(pid)
            if project and t.project_id in (p.id, p.key):
                in_project.add(key)
    for c in concepts.values():
        c.setdefault("notes", [])

    # A concept in scope is one marked on, or linked to, a paper in scope —
    # or marked in a note filed under the project.
    if scope is not None:
        concepts = {k: c for k, c in concepts.items() if set(c["marked"] + c["linked"]) & scope or k in in_project}

    # Found by name (⌘K): the concepts whose name, passage, note or note line
    # holds the words — and, light, just the names, without the papers that
    # name them or the grouping by meaning.
    if q.strip():
        term = q.strip().lower()
        concepts = {k: c for k, c in concepts.items() if term in c["name"].lower()
                    or any(term in f"{m['quote']} {m['comment']}".lower() for m in c["marks"])
                    or any(term in f"{n['title']} {n['line']}".lower() for n in c["notes"])}
    if light:
        out = sorted(concepts.values(), key=lambda c: (not c["name"].lower().startswith(q.strip().lower()),
                                                       -(len(c["marks"]) + len(c["notes"])), c["name"].lower()))
        return {"concepts": out, "papers": {}}

    papers = list(db.scalars(select(Paper).where(Paper.id.in_(scope)))) if scope is not None else list(db.scalars(select(Paper)))
    text = {p.id: _norm(f"{p.title} {p.abstract or ''}") for p in papers}
    for c in concepts.values():
        # Named in the paper's own words: the whole name, as words (short
        # acronym-like names would match by accident, so at least 4 letters).
        # A name with a bracket ("Curriculum learning (CL)") is matched as the
        # words before it, and as the bracketed acronym when it is 3+ letters.
        raw = c["name"]
        forms = {_norm(_re.sub(r"\([^)]*\)", " ", raw))}
        forms |= {_norm(x) for x in _re.findall(r"\(([A-Za-z][A-Za-z0-9\-]{2,})\)", raw)}
        forms = {f for f in forms if len(f) >= 3 and (len(f) >= 4 or f.isalpha())}
        pats = [_re.compile(rf"(?<![\w]){_re.escape(f)}(?![\w])") for f in forms]
        if pats:
            c["names"] = [pid for pid, t in text.items()
                          if pid not in c["marked"] and pid not in c["linked"] and any(p.search(t) for p in pats)][:40]
        c["linked"] = [pid for pid in c["linked"] if pid not in c["marked"]]

    ids = {pid for c in concepts.values() for pid in c["marked"] + c["linked"] + c["names"]}
    info = {p.id: {"id": p.id, "title": p.title, "year": p.year, "status": p.status, "starred": bool(p.starred)}
            for p in db.scalars(select(Paper).where(Paper.id.in_(ids)))} if ids else {}
    out = sorted(concepts.values(), key=lambda c: (-(len(c["marked"]) + len(c["linked"]) + len(c["names"])), c["name"].lower()))
    # Grouped by what they mean; the papers follow the concepts.
    from ..services import concept_space
    space = concept_space.group(out)
    space["paper_group"] = concept_space.papers_into(space["groups"], out)
    return {"concepts": out, "papers": info, "space": space}
