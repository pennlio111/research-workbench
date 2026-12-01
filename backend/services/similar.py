"""The papers in the library most like the one being read, and how they differ.

Finding them is arithmetic and costs nothing: `proximity.ranked`, over the
whole library. Saying what two papers share and where they part is a reading,
so a model writes it — once per pair, one call a pair, from what has already
been read (the advance record and the guide's brief) and from the sentences in
which either paper names the other.
"""

from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from ..models import Analysis, Paper, PaperLink, PaperPair, utcnow
from . import ingest, llm, prompts, proximity

TOP = 5
RELATIONS = ("extends", "alternative", "same problem", "same method", "same data", "contrasts", "survey of")


def _links(db: Session, pid: str) -> dict[str, dict[str, str]]:
    """What the lineage already records between this paper and others."""
    out: dict[str, dict[str, str]] = {}
    for link in db.scalars(select(PaperLink).where(
            or_(PaperLink.src_paper_id == pid, PaperLink.dst_paper_id == pid))).all():
        if not link.src_paper_id or not link.dst_paper_id or link.src_paper_id == link.dst_paper_id:
            continue
        mine = link.dst_paper_id == pid   # dst advances past src
        other = link.src_paper_id if mine else link.dst_paper_id
        if other in out and link.relation == "cites":
            continue
        out[other] = {"relation": link.relation, "delta": link.delta or "",
                      "direction": "builds on it" if mine else "built on by it"}
    return out


def top(db: Session, paper: Paper) -> list[dict[str, Any]]:
    papers = list(db.scalars(select(Paper)).all())
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    links = _links(db, paper.id)
    near = proximity.ranked(papers, analyses, paper.id, linked=set(links), top=TOP)
    pairs = {p.other_id: p for p in db.scalars(select(PaperPair).where(PaperPair.paper_id == paper.id)).all()}
    out = []
    for n in near:
        p: Paper = n["paper"]
        pair = pairs.get(p.id)
        link = links.get(p.id)
        out.append({
            "paper_id": p.id, "title": p.title, "year": p.year, "score": n["score"], "shared": n["shared"],
            "lineage": link["direction"] if link else "",
            "relation": pair.relation if pair else "",
            "gist": pair.gist if pair else "",
            "same": pair.same if pair else "", "differs": pair.differs if pair else "",
            "axes": (pair.axes or []) if pair else [], "read_if": pair.read_if if pair else "",
            "model": pair.model if pair else "",
        })
    return out


def _cut(v: Any, n: int) -> Any:
    if isinstance(v, str):
        return v[:n]
    if isinstance(v, list):
        return [_cut(x, n) for x in v]
    if isinstance(v, dict):
        return {k: _cut(x, n) for k, x in v.items()}
    return v


def _record(p: Paper, a: Analysis | None) -> str:
    """Everything already understood about a paper, for comparing it."""
    rec: dict[str, Any] = {"title": p.title, "year": p.year, "abstract": (p.abstract or "")[:1800]}
    if a is not None:
        rec |= {"where the field stood": a.prior_state, "problem": a.problem, "what it does": a.action,
                "what it showed": a.observation, "key advance": a.key_advance,
                "what changed against prior work": (a.deltas or [])[:6], "methods": (a.methods or [])[:10],
                "data": (a.datasets or [])[:8], "metrics": a.metrics or {},
                "limits": (a.limitations or [])[:5], "open questions": (a.open_questions or [])[:4]}
    g = (p.meta or {}).get("guide") or {}
    if isinstance(g, dict) and g:
        rec["brief"] = g.get("one_line") or ""
        rec["takeaways"] = [{k: t.get(k) for k in ("stat", "claim", "where")}
                            for t in g.get("takeaways") or [] if isinstance(t, dict)][:4]
        rec["argument"] = [{k: t.get(k) for k in ("role", "headline", "points")}
                           for t in g.get("skeleton") or [] if isinstance(t, dict)][:7]
    return json.dumps({k: _cut(v, 900) for k, v in rec.items() if v}, ensure_ascii=False, indent=1)


def _name(p: Paper) -> str:
    """What a paper is called in other papers: "T-DEED: ..." is T-DEED."""
    head = (p.title or "").split(":")[0].strip()
    return head if ":" in (p.title or "") and 2 < len(head) <= 24 and head.count(" ") < 3 else ""


def _mentions(text_of: Paper, named: Paper, limit: int = 4) -> list[str]:
    """Sentences of one paper that name the other, where it can be named."""
    name = _name(named)
    if not name or not text_of.fulltext:
        return []
    body = re.split(r"\n\s*references\s*\n", text_of.fulltext, flags=re.I)[0]
    out = []
    for sent in re.split(r"(?<=[.!?])\s+", re.sub(r"\s+", " ", body)):
        if re.search(rf"(?<!\w){re.escape(name)}(?!\w)", sent, re.I) and 40 < len(sent) < 500:
            out.append(sent.strip())
            if len(out) >= limit:
                break
    return out


def _clean(v: Any, n: int) -> str:
    """Prose as it will be read: the prompt's own labels are not names."""
    t = re.sub(r"\s+", " ", str(v or "")).strip()
    t = re.sub(r"\bTHIS( paper)?\b", "this paper", t)
    t = re.sub(r"\b(?:the )?OTHER( paper)?\b", "the other paper", t)
    if len(t) > n:
        cut = t[:n]
        t = cut[: max(cut.rfind(". ") + 1, 0)] or cut.rstrip() + "…"
    return t


def compare(db: Session, paper: Paper, other: Paper, *, provider: str | None = None) -> PaperPair:
    """One pair, in depth, seen from `paper`."""
    from .llm import complete_json

    analyses = ingest.analyses_for(db, [paper.id, other.id])
    link = _links(db, paper.id).get(other.id)
    notes = []
    if link:
        notes.append(f"On record in the lineage: this paper {link['direction']} ({link['relation']}). {link['delta']}")
    notes += [f"This paper's text says: “{s}”" for s in _mentions(paper, other)]
    notes += [f"The other paper's text says: “{s}”" for s in _mentions(other, paper)]
    this = "THIS paper, the one being read:\n" + _record(paper, analyses.get(paper.id))

    spec = prompts.REGISTRY["similar_papers"]
    data, res = complete_json(
        spec.render(this=this, other=_record(other, analyses.get(other.id)),
                    notes="\n".join(notes) or "Neither text is known to name the other.",
                    relations=" | ".join(RELATIONS)),
        system=spec.system, provider=provider, task=spec.task, cache_prefix=this,
        temperature=spec.temperature, max_tokens=spec.max_tokens, remember=True)

    axes = []
    for row in data.get("side_by_side") or []:
        if not isinstance(row, dict):
            continue
        a, b = _clean(row.get("this"), 420), _clean(row.get("other"), 420)
        if a and b and row.get("axis"):
            axes.append({"axis": _clean(row["axis"], 40), "this": a, "other": b})
    rel = str(data.get("relation") or "").strip().lower()
    gist, same, differs = (_clean(data.get(k), n) for k, n in (("gist", 400), ("same", 900), ("differs", 1100)))
    if not gist or not (same or differs):
        llm.forget(res)
        raise RuntimeError("the model returned no comparison that could be used")
    return PaperPair(
        paper_id=paper.id, other_id=other.id, relation=rel if rel in RELATIONS else "",
        gist=gist, same=same, differs=differs, axes=axes[:6], read_if=_clean(data.get("read_if"), 400),
        model=res.model, created_at=utcnow())


def explain(db: Session, paper: Paper, *, provider: str | None = None) -> dict[str, Any]:
    """Write the missing comparisons, keeping each as it lands.

    Nothing is asked when none are missing, and one pair going wrong does not
    cost the others.
    """
    todo = [n["paper_id"] for n in top(db, paper) if not n["gist"]]
    if not todo:
        return {"written": 0, "detail": "already compared"}
    written, failed, model = 0, "", ""
    for oid in todo:
        other = db.get(Paper, oid)
        if other is None:
            continue
        try:
            pair = compare(db, paper, other, provider=provider)
            # Let go of what was read while the model was thinking: a write on
            # a snapshot that old would be refused.
            db.rollback()
            db.merge(pair)
            db.commit()
            written, model = written + 1, pair.model
        except Exception as e:  # noqa: BLE001
            db.rollback()
            failed = f"{type(e).__name__}: {e}"
            if not written:   # a model that is down is down for all five
                break
    if not written:
        raise RuntimeError(failed or "no comparison could be written")
    return {"written": written, "model": model,
            "detail": f"{written} compared · {model}" + (f" · {len(todo) - written} not: {failed[:120]}" if failed else "")}
