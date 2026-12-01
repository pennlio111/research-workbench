"""Where the papers part company.

Grouping finds what a project's ideas have in common, which is half of knowing
them. The other half is where they answer the same question differently: what
each side bets is true, what that buys, how it goes about it, and what would
settle it. A model writes it, over the concepts and the papers' own records, and
every side of it has to stand on concepts that a paper here can be opened at.
"""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Paper, ProjectPaper, utcnow
from . import guide, ingest, llm, prompts
from .llm import LLMError
from .map_reading import _say

SLOT = "concept_debates"
MOST = 6
#: This many new concepts are worth reading a project's again for.
ENOUGH_NEW = 3


def _papers(db: Session, project_id: str) -> list[Paper]:
    q = select(Paper)
    if project_id:
        q = q.join(ProjectPaper, ProjectPaper.paper_id == Paper.id).where(ProjectPaper.project_id == project_id)
    return list(db.scalars(q.order_by(Paper.year, Paper.title)).all())


def _prompt(concepts: list[dict[str, Any]], papers: list[Paper], analyses: dict) -> str:
    number = {p.id: f"P{i + 1}" for i, p in enumerate(papers)}
    lines = []
    for p in papers:
        a = analyses.get(p.id)
        rec: dict[str, Any] = {"title": p.title, "year": p.year}
        if a is not None:
            rec |= {"problem": (a.problem or "")[:220], "does": (a.action or "")[:260], "shows": (a.observation or "")[:260],
                    "limits": [str(x)[:120] for x in (a.limitations or [])[:2]]}
        lines.append(f"{number[p.id]} {json.dumps({k: v for k, v in rec.items() if v}, ensure_ascii=False)}")
    ideas = [f'[{c["key"]}] {c["name"]}: {(c["papers"][0]["is"] or "")[:130]} ({", ".join(sorted({number[x["paper_id"]] for x in c["papers"] if x["paper_id"] in number}))})'
             for c in concepts]
    return prompts.REGISTRY["concept_debates"].render(papers="\n".join(lines), concepts="\n".join(ideas), most=MOST)


def _keep(data: dict[str, Any], concepts: list[dict[str, Any]], papers: list[Paper]) -> dict[str, Any]:
    """What of an answer stands: real concepts, real papers, and two sides at least."""
    known = {c["key"]: set(c["key"].split()) for c in concepts}
    by_key = {c["key"]: c for c in concepts}
    source = {c["key"]: {x["paper_id"] for x in c["papers"]} for c in concepts}
    ref = {f"P{i + 1}": p.id for i, p in enumerate(papers)}

    def key(v: Any) -> str:
        return guide.match_key(guide.concept_key(str(v).strip().strip("[]")), known)

    out = []
    for d in (data.get("debates") or [])[:MOST]:
        if not isinstance(d, dict):
            continue
        sides, used = [], set()
        for s in (d.get("sides") or [])[:4]:
            if not isinstance(s, dict):
                continue
            members = [k for k in dict.fromkeys(key(x) for x in s.get("concepts") or []) if k and k not in used]
            named = {ref[str(x).strip()] for x in s.get("papers") or [] if str(x).strip() in ref}
            if not members and named:
                # Named by its papers alone: stand it on what they are best known for here.
                members = sorted((k for k in known if source[k] & named and k not in used),
                                 key=lambda k: (-len(by_key[k]["used_by"]), k))[:2]
            name, bet = _say(s.get("name"), 6), _say(s.get("bet"), 26)
            if not members or not name or not bet:
                continue
            used.update(members)
            sides.append({"name": name, "bet": bet, "value": _say(s.get("value"), 22), "how": _say(s.get("how"), 22),
                          "members": members[:8], "papers": sorted(named | set().union(*(source[k] for k in members)))})
        # Two sides of one paper are its own outline, not a disagreement.
        if len(sides) < 2 or len({p for s in sides for p in s["papers"]}) < 2 or all(
                set(s["papers"]) == set(sides[0]["papers"]) for s in sides):
            continue
        question = _say(d.get("question"), 20)
        if question:
            out.append({"key": guide.concept_key(question), "question": question, "shared": _say(d.get("shared"), 26),
                        "crux": _say(d.get("crux"), 26), "sides": sides})

    contrasts, seen = [], set()
    for c in data.get("contrasts") or []:
        if not isinstance(c, dict):
            continue
        a, b, about = key(c.get("a", "")), key(c.get("b", "")), _say(c.get("about"), 7)
        pair = tuple(sorted((a, b)))
        if not a or not b or a == b or not about or pair in seen or source[a] == source[b]:
            continue
        seen.add(pair)
        contrasts.append({"a": pair[0], "b": pair[1], "about": about})
    return {"debates": out, "contrasts": contrasts[:24]}


def _request(db: Session, project_id: str) -> tuple[str, list, list]:
    """The question, or "" when there are not two papers to set against each other."""
    concepts = guide.concept_map(db, project_id=project_id)["concepts"]
    papers = _papers(db, project_id)
    here = {x["paper_id"] for c in concepts for x in c["papers"]}
    papers = [p for p in papers if p.id in here]
    if len(papers) < 2 or len(concepts) < 4:
        return "", concepts, papers
    return _prompt(concepts, papers, ingest.analyses_for(db, [p.id for p in papers])), concepts, papers


def write(db: Session, project_id: str, *, provider: str | None = None, model: str | None = None,
          again: bool = False) -> dict[str, Any]:
    prompt, concepts, papers = _request(db, project_id)
    if not prompt:
        raise LLMError("not enough guided papers yet to find where they differ")
    spec = prompts.REGISTRY["concept_debates"]
    who = llm.asked(provider, spec.task, model)
    if not again and guide.unchanged(kept := guide._load_derived(db, project_id, SLOT), prompt, spec.system, who):
        return kept | {"unchanged": True}
    # Nothing is held open while the model thinks.
    db.rollback()
    data, res = llm.complete_json(prompt, system=spec.system, provider=provider, model=model, task=spec.task,
                              temperature=spec.temperature, max_tokens=spec.max_tokens, remember=True, again=again)
    kept = _keep(data, concepts, papers)
    if not kept["debates"]:
        llm.forget(res)
        raise LLMError("the model found no disagreement that two papers here stand behind")
    stored = kept | {"model": res.model, "at": utcnow(), "inputs": llm.read_key(prompt, system=spec.system, asked=who)}
    guide._save_derived(db, project_id, SLOT, stored)
    return stored


def stored(db: Session, project_id: str, concepts: list[dict[str, Any]]) -> dict[str, Any]:
    """What was kept, as it fits the concepts that are here now."""
    raw = guide._load_derived(db, project_id, SLOT)
    known = {c["key"]: set(c["key"].split()) for c in concepts}

    def live(keys: list[str]) -> list[str]:
        return [k for k in dict.fromkeys(guide.match_key(x, known) for x in keys) if k]

    out = []
    for d in raw.get("debates") or []:
        sides = [s | {"members": live(s["members"])} for s in d["sides"]]
        sides = [s for s in sides if s["members"]]
        if len(sides) >= 2:
            out.append(d | {"sides": sides})
    contrasts = []
    for c in raw.get("contrasts") or []:
        a, b = guide.match_key(c["a"], known), guide.match_key(c["b"], known)
        if a and b and a != b:
            contrasts.append(c | {"a": a, "b": b})
    return {"debates": out, "contrasts": contrasts, "model": raw.get("model", ""), "at": raw.get("at", "")}


def is_new(db: Session, project_id: str) -> int:
    """How many concepts here the kept grouping has not read."""
    return guide.live_patterns(db, project_id, guide.concept_map(db, project_id=project_id)["concepts"])["fresh"]


def unchanged(db: Session, project_id: str, *, provider: str | None = None, model: str | None = None) -> bool:
    """Whether reading again would only ask what has been answered."""
    who = llm.asked(provider, "guide", model)
    if not guide.patterns_read(db, project_id, who) or not guide.tour_read(db, project_id, who):
        return False
    prompt, _c, _p = _request(db, project_id)
    spec = prompts.REGISTRY["concept_debates"]
    return not prompt or guide.unchanged(guide._load_derived(db, project_id, SLOT), prompt, spec.system,
                                         llm.asked(provider, spec.task, model))


def read(db: Session, project_id: str, *, provider: str | None = None, model: str | None = None,
         again: bool = False) -> dict[str, Any]:
    """Read a project's concepts: the groups, the way through them, where they differ.

    Each is kept as it lands; one going wrong does not cost the others, and one
    whose input has not changed is not asked about.
    """
    done, same, failed, said = [], [], [], ""
    for name, fn in (("groups", guide.consolidate), ("steps", guide.tour), ("contrasts", write)):
        try:
            out = fn(db, project_id, provider=provider, model=model, again=again)
            said = out.get("model") or said
            (same if out.get("unchanged") else done).append(name)
        except Exception as e:  # noqa: BLE001
            db.rollback()
            failed.append(f"{name}: {str(e)[:120]}")
            if name == "groups":
                break   # the other two are read off the groups
    if not done and not same:
        raise RuntimeError("; ".join(failed))
    bits = [f"{', '.join(done)} read"] if done else []
    if same:
        bits.append(f"{', '.join(same)} unchanged, not asked again")
    if failed:
        bits.append(f"not {'; '.join(failed)}")
    return {"model": said, "detail": " · ".join([*bits, said])}
