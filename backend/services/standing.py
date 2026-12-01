"""A paper's standing: what the outside world says about it, before you read it.

The same four signals "What's new" ranks candidates by, kept for a paper that
is already in the library, so a list can say at a glance which of its rows
came out of a top venue or lab and which have been picked up by the field:

    venue    published at a top AI/ML conference or journal
    labs     an author was at a top industry or academic lab
    cited    citations, log-scaled
    authors  a well-known author on it (OpenAlex h-index or total citations)

All of it is read off OpenAlex — or, when OpenAlex's free daily quota is used
up or it has not indexed the paper yet, off Semantic Scholar, which carries the
same citations, venue and author h-indices but thinner affiliations; a record
from it is looked up on OpenAlex again sooner, to fill in the labs. None of it
is the model's opinion, and none of it costs API spend. It is a prior, not a verdict — a fresh arXiv paper from a
student can be the most important thing in the list, and the score says so by
being low rather than by hiding it.

The fetched record lives in `paper.meta["standing"]`; `summary` turns it into
what the UI shows and is cheap enough to run on every row of a list.
"""

from __future__ import annotations

import re

import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, ProjectPaper
from . import ingest, metadata, whatsnew

FRESH = timedelta(days=30)
# A paper OpenAlex did not know is asked about again sooner: new arXiv papers
# take a few days to be indexed.
FRESH_MISSING = timedelta(days=5)
# A record Semantic Scholar stood in for is tried on OpenAlex again after this.
FRESH_FALLBACK = timedelta(days=2)
NOTABLE_H = 40
NOTABLE_CITED = 20_000
MAX_AUTHORS = 15
_WORK_FIELDS = "id,display_name,cited_by_count,primary_location,locations,authorships,publication_year"
_AUTHOR_FIELDS = "id,display_name,summary_stats,cited_by_count,last_known_institutions"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _check(r) -> bool:
    if r.status_code == 429:
        raise metadata.ResolveError("OpenAlex HTTP 429")
    return r.status_code < 400


def _work_by_doi(doi: str) -> dict | None:
    r = metadata._get(f"https://api.openalex.org/works/doi:{doi}", params={"select": _WORK_FIELDS})
    return r.json() if _check(r) else None


def _works_by_title(title: str) -> list[dict]:
    r = metadata._get("https://api.openalex.org/works",
                      params={"search": title, "per-page": 5, "select": _WORK_FIELDS})
    if not _check(r):
        return []
    return [w for w in r.json().get("results") or []
            if w.get("display_name") and ingest.same_title(w["display_name"], title)]


def _authors(ids: list[str]) -> list[dict]:
    short = [i.rsplit("/", 1)[-1] for i in ids if i][:MAX_AUTHORS]
    if not short:
        return []
    r = metadata._get("https://api.openalex.org/authors", params={
        "filter": "openalex:" + "|".join(short), "per-page": len(short), "select": _AUTHOR_FIELDS,
    })
    if not _check(r):
        return []
    by_id = {a.get("id", "").rsplit("/", 1)[-1]: a for a in r.json().get("results") or []}
    out = []
    for i in short:  # in author order, which the work's record carries
        a = by_id.get(i)
        if not a:
            continue
        out.append({
            "name": a.get("display_name") or "",
            "h_index": int((a.get("summary_stats") or {}).get("h_index") or 0),
            "cited": int(a.get("cited_by_count") or 0),
            "institutions": [x.get("display_name") or "" for x in a.get("last_known_institutions") or []],
        })
    return out


S2 = "https://api.semanticscholar.org/graph/v1"
_S2_FIELDS = ("title,citationCount,publicationDate,year,venue,publicationVenue,journal,externalIds,"
              "authors.name,authors.hIndex,authors.citationCount,authors.affiliations")


def _s2_get(path: str, **params: Any):
    from ..settings import load_config

    headers = dict(metadata.UA)
    key = ((load_config().get("semantic_scholar") or {}).get("api_key") or "").strip()
    if key:
        headers["x-api-key"] = key
    # Without a key every caller shares one pool, which turns callers away for
    # a second or two at a time; a short wait usually gets in.
    for wait in (0, 1.5, 3.5):
        if wait:
            time.sleep(wait)
        r = metadata._get(f"{S2}{path}", params=params, headers=headers)
        if r.status_code != 429:
            return r
    raise metadata.ResolveError("Semantic Scholar HTTP 429")


def fetch_s2(paper: Paper) -> dict[str, Any]:
    """The same record, from Semantic Scholar: by arXiv id, DOI, or title."""
    doi, arxiv, _ = ingest.identity({"doi": paper.doi, "arxiv_id": paper.arxiv_id, "title": paper.title})
    work = None
    for ref in filter(None, [f"arXiv:{arxiv.split('v')[0]}" if arxiv else "", f"DOI:{doi}" if doi else ""]):
        r = _s2_get(f"/paper/{ref}", fields=_S2_FIELDS)
        if r.status_code < 400:
            work = r.json()
            break
    if work is None and paper.title:
        r = _s2_get("/paper/search/match", query=paper.title, fields=_S2_FIELDS)
        if r.status_code < 400:
            hit = (r.json().get("data") or [None])[0]
            if hit and ingest.same_title(hit.get("title") or "", paper.title):
                work = hit
    if not work:
        return {"fetched_at": _now(), "found": False, "source": "semantic_scholar"}
    venues = [v for v in [work.get("venue") or "",
                          (work.get("publicationVenue") or {}).get("name") or "",
                          (work.get("journal") or {}).get("name") or ""] if v]
    authors = [{
        "name": a.get("name") or "",
        "h_index": int(a.get("hIndex") or 0),
        "cited": int(a.get("citationCount") or 0),
        "institutions": [x for x in a.get("affiliations") or [] if x],
    } for a in (work.get("authors") or [])[:MAX_AUTHORS]]
    return {
        "fetched_at": _now(),
        "found": True,
        "source": "semantic_scholar",
        "s2_id": work.get("paperId") or "",
        "published": work.get("publicationDate") or (str(work["year"]) if work.get("year") else ""),
        "citations": int(work.get("citationCount") or 0),
        "venues": list(dict.fromkeys(venues)),
        "institutions": list(dict.fromkeys(i for a in authors for i in a["institutions"])),
        "authors": authors,
    }


def fetch(paper: Paper) -> dict[str, Any]:
    """OpenAlex first; Semantic Scholar when OpenAlex is out of quota or does
    not know the paper. Raises ResolveError only when neither can answer."""
    try:
        st = fetch_openalex(paper)
    except metadata.ResolveError as e:
        if "429" not in str(e):
            raise
        try:
            return fetch_s2(paper)
        except metadata.ResolveError:
            raise e from None
    if st.get("found"):
        return st
    try:
        other = fetch_s2(paper)
    except Exception:
        return st
    return other if other.get("found") else st


def fetch_openalex(paper: Paper) -> dict[str, Any]:
    """Look the paper up on OpenAlex. Raises ResolveError when out of quota.

    An arXiv preprint and its conference version are often two records, the
    published one holding the venue and most of the citations — so the title
    is searched as well as the id, and the records that are this paper are
    read together.
    """
    doi, arxiv, _ = ingest.identity({"doi": paper.doi, "arxiv_id": paper.arxiv_id, "title": paper.title})
    works: list[dict] = []
    for d in filter(None, [doi, f"10.48550/arxiv.{arxiv}" if arxiv else ""]):
        w = _work_by_doi(d)
        if w:
            works.append(w)
            break
    if paper.title:
        seen = {w.get("id") for w in works}
        works += [w for w in _works_by_title(paper.title) if w.get("id") not in seen]
    if not works:
        return {"fetched_at": _now(), "found": False}

    main = max(works, key=lambda w: w.get("cited_by_count") or 0)
    venues: list[str] = []
    institutions: list[str] = []
    for w in works:
        for loc in [w.get("primary_location") or {}] + (w.get("locations") or []):
            name = ((loc or {}).get("source") or {}).get("display_name") or ""
            if name and name not in venues:
                venues.append(name)
        for a in w.get("authorships") or []:
            for inst in a.get("institutions") or []:
                name = (inst or {}).get("display_name") or ""
                if name and name not in institutions:
                    institutions.append(name)
    author_ids = [((a.get("author") or {}).get("id") or "") for a in main.get("authorships") or []]
    return {
        "fetched_at": _now(),
        "found": True,
        "source": "openalex",
        "openalex_id": main.get("id") or "",
        # The first time it appeared — the preprint, when there is one.
        "published": min((w.get("publication_date") or "" for w in works if w.get("publication_date")), default=""),
        "citations": max(int(w.get("cited_by_count") or 0) for w in works),
        "venues": venues,
        "institutions": institutions,
        "authors": _authors(author_ids),
    }


def stale(paper: Paper) -> bool:
    st = (paper.meta or {}).get("standing")
    if not st:
        return True
    try:
        when = datetime.fromisoformat(st.get("fetched_at") or "")
    except ValueError:
        return True
    fresh = (FRESH_FALLBACK if st.get("source") == "semantic_scholar"
             else FRESH if st.get("found") else FRESH_MISSING)
    return datetime.now(timezone.utc) - when > fresh


def refresh(db: Session, paper: Paper) -> dict[str, Any]:
    st = fetch(paper)
    meta = dict(paper.meta or {})
    meta["standing"] = st
    if st.get("openalex_id") and not meta.get("openalex_id"):
        meta["openalex_id"] = st["openalex_id"]
    paper.meta = meta
    if st.get("citations", 0) > (paper.citation_count or 0):
        paper.citation_count = st["citations"]
    db.commit()
    return st


def _tier(total: float) -> str:
    if total >= 7:
        return "strong"
    if total >= 4:
        return "solid"
    if total >= 1.5:
        return "some"
    return "little"


def summary(paper: Paper) -> dict[str, Any] | None:
    """What the row and the panel show. None when nothing is known yet."""
    st = (paper.meta or {}).get("standing") or {}
    venue = whatsnew.top_venue(paper.venue or "")
    for v in st.get("venues") or []:
        if venue:
            break
        venue = whatsnew.top_venue(v)
    if not st and not venue:
        return None

    authors = st.get("authors") or []
    labs = whatsnew.top_labs(st.get("institutions") or [])
    labs_via = "paper"
    if not labs:
        # arXiv records often carry no affiliations; the authors' own records
        # do. Where they are now, not necessarily where the work was done.
        labs = whatsnew.top_labs([i for a in authors for i in a.get("institutions") or []])
        labs_via = "authors" if labs else ""
    citations = max(paper.citation_count or 0, int(st.get("citations") or 0))
    notable = sorted(
        (a for a in authors if a.get("h_index", 0) >= NOTABLE_H or a.get("cited", 0) >= NOTABLE_CITED),
        key=lambda a: a.get("h_index", 0), reverse=True,
    )
    parts = {
        "venue": 3.0 if venue else 0.0,
        "labs": min(3.0, 2.0 + 0.5 * (len(labs) - 1)) if labs else 0.0,
        "cited": min(4.5, 1.5 * math.log10(1 + citations)),
        "authors": min(2.0, 1.0 * len(notable)),
    }
    total = round(sum(parts.values()), 1)
    return {
        "score": total,
        "tier": _tier(total),
        "parts": {k: round(v, 2) for k, v in parts.items()},
        "venue": venue,
        "venue_name": paper.venue or next(iter(st.get("venues") or []), ""),
        "labs": labs,
        "labs_via": labs_via,
        "citations": citations,
        "notable": [{"name": a["name"], "h_index": a.get("h_index", 0), "cited": a.get("cited", 0)}
                    for a in notable[:4]],
        "top_authors": [{"name": a["name"], "h_index": a.get("h_index", 0)}
                        for a in sorted(authors, key=lambda a: a.get("h_index", 0), reverse=True)[:5]],
        "found": bool(st.get("found")),
        "published": published(paper, st),
        "source": st.get("source") or "openalex",
        "fetched_at": st.get("fetched_at") or "",
    }


def missing(db: Session, project_id: str = "") -> list[str]:
    stmt = select(Paper)
    if project_id:
        stmt = stmt.join(ProjectPaper, ProjectPaper.paper_id == Paper.id).where(ProjectPaper.project_id == project_id)
    return [p.id for p in db.scalars(stmt).all() if stale(p)]


def fill(db: Session, paper_ids: list[str], *, pause: float = 0.15) -> dict[str, Any]:
    """Look up each paper in turn. Stops at the quota rather than hammering it."""
    done = failed = 0
    for pid in paper_ids:
        p = db.get(Paper, pid)
        if p is None or not stale(p):
            continue
        try:
            refresh(db, p)
            done += 1
        except metadata.ResolveError as e:
            if "429" in str(e):
                return {"detail": f"{done} looked up; OpenAlex and Semantic Scholar are both rate-limited — the rest wait"}
            failed += 1
        except Exception:
            failed += 1
        time.sleep(pause)
    return {"detail": f"{done} looked up" + (f", {failed} failed" if failed else "")}


_ARXIV_NEW = re.compile(r"^(\d{2})(\d{2})\.\d{4,5}")


def published(paper: Paper, st: dict[str, Any] | None = None) -> str:
    """When the paper first appeared, as precisely as is known: YYYY-MM-DD,
    YYYY-MM or YYYY. An arXiv id carries its month (2503.01234 is March 2025),
    which is earlier than any later venue's date and so the one that counts."""
    dates = []
    m = _ARXIV_NEW.match((paper.arxiv_id or "").split("/")[-1])
    if m and 1 <= int(m.group(2)) <= 12:
        dates.append(f"20{m.group(1)}-{m.group(2)}")
    got = (st or {}).get("published") or ""
    if got:
        dates.append(got)
    if dates:
        # Earliest by month; the full date wins when it falls in that month.
        first = min(dates, key=lambda d: d[:7])
        same = [d for d in dates if d[:7] == first[:7]]
        return max(same, key=len)
    return str(paper.year) if paper.year else ""
