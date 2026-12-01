"""Turning a reference into a fully-processed paper.

The pipeline, in order:
    resolve metadata -> dedupe -> store -> fetch PDF -> extract text
    -> parse the advance record -> resolve its references into lineage edges
Each step is independently callable, because any of them can fail for a given
paper and the rest should still run.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import settings
from ..models import Analysis, Paper, PaperLink, ProjectPaper, Tag, utcnow
from . import llm, matching, metadata, pdf, prompts
from .llm import LLMError, complete_json


class IngestError(RuntimeError):
    pass


# --------------------------------------------------------------------------
# storage
# --------------------------------------------------------------------------


_ARXIV_DOI = re.compile(r"^10\.48550/arxiv\.(.+)$", re.I)
_VERSION = re.compile(r"v\d+$")


def doi_of(meta: dict[str, Any]) -> str:
    """A DOI in the one spelling two records can be compared in."""
    d = (meta.get("doi") or "").strip().lower()
    for prefix in ("https://doi.org/", "http://doi.org/", "doi:"):
        if d.startswith(prefix):
            d = d[len(prefix):]
    return d


def arxiv_of(meta: dict[str, Any]) -> str:
    """The arXiv id without its version — read off the DOI arXiv mints too.

    OpenAlex hands back an arXiv preprint with a DOI (10.48550/arXiv.2501.x)
    and no arXiv id, while the copy already in the library has the arXiv id
    and no DOI. Without this the two never meet and the paper is added twice.
    """
    aid = (meta.get("arxiv_id") or "").strip()
    if not aid:
        m = _ARXIV_DOI.match(doi_of(meta))
        aid = m.group(1) if m else ""
    return _VERSION.sub("", aid.lower())


def same_title(a: str, b: str) -> bool:
    """The same paper under a slightly different title — strictly.

    Exact after normalising, or near-identical words: a trailing period, a
    dropped subtitle colon, a British spelling. Two different papers that
    share jargon must never meet here, so the bar is high and short titles
    have to match outright.
    """
    na, nb = matching.norm(a), matching.norm(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    ta, tb = matching.tokens(a), matching.tokens(b)
    if min(len(ta), len(tb)) < 5:
        return False
    return len(ta & tb) / len(ta | tb) >= 0.9


def identity(meta: dict[str, Any]) -> tuple[str, str, str]:
    """(doi, arxiv id, normalised title) — what a paper is recognised by."""
    return doi_of(meta), arxiv_of(meta), matching.norm(meta.get("title") or "")


def find_duplicate(db: Session, meta: dict[str, Any]) -> Paper | None:
    doi, arxiv, _ = identity(meta)
    if doi:
        hit = db.scalar(select(Paper).where(func.lower(Paper.doi) == doi))
        if hit:
            return hit
    title = (meta.get("title") or "").strip()
    cands = db.scalars(select(Paper)).all() if (arxiv or len(title) > 12) else []
    if arxiv:
        for cand in cands:
            if arxiv_of({"arxiv_id": cand.arxiv_id, "doi": cand.doi}) == arxiv:
                return cand
    if len(title) > 12:
        for cand in cands:
            if cand.title and same_title(cand.title, title):
                return cand
    return None


def create_paper(db: Session, meta: dict[str, Any], *, project_id: str | None = None,
                 tags: list[str] | None = None) -> tuple[Paper, bool]:
    """Returns (paper, created). An existing paper is enriched, not duplicated."""
    existing = find_duplicate(db, meta)
    if existing is not None:
        _enrich(existing, meta)
        _attach(db, existing, project_id, tags)
        db.flush()
        return existing, False

    paper = Paper(
        title=(meta.get("title") or "untitled").strip(),
        authors=meta.get("authors") or [],
        year=meta.get("year"),
        venue=meta.get("venue") or "",
        abstract=meta.get("abstract") or "",
        doi=meta.get("doi") or "",
        arxiv_id=meta.get("arxiv_id") or "",
        url=meta.get("url") or "",
        pdf_url=meta.get("pdf_url") or "",
        citation_count=int(meta.get("citation_count") or 0),
        source=meta.get("source") or "manual",
        source_ref=meta.get("source_ref") or "",
        meta=meta.get("meta") or {},
    )
    db.add(paper)
    db.flush()
    _attach(db, paper, project_id, tags)
    db.flush()
    return paper, True


def _enrich(paper: Paper, meta: dict[str, Any]) -> None:
    """Fill blanks from a new source without overwriting what is already there."""
    for field in ("abstract", "venue", "doi", "arxiv_id", "url", "pdf_url"):
        if not getattr(paper, field) and meta.get(field):
            setattr(paper, field, meta[field])
    if not paper.authors and meta.get("authors"):
        paper.authors = meta["authors"]
    if not paper.year and meta.get("year"):
        paper.year = meta["year"]
    if meta.get("citation_count"):
        paper.citation_count = max(paper.citation_count, int(meta["citation_count"]))
    paper.updated_at = utcnow()


_URLISH = re.compile(r"^\s*https?://", re.I)


def refresh_paper(paper: Paper, meta: dict[str, Any], *, overwrite: bool = True) -> list[str]:
    """Re-apply freshly resolved metadata to a paper, reporting what moved.

    Where `_enrich` only fills blanks, this is allowed to replace what is
    already there — it exists for the case where the first resolution produced
    junk (a bare URL sitting in the title, no authors, no year), and refusing to
    overwrite would leave the junk in place forever.

    Two guards stop it from making things worse: an empty value never replaces a
    filled one, and a title that is itself a URL never replaces a real title —
    that is precisely the failure being repaired, so re-applying it would undo
    a correction the user may have typed by hand.
    """
    changed: list[str] = []

    def put(field: str, value: Any) -> None:
        if value is None or value == "" or value == []:
            return
        current = getattr(paper, field)
        if current and not overwrite:
            return
        if current == value:
            return
        setattr(paper, field, value)
        changed.append(field)

    title = (meta.get("title") or "").strip()
    downgrade = bool(_URLISH.match(title)) and not bool(_URLISH.match(paper.title or ""))
    if title and not downgrade:
        put("title", title)

    for field in ("venue", "abstract", "doi", "arxiv_id", "url", "pdf_url"):
        put(field, (meta.get(field) or "").strip())
    put("authors", meta.get("authors") or [])
    put("year", meta.get("year"))

    if meta.get("citation_count"):
        n = int(meta["citation_count"])
        if n > paper.citation_count:
            paper.citation_count = n
            changed.append("citation_count")
    if meta.get("source") and meta["source"] != paper.source:
        paper.source = meta["source"]

    if changed:
        paper.updated_at = utcnow()
    return changed


def _attach(db: Session, paper: Paper, project_id: str | None, tags: list[str] | None) -> None:
    if project_id:
        link = db.get(ProjectPaper, {"project_id": project_id, "paper_id": paper.id})
        if link is None:
            db.add(ProjectPaper(project_id=project_id, paper_id=paper.id))
    for name in tags or []:
        name = name.strip()
        if not name:
            continue
        tag = db.scalar(select(Tag).where(Tag.name == name))
        if tag is None:
            tag = Tag(name=name)
            db.add(tag)
            db.flush()
        if tag not in paper.tags:
            paper.tags.append(tag)


# --------------------------------------------------------------------------
# PDF
# --------------------------------------------------------------------------


def pdf_abs_path(paper: Paper) -> Path | None:
    if not paper.pdf_path:
        return None
    p = settings.files_dir() / paper.pdf_path
    return p if p.exists() else None


def store_pdf_bytes(paper: Paper, data: bytes) -> Path:
    if not data.startswith(b"%PDF"):
        raise IngestError("that file is not a PDF")
    dest = settings.paper_dir(paper.id) / "paper.pdf"
    dest.write_bytes(data)
    paper.pdf_path = str(dest.relative_to(settings.files_dir()))
    return dest


def fetch_pdf(paper: Paper) -> Path:
    """Download the PDF from its known link, or from any free copy of it.

    Raises ResolveError when there is nothing that downloads."""
    data, url = metadata.download_any_pdf({
        "pdf_url": paper.pdf_url, "arxiv_id": paper.arxiv_id, "doi": paper.doi,
        "meta": paper.meta if isinstance(getattr(paper, "meta", None), dict) else {},
    })
    path = store_pdf_bytes(paper, data)
    paper.pdf_url = url
    return path


def extract_fulltext(paper: Paper) -> int:
    """Populate fulltext + page_count from the stored PDF. Returns char count."""
    path = pdf_abs_path(paper)
    if path is None:
        return 0
    text, pages = pdf.extract_text(path)
    paper.fulltext = text
    paper.page_count = len(pages)
    if not paper.abstract and pages:
        paper.abstract = _guess_abstract(pages[0])
    paper.updated_at = utcnow()
    return len(text)


def _guess_abstract(first_page: str) -> str:
    low = first_page.lower()
    i = low.find("abstract")
    if i == -1:
        return ""
    body = first_page[i + len("abstract") :].lstrip(" .—-:\n")
    for marker in ("\n1 introduction", "\n1. introduction", "\nintroduction", "\nI. INTRODUCTION"):
        j = body.lower().find(marker.lower())
        if j > 100:
            body = body[:j]
            break
    return " ".join(body.split())[:3000]


def _thin(meta: dict[str, Any]) -> bool:
    """Is this record too poor to keep?

    A URL sitting where the title belongs is the signature of a resolution that
    gave up, and a paper with no authors is not much better — either is worth
    trying to improve from the file itself.
    """
    title = (meta.get("title") or "").strip()
    return (not title) or bool(_URLISH.match(title)) or not meta.get("authors")


def metadata_from_pdf(source: bytes | Path | str) -> dict[str, Any]:
    """Read a paper out of its own PDF, then confirm it against the catalogues.

    Ordered by how much each source can be trusted. An arXiv id or DOI printed
    in the paper names it exactly, so those win outright. Failing that the
    guessed title becomes a search, and the result is only accepted if it
    actually matches what the PDF says — an unchecked first hit is how a library
    ends up with the wrong authors attached to the right file.

    Whatever the file yields is returned regardless, so an offline machine or an
    obscure paper still gets a real title instead of a URL.
    """
    fm = pdf.front_matter(source)

    if fm.get("arxiv_id"):
        try:
            return metadata.from_arxiv(fm["arxiv_id"])
        except metadata.ResolveError:
            pass
    if fm.get("doi"):
        try:
            return metadata.from_doi(fm["doi"])
        except metadata.ResolveError:
            pass

    title = fm.get("title") or ""
    if title:
        try:
            for hit in metadata.search_openalex(title, limit=3):
                if matching.score(title, hit.get("title") or "") >= 0.78:
                    # Keep the PDF's abstract if the catalogue has none.
                    if not hit.get("abstract"):
                        hit["abstract"] = _guess_abstract(fm.get("first_page", ""))
                    return hit
        except Exception:  # a lookup failure must not lose the local reading
            pass

    d = metadata._blank()
    d["title"] = title
    d["authors"] = fm.get("authors") or []
    d["doi"] = fm.get("doi") or ""
    d["arxiv_id"] = fm.get("arxiv_id") or ""
    d["abstract"] = _guess_abstract(fm.get("first_page", ""))
    d["source"] = "pdf"
    return d


def prefetch_reference(ref: str, with_pdf: bool = True) -> dict[str, Any]:
    """Resolve metadata and pull the PDF, touching no database.

    Everything here is network-bound, so a batch add can run many of these at
    once; the caller then persists the results one at a time.
    """
    out: dict[str, Any] = {"ref": ref, "meta": None, "pdf": None, "warnings": []}
    out["meta"] = metadata.resolve(ref)
    if with_pdf:
        try:
            out["pdf"], url = metadata.download_any_pdf(out["meta"])
            out["meta"]["pdf_url"] = url
        except (metadata.ResolveError, OSError) as e:
            out["warnings"].append(f"PDF not retrieved: {e}")

        # Pasting a bare PDF link leaves nothing to resolve from — no landing
        # page, no identifier — so the file itself becomes the source. This is
        # what turns a row titled `https://…/paper.pdf` into a real record.
        if out["pdf"] and _thin(out["meta"]):
            try:
                better = metadata_from_pdf(out["pdf"])
            except Exception as e:
                out["warnings"].append(f"could not read metadata out of the PDF: {e}")
            else:
                if better.get("title"):
                    keep_url = out["meta"].get("url") or ""
                    keep_pdf = out["meta"].get("pdf_url") or ""
                    out["meta"] = better
                    out["meta"]["url"] = better.get("url") or keep_url
                    out["meta"]["pdf_url"] = better.get("pdf_url") or keep_pdf
    return out


def persist_reference(db: Session, fetched: dict[str, Any], *, project_id: str | None = None,
                      tags: list[str] | None = None) -> dict[str, Any]:
    paper, created = create_paper(db, fetched["meta"], project_id=project_id, tags=tags)
    report: dict[str, Any] = {
        "created": created, "pdf": False, "fulltext_chars": 0,
        "warnings": list(fetched.get("warnings") or []),
    }
    blob = fetched.get("pdf")
    if blob and not paper.pdf_path:
        try:
            store_pdf_bytes(paper, blob)
            report["pdf"] = True
        except IngestError as e:
            report["warnings"].append(str(e))
    if paper.pdf_path and not paper.fulltext:
        try:
            report["fulltext_chars"] = extract_fulltext(paper)
        except Exception as e:  # PyMuPDF raises a wide range on damaged files
            report["warnings"].append(f"text extraction failed: {e}")
    db.flush()
    report["paper"] = paper
    return report


def ingest_reference(db: Session, ref: str, *, project_id: str | None = None,
                     tags: list[str] | None = None, with_pdf: bool = True) -> dict[str, Any]:
    """Full add-a-paper flow from a pasted identifier, DOI, URL or title."""
    return persist_reference(db, prefetch_reference(ref, with_pdf),
                             project_id=project_id, tags=tags)


# --------------------------------------------------------------------------
# analysis: the S -> A -> O reading, and the lineage edges it implies
# --------------------------------------------------------------------------


def analysis_request(paper: Paper) -> tuple[str, str]:
    """Build the model request on the caller's thread.

    Split out from the call itself so batch runs can fan the HTTP requests
    across threads while every ORM access stays on the session's own thread.
    """
    spec = prompts.REGISTRY["advance_record"]
    return spec.system, spec.render(paper_context=prompts.paper_context(paper, fulltext_chars=26000))


def analysis_call(system: str, user: str, provider: str | None = None, *, again: bool = False) -> tuple[dict, str, bool]:
    """Pure network work — safe to run off the main thread."""
    spec = prompts.REGISTRY["advance_record"]
    try:
        data, res = complete_json(user, system=system, provider=provider, task=spec.task,
                                  temperature=spec.temperature, max_tokens=spec.max_tokens, remember=True, again=again)
    except LLMError as e:
        raise IngestError(str(e)) from e
    if not data.get("key_advance") and not data.get("action"):
        llm.forget(res)
    return data, res.model, res.cached


def analyze_paper(db: Session, paper: Paper, *, provider: str | None = None,
                  relink: bool = True, again: bool = False) -> Analysis:
    system, user = analysis_request(paper)
    data, model, cached = analysis_call(system, user, provider, again=again)
    if cached and (kept := analyses_for(db, [paper.id]).get(paper.id)) is not None:
        kept.was_cached = True   # the record on the page is already this answer
        return kept
    return persist_analysis(db, paper, data, model, relink=relink)


def persist_analysis(db: Session, paper: Paper, data: dict, model: str,
                     *, relink: bool = True) -> Analysis:
    def as_list(key) -> list:
        v = data.get(key)
        if isinstance(v, list):
            return [x for x in v if x]
        return [v] if v else []

    old = db.scalars(select(Analysis).where(Analysis.paper_id == paper.id)).all()
    for a in old:
        db.delete(a)

    metrics = data.get("metrics")
    analysis = Analysis(
        paper_id=paper.id,
        prior_state=str(data.get("prior_state") or ""),
        problem=str(data.get("problem") or ""),
        action=str(data.get("action") or ""),
        observation=str(data.get("observation") or ""),
        new_state=str(data.get("new_state") or ""),
        key_advance=str(data.get("key_advance") or ""),
        deltas=as_list("deltas"),
        limitations=as_list("limitations"),
        open_questions=as_list("open_questions"),
        methods=as_list("methods"),
        datasets=as_list("datasets"),
        metrics=metrics if isinstance(metrics, dict) else {},
        keywords=as_list("keywords"),
        builds_on_raw=[b for b in (data.get("builds_on") or []) if isinstance(b, dict)],
        model=model,
        source="llm",
    )
    db.add(analysis)
    db.flush()
    if relink:
        resolve_links(db, paper, analysis)
    return analysis


def resolve_links(db: Session, paper: Paper, analysis: Analysis) -> list[PaperLink]:
    """Match each extracted predecessor against the library.

    Unmatched predecessors are kept as titled ghosts, so the map still shows
    what a paper stands on even when you have not collected it yet.
    """
    for old in db.scalars(
        select(PaperLink).where(PaperLink.dst_paper_id == paper.id, PaperLink.source == "llm")
    ).all():
        db.delete(old)

    candidates = db.scalars(select(Paper).where(Paper.id != paper.id)).all()
    made: list[PaperLink] = []
    for entry in analysis.builds_on_raw or []:
        title = str(entry.get("title") or "").strip()
        if len(title) < 8:
            continue
        rel = str(entry.get("relation") or "advances").lower()
        if rel not in {"extends", "advances", "contradicts", "applies", "compares"}:
            rel = "advances"
        hit, score = matching.best_match(title, candidates)
        link = PaperLink(
            src_paper_id=hit.id if hit else None,
            dst_paper_id=paper.id,
            src_title=title if hit is None else "",
            delta=str(entry.get("delta") or ""),
            relation=rel,
            confidence=score if hit else 0.0,
            source="llm",
        )
        db.add(link)
        made.append(link)
    db.flush()
    return made


def relink_library(db: Session) -> int:
    """Re-resolve every ghost edge after new papers arrive.

    Called after a bulk import so previously-unmatched references snap onto the
    papers that now exist.
    """
    ghosts = db.scalars(select(PaperLink).where(PaperLink.src_paper_id.is_(None))).all()
    if not ghosts:
        return 0
    papers = db.scalars(select(Paper)).all()
    resolved = 0
    for link in ghosts:
        pool = [p for p in papers if p.id != link.dst_paper_id]
        hit, score = matching.best_match(link.src_title, pool)
        if hit is not None:
            link.src_paper_id = hit.id
            link.src_title = ""
            link.confidence = score
            resolved += 1
    db.flush()
    return resolved


def links_from_references(db: Session, paper: Paper, *, limit: int = 120) -> int:
    """Mine the PDF's own reference list for library members.

    Complements the model's `builds_on`: the model names what a paper is really
    a successor to, this catches everything it actually cites.
    """
    if not paper.fulltext:
        return 0
    entries = pdf.split_references(paper.fulltext)[:limit]
    if not entries:
        return 0
    candidates = db.scalars(select(Paper).where(Paper.id != paper.id)).all()
    if not candidates:
        return 0
    existing = {
        (l.src_paper_id, l.dst_paper_id)
        for l in db.scalars(select(PaperLink).where(PaperLink.dst_paper_id == paper.id)).all()
    }
    added = 0
    for entry in entries:
        title = pdf.guess_title_from_reference(entry)
        if len(title) < 12:
            continue
        hit, score = matching.best_match(title, candidates, threshold=0.72)
        if hit is None or (hit.id, paper.id) in existing:
            continue
        db.add(PaperLink(src_paper_id=hit.id, dst_paper_id=paper.id, relation="cites",
                         confidence=score, source="reference"))
        existing.add((hit.id, paper.id))
        added += 1
    db.flush()
    return added


def analyses_for(db: Session, paper_ids: list[str]) -> dict[str, Analysis]:
    if not paper_ids:
        return {}
    rows = db.scalars(select(Analysis).where(Analysis.paper_id.in_(paper_ids))).all()
    out: dict[str, Analysis] = {}
    for a in rows:  # newest wins when several exist
        prev = out.get(a.paper_id)
        if prev is None or a.created_at > prev.created_at:
            out[a.paper_id] = a
    return out


def project_papers(db: Session, project_id: str | None) -> list[Paper]:
    if not project_id:
        return db.scalars(select(Paper)).all()
    ids = [
        r.paper_id
        for r in db.scalars(select(ProjectPaper).where(ProjectPaper.project_id == project_id)).all()
    ]
    if not ids:
        return []
    return db.scalars(select(Paper).where(Paper.id.in_(ids))).all()
