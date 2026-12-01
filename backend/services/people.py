"""The library by who wrote it: authors, the labs they work in, and who works with whom.

A field's development can be followed by its people as well as by its ideas —
the group that keeps returning to a problem, the lab a line of work comes out
of, the two groups that start writing together. This reads that off the papers
in the library.

Who is who: a name alone confuses people (two "Y. Wang"s) and splits one
person ("Ada Moreau" and "A. Moreau"). OpenAlex gives each author an id and the
institutions they gave on each paper, so `enrich` asks it once per fifty papers
and keeps the authorships on the paper (`meta["authorships"]`). Until a paper
has them, its authors are known by name only, joined by a normalised form.
"""

from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from itertools import combinations
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, ProjectPaper, utcnow
from . import metadata

BATCH = 50   # DOIs per OpenAlex request


# ---------------------------------------------------------------------------
# who is who
# ---------------------------------------------------------------------------

def name_key(name: str) -> str:
    """A name, folded: accents, case, dots and hyphens off, initials joined."""
    s = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode()
    s = re.sub(r"[.\-‐_,]", " ", s.lower())
    return " ".join(s.split())


def _initial_key(key: str) -> str:
    """'ada moreau' and 'a moreau' both → 'a moreau' — used only to join an initials
    form to the one full name it can stand for."""
    parts = key.split()
    return " ".join([p[0] for p in parts[:-1]] + parts[-1:]) if len(parts) > 1 else key


def _papers(db: Session, project: str) -> list[Paper]:
    stmt = select(Paper)
    if project:
        stmt = stmt.join(ProjectPaper, ProjectPaper.paper_id == Paper.id).where(ProjectPaper.project_id == project)
    return list(db.scalars(stmt).all())


def display_name(name: str) -> str:
    """'Lind, Tomas' → 'Tomas Lind': BibTeX and Zotero write the surname first."""
    name = " ".join((name or "").split())
    if name.count(",") == 1:
        last, first = (x.strip() for x in name.split(","))
        if first and last and not re.search(r"\b(jr|sr|ii|iii)\.?$", first, re.I):
            return f"{first} {last}"
    return name


def authorships(p: Paper) -> list[dict[str, Any]]:
    """[{name, id, labs}] for a paper — OpenAlex's when looked up, else names."""
    got = (p.meta or {}).get("authorships")
    if got:
        return [{"name": display_name(a.get("name") or ""), "id": a.get("id") or "", "labs": a.get("labs") or []}
                for a in got if a.get("name")]
    return [{"name": display_name(n), "id": "", "labs": []} for n in (p.authors or []) if n]


def _resolver(papers: list[Paper]):
    """name/openalex id → one person key, consistent across the library."""
    by_name: dict[str, str] = {}      # name key → openalex id, where any paper says
    full_by_initials: dict[str, set[str]] = defaultdict(set)
    for p in papers:
        for a in authorships(p):
            k = name_key(a["name"])
            if a["id"] and k not in by_name:
                by_name[k] = a["id"]
            if len(k.split()[0] if k else "") > 1:
                full_by_initials[_initial_key(k)].add(k)

    def key(a: dict[str, Any]) -> str:
        if a["id"]:
            return a["id"]
        k = name_key(a["name"])
        if k and len(k.split()[0]) == 1:   # "a moreau": the one full name it fits, if only one
            fits = full_by_initials.get(_initial_key(k)) or set()
            if len(fits) == 1:
                k = next(iter(fits))
        return by_name.get(k) or f"name:{k}"
    return key


def _people(papers: list[Paper]) -> tuple[dict[str, dict[str, Any]], dict[str, list[str]]]:
    """(person key → {name, papers, labs}, paper id → person keys)."""
    key = _resolver(papers)
    people: dict[str, dict[str, Any]] = {}
    on: dict[str, list[str]] = {}
    for p in papers:
        keys = []
        for a in authorships(p):
            k = key(a)
            if k in keys:
                continue
            keys.append(k)
            person = people.setdefault(k, {"id": k, "name": a["name"], "papers": [], "labs": defaultdict(int)})
            # The longest spelling seen is the most complete one ("Ada Moreau" over "A. Moreau").
            if len(a["name"]) > len(person["name"]):
                person["name"] = a["name"]
            person["papers"].append(p.id)
            for lab in a["labs"]:
                person["labs"][lab] += 1
        on[p.id] = keys
    return people, on


def _paper_row(p: Paper) -> dict[str, Any]:
    return {"id": p.id, "title": p.title, "year": p.year, "venue": p.venue or "",
            "status": p.status, "starred": bool(getattr(p, "starred", 0))}


def _years(papers: list[Paper]) -> tuple[int | None, int | None]:
    ys = [p.year for p in papers if p.year]
    return (min(ys), max(ys)) if ys else (None, None)


# ---------------------------------------------------------------------------
# the map
# ---------------------------------------------------------------------------

def graph(db: Session, *, project: str = "", kind: str = "authors", min_papers: int = 2,
          limit: int = 150) -> dict[str, Any]:
    """Nodes (authors or labs) with their papers here, and the ties between
    them: two authors who wrote a paper together, two labs whose people did.

    Only people with at least `min_papers` papers here, at most `limit` of the
    most prolific — the rest of a 1,800-name library is one paper each and
    would bury the shape. A tie's weight is the papers behind it.
    """
    papers = _papers(db, project)
    by_id = {p.id: p for p in papers}
    people, on = _people(papers)

    if kind == "labs":
        members: dict[str, set[str]] = defaultdict(set)     # lab → paper ids
        lab_people: dict[str, set[str]] = defaultdict(set)
        for p in papers:
            for a in authorships(p):
                for lab in a["labs"]:
                    members[lab].add(p.id)
                    lab_people[lab].add(a["name"])
        nodes = {lab: {"id": lab, "name": lab, "papers": sorted(ps), "people": sorted(lab_people[lab])[:12]}
                 for lab, ps in members.items()}
        on_paper: dict[str, list[str]] = defaultdict(list)
        for lab, ps in members.items():
            for pid in ps:
                on_paper[pid].append(lab)
    else:
        nodes = {k: {"id": k, "name": v["name"], "papers": v["papers"],
                     "labs": [lab for lab, _n in sorted(v["labs"].items(), key=lambda x: -x[1])][:3]}
                 for k, v in people.items()}
        on_paper = on

    kept = sorted((n for n in nodes.values() if len(n["papers"]) >= min_papers),
                  key=lambda n: (-len(n["papers"]), n["name"]))[:limit]
    keep = {n["id"] for n in kept}
    for n in kept:
        first, last = _years([by_id[i] for i in n["papers"]])
        n.update(count=len(n["papers"]), first=first, last=last)

    ties: dict[tuple[str, str], list[str]] = defaultdict(list)
    for pid, ks in on_paper.items():
        here = sorted(k for k in set(ks) if k in keep)
        for a, b in combinations(here, 2):
            ties[(a, b)].append(pid)
    edges = [{"a": a, "b": b, "w": len(ps), "papers": ps} for (a, b), ps in ties.items()]

    shown = {pid for n in kept for pid in n["papers"]}
    looked = sum(1 for p in papers if (p.meta or {}).get("authorships"))
    return {
        "kind": kind, "nodes": kept, "edges": edges,
        "papers": {pid: _paper_row(by_id[pid]) for pid in shown},
        "total": len(nodes), "min_papers": min_papers,
        "coverage": {"papers": len(papers), "looked_up": looked},
    }


def authors(db: Session, *, project: str = "", q: str = "", limit: int = 400) -> dict[str, Any]:
    """Every author here with their papers, most papers first."""
    papers = _papers(db, project)
    by_id = {p.id: p for p in papers}
    people, _on = _people(papers)
    rows = []
    needle = name_key(q)
    for v in people.values():
        if needle and needle not in name_key(v["name"]):
            continue
        ps = sorted((by_id[i] for i in v["papers"]), key=lambda p: -(p.year or 0))
        first, last = _years(ps)
        rows.append({
            "id": v["id"], "name": v["name"], "count": len(ps), "first": first, "last": last,
            "labs": [lab for lab, _n in sorted(v["labs"].items(), key=lambda x: -x[1])][:3],
            "openalex": v["id"] if v["id"].startswith("https://openalex.org/") else "",
            "papers": [_paper_row(p) for p in ps],
        })
    rows.sort(key=lambda r: (-r["count"], -(r["last"] or 0), r["name"]))
    looked = sum(1 for p in papers if (p.meta or {}).get("authorships"))
    return {"authors": rows[:limit], "total": len(rows),
            "coverage": {"papers": len(papers), "looked_up": looked}}


# ---------------------------------------------------------------------------
# OpenAlex: who each author is, where they work, and what else they wrote
# ---------------------------------------------------------------------------

def _doi_of(p: Paper) -> str:
    if p.doi:
        return p.doi.lower().replace("https://doi.org/", "")
    if p.arxiv_id:
        return ("10.48550/arxiv." + re.sub(r"v\d+$", "", p.arxiv_id)).lower()
    return ""


def _authorships_of(work: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for a in work.get("authorships") or []:
        au = a.get("author") or {}
        name = au.get("display_name") or a.get("raw_author_name") or ""
        if not name:
            continue
        out.append({"name": name, "id": au.get("id") or "",
                    "labs": [i.get("display_name") for i in a.get("institutions") or [] if i.get("display_name")]})
    return out


def enrich(db: Session, *, project: str = "", again: bool = False, progress=None) -> dict[str, Any]:
    """Look the papers up in OpenAlex for their authors' ids and labs.

    Fifty a request, by DOI (an arXiv paper by the DOI arXiv gives it). A paper
    with neither is left to its names. Done once per paper unless `again`.
    """
    papers = [p for p in _papers(db, project) if again or not (p.meta or {}).get("authorships")]
    want = {d: p for p in papers if (d := _doi_of(p))}
    done = 0
    dois = list(want)
    for i in range(0, len(dois), BATCH):
        chunk = dois[i:i + BATCH]
        try:
            r = metadata._get("https://api.openalex.org/works", params={
                "filter": "doi:" + "|".join(f"https://doi.org/{d}" for d in chunk), "per-page": BATCH,
                "select": "doi,authorships"})
        except Exception as e:   # noqa: BLE001
            return {"done": done, "error": f"OpenAlex did not answer ({type(e).__name__})"}
        if r.status_code >= 400:
            return {"done": done, "error": f"OpenAlex HTTP {r.status_code}"}
        found = set()
        for w in r.json().get("results") or []:
            d = (w.get("doi") or "").lower().replace("https://doi.org/", "")
            p = want.get(d)
            got = _authorships_of(w)
            if p is None or not got:
                continue
            meta = dict(p.meta or {})
            meta["authorships"] = got
            meta["authorships_at"] = utcnow()
            p.meta = meta
            found.add(d)
            done += 1
        db.commit()
        if progress:
            progress(f"{done} papers looked up · {min(i + BATCH, len(dois))}/{len(dois)}")
    # The rest by title: an arXiv paper OpenAlex files under its conference
    # DOI, and a paper with no id at all. Only a near-exact title counts.
    from . import matching

    by_title = 0
    rest = [p for p in papers if not (p.meta or {}).get("authorships") and (p.title or "").strip()]
    for n, p in enumerate(rest, 1):
        try:
            r = metadata._get("https://api.openalex.org/works", params={
                "search": p.title[:300], "per-page": 3, "select": "title,display_name,authorships"})
        except Exception:   # noqa: BLE001
            continue
        if r.status_code == 429:
            break
        if r.status_code >= 400:
            continue
        for w in r.json().get("results") or []:
            if matching.score(p.title, w.get("display_name") or w.get("title") or "") >= 0.9:
                got = _authorships_of(w)
                if got:
                    meta = dict(p.meta or {})
                    meta["authorships"] = got
                    meta["authorships_at"] = utcnow()
                    p.meta = meta
                    by_title += 1
                break
        if n % 10 == 0:
            db.commit()
            if progress:
                progress(f"{done + by_title} papers looked up · by title {n}/{len(rest)}")
    db.commit()
    total = done + by_title
    left = len(papers) - total
    return {"done": total, "by_title": by_title, "left": left,
            "detail": f"{total} papers now have their authors' ids and labs"
                      + (f" ({by_title} found by title)" if by_title else "")
                      + (f" · {left} not found in OpenAlex" if left else "")}


def more_by(db: Session, author: str, *, project_id: str = "", limit: int = 15) -> dict[str, Any]:
    """An author's recent work from OpenAlex, each row saying whether it is
    already in the library. `author` is an OpenAlex id, or a name to find one."""
    from . import lookup

    aid = author if author.startswith("https://openalex.org/") else ""
    name = ""
    if not aid:
        name = author.removeprefix("name:")
        r = metadata._get("https://api.openalex.org/authors", params={"search": name, "per-page": 1})
        if r.status_code >= 400:
            return {"results": [], "error": f"OpenAlex HTTP {r.status_code}"}
        hits = r.json().get("results") or []
        if not hits:
            return {"results": [], "note": f"OpenAlex has no author named {name}."}
        aid = hits[0]["id"]
        name = hits[0].get("display_name") or name
    short = aid.rsplit("/", 1)[-1]
    r = metadata._get("https://api.openalex.org/works", params={
        "filter": f"author.id:{short}", "sort": "publication_date:desc", "per-page": limit})
    if r.status_code >= 400:
        return {"results": [], "error": f"OpenAlex HTTP {r.status_code}"}
    hits = [metadata._from_openalex_work(w) for w in r.json().get("results") or []]
    rows = lookup._rows(db, [h for h in hits if h.get("title")], project_id)
    return {"author": aid, "name": name, "results": rows,
            **({"note": f"Matched by name to OpenAlex's {name} — check it is the right person."} if name else {})}
