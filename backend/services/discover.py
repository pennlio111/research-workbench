"""The discover feed: each week, what is new near each project's thread.

What's new (services/whatsnew) answers "what has the field done lately?" when
you ask it. The feed asks it for you, once a week per project, and keeps the
answer: a short list of recent papers from a top venue or lab (or already well
cited) that sit close to the project — and closest to the papers in it you
rated best — each with its abstract and a quick comment from the model on
whether and why to read it. You keep a find (it goes into the library and the
project, to read) or dismiss it (it is never brought back to that project).

How a find is ranked, so the feed can say why it sits where it does:

    venue · labs · cited · recent   the outside signals, as What's new scores them
    like yours                      up to +4 for closeness to your best-rated
                                    papers in the project (TF-IDF cosine of
                                    title and abstract) — your judgement steers it

"Your best-rated papers" are read from what you have said about them: your
verdict's score first (claims that held, challenges that survived), then your
star rating, then whether you starred it, then how much you marked it up.

It runs weekly in the off-peak hours unless pulled now (POST
/discover/{project}/pull). Nothing is added to the library until you keep it.
"""

from __future__ import annotations

import re
import threading
from datetime import date, datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..models import Anchor, Annotation, FeedItem, Job, Paper, Project, ProjectPaper, Thought, utcnow
from . import ingest, llm, precapture, prompts, usage, whatsnew

EVERY_DAYS = 7
RETRY_HOURS = 6      # a run whose searches all failed tries again this soon
MONTHS = 6
PER_RUN = 8          # finds kept per run, best first
BEST_N = 5           # your best papers used to steer it
LIKE_MAX = 4.0


# ---- your judgement ---------------------------------------------------------

_ROW = re.compile(r"^- \[@(Claim|Challenge|Compare):[^\]]*\]\([^)\s]+\)\s*→\s*(.*)$")


def take_score(body: str) -> float | None:
    """Your verdict as a number out of 5, as the app shows it (Verdict.takeScore):
    every claim you judged and every challenge you put, a full point where it
    held or survived, half where it partly did, none where it failed or fell."""
    full = half = judged = 0
    for line in (body or "").split("\n")[1:]:
        m = _ROW.match(line)
        if not m or m.group(1) == "Compare":
            continue
        t = m.group(2).strip()
        one = re.match(r"^holds\?\s*(✓|✗|\?|◐)\s*(—|$)", t)
        mark = one.group(1) if one else t[:1]
        if mark == "✓":
            full += 1
        elif mark in ("◐", "?") and (one or re.match(r"^(◐|\?\s*(unclear|—))", t)):
            half += 1
        elif mark == "✗":
            pass
        else:
            continue
        judged += 1
    if not judged:
        return None
    return round(5 * (full + 0.5 * half) / judged, 1)


def best_papers(db: Session, project_id: str, n: int = BEST_N) -> list[dict[str, Any]]:
    """The project's papers you rated best, best first — with what the rating was."""
    papers = list(db.scalars(select(Paper).join(ProjectPaper, ProjectPaper.paper_id == Paper.id)
                             .where(ProjectPaper.project_id == project_id)).all())
    if not papers:
        return []
    ids = [p.id for p in papers]
    verdict: dict[str, float] = {}
    for t, pid in db.execute(select(Thought, Anchor.target_id).join(Anchor, Anchor.thought_id == Thought.id)
                             .where(Anchor.target_kind == "paper", Anchor.target_id.in_(ids), Thought.archived == 0)
                             .order_by(Thought.updated_at.desc())).all():
        if "verdict" in (t.tags or []) and pid not in verdict:
            s = take_score(t.body or "")
            if s is not None:
                verdict[pid] = s
    marks = dict(db.execute(select(Annotation.paper_id, func.count()).where(
        Annotation.paper_id.in_(ids), Annotation.origin != "ai").group_by(Annotation.paper_id)).all())

    def rank(p: Paper) -> tuple:
        mine = verdict.get(p.id)
        rated = float(p.rating or 0)
        return (mine if mine is not None else rated if rated else 0.0, 1 if p.starred else 0, int(marks.get(p.id, 0)))

    out = []
    for p in sorted(papers, key=rank, reverse=True)[:n]:
        mine = verdict.get(p.id)
        because = (f"your verdict {mine}/5" if mine is not None else f"rated {p.rating}/5" if p.rating
                   else "starred" if p.starred else f"{marks.get(p.id, 0)} marks" if marks.get(p.id) else "in the project")
        out.append({"id": p.id, "title": p.title, "abstract": (p.abstract or "")[:600], "because": because})
    return out


# ---- the run ----------------------------------------------------------------

def _key(c: dict[str, Any]) -> str:
    return precapture._key(c)


def _like(best: list[dict[str, Any]], cands: list[dict[str, Any]]) -> list[float]:
    """How close each candidate is to your best papers: the highest cosine of
    title + abstract against any of them, 0 to 1."""
    if not best or not cands:
        return [0.0] * len(cands)
    try:
        from sklearn.feature_extraction.text import TfidfVectorizer
        from sklearn.metrics.pairwise import cosine_similarity
    except ImportError:  # pragma: no cover
        return [0.0] * len(cands)
    docs = [f"{b['title']} {b['abstract']}" for b in best] + \
           [f"{c.get('title') or ''} {c.get('abstract') or ''}" for c in cands]
    try:
        X = TfidfVectorizer(stop_words="english", sublinear_tf=True, ngram_range=(1, 2), min_df=1).fit_transform(docs)
    except ValueError:
        return [0.0] * len(cands)
    sims = cosine_similarity(X[len(best):], X[:len(best)])
    return [float(row.max()) if row.size else 0.0 for row in sims]


def _comments(topic: str, best: list[dict[str, Any]], finds: list[dict[str, Any]]) -> tuple[dict[int, dict], str]:
    spec = prompts.REGISTRY["discover_comment"]
    lines = []
    for i, c in enumerate(finds):
        ab = (c.get("abstract") or "").replace("\n", " ")[:700]
        when = (c.get("meta") or {}).get("publication_date") or c.get("year") or ""
        lines.append(f"[{i}] {c['title']} · {c.get('venue') or '—'} · {when} — {ab}")
    best_lines = "\n".join(f"- {b['title']} ({b['because']})" for b in best) or "(none rated yet)"
    try:
        data, res = llm.complete_json(spec.render(topic=topic, best=best_lines, candidates="\n".join(lines)),
                                      system=spec.system, task=spec.task,
                                      temperature=spec.temperature, max_tokens=spec.max_tokens)
    except llm.LLMError:
        return {}, ""
    out: dict[int, dict] = {}
    for item in data.get("notes") or []:
        if not isinstance(item, dict):
            continue
        try:
            n = int(item.get("n"))
        except (TypeError, ValueError):
            continue
        if 0 <= n < len(finds):
            read = str(item.get("read") or "").strip().lower()
            out[n] = {"comment": str(item.get("comment") or "").strip(),
                      "read": read if read in ("must", "worth", "skim") else ""}
    return out, res.model


# One project searches at a time: eight projects' queries at once is what
# OpenAlex answers with nothing (rate-limited), and the runs are not urgent.
_one_at_a_time = threading.Lock()


def run(db: Session, project_id: str, *, months: int = MONTHS,
        progress: Any = None) -> dict[str, Any]:
    """Look for this week's finds for one project and keep them as new feed items."""
    say = progress or (lambda _m: None)
    say("waiting for the other projects' searches")
    with _one_at_a_time:
        return _run(db, project_id, months=months, say=say)


def _run(db: Session, project_id: str, *, months: int, say: Any) -> dict[str, Any]:
    project = db.get(Project, project_id)
    if project is None:
        return {"found": 0, "detail": "no such project"}
    topic = whatsnew.topic_of(db, project_id)
    best = best_papers(db, project_id)
    if best:
        topic += "\nThe papers the researcher rated best in it: " + "; ".join(b["title"] for b in best)
    window = round(months * 30.5)
    since = (date.today() - timedelta(days=window)).isoformat()

    known = set(db.scalars(select(FeedItem.key).where(FeedItem.project_id == project_id)).all())
    model = ""
    with usage.track(project_id, task="discover"):
        say("planning the searches")
        queries, _landmarks, model = precapture._plan(topic)
        say(f"searching OpenAlex · {len(queries)} queries")
        cands = whatsnew._gather(queries, since)
        qualified = [(c, whatsnew.signals(c)) for c in cands]
        qualified = [(c, s) for c, s in qualified if whatsnew.passes(s)]
        # Not what the feed has brought before (kept, dismissed or waiting), nor
        # what is already in your library.
        fresh = []
        for c, s in qualified:
            if _key(c) in known or ingest.find_duplicate(db, c):
                continue
            fresh.append((c, s))
        fresh = fresh[:whatsnew.MAX_SCREEN]
        say(f"{len(fresh)} new and well placed · screening for the topic")
        kept, screen_model = whatsnew._screen(topic, [c for c, _ in fresh]) if fresh else ([], "")
        model = screen_model or model
        picks = [(fresh[i][0], fresh[i][1], why) for i, why in kept]
        likes = _like(best, [c for c, _, _ in picks])
        scored = []
        for (c, s, why), like in zip(picks, likes):
            parts = whatsnew.score(c, s, window)
            parts["like_yours"] = round(LIKE_MAX * min(1.0, like * 2.5), 2)
            parts["total"] = round(parts["total"] + parts["like_yours"], 2)
            scored.append((c, s, why, parts))
        scored.sort(key=lambda x: x[3]["total"], reverse=True)
        scored = scored[:PER_RUN]
        say(f"writing a quick comment on {len(scored)}")
        notes, comment_model = _comments(topic, best, [c for c, _, _, _ in scored]) if scored else ({}, "")
        model = comment_model or model

    now = utcnow()
    for i, (c, s, why, parts) in enumerate(scored):
        note = notes.get(i, {})
        db.add(FeedItem(
            project_id=project_id, key=_key(c), ref=precapture._ref(c), title=c["title"],
            authors=(c.get("authors") or [])[:8], year=int(c.get("year") or 0),
            date=(c.get("meta") or {}).get("publication_date") or "", venue=c.get("venue") or "",
            url=c.get("url") or "", abstract=(c.get("abstract") or "")[:2000],
            signals={"top_venue": s["venue"], "labs": s["labs"], "cited": s["cited"],
                     "citations": c.get("citation_count") or 0, "read": note.get("read", "")},
            score=parts, why=why, comment=note.get("comment", ""), model=model,
            stage="new", run_at=now, created_at=now, updated_at=now,
        ))
    meta = dict(project.meta or {})
    # No candidates at all means the searches failed (OpenAlex down or
    # refusing), not a quiet week: say so, and try again in a few hours.
    failed = not cands
    meta["discover"] = {"at": now, "found": len(scored), "candidates": len(cands), "model": model,
                        "best": [b["title"] for b in best], "failed": failed}
    project.meta = meta
    db.commit()
    detail = (f"the search found nothing to look at for {project.name} — trying again in {RETRY_HOURS}h" if failed
              else f"{len(scored)} new for {project.name}" if scored else f"nothing new for {project.name} this week")
    return {"found": len(scored), "candidates": len(cands), "qualified": len(qualified), "detail": detail,
            "model": model, "titles": [c["title"] for c, _, _, _ in scored]}


# ---- the week ---------------------------------------------------------------

def last_run(project: Project) -> datetime | None:
    at = ((project.meta or {}).get("discover") or {}).get("at") or ""
    try:
        t = datetime.fromisoformat(at.replace("Z", "+00:00"))
        return t if t.tzinfo else t.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def next_run(project: Project) -> datetime | None:
    last = last_run(project)
    if not last:
        return None
    failed = ((project.meta or {}).get("discover") or {}).get("failed")
    return last + (timedelta(hours=RETRY_HOURS) if failed else timedelta(days=EVERY_DAYS))


def watching(p: Project) -> bool:
    """Whether this project wants the weekly feed. Some work is local — a
    project about your own data has no frontier to chase — so it can be
    turned off per project (Project settings, or its Discover tab)."""
    return not (p.meta or {}).get("discover_off")


def _active(db: Session, p: Project) -> bool:
    from ..models import RepoSync
    from . import repo_sync

    return repo_sync.effective_status(p, db.get(RepoSync, p.id)) == "active"


def _eligible(db: Session, *, include_off: bool = False) -> list[Project]:
    from ..api.portability import TUTORIAL_KEY

    has_papers = set(db.scalars(select(ProjectPaper.project_id).distinct()).all())
    return [p for p in db.scalars(select(Project)).all()
            if p.key != TUTORIAL_KEY and _active(db, p) and p.id in has_papers
            and (include_off or watching(p))]


def tick() -> int:
    """Called each minute by the release loop: queue this week's run for every
    project whose last one is a week old (held to off-peak hours)."""
    from ..db import SessionLocal
    from . import jobs

    db = SessionLocal()
    queued = 0
    try:
        now = datetime.now(timezone.utc)
        for p in _eligible(db):
            nxt = next_run(p)
            if nxt and nxt > now:
                continue
            busy = db.scalar(select(Job).where(Job.kind == "discover", Job.status.in_(["queued", "running"]),
                                               Job.project_id == p.id))
            if busy:
                continue
            if jobs.enqueue("discover", {"project_id": p.id, "scheduled": True}, label=f"discover feed · {p.name}",
                            project_id=p.id, coalesce_key=f"discover:{p.id}", offpeak=True):
                queued += 1
    finally:
        db.close()
    return queued
