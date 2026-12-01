"""Papers, said for someone outside the workbench.

A shared list has to stand on its own: the reader of a Slack message has none
of the library's context, so each paper goes out with a link that opens it, who
wrote it and when, and one sentence on what it is. That sentence is the guided
read's TL;DR when there is one — written to be understood cold — and otherwise
the abstract's opening, never the library's advance line, which is phrased
against the other papers on the shelf and means little without them.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy.orm import Session

from ..models import Paper
from . import bibtex


def link(p: Paper) -> str:
    if p.doi and not p.doi.lower().startswith("10.48550/arxiv."):
        return f"https://doi.org/{p.doi}"
    if p.arxiv_id:
        return "https://arxiv.org/abs/" + re.sub(r"v\d+$", "", p.arxiv_id)
    if p.doi:
        return f"https://doi.org/{p.doi}"
    return p.url or ""


def _lead(text: str, limit: int = 240) -> str:
    text = " ".join((text or "").split())
    if not text:
        return ""
    m = re.search(r"(?<=[.!?])\s+(?=[A-Z])", text)
    first = text[: m.start()] if m and m.start() <= limit else text
    return first if len(first) <= limit else first[: limit - 1].rstrip() + "…"


def description(p: Paper) -> tuple[str, str]:
    """(sentence, where it came from)."""
    tldr = ((p.meta or {}).get("guide") or {}).get("one_line") or ""
    if tldr.strip():
        return " ".join(tldr.split()), "tldr"
    lead = _lead(p.abstract)
    return (lead, "abstract") if lead else ("", "")


def entries(db: Session, paper_ids: list[str]) -> list[dict[str, Any]]:
    out = []
    for pid in paper_ids:
        p = db.get(Paper, pid)
        if p is None:
            continue
        desc, source = description(p)
        try:
            bib = bibtex.render(p)
        except Exception:
            bib = ""
        out.append({
            "id": p.id,
            "title": p.title,
            "authors": p.short_authors(),
            "year": p.year,
            "venue": p.venue or "",
            "link": link(p),
            "doi": p.doi or "",
            "description": desc,
            "source": source,
            "bibtex": bib,
        })
    return out
