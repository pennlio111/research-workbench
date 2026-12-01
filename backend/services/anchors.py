"""A new paper explained through the papers you already know well.

People learn a new idea fastest by mapping it onto one they hold firmly — the
new thing as "that, but…" (analogical learning; the same idea as Hofstadter's
"analogy as the core of cognition" and the advance organisers of educational
psychology). The reader marks a few papers as *anchors*; when a new paper is
read, the anchors most like it are picked and the model says how the new one
relates to each: the one-line bridge, the shared core and the decisive
difference — of the fundamental approach only, not of datasets or scores —
and lays the approaches side by side on a few axes.

Picking is arithmetic (the same measure as the papers map and the Similar
list); explaining is one call for all of them, so the table is one table.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, utcnow
from . import ingest, llm, proximity
from .llm import complete_json
from .similar import _record

MAX_ANCHORS = 3
RELATIONS = ("variant of", "builds on", "alternative to", "inverse of", "same problem, different approach",
             "same approach, different problem", "generalises", "special case of")

SYSTEM = (
    "You explain a new research paper to someone through papers they already know deeply, the way a "
    "good teacher maps a new idea onto a familiar one: 'it is X, but…'. You compare fundamental "
    "approaches — what is learned, from what signal, by what mechanism, under what assumption — never "
    "benchmarks or scores. You are concrete, brief, and honest when a similarity is only skin-deep. "
    "Return only valid JSON."
)


def pick(db: Session, paper: Paper, limit: int = MAX_ANCHORS) -> list[tuple[Paper, bool]]:
    """The anchors most like this paper, each with whether it is actually near.

    Ranked against the whole library, as the Similar list is — a ranking fitted
    to five documents has no idea which words are rare — and never empty while
    there are anchors: one far from this paper still explains it by contrast,
    and the model is told which ones are far so it leads with the difference.
    """
    anchors = list(db.scalars(select(Paper).where(Paper.anchor != 0, Paper.id != paper.id)).all())
    if not anchors:
        return []
    ids = {a.id for a in anchors}
    papers = list(db.scalars(select(Paper)).all())
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    near = [n["paper"] for n in proximity.ranked(papers, analyses, paper.id, top=len(papers))
            if n["paper"].id in ids]
    near_ids = {p.id for p in near}
    rest = sorted((a for a in anchors if a.id not in near_ids), key=lambda a: a.updated_at or "", reverse=True)
    return [(p, True) for p in near][:limit] + [(p, False) for p in rest][: max(0, limit - len(near))]


def _words(x: Any, n: int) -> str:
    t = re.sub(r"\s+", " ", str(x or "")).strip()
    return t if len(t) <= n else t[: n - 1].rstrip() + "…"


def build_prompt(paper: Paper, anchors: list[Paper], records: dict[str, str],
                 far: set[str] | None = None, sparked: list[dict[str, Any]] | None = None) -> str:
    """`sparked` are the papers this one grew out of (services/predecessors.py),
    compared in the same call so the table is one table; they follow the
    anchors, numbered on from them."""
    far = far or set()
    sparked = sparked or []
    listed = "\n\n".join(
        f"ANCHOR {i + 1}: {a.title}"
        + (" — not close to the new paper; explain mainly by contrast" if a.id in far else "")
        + f"\n{records[a.id]}"
        for i, a in enumerate(anchors))
    grew = "\n\n".join(
        f"ANCHOR {len(anchors) + i + 1}: {s['title']}" + (f" ({s['year']})" if s.get("year") else "")
        + " — one of the papers the new paper grew out of"
        + f"\n{s['record']}"
        for i, s in enumerate(sparked))
    known = f"THE READER'S ANCHORS — papers they know well:\n{listed}\n\n" if anchors else ""
    origin = (f"THE PAPERS THE NEW PAPER GREW OUT OF — what it was sparked by; compare it with each "
              f"the same way, saying what it kept and what it changed:\n{grew}\n\n") if sparked else ""
    return f"""THE NEW PAPER, which the reader is about to read:
{records[paper.id]}

{known}{origin}
---

Explain the new paper through the anchors. Return JSON with exactly these keys:

{{
  "anchors": [
    {{
      "title": "the anchor's title exactly as given",
      "relation": "what the new paper is to this anchor, one of: {' | '.join(RELATIONS)}",
      "bridge": "One sentence the reader can hold onto, in the form 'If you know <anchor's short name>, this is <it> but …'. Max 30 words.",
      "same": "The core they share in their fundamental approach. Max 30 words.",
      "differs": "The decisive difference in fundamental approach, and what follows from it. Max 35 words."
    }}
  ],
  "axes": [
    {{"axis": "an axis of the fundamental approach, max 4 words (e.g. 'learning signal', 'what is optimised', 'where knowledge lives')",
      "new": "the new paper on this axis, max 12 words",
      "anchors": ["each anchor on this axis, max 12 words each, in the order above"]}}
  ],
  "takeaway": "One sentence: what to carry over from the anchors to understand the new paper fastest. Max 30 words."
}}

Rules:
- One entry in "anchors" per ANCHOR above, in the same order — the papers it grew out of included.
- For a paper it grew out of, "bridge" reads 'Coming from <its short name>, this keeps … but …'.
- 3–5 axes, chosen to show where the approaches genuinely part. Only the fundamental approach: no datasets,
  benchmarks, scores or compute.
- Call papers by their system name or first author and year. Never write "ANCHOR 1".
- If an anchor is only superficially alike, say so in "same" rather than invent a deep link.
- An anchor marked "not close" still gets its entry: lead with the contrast — what the new paper does
  that the anchor does not, and why — and keep "same" to whatever little is genuinely shared."""


def _sparked(db: Session, paper: Paper, analysis: Any, skip: set[str]) -> list[dict[str, Any]]:
    """The papers this one grew out of, as things to compare against: a library
    paper by its record, one outside the library by what the parse says this
    paper did with it (a model knows DSPy without its PDF)."""
    from . import predecessors

    out = []
    for r in predecessors.of(db, paper, analysis):
        if r["paper_id"] and r["paper_id"] in skip:
            continue
        lib = db.get(Paper, r["paper_id"]) if r["paper_id"] else None
        if lib is not None:
            rec = _record(lib, ingest.analyses_for(db, [lib.id]).get(lib.id))
        else:
            rec = (f"Not in the reader's library. The new paper {r['relation']} it"
                   + (f": {r['delta']}" if r["delta"] else ".")
                   + " Describe it from what you know of it; if you do not know it, say only what is stated here.")
        out.append({"paper_id": r["paper_id"], "title": lib.title if lib else r["title"],
                    "year": (lib.year if lib else r["year"]), "record": rec})
    return out


def compare(db: Session, paper: Paper, *, provider: str | None = None,
            model: str | None = None) -> dict[str, Any] | None:
    """Write the comparison into the paper's guide: with the reader's anchors,
    and with the papers this one grew out of. None when there are neither."""
    # The anchors most like it — at most MAX_ANCHORS, however many are marked.
    picked = pick(db, paper)
    anchors = [p for p, _near in picked]
    far = {p.id for p, near in picked if not near}
    analyses = ingest.analyses_for(db, [paper.id] + [a.id for a in anchors])
    sparked = _sparked(db, paper, analyses.get(paper.id), {a.id for a in anchors})
    if not anchors and not sparked:
        return None
    records = {p.id: _record(p, analyses.get(p.id)) for p in [paper] + anchors}
    data, res = complete_json(build_prompt(paper, anchors, records, far, sparked), system=SYSTEM, provider=provider,
                              model=model, task="analyze", temperature=0.25, max_tokens=3000)
    rows = data.get("anchors") or []
    # One list, in prompt order: the anchors, then the papers it grew out of.
    sources = ([{"paper_id": a.id, "title": a.title, "year": a.year, "kind": "anchor", "near": a.id not in far}
                for a in anchors]
               + [{"paper_id": x["paper_id"], "title": x["title"], "year": x["year"], "kind": "sparked", "near": True}
                  for x in sparked])
    out_rows, keep_idx = [], []
    for i, src in enumerate(sources):
        r = rows[i] if i < len(rows) and isinstance(rows[i], dict) else {}
        rel = str(r.get("relation") or "").strip().lower()
        if not (r.get("bridge") or r.get("same") or r.get("differs")):
            continue
        keep_idx.append(i)
        out_rows.append({
            **src,
            "relation": rel if rel in RELATIONS else "",
            "bridge": _words(r.get("bridge"), 260),
            "same": _words(r.get("same"), 260),
            "differs": _words(r.get("differs"), 300),
        })
    if not out_rows:
        llm.forget(res)
        raise llm.LLMError("the model returned no comparison")
    axes = []
    for ax in (data.get("axes") or [])[:5]:
        if not isinstance(ax, dict) or not ax.get("axis"):
            continue
        cells = ax.get("anchors") or []
        axes.append({
            "axis": _words(ax.get("axis"), 40),
            "new": _words(ax.get("new"), 120),
            "anchors": [_words(cells[i], 120) if i < len(cells) else "" for i in keep_idx],
        })
    view = {"anchors": out_rows, "axes": axes, "takeaway": _words(data.get("takeaway"), 260),
            "model": res.model, "at": utcnow()}
    meta = dict(paper.meta or {})
    guide = dict(meta.get("guide") or {})
    guide["anchor_view"] = view
    guide["created_at"] = utcnow()  # the panel lands a finished read by its date
    meta["guide"] = guide
    paper.meta = meta
    db.commit()
    return view
