"""What's new: the last few months of work on a project's topic that is worth
knowing about.

"Find papers" builds a starting reading list — the classics as much as the
frontier. This answers a different question, the one you ask a project that
is already under way: *what has the field done lately?* So it only looks at
the window you name (6 or 12 months), and only keeps a paper if one of three
outside signals says it is worth your attention:

    venue      published at a top AI/ML conference or journal
    lab        at least one author is at a top industry or academic lab
    cited      already 50+ citations — fast, for work this new

Every one of those is read off OpenAlex's own record; none is the model's
opinion. The model plans the searches and screens the survivors for
relevance — OpenAlex's text search matches loosely, and a fresh NeurIPS paper
on the wrong topic is still the wrong paper — but it never adds one.
"""

from __future__ import annotations

import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, Project, ProjectPaper
from . import impressions, ingest, llm, metadata, precapture, prompts, usage

MIN_CITATIONS = 50
PER_QUERY = 50
MAX_SCREEN = 60
ABSTRACT_CHARS = 260

# Matched against OpenAlex's venue name, which spells conferences out in full
# ("Advances in Neural Information Processing Systems") as often as not.
TOP_VENUES = [
    ("NeurIPS", r"neurips|neural information processing systems"),
    ("ICML", r"\bicml\b|international conference on machine learning"),
    ("ICLR", r"\biclr\b|learning representations"),
    ("ACL", r"\bacl\b|association for computational linguistics"),
    ("EMNLP", r"emnlp|empirical methods in natural language"),
    ("NAACL", r"naacl|north american chapter"),
    ("CVPR", r"\bcvpr\b|computer vision and pattern recognition"),
    ("ICCV", r"\biccv\b|international conference on computer vision"),
    ("ECCV", r"\beccv\b|european conference on computer vision"),
    ("AAAI", r"\baaai\b"),
    ("IJCAI", r"\bijcai\b|international joint conference on artificial intelligence"),
    ("KDD", r"\bkdd\b|knowledge discovery and data mining"),
    ("COLM", r"\bcolm\b|conference on language modeling"),
    ("TMLR", r"\btmlr\b|transactions on machine learning research"),
    ("JMLR", r"\bjmlr\b|journal of machine learning research"),
    ("CoRL", r"\bcorl\b|conference on robot learning"),
    ("RSS", r"robotics: science and systems"),
    ("SIGIR", r"\bsigir\b"),
    ("WWW", r"the web conference|world wide web conference"),
    ("Nature", r"^nature$|^nature machine intelligence$"),
    ("Science", r"^science$"),
]

# Matched against each author's institution names. Short, recognisable labels
# are what the reader sees; the patterns cover how OpenAlex spells them.
TOP_LABS = [
    ("OpenAI", r"\bopenai\b"),
    ("Google DeepMind", r"deepmind"),
    ("Google", r"\bgoogle\b"),
    ("Anthropic", r"anthropic"),
    ("Meta", r"\bmeta\b|facebook"),
    ("Microsoft", r"microsoft"),
    ("NVIDIA", r"nvidia"),
    ("Apple", r"\bapple\b"),
    ("Amazon", r"\bamazon\b"),
    ("IBM", r"\bibm\b"),
    ("Alibaba", r"alibaba"),
    ("ByteDance", r"bytedance"),
    ("Tencent", r"tencent"),
    ("DeepSeek", r"deepseek"),
    ("Baidu", r"\bbaidu\b"),
    ("Huawei", r"huawei"),
    ("Mistral", r"mistral"),
    ("Hugging Face", r"hugging ?face"),
    ("Salesforce", r"salesforce"),
    ("AI2", r"allen institute"),
    ("Shanghai AI Lab", r"shanghai (artificial intelligence|ai) lab"),
    ("Stanford", r"stanford"),
    ("MIT", r"massachusetts institute of technology"),
    ("Berkeley", r"berkeley"),
    ("CMU", r"carnegie mellon"),
    ("Princeton", r"princeton"),
    ("UW", r"university of washington"),
    ("Harvard", r"harvard"),
    ("NYU", r"new york university"),
    ("Mila", r"\bmila\b|montreal institute for learning"),
    ("Toronto", r"university of toronto|vector institute"),
    ("Oxford", r"university of oxford"),
    ("Cambridge", r"university of cambridge"),
    ("ETH Zurich", r"eth zurich|eth zürich|swiss federal institute of technology"),
    ("Tsinghua", r"tsinghua"),
    ("Peking U", r"peking university"),
    ("KAIST", r"\bkaist\b|korea advanced institute"),
]

_VENUES = [(label, re.compile(p, re.I)) for label, p in TOP_VENUES]
_LABS = [(label, re.compile(p, re.I)) for label, p in TOP_LABS]


def top_venue(venue: str) -> str:
    for label, rx in _VENUES:
        if venue and rx.search(venue):
            return label
    return ""


def top_labs(institutions: list[str]) -> list[str]:
    found: list[str] = []
    for label, rx in _LABS:
        if any(rx.search(i) for i in institutions) and label not in found:
            found.append(label)
    # "Google" is implied by "Google DeepMind"; saying both is noise.
    if "Google DeepMind" in found and "Google" in found:
        found.remove("Google")
    return found


def signals(c: dict[str, Any]) -> dict[str, Any]:
    """The three reasons a paper may pass, read off its own record."""
    return {
        "venue": top_venue(c.get("venue") or ""),
        "labs": top_labs((c.get("meta") or {}).get("institutions") or []),
        "cited": (c.get("citation_count") or 0) >= MIN_CITATIONS,
    }


def passes(sig: dict[str, Any]) -> bool:
    return bool(sig["venue"] or sig["labs"] or sig["cited"])


def _age_days(c: dict[str, Any]) -> float | None:
    raw = (c.get("meta") or {}).get("publication_date") or ""
    try:
        return max(0.0, (date.today() - date.fromisoformat(raw[:10])).days)
    except ValueError:
        return None


def score(c: dict[str, Any], sig: dict[str, Any], window_days: float) -> dict[str, float]:
    """How much attention a paper has earned, and from what.

    Four parts, so the list can say *why* a paper sits where it does:
      venue    +3 for a top conference or journal
      labs     +2 for a top lab, +0.5 for each more, at most +3
      cited    log-scaled: 50 citations ≈ 2.6, 500 ≈ 4, capped at 4.5
      recent   up to +2, falling to 0 at the far edge of the window
    Citations are log-scaled because they compound: a paper at 2,000 is not
    forty times as worth your time as one at 50, it is a little more.
    """
    venue = 3.0 if sig["venue"] else 0.0
    labs = min(3.0, 2.0 + 0.5 * (len(sig["labs"]) - 1)) if sig["labs"] else 0.0
    cited = min(4.5, 1.5 * math.log10(1 + (c.get("citation_count") or 0)))
    age = _age_days(c)
    recent = 2.0 * max(0.0, 1 - age / window_days) if age is not None else 0.0
    parts = {"venue": venue, "labs": labs, "cited": cited, "recent": recent}
    return {**{k: round(v, 2) for k, v in parts.items()}, "total": round(sum(parts.values()), 2)}


def topic_of(db: Session, project_id: str) -> str:
    """What the project is about, in words a search can use.

    The description when there is one. A project with no description still has
    a name and papers, and a handful of their titles says more about the topic
    than the name alone.
    """
    p = db.get(Project, project_id)
    if not p:
        return ""
    parts = [p.name]
    if (p.description or "").strip():
        parts.append(p.description.strip())
    else:
        titles = db.scalars(
            select(Paper.title).join(ProjectPaper, ProjectPaper.paper_id == Paper.id)
            .where(ProjectPaper.project_id == project_id).limit(6)
        ).all()
        if titles:
            parts.append("Papers already in it: " + "; ".join(t for t in titles if t))
    return "\n".join(parts)


def _gather(queries: list[str], since: str) -> list[dict[str, Any]]:
    def run(q: str) -> list[dict[str, Any]]:
        try:
            return metadata.search_openalex(q, PER_QUERY, since=since)
        except Exception:
            return []  # one query timing out must not sink the rest

    with ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(run, queries))

    out: list[dict[str, Any]] = []
    # Interleave the queries' rankings so each query's best hits come first,
    # rather than the whole of the first query before any of the second.
    for rank in range(PER_QUERY):
        for hits in results:
            if rank < len(hits) and hits[rank].get("title"):
                _merge_into(out, hits[rank])
    return out


def _merge_into(out: list[dict[str, Any]], h: dict[str, Any]) -> None:
    """Add a hit, or fold it into the same paper already there.

    The same work comes back twice more often than not — the arXiv preprint and
    the conference version, under different DOIs. One row, carrying the best of
    both: the venue that counts, the higher citation count, every institution.
    """
    doi, arxiv, _ = ingest.identity(h)
    for prev in out:
        pdoi, parxiv, _ = ingest.identity(prev)
        if (doi and doi == pdoi) or (arxiv and arxiv == parxiv) or ingest.same_title(prev["title"], h["title"]):
            if top_venue(h.get("venue") or "") and not top_venue(prev.get("venue") or ""):
                prev["venue"] = h["venue"]
            prev["citation_count"] = max(prev.get("citation_count") or 0, h.get("citation_count") or 0)
            prev["abstract"] = prev.get("abstract") or h.get("abstract") or ""
            prev["arxiv_id"] = prev.get("arxiv_id") or h.get("arxiv_id") or arxiv
            pm, hm = prev.setdefault("meta", {}), h.get("meta") or {}
            pm["institutions"] = list(dict.fromkeys((pm.get("institutions") or []) + (hm.get("institutions") or [])))
            pm["publication_date"] = min(filter(None, [pm.get("publication_date"), hm.get("publication_date")]),
                                         default="")
            return
    out.append(h)


def _screen(topic: str, cands: list[dict[str, Any]]) -> tuple[list[tuple[int, str]], str]:
    """[(index, why)] for the candidates on topic, best first; and the model."""
    lines = []
    for i, c in enumerate(cands):
        abstract = (c.get("abstract") or "").replace("\n", " ")[:ABSTRACT_CHARS]
        lines.append(f"[{i}] {c['title']} · {c.get('venue') or '—'} — {abstract}")
    spec = prompts.REGISTRY["whatsnew_screen"]
    try:
        data, res = llm.complete_json(spec.render(topic=topic, candidates="\n".join(lines)),
                                      system=spec.system, task=spec.task,
                                      temperature=spec.temperature, max_tokens=spec.max_tokens)
    except llm.LLMError:
        return [(i, "") for i in range(len(cands))], ""
    out: list[tuple[int, str]] = []
    used: set[int] = set()
    for item in data.get("keep") or []:
        if not isinstance(item, dict):
            continue
        try:
            n = int(item.get("n"))
        except (TypeError, ValueError):
            continue
        if 0 <= n < len(cands) and n not in used:
            used.add(n)
            out.append((n, str(item.get("why") or "").strip()))
    return out, res.model


def run(db: Session, project_id: str, *, months: int = 6) -> dict[str, Any]:
    months = 12 if months >= 12 else 6
    topic = topic_of(db, project_id)
    if not topic:
        return {"papers": [], "queries": [], "months": months, "candidates": 0, "qualified": 0, "model": ""}
    window = round(months * 30.5)
    since = (date.today() - timedelta(days=window)).isoformat()

    with usage.track(project_id, task="whatsnew"):
        queries, _landmarks, plan_model = precapture._plan(topic)
        cands = _gather(queries, since)
        qualified = [(c, signals(c)) for c in cands]
        qualified = [(c, s) for c, s in qualified if passes(s)][:MAX_SCREEN]
        kept, screen_model = _screen(topic, [c for c, _ in qualified]) if qualified else ([], "")

    in_project = set(db.scalars(select(ProjectPaper.paper_id).where(ProjectPaper.project_id == project_id)).all())
    # Read before this list is recorded: "seen" means seen on an earlier run.
    seen_before = impressions.lookup(db)

    def row(c: dict[str, Any], sig: dict[str, Any], why: str) -> dict[str, Any]:
        dup = ingest.find_duplicate(db, c)
        return {
            "ref": precapture._ref(c), "title": c["title"], "authors": (c.get("authors") or [])[:6],
            "year": c.get("year"), "date": (c.get("meta") or {}).get("publication_date") or "",
            "venue": c.get("venue") or "", "citation_count": c.get("citation_count") or 0,
            "abstract": (c.get("abstract") or "")[:600], "url": c.get("url") or "",
            "why": why, "in_library": dup.id if dup else "",
            "in_project": bool(dup and dup.id in in_project),
            "seen": None if dup else impressions.as_seen(seen_before(c)),
            "top_venue": sig["venue"], "labs": sig["labs"], "cited": sig["cited"],
            "score": score(c, sig, window),
        }

    papers = [row(*qualified[i], why) for i, why in kept]
    papers.sort(key=lambda p: p["score"]["total"], reverse=True)
    impressions.record(db, [qualified[i][0] for i, _ in kept], source="whatsnew", project_id=project_id)
    return {
        "papers": papers,
        "queries": queries,
        "months": months,
        "since": since,
        "candidates": len(cands),
        "qualified": len(qualified),
        "model": screen_model or plan_model,
    }
