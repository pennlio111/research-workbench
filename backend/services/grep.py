"""⌘F for the whole workbench: every place a string occurs, exactly.

The library search (`search.py`) is ranked retrieval — words, stems, the best
few passages per paper. This is the other tool: grep. Type a string and see
*every* line that contains it, in every paper's pages, every abstract, mark,
note, idea and parsed record, with the line around each match and a link to the
spot. Substrings match (a part of a word, a formula fragment, Chinese text the
word index cannot cut), and it can be case-sensitive, whole-word, or a regex.

It scans rather than looks up, because a scan is the only thing that is
exhaustive and exact. The text is small enough for that — a library of a few
hundred papers is tens of megabytes — so it is read once into memory and kept
until something changes.
"""

from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from . import search as search_svc

# The kinds, in the order a group of results lists them.
KINDS = ("title", "page", "abstract", "mark", "note", "thought", "idea", "advance")

MAX_MATCHES = 2000      # in all
PER_DOC = 50            # in one page, note or idea
CONTEXT = 80            # characters of line kept either side of a match


@dataclass(frozen=True)
class Doc:
    kind: str
    paper_id: str
    ref_id: str
    title: str
    page: int
    body: str
    project_id: str = ""


_lock = threading.Lock()
_cache: dict[str, Any] = {"key": None, "docs": []}


def _version(db: Session) -> tuple:
    """What the cached text was read from; any change reads it again."""
    row = db.execute(text(
        "SELECT (SELECT count(*) || max(indexed_at) FROM corpus_doc),"
        " (SELECT count(*) || max(updated_at) FROM thoughts),"
        " (SELECT count(*) || max(updated_at) FROM ideas),"
        " (SELECT count(*) || max(updated_at) FROM papers)")).one()
    return tuple(row)


def _load(db: Session) -> list[Doc]:
    docs: list[Doc] = []
    for kind, pid, ref, title, page, body in db.execute(text(
            "SELECT kind, paper_id, ref_id, title, page, body FROM corpus_fts")):
        docs.append(Doc(kind, pid or "", ref or "", title or "", int(page or 0), body or ""))
    for pid, title in db.execute(text("SELECT id, title FROM papers")):
        docs.append(Doc("title", pid, pid, title or "", 0, title or ""))
    for tid, title, body, project in db.execute(text(
            "SELECT id, title, body, project_id FROM thoughts WHERE archived = 0")):
        docs.append(Doc("thought", "", tid, title or "", 0, f"{title}\n{body}" if title else (body or ""), project or ""))
    cols = "title, body, starts_from, hypothesis, problem, method, expected_signal, rationale, risk"
    for row in db.execute(text(f"SELECT id, project_id, {cols} FROM ideas WHERE status != 'dropped'")):
        iid, project, title, *parts = row
        body = "\n".join(p for p in [title, *parts] if p)
        docs.append(Doc("idea", "", iid, title or "", 0, body, project or ""))
    return docs


def docs(db: Session) -> list[Doc]:
    search_svc.ensure(db)
    key = _version(db)
    with _lock:
        if _cache["key"] != key:
            _cache["docs"] = _load(db)
            _cache["key"] = key
        return _cache["docs"]


def pattern(q: str, *, regex: bool = False, case: bool = False, word: bool = False) -> re.Pattern:
    """The pattern a query means. Raises ValueError for a regex that is not one."""
    src = q if regex else re.escape(q)
    if word:
        src = rf"(?<!\w)(?:{src})(?!\w)"
    try:
        return re.compile(src, 0 if case else re.IGNORECASE)
    except re.error as e:
        raise ValueError(f"not a valid regex: {e}") from None


def _line(body: str, start: int, end: int) -> dict[str, Any]:
    """The line a match is on, cut to a window around it."""
    ls = body.rfind("\n", 0, start) + 1
    le = body.find("\n", end)
    le = len(body) if le < 0 else le
    a = max(ls, start - CONTEXT)
    b = min(le, end + CONTEXT)
    # Start and end on a word boundary when cut, so the window does not open mid-word.
    if a > ls:
        sp = body.find(" ", a, start)
        a = sp + 1 if sp >= 0 else a
    if b < le:
        sp = body.rfind(" ", end, b)
        b = sp if sp >= 0 else b
    return {"text": body[a:b], "at": start - a, "len": end - start,
            "head": a > ls, "tail": b < le}


def grep(db: Session, q: str, *, regex: bool = False, case: bool = False, word: bool = False,
         kinds: tuple[str, ...] = (), project_id: str = "") -> dict[str, Any]:
    t0 = time.perf_counter()
    if not q.strip():
        return {"groups": [], "matches": 0, "places": 0, "truncated": False, "counts": {}, "ms": 0}
    pat = pattern(q, regex=regex, case=case, word=word)
    wanted = set(kinds) or set(KINDS)

    in_project: set[str] | None = None
    if project_id:
        in_project = {r[0] for r in db.execute(
            text("SELECT paper_id FROM project_papers WHERE project_id = :p"), {"p": project_id})}

    groups: list[dict[str, Any]] = []
    counts: dict[str, int] = {}
    total = 0
    truncated = False
    for d in docs(db):
        if in_project is not None:
            if d.paper_id and d.paper_id not in in_project:
                continue
            if not d.paper_id and d.project_id not in ("", project_id):
                continue
        hits = []
        n = 0
        for m in pat.finditer(d.body):
            if m.end() == m.start():
                continue  # an empty match marks nothing
            n += 1
            if len(hits) < PER_DOC:
                hits.append(_line(d.body, m.start(), m.end()))
        if not n:
            continue
        counts[d.kind] = counts.get(d.kind, 0) + n
        if d.kind not in wanted:
            continue
        if total >= MAX_MATCHES:
            truncated = True
            continue
        total += n
        groups.append({"kind": d.kind, "paper_id": d.paper_id, "ref_id": d.ref_id, "title": d.title,
                       "page": d.page, "n": n, "lines": hits})

    # Papers' own titles first, then each paper's hits in page order, then the rest.
    order = {k: i for i, k in enumerate(KINDS)}
    groups.sort(key=lambda g: (g["kind"] != "title", g["paper_id"] == "", g["title"].lower(),
                               order.get(g["kind"], 9) if g["kind"] != "page" else 1, g["page"]))
    return {
        "groups": groups,
        "matches": sum(g["n"] for g in groups),
        "places": len(groups),
        "truncated": truncated,
        "counts": counts,
        "ms": round((time.perf_counter() - t0) * 1000),
    }
