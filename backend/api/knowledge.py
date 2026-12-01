"""The parsed literature: lineage forest, clusters, vocabulary."""

from __future__ import annotations

import hashlib
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import ClusterRun, Job, Paper, PaperLink, Project
from ..services import embed, graphlayout, ingest, jobs, map_reading, predecessors, prompts, proximity
from ..services.llm import LLMError, complete_json, provider_ready

router = APIRouter(tags=["knowledge"])

REAL_RELATIONS = {"extends", "advances", "contradicts", "applies", "compares"}


@router.get("/lineage")
def lineage(
    project: str | None = None,
    include_ghosts: bool = True,
    include_cites: bool = False,
    include_ideas: bool = False,
    min_confidence: float = 0.0,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """The advance forest: who built on whom, and what changed at each step."""
    papers = ingest.project_papers(db, project)
    in_scope = {p.id: p for p in papers}
    analyses = ingest.analyses_for(db, list(in_scope))
    cluster_of = _cluster_lookup(db, project)

    links = db.scalars(select(PaperLink)).all()
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    ghosts: dict[str, dict[str, Any]] = {}

    for p in papers:
        a = analyses.get(p.id)
        nodes.append({
            "id": p.id,
            "kind": "paper",
            "title": p.title,
            "author_line": p.short_authors(),
            "year": p.year,
            "venue": p.venue,
            "status": p.status,
            "rating": p.rating,
            "has_pdf": bool(p.pdf_path),
            "analyzed": a is not None,
            "key_advance": a.key_advance if a else "",
            "problem": a.problem if a else "",
            "cluster": cluster_of.get(p.id, -1),
            "tags": [t.name for t in p.tags],
        })

    for l in links:
        if l.dst_paper_id not in in_scope:
            continue
        if l.relation == "cites" and not include_cites:
            continue
        if l.src_paper_id:
            if l.src_paper_id not in in_scope:
                continue
            src = l.src_paper_id
        else:
            if not include_ghosts or not l.src_title:
                continue
            key = f"ghost:{l.src_title.lower()[:80]}"
            if key not in ghosts:
                ghosts[key] = {"id": key, "kind": "ghost", "title": l.src_title,
                               "author_line": "", "year": None, "analyzed": False,
                               "cluster": -1, "tags": []}
            src = key
        if l.confidence and l.confidence < min_confidence:
            continue
        edges.append({"src": src, "dst": l.dst_paper_id, "relation": l.relation,
                      "delta": l.delta, "confidence": l.confidence,
                      "id": l.id, "source": l.source})

    nodes.extend(ghosts.values())

    # Your own ideas sit one step past the papers they lean on — the map then
    # shows the literature and what you intend to do about it as one picture.
    idea_count = 0
    if include_ideas and project:
        from ..models import Idea

        for idea in db.scalars(select(Idea).where(Idea.project_id == project)).all():
            if idea.status == "dropped":
                continue
            nodes.append({
                "id": idea.id,
                "kind": "idea",
                "title": idea.title,
                "author_line": idea.kind or "spark",
                "year": None,
                "status": idea.status,
                "analyzed": True,
                "cluster": -1,
                "tags": idea.tags or [],
                "promoted_node": idea.promoted_node,
            })
            idea_count += 1
            for pid in idea.source_paper_ids or []:
                if pid in in_scope:
                    edges.append({"src": pid, "dst": idea.id, "relation": "idea",
                                  "delta": idea.hypothesis[:160], "confidence": 1.0,
                                  "id": f"idea-{idea.id}-{pid}", "source": "idea"})
            if idea.parent_id:
                edges.append({"src": idea.parent_id, "dst": idea.id, "relation": "idea",
                              "delta": "builds on", "confidence": 1.0,
                              "id": f"idea-parent-{idea.id}", "source": "idea"})

    laid = graphlayout.layout(nodes, edges, x_gap=300, y_gap=96)

    connected = {e["src"] for e in edges} | {e["dst"] for e in edges}
    return {
        "nodes": laid["nodes"],
        "edges": laid["edges"],
        "layers": laid["layers"],
        "depth": laid["depth"],
        "size": laid["size"],
        "stats": {
            "papers": len(papers),
            "analyzed": sum(1 for n in nodes if n.get("kind") == "paper" and n.get("analyzed")),
            "ghosts": len(ghosts),
            "ideas": idea_count,
            "edges": len(edges),
            "orphans": sum(1 for p in papers if p.id not in connected),
            "cycles_broken": laid["cycles_broken"],
        },
    }


def _cluster_lookup(db: Session, project: str | None) -> dict[str, int]:
    run = db.scalars(
        select(ClusterRun).where(ClusterRun.project_id == (project or ""))
        .order_by(ClusterRun.created_at.desc())
    ).first()
    if run is None:
        return {}
    return {p["paper_id"]: p["cluster"] for p in run.points or []}


class LinkIn(BaseModel):
    src_paper_id: str = ""
    src_title: str = ""
    dst_paper_id: str
    relation: str = "advances"
    delta: str = ""


@router.post("/lineage/links", status_code=201)
def create_link(body: LinkIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    if not (body.src_paper_id or body.src_title):
        raise HTTPException(400, "a link needs either src_paper_id or src_title")
    if db.get(Paper, body.dst_paper_id) is None:
        raise HTTPException(404, f"no paper '{body.dst_paper_id}'")
    if body.relation not in REAL_RELATIONS | {"cites"}:
        raise HTTPException(400, f"relation must be one of {sorted(REAL_RELATIONS | {'cites'})}")
    link = PaperLink(src_paper_id=body.src_paper_id or None, src_title=body.src_title,
                     dst_paper_id=body.dst_paper_id, relation=body.relation,
                     delta=body.delta, confidence=1.0, source="manual")
    db.add(link)
    db.commit()
    return link.to_dict()


@router.delete("/lineage/links/{lid}")
def delete_link(lid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    link = db.get(PaperLink, lid)
    if link is None:
        raise HTTPException(404, f"no link '{lid}'")
    db.delete(link)
    db.commit()
    return {"deleted": lid}


@router.post("/lineage/relink")
def relink(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Re-match unresolved references against the library after new arrivals."""
    n = ingest.relink_library(db)
    db.commit()
    return {"resolved": n}


# --------------------------------------------------------------------------
# clusters
# --------------------------------------------------------------------------


class ClusterIn(BaseModel):
    project_id: str = ""
    method: str = "tfidf"  # tfidf | keyword
    k: int | None = None
    use_fulltext: bool = False
    label: bool = True  # name the clusters with the model when one is configured


@router.post("/clusters/run")
def run_clusters(body: ClusterIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    papers = ingest.project_papers(db, body.project_id or None)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    try:
        result = embed.cluster(papers, analyses, method=body.method, k=body.k,
                               use_fulltext=body.use_fulltext)
    except embed.NotEnoughData as e:
        raise HTTPException(400, str(e))

    warning = ""
    if body.label and provider_ready():
        try:
            _label_clusters(result, papers)
        except LLMError as e:
            warning = f"clusters computed, naming skipped: {e}"

    run = ClusterRun(
        project_id=body.project_id or "", scope="project" if body.project_id else "all",
        method=result["method"], params=result["params"], k=result["k"],
        silhouette=result["silhouette"], clusters=result["clusters"], points=result["points"],
    )
    db.add(run)
    db.commit()
    out = run.to_dict()
    out["papers"] = {p.id: {"title": p.title, "year": p.year,
                            "author_line": p.short_authors(), "status": p.status}
                     for p in papers}
    if warning:
        out["warning"] = warning
    return out


def _label_clusters(result: dict, papers: list) -> None:
    by_id = {p.id: p for p in papers}
    blocks = []
    for c in result["clusters"]:
        members = [by_id[pt["paper_id"]].title for pt in result["points"]
                   if pt["cluster"] == c["id"] and pt["paper_id"] in by_id][:8]
        blocks.append(
            f"Cluster {c['id']} ({c['size']} papers)\n"
            f"Distinguishing terms: {', '.join(c['terms'])}\n"
            f"Titles:\n" + "\n".join(f"  - {t}" for t in members)
        )
    spec = prompts.REGISTRY["cluster_label"]
    data, _res = complete_json(spec.render(clusters="\n\n".join(blocks)), system=spec.system,
                               task=spec.task, temperature=spec.temperature,
                               max_tokens=spec.max_tokens)
    labels = data.get("labels") or {}
    for c in result["clusters"]:
        entry = labels.get(str(c["id"])) or labels.get(c["id"]) or {}
        if isinstance(entry, dict) and entry.get("label"):
            c["label"] = str(entry["label"])[:80]
            c["theme"] = str(entry.get("theme") or "")
        elif isinstance(entry, str) and entry:
            c["label"] = entry[:80]


@router.get("/clusters/latest")
def latest_clusters(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    run = db.scalars(
        select(ClusterRun).where(ClusterRun.project_id == project)
        .order_by(ClusterRun.created_at.desc())
    ).first()
    if run is None:
        raise HTTPException(404, "no cluster run yet for this scope")
    papers = ingest.project_papers(db, project or None)
    out = run.to_dict()
    out["papers"] = {p.id: {"title": p.title, "year": p.year,
                            "author_line": p.short_authors(), "status": p.status}
                     for p in papers}
    return out


@router.get("/keywords")
def keywords(project: str = "", top: int = 50, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Plain term frequency across a scope — the vocabulary view of a library."""
    papers = ingest.project_papers(db, project or None)
    return {"count": len(papers), "terms": embed.keyword_profile(papers, top=top)}


@router.get("/frontier")
def frontier(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Where the collected literature runs out.

    Leaves of the advance forest are the newest work you hold; their open
    questions and limitations are the openings.
    """
    papers = ingest.project_papers(db, project or None)
    in_scope = {p.id for p in papers}
    analyses = ingest.analyses_for(db, list(in_scope))
    links = [l for l in db.scalars(select(PaperLink)).all()
             if l.dst_paper_id in in_scope and l.relation != "cites"]
    has_successor = {l.src_paper_id for l in links if l.src_paper_id}

    leaves = []
    for p in papers:
        if p.id in has_successor:
            continue
        a = analyses.get(p.id)
        if a is None:
            continue
        leaves.append({
            "paper_id": p.id, "title": p.title, "year": p.year,
            "new_state": a.new_state, "open_questions": a.open_questions or [],
            "limitations": a.limitations or [],
        })
    leaves.sort(key=lambda x: -(x["year"] or 0))

    unanalyzed = [{"paper_id": p.id, "title": p.title}
                  for p in papers if p.id not in analyses]
    return {"leaves": leaves, "unanalyzed": unanalyzed,
            "counts": {"papers": len(papers), "leaves": len(leaves),
                       "unanalyzed": len(unanalyzed)}}


# --------------------------------------------------------------------------
# the proximity map
# --------------------------------------------------------------------------


def _build_map(db: Session, project: str, knn: int, min_score: float,
               use_fulltext: bool, k: int | None) -> tuple[dict[str, Any], list, str]:
    papers = ingest.project_papers(db, project or None)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    in_scope = {p.id for p in papers}
    links = [l for l in db.scalars(select(PaperLink)).all()
             if l.src_paper_id in in_scope and l.dst_paper_id in in_scope]
    try:
        out = proximity.build(papers, analyses, links, knn=knn, min_score=min_score,
                              use_fulltext=use_fulltext, k=k)
    except embed.NotEnoughData as e:
        raise HTTPException(400, str(e))
    return out, papers, _theme_signature(out)


@router.get("/papermap")
def paper_map(
    project: str = "",
    knn: int = proximity.DEFAULT_KNN,
    min_score: float = proximity.DEFAULT_MIN_SCORE,
    use_fulltext: bool = False,
    k: int | None = None,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """What sits near what, and why.

    The lineage forest can only draw an edge where a reference resolved inside
    the same project, which in a real reading list is a handful. This draws the
    other relationships — shared concepts, shared topic, and the citations that
    did resolve — so every paper has neighbours and every edge explains itself.

    Deliberately free of model calls: the map is re-fetched whenever a control
    moves. What a model has made of it is added from what was kept, and is
    otherwise earned by asking — see `POST /papermap/read`.
    """
    out, papers, sig = _build_map(db, project, knn, min_score, use_fulltext, k)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    map_reading.decorate(db, project, out, papers, analyses)
    # The papers each one grew out of — in the map, or drawn as ghosts.
    predecessors.decorate(db, out, papers, analyses)
    _record_grouping(db, project, out, sig)
    return out


class ReadMapIn(BaseModel):
    project: str
    #: Read it all over, rather than only what has not been read.
    again: bool = False


@router.post("/papermap/read")
def read_map(body: ReadMapIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Have a model group the papers and label the lines between them."""
    proj = db.get(Project, body.project)
    if proj is None:
        raise HTTPException(404, "no such project")
    if len(ingest.project_papers(db, body.project)) < 3:
        raise HTTPException(400, "a map needs at least 3 papers")
    if not body.again and map_reading.unchanged(db, body.project):
        return {"job_id": "", "unchanged": True}
    if not provider_ready():
        raise HTTPException(400, "no model configured — set one in Settings")
    name, pid = proj.name, proj.id
    db.rollback()
    jobs.enqueue("map_reading", {"project_id": pid, "again": body.again}, label=f"read the map · {name[:60]}",
                 project_id=pid, coalesce_key=f"map_reading:{pid}")
    job = db.scalar(select(Job).where(Job.coalesce_key == f"map_reading:{pid}").order_by(Job.created_at.desc()))
    return {"job_id": job.id if job else ""}


def _record_grouping(db: Session, project: str, out: dict, sig: str) -> None:
    """Store the grouping as the scope's cluster run.

    The lineage map's "colour by cluster" reads the latest run, so without this
    the two maps would tint the same papers differently and neither would be
    believable. Written only when the grouping actually changed — the map is
    re-fetched whenever a control moves, and a row per fetch is a log, not a
    cache.
    """
    latest = db.scalars(
        select(ClusterRun).where(ClusterRun.project_id == (project or ""))
        .order_by(ClusterRun.created_at.desc())
    ).first()
    if latest is not None and (latest.params or {}).get("sig") == sig:
        return
    db.add(ClusterRun(
        project_id=project or "", scope="project" if project else "all", method="proximity",
        params={**out["params"], "sig": sig}, k=out["stats"]["k"],
        silhouette=out["stats"]["silhouette"],
        clusters=[{"id": t["id"], "label": t["label"], "terms": t["terms"], "size": t["size"],
                   "exemplar_paper_id": t["exemplar_paper_id"],
                   "exemplar_title": t["exemplar_title"], "year_range": t["year_range"],
                   "theme": t.get("theme", "")}
                  for t in out["themes"]],
        points=[{"paper_id": n["id"], "x": 0.0, "y": 0.0, "cluster": n["theme"]}
                for n in out["nodes"]],
    ))
    db.commit()


def _theme_signature(out: dict) -> str:
    """Identity of a grouping, so names are reused until the grouping changes."""
    parts = []
    for t in sorted(out["themes"], key=lambda x: x["id"]):
        members = sorted(n["id"] for n in out["nodes"] if n["theme"] == t["id"])
        parts.append(f"{t['id']}:{','.join(members)}")
    return hashlib.sha1("|".join(parts).encode()).hexdigest()[:16]
