"""Pre-capture: a starting reading list for a project that has no papers yet.

A new project is the moment the library is least able to help — there is
nothing in it to search. What you have is a paragraph of intent. This turns
that paragraph into the dozen papers worth reading first, in three piles:

    key      what the idea is built on
    recent   where the frontier is now
    popular  what everybody cites and uses

The model never names a paper on its own authority. It plans the search
(queries, plus landmark titles it believes exist), the scholarly indexes
return what actually exists, and the model then picks from that numbered list.
A reading list with one invented citation in it is worse than no list, because
you cannot tell which one.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date
from typing import Any

from sqlalchemy.orm import Session

from . import impressions, ingest, llm, matching, metadata, prompts, usage

BUCKETS = ("key", "recent", "popular")
RECENT_YEARS = 2
MAX_QUERIES = 5
MAX_LANDMARKS = 8
MAX_CANDIDATES = 45
ABSTRACT_CHARS = 280


def _ref(d: dict[str, Any]) -> str:
    """What to hand `/papers/add` so it resolves to this exact paper."""
    return d.get("arxiv_id") or d.get("doi") or d.get("url") or d.get("title") or ""


def _key(d: dict[str, Any]) -> str:
    if d.get("doi"):
        return "doi:" + d["doi"].lower()
    if d.get("arxiv_id"):
        return "arxiv:" + d["arxiv_id"].split("v")[0]
    return "title:" + matching.norm(d.get("title") or "")


def _same_title(a: str, b: str) -> bool:
    """Whether an index hit is the landmark that was asked for, not a neighbour."""
    na, nb = matching.norm(a), matching.norm(b)
    if not na or not nb:
        return False
    if na == nb or na in nb or nb in na:
        return True
    ta, tb = matching.tokens(a), matching.tokens(b)
    return bool(ta and tb) and len(ta & tb) / len(ta | tb) >= 0.6


def _plan(idea: str) -> tuple[list[str], list[str], str]:
    """(queries, landmark titles, model). Falls back to the idea itself."""
    spec = prompts.REGISTRY["precapture_plan"]
    try:
        data, res = llm.complete_json(spec.render(idea=idea), system=spec.system, task=spec.task,
                                      temperature=spec.temperature, max_tokens=spec.max_tokens)
    except llm.LLMError:
        return [idea[:200]], [], ""
    queries = [str(q).strip() for q in data.get("queries") or [] if str(q).strip()][:MAX_QUERIES]
    landmarks = [str((m or {}).get("title") or "").strip() if isinstance(m, dict) else str(m).strip()
                 for m in data.get("landmarks") or []]
    return queries or [idea[:200]], [t for t in landmarks if t][:MAX_LANDMARKS], res.model


def _gather(queries: list[str], landmarks: list[str]) -> list[dict[str, Any]]:
    """Every candidate the indexes return, deduplicated, landmarks first.

    Two OpenAlex passes per query: by relevance, and by relevance inside the
    recent window, because a relevance sort alone buries last month's preprint
    under the established work. The classics come from the landmark lookups.
    There is no citation-sorted pass on purpose: OpenAlex's search matches
    loosely, and sorting a loose match by citations returns AlphaFold and Adam
    for any query at all. "Popular" is decided by citations *among* the
    relevant hits instead. One arXiv pass catches what OpenAlex has not
    indexed yet.
    """
    since = date(date.today().year - RECENT_YEARS, 1, 1).isoformat()
    calls: list[tuple[str, Any]] = []
    for t in landmarks:
        calls.append(("landmark:" + t, lambda t=t: [h for h in metadata.search_openalex(t, 3)
                                                     if _same_title(h["title"], t)][:1]))
    for q in queries:
        calls.append(("q", lambda q=q: metadata.search_openalex(q, 15)))
        calls.append(("q", lambda q=q: metadata.search_openalex(q, 8, since=since)))
    # arXiv asks for one request every few seconds, so it gets the best query only.
    calls.append(("q", lambda: metadata.search_arxiv(queries[0], 8)))

    def run(fn):
        try:
            return fn()
        except Exception:
            return []  # one index timing out must not sink the whole list

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(run, [fn for _tag, fn in calls]))

    seen: dict[str, dict[str, Any]] = {}
    for (tag, _fn), hits in zip(calls, results):
        for h in hits:
            if not h.get("title"):
                continue
            k = _key(h)
            if k in seen:
                # The same paper from arXiv and OpenAlex: keep whichever
                # knows its citation count, and its abstract if one lacks it.
                prev = seen[k]
                prev["citation_count"] = max(prev.get("citation_count") or 0, h.get("citation_count") or 0)
                prev["abstract"] = prev.get("abstract") or h.get("abstract") or ""
                prev["arxiv_id"] = prev.get("arxiv_id") or h.get("arxiv_id") or ""
                prev["landmark"] = prev.get("landmark") or tag.startswith("landmark:")
                continue
            seen[k] = {**h, "landmark": tag.startswith("landmark:")}
    return list(seen.values())[:MAX_CANDIDATES]


def _candidates_block(cands: list[dict[str, Any]]) -> str:
    lines = []
    for i, c in enumerate(cands):
        abstract = (c.get("abstract") or "").replace("\n", " ")[:ABSTRACT_CHARS]
        lines.append(f"[{i}] {c['title']} ({c.get('year') or 'n.d.'}) · {c.get('venue') or '—'} · "
                     f"{c.get('citation_count') or 0} citations — {abstract}")
    return "\n".join(lines)


def _pick(idea: str, cands: list[dict[str, Any]]) -> tuple[dict[str, list[tuple[int, str]]], str, str]:
    """({bucket: [(index, why)]}, reading, model)."""
    this_year = date.today().year
    spec = prompts.REGISTRY["precapture_pick"]
    prompt = spec.render(idea=idea, candidates=_candidates_block(cands), year=this_year,
                         recent_from=this_year - RECENT_YEARS)
    try:
        data, res = llm.complete_json(prompt, system=spec.system, task=spec.task,
                                      temperature=spec.temperature, max_tokens=spec.max_tokens)
    except llm.LLMError:
        return _pick_without_model(cands), "", ""

    used: set[int] = set()
    out: dict[str, list[tuple[int, str]]] = {b: [] for b in BUCKETS}
    for b in BUCKETS:
        for item in data.get(b) or []:
            if not isinstance(item, dict):
                continue
            try:
                n = int(item.get("n"))
            except (TypeError, ValueError):
                continue
            if not 0 <= n < len(cands) or n in used:
                continue
            year = cands[n].get("year")
            if b == "recent" and year and year < this_year - RECENT_YEARS:
                continue  # the one rule a model's sense of "recent" gets wrong
            used.add(n)
            out[b].append((n, str(item.get("why") or "").strip()))
    return out, str(data.get("reading") or "").strip(), res.model


def _pick_without_model(cands: list[dict[str, Any]]) -> dict[str, list[tuple[int, str]]]:
    """Piles by the numbers alone, for when no model answers.

    Rougher — relevance is only whatever the index ranked — but a list sorted
    by citations and date is still a better start than an empty project.
    """
    this_year = date.today().year
    cites = lambda i: cands[i].get("citation_count") or 0  # noqa: E731
    idx = list(range(len(cands)))
    recent = [i for i in idx if (cands[i].get("year") or 0) >= this_year - RECENT_YEARS]
    recent = sorted(recent, key=cites, reverse=True)[:5]
    rest = sorted((i for i in idx if i not in recent), key=cites, reverse=True)
    key = [i for i in rest if cands[i].get("landmark")][:5] or rest[:3]
    popular = [i for i in rest if i not in key][:5]
    return {"key": [(i, "") for i in key], "recent": [(i, "") for i in recent],
            "popular": [(i, "") for i in popular]}


def run(db: Session, idea: str, *, project_id: str = "") -> dict[str, Any]:
    idea = (idea or "").strip()
    with usage.track(project_id, task="precapture"):
        queries, landmarks, plan_model = _plan(idea)
        cands = _gather(queries, landmarks)
        if not cands:
            return {"queries": queries, "reading": "", "model": plan_model, "candidates": 0,
                    **{b: [] for b in BUCKETS}}
        picks, reading, pick_model = _pick(idea, cands)

    seen_before = impressions.lookup(db)

    def row(i: int, why: str) -> dict[str, Any]:
        c = cands[i]
        dup = ingest.find_duplicate(db, c)
        return {
            "ref": _ref(c), "title": c["title"], "authors": (c.get("authors") or [])[:6],
            "year": c.get("year"), "venue": c.get("venue") or "",
            "citation_count": c.get("citation_count") or 0,
            "abstract": (c.get("abstract") or "")[:600], "url": c.get("url") or "",
            "why": why, "in_library": dup.id if dup else "",
            "seen": None if dup else impressions.as_seen(seen_before(c)),
        }

    out = {b: [row(i, why) for i, why in picks[b]] for b in BUCKETS}
    impressions.record(db, [cands[i] for b in BUCKETS for i, _ in picks[b]], source="precapture",
                       project_id=project_id)
    return {
        "queries": queries,
        "reading": reading,
        "model": pick_model or plan_model,
        "candidates": len(cands),
        **out,
    }
