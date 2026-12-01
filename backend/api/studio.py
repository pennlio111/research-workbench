"""Studio: idea generation, gap analysis, and multi-agent discussion."""

from __future__ import annotations

import json
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import SessionLocal, get_db
from ..models import Annotation, Discussion, Idea, IdeaEntry, Paper, Project, ProjectPaper, TNode, utcnow
from ..services import discussion as discussion_svc
from ..services import analogy as analogy_svc
from ..services import ideas as idea_svc
from ..services import ingest, jobs, prompts, repo_sync
from ..services.llm import LLMError, complete_json
from .projects import get_project

router = APIRouter(tags=["studio"])


def _sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event)}\n\n"


def _project_and_papers(db: Session, project_id: str, paper_ids: list[str]) -> tuple[Project, list[Paper]]:
    project = get_project(db, project_id)
    papers = db.scalars(select(Paper).where(Paper.id.in_(paper_ids))).all() if paper_ids else []
    order = {pid: i for i, pid in enumerate(paper_ids)}
    papers.sort(key=lambda p: order.get(p.id, 999))
    return project, papers


# --------------------------------------------------------------------------
# ideas
# --------------------------------------------------------------------------


class IdeaIn(BaseModel):
    project_id: str
    title: str
    kind: str = "spark"
    body: str = ""
    starts_from: str = ""
    hypothesis: str = ""
    problem: str = ""
    method: str = ""
    expected_signal: str = ""
    rationale: str = ""
    risk: str = ""
    effort: str = ""
    novelty: int = 0
    parent_id: str = ""
    after: str = ""
    tags: list[str] = Field(default_factory=list)
    source_paper_ids: list[str] = Field(default_factory=list)
    status: str = "seed"


class IdeaPatch(BaseModel):
    title: str | None = None
    kind: str | None = None
    body: str | None = None
    starts_from: str | None = None
    hypothesis: str | None = None
    problem: str | None = None
    method: str | None = None
    expected_signal: str | None = None
    rationale: str | None = None
    risk: str | None = None
    status: str | None = None
    novelty: int | None = None
    effort: str | None = None
    parent_id: str | None = None
    after: str | None = None
    tags: list[str] | None = None
    source_paper_ids: list[str] | None = None


@router.get("/ideas")
def list_ideas(project: str = "", status: str = "", db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    stmt = select(Idea)
    if project:
        stmt = stmt.where(Idea.project_id == project)
    if status:
        stmt = stmt.where(Idea.status == status)
    rows = db.scalars(stmt.order_by(Idea.created_at.desc())).all()
    titles = {p.id: p.title for p in db.scalars(select(Paper)).all()}
    traces = idea_svc.board_trace(db, [i.id for i in rows])
    return [
        {**i.to_dict(),
         **traces[i.id],
         "source_papers": [{"id": pid, "title": titles.get(pid, "(removed)")}
                           for pid in (i.source_paper_ids or [])]}
        for i in rows
    ]


@router.get("/ideas/{iid}")
def read_idea(iid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """One idea, with everything needed to read it as a move in the search.

    Deliberately the same shape as a paper's advance record — where it starts
    from, what it would do, what it predicts — plus, once it has been committed
    and run, what actually happened. That last part is the only bit that counts
    as evidence, and it is the only bit not written in the conditional.
    """
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")

    papers = (
        db.scalars(select(Paper).where(Paper.id.in_(idea.source_paper_ids))).all()
        if idea.source_paper_ids else []
    )
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    out = idea.to_dict()
    out["source_papers"] = [
        {
            "id": p.id,
            "title": p.title,
            "year": p.year,
            "author_line": p.short_authors(),
            # What the idea is standing on, in that paper's own words.
            "key_advance": analyses[p.id].key_advance if p.id in analyses else "",
            "new_state": analyses[p.id].new_state if p.id in analyses else "",
        }
        for p in papers
    ]

    parent = db.get(Idea, idea.parent_id) if idea.parent_id else None
    out["parent"] = {"id": parent.id, "title": parent.title} if parent else None
    out["children"] = [
        {"id": c.id, "title": c.title, "status": c.status}
        for c in db.scalars(select(Idea).where(Idea.parent_id == idea.id)).all()
    ]

    # If it was committed, the trajectory holds the real outcome.
    out["outcome"] = None
    if idea.promoted_node:
        action = db.scalar(
            select(TNode).where(TNode.project_id == idea.project_id,
                                TNode.node_id == idea.promoted_node)
        )
        if action is not None:
            obs = db.scalar(
                select(TNode).where(TNode.project_id == idea.project_id,
                                    TNode.kind == "observation",
                                    TNode.parent == action.node_id)
            )
            out["outcome"] = {
                "node_id": action.node_id,
                "status": action.status,
                "observation": obs.to_dict() if obs is not None else None,
            }

    out["trace"] = idea_svc.trace(db, idea)
    if idea.origin == "discussion" and idea.origin_ref:
        disc = db.get(Discussion, idea.origin_ref)
        if disc is not None:
            out["from_review"] = {"id": disc.id, "topic": disc.topic,
                                  "scorecard": (disc.synthesis or {}).get("scorecard") or []}
    # Stress-tests of this idea, newest first: what the room made of it.
    out["reviews"] = [
        {"id": d.id, "status": d.status, "created_at": d.created_at,
         "verdict": (d.synthesis or {}).get("verdict") or "",
         "scorecard": (d.synthesis or {}).get("scorecard") or []}
        for d in db.scalars(select(Discussion).where(Discussion.idea_id == idea.id)
                            .order_by(Discussion.created_at.desc())).all()
    ]
    return out


def _check_after(db: Session, project_id: str, after: str, own: str | None) -> None:
    """A plan hangs off a step of this project's trajectory, or off another
    plan of this project — and never, through any chain, off itself."""
    node = db.scalar(select(TNode.id).where(TNode.project_id == project_id, TNode.node_id == after))
    if node:
        return
    seen: set[str] = set()
    cur = after
    while cur and cur not in seen:
        if cur == own:
            raise HTTPException(422, "a plan cannot come after itself")
        seen.add(cur)
        idea = db.get(Idea, cur)
        if idea is None or idea.project_id != project_id:
            if cur == after:
                raise HTTPException(404, f"nothing called '{after}' in this project to plan after")
            return
        cur = idea.after


def _path_to(db: Session, project_id: str, after: str) -> str:
    """The road to a point on the roadmap, as the model should read it before
    planning past it: each step taken, and what it showed."""
    nodes = {n.node_id: n for n in db.scalars(select(TNode).where(TNode.project_id == project_id)).all()}
    planned: list[str] = []
    cur, seen = after, set()
    # Through any plans first, to the real step they hang from.
    while cur and cur not in nodes and cur not in seen:
        seen.add(cur)
        idea = db.get(Idea, cur)
        if idea is None:
            break
        planned.insert(0, f"- (planned, not yet done) {idea.title}"
                          + (f" — tests: {idea.hypothesis}" if idea.hypothesis else ""))
        cur = idea.promoted_node or idea.after
    chain = []
    while cur in nodes and cur not in seen:
        seen.add(cur)
        chain.insert(0, nodes[cur])
        cur = nodes[cur].parent
    lines = []
    for n in chain[-14:]:
        label = {"state": "reached", "action": "tried", "observation": "learned"}.get(n.kind, n.kind)
        text = " — ".join(x for x in (n.title, (n.summary or "")[:240]) if x)
        verdict = f" [{n.status}]" if n.kind == "observation" and n.status not in ("", "default") else ""
        lines.append(f"- {n.node_id} {label}{verdict}: {text}")
    return "\n".join(lines + planned)


class ReadingIn(BaseModel):
    paper_id: str
    # The project you were last in; used when the paper is filed under it.
    project_id: str = ""
    quote: str = ""
    comment: str = ""
    page: int = 0          # 0-based, as marks store it
    mark_id: str = ""


def _weak_title(quote: str) -> bool:
    """Too few words to name an idea, or a run of names (an author list)."""
    words = quote.split()
    if len(words) < 4:
        return True
    parts = [x.strip() for x in quote.split(",") if x.strip()]
    names = sum(1 for x in parts if 1 <= len(x.split()) <= 3 and all(w[:1].isupper() for w in x.split()))
    return len(parts) >= 3 and names >= 0.7 * len(parts)


def _clip(text: str, n: int) -> str:
    t = " ".join((text or "").split())
    return t if len(t) <= n else t[: n - 1].rstrip() + "…"


@router.post("/ideas/from-reading", status_code=201)
def idea_from_reading(body: ReadingIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """A passage, or a note on one, sent from the reader to the idea bank.

    It lands as an *intuition*: the hunch a paper gave you, kept with the words
    that gave it and the page they are on, to be brainstormed with the rest of
    the bank. It goes to the project you were in if the paper is filed there,
    else to the paper's own project.
    """
    paper = db.get(Paper, body.paper_id)
    if paper is None:
        raise HTTPException(404, f"no paper '{body.paper_id}'")
    quote, comment = body.quote.strip(), body.comment.strip()
    mark = None
    if body.mark_id:
        mark = db.get(Annotation, body.mark_id)
        if mark is not None and mark.paper_id == paper.id:
            quote = quote or (mark.quote or "").strip()
            comment = comment or (mark.comment or "").strip()
            body.page = mark.page
        else:
            mark = None
    if not quote and not comment:
        raise HTTPException(422, "nothing to send: no passage and no note")

    homes = [r.project_id for r in db.scalars(select(ProjectPaper).where(ProjectPaper.paper_id == paper.id)).all()]
    project_id = body.project_id if body.project_id in homes else (homes[0] if homes else body.project_id)
    if not project_id:
        raise HTTPException(409, "this paper is not filed under any project — file it first")
    project = get_project(db, project_id)

    # Your words lead when there are any; the paper's otherwise.
    head = comment.split("\n")[0] if comment else quote
    # A passage too short to say anything on its own ("kew-diff"), or a list
    # of names, makes a poor title: say where it came from instead.
    if not comment and _weak_title(quote):
        head = f"From {_clip(paper.title.split(':')[0], 50)}, p. {body.page + 1}: “{_clip(quote, 60)}”"
    rest = "\n".join(comment.split("\n")[1:]).strip() if comment else ""
    title, extra = idea_svc.fit(head)
    body_md = "\n\n".join(x for x in [
        rest, extra,
        f"> {quote}" if quote and comment else "",
        f"— *{_clip(paper.title, 90)}*, p. {body.page + 1}",
    ] if x)
    ref = body.mark_id or f"{paper.id}#p{body.page + 1}"
    existing = db.scalar(select(Idea).where(Idea.project_id == project.id, Idea.origin == "reading",
                                            Idea.origin_ref == ref))
    if existing is not None and body.mark_id:
        return {"idea": existing.to_dict(), "project": {"id": project.id, "key": project.key, "name": project.name},
                "already": True}
    idea = Idea(project_id=project.id, title=title, body=body_md, kind="intuition", status="seed",
                origin="reading", origin_ref=ref, source_paper_ids=[paper.id],
                starts_from=_clip(quote, 300) if quote else "")
    db.add(idea)
    db.flush()
    # The passage stays marked in the paper, and the two point at each other:
    # the highlight says it became an idea, the idea opens on its words.
    if mark is None and quote:
        mark = idea_svc.place_passage(db, paper, quote, body.page)
    if mark is not None:
        idea_svc.link_mark(mark, idea, project.key)
    db.commit()
    return {"idea": idea.to_dict(), "project": {"id": project.id, "key": project.key, "name": project.name},
            "already": False}


@router.post("/ideas", status_code=201)
def create_idea(body: IdeaIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    get_project(db, body.project_id)
    data = body.model_dump()
    data["title"], data["body"] = idea_svc.fit(body.title, body.body)
    if not data["title"]:
        raise HTTPException(422, "an idea needs some words in it")
    if body.parent_id:
        parent = db.get(Idea, body.parent_id)
        if parent is None or parent.project_id != body.project_id:
            raise HTTPException(404, f"no idea '{body.parent_id}' in this project to branch from")
    if body.after:
        _check_after(db, body.project_id, body.after, None)
    idea = Idea(**data)
    db.add(idea)
    db.commit()
    return idea.to_dict()


@router.patch("/ideas/{iid}")
def patch_idea(iid: str, body: IdeaPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")
    data = body.model_dump(exclude_none=True)
    if "title" in data and not data["title"].strip():
        raise HTTPException(422, "an idea needs a title")
    if data.get("after"):
        _check_after(db, idea.project_id, data["after"], idea.id)
    for k, v in data.items():
        setattr(idea, k, v)
    idea.updated_at = utcnow()
    db.commit()
    return idea.to_dict()


@router.delete("/ideas/{iid}")
def delete_idea(iid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")
    # Plans that were to follow it close the gap: they now follow what it did.
    for later in db.scalars(select(Idea).where(Idea.after == iid)).all():
        later.after = idea.promoted_node or idea.after
    db.delete(idea)
    db.commit()
    return {"deleted": iid}


class NoteIn(BaseModel):
    text: str


@router.post("/ideas/{iid}/notes", status_code=201)
def add_note(iid: str, body: NoteIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """A dated line on the idea: what you noticed, tried or now doubt."""
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")
    if not body.text.strip():
        raise HTTPException(422, "nothing to note")
    entry = IdeaEntry(idea_id=idea.id, kind="note", at=utcnow(), text=body.text.strip())
    db.add(entry)
    idea.updated_at = entry.at
    db.commit()
    return entry.to_dict()


class GenerateIn(BaseModel):
    project_id: str
    paper_ids: list[str] = Field(default_factory=list)
    ask: str = "What should I try next?"
    provider: str = ""
    save: bool = True
    # Plan from this point of the roadmap: the ideas come back hung after it.
    after: str = ""


@router.post("/ideas/generate")
def generate_ideas(body: GenerateIn) -> dict[str, Any]:
    """Queued, not awaited: generating ideas takes a while and you should be
    free to go and read something else while it happens."""
    job = jobs.enqueue(
        "ideate",
        {"project_id": body.project_id, "paper_ids": body.paper_ids,
         "ask": body.ask, "provider": body.provider, "after": body.after},
        label=f"plan from {body.after}" if body.after else "generate ideas",
        project_id=body.project_id,
    )
    return {"job_id": job.id if job else None}


def generate_ideas_sync(db: Session, *, project_id: str, paper_ids: list[str],
                        ask: str, provider: str | None, after: str = "") -> dict[str, Any]:
    body = GenerateIn(project_id=project_id, paper_ids=paper_ids, ask=ask,
                      provider=provider or "", after=after)
    if after:
        road = _path_to(db, project_id, after)
        ask = (
            f"Plan the next steps from {after}. This is the road that led there — read what each "
            f"step showed before proposing anything, and let the plan follow from those lessons "
            f"rather than repeat what they already settled:\n{road or '(no steps recorded)'}\n\n"
            f"Propose moves that would be taken next, from that point.\n\n{ask}"
        )
        body.ask = ask
    project, papers = _project_and_papers(db, body.project_id, body.paper_ids)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    nodes = db.scalars(
        select(TNode).where(TNode.project_id == project.id, TNode.kind != "registry")
        .order_by(TNode.created_at)
    ).all()
    existing = db.scalars(select(Idea).where(Idea.project_id == project.id)).all()

    spec = prompts.REGISTRY["ideate"]
    prompt = spec.render(
        analogy_spec=analogy_svc.SPEC.replace("\n", "\n      "),
        project_context=prompts.project_context(project, nodes=nodes, ideas=existing),
        # `ask` is a real question, so it is the retrieval query: the passages
        # that come back are the parts of these papers that bear on what is
        # being asked, each one traceable to a page.
        papers_context=prompts.papers_context(
            papers, analyses=analyses,
            evidence=jobs._evidence_for(db, project.id, [p.id for p in papers],
                                        question=body.ask))
        or "(no papers selected — reason from the project trajectory alone)",
        ask=body.ask,
    )
    data, res = complete_json(prompt, system=spec.system, provider=body.provider or None,
                              task=spec.task, temperature=spec.temperature,
                              max_tokens=spec.max_tokens)

    saved = []
    if body.save:
        novelty_score = {"incremental": 1, "substantive": 3, "speculative": 4}
        for item in data.get("ideas") or []:
            if not isinstance(item, dict) or not item.get("title"):
                continue
            title, text = idea_svc.fit(str(item["title"]))
            analogy = analogy_svc.clean(item.get("analogy"), papers)
            # Where it came from is the papers it actually borrows from, first;
            # the rest of the selection follows, since it was all in view.
            borrowed = analogy_svc.source_ids(analogy)
            sources = borrowed + [p.id for p in papers if p.id not in borrowed]
            idea = Idea(
                project_id=project.id,
                title=title,
                body=text,
                # Structured, not stuffed into markdown: these are the same
                # joints a paper's advance record has, so the two read alike.
                hypothesis=str(item.get("hypothesis") or ""),
                problem=str(item.get("problem") or ""),
                method=str(item.get("method") or ""),
                expected_signal=str(item.get("expected_signal") or ""),
                rationale=str(item.get("rationale") or ""),
                risk=str(item.get("risk") or ""),
                starts_from=", ".join(str(t) for t in (item.get("builds_on") or [])[:3]),
                effort=str(item.get("effort") or ""),
                novelty=novelty_score.get(str(item.get("novelty") or "").lower(), 0),
                source_paper_ids=sources,
                analogy=analogy,
                origin="llm",
                origin_ref=res.model,
                kind="proposal",
                after=body.after,
                status="exploring" if body.after else "seed",
            )
            db.add(idea)
            saved.append(idea)
        db.commit()

    return {
        "ideas": data.get("ideas") or [],
        "gaps": data.get("gaps") or [],
        "contradictions": data.get("contradictions") or [],
        "saved": [i.to_dict() for i in saved],
        "model": res.model,
    }


class AnalogyIn(BaseModel):
    provider: str = ""


@router.post("/ideas/{iid}/analogy")
def trace_analogy(iid: str, body: AnalogyIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Work out the analogy behind an idea made before ideas carried one. One small call."""
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")
    try:
        return {"analogy": analogy_svc.trace(db, idea, provider=body.provider or None)}
    except ValueError as e:
        raise HTTPException(422, str(e))
    except LLMError as e:
        raise HTTPException(502, str(e))


class PromoteIn(BaseModel):
    from_state: str = ""


def _anchor_node(db: Session, idea: Idea) -> str:
    """The trajectory step a planned idea is to be run from.

    After a step: that step. After another plan: wherever that plan was run,
    once it has been — a plan cannot be started before the one it follows.
    """
    after = idea.after or ""
    if not after or db.scalar(select(TNode.id).where(TNode.project_id == idea.project_id,
                                                     TNode.node_id == after)):
        return after
    before = db.get(Idea, after)
    if before is None:
        return ""
    if not before.promoted_node:
        raise HTTPException(409, f"“{before.title[:60]}” comes first — commit it before this one")
    return before.promoted_node


@router.post("/ideas/{iid}/promote")
def promote_idea(iid: str, body: PromoteIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Commit an idea onto the trajectory as an action about to be run."""
    idea = db.get(Idea, iid)
    if idea is None:
        raise HTTPException(404, f"no idea '{iid}'")
    project = get_project(db, idea.project_id)
    try:
        repo_sync.require_writable(db, project)
    except repo_sync.ReadOnly as e:
        raise HTTPException(409, str(e))
    from_state = body.from_state or _anchor_node(db, idea) or project.current_state
    if not from_state:
        raise HTTPException(400, "the project has no current state to branch from")

    counters = dict(project.counters or {"S": 0, "A": 0, "O": 0})
    counters["A"] = int(counters.get("A", 0)) + 1
    project.counters = counters
    node_id = f"A{counters['A']}"

    node = TNode(project_id=project.id, node_id=node_id, kind="action", title=idea.title,
                 summary=idea.hypothesis, parent=from_state, status="in_progress",
                 payload={"hypothesis": idea.hypothesis, "from_idea": idea.id,
                          "effort": idea.effort, "notes": idea.body})
    db.add(node)
    db.flush()
    for pid in idea.source_paper_ids or []:
        paper = db.get(Paper, pid)
        if paper is not None:
            node.papers.append(paper)

    from ..models import TEdge

    db.add(TEdge(project_id=project.id, src=from_state, dst=node_id, kind="executes"))
    idea.status = "committed"
    idea.promoted_node = node_id
    project.updated_at = utcnow()
    db.commit()
    return {"node": node.to_dict(), "idea": idea.to_dict()}


class GapIn(BaseModel):
    project_id: str = ""
    paper_ids: list[str] = Field(default_factory=list)
    provider: str = ""


@router.post("/gap-analysis")
def gap_analysis(body: GapIn) -> dict[str, Any]:
    job = jobs.enqueue(
        "gap_analysis",
        {"project_id": body.project_id, "paper_ids": body.paper_ids, "provider": body.provider},
        label="gap analysis",
        project_id=body.project_id,
    )
    return {"job_id": job.id if job else None}


# --------------------------------------------------------------------------
# the kitchen: prepared materials
# --------------------------------------------------------------------------
#
# A raw material (a paper, a passage, a step of the trajectory) becomes a
# prepared card once you have written on it: what the paper's method is, the
# hypothesis, what it found, your own take. The cards are yours and outlive
# a visit, so they live with the project, not in the browser.


class PrepCard(BaseModel):
    id: str
    kind: str
    text: str = ""
    quote: str = ""
    gist: str = ""
    src: str = Field("", alias="from")
    paperId: str = ""
    prep: dict[str, str] = Field(default_factory=dict)
    inPot: bool = False
    potSections: list[str] = Field(default_factory=list)
    potBits: list[dict[str, str]] = Field(default_factory=list)
    # A card cut into parts — a note by its headings, a sharpened idea by its
    # six elements: [{key, label, text}]. Kept, or the card forgets its cuts.
    sections: list[dict[str, str]] = Field(default_factory=list)
    at: str = ""

    model_config = {"populate_by_name": True}


class KitchenIn(BaseModel):
    cards: list[PrepCard] = Field(default_factory=list)


# --------------------------------------------------------------------------
# the frame: the question a brainstorm is aimed at
# --------------------------------------------------------------------------


class FrameIn(BaseModel):
    text: str


def _frame(p: Project) -> dict[str, Any]:
    f = (p.meta or {}).get("frame") or {}
    return {"text": f.get("text", ""), "why": f.get("why", ""), "drafted": bool(f.get("drafted")), "at": f.get("at", "")}


@router.get("/projects/{pid}/frame")
def read_frame(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return _frame(get_project(db, pid))


@router.put("/projects/{pid}/frame")
def write_frame(pid: str, body: FrameIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    p.meta = {**(p.meta or {}), "frame": {"text": body.text.strip()[:400], "why": "", "drafted": False, "at": utcnow()}}
    db.commit()
    return _frame(p)


@router.post("/projects/{pid}/frame/draft")
def draft_frame(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """One 'How might we…?' from where the project stands, by the app's model.
    Kept as a draft; editing it makes it yours."""
    from ..models import TNode
    from ..services import llm

    p = get_project(db, pid)
    nodes = db.scalars(select(TNode).where(TNode.project_id == p.id, TNode.kind != "registry")
                       .order_by(TNode.created_at)).all()
    ideas = db.scalars(select(Idea).where(Idea.project_id == p.id)).all()
    meta = {k: v for k, v in (p.meta or {}).items() if k != "frame"}
    shown = type("P", (), {"name": p.name, "kind": p.kind, "description": p.description, "meta": meta})()
    spec = prompts.REGISTRY["studio_frame"]
    try:
        data, _res = llm.complete_json(spec.render(project_context=prompts.project_context(shown, nodes=nodes, ideas=ideas)),
                                       system=spec.system, task=spec.task, temperature=spec.temperature,
                                       max_tokens=spec.max_tokens)
    except llm.LLMError as e:
        raise HTTPException(502, f"could not draft a question: {e}")
    text = str(data.get("frame") or "").strip()
    if not text:
        raise HTTPException(502, "the model gave no question")
    p.meta = {**(p.meta or {}), "frame": {"text": text[:400], "why": str(data.get("why") or "")[:300],
                                          "drafted": True, "at": utcnow()}}
    db.commit()
    return _frame(p)


@router.get("/projects/{pid}/kitchen")
def read_kitchen(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    return {"cards": ((p.meta or {}).get("kitchen") or {}).get("cards", [])}


@router.put("/projects/{pid}/kitchen")
def write_kitchen(pid: str, body: KitchenIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_project(db, pid)
    cards = [c.model_dump(by_alias=True) for c in body.cards[:200]]
    # A new dict, so the JSON column sees the change.
    p.meta = {**(p.meta or {}), "kitchen": {"cards": cards}}
    db.commit()
    return {"cards": cards}


# --------------------------------------------------------------------------
# discussions
# --------------------------------------------------------------------------


class DiscussionIn(BaseModel):
    project_id: str
    topic: str
    paper_ids: list[str] = Field(default_factory=list)
    personas: list[str] = Field(default_factory=list)
    axes: list[str] = Field(default_factory=list)
    rounds: int = 2
    idea_id: str = ""
    mode: str = "review"


@router.get("/discussions")
def list_discussions(project: str = "", idea: str = "", db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    stmt = select(Discussion)
    if project:
        stmt = stmt.where(Discussion.project_id == project)
    if idea:
        stmt = stmt.where(Discussion.idea_id == idea)
    rows = db.scalars(stmt.order_by(Discussion.created_at.desc())).all()
    for d in rows:
        discussion_svc.settle(db, d)
    return [d.to_dict(with_turns=False) for d in rows]


@router.post("/discussions", status_code=201)
def create_discussion(body: DiscussionIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    get_project(db, body.project_id)
    personas = [p for p in body.personas if p in prompts.PERSONAS] or list(prompts.DEFAULT_PERSONAS)
    axes = list(dict.fromkeys(k for k in map(prompts.axis_key, body.axes) if k)) or list(prompts.DEFAULT_AXES)
    disc = Discussion(project_id=body.project_id, topic=body.topic, paper_ids=body.paper_ids,
                      personas=personas, axes=axes, rounds=max(1, min(body.rounds, 4)),
                      idea_id=body.idea_id, status="pending",
                      mode="evolve" if body.mode == "evolve" else "review")
    db.add(disc)
    db.commit()
    return disc.to_dict()


@router.get("/discussions/{did}")
def read_discussion(did: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    discussion_svc.settle(db, disc)
    titles = {p.id: p.title for p in db.scalars(select(Paper)).all()}
    out = disc.to_dict()
    out["papers"] = [{"id": pid, "title": titles.get(pid, "(removed)")}
                     for pid in (disc.paper_ids or [])]
    return out


@router.delete("/discussions/{did}")
def delete_discussion(did: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    db.delete(disc)
    db.commit()
    return {"deleted": did}


@router.post("/discussions/{did}/run")
def run_discussion(did: str, provider: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Start the review in the background and return immediately.

    The room is detached from the browser on purpose: a review is eleven model
    calls and you should be able to go and read a paper while it happens.
    Follow it with GET /discussions/{id}/stream, or just come back later.
    """
    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    disc.status = "running"
    db.commit()
    job = jobs.enqueue("discussion", {"discussion_id": did, "provider": provider},
                       label=f"review · {disc.topic[:56]}", project_id=disc.project_id,
                       coalesce_key=f"discussion:{did}")
    return {"job_id": job.id if job else None, "discussion_id": did}


@router.get("/discussions/{did}/stream")
def follow_discussion(did: str, after: int = 0) -> StreamingResponse:
    """Follow a running review by watching what it has already persisted.

    Reading the record rather than the generator is what lets the connection
    drop — or the reader wander off — without taking the review with it.
    """

    def gen():
        db = SessionLocal()
        last = after
        try:
            for i in range(2400):  # ~40 minutes, then the client can reconnect
                db.expire_all()
                disc = db.get(Discussion, did)
                if disc is None:
                    yield _sse({"type": "error", "message": f"no discussion '{did}'"})
                    return
                # Every few seconds, ask the queue whether anything is still
                # running it — a dead review must not be watched for 40 minutes.
                if i % 5 == 4:
                    discussion_svc.settle(db, disc)
                for t in sorted(disc.turns, key=lambda x: x.seq):
                    if t.seq <= last:
                        continue
                    last = t.seq
                    yield _sse({"type": "turn_end", **t.to_dict()})
                if disc.status in ("done", "error"):
                    if disc.status == "done":
                        yield _sse({"type": "synthesis", "synthesis": disc.synthesis or {}})
                    else:
                        why = (disc.synthesis or {}).get("error") or "the review stopped"
                        yield _sse({"type": "error", "message": f"Review stopped — {why}"})
                    yield _sse({"type": "done", "status": disc.status})
                    return
                time.sleep(1.0)
            yield _sse({"type": "timeout"})
        finally:
            db.close()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


class FollowIn(BaseModel):
    kind: str  # "sharpen" | "audit"


@router.post("/discussions/{did}/follow", status_code=201)
def follow_up(did: str, body: FollowIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The next run on the same idea, linked to this one.

    - audit a sharpened idea: the panel reviews its last version, all six
      elements, for what the loop did not reach;
    - sharpen after an audit: the loop starts from the same idea and attacks
      the elements the audit found weak or broken first;
    - sharpen on from a sharpened idea: the loop picks up its last version.
    """
    from ..services import evolve

    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    syn = disc.synthesis or {}
    common = dict(project_id=disc.project_id, paper_ids=list(disc.paper_ids or []), idea_id=disc.idea_id or "",
                  parent_id=disc.id, status="pending")
    if body.kind == "audit":
        topic = evolve.render(syn["final_parts"]) if syn.get("final_parts") else disc.topic
        new = Discussion(topic=topic, personas=list(prompts.DEFAULT_PERSONAS), axes=list(prompts.DEFAULT_AXES),
                         rounds=2, mode="review", **common)
    elif body.kind == "sharpen":
        seed = [{"axis": r.get("axis"), "verdict": r.get("verdict"),
                 "objection": " ".join(x for x in (r.get("finding"), r.get("weakest_point")) if x)}
                for r in syn.get("scorecard") or [] if r.get("verdict") in ("broken", "weak")]
        seed.sort(key=lambda s: 0 if s["verdict"] == "broken" else 1)
        new = Discussion(topic=disc.topic, personas=list(disc.personas or prompts.DEFAULT_PERSONAS), axes=[],
                         rounds=max(1, min(disc.rounds or 3, 5)) if disc.mode == "evolve" else 3,
                         mode="evolve", seed=seed, **common)
    else:
        raise HTTPException(400, "kind is 'sharpen' or 'audit'")
    db.add(new)
    db.commit()
    return new.to_dict()


@router.get("/discussions/{did}/thread")
def discussion_thread(did: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """The runs this one continues, oldest first, ending with it — every
    sharpening and audit of the idea, so its whole trajectory can be read back."""
    chain: list[Discussion] = []
    seen: set[str] = set()
    cur = db.get(Discussion, did)
    if cur is None:
        raise HTTPException(404, f"no discussion '{did}'")
    while cur is not None and cur.id not in seen and len(chain) < 30:
        seen.add(cur.id)
        chain.append(cur)
        cur = db.get(Discussion, cur.parent_id) if cur.parent_id else None
    return [d.to_dict() for d in reversed(chain)]


@router.post("/discussions/{did}/keep")
def discussion_keep(did: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """An evolved idea's last kept version, onto the board."""
    from ..services import evolve

    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    if not ((disc.synthesis or {}).get("final_parts") or (disc.synthesis or {}).get("final")):
        raise HTTPException(400, "this discussion has no sharpened idea to keep")
    idea = evolve.keep_final(db, disc)
    db.commit()
    return {"idea": idea.to_dict()}


@router.post("/discussions/{did}/to-ideas")
def discussion_to_ideas(did: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    disc = db.get(Discussion, did)
    if disc is None:
        raise HTTPException(404, f"no discussion '{did}'")
    if not (disc.synthesis or {}).get("next_actions"):
        raise HTTPException(400, "this discussion has no next actions to convert")
    made = discussion_svc.actions_to_ideas(db, disc)
    db.commit()
    return {"created": [i.to_dict() for i in made]}


# --------------------------------------------------------------------------
# the pantry's reading: what each paper gives the kitchen
# --------------------------------------------------------------------------

_CITE_LINK = __import__("re").compile(r"\[(@?[^\]]+)\]\([^)\s]+\)")


@router.get("/projects/{pid}/pantry-reading")
def pantry_reading(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Everything the project's papers give the Studio, in one place and with
    one rule, so the pantry shows the same things the reader does:

    - yours: every mark of yours that says something — a comment, a role
      (claim, challenge, compare, example), a ◆ concept, or 💡 sent as an
      idea — on any edition of the paper;
    - the AI read's: what its parse found the paper leaves open, and the
      limits it admits.
    """
    project = get_project(db, pid)
    papers = ingest.project_papers(db, project.id)
    ids = [p.id for p in papers]
    yours: list[dict[str, Any]] = []
    if ids:
        for a in db.scalars(select(Annotation).where(Annotation.paper_id.in_(ids))).all():
            tags = [t for t in (a.tags or []) if isinstance(t, str)]
            if a.origin == "ai" or any(t.startswith("ai:") for t in tags):
                continue
            concept = next((t[8:] for t in tags if t.startswith("concept:")), "")
            idea_id = next((r.get("idea_id") for r in (a.refs or []) if isinstance(r, dict) and r.get("idea_id")), "")
            comment = (a.comment or "").strip()
            if not (comment or a.role or concept or "idea" in tags):
                continue
            yours.append({
                "mark_id": a.id, "paper_id": a.paper_id, "page": a.page + 1, "edition": a.edition or "",
                "seq": a.seq or 0, "color": a.color, "role": a.role or "", "concept": concept,
                "idea_id": idea_id or ("pending" if "idea" in tags else ""),
                "quote": (a.quote or "").strip()[:400],
                "comment": _CITE_LINK.sub(lambda m: m.group(1), comment)[:1200],
            })
    yours.sort(key=lambda x: (x["paper_id"], x["edition"], x["page"], x["seq"]))
    ai = []
    for pid_, an in ingest.analyses_for(db, ids).items():
        for q in (an.open_questions or [])[:3]:
            if str(q).strip():
                ai.append({"paper_id": pid_, "kind": "open", "text": str(q).strip()})
        for q in (an.limitations or [])[:3]:
            if str(q).strip():
                ai.append({"paper_id": pid_, "kind": "limit", "text": str(q).strip()})
    return {"yours": yours, "ai": ai}
