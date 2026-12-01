"""Multi-agent critical review.

A set of papers, or an idea, is put through six axes — the app's six parts of a
paper: motivation, hypothesis, problem formulation, method, results,
limitations — by reviewers with different
temperaments. The first round audits every axis exactly once; later rounds
cross-examine, concentrated on whichever axes came out worst. The chair closes
with a per-axis scorecard and the actions that follow from it.

Axes are assigned in code rather than left to the model, so coverage is
guaranteed instead of hoped for. Turns stream as they are written and are
persisted the moment they finish, so a dropped connection loses nothing.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Analysis, Discussion, DiscussionTurn, Idea, Paper, Project, utcnow
from . import jobs, prompts
from .llm import LLMError, extract_json, get_provider

_VERDICT = re.compile(r"^\s*verdict\s*:\s*(sound|weak|broken)\b", re.I | re.M)

# Worst first: cross-examination should go where the argument is weakest.
SEVERITY = {"broken": 3, "weak": 2, "": 1, "sound": 0}


def parse_verdict(text: str) -> str:
    m = _VERDICT.search(text or "")
    return m.group(1).lower() if m else ""


class Turn:
    __slots__ = ("agent", "axis", "verdict", "content")

    def __init__(self, agent: str, axis: str, verdict: str, content: str):
        self.agent = agent
        self.axis = axis
        self.verdict = verdict
        self.content = content


def _transcript(turns: list[Turn]) -> str:
    out = []
    for t in turns:
        who = prompts.PERSONAS.get(t.agent, {}).get("label", t.agent)
        axis = prompts.REVIEW_AXES.get(prompts.axis_key(t.axis), {}).get("label", t.axis)
        head = f"**{who}** — on {axis}" + (f" [{t.verdict}]" if t.verdict else "")
        out.append(f"{head}\n{t.content.strip()}")
    return "\n\n".join(out)


def context_for(db: Session, project: Project, paper_ids: list[str], topic: str = "") -> tuple[str, str]:
    papers = db.scalars(select(Paper).where(Paper.id.in_(paper_ids))).all() if paper_ids else []
    order = {pid: i for i, pid in enumerate(paper_ids)}
    papers.sort(key=lambda p: order.get(p.id, 999))
    rows = db.scalars(select(Analysis).where(Analysis.paper_id.in_([p.id for p in papers]))).all() if papers else []
    analyses = {a.paper_id: a for a in rows}

    from ..models import TNode  # local import avoids a cycle at module load

    nodes = db.scalars(
        select(TNode).where(TNode.project_id == project.id, TNode.kind != "registry")
        .order_by(TNode.created_at)
    ).all()
    ideas = db.scalars(select(Idea).where(Idea.project_id == project.id)).all()

    return (
        prompts.project_context(project, nodes=nodes, ideas=ideas),
        prompts.papers_context(
            papers, analyses=analyses,
            # A reviewer arguing that the evidence does not support the claim
            # needs the evidence, not a paraphrase of it. Retrieved against the
            # topic under review so the passages are the relevant ones.
            evidence=jobs._evidence_for(db, project.id, [p.id for p in papers],
                                        question=topic) if papers else "",
        ) or "(no papers selected — reason from the project alone)",
    )


def plan_turns(personas: list[str], axes: list[str], rounds: int,
               verdicts: dict[str, str] | None = None) -> list[tuple[int, str, str]]:
    """(round, agent, axis) for the whole review.

    Round 1 covers every axis exactly once, dealt round-robin across the
    reviewers. Later rounds put one turn per reviewer on the axes that came out
    worst, so the cross-examination goes where the argument is weakest rather
    than evenly over ground already settled.
    """
    plan: list[tuple[int, str, str]] = []
    for i, axis in enumerate(axes):
        plan.append((1, personas[i % len(personas)], axis))

    for rnd in range(2, rounds + 1):
        ranked = sorted(axes, key=lambda a: (-SEVERITY.get((verdicts or {}).get(a, ""), 1), axes.index(a)))
        for i, agent in enumerate(personas):
            plan.append((rnd, agent, ranked[i % len(ranked)]))
    return plan


def fail(disc: Discussion, db: Session, message: str) -> None:
    """Mark a review stopped, with why, so whoever is watching stops waiting.

    The reason rides in the synthesis slot — the one place a review keeps
    free-form state — under a key a finished close never has.
    """
    try:
        db.rollback()
    except Exception:  # noqa: BLE001 — a broken session must not hide the failure
        pass
    disc.status = "error"
    disc.synthesis = {"error": message[:500]}
    db.commit()


def settle(db: Session, disc: Discussion) -> bool:
    """Mark a review stopped if it claims to be running with nothing running it.

    A review that died before it could say so — an exception the room did not
    catch, a restart mid-turn — stays "running" forever otherwise, and whoever
    opens it watches for turns that are never coming. The job queue is the
    truth: no queued or running job for this review means it is not running.
    """
    if disc.status != "running":
        return False
    from ..models import Job  # local import keeps the module light at load

    key = f"discussion:{disc.id}"
    live = db.scalar(select(Job.id).where(Job.coalesce_key == key,
                                          Job.status.in_(("queued", "running"))).limit(1))
    if live:
        return False
    last = db.scalars(select(Job).where(Job.coalesce_key == key)
                      .order_by(Job.created_at.desc()).limit(1)).first()
    if last is None:
        return False  # started by something other than the queue; leave it be
    fail(disc, db, last.detail or f"the job ended as {last.status}")
    return True


def run(db: Session, disc: Discussion, project: Project, *, provider: str | None = None) -> Iterator[dict[str, Any]]:
    """Yield SSE-shaped events for one full critical review."""
    personas = [p for p in (disc.personas or prompts.DEFAULT_PERSONAS) if p in prompts.PERSONAS]
    if not personas:
        personas = list(prompts.DEFAULT_PERSONAS)
    axes = list(dict.fromkeys(k for k in map(prompts.axis_key, disc.axes or prompts.DEFAULT_AXES) if k))
    if not axes:
        axes = list(prompts.DEFAULT_AXES)
    rounds = max(1, min(int(disc.rounds or 2), 4))

    try:
        chat = get_provider(provider, task="discussion")
    except LLMError as e:
        fail(disc, db, str(e))
        yield {"type": "error", "message": str(e)}
        return

    disc.status = "running"
    project_ctx, papers_ctx = context_for(db, project, disc.paper_ids or [], disc.topic)
    disc.model = chat.model
    db.commit()

    audit_plan = plan_turns(personas, axes, 1)
    yield {"type": "start", "discussion_id": disc.id, "personas": personas, "axes": axes,
           "rounds": rounds, "model": chat.model,
           "total_turns": len(audit_plan) + (rounds - 1) * len(personas) + 1}

    history: list[Turn] = []
    verdicts: dict[str, str] = {}
    seq = 0
    done_rounds = 0
    # A retried review picks up where the last attempt stopped. The plan is
    # deterministic given the verdicts so far, so the turns already written are
    # replayed into the history instead of being paid for — and numbered — twice.
    kept = {t.seq: t for t in disc.turns if t.agent != "moderator"}
    stale = [t for t in disc.turns if t.agent == "moderator"]
    for t in stale:
        db.delete(t)
    if stale:
        db.commit()

    while done_rounds < rounds:
        rnd = done_rounds + 1
        # Replanned each round so later rounds can react to the verdicts so far.
        this_round = [t for t in plan_turns(personas, axes, rnd, verdicts) if t[0] == rnd]

        for _r, agent, axis_key in this_round:
            axis = prompts.REVIEW_AXES[axis_key]
            spec = prompts.REGISTRY["discussion_audit" if rnd == 1 else "discussion_challenge"]
            user = spec.render(
                project_context=project_ctx,
                papers_context=papers_ctx,
                topic=disc.topic,
                transcript=_transcript(history),
                axis_label=axis["label"],
                axis_brief=axis["brief"],
                axis_questions=axis["questions"],
                turn_format=prompts.TURN_FORMAT,
            )
            persona = prompts.PERSONAS[agent]
            messages = [{"role": "system", "content": persona["system"]},
                        {"role": "user", "content": user}]

            seq += 1
            old = kept.get(seq)
            if old is not None and old.agent == agent and prompts.axis_key(old.axis) == axis_key:
                if old.verdict and SEVERITY.get(old.verdict, 0) >= SEVERITY.get(verdicts.get(axis_key, ""), 0):
                    verdicts[axis_key] = old.verdict
                history.append(Turn(agent, axis_key, old.verdict, old.content))
                continue
            # Anything past the first turn that does not fit the plan is from a
            # different plan; it goes rather than be shown next to this one.
            for later in [t for q, t in kept.items() if q >= seq]:
                db.delete(later)
                kept.pop(later.seq, None)
            db.commit()
            yield {"type": "turn_start", "seq": seq, "round": rnd, "agent": agent,
                   "label": persona["label"], "glyph": persona["glyph"],
                   "axis": axis_key, "axis_label": axis["label"], "axis_glyph": axis["glyph"]}

            buf: list[str] = []
            # One dropped connection should not sink an eight-call review: each
            # turn gets a second try before the review gives up.
            for attempt in (1, 2):
                buf = []
                try:
                    for chunk in chat.stream(messages, temperature=spec.temperature,
                                             max_tokens=spec.max_tokens):
                        # A reasoning model's scratchpad is not part of the turn.
                        if chunk.kind != "content":
                            continue
                        buf.append(chunk.text)
                        yield {"type": "delta", "seq": seq, "text": chunk.text}
                    if "".join(buf).strip():
                        break
                    if attempt == 2:
                        raise LLMError("the model returned an empty turn")
                except LLMError as e:
                    if attempt == 2:
                        fail(disc, db, f"{persona['label']} on {axis['label']}: {e}")
                        yield {"type": "error", "message": f"{agent}: {e}"}
                        return

            content = "".join(buf).strip()
            verdict = parse_verdict(content)
            # Keep the worst verdict an axis has drawn, not merely the latest.
            if verdict and SEVERITY.get(verdict, 0) >= SEVERITY.get(verdicts.get(axis_key, ""), 0):
                verdicts[axis_key] = verdict

            history.append(Turn(agent, axis_key, verdict, content))
            db.add(DiscussionTurn(discussion_id=disc.id, seq=seq, round=rnd, agent=agent,
                                  axis=axis_key, verdict=verdict, content=content,
                                  created_at=utcnow()))
            db.commit()
            yield {"type": "turn_end", "seq": seq, "agent": agent, "axis": axis_key,
                   "verdict": verdict, "content": content}

        done_rounds = rnd

    # Chair closes the review.
    spec = prompts.REGISTRY["discussion_synthesis"]
    seq += 1
    yield {"type": "turn_start", "seq": seq, "round": rounds + 1, "agent": "moderator",
           "label": prompts.PERSONAS["moderator"]["label"],
           "glyph": prompts.PERSONAS["moderator"]["glyph"], "axis": "", "axis_label": "close"}
    axis_list = "\n".join(
        f"- {prompts.REVIEW_AXES[a]['label']} ({a}) — worst verdict so far: {verdicts.get(a) or 'unresolved'}"
        for a in axes
    )
    synthesis: dict[str, Any] = {}
    for attempt in (1, 2):
        try:
            res = chat.chat(
                [{"role": "system", "content": prompts.PERSONAS["moderator"]["system"]},
                 {"role": "user", "content": spec.render(topic=disc.topic,
                                                         transcript=_transcript(history),
                                                         axis_list=axis_list)}],
                temperature=spec.temperature, max_tokens=spec.max_tokens, json_mode=True,
            )
            synthesis = extract_json(res.text)
            if not isinstance(synthesis, dict):
                raise ValueError("the chair's close was not a JSON object")
            break
        except (LLMError, ValueError) as e:
            if attempt == 2:
                fail(disc, db, f"chair's close: {e}")
                yield {"type": "error", "message": f"synthesis: {e}"}
                return

    disc.synthesis = synthesis
    disc.status = "done"
    db.add(DiscussionTurn(discussion_id=disc.id, seq=seq, round=rounds + 1, agent="moderator",
                          axis="", verdict="", content=synthesis.get("verdict", ""),
                          created_at=utcnow()))
    db.commit()

    yield {"type": "synthesis", "seq": seq, "synthesis": synthesis, "verdicts": verdicts}
    yield {"type": "done", "discussion_id": disc.id}


def actions_to_ideas(db: Session, disc: Discussion) -> list[Idea]:
    """Turn the chair's next_actions into Idea cards on the project board.

    Idempotent: an action already on the board is left alone, so running this
    twice — by hand and then again from a delegated job — cannot double the
    board.
    """
    from . import matching
    from .ideas import fit

    made = []
    on_board = {
        matching.norm(i.title)
        for i in db.scalars(select(Idea).where(Idea.project_id == disc.project_id)).all()
    }
    weakest = ", ".join(
        f"{r.get('axis')} ({r.get('verdict')})"
        for r in (disc.synthesis or {}).get("scorecard") or []
        if r.get("verdict") in ("broken", "weak")
    )
    for a in (disc.synthesis or {}).get("next_actions") or []:
        if not isinstance(a, dict) or not a.get("title"):
            continue
        key = matching.norm(str(a["title"]))
        if key in on_board:
            continue
        on_board.add(key)
        title, text = fit(str(a["title"]))
        # Matched on what is actually stored, so a shortened title is still
        # recognised the next time this runs.
        if matching.norm(title) in on_board - {key}:
            continue
        idea = Idea(
            project_id=disc.project_id,
            title=title,
            body=text,
            hypothesis=str(a.get("hypothesis") or ""),
            method=str(a.get("method") or ""),
            expected_signal=str(a.get("expected_signal") or ""),
            # An action out of a review exists because an axis did not hold.
            rationale=f"Came out of the review “{disc.topic[:110]}”."
            + (f" Weakest axes: {weakest}." if weakest else ""),
            effort=str(a.get("effort") or ""),
            source_paper_ids=list(disc.paper_ids or []),
            origin="discussion",
            origin_ref=disc.id,
            kind="proposal",
            status="seed",
            # A stress-test's actions build on the idea it tested.
            parent_id=disc.idea_id or "",
        )
        db.add(idea)
        made.append(idea)
    db.flush()
    return made
