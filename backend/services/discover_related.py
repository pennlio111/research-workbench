"""Which other projects a Discover find is also near.

A find comes from one project's weekly run, but your projects overlap — a
paper on self-play can matter to a game project and to a self-improvement one.
So each find says which *other* projects it may belong to, two ways:

  certain  the same paper was found by another project's run too
  near     by meaning: the find (title and abstract) is about as close to that
           project's nearest papers as to its own project's

"Near" compares with a project's three closest papers rather than an average
of all of them: an average blurs a broad project into something close to
everything (tried on real feeds: every find came out ~0.6 from every project).
Embeddings are the concept map's (bge-m3 on the local box, cached); when that
model cannot be reached, only the certain links are given.
"""

from __future__ import annotations

import time
from typing import Any

import numpy as np
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import FeedItem, Paper, Project, ProjectPaper
from . import concept_space

#: Within this of the find's own project, and at least this close: near.
MARGIN = 0.03
FLOOR = 0.58
TOP = 2
_MEMO: dict[str, tuple[float, dict[str, list[dict[str, Any]]]]] = {}
_TTL = 600.0


def _k3(M: np.ndarray, v: np.ndarray) -> float:
    s = M @ v
    return float(np.mean(np.sort(s)[-3:])) if len(s) else 0.0


def _norm(rows: list[list[float]]) -> np.ndarray:
    a = np.array(rows, dtype=float)
    return a / np.maximum(np.linalg.norm(a, axis=-1, keepdims=True), 1e-9)


def related(db: Session, items: list[FeedItem]) -> dict[str, list[dict[str, Any]]]:
    """For each find, by id: the other projects it is near, strongest first,
    as {id, key, name, accent, why: "found there too" | "near"}."""
    projects = [p for p in db.scalars(select(Project)).all()
                if p.key != "tutorial" and p.status != "done"]
    by_id = {p.id: p for p in projects}
    titles: dict[str, list[str]] = {}
    for pid, title in db.execute(select(ProjectPaper.project_id, Paper.title)
                                 .join(Paper, Paper.id == ProjectPaper.paper_id)).all():
        if pid in by_id and title:
            titles.setdefault(pid, []).append(title)
    stamp = "|".join(sorted(f"{k}:{len(v)}" for k, v in titles.items())) + "#" + ",".join(sorted(i.id for i in items))
    hit = _MEMO.get(stamp)
    if hit and time.monotonic() - hit[0] < _TTL:
        return hit[1]

    def card(p: Project, why: str, score: float = 0.0) -> dict[str, Any]:
        return {"id": p.id, "key": p.key, "name": p.name, "accent": p.accent, "why": why, "score": round(score, 3)}

    # Certain: the same paper in another project's feed.
    found: dict[str, set[str]] = {}
    for it in db.scalars(select(FeedItem)).all():
        if it.key:
            found.setdefault(it.key, set()).add(it.project_id)
    out: dict[str, list[dict[str, Any]]] = {}
    for it in items:
        out[it.id] = [card(by_id[q], "found there too") for q in sorted(found.get(it.key, set()))
                      if q != it.project_id and q in by_id]

    # Near, by meaning.
    pids = [p for p, t in titles.items() if len(t) >= 3]
    texts = [t for p in pids for t in titles[p][:120]]
    vecs = concept_space.embed(texts) if texts else None
    finds = concept_space.embed([f"{i.title}. {(i.abstract or '')[:600]}" for i in items]) if vecs else None
    if vecs and finds:
        mats, at = {}, 0
        for p in pids:
            n = len(titles[p][:120])
            mats[p] = _norm(vecs[at:at + n])
            at += n
        for it, fv in zip(items, finds):
            v = _norm([fv])[0]
            sims = {p: _k3(M, v) for p, M in mats.items()}
            own = sims.get(it.project_id, 0.0)
            have = {c["id"] for c in out[it.id]}
            near = sorted(((s, p) for p, s in sims.items()
                           if p != it.project_id and p not in have and s >= FLOOR and s >= own - MARGIN),
                          reverse=True)
            out[it.id] += [card(by_id[p], "near", s) for s, p in near]
    for k in out:
        out[k] = out[k][:TOP]
    _MEMO.clear()
    _MEMO[stamp] = (time.monotonic(), out)
    return out
