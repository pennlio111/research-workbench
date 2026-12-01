"""The trace: everything that happened, in both lanes.

The job queue already wrote down what the workbench did. The other half of the
trajectory was never written down at all — the half where somebody opens a
paper, spends thirty-one minutes in section 4, puts down eleven highlights,
asks two questions and leaves without reaching the conclusion. That half is
where reading efficiency lives, and it was invisible to the app and to anyone
the app might later ask for help.

So this module records one stream with both lanes in it, and offers it back at
three grains, because the three answer different questions:

    events      what happened, to the second.        "which page, when"
    episodes    one unbroken stretch of attention.   "how long on that paper"
    days        the shape of a working day.          "where does the time go"

Only the first is stored. The other two are folded out of it on read, so there
is one thing to keep correct and no derived state to fall out of date.

## The vocabulary

`VERBS` is small on purpose. The eventual reader of this data is a model being
asked "how should this app change so that reading gets faster and lands
deeper", and that question is answerable from twenty verbs and unanswerable
from two hundred bespoke event names. Adding one is a deliberate act: it should
name something you would say out loud about a reading session.

## The mirror on disk

Everything also lands in `~/.research-workbench/activity/YYYY-MM-DD.jsonl`,
anonymised. That folder is the copy meant to leave the machine, so the default
is that it cannot embarrass you: identifiers become stable salted digests, and
`meta` is filtered through an allow-list rather than a deny-list — a field
nobody has thought about is dropped, not kept. What survives is the structure,
which is the part that was interesting anyway: durations, page numbers, counts,
verbs, order.

Nothing in this module raises. A trace that can break the thing it is
observing is worse than no trace.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import threading
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

from sqlalchemy import select

from .. import settings

# --------------------------------------------------------------------------
# vocabulary
# --------------------------------------------------------------------------

#: What you can be doing. Grouped by the question each group answers.
YOUR_VERBS: dict[str, str] = {
    # attention — the ones that carry `ms`, and the reason this table exists
    "open": "opened a paper",
    "read": "time on a page",
    "revisit": "came back to a paper read before",
    "close": "left a paper",
    # depth — traces of actually engaging rather than passing over
    "mark": "put down a highlight",
    "note": "wrote a note",
    "ask": "asked the paper a question",
    "recall": "tested recall against marks",
    "compare": "put two papers side by side",
    "follow": "followed a citation",
    # navigation and curation — cheap, but they say what you were looking for
    "search": "ran a search",
    "filter": "narrowed a list",
    "star": "starred a paper",
    "tag": "tagged something",
    "file": "moved a paper between projects",
    "capture": "captured something new",
    "visit": "time on a screen",
    # work — the trajectory proper
    "step": "advanced the project",
    "idea": "recorded an idea",
}

#: What the workbench does on your behalf. These arrive from the job queue.
WORKBENCH_VERBS: dict[str, str] = {
    "parse": "read a paper into an advance record",
    "guide": "built the guided read",
    "cluster": "regrouped the library",
    "index": "indexed for search",
    "link": "traced lineage",
    "fetch": "retrieved a PDF",
    "summarise": "wrote a summary",
    "discuss": "ran the review room",
    "synthesise": "wrote a synthesis",
    "import": "imported a library",
    "other": "background work",
}

VERBS: dict[str, str] = {**YOUR_VERBS, **WORKBENCH_VERBS}

#: The verbs that mean attention was on something for a while. Everything the
#: effort figures are built from comes from these, so a verb joining this set
#: changes what "time spent reading" means — do it on purpose.
TIMED = {"read", "visit", "ask", "recall", "compare"}

#: Job kinds, as the queue names them, mapped onto the vocabulary above. A kind
#: nobody has mapped lands on "other" rather than inventing a verb, so the
#: vocabulary stays a closed set even as the queue grows.
JOB_VERBS: dict[str, str] = {
    "parse_paper": "parse",
    "parse": "parse",
    "analyze_paper": "parse",
    "analyse_paper": "parse",
    "guide_paper": "guide",
    "make_guide": "guide",
    "guide": "guide",
    "cluster": "cluster",
    "cluster_papers": "cluster",
    "recluster": "cluster",
    "reindex": "index",
    "index": "index",
    "search_index": "index",
    "link_papers": "link",
    "lineage": "link",
    "relink": "link",
    "fetch_pdf": "fetch",
    "summarize_paper": "summarise",
    "summarise_paper": "summarise",
    "summarize": "summarise",
    "discussion": "discuss",
    "run_discussion": "discuss",
    "synthesis": "synthesise",
    "zotero_import": "import",
    "import_bundle": "import",
}


def verb_for_job(kind: str) -> str:
    if kind in JOB_VERBS:
        return JOB_VERBS[kind]
    # Fall back on the shape of the name — `parse_missing`, `guide_batch` and
    # friends arrive later and should not all land on "other".
    head = (kind or "").split("_")[0]
    return JOB_VERBS.get(head, "other")


# --------------------------------------------------------------------------
# writing
# --------------------------------------------------------------------------

_lock = threading.Lock()

#: How long a pause before you count as having left. Fifteen minutes is the
#: gap that separates "went to make coffee, still reading this" from "came
#: back to it the following afternoon", and both of those want to be one
#: episode and two episodes respectively.
IDLE_GAP = timedelta(minutes=15)

MAX_MS = 6 * 60 * 60 * 1000  # a single event claiming more than six hours is a bug


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def clean(e: dict[str, Any]) -> dict[str, Any] | None:
    """One event from the outside, made safe to store — or None if it is junk.

    The browser is the main caller and a browser can send anything, including
    a dwell of four hours accumulated by a laptop lid closing on an open paper.
    """
    verb = str(e.get("verb") or "").strip()
    if verb not in VERBS:
        return None
    ms = int(e.get("ms") or 0)
    return {
        "at": str(e.get("at") or "")[:32] or _now(),
        "session_id": str(e.get("session_id") or "")[:40],
        "actor": "workbench" if e.get("actor") == "workbench" else "you",
        "verb": verb,
        "object_type": str(e.get("object_type") or "")[:24],
        "object_id": str(e.get("object_id") or "")[:64],
        "project_id": str(e.get("project_id") or "")[:64],
        "paper_id": str(e.get("paper_id") or "")[:64],
        "surface": str(e.get("surface") or "")[:24],
        "ms": max(0, min(ms, MAX_MS)),
        "n": max(0, min(int(e.get("n") or 0), 1_000_000)),
        "meta": e.get("meta") if isinstance(e.get("meta"), dict) else {},
    }


def record(events: Iterable[dict[str, Any]]) -> int:
    """Persist a batch, and mirror it to disk. Never raises."""
    from ..db import SessionLocal
    from ..models import Event

    rows = [c for c in (clean(e) for e in events) if c]
    if not rows:
        return 0
    try:
        db = SessionLocal()
        try:
            db.add_all([Event(**r) for r in rows])
            db.commit()
        finally:
            db.close()
    except Exception:
        return 0
    _mirror(rows)
    return len(rows)


def emit(verb: str, **fields: Any) -> None:
    """Record one event from inside the server. Convenience over `record`."""
    record([{"verb": verb, **fields}])


# --------------------------------------------------------------------------
# the mirror on disk
# --------------------------------------------------------------------------

#: Kept at every level: none of these can carry a title, a query, or a
#: sentence lifted out of a paper.
SAFE_META = {
    "page", "pages", "of", "color", "tool", "kind", "model", "provider",
    "status", "ok", "rank", "hits", "k", "scope", "mode", "dock", "tab",
    "cached", "background", "local", "seconds", "chars", "words", "turns",
    "beacons", "level", "direction", "reason", "coverage", "route",
    # Says that `ms` is unknown rather than zero — the difference matters a
    # great deal to anything averaging these, so it travels with the row.
    "backfilled",
}

#: Kept when anonymising loosely, dropped at `strict`: harmless on their own,
#: but a venue plus a year plus a page count narrows a paper a long way.
SHAPE_META = {"year", "venue", "npages", "section", "tag", "tags", "terms", "cluster"}

_salt_cache: str | None = None


def _salt() -> str:
    """A per-install secret, so the digests are not a rainbow table away from
    the ids they stand for. Written once, then read."""
    global _salt_cache
    if _salt_cache is not None:
        return _salt_cache
    p = settings.activity_dir() / ".salt"
    try:
        if p.exists():
            _salt_cache = p.read_text("utf-8").strip()
        if not _salt_cache:
            _salt_cache = secrets.token_hex(16)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(_salt_cache, "utf-8")
            try:
                p.chmod(0o600)
            except OSError:
                pass
    except OSError:
        # An unwritable home is not a reason to stop tracing; it is a reason
        # for this process's digests to be stable only for this process.
        _salt_cache = _salt_cache or secrets.token_hex(16)
    return _salt_cache


def pseudonym(value: str, prefix: str = "") -> str:
    if not value:
        return ""
    digest = hashlib.blake2s(f"{_salt()}:{value}".encode(), digest_size=6).hexdigest()
    head = prefix or (value.split("_")[0] if "_" in value else "id")
    return f"{head}_{digest}"


def anonymise(row: dict[str, Any], level: str) -> dict[str, Any]:
    """The row as it should appear in the folder on disk."""
    if level == "off":
        return {"v": 1, **row}

    keep = SAFE_META if level == "strict" else (SAFE_META | SHAPE_META)
    meta = {k: v for k, v in (row.get("meta") or {}).items() if k in keep}
    return {
        "v": 1,
        "at": row["at"],
        "session": pseudonym(row["session_id"], "ses"),
        "actor": row["actor"],
        "verb": row["verb"],
        "object_type": row["object_type"],
        "object": pseudonym(row["object_id"]),
        "project": pseudonym(row["project_id"], "prj"),
        "paper": pseudonym(row["paper_id"], "pap"),
        "surface": row["surface"],
        "ms": row["ms"],
        "n": row["n"],
        "meta": meta,
    }


def _mirror(rows: list[dict[str, Any]]) -> None:
    cfg = settings.load_config().get("activity") or {}
    if not cfg.get("log_to_disk", True):
        return
    level = str(cfg.get("anonymise") or "hashed")
    try:
        d = settings.activity_dir()
        d.mkdir(parents=True, exist_ok=True)
        # One file per UTC day, named for the day, so a range is a glob and a
        # retention sweep is a handful of unlinks.
        by_day: dict[str, list[str]] = defaultdict(list)
        for r in rows:
            by_day[r["at"][:10]].append(json.dumps(anonymise(r, level), ensure_ascii=False))
        with _lock:
            for day, lines in by_day.items():
                with (d / f"{day}.jsonl").open("a", encoding="utf-8") as fh:
                    fh.write("\n".join(lines) + "\n")
    except Exception:
        pass


def sweep(keep_days: int | None = None) -> int:
    """Drop trace files older than the retention window. Returns how many went."""
    cfg = settings.load_config().get("activity") or {}
    days = keep_days if keep_days is not None else int(cfg.get("keep_days") or 0)
    if days <= 0:
        return 0
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
    gone = 0
    try:
        for p in settings.activity_dir().glob("*.jsonl"):
            if p.stem < cutoff:
                p.unlink()
                gone += 1
    except OSError:
        pass
    return gone


def folder() -> dict[str, Any]:
    """Where the trace is written and how much of it there is — the answer to
    "so where does this actually go", asked from the settings screen."""
    d = settings.activity_dir()
    cfg = settings.load_config().get("activity") or {}
    files: list[Path] = []
    try:
        files = sorted(d.glob("*.jsonl"))
    except OSError:
        pass
    return {
        "path": str(d),
        "files": len(files),
        "bytes": sum((f.stat().st_size for f in files), 0) if files else 0,
        "first_day": files[0].stem if files else "",
        "last_day": files[-1].stem if files else "",
        "log_to_disk": bool(cfg.get("log_to_disk", True)),
        "anonymise": str(cfg.get("anonymise") or "hashed"),
        "keep_days": int(cfg.get("keep_days") or 0),
    }


# --------------------------------------------------------------------------
# the job queue's lane
# --------------------------------------------------------------------------

_attached = False


def attach_to_jobs() -> None:
    """Mirror finished background work into the trace.

    Registered as a queue listener rather than written into the queue itself:
    the queue's business is running work, and it already broadcasts every
    status change to anyone who wants one.
    """
    global _attached
    if _attached:
        return
    _attached = True

    from . import jobs

    def on_job(payload: dict[str, Any]) -> None:
        # Only the end of a job is an event. Queued and running are states, and
        # the queue is already the place to watch those.
        if payload.get("status") not in ("done", "error"):
            return
        started, finished = payload.get("started_at") or "", payload.get("finished_at") or ""
        ms = 0
        try:
            if started and finished:
                ms = max(0, int((datetime.fromisoformat(finished) - datetime.fromisoformat(started))
                                .total_seconds() * 1000))
        except ValueError:
            pass
        result = payload.get("result") or {}
        emit(
            verb_for_job(payload.get("kind") or ""),
            actor="workbench",
            at=finished or _now(),
            session_id=_server_session,
            object_type="job",
            object_id=payload.get("id") or "",
            project_id=payload.get("project_id") or "",
            paper_id=payload.get("paper_id") or "",
            surface="workbench",
            ms=min(ms, MAX_MS),
            n=int(result.get("count") or result.get("papers") or 0),
            meta={
                "kind": payload.get("kind") or "",
                "status": payload.get("status") or "",
                "ok": payload.get("status") == "done",
                **{k: v for k, v in result.items() if k in SAFE_META | SHAPE_META},
            },
        )

    jobs.on_change(on_job)


#: One id for the lifetime of this server process, so the workbench's own
#: events group the way yours do.
_server_session = f"srv_{os.getpid():d}_{secrets.token_hex(3)}"


# --------------------------------------------------------------------------
# reading back — events
# --------------------------------------------------------------------------


def _window(days: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")


def events(db, *, days: float = 7, project_id: str = "", actor: str = "",
           paper_id: str = "", limit: int = 2000) -> list[Any]:
    from ..models import Event

    stmt = select(Event).where(Event.at >= _window(days))
    if project_id:
        stmt = stmt.where(Event.project_id == project_id)
    if actor:
        stmt = stmt.where(Event.actor == actor)
    if paper_id:
        stmt = stmt.where(Event.paper_id == paper_id)
    return list(db.scalars(stmt.order_by(Event.at.desc()).limit(limit)).all())


# --------------------------------------------------------------------------
# reading back — episodes
# --------------------------------------------------------------------------


def _parse(at: str) -> datetime:
    try:
        d = datetime.fromisoformat(at.replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.now(timezone.utc)


def episodes(rows: list[Any]) -> list[dict[str, Any]]:
    """Fold events into unbroken stretches of attention.

    An episode is the unit a person would name: "that hour on the AgentBench
    paper on Tuesday". Events belong to the same one while they share a
    session, share a subject, and are not separated by a gap long enough to
    mean you got up and left. Everything the page shows about effort is
    computed here rather than stored, so there is nothing to keep in sync.

    Bucketed by paper where there is one, and by surface where there is not —
    twenty minutes of moving around the library is as real a stretch of the
    working day as twenty minutes inside a PDF, and hiding it would make the
    day's total quietly wrong.
    """
    lanes: dict[tuple[str, str, str], list[Any]] = defaultdict(list)
    for e in rows:
        subject = e.paper_id or f"@{e.surface or 'app'}"
        lanes[(e.session_id, e.actor, subject)].append(e)

    out: list[dict[str, Any]] = []
    for (session_id, actor, subject), items in lanes.items():
        items.sort(key=lambda e: e.at)
        run: list[Any] = []
        for e in items:
            if run and _parse(e.at) - _parse(run[-1].at) > IDLE_GAP:
                out.append(_episode(session_id, actor, subject, run))
                run = []
            run.append(e)
        if run:
            out.append(_episode(session_id, actor, subject, run))

    out.sort(key=lambda ep: ep["start"], reverse=True)
    return out


def _episode(session_id: str, actor: str, subject: str, run: list[Any]) -> dict[str, Any]:
    verbs: dict[str, int] = defaultdict(int)
    pages: set[int] = set()
    for e in run:
        verbs[e.verb] += 1
        page = (e.meta or {}).get("page")
        if isinstance(page, int) and page > 0:
            pages.add(page)

    # Attention is the sum of the timed verbs, not end-minus-start: a stretch
    # with a nine-minute pause in the middle of it is one episode, and those
    # nine minutes were not spent reading.
    #
    # The workbench's lane is exempt from the verb filter: every job carries a
    # real start and finish, so all of its milliseconds are time it genuinely
    # spent, whatever the verb happens to be called.
    machine = actor == "workbench"
    attention = sum(e.ms for e in run if machine or e.verb in TIMED)
    marks = verbs.get("mark", 0)
    asks = verbs.get("ask", 0) + verbs.get("recall", 0)
    notes = verbs.get("note", 0)

    return {
        "session_id": session_id,
        "actor": actor,
        "paper_id": subject if not subject.startswith("@") else "",
        "surface": subject[1:] if subject.startswith("@") else (run[0].surface or "reader"),
        "project_id": next((e.project_id for e in run if e.project_id), ""),
        "start": run[0].at,
        "end": run[-1].at,
        "ms": attention,
        # Wall-clock, kept beside attention because the difference between them
        # is itself a reading fact: a long span with little attention in it is
        # a paper you kept returning to and bouncing off.
        "span_ms": max(0, int((_parse(run[-1].at) - _parse(run[0].at)).total_seconds() * 1000)),
        "events": len(run),
        "pages": sorted(pages),
        "verbs": dict(verbs),
        "marks": marks,
        "notes": notes,
        "asks": asks,
        # Depth is a judgement about an encounter with a *paper*. A clustering
        # job does not have one, and neither does four minutes spent moving
        # around the library — labelling those "glanced" would put a reading
        # verdict on something nobody was reading.
        "depth": _depth(attention, marks, notes, asks, len(pages))
                 if not machine and not subject.startswith("@") else "",
        # True when nothing in this stretch was actually timed — reconstructed
        # from marks and notes that predate the trace. The page has to say so:
        # a zero here means "unknown", and quietly averaging it in with real
        # measurements would poison the one number this whole page is for.
        "measured": any(e.ms for e in run),
    }


def _depth(ms: int, marks: int, notes: int, asks: int, pages: int) -> str:
    """What kind of encounter this was.

    Not a score — a name, because the useful move afterwards differs by kind
    and a number between 0 and 1 would not tell you which. `touched` is the one
    to watch: it is a paper you opened, gave real minutes to, and left no mark
    on, which over a fortnight is the clearest signal the app has that
    something about that paper was not working.
    """
    minutes = ms / 60000
    engaged = marks + notes * 2 + asks * 2
    if minutes < 1 and engaged == 0:
        return "glanced"
    if engaged == 0:
        return "touched"
    if engaged >= 8 or (minutes >= 20 and engaged >= 4):
        return "studied"
    if engaged >= 3 or pages >= 6:
        return "worked"
    return "skimmed"


# --------------------------------------------------------------------------
# reading back — days
# --------------------------------------------------------------------------


def days(rows: list[Any], span: int = 14, offset_min: int = 0) -> list[dict[str, Any]]:
    """The shape of each of the last `span` days, empty ones included.

    Empty days are in the list on purpose: a strip with the gaps drawn is a
    picture of a working rhythm, and one that silently closes them up is a
    picture of nothing.

    `offset_min` is the reader's distance from UTC, in minutes, and it is not a
    nicety. Everything here is stored in UTC, and a page whose entire subject is
    "where did your day go" that draws its day boundary at 5pm local time is
    answering a question nobody asked. The browser knows the offset; it sends
    it; every bucket in this function is shifted by it before its date is taken.
    """
    shift = timedelta(minutes=offset_min)
    today = (datetime.now(timezone.utc) + shift).date()
    index = {
        (today - timedelta(days=i)).isoformat(): {
            "day": (today - timedelta(days=i)).isoformat(),
            "you_ms": 0, "workbench_ms": 0, "marks": 0, "asks": 0,
            "papers": set(), "events": 0,
        }
        for i in range(span)
    }
    for e in rows:
        slot = index.get((_parse(e.at) + shift).date().isoformat())
        if slot is None:
            continue
        slot["events"] += 1
        if e.verb in TIMED:
            slot["you_ms" if e.actor == "you" else "workbench_ms"] += e.ms
        elif e.actor == "workbench":
            slot["workbench_ms"] += e.ms
        if e.verb == "mark":
            slot["marks"] += 1
        if e.verb in ("ask", "recall"):
            slot["asks"] += 1
        if e.paper_id:
            slot["papers"].add(e.paper_id)

    out = []
    for slot in index.values():
        out.append({**slot, "papers": len(slot["papers"])})
    out.sort(key=lambda d: d["day"])
    return out


def totals(rows: list[Any], eps: list[dict[str, Any]]) -> dict[str, Any]:
    yours = [e for e in rows if e.actor == "you"]
    reading = [ep for ep in eps if ep["actor"] == "you" and ep["paper_id"]]
    verbs: dict[str, int] = defaultdict(int)
    for e in yours:
        verbs[e.verb] += 1

    measured = [ep for ep in reading if ep["measured"]]
    read_ms = sum(ep["ms"] for ep in reading)
    papers = {ep["paper_id"] for ep in reading}
    measured_papers = {ep["paper_id"] for ep in measured}
    by_depth: dict[str, int] = defaultdict(int)
    for ep in reading:
        by_depth[ep["depth"]] += 1

    return {
        "read_ms": read_ms,
        "workbench_ms": sum(ep["ms"] for ep in eps if ep["actor"] == "workbench"),
        "papers": len(papers),
        "episodes": len(reading),
        "marks": verbs.get("mark", 0),
        "notes": verbs.get("note", 0),
        "asks": verbs.get("ask", 0) + verbs.get("recall", 0),
        "searches": verbs.get("search", 0),
        "steps": verbs.get("step", 0) + verbs.get("idea", 0),
        # The headline efficiency number: minutes of attention per paper that
        # got at least a mark on it. Papers you bounced off are excluded from
        # the numerator's benefit but counted in `touched` below, which is
        # where the improvement actually has to come from.
        "minutes_per_paper": round(read_ms / 60000 / max(1, len(measured_papers)), 1) if measured_papers else 0.0,
        # How much of the window is reconstruction rather than measurement.
        # Shown beside every figure derived from `ms`, because until the trace
        # has been running a while that is most of them.
        "measured_episodes": len(measured),
        "measured_papers": len(measured_papers),
        "by_depth": dict(by_depth),
        "touched_away": by_depth.get("touched", 0) + by_depth.get("glanced", 0),
    }


# --------------------------------------------------------------------------
# history that predates the trace
# --------------------------------------------------------------------------


def backfill(db, *, limit_days: int = 400) -> dict[str, int]:
    """Reconstruct what can honestly be reconstructed from what was already kept.

    A library with a year behind it should not open onto an empty page just
    because the trace was switched on this morning. Most of the record already
    existed, scattered across the tables that happened to need it: every
    highlight knows the day it was drawn, every note knows when it was written,
    every job knows how long it took.

    What cannot be recovered is duration — nothing before today wrote down how
    long anyone looked at anything — so backfilled events carry `ms: 0` and
    `backfilled: true` rather than a plausible guess. The episode fold still
    gives them a *span*, which is a real observation (first mark to last mark)
    rather than an invented one, and the page labels the difference. A number
    this data is going to be used to reason about must not be one we made up.

    Idempotent: a second run adds nothing, because every synthesised event
    carries the id of the row it came from and those are checked first.
    """
    from ..models import Annotation, Event, Idea, Job, Note, TNode

    seen = {
        row for row in db.scalars(
            select(Event.object_id).where(Event.meta["backfilled"].as_boolean().is_(True))
        ).all() if row
    }
    floor = (datetime.now(timezone.utc) - timedelta(days=limit_days)).isoformat(timespec="seconds")

    batch: list[dict[str, Any]] = []
    counts: dict[str, int] = defaultdict(int)

    def add(verb: str, actor: str, at: str, obj_type: str, obj_id: str,
            meta: dict[str, Any] | None = None, **rest: Any) -> None:
        if not obj_id or obj_id in seen or not at or at < floor:
            return
        seen.add(obj_id)
        counts[verb] += 1
        batch.append({
            "verb": verb, "actor": actor, "at": at,
            # One session per actor per day. The real boundary — a stretch at
            # the desk — was never recorded, and a day is the coarsest honest
            # stand-in; the fifteen-minute gap rule then splits it into
            # episodes that look much like the real ones.
            "session_id": f"bf_{actor}_{at[:10]}",
            "object_type": obj_type, "object_id": obj_id,
            "ms": 0, "n": 0, **rest,
            "meta": {**(meta or {}), "backfilled": True},
        })

    for a in db.scalars(select(Annotation).where(Annotation.created_at >= floor)).all():
        if a.origin == "ai":
            continue  # a beacon the guide placed is the workbench's work, and the job already said so
        add("mark", "you", a.created_at, "annotation", a.id,
            paper_id=a.paper_id, surface="reader",
            meta={"page": (a.page or 0) + 1, "color": a.color, "kind": a.kind})

    for n in db.scalars(select(Note).where(Note.created_at >= floor)).all():
        verb = "ask" if n.kind in ("ask", "thread") else "note"
        add(verb, "you", n.created_at, "note", n.id,
            paper_id=n.paper_id, project_id=n.project_id, surface="reader",
            meta={"kind": n.kind, "model": n.model or ""})

    for t in db.scalars(select(TNode).where(TNode.created_at >= floor, TNode.kind != "registry")).all():
        add("step", "you", t.created_at, "node", t.id,
            project_id=t.project_id, surface="trajectory",
            meta={"kind": t.kind, "status": t.status})

    for i in db.scalars(select(Idea).where(Idea.created_at >= floor)).all():
        add("idea", "you", i.created_at, "idea", i.id,
            project_id=i.project_id, surface="studio",
            meta={"kind": i.kind})

    for j in db.scalars(select(Job).where(Job.created_at >= floor)).all():
        at = j.finished_at or j.created_at
        ms = 0
        try:
            if j.started_at and j.finished_at:
                ms = max(0, int((_parse(j.finished_at) - _parse(j.started_at)).total_seconds() * 1000))
        except ValueError:
            pass
        add(verb_for_job(j.kind), "workbench", at, "job", j.id,
            project_id=j.project_id, paper_id=(j.payload or {}).get("paper_id") or "",
            surface="workbench", ms=min(ms, MAX_MS),
            meta={"kind": j.kind, "status": j.status,
                  "ok": j.status == "done"})

    stored = 0
    for i in range(0, len(batch), 400):
        stored += record(batch[i:i + 400])
    return {"stored": stored, **counts}
