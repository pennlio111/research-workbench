"""Import from a Zotero library.

Uses the library id and API key set in Settings, so an existing library comes
across without re-entering anything.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy.orm import Session

from .. import settings
from ..models import Note, utcnow
from . import ingest


class ZoteroError(RuntimeError):
    pass


def _client():
    try:
        from pyzotero import zotero
    except ImportError as e:  # pragma: no cover
        raise ZoteroError("pyzotero is not installed — run `make setup`") from e
    cfg = settings.load_config().get("zotero") or {}
    lib_id, lib_type, key = cfg.get("library_id"), cfg.get("library_type") or "user", cfg.get("api_key")
    if not (lib_id and key):
        raise ZoteroError("Zotero library id and API key are not configured (Settings > Zotero)")
    return zotero.Zotero(str(lib_id), str(lib_type), str(key))


SKIP_TYPES = {"attachment", "note", "annotation"}


def _creator_names(creators: list[dict]) -> list[str]:
    out = []
    for c in creators or []:
        if c.get("name"):
            out.append(c["name"])
        else:
            last, first = c.get("lastName", ""), c.get("firstName", "")
            full = f"{last}, {first}".strip().strip(",")
            if full:
                out.append(full)
    return out


def to_meta(item: dict) -> dict[str, Any] | None:
    d = item.get("data") or {}
    if d.get("itemType") in SKIP_TYPES or not d.get("title"):
        return None
    year = None
    ym = re.search(r"(19|20)\d{2}", d.get("date", "") or "")
    if ym:
        year = int(ym.group(0))
    venue = (d.get("publicationTitle") or d.get("proceedingsTitle")
             or d.get("bookTitle") or d.get("repository") or d.get("publisher") or "")
    arxiv = ""
    blob = f"{d.get('url', '')} {d.get('extra', '')} {d.get('archiveID', '')}"
    am = re.search(r"(?:arxiv[:/ ]*)?(\d{4}\.\d{4,5})", blob, re.I)
    if am:
        arxiv = am.group(1)
    return {
        "title": re.sub(r"\s+", " ", d["title"]).strip(),
        "authors": _creator_names(d.get("creators")),
        "year": year,
        "venue": venue,
        "abstract": d.get("abstractNote") or "",
        "doi": d.get("DOI") or "",
        "arxiv_id": arxiv,
        "url": d.get("url") or "",
        "pdf_url": f"https://arxiv.org/pdf/{arxiv}" if arxiv else "",
        "source": "zotero",
        "source_ref": d.get("key", ""),
        "citation_count": 0,
        "meta": {"zotero_key": d.get("key", ""), "item_type": d.get("itemType", "")},
        "_tags": [t.get("tag") for t in d.get("tags") or [] if t.get("tag")],
    }


def _pdf_attachment(zot, key: str) -> bytes | None:
    try:
        for child in zot.children(key):
            cd = child.get("data") or {}
            if cd.get("itemType") == "attachment" and cd.get("contentType") == "application/pdf":
                return zot.file(cd["key"])
    except Exception:  # pyzotero raises library-specific errors; a missing file is not fatal
        return None
    return None


def _child_notes(zot, key: str) -> list[str]:
    out = []
    try:
        for child in zot.children(key):
            cd = child.get("data") or {}
            if cd.get("itemType") == "note" and cd.get("note"):
                out.append(cd["note"])
    except Exception:
        pass
    return out


def _html_to_md(html: str) -> str:
    s = re.sub(r"<br\s*/?>", "\n", html)
    s = re.sub(r"</p>", "\n\n", s)
    s = re.sub(r"<li[^>]*>", "- ", s)
    s = re.sub(r"<h1[^>]*>", "\n# ", s)
    s = re.sub(r"<h2[^>]*>", "\n## ", s)
    s = re.sub(r"<h3[^>]*>", "\n### ", s)
    s = re.sub(r"<strong[^>]*>|<b>", "**", s)
    s = re.sub(r"</strong>|</b>", "**", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def preview(limit: int = 25, tag: str | None = None) -> dict[str, Any]:
    zot = _client()
    kwargs: dict[str, Any] = {"limit": limit}
    if tag:
        kwargs["tag"] = tag
    items = zot.top(**kwargs)
    metas = [m for m in (to_meta(i) for i in items) if m]
    return {"count": len(metas), "items": metas}


def import_library(db: Session, *, project_id: str | None = None, limit: int = 200,
                   tag: str | None = None, with_pdf: bool = True,
                   with_notes: bool = True) -> dict[str, Any]:
    zot = _client()
    kwargs: dict[str, Any] = {"limit": min(limit, 100)}
    if tag:
        kwargs["tag"] = tag

    items = zot.top(**kwargs)
    if limit > len(items):
        try:
            items = zot.everything(zot.top(**kwargs))[:limit]
        except Exception:
            pass

    report: dict[str, Any] = {"seen": 0, "created": 0, "updated": 0, "pdfs": 0, "notes": 0,
                              "errors": [], "created_papers": []}
    for item in items:
        meta = to_meta(item)
        if not meta:
            continue
        report["seen"] += 1
        tags = meta.pop("_tags", [])
        key = meta.get("source_ref", "")
        try:
            paper, created = ingest.create_paper(db, meta, project_id=project_id, tags=tags)
            report["created" if created else "updated"] += 1
            if created:
                report["created_papers"].append({"id": paper.id, "title": paper.title})

            if with_pdf and not paper.pdf_path and key:
                data = _pdf_attachment(zot, key)
                if data:
                    ingest.store_pdf_bytes(paper, data)
                    report["pdfs"] += 1
                    try:
                        ingest.extract_fulltext(paper)
                    except Exception as e:
                        report["errors"].append(f"{paper.title[:50]}: text extraction — {e}")

            if with_notes and key:
                have = {n.title for n in paper.notes}
                for html in _child_notes(zot, key):
                    md = _html_to_md(html)
                    if not md:
                        continue
                    title = md.splitlines()[0].lstrip("# ").strip()[:120] or "Zotero note"
                    if title in have:
                        continue
                    db.add(Note(paper_id=paper.id, kind="manual", title=title,
                                content=md, model="zotero", created_at=utcnow()))
                    report["notes"] += 1
            db.flush()
        except Exception as e:
            report["errors"].append(f"{meta.get('title', '?')[:50]}: {e}")
    return report
