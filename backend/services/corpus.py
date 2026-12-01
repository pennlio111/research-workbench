"""Answering a question of the whole library, with the sources shown.

The reader's grounded chat cites pages because it has one paper in front of it.
Everything that reasons across papers — gap analysis, idea generation, the
review room — has until now been handed a paragraph of summary per paper and
nothing traceable, which is precisely backwards: the more papers involved, the
less able you are to check the answer by memory, and the more the citation
matters.

So cross-paper work is built on retrieved passages instead of summaries. The
index finds the pages that actually mention the thing; those pages go into the
prompt with their paper and page number attached; the model is told to cite
them; and the citations come back as objects the UI can turn into a click
through to that page of that PDF.

The synthesis writer is the same machinery pointed at a document instead of a
chat turn — because "what does my library say about X, with citations" and the
related-work section you were going to write out of it are the same question
asked with different amounts of patience.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Analysis, Paper
from . import search

ASK_SYSTEM = (
    "You are answering a researcher's question from their own library — several papers at "
    "once, not one. You are given real passages retrieved from those papers, each labelled "
    "with a source tag like [S3].\n"
    "Rules that matter:\n"
    "- Cite with the tag, like [S3], every time you state something a passage told you. A "
    "sentence carrying a claim and no tag reads as your own invention.\n"
    "- Several passages often say related things. Say where they agree, and say plainly "
    "where they disagree — a contradiction between two papers is a finding, not a problem "
    "to smooth over.\n"
    "- You were given what the index matched, which is not everything the library holds. If "
    "the passages do not answer the question, say so and say what they do cover. Never fill "
    "the gap from what you know about the field.\n"
    "- Attribute methods and numbers to the paper that produced them. Blurring whose result "
    "is whose is the failure that makes a literature summary worthless.\n"
    "- Be short and specific. Lead with the answer, not with a description of the question."
)

SYNTH_SYSTEM = (
    "You are writing the literature section a researcher will actually use, from passages "
    "retrieved out of their own library. Not a list of summaries — an argument about what "
    "the field has established, where it disagrees, and what is still open.\n"
    "Rules that matter:\n"
    "- Cite with the source tag, like [S3], on every claim taken from a passage.\n"
    "- Group by *idea*, never paper by paper. 'Author A did X. Author B did Y.' is the "
    "shape of a document nobody reads; what earns its place is 'two approaches to X have "
    "been tried [S1][S4], and they disagree about Y [S2].'\n"
    "- Disagreements and gaps are the valuable part. Name them explicitly.\n"
    "- Do not invent a citation, a number, or a paper that is not in the passages.\n"
    "- Write in plain prose with markdown headings. No preamble about what you are about "
    "to do."
)


def _sources(passages: list[dict[str, Any]], papers: dict[str, Paper]) -> list[dict[str, Any]]:
    """Number the passages so the model and the reader mean the same [S3]."""
    out = []
    for i, p in enumerate(passages, 1):
        paper = papers.get(p["paper_id"])
        if paper is None:
            continue
        out.append({
            "tag": f"S{i}",
            "paper_id": p["paper_id"],
            "title": paper.title,
            "author_line": paper.short_authors(),
            "year": paper.year,
            "kind": p["kind"],
            # A page of 0 means the row is not a page of the PDF — a note, or
            # the parsed record — and there is nothing to jump to.
            "page": p["page"] or 0,
            "ref_id": p["ref_id"],
            "body": p["body"],
        })
    return out


def _where(src: dict[str, Any]) -> str:
    if src["kind"] == "page" and src["page"]:
        return f"p{src['page']}"
    return {"note": "your note", "mark": f"your highlight, p{src['page']}",
            "advance": "parsed record", "abstract": "abstract"}.get(src["kind"], src["kind"])


def context_block(sources: list[dict[str, Any]]) -> str:
    parts = []
    for s in sources:
        head = f"[{s['tag']}] {s['title']} — {s['author_line']}, {s['year'] or 'n.d.'} ({_where(s)})"
        parts.append(f"{head}\n{s['body']}")
    return "\n\n".join(parts)


def retrieve(db: Session, question: str, *, project_id: str = "",
             paper_ids: tuple[str, ...] = (), limit: int = 18,
             per_paper: int = 3) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The passages a question should be answered from, plus what was searched."""
    search.sync(db, budget=3)
    found = search.passages(db, question, project_id=project_id, paper_ids=paper_ids,
                            limit=limit, per_paper=per_paper)
    ids = list({p["paper_id"] for p in found})
    papers = {p.id: p for p in db.scalars(select(Paper).where(Paper.id.in_(ids))).all()} if ids else {}
    sources = _sources(found, papers)
    scope = search.stats(db)
    # `n_sources`, not `sources`: the counts are splatted alongside the source
    # list into one event, and a key that collides replaces the passages with
    # the number of them.
    return sources, {
        "n_sources": len(sources),
        "papers": len(ids),
        "searched": scope["papers_indexed"],
        "pending": scope["pending"],
    }


def ask_messages(db: Session, history: list[dict], *, project_id: str = "",
                 paper_ids: tuple[str, ...] = (),
                 limit: int = 18) -> tuple[list[dict], list[dict[str, Any]], dict[str, Any]]:
    question = ""
    for turn in reversed(history or []):
        if turn.get("role") == "user" and str(turn.get("content") or "").strip():
            question = str(turn["content"]).strip()
            break

    sources, counts = retrieve(db, question, project_id=project_id,
                               paper_ids=paper_ids, limit=limit)
    if sources:
        context = ("PASSAGES RETRIEVED FROM THE READER'S LIBRARY\n\n"
                   + context_block(sources))
    else:
        context = ("Nothing in the reader's library matched this question. Say so plainly, "
                   "name what you would need them to search for instead, and stop.")

    msgs = [
        {"role": "system", "content": ASK_SYSTEM},
        {"role": "system", "content": context},
    ]
    for turn in (history or [])[-8:]:
        role = turn.get("role")
        content = str(turn.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            msgs.append({"role": role, "content": content[:6000]})
    return msgs, sources, counts


_TAG = re.compile(r"\[(S\d+)\]")


def cited(answer: str, sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Only the sources the answer actually leaned on, in the order it used them.

    Showing all eighteen retrieved passages under an answer that used four is a
    worse citation list than showing none: it puts the burden of working out
    which ones mattered back on the reader.
    """
    by_tag = {s["tag"]: s for s in sources}
    out, seen = [], set()
    for tag in _TAG.findall(answer or ""):
        if tag in by_tag and tag not in seen:
            seen.add(tag)
            out.append({k: v for k, v in by_tag[tag].items() if k != "body"})
    return out


# --------------------------------------------------------------------------
# the written thing
# --------------------------------------------------------------------------


def synthesis_prompt(db: Session, question: str, *, project_id: str = "",
                     paper_ids: tuple[str, ...] = (),
                     limit: int = 40) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    sources, counts = retrieve(db, question, project_id=project_id, paper_ids=paper_ids,
                               limit=limit, per_paper=4)
    prompt = f"""QUESTION
{question}

PASSAGES FROM THE LIBRARY

{context_block(sources)}

---

Write the section. Structure it around the ideas the passages are about, with a
short markdown heading per idea. End with two headings: "Where they disagree"
and "What is still open" — and if the passages genuinely support neither, say
so under the heading rather than inventing content for it."""
    return prompt, sources, counts


def bibliography(sources: list[dict[str, Any]], db: Session) -> str:
    """The papers behind a synthesis, once each, in tag order."""
    seen: dict[str, list[str]] = {}
    for s in sources:
        seen.setdefault(s["paper_id"], []).append(s["tag"])
    lines = []
    for pid, tags in seen.items():
        p = db.get(Paper, pid)
        if p is None:
            continue
        where = ", ".join(tags)
        ref = " ".join(x for x in [p.short_authors(), f"({p.year})" if p.year else "",
                                   p.title, f"*{p.venue}*" if p.venue else ""] if x)
        link = p.url or (f"https://arxiv.org/abs/{p.arxiv_id}" if p.arxiv_id else "")
        lines.append(f"- [{where}] {ref}" + (f" — {link}" if link else ""))
    return "\n".join(lines)


def library_evidence(db: Session, question: str, *, project_id: str = "",
                     paper_ids: tuple[str, ...] = (),
                     limit: int = 24) -> tuple[str, list[dict[str, Any]]]:
    """Retrieved passages, and the table of what each tag stood for.

    A caller that keeps the model's answer needs the second half too. [S7] in a
    stored paragraph is a checkable claim only while something still knows
    which paper and which page S7 was; without the table it is decoration.
    """
    sources, _counts = retrieve(db, question, project_id=project_id,
                                paper_ids=paper_ids, limit=limit)
    if not sources:
        return "", []
    return context_block(sources), sources


def tag_table(sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The source list with the passage text dropped, small enough to store.

    Everything needed to follow [S7] back to its page, and nothing of the
    passage itself — the bodies run to megabytes across twenty papers, and the
    answer already quotes whatever mattered.
    """
    return [{k: v for k, v in s.items() if k != "body"} for s in sources]


def analyses_for(db: Session, paper_ids: list[str]) -> dict[str, Analysis]:
    if not paper_ids:
        return {}
    rows = db.scalars(select(Analysis).where(Analysis.paper_id.in_(paper_ids))).all()
    return {a.paper_id: a for a in rows}
