"""A small BibTeX reader.

Only what a paste-from-Google-Scholar workflow needs: entry type, key, and
braced/quoted fields. Not a LaTeX parser.
"""

from __future__ import annotations

import re
from typing import Any

_ENTRY = re.compile(r"@(\w+)\s*\{\s*([^,]*),", re.S)

_ACCENTS = {
    r"\\'a": "á", r'\\"a': "ä", r"\\`a": "à", r"\\^a": "â", r"\\~n": "ñ",
    r"\\'e": "é", r'\\"e': "ë", r"\\`e": "è", r"\\^e": "ê", r"\\'o": "ó",
    r'\\"o': "ö", r"\\'i": "í", r'\\"u': "ü", r"\\'u": "ú", r"\\c c": "ç",
    r"\\ss": "ß", r"\\o": "ø", r"\\aa": "å",
}


def _clean(v: str) -> str:
    v = v.strip().strip(",").strip()
    if v and v[0] in "{\"" and v[-1] in "}\"":
        v = v[1:-1]
    for pat, rep in _ACCENTS.items():
        v = re.sub(pat + r"\{?\}?", rep, v)
    v = v.replace("{", "").replace("}", "").replace("\\&", "&").replace("--", "–")
    return re.sub(r"\s+", " ", v).strip()


def _fields(body: str) -> dict[str, str]:
    out: dict[str, str] = {}
    i, n = 0, len(body)
    while i < n:
        m = re.compile(r"(\w[\w\-]*)\s*=\s*").search(body, i)
        if not m:
            break
        key = m.group(1).lower()
        j = m.end()
        if j >= n:
            break
        if body[j] == "{":
            depth, k = 0, j
            while k < n:
                if body[k] == "{":
                    depth += 1
                elif body[k] == "}":
                    depth -= 1
                    if depth == 0:
                        break
                k += 1
            out[key] = _clean(body[j : k + 1])
            i = k + 1
        elif body[j] == '"':
            k = body.find('"', j + 1)
            k = n if k == -1 else k
            out[key] = _clean(body[j : k + 1])
            i = k + 1
        else:
            k = j
            while k < n and body[k] not in ",\n":
                k += 1
            out[key] = _clean(body[j:k])
            i = k + 1
    return out


def parse(text: str) -> list[dict[str, Any]]:
    """Return normalised paper dicts, matching metadata.resolve()'s shape."""
    papers: list[dict[str, Any]] = []
    starts = [(m.start(), m.group(1).lower(), m.group(2).strip(), m.end()) for m in _ENTRY.finditer(text)]
    for idx, (start, etype, key, body_start) in enumerate(starts):
        end = starts[idx + 1][0] if idx + 1 < len(starts) else len(text)
        f = _fields(text[body_start:end])
        title = f.get("title", "")
        if not title:
            continue
        authors = [a.strip() for a in re.split(r"\s+and\s+", f.get("author", "")) if a.strip()]
        year = None
        ym = re.search(r"(19|20)\d{2}", f.get("year", "") or f.get("date", ""))
        if ym:
            year = int(ym.group(0))
        venue = f.get("journal") or f.get("booktitle") or f.get("publisher") or ""
        arxiv = ""
        eprint = f.get("eprint", "")
        if eprint and re.match(r"^\d{4}\.\d{4,5}", eprint):
            arxiv = eprint
        elif "arxiv" in (f.get("journal", "") + f.get("url", "")).lower():
            am = re.search(r"(\d{4}\.\d{4,5})", f.get("url", "") + f.get("journal", ""))
            arxiv = am.group(1) if am else ""
        papers.append({
            "title": title, "authors": authors, "year": year, "venue": venue,
            "abstract": f.get("abstract", ""), "doi": f.get("doi", ""),
            "arxiv_id": arxiv, "url": f.get("url", ""),
            "pdf_url": f"https://arxiv.org/pdf/{arxiv}" if arxiv else "",
            "source": "bibtex", "citation_count": 0,
            "meta": {"bibtex_key": key, "entry_type": etype},
        })
    return papers


def render(paper) -> str:
    """Emit a BibTeX entry for a stored paper."""
    first = (paper.authors or ["anon"])[0].split(",")[0].split()[-1].lower()
    key = re.sub(r"[^a-z0-9]", "", f"{first}{paper.year or ''}")
    etype = "article" if paper.venue and "arxiv" not in (paper.venue or "").lower() else "misc"
    lines = [f"@{etype}{{{key or paper.id},"]
    lines.append(f"  title = {{{paper.title}}},")
    if paper.authors:
        lines.append(f"  author = {{{' and '.join(paper.authors)}}},")
    if paper.year:
        lines.append(f"  year = {{{paper.year}}},")
    if paper.venue:
        lines.append(f"  journal = {{{paper.venue}}},")
    if paper.doi:
        lines.append(f"  doi = {{{paper.doi}}},")
    if paper.arxiv_id:
        lines.append(f"  eprint = {{{paper.arxiv_id}}},")
        lines.append("  archivePrefix = {arXiv},")
    if paper.url:
        lines.append(f"  url = {{{paper.url}}},")
    lines.append("}")
    return "\n".join(lines)
