"""Evolve an idea: a proposer, a challenger and a judge, round by round.

The panel review (discussion.py) audits an idea and hands back a scorecard;
the idea itself is no better for it. This is the loop the RSI papers run on a
prompt or a harness, run on the idea instead:

- the challenger does credit assignment — the one part most likely to sink
  the idea, why, and what would settle it — reading the papers and the
  researcher's own notes and verdicts;
- the proposer answers that one objection: rewrites only the part it hits
  (a reflective mutation, one part at a time) or defends it;
- the judge keeps the answer only if it beats leaving the idea as it was
  (a minibatch gate: kept only if it measurably helps).

Every version, objection and verdict is kept and shown to the proposer each
round (the whole history, kept), so a rejected fix is not tried twice. It stops
when the challenger finds nothing weak, or after the rounds asked for.

The proposer is its own route ("propose", the local box by default): drafting
is cheap and plentiful; finding the flaw and judging the fix go to the
stronger model ("discussion").
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Discussion, DiscussionTurn, Idea, IdeaEntry, Project, Thought, utcnow
from . import discussion as panel
from . import llm, prompts

NOTES = 4
NOTE_CHARS = 900
AUTO_PAPERS = 6

_DIAGRAM = re.compile(r"```diagram.*?```|<!--.*?-->", re.S)
_WORD = re.compile(r"[a-z0-9]{4,}")


def _words(text: str) -> set[str]:
    return set(_WORD.findall((text or "").lower()))


def notes_for(db: Session, project_id: str, topic: str) -> str:
    """The researcher's own notes nearest the idea: verdicts and insights, the
    ones sharing most words with it first. Diagrams are left out — the words
    under them say what they show."""
    rows = db.scalars(select(Thought).where(Thought.filed_in(project_id))).all()
    want = _words(topic)
    ranked = sorted(rows, key=lambda t: (-len(want & _words(f"{t.title} {t.body}")), t.created_at or ""))
    out = []
    for t in ranked[:NOTES]:
        body = _DIAGRAM.sub("", t.body or "").strip()
        if not body:
            continue
        tag = "verdict" if "verdict" in (t.tags or []) else (t.kind or "note")
        out.append(f"### {t.title or body.splitlines()[0][:80]} ({tag})\n{body[:NOTE_CHARS]}")
    return "\n\n".join(out) or "(none yet)"


def pick_papers(db: Session, project_id: str, topic: str) -> list[str]:
    """The project's papers that speak to the idea, when none were chosen."""
    from . import search

    try:
        hits = search.search(db, topic, project_id=project_id, limit=AUTO_PAPERS, sync_budget=0)
    except Exception:
        return []
    return [h["paper_id"] for h in (hits.get("papers") or [])][:AUTO_PAPERS]


def starting_idea(db: Session, disc: Discussion) -> str:
    if disc.idea_id:
        idea = db.get(Idea, disc.idea_id)
        if idea is not None:
            parts = [f"# {idea.title}", idea.body or ""]
            for label, v in (("Hypothesis", idea.hypothesis), ("Method", idea.method),
                             ("Expected signal", idea.expected_signal)):
                if v:
                    parts.append(f"**{label}:** {v}")
            return "\n\n".join(p for p in parts if p.strip())
    return disc.topic.strip()


ELEMENTS = ("title", "motivation", "hypothesis", "problem", "method", "result", "limitation")


def render(parts: dict[str, str]) -> str:
    """The idea as the models read it: one line per element."""
    lines = [f"# {parts.get('title') or 'Untitled idea'}"]
    for k in ELEMENTS[1:]:
        label = prompts.REVIEW_AXES.get(k, {}).get("label", k)
        lines.append(f"- {label}: {parts.get(k) or '(not stated)'}")
    return "\n".join(lines)


def structure(project_ctx: str, idea: str) -> dict[str, str]:
    data, _m = _ask("evolve_structure", project_context=project_ctx, idea=idea, elements=prompts.EVOLVE_ELEMENTS)
    parts = {k: str(data.get(k) or "").strip() for k in ELEMENTS}
    if not any(parts[k] for k in ELEMENTS[1:]):
        raise llm.LLMError("could not put the idea into its elements")
    return parts


def _history(rounds: list[dict[str, Any]]) -> str:
    if not rounds:
        return "(none yet — this is the first round)"
    out = []
    for r in rounds:
        axis = prompts.REVIEW_AXES.get(r["axis"], {}).get("label", r["axis"])
        line = f"- Round {r['round']}, attack on {axis}: {r['objection']}"
        if r.get("move"):
            line += f"\n  Proposer {r['move']}ed: {r.get('change') or r.get('defence', '')}"
        if "kept" in r:
            line += f"\n  Judge {'kept it' if r['kept'] else 'rejected it'}: {r.get('why', '')}"
        out.append(line)
    return "\n".join(out)


def _seeded(seed: list | None, rounds: list[dict[str, Any]]) -> str:
    """The rounds so far, after the weak points an audit handed over — those
    are attacked first, unless a round has already dealt with them."""
    pending = [s for s in seed or [] if isinstance(s, dict) and s.get("axis")
               and not any(r["axis"] == prompts.axis_key(str(s["axis"])) for r in rounds)]
    if not pending:
        return _history(rounds)
    lines = ["Weak points an audit of this idea found — attack these first, worst first:"]
    for s in pending:
        label = prompts.REVIEW_AXES.get(prompts.axis_key(str(s["axis"])), {}).get("label", s["axis"])
        lines.append(f"- {label} ({s.get('verdict') or 'weak'}): {s.get('objection', '')}")
    return "\n".join(lines) + "\n\n" + _history(rounds)


def lens(persona: str) -> str:
    """A reviewer's temperament, for the challenger to argue through."""
    system = prompts.PERSONAS.get(persona, {}).get("system", "")
    return system.split("Your temperament:", 1)[1].strip() if "Your temperament:" in system else ""


def challengers(disc: Discussion) -> list[str]:
    """The reviewers chosen for this run, who take the challenger's seat in turn."""
    chosen = [p for p in (disc.personas or []) if p in prompts.PERSONAS and p != "moderator"]
    return chosen or list(prompts.DEFAULT_PERSONAS)


def _ask(spec_key: str, *, task: str | None = None, extra_system: str = "", **vars: Any) -> tuple[dict, str]:
    spec = prompts.REGISTRY[spec_key]
    system = spec.system + (f"\n\nYour temperament this round: {extra_system}" if extra_system else "")
    data, res = llm.complete_json(spec.render(**vars), system=system, task=task or spec.task,
                                  temperature=spec.temperature, max_tokens=spec.max_tokens)
    return data, res.model


def run(db: Session, disc: Discussion, project: Project) -> Iterator[dict[str, Any]]:
    """Yield SSE-shaped events while the idea is sharpened; persist each turn.

    Each turn's content is JSON, so the room can lay it out as what it is — an
    attack, a before/after of one element, a verdict — rather than as prose.
    """
    rounds_wanted = max(1, min(int(disc.rounds or 3), 5))
    disc.status = "running"
    if not disc.paper_ids:
        disc.paper_ids = pick_papers(db, project.id, disc.topic)
    db.commit()

    project_ctx, papers_ctx = panel.context_for(db, project, disc.paper_ids or [], disc.topic)
    notes = notes_for(db, project.id, disc.topic)
    rounds: list[dict[str, Any]] = []
    models: dict[str, str] = {}

    # A rerun starts clean: the loop is cheap to redo, and replaying half a
    # round would show a version the judge never saw.
    for t in list(disc.turns):
        db.delete(t)
    db.commit()

    seq = 0

    def say(rnd: int, agent: str, axis: str, verdict: str, content: dict[str, Any]) -> dict[str, Any]:
        nonlocal seq
        seq += 1
        text = json.dumps(content, ensure_ascii=False)
        db.add(DiscussionTurn(discussion_id=disc.id, seq=seq, round=rnd, agent=agent, axis=axis,
                              verdict=verdict, content=text, created_at=utcnow()))
        db.commit()
        return {"type": "turn_end", "seq": seq, "round": rnd, "agent": agent, "axis": axis,
                "verdict": verdict, "content": text}

    def stop(who: str, e: Exception) -> dict[str, Any]:
        panel.fail(disc, db, f"{who}: {e}")
        return {"type": "error", "message": f"{who}: {e}"}

    yield {"type": "start", "discussion_id": disc.id, "mode": "evolve", "rounds": rounds_wanted}

    parent = db.get(Discussion, disc.parent_id) if disc.parent_id else None
    carried = (parent.synthesis or {}).get("final_parts") if parent is not None else None
    if carried:
        # Sharpening on from a sharpened version: its elements as they ended.
        parts = {k: str(carried.get(k) or "") for k in ELEMENTS}
    else:
        try:
            parts = structure(project_ctx, starting_idea(db, disc))
        except llm.LLMError as e:
            yield stop("putting the idea into its elements", e)
            return
    start = dict(parts)
    versions = 1
    yield say(0, "idea", "", "", {"parts": parts})

    seats = challengers(disc)
    for rnd in range(1, rounds_wanted + 1):
        persona = seats[(rnd - 1) % len(seats)]
        try:
            ch, models["challenger"] = _ask(
                "evolve_challenge", extra_system=lens(persona), project_context=project_ctx, papers_context=papers_ctx, notes=notes,
                version=versions, idea=render(parts), history=_seeded(disc.seed, rounds), axes=prompts.EVOLVE_AXES)
        except llm.LLMError as e:
            yield stop("challenger", e)
            return
        axis = prompts.axis_key(str(ch.get("axis") or "")) or ""
        verdict = str(ch.get("verdict") or "").lower()
        objection = str(ch.get("objection") or "").strip()
        if verdict == "sound" or not objection or not axis:
            yield say(rnd, "challenger", "", "sound", {"objection": "Nothing weak enough to attack — every element holds.",
                                                     "persona": persona})
            break
        r: dict[str, Any] = {"round": rnd, "persona": persona, "axis": axis, "verdict": verdict, "objection": objection,
                             "evidence": str(ch.get("evidence") or "").strip(), "test": str(ch.get("test") or "").strip()}
        rounds.append(r)
        yield say(rnd, "challenger", axis, verdict,
                  {"objection": objection, "evidence": r["evidence"], "test": r["test"], "persona": persona})

        axis_label = prompts.REVIEW_AXES.get(axis, {}).get("label", axis)
        vars_ = dict(papers_context=papers_ctx, version=versions, idea=render(parts), axis_label=axis_label,
                     objection=objection, evidence=r["evidence"] or "none", test=r["test"] or "not said",
                     history=_history(rounds[:-1]))
        try:
            pr, models["proposer"] = _ask("evolve_propose", **vars_)
        except llm.LLMError as first:
            # A small local model that cannot hold the JSON shape should not end
            # the run: the round is answered by the stronger model instead — and
            # the record says so, so a stand-in is never taken for the local
            # model doing the work.
            try:
                pr, model = _ask("evolve_propose", task="discussion", **vars_)
                models["proposer"] = f"{model} (stood in — {str(first)[:80]})"
            except llm.LLMError as e:
                yield stop("proposer", e)
                return
        new = str(pr.get("text") or "").strip()
        move = "defend" if str(pr.get("move") or "").lower().startswith("def") or not new else "revise"
        before = parts.get(axis, "")
        r.update(move=move, change=str(pr.get("change") or "").strip(), defence=str(pr.get("defence") or "").strip(),
                 before=before, after=new if move == "revise" else "")
        yield say(rnd, "proposer", axis, move, {"move": move, "before": before, "after": r["after"],
                                                 "change": r["change"], "defence": r["defence"]})

        try:
            jd, models["judge"] = _ask(
                "evolve_judge", idea=render(parts), axis_label=axis_label, objection=objection,
                test=r["test"] or "not said", before=before or "(not stated)", move=move,
                answer=f"After: {new}" if move == "revise" else f"Defence: {r['defence'] or r['change']}")
        except llm.LLMError as e:
            yield stop("judge", e)
            return
        kept = bool(jd.get("keep"))
        r.update(kept=kept, why=str(jd.get("why") or "").strip(), still_open=str(jd.get("still_open") or "").strip())
        if kept and move == "revise":
            parts = {**parts, axis: new}
            versions += 1
        yield say(rnd, "judge", axis, "kept" if kept else "rejected",
                  {"keep": kept, "why": r["why"], "still_open": r["still_open"]})

    open_risks = [{"axis": r["axis"], "objection": r["objection"], "test": r["test"],
                   "still_open": r.get("still_open", "")}
                  for r in rounds if not r.get("kept") or r.get("still_open")]
    disc.synthesis = {
        "mode": "evolve",
        "start_parts": start,
        "final_parts": parts,
        "final": render(parts),
        "versions": versions,
        "changelog": rounds,
        "open_risks": open_risks,
        "models": models,
        # The panel's "add actions to the board" works on these: what would
        # settle each objection still standing.
        "next_actions": [{"title": o["test"], "hypothesis": o["objection"], "effort": ""}
                         for o in open_risks if o["test"]],
    }
    disc.model = " / ".join(f"{k}: {v}" for k, v in models.items())
    disc.status = "done"
    db.commit()
    yield {"type": "synthesis", "synthesis": disc.synthesis}
    yield {"type": "done", "discussion_id": disc.id}


def thread_root(db: Session, disc: Discussion | None) -> str:
    """The first run of the thread a run belongs to."""
    seen: set[str] = set()
    while disc is not None and disc.parent_id and disc.id not in seen:
        seen.add(disc.id)
        parent = db.get(Discussion, disc.parent_id)
        if parent is None:
            break
        disc = parent
    return disc.id if disc is not None else ""


def keep_final(db: Session, disc: Discussion) -> Idea:
    """The sharpened idea as a card on the board, built on the one it came from."""
    from .ideas import fit

    syn = disc.synthesis or {}
    parts = syn.get("final_parts") or {}
    changes = [r for r in syn.get("changelog") or [] if r.get("kept")]
    title, body = fit(str(parts.get("title") or disc.topic[:120]), "\n\n".join(
        f"**{prompts.REVIEW_AXES.get(k, {}).get('label', k)}:** {parts[k]}"
        for k in ("motivation", "problem", "limitation") if parts.get(k)))
    # Sharpening an idea from the board improves that idea itself: its card
    # keeps its place and history, and the change is in its life as an edit.
    tested = db.get(Idea, disc.idea_id) if disc.idea_id else None
    if tested is not None:
        tested.title = title
        tested.body = body
        tested.hypothesis = str(parts.get("hypothesis") or tested.hypothesis or "")
        tested.method = str(parts.get("method") or tested.method or "")
        tested.expected_signal = str(parts.get("result") or tested.expected_signal or "")
        tested.updated_at = utcnow()
        db.add(IdeaEntry(idea_id=tested.id, kind="note", at=utcnow(),
                         text=f"Sharpened in a discussion: {len(changes)} change{'s' if len(changes) != 1 else ''} kept."))
        db.flush()
        return tested

    # One card per idea: a thread's runs (sharpen further, audits between)
    # share it, and saving again advances it to the latest version rather than
    # adding another beside it.
    root = thread_root(db, disc)
    mine = [i for i in db.scalars(select(Idea).where(Idea.project_id == disc.project_id,
                                                     Idea.origin == "discussion")).all()
            if (i.rationale or "").startswith("Sharpened")]
    same = next((i for i in sorted(mine, key=lambda i: i.created_at or "", reverse=True)
                 if thread_root(db, db.get(Discussion, i.origin_ref)) == root), None)
    if same is not None:
        same.title, same.body = title, body
        same.hypothesis = str(parts.get("hypothesis") or "")
        same.method = str(parts.get("method") or "")
        same.expected_signal = str(parts.get("result") or "")
        same.rationale = (f"Sharpened over {len(changes)} kept change{'s' if len(changes) != 1 else ''} "
                          f"in “{disc.topic[:100]}”.")
        same.origin_ref = disc.id
        same.source_paper_ids = list(disc.paper_ids or [])
        db.flush()
        return same
    idea = Idea(
        project_id=disc.project_id, title=title, body=body,
        hypothesis=str(parts.get("hypothesis") or ""), method=str(parts.get("method") or ""),
        expected_signal=str(parts.get("result") or ""),
        rationale=f"Sharpened over {len(changes)} kept change{'s' if len(changes) != 1 else ''} "
                  f"in “{disc.topic[:100]}”.",
        source_paper_ids=list(disc.paper_ids or []), origin="discussion", origin_ref=disc.id,
        kind="proposal", status="seed", parent_id=disc.idea_id or "",
    )
    db.add(idea)
    db.flush()
    return idea


__all__ = ["run", "keep_final", "notes_for", "pick_papers"]
