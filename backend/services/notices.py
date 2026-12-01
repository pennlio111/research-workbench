"""Messages the workbench leaves for you (models.Notice).

Off-peak work runs at night and on weekends; a toast then is a toast nobody
sees. What it did is written here instead and kept until read.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..models import Notice

KEEP = 200  # older ones are dropped as new ones arrive


def add(db: Session, kind: str, title: str, *, body: str = "", link: str = "",
        items: list[dict[str, Any]] | None = None) -> Notice:
    n = Notice(kind=kind, title=title[:200], body=body, link=link, items=items or [])
    db.add(n)
    db.commit()
    old = db.scalars(select(Notice).order_by(Notice.created_at.desc()).offset(KEEP)).all()
    for o in old:
        db.delete(o)
    if old:
        db.commit()
    return n


def recent(db: Session, limit: int = 50) -> list[Notice]:
    return list(db.scalars(select(Notice).order_by(Notice.created_at.desc()).limit(limit)).all())


def unread(db: Session) -> int:
    return db.scalar(select(func.count()).select_from(Notice).where(Notice.read == 0)) or 0


def mark_read(db: Session, ids: list[str] | None = None) -> int:
    q = select(Notice).where(Notice.read == 0)
    if ids:
        q = q.where(Notice.id.in_(ids))
    rows = db.scalars(q).all()
    for r in rows:
        r.read = 1
    db.commit()
    return len(rows)
