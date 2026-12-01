"""What an Ask question points at with @, read in for the model.

A question asked in the reader is about the paper open there, but it is often
also about something else: "how does @FooNet's reward differ from this?",
"does this answer my @note on credit assignment?". The @ picker writes those
as Markdown links (`[@FooNet](#/paper/pap_…)`); here each link becomes a block
of context — the other paper's abstract, AI read and an excerpt, your comment
and the passage it is on, the note, the idea, the concept and the papers on
it — so the model answers from them rather than from their names.

Bounded: at most `MOST` things, each cut to its share of `BUDGET` characters.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import parse_qs, urlsplit

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Analysis, Annotation, CoreConcept, Idea, Paper, Project, Thought, TNode

LINK = re.compile(r"\[@?([^\]]+)\]\((#/[^)\s]+)\)")
MOST = 6
BUDGET = 24000


def refs(text: str) -> list[tuple[str, str, str]]:
    """(kind, id, label) for each @-link in the text, in order, once each."""
    out: list[tuple[str, str, str]] = []
    seen: set[tuple[str, str]] = set()
    for m in LINK.finditer(text or ""):
        label, href = m.group(1).strip(), m.group(2)
        u = urlsplit(href[1:])  # '/paper/pap_x?mark=…'
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        parts = [p for p in u.path.split("/") if p]
        kind, rid = "", ""
        if parts[:1] == ["paper"] and len(parts) > 1:
            kind, rid = ("mark", q["mark"]) if q.get("mark") else ("paper", parts[1])
        elif parts[:1] == ["note"] and len(parts) > 1:
            kind, rid = "note", parts[1]
        elif parts[:1] == ["concepts"] and q.get("c"):
            kind, rid = "concept", q["c"]
        elif q.get("idea"):
            kind, rid = "idea", q["idea"]
        elif q.get("t"):
            kind, rid = "note", q["t"]
        elif parts[:1] == ["p"] and len(parts) == 2:
            kind, rid = "project", parts[1]
        if kind and (kind, rid) not in seen:
            seen.add((kind, rid))
            out.append((kind, rid, label))
    return out


def _cut(s: str, n: int) -> str:
    s = (s or "").strip()
    return s if len(s) <= n else s[:n].rsplit(" ", 1)[0] + " …"


def _paper(db: Session, pid: str, room: int) -> str:
    p = db.get(Paper, pid)
    if p is None:
        return ""
    who = ", ".join((p.authors or [])[:4]) + (" et al." if len(p.authors or []) > 4 else "")
    parts = [f"PAPER: {p.title} ({who or 'unknown authors'}, {p.year or 'n.d.'})"]
    if p.abstract:
        parts.append("Abstract: " + _cut(p.abstract, 1800))
    a = db.scalar(select(Analysis).where(Analysis.paper_id == pid).limit(1))
    if a is not None:
        read = [f"{k}: {_cut(v, 500)}" for k, v in (("Problem", a.problem), ("Approach", a.action),
                                                     ("Results", a.observation), ("Key advance", a.key_advance)) if v]
        if a.limitations:
            read.append("Limitations: " + "; ".join(_cut(str(x), 160) for x in a.limitations[:4]))
        if read:
            parts.append("AI read:\n" + "\n".join(read))
    mine = db.scalars(select(Annotation).where(Annotation.paper_id == pid, Annotation.origin != "ai",
                                               Annotation.comment != "").limit(8)).all()
    if mine:
        parts.append("The reader's comments on it:\n" + "\n".join(
            f"- p.{m.page + 1} “{_cut(m.quote, 140)}” — {_cut(m.comment, 240)}" for m in mine))
    used = sum(len(x) for x in parts)
    if p.fulltext and room - used > 800:
        parts.append("Excerpt of the text:\n" + _cut(p.fulltext, room - used - 40))
    return "\n".join(parts)


def _mark(db: Session, aid: str, room: int) -> str:
    a = db.get(Annotation, aid)
    if a is None:
        return ""
    p = db.get(Paper, a.paper_id)
    role = f" ({a.role})" if a.role else ""
    return _cut(f"A COMMENT of the reader's{role} on “{p.title if p else 'a paper'}”, p.{a.page + 1}:\n"
                f"Passage: “{_cut(a.quote, 900)}”\nComment: {a.comment or '(none)'}", room)


def _note(db: Session, tid: str, room: int) -> str:
    t = db.get(Thought, tid)
    if t is None:
        return ""
    return _cut(f"A NOTE of the reader's ({t.kind}): {t.title or ''}\n{t.body or ''}", room)


def _idea(db: Session, iid: str, room: int) -> str:
    i = db.get(Idea, iid)
    if i is None:
        return ""
    fields = [("Hypothesis", i.hypothesis), ("Problem", i.problem), ("Method", i.method),
              ("Expected signal", i.expected_signal)]
    return _cut(f"An IDEA of the reader's ({i.status}): {i.title}\n{i.body or ''}\n"
                + "\n".join(f"{k}: {v}" for k, v in fields if v), room)


def _concept(db: Session, cid: str, room: int) -> str:
    from . import core_concepts

    c = db.get(CoreConcept, cid)
    if c is None:
        return ""
    rel = core_concepts.related(db, cid)
    papers = "; ".join(f"{x['title']} ({x.get('role') or 'uses'})" for x in rel["papers"][:8])
    comments = "\n".join(f"- {x['text']} — on {x['title']}" for x in rel["comments"][:5])
    return _cut(f"A CONCEPT: {c.name}" + (f" — {c.gist}" if c.gist else "")
                + (f"\nPapers resting on it: {papers}" if papers else "")
                + (f"\nThe reader's comments on it:\n{comments}" if comments else ""), room)


def _project(db: Session, key: str, room: int) -> str:
    p = db.scalar(select(Project).where((Project.key == key) | (Project.id == key)))
    if p is None:
        return ""
    cur = db.scalar(select(TNode).where(TNode.project_id == p.id, TNode.node_id == p.current_state)) \
        if p.current_state else None
    return _cut(f"A PROJECT of the reader's: {p.name}\n{p.description or ''}"
                + (f"\nWhere it stands now: {cur.title}" if cur else ""), room)


READ = {"paper": _paper, "mark": _mark, "note": _note, "idea": _idea, "concept": _concept, "project": _project}


def context(db: Session, texts: list[str], *, skip_paper: str = "") -> tuple[str, list[dict[str, Any]]]:
    """A system block with everything the questions cite, and what was read.
    The paper already open (`skip_paper`) is in the context anyway."""
    found: list[tuple[str, str, str]] = []
    for t in texts:
        for r in refs(t):
            if r not in found and not (r[0] == "paper" and r[1] == skip_paper):
                found.append(r)
    found = found[-MOST:]  # the latest question's citations matter most
    if not found:
        return "", []
    room = BUDGET // len(found)
    blocks, read = [], []
    for kind, rid, label in found:
        try:
            body = READ[kind](db, rid, room)
        except Exception:  # one unreadable citation must not sink the question
            body = ""
        read.append({"kind": kind, "id": rid, "label": label, "found": bool(body)})
        if body:
            blocks.append(f"[@{label}]\n{body}")
    if not blocks:
        return "", read
    return ("The question cites these with @ — things from the reader's library beyond the paper open now. "
            "Use them where the question asks about them (comparisons, relations, their own notes), say which "
            "one you are drawing on by its name, and keep the paper open now as the main subject unless the "
            "question says otherwise.\n\n" + "\n\n---\n\n".join(blocks)), read
