"""Papers a search has already put in front of you.

A list of "what's new" is only news the first time. After that, a paper you
were shown and passed over should say so, not dress up as a find. Rows are
recognised by the same identities the library dedupes on (DOI, arXiv id,
normalised title), so a preprint seen last month is still recognised when it
comes back as the conference version.
"""

from __future__ import annotations

from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Impression, utcnow
from .ingest import identity


def _index(rows: list[Impression]) -> Callable[[dict[str, Any]], Impression | None]:
    by_doi = {r.doi: r for r in rows if r.doi}
    by_arxiv = {r.arxiv: r for r in rows if r.arxiv}
    by_title = {r.title_norm: r for r in rows if r.title_norm}

    def find(meta: dict[str, Any]) -> Impression | None:
        doi, arxiv, title = identity(meta)
        return (by_doi.get(doi) if doi else None) or (by_arxiv.get(arxiv) if arxiv else None) or (
            by_title.get(title) if len(title) > 12 else None)

    return find


def lookup(db: Session) -> Callable[[dict[str, Any]], Impression | None]:
    """A finder over every impression so far, read once."""
    return _index(list(db.scalars(select(Impression)).all()))


def record(db: Session, metas: list[dict[str, Any]], *, source: str, project_id: str = "") -> None:
    """Note that these were shown, now. Re-showing one bumps its count."""
    find = lookup(db)
    now = utcnow()
    for m in metas:
        doi, arxiv, title = identity(m)
        if not (doi or arxiv or title):
            continue
        row = find(m)
        if row is None:
            row = Impression(doi=doi, arxiv=arxiv, title_norm=title, title=m.get("title") or "",
                             source=source, project_id=project_id, first_seen=now, last_seen=now, times=1)
            db.add(row)
            # Seen twice in one list (two queries found it) is still once.
            find = _extend(find, row)
            continue
        row.last_seen = now
        row.times = (row.times or 1) + 1
        row.doi = row.doi or doi
        row.arxiv = row.arxiv or arxiv
        row.title_norm = row.title_norm or title
    db.commit()


def _extend(find: Callable[[dict[str, Any]], Impression | None], row: Impression):
    extra = _index([row])
    return lambda m: find(m) or extra(m)


def as_seen(row: Impression | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {"first": row.first_seen, "last": row.last_seen, "times": row.times or 1}
