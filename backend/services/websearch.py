"""Find a paper from a few words about it, through DeepSeek's web search.

The scholarly indexes match titles: they want the words the paper uses. A
reader looking for a paper often has only what it was about — "the one that
distils memory tips into the policy with off-policy RL" — and a web search
engine with a reranker is good at exactly that. DeepSeek's Search API
(POST /v1/tools/search, same key as the chat API) is asked, kept to the sites
papers live on; the arXiv ids and links it returns are then resolved into real
records the usual way, so a row is never the search engine's guess at a title.

Costs one Search request (DeepSeek bills $0.75 per 1,000 that return results)
plus the lookups for the ids found. Without a DeepSeek key it is skipped.
"""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx

from .. import settings
from . import metadata

SEARCH_URL = "https://api.deepseek.com/v1/tools/search"
MAX_QUERY = 128   # the API refuses longer queries
COUNT = 12
RESOLVE = 10      # results kept from one search, at most
LINKS = 3         # non-arXiv links looked up one by one, at most
LINK_WAIT = 10    # seconds the lookups get before the row is left out

# Where papers live, as two searches: arXiv alone ranks best, and OpenReview
# and the ACL Anthology would otherwise crowd it out. Kept short: the
# operators count against the 128 characters.
SITES = ("site:arxiv.org", "(site:openreview.net OR site:aclanthology.org)")

_ARXIV = re.compile(r"arxiv\.org/(?:abs|pdf|html)/(\d{4}\.\d{4,5})", re.I)
_OPENREVIEW = re.compile(r"openreview\.net/(?:forum|pdf)\?id=[\w-]+", re.I)
_ACL = re.compile(r"aclanthology\.org/[\w.-]+", re.I)


class SearchUnavailable(Exception):
    pass


def _key() -> str:
    try:
        _n, cfg = settings.provider_config("deepseek")
    except KeyError:
        return ""
    return (cfg.get("api_key") or "").strip()


def available() -> bool:
    return bool(_key())


def _query(text: str, sites: str) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    room = MAX_QUERY - len(sites) - 1
    if len(text) > room:
        text = text[:room].rsplit(" ", 1)[0]
    return f"{text} {sites}".strip()


def search_web(text: str, count: int = COUNT) -> list[dict[str, Any]]:
    """The raw results of every site search, best first:
    {title, url, snippet, rerank_score, date}."""
    with ThreadPoolExecutor(max_workers=len(SITES)) as pool:
        runs = list(pool.map(lambda s: _search_once(text, s, count), SITES))
    if all(isinstance(r, SearchUnavailable) for r in runs):
        raise runs[0]
    out = [x for r in runs if not isinstance(r, SearchUnavailable) for x in r]
    return sorted(out, key=lambda x: -(x.get("rerank_score") or 0))


def _search_once(text: str, sites: str, count: int) -> list[dict[str, Any]] | SearchUnavailable:
    key = _key()
    if not key:
        return SearchUnavailable("no DeepSeek key")
    body: dict[str, Any] = {"query": _query(text, sites), "count": count}
    question = re.sub(r"\s+", " ", text).strip()[:MAX_QUERY]
    if question:
        body["ori_question"] = question
    try:
        r = httpx.post(SEARCH_URL, json=body, timeout=20,
                       headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    except httpx.HTTPError as e:
        return SearchUnavailable(f"DeepSeek search did not answer ({type(e).__name__})")
    if r.status_code != 200:
        try:
            msg = (r.json().get("error") or {}).get("message") or r.text[:160]
        except ValueError:
            msg = r.text[:160]
        return SearchUnavailable(f"DeepSeek search: {r.status_code} {msg}")
    return [x for x in (r.json().get("results") or []) if isinstance(x, dict) and x.get("url")]


def refs_of(results: list[dict[str, Any]]) -> list[str]:
    """What the results point at that can be resolved, once each, in order:
    an arXiv id, an OpenReview forum, an ACL Anthology page."""
    seen: list[str] = []
    for x in results:
        url = x.get("url") or ""
        m = _ARXIV.search(url)
        ref = m.group(1) if m else ""
        if not ref:
            m = _OPENREVIEW.search(url) or _ACL.search(url)
            ref = f"https://{m.group(0)}".replace("/pdf?", "/forum?") if m else ""
        if ref and ref not in seen:
            seen.append(ref)
    return seen


def _resolve(ref: str) -> dict[str, Any] | None:
    try:
        got = metadata.resolve(ref)
    except Exception:
        return None
    return got if got.get("title") and (got.get("arxiv_id") or got.get("doi") or got.get("year")) else None


def _arxiv_records(ids: list[str]) -> dict[str, dict[str, Any]]:
    """One OpenAlex request for all of them; one arXiv request for any it lacks
    (a paper from this week is on arXiv before OpenAlex has it)."""
    try:
        got = metadata.openalex_by_arxiv(ids)
    except Exception:
        got = {}
    missing = [i for i in ids if i.lower() not in got]
    for d in metadata.from_arxiv_many(missing):
        if d.get("arxiv_id"):
            got[re.sub(r"v\d+$", "", d["arxiv_id"]).lower()] = d
    return got


def find(text: str) -> list[dict[str, Any]]:
    """Paper records for a description, in the search's order.

    Batched, so a search costs a request or two rather than one per hit: the
    arXiv ids together, and only the first few other links one by one — all
    at once, and whatever has not answered in LINK_WAIT seconds is left out.
    """
    refs = refs_of(search_web(text))[:RESOLVE]
    arx = [r for r in refs if not r.startswith("http")]
    links = [r for r in refs if r.startswith("http")][:LINKS]
    pool = ThreadPoolExecutor(max_workers=1 + len(links))
    f_arx = pool.submit(_arxiv_records, arx)
    f_links = {r: pool.submit(_resolve, r) for r in links}
    by_ref: dict[str, dict[str, Any]] = {}
    try:
        by_ref |= {r: d for r, d in f_arx.result(timeout=LINK_WAIT).items()}
    except Exception:
        pass
    for r, f in f_links.items():
        try:
            d = f.result(timeout=LINK_WAIT)
        except Exception:
            d = None
        if d:
            by_ref[r] = d
    pool.shutdown(wait=False, cancel_futures=True)
    out = []
    for r in refs:
        d = by_ref.get(r.lower() if not r.startswith("http") else r)
        if d:
            out.append(d | {"via": "web"})
    return out


GUESS_SYSTEM = ("You are a research librarian who knows the machine learning and computer science "
                "literature. Return only valid JSON.")


def guess(text: str, n: int = 4) -> list[dict[str, Any]]:
    """The papers a model thinks are meant, checked against OpenAlex.

    A web search finds pages that discuss a topic; asked "which paper is the
    one that…", a model names the canonical one from memory. Only a name
    OpenAlex finds under a close title is kept, so a guess never becomes a row
    on its own say-so.
    """
    from . import llm, matching

    prompt = (f"A reader is looking for a paper and describes it as:\n\n{text}\n\n"
              f"Name up to {n} published papers that best fit, most likely first. "
              'Return {"papers": [{"title": "exact title", "year": 2020}]}. '
              "Only papers you are confident exist; an empty list is fine.")
    try:
        # DeepSeek by name: this is a quick question asked while someone
        # waits, not bulk work for whatever model reads papers.
        data, _res = llm.complete_json(prompt, system=GUESS_SYSTEM, provider="deepseek",
                                       temperature=0.1, max_tokens=500, remember=True)
    except Exception:
        return []
    names = [p for p in (data.get("papers") or []) if isinstance(p, dict) and p.get("title")][:n]

    def check(p: dict[str, Any]) -> dict[str, Any] | None:
        try:
            hits = metadata.search_openalex(str(p["title"]), 3)
        except Exception:
            return None
        best = max(hits, key=lambda h: matching.score(str(p["title"]), h.get("title") or ""), default=None)
        if best and matching.score(str(p["title"]), best.get("title") or "") >= 0.75:
            return best | {"via": "ai"}
        return None

    if not names:
        return []
    with ThreadPoolExecutor(max_workers=len(names)) as pool:
        return [h for h in pool.map(check, names) if h]
