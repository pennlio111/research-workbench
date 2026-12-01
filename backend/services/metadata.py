"""Resolve a paper from an identifier, a URL, or a title.

All sources here are free and keyless: arXiv, Crossref, OpenAlex.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from typing import Any
from urllib.parse import unquote, urljoin

import httpx

UA = {"User-Agent": "research-workbench/0.1 (local research tool)"}
TIMEOUT = httpx.Timeout(connect=10.0, read=45.0, write=30.0, pool=10.0)

# Several of these APIs redirect (arXiv sends http -> https), so following
# redirects is the default here rather than something each call opts into.
ARXIV_API = "https://export.arxiv.org/api/query"


def _get(url: str, **kw) -> httpx.Response:
    kw.setdefault("headers", UA)
    kw.setdefault("timeout", TIMEOUT)
    kw.setdefault("follow_redirects", True)
    return httpx.get(url, **kw)

ARXIV_ABS = re.compile(r"arxiv\.org/(?:abs|pdf|html)/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z\-]+/\d{7})", re.I)
ARXIV_BARE = re.compile(r"^\s*(?:arxiv:)?([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)\s*$", re.I)
DOI_RE = re.compile(r"\b(10\.\d{4,9}/[-._;()/:a-z0-9A-Z]+)\b")
_YEAR_RE = re.compile(r"(?:19|20)\d{2}")
_INTERSTITIAL = re.compile(
    r"verifying your browser|just a moment|attention required|access denied|are you a robot|"
    r"captcha|checking your browser|enable javascript|page not found|403 forbidden|error 40",
    re.I,
)


class ResolveError(RuntimeError):
    pass


# A link to a file on a hosting service points at the *viewer*, not at the
# bytes. GitHub's blob page is HTML that happens to end in `.pdf`, so it passes
# every "is this a PDF?" test a URL can answer and then serves a web page —
# which the download guard rejects, correctly and uselessly, leaving a paper
# with no file. Pasting the link you are looking at is the obvious thing to do,
# so each of these is rewritten to the URL that actually serves the file.
_VIEWER_URLS = (
    # github.com/<owner>/<repo>/blob/<ref>/<path>
    (re.compile(r"^https?://(?:www\.)?github\.com/([^/]+/[^/]+)/blob/(.+)$", re.I),
     r"https://raw.githubusercontent.com/\1/\2"),
    # Hugging Face keeps the same shape but resolves rather than raws.
    (re.compile(r"^(https?://huggingface\.co/.+?)/blob/(.+)$", re.I), r"\1/resolve/\2"),
    # GitLab, self-hosted included, nests everything under /-/.
    (re.compile(r"^(https?://[^/]+/.+?)/-/blob/(.+)$", re.I), r"\1/-/raw/\2"),
    # Drive names the file by id and hides it behind a preview shell.
    (re.compile(r"^https?://drive\.google\.com/file/d/([\w-]+).*$", re.I),
     r"https://drive.google.com/uc?export=download&id=\1"),
)


def direct_pdf_url(url: str) -> str:
    """The URL that serves the file, for links that point at a page about it.

    Returns the URL unchanged when it is not a known viewer, so this is safe to
    call on anything.
    """
    u = (url or "").strip()
    for pattern, replacement in _VIEWER_URLS:
        if pattern.match(u):
            return pattern.sub(replacement, u)
    if "dropbox.com/" in u.lower() and "dl=1" not in u.lower():
        # `?dl=0` is the preview, `?dl=1` is the file; either may be absent.
        base, _, query = u.partition("?")
        keep = "&".join(q for q in query.split("&") if q and not q.startswith("dl="))
        return f"{base}?{keep}&dl=1" if keep else f"{base}?dl=1"
    return u


def _looks_like_pdf(url: str) -> bool:
    path = url.lower().split("?", 1)[0].split("#", 1)[0]
    return path.endswith(".pdf") or "openreview.net/pdf" in url.lower()


def _serves_pdf(url: str) -> bool:
    """Ask the server, for links that name no extension.

    Only ever reached once a URL has failed to look like anything else, so the
    extra round trip costs nothing on the common paths.
    """
    try:
        r = httpx.head(url, headers=UA, timeout=httpx.Timeout(10.0), follow_redirects=True)
        if r.status_code >= 400:
            return False
        return "pdf" in r.headers.get("content-type", "").lower()
    except httpx.HTTPError:
        return False


def _title_from_filename(url: str) -> str:
    """A readable provisional title, so a failed download still leaves a name.

    Replaced wholesale by `metadata_from_pdf` once the file is in hand — this
    only has to survive the gap, and be better than the raw URL.
    """
    stem = url.split("?", 1)[0].split("#", 1)[0].rstrip("/").rsplit("/", 1)[-1]
    if stem.lower().endswith(".pdf"):
        stem = stem[:-4]
    stem = re.sub(r"[_+]+", " ", unquote(stem))
    stem = re.sub(r"\s+", " ", stem).strip()
    return stem[:300]


def _blank() -> dict[str, Any]:
    return {
        "title": "", "authors": [], "year": None, "venue": "", "abstract": "",
        "doi": "", "arxiv_id": "", "url": "", "pdf_url": "", "source": "manual",
        "meta": {}, "citation_count": 0,
    }


# --------------------------------------------------------------------------
# arXiv
# --------------------------------------------------------------------------

_ATOM = "{http://www.w3.org/2005/Atom}"
_ARX = "{http://arxiv.org/schemas/atom}"


# The export API rate-limits hard, and when it does it is slow about it: a 429
# arrives after fifteen seconds rather than at once. So it gets a short leash,
# and anything but a clean answer falls through to the abstract page, which is
# served from a different tier, answers in milliseconds, and carries the same
# record in its citation tags.
ARXIV_API_TIMEOUT = httpx.Timeout(connect=5.0, read=8.0, write=5.0, pool=5.0)


def from_arxiv(arxiv_id: str) -> dict[str, Any]:
    aid = arxiv_id.strip().replace("arXiv:", "").replace("arxiv:", "")
    try:
        r = _get(ARXIV_API, params={"id_list": aid, "max_results": 1}, timeout=ARXIV_API_TIMEOUT)
    except httpx.HTTPError as e:
        return _arxiv_from_abs_page(aid, f"arXiv API {type(e).__name__}")
    if r.status_code >= 400 or not r.text.strip():
        return _arxiv_from_abs_page(aid, f"arXiv HTTP {r.status_code}")
    root = ET.fromstring(r.text)
    entry = root.find(f"{_ATOM}entry")
    if entry is None or entry.findtext(f"{_ATOM}title") is None:
        raise ResolveError(f"arXiv has no entry for {aid}")

    d = _blank()
    d["title"] = re.sub(r"\s+", " ", (entry.findtext(f"{_ATOM}title") or "").strip())
    d["abstract"] = re.sub(r"\s+", " ", (entry.findtext(f"{_ATOM}summary") or "").strip())
    d["authors"] = [
        (a.findtext(f"{_ATOM}name") or "").strip()
        for a in entry.findall(f"{_ATOM}author")
        if (a.findtext(f"{_ATOM}name") or "").strip()
    ]
    published = entry.findtext(f"{_ATOM}published") or ""
    if published[:4].isdigit():
        d["year"] = int(published[:4])
    canonical = entry.findtext(f"{_ATOM}id") or ""
    m = ARXIV_ABS.search(canonical)
    d["arxiv_id"] = (m.group(1) if m else aid)
    d["url"] = canonical or f"https://arxiv.org/abs/{d['arxiv_id']}"
    d["pdf_url"] = f"https://arxiv.org/pdf/{d['arxiv_id']}"
    d["source"] = "arxiv"
    doi_el = entry.find(f"{_ARX}doi")
    if doi_el is not None and doi_el.text:
        d["doi"] = doi_el.text.strip()
    jr = entry.find(f"{_ARX}journal_ref")
    if jr is not None and jr.text:
        d["venue"] = jr.text.strip()
    else:
        prim = entry.find(f"{_ARX}primary_category")
        if prim is not None:
            d["venue"] = f"arXiv [{prim.get('term', '')}]"
    d["meta"]["categories"] = [c.get("term") for c in entry.findall(f"{_ATOM}category") if c.get("term")]
    return d


def _arxiv_from_abs_page(aid: str, why: str) -> dict[str, Any]:
    """The same paper, read off https://arxiv.org/abs/<id> instead of the API."""
    d = from_landing_page(f"https://arxiv.org/abs/{aid}")
    if not d or not d.get("title"):
        raise ResolveError(f"{why} for {aid}, and its abstract page had no record either")
    d["arxiv_id"] = aid
    d["url"] = f"https://arxiv.org/abs/{aid}"
    d["pdf_url"] = d.get("pdf_url") or f"https://arxiv.org/pdf/{aid}"
    d["venue"] = "arXiv"
    d["source"] = "arxiv"
    d["meta"]["resolved_from"] = "abs-page"
    return d


def search_arxiv(query: str, limit: int = 12) -> list[dict[str, Any]]:
    # Same short leash as `from_arxiv`, but a search has no abstract page to
    # fall back to — so it says plainly what happened and where else to look.
    try:
        r = _get(ARXIV_API, params={"search_query": f"all:{query}", "max_results": limit,
                                    "sortBy": "relevance", "sortOrder": "descending"},
                 timeout=ARXIV_API_TIMEOUT)
    except httpx.HTTPError as e:
        raise ResolveError(f"arXiv search did not answer ({type(e).__name__}) — "
                           f"it is probably rate-limiting; OpenAlex covers arXiv too") from e
    if r.status_code == 429:
        raise ResolveError("arXiv is rate-limiting searches right now — try OpenAlex, which covers arXiv too")
    if r.status_code >= 400 or not r.text.strip():
        raise ResolveError(f"arXiv search HTTP {r.status_code}")
    return _arxiv_entries(r.text)


def from_arxiv_many(ids: list[str]) -> list[dict[str, Any]]:
    """Several arXiv papers in one request — arXiv asks for few, slow calls."""
    ids = [i for i in dict.fromkeys(ids) if i]
    if not ids:
        return []
    try:
        r = _get(ARXIV_API, params={"id_list": ",".join(ids), "max_results": len(ids)},
                 timeout=ARXIV_API_TIMEOUT)
    except httpx.HTTPError:
        return []
    if r.status_code >= 400 or not r.text.strip():
        return []
    return _arxiv_entries(r.text)


def openalex_by_arxiv(ids: list[str]) -> dict[str, dict[str, Any]]:
    """arXiv id → its OpenAlex record (citations, venue, labs), one request.
    Found by the DOI arXiv gives every paper, 10.48550/arXiv.<id>."""
    ids = [i for i in dict.fromkeys(ids) if i]
    if not ids:
        return {}
    dois = "|".join(f"https://doi.org/10.48550/arxiv.{i}" for i in ids)
    r = _get("https://api.openalex.org/works", params={"filter": f"doi:{dois}", "per-page": 50})
    if r.status_code >= 400:
        raise ResolveError(f"OpenAlex HTTP {r.status_code}")
    out: dict[str, dict[str, Any]] = {}
    for w in r.json().get("results", []):
        d = _from_openalex_work(w)
        m = re.search(r"10\.48550/arxiv\.(\S+)$", d.get("doi") or "", re.I)
        if m:
            d["arxiv_id"] = m.group(1)
            d["pdf_url"] = d.get("pdf_url") or f"https://arxiv.org/pdf/{m.group(1)}"
            out[m.group(1).lower()] = d
    return out


def _arxiv_entries(text: str) -> list[dict[str, Any]]:
    root = ET.fromstring(text)
    out = []
    for entry in root.findall(f"{_ATOM}entry"):
        canonical = entry.findtext(f"{_ATOM}id") or ""
        m = ARXIV_ABS.search(canonical)
        d = _blank()
        d["title"] = re.sub(r"\s+", " ", (entry.findtext(f"{_ATOM}title") or "").strip())
        d["abstract"] = re.sub(r"\s+", " ", (entry.findtext(f"{_ATOM}summary") or "").strip())
        d["authors"] = [(a.findtext(f"{_ATOM}name") or "").strip() for a in entry.findall(f"{_ATOM}author")]
        pub = entry.findtext(f"{_ATOM}published") or ""
        d["year"] = int(pub[:4]) if pub[:4].isdigit() else None
        d["arxiv_id"] = m.group(1) if m else ""
        d["url"] = canonical
        d["pdf_url"] = f"https://arxiv.org/pdf/{d['arxiv_id']}" if d["arxiv_id"] else ""
        d["source"] = "arxiv"
        if d["title"]:
            out.append(d)
    return out


# --------------------------------------------------------------------------
# Crossref / OpenAlex
# --------------------------------------------------------------------------


def from_doi(doi: str) -> dict[str, Any]:
    doi = doi.strip().replace("https://doi.org/", "").replace("http://doi.org/", "").strip("/")
    r = _get(f"https://api.crossref.org/works/{doi}")
    if r.status_code >= 400:
        raise ResolveError(f"Crossref HTTP {r.status_code} for {doi}")
    msg = r.json().get("message") or {}
    d = _blank()
    d["title"] = " ".join(msg.get("title") or []) or ""
    d["authors"] = [
        f"{a.get('family', '')}, {a.get('given', '')}".strip().strip(",")
        for a in msg.get("author") or []
    ]
    parts = ((msg.get("issued") or {}).get("date-parts") or [[None]])[0]
    d["year"] = parts[0] if parts and isinstance(parts[0], int) else None
    d["venue"] = " ".join(msg.get("container-title") or []) or msg.get("publisher", "")
    d["abstract"] = _strip_jats(msg.get("abstract") or "")
    d["doi"] = msg.get("DOI") or doi
    d["url"] = msg.get("URL") or f"https://doi.org/{d['doi']}"
    d["citation_count"] = int(msg.get("is-referenced-by-count") or 0)
    d["source"] = "doi"
    for link in msg.get("link") or []:
        if link.get("content-type") == "application/pdf":
            d["pdf_url"] = link.get("URL", "")
            break
    return d


def _strip_jats(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def search_openalex(query: str, limit: int = 12, *, since: str = "") -> list[dict[str, Any]]:
    """`since` is an ISO date; only work published on or after it is returned."""
    params: dict[str, Any] = {"search": query, "per-page": limit}
    if since:
        params["filter"] = f"from_publication_date:{since}"
    r = _get("https://api.openalex.org/works", params=params)
    if r.status_code >= 400:
        raise ResolveError(f"OpenAlex HTTP {r.status_code}")
    out = []
    for w in r.json().get("results", []):
        out.append(_from_openalex_work(w))
    return out


def search_datacite(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Title search over DataCite — where arXiv registers its DOIs.

    A fallback for when OpenAlex is out of quota: it is free, unmetered, and
    holds every arXiv paper, which is most of what a reader goes looking for.
    """
    # Every word must match, which is DataCite's default and its only useful
    # mode — "any word" ranks noise first. The caller loosens the query when
    # this finds nothing. Hyphens split, because to the parser they mean "not".
    words = re.findall(r"\w+", query)
    if not words:
        return []
    r = _get("https://api.datacite.org/dois", params={
        "query": "titles.title:(" + " ".join(words) + ")", "page[size]": limit,
    })
    if r.status_code >= 400:
        raise ResolveError(f"DataCite HTTP {r.status_code}")
    out = []
    for item in r.json().get("data") or []:
        a = item.get("attributes") or {}
        d = _blank()
        d["title"] = ((a.get("titles") or [{}])[0].get("title") or "").strip()
        d["authors"] = [c.get("name", "") for c in a.get("creators") or []]
        d["year"] = a.get("publicationYear")
        d["doi"] = (a.get("doi") or item.get("id") or "").lower()
        m = re.match(r"10\.48550/arxiv\.(.+)$", d["doi"], re.I)
        if m:
            d["arxiv_id"] = m.group(1)
            d["venue"] = "arXiv"
            d["url"] = f"https://arxiv.org/abs/{m.group(1)}"
        else:
            d["venue"] = a.get("publisher") or ""
            d["url"] = a.get("url") or f"https://doi.org/{d['doi']}"
        desc = [x.get("description", "") for x in a.get("descriptions") or [] if x.get("descriptionType") == "Abstract"]
        d["abstract"] = (desc[0] if desc else "")[:2000]
        d["source"] = "datacite"
        if d["title"]:
            out.append(d)
    return out


def search_crossref(query: str, limit: int = 6) -> list[dict[str, Any]]:
    """Bibliographic search over Crossref: journals and conference proceedings."""
    r = _get("https://api.crossref.org/works", params={
        "query.bibliographic": query, "rows": limit,
        "select": "DOI,title,author,issued,container-title,is-referenced-by-count,URL",
    })
    if r.status_code >= 400:
        raise ResolveError(f"Crossref HTTP {r.status_code}")
    out = []
    for msg in (r.json().get("message") or {}).get("items") or []:
        d = _blank()
        d["title"] = " ".join(msg.get("title") or []).strip()
        d["authors"] = [f"{a.get('given', '')} {a.get('family', '')}".strip() for a in msg.get("author") or []]
        parts = ((msg.get("issued") or {}).get("date-parts") or [[None]])[0]
        d["year"] = parts[0] if parts and isinstance(parts[0], int) else None
        d["venue"] = " ".join(msg.get("container-title") or [])
        d["doi"] = msg.get("DOI") or ""
        d["url"] = msg.get("URL") or (f"https://doi.org/{d['doi']}" if d["doi"] else "")
        d["citation_count"] = int(msg.get("is-referenced-by-count") or 0)
        d["source"] = "crossref"
        if d["title"]:
            out.append(d)
    return out


def _from_openalex_work(w: dict) -> dict[str, Any]:
    d = _blank()
    d["title"] = w.get("display_name") or ""
    d["year"] = w.get("publication_year")
    d["authors"] = [
        (a.get("author") or {}).get("display_name", "")
        for a in w.get("authorships") or []
    ]
    loc = w.get("primary_location") or {}
    d["venue"] = ((loc.get("source") or {}).get("display_name")) or ""
    d["doi"] = (w.get("doi") or "").replace("https://doi.org/", "")
    d["url"] = w.get("doi") or (loc.get("landing_page_url") or "")
    d["pdf_url"] = loc.get("pdf_url") or ""
    d["citation_count"] = int(w.get("cited_by_count") or 0)
    d["source"] = "openalex"
    inv = w.get("abstract_inverted_index")
    if inv:
        d["abstract"] = _deinvert(inv)
    d["meta"]["openalex_id"] = w.get("id", "")
    d["meta"]["publication_date"] = w.get("publication_date") or ""
    # Every author's institutions, once each: what "from a top lab" is read off.
    insts: list[str] = []
    for a in w.get("authorships") or []:
        for inst in a.get("institutions") or []:
            name = (inst or {}).get("display_name") or ""
            if name and name not in insts:
                insts.append(name)
    d["meta"]["institutions"] = insts
    return d


def _deinvert(inv: dict[str, list[int]]) -> str:
    """OpenAlex ships abstracts as a word -> positions map."""
    slots: dict[int, str] = {}
    for word, positions in inv.items():
        for p in positions:
            slots[p] = word
    if not slots:
        return ""
    return " ".join(slots[i] for i in range(max(slots) + 1) if i in slots)


# --------------------------------------------------------------------------
# dispatcher
# --------------------------------------------------------------------------


def resolve(ref: str) -> dict[str, Any]:
    """Turn whatever the user pasted into paper metadata."""
    ref = (ref or "").strip()
    if not ref:
        raise ResolveError("nothing to resolve")

    m = ARXIV_BARE.match(ref) or ARXIV_ABS.search(ref)
    if m:
        return from_arxiv(m.group(1))

    if "openreview.net" in ref:
        got = _from_openreview(ref)
        if got:
            return got

    m = DOI_RE.search(ref)
    if m:
        try:
            return from_doi(m.group(1))
        except ResolveError:
            hits = search_openalex(m.group(1), limit=1)
            if hits:
                return hits[0]
            raise

    if ref.lower().startswith(("http://", "https://")):
        # A link straight at a file is resolved from the file, not from the page
        # around it. Asking a viewer for metadata gets you the viewer's answer —
        # a GitHub blob page is titled after the repository, and adopting that
        # would file the paper under someone's folder name. `metadata_from_pdf`
        # reads the real record out of the bytes once they arrive; the filename
        # is only a provisional title to survive a failed download.
        direct = direct_pdf_url(ref)
        if direct != ref or _looks_like_pdf(direct):
            d = _blank()
            d["url"] = ref
            d["pdf_url"] = direct
            d["source"] = "pdf"
            d["title"] = _title_from_filename(direct)
            return d

        # A landing page carries the whole record in its <head>; try that before
        # settling for a URL in the title field.
        got = from_landing_page(ref)
        if got:
            return got

        d = _blank()
        d["url"] = ref
        d["source"] = "url"
        # Some links name no extension and are a PDF anyway — a download
        # endpoint, a CDN redirect. Having exhausted the cheap tests, ask.
        if _serves_pdf(ref):
            d["pdf_url"] = ref
            d["source"] = "pdf"
            d["title"] = _title_from_filename(ref) or _title_from_url(ref) or ref
            return d
        d["title"] = _title_from_url(ref) or ref
        return d

    # Fall back to treating it as a title.
    hits = search_openalex(ref, limit=1)
    if hits and hits[0].get("title"):
        return hits[0]
    raise ResolveError(f"could not resolve '{ref[:80]}'")


def _from_openreview(url: str) -> dict[str, Any] | None:
    m = re.search(r"[?&]id=([\w\-]+)", url)
    if not m:
        return None
    fid = m.group(1)
    for api in (f"https://api2.openreview.net/notes?id={fid}",
                f"https://api.openreview.net/notes?id={fid}"):
        try:
            r = _get(api)
            if r.status_code >= 400:
                continue
            notes = r.json().get("notes") or []
            if not notes:
                continue
            c = notes[0].get("content") or {}

            def val(k):
                v = c.get(k)
                return v.get("value") if isinstance(v, dict) else v

            d = _blank()
            d["title"] = str(val("title") or "")
            d["abstract"] = str(val("abstract") or "")
            d["authors"] = list(val("authors") or [])
            d["url"] = url
            pdf = val("pdf")
            if pdf:
                d["pdf_url"] = f"https://openreview.net{pdf}" if str(pdf).startswith("/") else str(pdf)
            d["venue"] = str(val("venue") or "OpenReview")
            d["source"] = "openreview"
            if d["title"]:
                return d
        except (httpx.HTTPError, ValueError):
            continue
    return None


class _MetaTags(HTMLParser):
    """Collect <meta> tags and the <title>, and stop once the head is done.

    Landing pages are large and we only want the front matter, so parsing is
    abandoned at <body> rather than walking a whole publisher page.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.metas: list[tuple[str, str]] = []
        self.title = ""
        self._in_title = False
        self.done = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self.done:
            return
        if tag == "body":
            self.done = True
        elif tag == "title":
            self._in_title = True
        elif tag == "meta":
            a = {k.lower(): (v or "") for k, v in attrs}
            key = a.get("name") or a.get("property") or ""
            if key and a.get("content"):
                self.metas.append((key.lower().strip(), a["content"].strip()))

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title and not self.title:
            self.title = data.strip()


def from_landing_page(url: str) -> dict[str, Any] | None:
    """Read a paper off its HTML landing page.

    Publishers embed Highwire Press tags — `citation_title`, `citation_author`,
    `citation_pdf_url` and friends — and almost everyone honours them: the ACL
    Anthology, NeurIPS and PMLR proceedings, IEEE, Springer, bioRxiv, most
    journals. They give both the record *and* a direct link to the PDF, which
    is what turns "I pasted a link" into a real library entry.

    Returns None when the page is not HTML or carries no usable tags, so the
    caller can fall through to its other strategies.
    """
    try:
        r = _get(url)
    except httpx.HTTPError:
        return None
    if r.status_code >= 400 or "html" not in r.headers.get("content-type", "").lower():
        return None

    parser = _MetaTags()
    try:
        parser.feed(r.text[:400_000])
    except Exception:  # a malformed page should not take the import down
        pass

    tags: dict[str, list[str]] = {}
    for k, v in parser.metas:
        tags.setdefault(k, []).append(v)

    def one(*names: str) -> str:
        for n in names:
            if tags.get(n):
                return tags[n][0]
        return ""

    # The bare <title> is deliberately not a fallback. Interstitials — bot
    # checks, cookie walls, 404s — all have one, and a page titled "Verifying
    # your browser" resolves into a library entry that *looks* legitimate,
    # which is worse than the URL it replaced. Only a scholarly metadata tag,
    # which an interstitial never carries, is trusted.
    title = one("citation_title", "dc.title")
    if not title:
        scholarly = any(k.startswith(("citation_", "dc.", "prism.")) for k, _ in parser.metas)
        if scholarly:
            title = one("og:title", "twitter:title")
    if not title or _INTERSTITIAL.search(title):
        return None

    d = _blank()
    d["title"] = " ".join(title.split())
    # `citation_author` repeats, one tag per author, already "Last, First".
    d["authors"] = [" ".join(a.split()) for a in tags.get("citation_author", []) if a.strip()]
    if not d["authors"]:
        bulk = one("dc.creator", "author", "citation_authors")
        if bulk:
            d["authors"] = [a.strip() for a in re.split(r";|(?<=[a-z])\s*,\s*(?=[A-Z])", bulk) if a.strip()]
    d["abstract"] = one("citation_abstract", "dc.description", "og:description", "description")
    d["venue"] = one("citation_journal_title", "citation_conference_title", "citation_inbook_title",
                     "og:site_name")
    doi = one("citation_doi", "dc.identifier.doi")
    if doi:
        m = DOI_RE.search(doi)
        d["doi"] = m.group(1) if m else doi.strip()
    date = one("citation_publication_date", "citation_date", "citation_online_date", "dc.date")
    m = _YEAR_RE.search(date)
    if m:
        d["year"] = int(m.group(0))
    pdf = one("citation_pdf_url", "citation_fulltext_html_url")
    if pdf:
        d["pdf_url"] = urljoin(str(r.url), pdf)
    d["url"] = url
    d["source"] = "landing"
    return d


def _title_from_url(url: str) -> str:
    try:
        r = _get(url, timeout=httpx.Timeout(10.0))
        if r.status_code >= 400:
            return ""
        m = re.search(r"<title[^>]*>(.*?)</title>", r.text, re.S | re.I)
        return re.sub(r"\s+", " ", m.group(1)).strip()[:300] if m else ""
    except httpx.HTTPError:
        return ""


# --------------------------------------------------------------------------
# PDF retrieval
# --------------------------------------------------------------------------


MAX_PDF_BYTES = 120 * 1024 * 1024


def download_bytes(url: str) -> bytes:
    """Fetch a PDF into memory, so the caller can persist it wherever it likes.

    Used by the batch path, where the download happens before the paper row
    (and therefore its storage directory) exists.
    """
    with httpx.stream("GET", url, headers=UA, timeout=TIMEOUT, follow_redirects=True) as r:
        if r.status_code >= 400:
            raise ResolveError(f"PDF download HTTP {r.status_code} for {url}")
        ctype = r.headers.get("content-type", "")
        chunks: list[bytes] = []
        size = 0
        for chunk in r.iter_bytes():
            if not chunks and not chunk.startswith(b"%PDF") and "pdf" not in ctype.lower():
                raise ResolveError(f"{url} did not serve a PDF (content-type: {ctype or 'unknown'})")
            size += len(chunk)
            if size > MAX_PDF_BYTES:
                raise ResolveError(f"{url} is larger than {MAX_PDF_BYTES // (1024 * 1024)}MB")
            chunks.append(chunk)
    return b"".join(chunks)


def open_pdf_urls(meta: dict[str, Any]) -> list[str]:
    """Free copies of this paper that OpenAlex knows about, best first.

    A DOI resolved through Crossref carries a publisher PDF link at most, and
    usually not even that — so a paper from ACL, NeurIPS or IEEE arrives with
    no file even when the same paper sits on arXiv or the ACL Anthology. The
    reader has nothing to open without one. OpenAlex records every copy it has
    found; this is the list of them, arXiv included.
    """
    doi = (meta.get("doi") or "").strip()
    oaid = ((meta.get("meta") or {}).get("openalex_id") or "").rsplit("/", 1)[-1]
    if not doi and not oaid:
        return []
    try:
        r = _get(f"https://api.openalex.org/works/{f'doi:{doi}' if doi else oaid}")
        if r.status_code >= 400:
            return []
        w = r.json()
    except (httpx.HTTPError, ValueError):
        return []
    urls: list[str] = []
    for loc in [w.get("best_oa_location") or {}, *(w.get("locations") or [])]:
        if loc.get("pdf_url"):
            urls.append(direct_pdf_url(loc["pdf_url"]))
        m = ARXIV_ABS.search(loc.get("landing_page_url") or "")
        if m:
            urls.append(f"https://arxiv.org/pdf/{m.group(1)}")
    return list(dict.fromkeys(urls))


def download_any_pdf(meta: dict[str, Any]) -> tuple[bytes, str]:
    """The paper's PDF and the URL it came from: the known link first, then
    each free copy. The free copies cost a lookup, so they are only asked for
    once the known link is missing or has failed.

    Raises ResolveError naming every attempt when nothing downloads, or
    saying plainly that no free copy is known."""
    tried: list[str] = []
    first = best_pdf_url(meta)
    if first:
        try:
            return download_bytes(first), first
        except (ResolveError, httpx.HTTPError) as e:
            tried.append(str(e))
    for url in open_pdf_urls(meta):
        if url == first:
            continue
        try:
            return download_bytes(url), url
        except (ResolveError, httpx.HTTPError) as e:
            tried.append(str(e))
    if tried:
        raise ResolveError("no PDF would download — " + "; ".join(tried[:3]))
    raise ResolveError("no free PDF is known for this paper")


def best_pdf_url(meta: dict[str, Any]) -> str:
    if meta.get("pdf_url"):
        # Normalised here as well as in `resolve`, because a pdf_url also
        # arrives from landing-page tags and from records stored before this
        # rewriting existed.
        return direct_pdf_url(meta["pdf_url"])
    if meta.get("arxiv_id"):
        return f"https://arxiv.org/pdf/{meta['arxiv_id']}"
    return ""
