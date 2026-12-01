"""The papers that sparked a paper: its predecessors, the three that matter most.

A paper's reference list says everything it cites, all forty of it alike. What
a reader wants first is the few it actually grew out of — the one whose loop it
extends, the one whose objective it borrows — because those are what to read
it against. Two signals pick them:

- the AI parse's `builds_on`, which names the prior work this paper is a
  successor to, with what it changed relative to each (services/prompts.py,
  "analyze"); listed strongest first;
- the paper's own citation links: how many times, in the body of the paper,
  it points at each reference entry. A work cited eleven times is load-bearing;
  one cited once in related work is not.

Each predecessor is matched against the library. One that is not there is
still returned — with the reference entry where it was found, so it can be
read in place or added — because the paper you have not collected yet is
exactly the one worth knowing about. On the papers map those are the ghosts.
"""

from __future__ import annotations

import math
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper
from . import matching, pdf, structure

MOST = 3
CACHE_V = 2
#: Body citations that make a reference a predecessor even unnamed by the parse.
LEANS_ON = 5

_YEAR = re.compile(r"\b(19[5-9]\d|20[0-4]\d)[a-z]?\b")


_INITIAL = re.compile(r"(?:^|[\s,])[A-Z]\.(?=[\s,]|$)")


def _title_of(entry: str) -> str:
    """The title in a reference entry: the first sentence that is not the
    authors (initials, "and", commas) and not the venue."""
    parts = [p.strip() for p in re.split(r"(?<=[a-z0-9)\]?!])\.\s+", entry) if p.strip()]
    for p in parts:
        words = p.split()
        if len(words) < 3:
            continue
        if len(_INITIAL.findall(p)) >= 2 or (p.count(",") >= 2 and " and " in p):
            continue  # an author list
        if re.match(r"(?i)(in |proceedings|arxiv|advances in|journal|transactions|preprint)", p):
            continue
        return p.rstrip(".")[:220]
    return pdf.guess_title_from_reference(entry)


def _year(text: str) -> int | None:
    years = [int(m.group(1)) for m in _YEAR.finditer(text)]
    return years[-1] if years else None


def _words(text: str) -> set[str]:
    return {w for w in matching.norm(text).split() if len(w) > 2}


class Library:
    """The library's titles, indexed by word, so a title is only compared
    in full against the few papers that share most of its words."""

    def __init__(self, papers: list):
        self.papers = list(papers)
        self.words = [_words(p.title or "") for p in self.papers]
        self.norms = [matching.norm(p.title or "") for p in self.papers]

    def without(self, pid: str) -> "Library":
        lib = Library.__new__(Library)
        keep = [i for i, p in enumerate(self.papers) if p.id != pid]
        lib.papers = [self.papers[i] for i in keep]
        lib.words = [self.words[i] for i in keep]
        lib.norms = [self.norms[i] for i in keep]
        return lib

    def match(self, title: str) -> Any:
        w = _words(title)
        if not w:
            return None
        near = [p for p, pw in zip(self.papers, self.words) if len(w & pw) >= max(2, int(0.5 * min(len(w), len(pw) or 1)))]
        hit, _ = matching.best_match(title, near) if near else (None, 0.0)
        return hit

    def written_in(self, text: str) -> Any:
        flat = matching.norm(text)
        return next((p for p, n in zip(self.papers, self.norms) if len(n) >= 15 and n[:48] in flat), None)


def _row(title: str, year: Any, relation: str, delta: str, part: str, entry: dict | None,
         library: "Library", weight: float) -> dict[str, Any]:
    cited = entry["count"] if entry else 0
    hit = library.match(title)
    return {
        "title": title,
        "year": year if isinstance(year, int) else None,
        "relation": relation.lower(),
        "delta": delta,
        # Which of the six parts it gave this paper, where the parse says.
        "part": structure.part_key(part),
        "cited": cited,
        "ref": {"page": entry["page"], "x": entry["x"], "y": entry["y"]} if entry else None,
        "paper_id": hit.id if hit is not None else "",
        "in_library": hit is not None,
        "_rank": weight + 1.5 * math.log1p(cited),
    }


def _page_lines(page: Any) -> list[tuple[float, float, float, str]]:
    """Every text line on a page as (top, left, bottom, text), in page points."""
    out = []
    for b in page.get_text("dict").get("blocks", []):
        for ln in b.get("lines", []):
            x0, y0, _x1, y1 = ln["bbox"]
            text = "".join(sp.get("text", "") for sp in ln.get("spans", []))
            if text.strip():
                out.append((y0, x0, y1, text))
    return out


def _entry_text(page: Any, x: float, y: float, all_lines: list | None = None) -> str:
    """The reference entry a citation lands on, read off the page from the point.

    The destination is the top-left of the entry, often a little left of its
    first word. The entry is the first line at or under that point in the
    point's column, and each line after it that is indented past it (the
    hanging indent of a reference list) or follows without a gap, up to the
    next entry — the same reading the reader uses to light the entry up.
    """
    W, H = page.rect.width or 1.0, page.rect.height or 1.0
    px, py = x * W, y * H
    lines = [(y0, x0, y1, t) for (y0, x0, y1, t) in (all_lines if all_lines is not None else _page_lines(page))
             if x0 >= px - 45 and x0 <= px + 120 and y1 >= py - 2]
    if not lines:
        return ""
    lines.sort()
    y0, first_x, prev_b, text = lines[0]
    if y0 - py > 40:
        return ""
    out = [text]
    h = max(1.0, prev_b - y0)
    for ly0, lx0, ly1, ltext in lines[1:7]:
        gap = ly0 - prev_b
        if gap > h * 1.1 or (lx0 <= first_x + 2 and gap > h * 0.45) or (lx0 <= first_x + 2 and not ltext[:1].islower() and gap > -1 and len(out) >= 1 and abs(lx0 - first_x) < 2 and _starts_entry(ltext)):
            break
        out.append(ltext)
        prev_b = ly1
    return " ".join(" ".join(out).split())[:500]


def _starts_entry(text: str) -> bool:
    """A line that opens a new entry: "[12] ...", or "Surname, X." / "Firstname Surname,"."""
    t = text.strip()
    return bool(t[:1] == "[" or (len(t) > 3 and t[0].isupper() and ("," in t[:40])))


def cited_entries(path: str) -> list[dict[str, Any]]:
    """Every reference entry the paper's own citation links point at, with how
    often the body points at it and where it is."""
    links = [l for l in pdf.doc_links(path) if l.get("ref") == "citation" and l.get("target")]
    counts: dict[tuple[int, float, float], dict[str, Any]] = {}
    for l in links:
        t = l["target"]
        key = (t["page"], round(t["y"], 3), round(t.get("x", 0.0), 2))
        c = counts.setdefault(key, {"page": t["page"], "y": t["y"], "x": t.get("x", 0.0), "count": 0})
        # A citation from inside the reference list itself is not the body citing it.
        if l["page"] != t["page"]:
            c["count"] += 1
    if not counts:
        return []
    out = []
    with pdf.open_doc(path) as doc:
        lines: dict[int, list] = {}
        for c in counts.values():
            if 0 <= c["page"] < doc.page_count:
                pg = doc[c["page"]]
                if c["page"] not in lines:
                    lines[c["page"]] = _page_lines(pg)
                c["text"] = _entry_text(pg, c["x"], c["y"], lines[c["page"]])
                if c["text"]:
                    out.append(c)
    return out


def _entries(paper: Paper) -> list[dict[str, Any]]:
    """`cited_entries`, kept on the paper: the PDF does not change under it."""
    meta = paper.meta or {}
    kept = meta.get("cited_entries")
    if isinstance(kept, dict) and kept.get("v") == CACHE_V:
        return kept.get("items") or []
    path = paper.pdf_path and pdf_path(paper)
    if not path:
        return []
    try:
        items = cited_entries(str(path))
    except Exception:
        items = []
    meta = dict(meta)
    meta["cited_entries"] = {"v": CACHE_V, "items": items}
    paper.meta = meta
    return items


def pdf_path(paper: Paper):
    from .ingest import pdf_abs_path
    p = pdf_abs_path(paper)
    return p if p and p.exists() else None


def of(db: Session, paper: Paper, analysis: Any, *, library: "Library | None" = None,
       read_pdf: bool = True) -> list[dict[str, Any]]:
    """Up to three predecessors, most important first.

    `read_pdf=False` uses only what is already kept — for drawing a whole map
    without opening every PDF in it on the first load.
    """
    named = [b for b in ((analysis.builds_on_raw if analysis is not None else None) or [])
             if isinstance(b, dict) and len(str(b.get("title") or "").strip()) >= 8]
    kept = (paper.meta or {}).get("cited_entries")
    entries = _entries(paper) if read_pdf else (kept.get("items") or [] if isinstance(kept, dict) else [])
    library = (library or Library(db.scalars(select(Paper)).all())).without(paper.id)

    rows = []
    used: set[int] = set()
    for i, b in enumerate(named):
        title = " ".join(str(b["title"]).split())
        # The entry that names it: its title inside the entry's text.
        entry_i, entry_s = -1, 0.0
        tw = _words(title)
        for k, e in enumerate(entries):
            # Most entries share no words with the title at all.
            if len(tw & _words(e["text"])) < max(2, len(tw) // 2):
                continue
            s = matching.score(title, e["text"][: max(len(title) * 3, 160)])
            if title.lower()[:40] in e["text"].lower():
                s = max(s, 0.95)
            if s > entry_s:
                entry_i, entry_s = k, s
        entry = entries[entry_i] if entry_s >= 0.45 else None
        if entry is not None:
            used.add(entry_i)
        rows.append(_row(title, b.get("year"), str(b.get("relation") or "advances"), str(b.get("delta") or ""),
                         str(b.get("part") or ""), entry, library,
                         # Named by the parse as a successor link: that, and how
                         # high it was named, counts before any citation does.
                         2.0 + 0.5 * (len(named) - i)))
    # A reference the body leans on again and again is a predecessor whether or
    # not the parse thought to name it.
    for k, e in enumerate(entries):
        if k in used or e["count"] < LEANS_ON:
            continue
        # A library paper whose title is written in the entry is that paper.
        known = library.written_in(e["text"])
        title = known.title if known is not None else _title_of(e["text"])
        if len(title) < 12:
            continue
        rows.append(_row(title, _year(e["text"]), "cites", "", "", e, library, 0.0))
    rows.sort(key=lambda r: -r["_rank"])
    # The parse's picks lead. One reference it did not name may join them on
    # citations alone — a benchmark is cited as often as an idea is borrowed,
    # so citations get one seat, not three.
    out, unnamed = [], 0
    for r in rows:
        if r["relation"] == "cites":
            if unnamed:
                continue
            unnamed += 1
        r.pop("_rank")
        out.append(r)
        if len(out) == MOST:
            break
    return out


def decorate(db: Session, out: dict[str, Any], papers: list, analyses: dict, *, budget_s: float = 3.0) -> None:
    """Put each map paper's predecessors on the map.

    A predecessor in the map is a line to it. One that is not — not collected,
    or filed outside this scope — is a ghost: a paper drawn in outline at its
    year, tied to every paper on the map that grew out of it. A ghost several
    papers share is the most useful thing this adds: work your reading leans
    on that you have not read.

    PDFs not yet counted are counted here, within a time budget, so the first
    load of a big map stays quick; the rest use the parse's order alone until
    they are opened.
    """
    import time

    start = time.monotonic()
    library = Library(db.scalars(select(Paper)).all())
    in_map = {n["id"] for n in out.get("nodes", [])}
    by_id = {p.id: p for p in papers}
    ghosts: dict[str, dict[str, Any]] = {}
    for n in out.get("nodes", []):
        p = by_id.get(n["id"])
        if p is None:
            continue
        kept = (p.meta or {}).get("cited_entries")
        fresh = isinstance(kept, dict) and kept.get("v") == CACHE_V
        rows = of(db, p, analyses.get(p.id), library=library,
                  read_pdf=fresh or time.monotonic() - start < budget_s)
        for r in rows:
            if r["paper_id"] and r["paper_id"] in in_map:
                r["ghost"] = ""
                continue
            key = "ghost:" + (r["paper_id"] or matching.norm(r["title"])[:80])
            # The same work, titled a little differently by two parses.
            if key not in ghosts and not r["paper_id"]:
                key = next((k for k, g in ghosts.items()
                            if not g["paper_id"] and matching.score(g["title"], r["title"]) >= 0.85), key)
            r["ghost"] = key
            g = ghosts.setdefault(key, {
                "id": key, "title": r["title"], "year": r["year"],
                "when": (r["year"] + 0.5) if r["year"] else None,
                "paper_id": r["paper_id"], "children": [],
            })
            if not g["year"] and r["year"]:
                g["year"], g["when"] = r["year"], r["year"] + 0.5
            if n["id"] not in g["children"]:
                g["children"].append(n["id"])
        n["sparked_by"] = rows
    out["ghosts"] = sorted(ghosts.values(), key=lambda g: (-len(g["children"]), g["title"]))
    if db.dirty:
        db.commit()
