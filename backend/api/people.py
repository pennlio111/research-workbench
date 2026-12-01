"""Authors and labs: the map of who wrote what, and each author's papers."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..db import get_db
from ..services import jobs, people

router = APIRouter(tags=["people"])


@router.get("/people/graph")
def people_graph(project: str = "", kind: str = Query("authors", pattern="^(authors|labs)$"),
                 min_papers: int = Query(2, ge=1, le=20), limit: int = Query(150, ge=10, le=600),
                 db: Session = Depends(get_db)) -> dict[str, Any]:
    return people.graph(db, project=project, kind=kind, min_papers=min_papers, limit=limit)


@router.get("/people/authors")
def people_authors(project: str = "", q: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    return people.authors(db, project=project, q=q)


@router.get("/people/more")
def people_more(author: str, project_id: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    return people.more_by(db, author, project_id=project_id)


class EnrichIn(BaseModel):
    project: str = ""
    again: bool = False


@router.post("/people/enrich")
def people_enrich(body: EnrichIn) -> dict[str, Any]:
    job = jobs.enqueue("people_enrich", {"project": body.project, "again": body.again},
                       label="authors & labs · OpenAlex", project_id=body.project,
                       coalesce_key=f"people_enrich:{body.project}")
    return {"job_id": job.id if job else "", "queued": bool(job)}
