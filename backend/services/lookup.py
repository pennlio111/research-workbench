"""The reader's slash commands that reach outside the paper.

`/search` finds a paper, or papers on a topic, in the scholarly indexes;
`/related` lists the work that cites the paper open in the reader. Both return
rows in one shape, each one already checked against the library, so the panel
can say "in this project", "in library" or "seen" before anything is added —
and adding goes through the same duplicate check as every other way in.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, ProjectPaper
from . import impressions, ingest, matching, metadata, websearch, whatsnew

SEARCH_LIMIT = 8
AI_LIMIT = 12
RELATED_LIMIT = 15

# What `metadata.resolve` can take directly: an arXiv id, a DOI, or a link.
_DIRECT = re.compile(r"^(https?://|10\.\d{4,9}/|doi:|arxiv:|\d{4}\.\d{4,5}(v\d+)?$)", re.I)


def _rows(db: Session, hits: list[dict[str, Any]], project_id: str) -> list[dict[str, Any]]:
    in_project = set(db.scalars(
        select(ProjectPaper.paper_id).where(ProjectPaper.project_id == project_id)
    ).all()) if project_id else set()
    seen_before = impressions.lookup(db)
    out = []
    for h in hits:
        dup = ingest.find_duplicate(db, h)
        sig = whatsnew.signals(h)
        # An arXiv paper is added by its arXiv id even when the index handed
        # it over as an arXiv DOI: arXiv serves the PDF, Crossref does not.
        arxiv = ingest.arxiv_of(h)
        out.append({
            "ref": arxiv or h.get("doi") or h.get("url") or h.get("title") or "",
            "title": h.get("title") or "", "authors": (h.get("authors") or [])[:6],
            "year": h.get("year"), "venue": h.get("venue") or "",
            "citation_count": h.get("citation_count") or 0,
            "abstract": (h.get("abstract") or "")[:600],
            "url": f"https://arxiv.org/abs/{arxiv}" if arxiv else (h.get("url") or ""),
            "pdf_url": h.get("pdf_url") or "",
            "in_library": dup.id if dup else "",
            "in_project": bool(dup and dup.id in in_project),
            "seen": None if dup else impressions.as_seen(seen_before(h)),
            "top_venue": sig["venue"], "labs": sig["labs"],
            # How it was found, for a search by description: "ai" (named by
            # the model, confirmed in OpenAlex), "web" (DeepSeek search), or "".
            "via": h.get("via") or "",
        })
    return out


def search(db: Session, query: str, *, project_id: str = "", ai: bool = False,
           library: bool = False) -> dict[str, Any]:
    """A paper by name, id or link — or papers on a topic.

    An id or a link is resolved outright. Anything else goes to OpenAlex and
    arXiv at once; the same paper from both becomes one row, and a hit whose
    title is close to what was typed is lifted to the top, because "find me
    this paper" is the commonest reason to search from inside another one.
    """
    query = (query or "").strip()
    if not query:
        return {"query": query, "results": []}

    hits: list[dict[str, Any]] = []
    if _DIRECT.match(query) and " " not in query:
        try:
            found = metadata.resolve(query)
            # A resolver that found nothing scholarly hands the input back as
            # the title. That is not a paper, and must never be offered as one.
            if found.get("title") and found["title"].strip() != query and (
                    found.get("doi") or found.get("arxiv_id") or found.get("year")):
                hits = [found]
        except Exception:
            hits = []
    elif "://" in query:
        # A link and a question is a question about the link — that is what
        # asking (with the link in it) is for, not a paper search.
        return {"query": query, "results": [], "error":
                "That looks like a link with a question. Ask it without /search — "
                "links in a question are opened and read."}

    note = ""
    limit = SEARCH_LIMIT
    if not hits and ai and websearch.available():
        hits, note = _search_described(query)
        limit = AI_LIMIT
    elif not hits:
        hits, note = _search_indexes(query)

    hits = hits[:limit]
    # Rows first: "seen" means seen before this search, not by it.
    rows = _rows(db, hits, project_id)
    impressions.record(db, hits, source="search", project_id=project_id)
    out: dict[str, Any] = {"query": query, "results": rows, **({"note": note} if note else {})}
    if library:
        out["library"] = _in_library(db, query, project_id)
    return out


def _in_library(db: Session, query: str, project_id: str) -> list[dict[str, Any]]:
    """Your own papers the words fit — titles, abstracts, notes and text — so
    "that paper I have on…" is answered before the web is."""
    from . import search as corpus

    try:
        got = corpus.search(db, query, limit=5, sync_budget=0)
    except Exception:
        return []
    in_project = set(db.scalars(
        select(ProjectPaper.paper_id).where(ProjectPaper.project_id == project_id)
    ).all()) if project_id else set()
    return [{"paper_id": p["paper_id"], "title": p["title"], "author_line": p["author_line"],
             "year": p["year"], "in_project": p["paper_id"] in in_project,
             "matched": p["kinds"][:3]} for p in got["papers"]]


def _search_described(query: str) -> tuple[list[dict[str, Any]], str]:
    """A title or a few words about the paper: the indexes, DeepSeek's web
    search and a model's guess, at once.

    A close title from the indexes leads — that is what was typed. Then the
    papers the model named (each confirmed in OpenAlex), then what the web
    search found, then the indexes' looser matches.
    """
    from concurrent.futures import ThreadPoolExecutor

    def web() -> list[dict[str, Any]] | str:
        try:
            return websearch.find(query)
        except websearch.SearchUnavailable as e:
            return str(e)

    with ThreadPoolExecutor(max_workers=3) as pool:
        f_idx = pool.submit(_search_indexes, query)
        f_web = pool.submit(web)
        f_ai = pool.submit(websearch.guess, query)
        idx, note = f_idx.result()
        found = f_web.result()
        guessed = f_ai.result()
    web_hits = found if isinstance(found, list) else []
    base = variants(query)[-1]
    close = [h for h in idx if matching.score(base, h.get("title") or "") >= 0.7]
    rest = [h for h in idx if h not in close]
    hits: list[dict[str, Any]] = []
    for h in close + guessed + web_hits + rest:
        whatsnew._merge_into(hits, h)
    if isinstance(found, str):
        note = " ".join(x for x in (note, f"Web search was skipped: {found}.") if x)
    return hits, note


_YEAR = re.compile(r"\b(?:19|20)\d{2}\b")


def variants(query: str) -> list[str]:
    """The query as typed, then looser versions of it, most specific first.

    OpenAlex's search wants every word, so one wrong one sinks it — and a
    reference retyped by hand has one more often than not: a misspelled name
    ("oonet" for FooNet), a year, a trailing comma. Each variant gives up
    a little more of what was typed: the year and the punctuation, then the
    name before the colon, then the first word, which is where the name sits
    when there is no colon.
    """
    out = [query]
    base = _YEAR.sub(" ", query)
    base = re.sub(r"\s+", " ", re.sub(r"[,;.]+(\s|$)", " ", base)).strip(" ,.;:")
    out.append(base)
    if ":" in base:
        out.append(base.split(":", 1)[1].strip())
    words = base.split()
    if len(words) > 4:
        out.append(" ".join(words[1:]))
    seen: list[str] = []
    for v in out:
        if v and len(v) >= 3 and v not in seen:
            seen.append(v)
    return seen


def _search_indexes(query: str) -> tuple[list[dict[str, Any]], str]:
    """(hits, a note for the reader if a source was unavailable).

    OpenAlex first, loosening the query until it answers: it is fast and has
    citations, venues and institutions. It now meters free use by the day, so
    when it is out of quota (or finds nothing) the search carries on through
    sources that are not metered: DataCite, where every arXiv paper has its
    DOI; Crossref, for journals and proceedings — kept only where the title is
    close, because its bibliographic search will match anything; and arXiv
    last, because it rate-limits and is slow to say so.
    """
    hits: list[dict[str, Any]] = []
    tried = variants(query)
    base = tried[1] if len(tried) > 1 else query
    limited = False
    for v in tried:
        try:
            found = metadata.search_openalex(v, 10)
        except metadata.ResolveError as e:
            limited = "429" in str(e)
            break
        except Exception:
            break
        for h in found:
            if h.get("title"):
                whatsnew._merge_into(hits, h)
        if hits:
            break

    if not hits:
        def datacite() -> list[dict[str, Any]]:
            for v in tried:
                found = metadata.search_datacite(v, 8)
                if found:
                    return found
            return []

        fallbacks = [
            datacite,
            lambda: [h for h in metadata.search_crossref(base, 6) if matching.score(base, h["title"]) >= 0.6],
            lambda: metadata.search_arxiv(tried[-1], 5),
        ]
        for fn in fallbacks:
            try:
                for h in fn():
                    if h.get("title"):
                        whatsnew._merge_into(hits, h)
            except Exception:
                continue
            if hits:
                break

    # What was asked for first: a title close to the query, then one from the
    # year it named. Stable, so the index's own order holds among the rest.
    year = _YEAR.search(query)
    hits.sort(key=lambda h: (
        matching.score(base, h["title"]) < 0.7,
        not (year and str(h.get("year")) == year.group(0)),
    ))
    note = ("OpenAlex's free daily quota is used up, so this searched DataCite, Crossref and arXiv instead "
            "— no citation counts or labs." if limited else "")
    return hits, note


def _openalex_id(paper: Paper) -> str:
    """This paper's OpenAlex work id, found by DOI, arXiv id or title."""
    known = (paper.meta or {}).get("openalex_id") or ""
    if known:
        return known.rsplit("/", 1)[-1]
    meta = {"doi": paper.doi, "arxiv_id": paper.arxiv_id, "title": paper.title}
    doi, arxiv, _ = ingest.identity(meta)
    for d in filter(None, [doi, f"10.48550/arxiv.{arxiv}" if arxiv else ""]):
        r = metadata._get(f"https://api.openalex.org/works/doi:{d}")
        if r.status_code == 429:
            raise metadata.ResolveError("OpenAlex HTTP 429")
        if r.status_code < 400:
            return (r.json().get("id") or "").rsplit("/", 1)[-1]
    if paper.title:
        for h in metadata.search_openalex(paper.title, 3):
            if ingest.same_title(h["title"], paper.title):
                return (h.get("meta") or {}).get("openalex_id", "").rsplit("/", 1)[-1]
    return ""


def _unavailable(e: Exception) -> str:
    if "429" in str(e):
        return ("OpenAlex's free daily quota is used up, and it is the only index that knows who "
                "cites what. Try /related again tomorrow.")
    return f"OpenAlex did not answer ({e})."


def related(db: Session, paper_id: str, *, project_id: str = "") -> dict[str, Any]:
    """The work that cites this paper, most cited first — who built on it."""
    paper = db.get(Paper, paper_id)
    if paper is None:
        return {"query": "", "results": [], "error": "no such paper"}
    try:
        wid = _openalex_id(paper)
    except metadata.ResolveError as e:
        return {"query": paper.title, "results": [], "error": _unavailable(e)}
    if not wid:
        return {"query": paper.title, "results": [],
                "error": "OpenAlex does not know this paper yet, so who cites it is unknown."}
    r = metadata._get("https://api.openalex.org/works", params={
        "filter": f"cites:{wid}", "sort": "cited_by_count:desc", "per-page": RELATED_LIMIT,
    })
    if r.status_code >= 400:
        return {"query": paper.title, "results": [],
                "error": _unavailable(metadata.ResolveError(f"OpenAlex HTTP {r.status_code}"))}
    data = r.json()
    hits = [metadata._from_openalex_work(w) for w in data.get("results") or []]
    rows = _rows(db, hits, project_id)
    impressions.record(db, hits, source="related", project_id=project_id)
    return {"query": paper.title, "results": rows,
            "total": (data.get("meta") or {}).get("count") or len(hits)}
