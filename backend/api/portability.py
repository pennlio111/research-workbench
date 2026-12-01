"""Getting everything back out again.

A tool you cannot leave is a tool you should not adopt, and a research log that
only exists inside one app is a research log you will lose. Three ways out:

  bundle    complete JSON, re-importable, nothing dropped
  log       one Markdown document a human can read without this app
  bibtex    the library, for anything that speaks BibTeX

The Markdown log is the important one. It is the thing you would otherwise keep
in a notes app: what the project is, what you tried in order, what came of it,
what the papers said, and what is still open.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import settings
from ..db import get_db
from ..models import (
    IDEA_TEXT, Analysis, Annotation, ClusterRun, Discussion, Idea, IdeaEntry, Note, PaperLink,
    Project, ProjectPaper, TEdge, TNode, utcnow,
)
from ..services import bibtex as bibtex_svc
from ..services import ideas as idea_svc
from ..services import ingest, repo_sync, trajectory_io

router = APIRouter(tags=["portability"])

BUNDLE_VERSION = "workbench-bundle/1"


def _project_or_none(db: Session, pid: str) -> Project | None:
    if not pid:
        return None
    p = db.get(Project, pid) or db.scalar(select(Project).where(Project.key == pid))
    if p is None:
        raise HTTPException(404, f"no project '{pid}'")
    return p


# --------------------------------------------------------------------------
# bundle
# --------------------------------------------------------------------------


@router.get("/export/bundle")
def export_bundle(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Everything, in one re-importable document."""
    proj = _project_or_none(db, project)
    papers = ingest.project_papers(db, proj.id if proj else None)
    pids = {p.id for p in papers}

    projects = [proj] if proj else db.scalars(select(Project)).all()
    out: dict[str, Any] = {
        "version": BUNDLE_VERSION,
        "exported_at": utcnow(),
        "scope": proj.key if proj else "all",
        "projects": [],
        "papers": [],
    }

    for p in projects:
        nodes = db.scalars(select(TNode).where(TNode.project_id == p.id)).all()
        edges = db.scalars(select(TEdge).where(TEdge.project_id == p.id)).all()
        ideas = db.scalars(select(Idea).where(Idea.project_id == p.id)).all()
        entries: dict[str, list[IdeaEntry]] = {}
        for e in db.scalars(select(IdeaEntry).where(IdeaEntry.idea_id.in_([i.id for i in ideas]))
                            .order_by(IdeaEntry.id)).all():
            entries.setdefault(e.idea_id, []).append(e)
        discussions = db.scalars(select(Discussion).where(Discussion.project_id == p.id)).all()
        members = db.scalars(select(ProjectPaper).where(ProjectPaper.project_id == p.id)).all()
        out["projects"].append({
            **p.to_dict(),
            "paper_ids": [m.paper_id for m in members],
            "trajectory": trajectory_io.export_project(db, p),
            "nodes": [n.to_dict() for n in nodes],
            "edges": [e.to_dict() for e in edges],
            "ideas": [{**i.to_dict(), "entries": [e.to_dict() for e in entries.get(i.id, [])]}
                      for i in ideas],
            "discussions": [d.to_dict() for d in discussions],
        })

    analyses = ingest.analyses_for(db, list(pids))
    links = [l for l in db.scalars(select(PaperLink)).all()
             if l.dst_paper_id in pids or l.src_paper_id in pids]
    for p in papers:
        out["papers"].append({
            **p.to_dict(full=True),
            "analysis": analyses[p.id].to_dict() if p.id in analyses else None,
            "pdf_path": p.pdf_path,  # relative to the files/ directory
        })
    out["links"] = [l.to_dict() for l in links]
    out["clusters"] = [
        c.to_dict() for c in db.scalars(
            select(ClusterRun).order_by(ClusterRun.created_at.desc()).limit(3)
        ).all()
    ]
    return out


class ImportIn(BaseModel):
    bundle: dict[str, Any]
    merge: bool = True


@router.post("/import/bundle")
def import_bundle(body: ImportIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Load a bundle back. Existing papers are matched and enriched, not duplicated."""
    b = body.bundle
    if str(b.get("version", "")).split("/")[0] != "workbench-bundle":
        raise HTTPException(400, "that does not look like a workbench bundle")

    report = {"papers": 0, "papers_new": 0, "notes": 0, "annotations": 0,
              "analyses": 0, "projects": 0, "ideas": 0, "nodes": 0}
    id_map: dict[str, str] = {}

    for pd in b.get("papers") or []:
        paper, created = ingest.create_paper(db, {
            "title": pd.get("title", ""), "authors": pd.get("authors") or [],
            "year": pd.get("year"), "venue": pd.get("venue", ""),
            "abstract": pd.get("abstract", ""), "doi": pd.get("doi", ""),
            "arxiv_id": pd.get("arxiv_id", ""), "url": pd.get("url", ""),
            "pdf_url": pd.get("pdf_url", ""), "source": pd.get("source", "import"),
            "meta": pd.get("meta") or {},
        }, tags=pd.get("tags") or [])
        id_map[pd["id"]] = paper.id
        report["papers"] += 1
        report["papers_new"] += created
        # Where the reading stands travels with a paper that is new here; one
        # already in this library keeps the state its reader gave it.
        if created:
            if pd.get("status") in _READING_STATES:
                paper.status = pd["status"]
            paper.starred = int(bool(pd.get("starred")))
        if pd.get("pdf_path") and not paper.pdf_path:
            candidate = settings.files_dir() / pd["pdf_path"]
            if candidate.exists():
                paper.pdf_path = pd["pdf_path"]

        have_notes = {n.title for n in paper.notes}
        for nd in pd.get("notes") or []:
            if nd.get("title") in have_notes:
                continue
            db.add(Note(paper_id=paper.id, kind=nd.get("kind", "manual"),
                        title=nd.get("title", ""), content=nd.get("content", ""),
                        model=nd.get("model", ""), anchor_page=nd.get("anchor_page") or 0,
                        created_at=nd.get("created_at") or utcnow()))
            report["notes"] += 1

        have_marks = {(a.page, a.quote) for a in paper.annotations}
        for ad in pd.get("annotations") or []:
            if (ad.get("page"), ad.get("quote")) in have_marks:
                continue
            db.add(Annotation(paper_id=paper.id, page=ad.get("page", 0),
                              rects=ad.get("rects") or [], color=ad.get("color", "yellow"),
                              quote=ad.get("quote", ""), comment=ad.get("comment", "")))
            report["annotations"] += 1

        an = pd.get("analysis")
        if an and not db.scalar(select(Analysis).where(Analysis.paper_id == paper.id)):
            fields = {k: v for k, v in an.items()
                      if k not in ("id", "paper_id", "created_at")}
            db.add(Analysis(paper_id=paper.id, **fields))
            report["analyses"] += 1
        db.flush()

    for ld in b.get("links") or []:
        src = id_map.get(ld.get("src_paper_id") or "")
        dst = id_map.get(ld.get("dst_paper_id") or "")
        if not dst:
            continue
        exists = db.scalar(select(PaperLink).where(
            PaperLink.src_paper_id == src, PaperLink.dst_paper_id == dst,
            PaperLink.relation == ld.get("relation", "advances")))
        if exists:
            continue
        db.add(PaperLink(src_paper_id=src, dst_paper_id=dst,
                         src_title=ld.get("src_title", ""), relation=ld.get("relation", "advances"),
                         delta=ld.get("delta", ""), confidence=ld.get("confidence", 0.0),
                         source=ld.get("source", "import")))

    from .projects import slugify

    for prd in b.get("projects") or []:
        key = slugify(prd.get("key") or prd.get("name") or "imported")
        proj = db.scalar(select(Project).where(Project.key == key))
        if proj is None:
            proj = Project(key=key, name=prd.get("name") or key,
                           description=prd.get("description", ""), kind=prd.get("kind", "research"),
                           repo_path=prd.get("repo_path", ""))
            db.add(proj)
            db.flush()
            report["projects"] += 1
        if prd.get("trajectory") and not db.scalar(
            select(TNode).where(TNode.project_id == proj.id)
        ):
            counts = trajectory_io.import_into_project(db, proj, prd["trajectory"])
            report["nodes"] += sum(counts.get(k, 0) for k in ("state", "action", "observation"))
        for pid in prd.get("paper_ids") or []:
            mapped = id_map.get(pid)
            if mapped and not db.get(ProjectPaper, {"project_id": proj.id, "paper_id": mapped}):
                db.add(ProjectPaper(project_id=proj.id, paper_id=mapped))
        for idd in prd.get("ideas") or []:
            if db.scalar(select(Idea).where(Idea.project_id == proj.id,
                                            Idea.title == idd.get("title", ""))):
                continue
            created = idd.get("created_at") or utcnow()
            idea = Idea(project_id=proj.id, kind=idd.get("kind", "spark"),
                        **{f: idd.get(f, "") for f in IDEA_TEXT},
                        status=idd.get("status", "seed"), tags=idd.get("tags") or [],
                        source_paper_ids=[id_map.get(x, x) for x in idd.get("source_paper_ids") or []],
                        origin=idd.get("origin", "import"),
                        # A plan hung after a step keeps its place on the
                        # roadmap; one hung after another idea cannot, as that
                        # idea's id is not the id it gets here.
                        after=idd.get("after", "") if _STEP_ID.match(idd.get("after") or "") else "",
                        novelty=idd.get("novelty") or 0,
                        # An idea is as old as the day it was had, not the day
                        # it was copied to another machine.
                        created_at=created, updated_at=idd.get("updated_at") or created)
            db.add(idea)
            for e in idd.get("entries") or []:
                db.add(IdeaEntry(idea=idea, at=e.get("at") or created, kind=e.get("kind", "note"),
                                 text=e.get("text", ""), changes=e.get("changes") or {},
                                 inferred=int(bool(e.get("inferred")))))
            report["ideas"] += 1

    db.commit()
    ingest.relink_library(db)
    db.commit()
    return report


_READING_STATES = {"unread", "to_read", "reading", "paused", "read"}
_STEP_ID = re.compile(r"^[SAO]\d+$")


# --------------------------------------------------------------------------
# the tutorial project
# --------------------------------------------------------------------------

TUTORIAL = Path(__file__).resolve().parent.parent / "demo" / "tutorial.json"
TUTORIAL_KEY = "tutorial"


@router.post("/demo/tutorial")
def load_tutorial(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Put the walk-through project in the library, or find the one already there.

    A small made-up line of work — teaching a tiny transformer to add — with a
    trajectory, papers at every stage of reading, and ideas on the Studio board,
    so every page has something on it before you have anything of your own.
    It is an ordinary project: delete it from its card when you are done.
    """
    have = db.scalar(select(Project).where(Project.key == TUTORIAL_KEY))
    if have is None:
        import_bundle(ImportIn(bundle=json.loads(TUTORIAL.read_text())), db)
        have = db.scalar(select(Project).where(Project.key == TUTORIAL_KEY))
    if have is None:
        raise HTTPException(500, "the tutorial did not load")
    return {"id": have.id, "key": have.key}


# --------------------------------------------------------------------------
# the human-readable log
# --------------------------------------------------------------------------


@router.get("/export/log", response_class=Response)
def export_log(project: str, db: Session = Depends(get_db)) -> Response:
    """The whole project as one Markdown document you could paste anywhere."""
    repo_sync.refresh(project)
    proj = _project_or_none(db, project)
    assert proj is not None
    papers = ingest.project_papers(db, proj.id)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    nodes = db.scalars(
        select(TNode).where(TNode.project_id == proj.id, TNode.kind != "registry")
        .order_by(TNode.created_at)
    ).all()
    ideas = db.scalars(select(Idea).where(Idea.project_id == proj.id)).all()
    idea_notes = idea_svc.board_trace(db, [i.id for i in ideas])
    discussions = db.scalars(
        select(Discussion).where(Discussion.project_id == proj.id).order_by(Discussion.created_at)
    ).all()

    L: list[str] = [f"# {proj.name}", ""]
    if proj.description:
        L += [proj.description, ""]
    L += [
        f"*{len(papers)} papers · {len(nodes)} logged steps · {len(ideas)} ideas · "
        f"currently at {proj.current_state or '—'}. Exported {utcnow()}.*",
        "",
        "---",
        "",
        "## What was tried, in order",
        "",
    ]

    if not nodes:
        L += ["*Nothing logged yet.*", ""]
    for n in nodes:
        p = n.payload or {}
        if n.kind == "state":
            L.append(f"### {n.node_id} — {n.title}")
            if n.summary:
                L.append(n.summary)
            for issue in p.get("known_issues") or []:
                L.append(f"- ⚠︎ known issue: {issue}")
            L.append("")
        elif n.kind == "action":
            L.append(f"**{n.node_id} · did:** {n.title}")
            if p.get("hypothesis"):
                L.append(f"> tests: {p['hypothesis']}")
            for c in p.get("commands") or []:
                L.append(f"    {c}")
            L.append("")
        else:
            verdict = n.status or "neutral"
            L.append(f"**{n.node_id} · saw:** {n.title}  `{verdict}`")
            if n.summary:
                L.append(n.summary)
            metrics = p.get("metrics") or {}
            if metrics:
                L.append("| metric | value |")
                L.append("|---|---|")
                for k, v in metrics.items():
                    L.append(f"| {k} | {v} |")
            for q in p.get("open_questions") or []:
                L.append(f"- ? open: {q}")
            L.append("")

    L += ["---", "", "## Ideas", ""]
    for group in ("exploring", "seed", "committed", "dropped"):
        members = [i for i in ideas if i.status == group]
        if not members:
            continue
        L.append(f"### {group}")
        for i in members:
            L.append(f"- **{i.title}**" + (f" — {i.hypothesis}" if i.hypothesis else "")
                     + f" *({i.created_at[:10]})*")
            if i.body:
                for line in i.body.splitlines():
                    if line.strip():
                        L.append(f"  {line}")
            if i.promoted_node:
                L.append(f"  → committed as {i.promoted_node}")
            for e in idea_notes[i.id]["notes"]:
                first, *rest = e["text"].splitlines()
                L.append(f"  - *{e['at'][:10]}* — {first}")
                L += [f"    {line}" for line in rest if line.strip()]
        L.append("")

    L += ["---", "", "## The literature", ""]
    for p in sorted(papers, key=lambda x: -(x.year or 0)):
        a = analyses.get(p.id)
        L.append(f"### {p.title}")
        L.append(f"*{p.short_authors()}, {p.year or 'n.d.'}"
                 + (f" · {p.venue}" if p.venue else "")
                 + (f" · {p.url}" if p.url else "") + "*")
        if a:
            L += [
                "",
                f"**Key advance.** {a.key_advance}",
                f"- *Before:* {a.prior_state}",
                f"- *Did:* {a.action}",
                f"- *Found:* {a.observation}",
            ]
            if a.limitations:
                L.append(f"- *Limits:* {'; '.join(a.limitations[:3])}")
        notes = [n for n in p.notes if n.content]
        for n in notes:
            L += ["", f"<details><summary>{n.kind.replace('_', ' ')} note</summary>", "",
                  n.content, "", "</details>"]
        marks = sorted(p.annotations, key=lambda m: (m.page, m.created_at))
        if marks:
            L += ["", "**Highlights**"]
            for m in marks:
                L.append(f"- p{m.page + 1} — “{m.quote.strip()[:220]}”"
                         + (f"  \n  *{m.comment}*" if m.comment else ""))
        L.append("")

    if discussions:
        L += ["---", "", "## Reviews", ""]
        for d in discussions:
            L.append(f"### {d.topic}")
            L.append(f"*{d.created_at[:10]} · {len(d.axes or [])} axes · {d.model}*")
            s = d.synthesis or {}
            for row in s.get("scorecard") or []:
                L.append(f"- **{row.get('axis')}** — `{row.get('verdict')}` {row.get('finding', '')}")
            if s.get("verdict"):
                L += ["", s["verdict"]]
            for a in s.get("next_actions") or []:
                L.append(f"- [ ] {a.get('title')} — {a.get('effort', '')}")
            L.append("")

    return Response("\n".join(L), media_type="text/markdown",
                    headers={"Content-Disposition": f'attachment; filename="{proj.key}-log.md"'})


@router.get("/export/bibtex", response_class=Response)
def export_bibtex(project: str = "", db: Session = Depends(get_db)) -> Response:
    proj = _project_or_none(db, project)
    papers = ingest.project_papers(db, proj.id if proj else None)
    body = "\n\n".join(bibtex_svc.render(p) for p in papers)
    name = (proj.key if proj else "library") + ".bib"
    return Response(body, media_type="text/plain",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/export/mermaid", response_class=Response)
def export_mermaid(project: str, kind: str = "trajectory", db: Session = Depends(get_db)) -> Response:
    """The diagram as text, so it can live in a README or a doc.

    Mermaid because it renders in GitHub, Notion and Obsidian without this app.
    """
    proj = _project_or_none(db, project)
    assert proj is not None
    lines = ["flowchart TD"]

    if kind == "trajectory":
        nodes = db.scalars(
            select(TNode).where(TNode.project_id == proj.id, TNode.kind != "registry")
        ).all()
        shape = {"state": ("[", "]"), "action": ("([", "])"), "observation": ("{{", "}}")}
        for n in nodes:
            o, c = shape.get(n.kind, ("[", "]"))
            label = n.title.replace('"', "'")[:60]
            lines.append(f'  {n.node_id}{o}"{n.node_id}: {label}"{c}')
        for e in db.scalars(select(TEdge).where(TEdge.project_id == proj.id)).all():
            lines.append(f"  {e.src} --> {e.dst}")
        for n in nodes:
            if n.status == "dead_end":
                lines.append(f"  style {n.node_id} stroke:#e4615c")
            elif n.status == "success":
                lines.append(f"  style {n.node_id} stroke:#68c68c")
    else:
        papers = ingest.project_papers(db, proj.id)
        idx = {p.id: f"P{i}" for i, p in enumerate(papers)}
        for p in papers:
            lines.append(f'  {idx[p.id]}["{p.title.replace(chr(34), chr(39))[:60]}"]')
        for l in db.scalars(select(PaperLink)).all():
            if l.src_paper_id in idx and l.dst_paper_id in idx and l.relation != "cites":
                lines.append(f"  {idx[l.src_paper_id]} -->|{l.relation}| {idx[l.dst_paper_id]}")

    name = f"{proj.key}-{kind}.mmd"
    return Response("\n".join(lines), media_type="text/plain",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
