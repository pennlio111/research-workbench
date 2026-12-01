"""Core concepts: the few general ideas a paper rests on, in one shared vocabulary.

Why this exists. The concept map used to be drawn from the concepts each
paper's guided read named, matched by name. Every read names its ideas in that
paper's own words, so across a project of 25 papers not one of 118 concepts
turned up twice, and the "map" was the papers again, drawn as blobs. The papers
are connected — by the ideas underneath them — but nothing said which of their
words meant the same idea.

So each paper gets 3–5 *core concepts*: general, reusable ideas (adopted,
extended or invented by it) that connect its motivation, hypothesis, problem
formulation, method and results. They are named from one vocabulary shared by
the whole library: the model is shown the names already in use and must reuse
one when the paper means the same idea. A consolidation pass then merges the
entries that still turned out to be one idea under two names. Concepts you mark
yourself (◆) are matched into the same vocabulary.

The map: concepts are nodes, two concepts are tied by the papers that rest on
both, and threads are the communities of that graph.
"""

from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Analysis, Annotation, CoreConcept, Paper, utcnow
from . import ingest, structure
from .llm import LLMError, complete_json

ROLES = ("invented", "extended", "adopted")
PARTS = ("motivation", "hypothesis", "problem", "method", "result")
#: How many papers are read at once. Each batch sees the vocabulary as the
#: batches before it left it; a name two papers coin in the same batch is
#: merged by the consolidation pass.
BATCH = 4

_STOP = {"a", "an", "the", "of", "for", "to", "in", "on", "and", "via", "with", "based", "using", "approach",
         "method", "framework", "technique"}


def key_of(name: str) -> str:
    words = re.sub(r"[^a-z0-9 ]+", " ", (name or "").lower().replace("-", " ")).split()
    keep = [w[:-1] if len(w) > 4 and w.endswith("s") and not w.endswith("ss") else w for w in words if w not in _STOP]
    return " ".join(keep or words)


# --------------------------------------------------------------------------
# the vocabulary
# --------------------------------------------------------------------------


def vocabulary(db: Session) -> list[CoreConcept]:
    return list(db.scalars(select(CoreConcept).order_by(CoreConcept.created_at)).all())


def find(db: Session, name: str, vocab: list[CoreConcept] | None = None) -> CoreConcept | None:
    """The entry this name already is, by its key or one of its aliases."""
    k = key_of(name)
    if not k:
        return None
    for c in vocab if vocab is not None else vocabulary(db):
        if c.key == k or k in (c.aliases or []):
            return c
    return None


# --------------------------------------------------------------------------
# citing a concept in your own words
# --------------------------------------------------------------------------

#: A concept cited in a comment or note: `[@credit assignment](#/concepts?c=cc_…)`,
#: written by the @ picker. By id, so a rename or a merge does not lose it.
CITE = re.compile(r"\]\(#/concepts\?c=([A-Za-z0-9_:%.-]+)\)")


def cited(text: str) -> list[str]:
    """The concept ids a piece of your writing cites, in order, once each."""
    return list(dict.fromkeys(m.group(1) for m in CITE.finditer(text or "")))


def cite_link(c: CoreConcept) -> str:
    return f"[@{c.name}](#/concepts?c={c.id})"


def ensure(db: Session, name: str, gist: str = "") -> tuple[CoreConcept, bool]:
    """The entry for this name — the existing one when the name (or an alias)
    is already in the vocabulary, else a new concept of yours. (entry, made)"""
    name = " ".join((name or "").replace("_", " ").split())[:80]
    if not key_of(name):
        raise ValueError("a concept needs a name")
    hit = find(db, name)
    if hit is not None:
        return hit, False
    c = CoreConcept(key=key_of(name), name=name, gist=gist[:300], origin="mine")
    db.add(c)
    db.flush()
    return c, True


def search(db: Session, q: str, limit: int = 8) -> list[dict[str, Any]]:
    """Concepts whose name or an alias holds every word typed, most used first;
    with nothing typed, the most used."""
    words = key_of(q.replace("-", " ").replace("_", " ")).split()
    n = uses(db)
    out = []
    for c in vocabulary(db):
        hay = " ".join([key_of(c.name), *(c.aliases or [])])
        if words and not all(w in hay for w in words):
            continue
        exact = bool(words) and key_of(c.name) == " ".join(words)
        out.append((not exact, not key_of(c.name).startswith(words[0]) if words else False, -n.get(c.id, 0), c.name, c))
    out.sort(key=lambda t: t[:4])
    return [{**t[4].to_dict(), "papers": n.get(t[4].id, 0)} for t in out[:limit]]


def similar(db: Session, concept_id: str, limit: int = 4) -> list[dict[str, Any]]:
    """Other entries whose names look like this one's — the "about the same
    thing" a new concept of yours is likeliest to be."""
    c = db.get(CoreConcept, concept_id)
    if c is None:
        return []
    mine = _grams(c.name)
    out = []
    for o in vocabulary(db):
        if o.id == c.id or not mine:
            continue
        g = _grams(o.name)
        if not g:
            continue
        sim = len(mine & g) / math.sqrt(len(mine) * len(g))
        if sim >= 0.4:
            out.append((sim, o))
    return [{**o.to_dict(), "score": round(s, 2)} for s, o in sorted(out, key=lambda t: -t[0])[:limit]]


def related(db: Session, concept_id: str, *, project_id: str = "", exclude_mark: str = "",
            exclude_thought: str = "") -> dict[str, Any]:
    """Everything about a concept you are citing: the papers resting on it (by
    the AI read or your marks), your comments and notes on it, and entries
    with a similar name."""
    c = db.get(CoreConcept, concept_id)
    if c is None:
        return {"concept": None, "papers": [], "comments": [], "notes": [], "similar": []}
    papers = []
    for p in db.scalars(select(Paper)).all():
        for it in core_of(p):
            if it["concept_id"] == c.id:
                papers.append({"paper_id": p.id, "title": p.title, "year": p.year, "role": it.get("role", ""),
                               "page": it.get("page") or 0})
                break
    t = takes(db, c.id, project_id)
    on = {x["paper_id"] for x in papers}
    for cm in t["comments"]:
        if cm["paper_id"] not in on:
            on.add(cm["paper_id"])
            papers.append({"paper_id": cm["paper_id"], "title": cm["title"], "year": None, "role": "mine",
                           "page": cm["page"]})
    return {
        "concept": {**c.to_dict(), "papers": len(papers)},
        "papers": papers[:12],
        "comments": [x for x in t["comments"] if x["mark_id"] != exclude_mark][:8],
        "notes": [x for x in t["notes"] if x["thought_id"] != exclude_thought][:8],
        "similar": similar(db, c.id),
    }


def _vocab_lines(vocab: list[CoreConcept], uses: Counter) -> str:
    # Most-used first: those are the ones a new paper is likeliest to mean.
    ranked = sorted(vocab, key=lambda c: (-uses.get(c.id, 0), c.name))
    return "\n".join(f"{c.id} | {c.name} — {(c.gist or '')[:90]}" for c in ranked[:600])


def uses(db: Session) -> Counter:
    n: Counter = Counter()
    for p in db.scalars(select(Paper)).all():
        for it in core_of(p):
            n[it["concept_id"]] += 1
    return n


def core_of(paper: Paper) -> list[dict[str, Any]]:
    return [it for it in ((paper.meta or {}).get("core") or {}).get("items") or [] if isinstance(it, dict) and it.get("concept_id")]


def needs_core(paper: Paper) -> bool:
    """Whether this paper is still to be read for its core concepts. Once per
    paper: one that was tried and came back with nothing is not asked again
    on its own (only when you ask for the project again)."""
    m = paper.meta or {}
    return (not core_of(paper) and not m.get("core_tried")
            and bool(paper.abstract or paper.fulltext or m.get("guide")))


# --------------------------------------------------------------------------
# reading one paper
# --------------------------------------------------------------------------

SYSTEM = (
    "You identify the core concepts a research paper rests on, for a researcher's concept map of their whole "
    "library. A core concept is a general, reusable idea — the kind another paper could also adopt or build on — "
    "not this paper's brand name for its system. Good: 'verifiable reward', 'self-play curriculum', "
    "'group-relative advantage', 'test-time compute scaling', 'prompt evolution'. Bad: 'FooNet', "
    "'our proposed pipeline', 'experiments on MATH'. Name each in 1–4 lowercase words. "
    "Pick the 3 to 5 concepts that together connect the paper's motivation, hypothesis, problem formulation, "
    "method and results. "
    "A VOCABULARY of concepts already in the library is given: when the paper uses one of those ideas, even under "
    "another name, you MUST reuse its id instead of coining a new name. Coin a new concept only for an idea that is "
    "genuinely not in the vocabulary. "
    "For each concept say its role here: 'invented' (this paper introduces it), 'extended' (builds a new variant "
    "of an existing idea), or 'adopted' (uses it as is). Reply with JSON only."
)

FORMAT = """Reply as JSON:
{"concepts": [
  {"id": "<vocabulary id, or null if new>",
   "name": "<general name, 1-4 lowercase words — the vocabulary's name when reusing>",
   "gist": "<one sentence: the idea in general terms, not this paper's results>",
   "role": "invented | extended | adopted",
   "parts": ["motivation" | "hypothesis" | "problem" | "method" | "result", ...],
   "here": "<one short phrase: how this paper uses it>",
   "page": <1-based page where it is clearest, or 0>}
]}
3 to 5 concepts, most central first."""


def _paper_brief(db: Session, paper: Paper) -> str:
    analysis = db.scalar(select(Analysis).where(Analysis.paper_id == paper.id))
    parts = structure.parts_of(paper, analysis)
    lines = [f"Title: {paper.title}", f"Year: {paper.year or 'unknown'}"]
    if paper.abstract:
        lines.append(f"Abstract: {' '.join(paper.abstract.split())[:1800]}")
    for p in parts:
        text = " ".join([p["headline"], *p["points"]]).strip()
        if text:
            lines.append(f"{p['label']}: {text[:500]}")
    if len(lines) <= 3 and paper.fulltext:
        lines.append(f"Text (opening): {' '.join(paper.fulltext.split())[:6000]}")
    mine = sorted({t[8:] for a in db.scalars(select(Annotation).where(Annotation.paper_id == paper.id)).all()
                   for t in (a.tags or []) if isinstance(t, str) and t.startswith("concept:")})
    if mine:
        lines.append("The researcher marked these concepts in it (include them when they are core): " + "; ".join(mine))
    return "\n".join(lines)


def _ask(brief: str, vocab_text: str, provider: str | None, model: str | None) -> tuple[list[dict], str]:
    prompt = (f"VOCABULARY (id | name — gist):\n{vocab_text or '(empty — this is the first paper)'}\n\n"
              f"PAPER:\n{brief}\n\n{FORMAT}")
    data, res = complete_json(prompt, system=SYSTEM, provider=provider, model=model, task="analyze",
                              temperature=0.1, max_tokens=1500)
    items = data.get("concepts") if isinstance(data, dict) else None
    return [x for x in (items or []) if isinstance(x, dict) and (x.get("name") or x.get("id"))][:5], res.model


def _apply(db: Session, paper: Paper, items: list[dict], model: str) -> list[dict]:
    """Resolve each named concept into the vocabulary and keep them on the paper."""
    vocab = vocabulary(db)
    by_id = {c.id: c for c in vocab}
    out: list[dict] = []
    for it in items:
        name = " ".join(str(it.get("name") or "").split())[:80]
        c = by_id.get(str(it.get("id") or "")) or (find(db, name, vocab) if name else None)
        if c is None:
            if not name:
                continue
            c = CoreConcept(key=key_of(name), name=name.lower(), gist=str(it.get("gist") or "")[:400], aliases=[])
            db.add(c)
            db.flush()
            vocab.append(c)
            by_id[c.id] = c
        elif name and key_of(name) != c.key and key_of(name) not in (c.aliases or []):
            c.aliases = [*(c.aliases or []), key_of(name)][:20]
        if any(o["concept_id"] == c.id for o in out):
            continue
        role = str(it.get("role") or "").lower()
        out.append({
            "concept_id": c.id,
            "role": role if role in ROLES else "adopted",
            "parts": [p for p in (it.get("parts") or []) if p in PARTS][:5],
            "here": str(it.get("here") or "")[:200],
            "page": int(it.get("page") or 0) if str(it.get("page") or "0").isdigit() else 0,
        })
    meta = dict(paper.meta or {})
    meta["core"] = {"at": utcnow(), "model": model, "items": out}
    paper.meta = meta
    return out


def read_paper(db: Session, paper: Paper, *, provider: str | None = None, model: str | None = None) -> list[dict]:
    vocab = vocabulary(db)
    items, used = _ask(_paper_brief(db, paper), _vocab_lines(vocab, uses(db)), provider, model)
    out = _apply(db, paper, items, used)
    db.commit()
    return out


# --------------------------------------------------------------------------
# a run over a project or the library
# --------------------------------------------------------------------------


def run(db: Session, project_id: str = "", *, again: bool = False, provider: str | None = None,
        model: str | None = None, progress=None) -> dict[str, Any]:
    papers = ingest.project_papers(db, project_id or None)
    todo = [p for p in papers if (again and (p.abstract or p.fulltext or (p.meta or {}).get("guide")))
            or needs_core(p)]
    done = failed = 0
    for i in range(0, len(todo), BATCH):
        batch = todo[i:i + BATCH]
        vocab_text = _vocab_lines(vocabulary(db), uses(db))
        briefs = [_paper_brief(db, p) for p in batch]

        def one(brief: str):
            try:
                return _ask(brief, vocab_text, provider, model)
            except (LLMError, ValueError) as e:
                return e

        with ThreadPoolExecutor(max_workers=BATCH) as ex:
            replies = list(ex.map(one, briefs))
        for p, r in zip(batch, replies):
            if isinstance(r, Exception) or not r[0]:
                failed += 1
                # An answer with nothing in it (or none that parses) is an
                # answer: not asked again on its own, so a paper the model
                # cannot place does not cost a call every sweep. A provider
                # that could not be reached is not, and is tried next time.
                if not isinstance(r, LLMError):
                    p.meta = {**(p.meta or {}), "core_tried": utcnow()}
                continue
            _apply(db, p, r[0], r[1])
            done += 1
        db.commit()
        if progress:
            progress(f"{done} of {len(todo)} papers read for their core concepts")
    merged = consolidate(db, provider=provider, model=model) if done else 0
    left = len(vocabulary(db))
    return {"detail": (f"{done} paper{'' if done == 1 else 's'} read for core concepts"
                       + (f", {failed} failed" if failed else "")
                       + (f"; {merged} duplicate concept{'' if merged == 1 else 's'} merged" if merged else "")
                       + f" · {left} concepts in the library"),
            "read": done, "failed": failed, "merged": merged}


# --------------------------------------------------------------------------
# consolidation: one idea under two names becomes one entry
# --------------------------------------------------------------------------

MERGE_SYSTEM = (
    "You tidy a research library's shared vocabulary of concepts. Find entries that are the SAME idea under "
    "different names (synonyms, abbreviations, singular/plural, a name and its obvious paraphrase). Do not merge "
    "ideas that are merely related, or a general idea with a specific variant of it. Reply with JSON only: "
    '{"same": [["<id to keep>", "<id>", ...], ...]} — the first id in each group is the best general name.'
)


def consolidate(db: Session, *, provider: str | None = None, model: str | None = None) -> int:
    vocab = vocabulary(db)
    if len(vocab) < 2:
        return 0
    text = "\n".join(f"{c.id} | {c.name} — {(c.gist or '')[:80]}" for c in sorted(vocab, key=lambda c: c.name))
    try:
        data, _ = complete_json(f"VOCABULARY:\n{text}", system=MERGE_SYSTEM, provider=provider, model=model,
                                task="analyze", temperature=0.0, max_tokens=3000)
    except (LLMError, ValueError):
        return 0
    merged = 0
    for group in (data.get("same") or []) if isinstance(data, dict) else []:
        ids = [g for g in group if isinstance(g, str)] if isinstance(group, list) else []
        if len(ids) >= 2:
            merged += merge(db, ids[0], ids[1:])
    db.commit()
    return merged


def merge(db: Session, keep_id: str, drop_ids: list[str]) -> int:
    """Fold entries into one: their names become aliases and every paper that
    rested on them rests on the one kept."""
    keep = db.get(CoreConcept, keep_id)
    drops = [d for d in (db.get(CoreConcept, i) for i in drop_ids if i != keep_id) if d is not None]
    if keep is None or not drops:
        return 0
    aliases = list(keep.aliases or [])
    for d in drops:
        aliases += [d.key, *(d.aliases or [])]
    keep.aliases = [a for a in dict.fromkeys(aliases) if a != keep.key][:40]
    gone = {d.id for d in drops}
    for p in db.scalars(select(Paper)).all():
        items = core_of(p)
        if not any(it["concept_id"] in gone for it in items):
            continue
        out: list[dict] = []
        for it in items:
            it = {**it, "concept_id": keep.id} if it["concept_id"] in gone else it
            if not any(o["concept_id"] == it["concept_id"] for o in out):
                out.append(it)
        meta = dict(p.meta or {})
        meta["core"] = {**(meta.get("core") or {}), "items": out}
        p.meta = meta
    # Citations in your own words point at the one kept.
    from ..models import Thought

    def recite(text: str) -> str:
        return CITE.sub(lambda m: f"](#/concepts?c={keep.id})" if m.group(1) in gone else m.group(0), text or "")

    for a in db.scalars(select(Annotation).where(Annotation.comment.like("%#/concepts?c=%"))).all():
        a.comment = recite(a.comment)
    for t in db.scalars(select(Thought).where(Thought.body.like("%#/concepts?c=%"))).all():
        t.body = recite(t.body)
    for d in drops:
        db.delete(d)
    db.flush()
    return len(drops)


# --------------------------------------------------------------------------
# the map
# --------------------------------------------------------------------------


def _threads(nodes: list[str], weight: dict[tuple[str, str], float]) -> list[list[str]]:
    """Communities of the concept graph by greedy modularity (Clauset–Newman–Moore,
    plainly): start with every concept alone and keep joining the two groups
    whose joining raises modularity most, until none does."""
    if not nodes:
        return []
    deg: dict[str, float] = defaultdict(float)
    for (a, b), w in weight.items():
        deg[a] += w
        deg[b] += w
    m2 = sum(deg.values())
    if m2 == 0:
        return [[n] for n in nodes]
    comm = {n: i for i, n in enumerate(nodes)}
    members = {i: {n} for i, n in enumerate(nodes)}
    tot = {i: deg[n] for i, n in enumerate(nodes)}
    while True:
        between: dict[tuple[int, int], float] = defaultdict(float)
        for (a, b), w in weight.items():
            ca, cb = comm[a], comm[b]
            if ca != cb:
                between[(min(ca, cb), max(ca, cb))] += w
        best, pair = 0.0, None
        for (ca, cb), w in between.items():
            dq = 2 * (w / m2 - tot[ca] * tot[cb] / (m2 * m2))
            if dq > best:
                best, pair = dq, (ca, cb)
        if pair is None:
            break
        ca, cb = pair
        for n in members[cb]:
            comm[n] = ca
        members[ca] |= members.pop(cb)
        tot[ca] += tot.pop(cb)
    return sorted((sorted(v) for v in members.values()), key=len, reverse=True)


def graph(db: Session, project_id: str = "") -> dict[str, Any]:
    """The concept map of a project (or the library): shared concepts, the
    papers resting on each, the ties between them, and the threads."""
    papers = ingest.project_papers(db, project_id or None)
    vocab = {c.id: c for c in vocabulary(db)}
    on: dict[str, list[dict]] = defaultdict(list)
    per_paper: dict[str, list[str]] = {}
    read = 0
    for p in papers:
        items = [it for it in core_of(p) if it["concept_id"] in vocab]
        if items:
            read += 1
        ids = []
        for it in items:
            on[it["concept_id"]].append({
                "paper_id": p.id, "title": p.title, "year": p.year, "role": it.get("role", "adopted"),
                "parts": it.get("parts") or [], "here": it.get("here") or "", "page": it.get("page") or 0,
            })
            ids.append(it["concept_id"])
        per_paper[p.id] = ids

    # Your ◆ concepts: matched into the vocabulary when they name an entry,
    # otherwise shown as concepts of your own.
    mine: dict[str, dict] = {}
    pids = {p.id: p for p in papers}
    if pids:
        for a in db.scalars(select(Annotation).where(Annotation.paper_id.in_(list(pids)))).all():
            # A ◆ concept mark names one; a comment can also cite one with @.
            named = [("name", t[8:].strip()) for t in (a.tags or []) if isinstance(t, str) and t.startswith("concept:")]
            named += [("id", cid) for cid in cited(a.comment) if cid in vocab]
            for how, name in named:
                if how == "id":
                    hit = vocab[name]
                else:
                    hit = find(db, name, list(vocab.values()))
                cid = hit.id if hit else f"mine:{key_of(name)}"
                p = pids[a.paper_id]
                entry = {"paper_id": p.id, "title": p.title, "year": p.year, "role": "mine", "parts": [],
                         "here": _LINK.sub("]", a.comment or a.quote or "")[:200], "page": a.page + 1, "mark_id": a.id}
                if hit is None:
                    mine.setdefault(cid, {"id": cid, "name": name, "gist": ""})
                if not any(x["paper_id"] == p.id and x.get("mark_id") for x in on[cid]):
                    on[cid].append(entry)
                    if cid not in per_paper.get(p.id, []):
                        per_paper.setdefault(p.id, []).append(cid)

    weight: dict[tuple[str, str], float] = defaultdict(float)
    for ids in per_paper.values():
        ids = sorted(set(ids))
        # A paper with many concepts says less about each pair than one with few.
        w = 1.0 / max(1, len(ids) - 1)
        for i in range(len(ids)):
            for j in range(i + 1, len(ids)):
                weight[(ids[i], ids[j])] += w

    # A note of yours that cites two concepts says they go together — across
    # papers, which is what the map is for.
    from ..models import Thought

    for t in db.scalars(select(Thought).where(Thought.archived == 0, Thought.body.like("%#/concepts?c=%"))).all():
        ids = sorted({cid for cid in cited(t.body) if on.get(cid)})
        for i in range(len(ids)):
            for j in range(i + 1, len(ids)):
                weight[(ids[i], ids[j])] += 0.5

    nodes = [cid for cid in on if on[cid]]
    threads = _threads(nodes, weight)
    count = {cid: len({x["paper_id"] for x in on[cid]}) for cid in nodes}

    def name_of(cid: str) -> str:
        return vocab[cid].name if cid in vocab else mine.get(cid, {}).get("name", cid)

    concepts = []
    for cid in nodes:
        c = vocab.get(cid)
        concepts.append({
            "id": cid, "name": name_of(cid), "gist": (c.gist if c else ""), "aliases": (c.aliases if c else []),
            "mine": cid.startswith("mine:") or any(x["role"] == "mine" for x in on[cid]),
            "count": count[cid], "papers": sorted(on[cid], key=lambda x: (x["year"] or 9999, x["title"])),
        })
    shared = sum(1 for cid in nodes if count[cid] > 1)
    out_threads = []
    for i, members in enumerate(threads):
        top = sorted(members, key=lambda c: -count[c])
        papers_in = {x["paper_id"] for c in members for x in on[c]}
        out_threads.append({
            "id": i, "name": " · ".join(name_of(c) for c in top[:2]),
            "members": top, "papers": len(papers_in),
        })
    ties = [{"a": a, "b": b, "w": round(w, 3), "papers": round(w * 1, 3)} for (a, b), w in weight.items()]
    return {
        "concepts": concepts, "threads": out_threads, "ties": ties,
        "papers": len(papers), "read": read, "shared": shared,
    }


def suggest_same(db: Session, limit: int = 30) -> list[dict]:
    """Pairs of entries whose names look alike — for merging by hand."""
    vocab = vocabulary(db)
    grams = {c.id: _grams(c.name) for c in vocab}
    out = []
    for i, a in enumerate(vocab):
        for b in vocab[i + 1:]:
            ga, gb = grams[a.id], grams[b.id]
            if not ga or not gb:
                continue
            sim = len(ga & gb) / math.sqrt(len(ga) * len(gb))
            if sim >= 0.55:
                out.append({"a": a.to_dict(), "b": b.to_dict(), "score": round(sim, 2)})
    return sorted(out, key=lambda x: -x["score"])[:limit]


def _grams(s: str) -> set[str]:
    t = f" {key_of(s)} "
    return {t[i:i + 3] for i in range(len(t) - 2)}


# --------------------------------------------------------------------------
# your takes on a concept
# --------------------------------------------------------------------------

_LINK = re.compile(r"\]\([^)]*\)")
# A take's headline: its first "+" note (good), or an older take's Takeaway.
_REMEMBER = re.compile(r"^\+\s+(.+)$|\*\*(?:Takeaway|Remember):\*\*\s*(.+)", re.I | re.M)


def _says(text: str) -> str:
    return " " + key_of(_LINK.sub("]", text or "")) + " "


def takes(db: Session, concept_id: str, project_id: str = "") -> dict[str, Any]:
    """What you have written that touches a concept, across papers: verdicts on
    the papers resting on it, your margin comments and notebook notes that name
    it (by its name or any alias). Read only — nothing here is placed by hand."""
    from ..models import Anchor, Thought

    c = db.get(CoreConcept, concept_id)
    if c is not None:
        keys = [k for k in dict.fromkeys([c.key, *(c.aliases or [])]) if k]
    elif concept_id.startswith("mine:"):
        keys = [concept_id[5:]]
    else:
        return {"verdicts": [], "comments": [], "notes": []}

    def names_it(text: str) -> bool:
        if concept_id in cited(text):
            return True
        said = _says(text)
        return any(f" {k} " in said for k in keys)

    papers = {p.id: p for p in ingest.project_papers(db, project_id or None)}
    resting = {pid for pid, p in papers.items() if any(it["concept_id"] == concept_id for it in core_of(p))}

    verdicts = []
    if resting:
        rows = db.execute(select(Thought, Anchor.target_id).join(Anchor, Anchor.thought_id == Thought.id)
                          .where(Anchor.target_kind == "paper", Anchor.target_id.in_(list(resting)),
                                 Thought.archived == 0)).all()
        seen = set()
        for t, pid in rows:
            if "verdict" not in (t.tags or []) or t.id in seen:
                continue
            seen.add(t.id)
            m = _REMEMBER.search(t.body or "")
            line = ((m.group(1) or m.group(2)) if m else next((ln for ln in (t.body or "").split("\n")[1:] if ln.strip()), t.title)).strip()
            verdicts.append({"thought_id": t.id, "paper_id": pid, "title": papers[pid].title, "year": papers[pid].year,
                             "line": _LINK.sub("]", line)[:240]})

    comments = []
    if papers:
        for a in db.scalars(select(Annotation).where(Annotation.paper_id.in_(list(papers)), Annotation.origin != "ai",
                                                     Annotation.comment != "")).all():
            if names_it(f"{a.comment} {a.quote}"):
                p = papers[a.paper_id]
                comments.append({"mark_id": a.id, "paper_id": p.id, "title": p.title, "page": a.page + 1,
                                 "text": _LINK.sub("]", a.comment)[:240]})

    notes = []
    stmt = select(Thought).where(Thought.archived == 0)
    if project_id:
        stmt = stmt.where(Thought.seen_in(project_id))
    for t in db.scalars(stmt.order_by(Thought.updated_at.desc()).limit(600)).all():
        if "verdict" in (t.tags or []):
            continue
        if names_it(f"{t.title} {t.body}"):
            notes.append({"thought_id": t.id, "title": t.title or (t.body or "")[:80], "kind": t.kind,
                          "tags": t.tags or [], "snippet": _LINK.sub("]", " ".join((t.body or "").split()))[:200]})
    return {"verdicts": verdicts, "comments": comments[:20], "notes": notes[:12]}
