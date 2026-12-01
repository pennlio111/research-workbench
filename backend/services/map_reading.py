"""What a model makes of the papers map: which papers belong together, and what
each line between two of them stands for.

Nearness is arithmetic (`proximity.build`) and free, but it can only name a
group by its words and a line by its shared vocabulary. A reading says the rest
in a few words: the groups by topic and, separately, by the base method the
papers build on; and for each line, the idea the two share or the one the later
paper developed out of the earlier.

Groups belong to a project and are kept on it. A tie is about two papers
wherever they are filed, so it is kept once and reused by every map they meet
on. The map never waits for either: what has not been read falls back to the
arithmetic.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any

from sklearn.decomposition import TruncatedSVD
from sklearn.preprocessing import normalize
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, PaperTie, Project, utcnow
from . import embed, ingest, llm, prompts, proximity, structure

WAYS = ("topic", "method")
KINDS = ("develops", "shares", "contrasts")
#: Pairs a model is asked about at once, and at most in one reading.
BATCH = 16
MOST = 128
MAX_GROUPS = 9


def _say(v: Any, words: int) -> str:
    """A few words, as a label: no full stop, no quotes, nothing past the limit."""
    t = re.sub(r"\s+", " ", str(v or "")).strip().strip("\"'").rstrip(".;,").strip()
    if t.lower() in {"none", "n/a", "null", "-", "—", "not stated", "unknown"}:
        return ""
    parts = t.split(" ")
    return " ".join(parts[:words]) + ("…" if len(parts) > words else "")


# --- groups, without a model ----------------------------------------------


def _names(members: list[list[str]], papers: list, analyses: dict, otherwise: list[str]) -> list[str]:
    """A name for each group: what it shares that the rest of the map does not.

    No two groups get the same one, and a concept is said once however many
    ways the papers spell it.
    """
    sets = {p.id: proximity.concepts_of(p, analyses.get(p.id)) for p in papers}
    everywhere = Counter(c for s in sets.values() for c in s)
    n = max(1, len(papers))
    out: list[str] = []
    taken: set[str] = set()
    for ids, fallback in zip(members, otherwise):
        inside = Counter(c for i in ids for c in sets[i])
        lift = {c: k / len(ids) - (everywhere[c] - k) / max(1, n - len(ids)) for c, k in inside.items() if k >= 2}
        said: list[str] = []
        for c in sorted(lift, key=lambda c: (-lift[c], -inside[c], c)):
            word = re.sub(r"\s*\([^)]*\)", "", next(sets[i][c] for i in ids if c in sets[i])).strip()
            key = word.lower()
            if lift[c] <= 0.1 or not word or key in taken or any(key in s.lower() or s.lower() in key for s in said):
                continue
            said.append(word)
            taken.add(key)
            if len(said) == 2:
                break
        out.append(", ".join(said) or fallback)
    return out


#: Which of a paper's six parts (services/structure.py) each way of grouping
#: reads — the same parts the model is asked to group by, so "by problem"
#: means the problem formulation whether a model or arithmetic drew the lanes.
#: The first part leads; the rest are context, weighted less.
WAY_PARTS = {"topic": ("problem", "motivation", "hypothesis"), "method": ("method",)}


def _by_words(papers: list, analyses: dict, way: str, themes: list[dict], nodes: list[dict]) -> list[dict[str, Any]]:
    """The groups arithmetic can see, from the part of each paper the way is
    about. Named for what they share, where they do."""
    parts = WAY_PARTS.get(way, ("problem",))
    docs = []
    for p in papers:
        texts = structure.part_texts(p, analyses.get(p.id))
        # The leading part twice, its context once: a paper is filed by its
        # problem, and its motivation only breaks ties.
        lead = texts.get(parts[0], "")
        doc = "\n".join([lead, lead, *(texts.get(k, "") for k in parts[1:])]).strip()
        docs.append(doc or f"{p.title} {p.abstract or ''}")
    got = _cluster(docs, papers, analyses)
    if got:
        return got
    # Parts too thin to cluster (papers not yet read or parsed): the whole
    # paper's text, so there are lanes at all rather than none.
    if way == "topic" and themes:
        rows: dict[int, list[str]] = {}
        for nd in nodes:
            rows.setdefault(nd["theme"], []).append(nd["id"])
        members = [rows.get(t["id"], []) for t in themes]
        names = _names(members, papers, analyses, [t["label"] for t in themes])
        return [{"name": nm, "about": "", "papers": m} for nm, m in zip(names, members) if m]
    return _cluster([f"{p.title} {p.abstract or ''}" for p in papers], papers, analyses)


def _cluster(docs: list[str], papers: list, analyses: dict) -> list[dict[str, Any]]:
    n = len(papers)
    try:
        vec = embed._vectorizer(n)
        tfidf = normalize(vec.fit_transform(docs))
        dims = int(min(48, max(2, min(tfidf.shape[1] - 1, n - 1))))
        x = normalize(TruncatedSVD(n_components=dims, random_state=0).fit_transform(tfidf))
        _k, _s, labels = embed._choose_k(x, 2, max(2, min(8, int(n ** 0.5) + 1, n - 1)), 0)
    except ValueError:
        return []
    names = vec.get_feature_names_out()
    groups = [[i for i in range(n) if labels[i] == g] for g in sorted(set(int(v) for v in labels))]
    members = [[papers[i].id for i in g] for g in groups]
    said = _names(members, papers, analyses, [", ".join(embed._top_terms(tfidf, names, g)[:3]) for g in groups])
    return [{"name": s, "about": "", "papers": m} for s, m in zip(said, members)]


def _place(groups: list[dict], papers: list, edges: list[dict]) -> tuple[list[dict], int]:
    """Put papers that came in after the reading beside what they are nearest."""
    of = {pid: i for i, g in enumerate(groups) for pid in g["papers"]}
    here = {p.id for p in papers}
    late = [p.id for p in papers if p.id not in of]
    out = [{**g, "papers": [x for x in g["papers"] if x in here]} for g in groups]
    for pid in late:
        pull: Counter[int] = Counter()
        for e in edges:
            other = e["b"] if e["a"] == pid else e["a"] if e["b"] == pid else ""
            if other in of:
                pull[of[other]] += e["score"]
        out[pull.most_common(1)[0][0] if pull else 0]["papers"].append(pid)
    return [g for g in out if g["papers"]], len(late)


def is_read(proj: Project) -> bool:
    return bool(((proj.meta or {}).get("map_reading") or {}).get("topic"))


def decorate(db: Session, project: str, out: dict[str, Any], papers: list, analyses: dict) -> None:
    """Add to a map what has been read about it."""
    proj = db.get(Project, project) if project else None
    kept = ((proj.meta or {}).get("map_reading") or {}) if proj else {}
    ways: dict[str, Any] = {}
    late = 0
    for way in WAYS:
        groups = kept.get(way) or []
        if groups:
            groups, late = _place(groups, papers, out["edges"])
        source = "model" if groups else "words"
        if not groups:
            groups = _by_words(papers, analyses, way, out["themes"], out["nodes"])
        groups = sorted(groups, key=lambda g: -len(g["papers"]))
        ways[way] = {"source": source, "groups": [{"id": i, **g} for i, g in enumerate(groups)]}
    out["groupings"] = ways

    ids = {n["id"] for n in out["nodes"]}
    ties = {(t.a, t.b): t for t in db.scalars(select(PaperTie).where(PaperTie.a.in_(ids), PaperTie.b.in_(ids))).all()}
    by_id = {p.id: p for p in papers}
    for e in out["edges"]:
        t = ties.get(tuple(sorted((e["a"], e["b"]))))
        e["tie"] = t.to_dict() if t is not None else None
    out["reading"] = {
        "model": kept.get("model", ""), "at": kept.get("at", ""), "late": late if kept else 0,
        "unread": sum(1 for e in out["edges"] if stale(ties.get(tuple(sorted((e["a"], e["b"])))), e, by_id, analyses)),
    }


# --- the reading ----------------------------------------------------------


def _line(p: Paper, a: Any, n: int) -> str:
    rec: dict[str, Any] = {"title": p.title, "year": p.year}
    # The paper in the app's six parts, so a line between two papers can say
    # which parts they share and which they differ in.
    parts = {k: v[:n] for k, v in structure.part_texts(p, a).items() if v}
    rec |= parts
    if a is not None:
        rec |= {"advance": (a.key_advance or "")[:n], "methods": (a.methods or [])[:8], "data": (a.datasets or [])[:5]}
    if not parts:
        rec["abstract"] = (p.abstract or "")[: n * 2]
    return json.dumps({k: v for k, v in rec.items() if v}, ensure_ascii=False)


def _groups_prompt(papers: list, analyses: dict) -> str:
    """In an order of its own, so that filing a paper earlier is not a change."""
    listed = "\n".join(f"P{i + 1} {_line(p, analyses.get(p.id), 220)}" for i, p in enumerate(papers))
    return prompts.REGISTRY["map_groups"].render(papers=listed, most=min(MAX_GROUPS, max(2, len(papers) // 2)))


def _ordered(papers: list) -> list:
    return sorted(papers, key=lambda p: (p.added_at or "", p.id))


def groups_key(papers: list, analyses: dict, provider: str | None = None) -> str:
    spec = prompts.REGISTRY["map_groups"]
    return llm.read_key(_groups_prompt(_ordered(papers), analyses), system=spec.system, asked=llm.asked(provider, spec.task))


def _record(e: dict, a: Paper, b: Paper) -> str:
    if not e.get("src"):
        return ""
    frm, to = ("A", "B") if e["src"] == a.id else ("B", "A")
    return f"\non record: {to} {e.get('relation') or 'cites'} {frm}. {(e.get('delta') or '')[:240]}"


def pair_key(e: dict, by_id: dict, analyses: dict) -> str:
    """What a line is read from: the two papers' records and the one between them."""
    a, b = (by_id[x] for x in sorted((e["a"], e["b"])))
    spec = prompts.REGISTRY["map_ties"]
    return llm.read_key("\x1f".join([_line(a, analyses.get(a.id), 320), _line(b, analyses.get(b.id), 320), _record(e, a, b),
                                     spec.template]), system=spec.system)


def stale(tie: PaperTie | None, e: dict, by_id: dict, analyses: dict) -> bool:
    return tie is None or bool(tie.inputs and tie.inputs != pair_key(e, by_id, analyses))


def read_groups(papers: list, analyses: dict, *, provider: str | None = None,
                again: bool = False) -> tuple[dict[str, list], str]:
    from .llm import complete_json

    papers = _ordered(papers)
    spec = prompts.REGISTRY["map_groups"]
    data, res = complete_json(_groups_prompt(papers, analyses),
                              system=spec.system, provider=provider, task=spec.task,
                              temperature=spec.temperature, max_tokens=spec.max_tokens, remember=True, again=again)
    out: dict[str, list] = {}
    for way in WAYS:
        groups, taken = [], set()
        for g in (data.get(way) or [])[:MAX_GROUPS]:
            if not isinstance(g, dict):
                continue
            members = []
            for ref in g.get("papers") or []:
                m = re.fullmatch(r"P?(\d+)", str(ref).strip())
                i = int(m[1]) - 1 if m else -1
                # The first group a paper is put in is the one it is in.
                if 0 <= i < len(papers) and i not in taken:
                    taken.add(i)
                    members.append(papers[i].id)
            name = _say(g.get("name"), 5)
            if members and name:
                groups.append({"name": name, "about": _say(g.get("about"), 22), "papers": members})
        if len(taken) < len(papers) / 2 or len(groups) < 2:
            llm.forget(res)
            raise RuntimeError(f"the model's grouping by {way} left out most of the papers")
        rest = [p.id for i, p in enumerate(papers) if i not in taken]
        if rest:
            groups.append({"name": "Other", "about": "", "papers": rest})
        out[way] = groups
    return out, res.model


def _part_list(v: Any) -> list[str]:
    """A list of the six part keys, whatever the model wrote them as."""
    items = v if isinstance(v, list) else str(v or "").replace("|", ",").split(",")
    return list(dict.fromkeys(k for k in (structure.part_key(str(x)) for x in items) if k))


def read_ties(pairs: list[dict], by_id: dict, analyses: dict, *, provider: str | None = None,
              again: bool = False) -> list[PaperTie]:
    """A few words for each line. `pairs` are the map's own edges."""
    from .llm import complete_json

    spec = prompts.REGISTRY["map_ties"]
    blocks = []
    for i, e in enumerate(pairs):
        a, b = by_id[e["a"]], by_id[e["b"]]
        rec = _record(e, a, b)
        blocks.append(f"PAIR {i + 1}\nA {_line(a, analyses.get(a.id), 320)}\nB {_line(b, analyses.get(b.id), 320)}"
                      f"\nboth name: {', '.join(e['shared']) or 'nothing in common by name'}{rec}")
    data, res = complete_json(spec.render(pairs="\n\n".join(blocks)), system=spec.system, provider=provider,
                              task=spec.task, temperature=spec.temperature, max_tokens=spec.max_tokens, remember=True, again=again)
    out: dict[int, PaperTie] = {}
    for t in data.get("ties") or []:
        m = re.search(r"\d+", str(t.get("pair", ""))) if isinstance(t, dict) else None
        i = int(m[0]) - 1 if m else -1
        if not 0 <= i < len(pairs) or i in out:
            continue
        e = pairs[i]
        concept = _say(t.get("concept"), 5)
        if not concept:
            continue
        kind = str(t.get("kind") or "").strip().lower()
        kind = kind if kind in KINDS else "shares"
        later = {"A": e["a"], "B": e["b"]}.get(str(t.get("later") or "").strip().upper(), "")
        earlier = e["b"] if later == e["a"] else e["a"] if later else ""
        # A paper cannot have been developed out of one written after it.
        if kind == "develops":
            ya, yb = (by_id[earlier].year if earlier else None), (by_id[later].year if later else None)
            if not later or (ya and yb and yb < ya):
                kind, later = "shares", ""
        else:
            later = ""
        x, y = sorted((e["a"], e["b"]))
        out[i] = PaperTie(a=x, b=y, kind=kind, later=later, concept=concept,
                          developed=_say(t.get("developed"), 18) if kind == "develops" else "",
                          differs=_say(t.get("differs"), 20),
                          parts={"same": _part_list(t.get("same")), "differ": _part_list(t.get("differ"))},
                          inputs=pair_key(e, by_id, analyses), model=res.model, created_at=utcnow())
    if len(out) < len(pairs):
        llm.forget(res)
    return list(out.values())


def read(db: Session, project: str, *, again: bool = False, provider: str | None = None) -> dict[str, Any]:
    """Read a project's map: its groups, then the lines nobody has read yet.

    Each batch is kept as it lands, so a model that gives out half-way costs
    only the half it did not get to.
    """
    proj = db.get(Project, project)
    if proj is None:
        return {"detail": "project was removed"}
    papers = ingest.project_papers(db, project)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    out = build(db, papers, analyses)
    kept = (proj.meta or {}).get("map_reading") or {}
    grouped, model = False, kept.get("model", "")
    key = groups_key(papers, analyses, provider)
    if again or kept.get("inputs") != key:
        groups, model = read_groups(papers, analyses, provider=provider, again=again)
        db.rollback()
        proj = db.get(Project, project)
        if proj is None:
            return {"detail": "project was removed"}
        proj.meta = {**(proj.meta or {}), "map_reading": {**groups, "model": model, "at": utcnow(), "inputs": key}}
        db.commit()
        grouped = True

    have = {} if again else {(t.a, t.b): t for t in db.scalars(select(PaperTie)).all()}
    by_id = {p.id: p for p in ingest.project_papers(db, project)}
    analyses = ingest.analyses_for(db, list(by_id))
    todo = [e for e in out["edges"] if e["a"] in by_id and e["b"] in by_id
            and stale(have.get(tuple(sorted((e["a"], e["b"])))), e, by_id, analyses)][:MOST]
    written, failed = 0, ""
    for i in range(0, len(todo), BATCH):
        part = [e for e in todo[i:i + BATCH] if e["a"] in by_id and e["b"] in by_id]
        if not part:
            continue
        try:
            ties = read_ties(part, by_id, analyses, provider=provider, again=again)
            db.rollback()
            for t in ties:
                db.merge(t)
            db.commit()
            written += len(ties)
            model = ties[0].model if ties else model
        except Exception as e:  # noqa: BLE001
            db.rollback()
            failed = f"{type(e).__name__}: {e}"
            if not written:
                break
    if failed and not written and not grouped:
        raise RuntimeError(failed)
    bits = ["groups read"] if grouped else []
    if todo:
        bits.append(f"{written} of {len(todo)} links read")
    return {"written": written, "model": model,
            "detail": " · ".join(bits or ["nothing has changed, not asked again"]) + (f" · stopped: {failed[:120]}" if failed else "")}


def unchanged(db: Session, project: str) -> bool:
    """Whether reading again would only ask what has been answered."""
    proj = db.get(Project, project)
    if proj is None or not is_read(proj):
        return False
    papers = ingest.project_papers(db, project)
    analyses = ingest.analyses_for(db, [p.id for p in papers])
    if ((proj.meta or {}).get("map_reading") or {}).get("inputs") != groups_key(papers, analyses):
        return False
    by_id = {p.id: p for p in papers}
    have = {(t.a, t.b): t for t in db.scalars(select(PaperTie)).all()}
    return not any(stale(have.get(tuple(sorted((e["a"], e["b"])))), e, by_id, analyses)
                   for e in build(db, papers, analyses)["edges"])


def build(db: Session, papers: list, analyses: dict, **kw: Any) -> dict[str, Any]:
    from ..models import PaperLink

    ids = {p.id for p in papers}
    links = [x for x in db.scalars(select(PaperLink)).all() if x.src_paper_id in ids and x.dst_paper_id in ids]
    return proximity.build(papers, analyses, links, **kw)
