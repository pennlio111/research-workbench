"""What was done in a project, and when: one plain list.

Read from what the repo already says — its trajectory, the dated lines of the
notes it lists, and its commits — and written nowhere. A date is only ever one
the record gives. Where a step was written up later, the day it happened is
used if the record names it; failing that it is shown as when it was logged,
and says so.
"""

from __future__ import annotations

import re
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Project, RepoSync, TNode
from . import repo, repo_sync

DATE = r"20\d\d-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?"
HEAD = re.compile(r"^#{1,6}\s+(.*\S)")
ROW = re.compile(r"^\s*\|(.+)\|\s*$")
ITEM = re.compile(rf"^\s*(?:(?:[-*+]|\d+[.)])\s+)?[*_]*\[?({DATE})\b")
HAPPENED = re.compile(rf"\bHappened\s+((?:by\s+)?({DATE})[^;\n]*)")
#: Generated from the trajectory, or not about what was done.
SKIP_KINDS = {"summary", "ideas"}
COMMITS = 500


def clean(s: str) -> str:
    """A line of Markdown as words."""
    s = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"[*`]+|(?<!\w)_+|_+(?!\w)", "", s)
    return re.sub(r"\s+", " ", s).strip(" \t-–—:,.|")


def _without(text: str, date: str) -> str:
    """The text with its date taken out, and the brackets that held only it."""
    t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text).replace(date, "", 1)
    t = re.sub(r"[(\[]\s*[,;:]?\s*[)\]]", "", t)
    t = re.sub(r"([(\[])\s*[,;:]\s*", r"\1", t)
    t = re.sub(r"\s*[,;:]\s*([)\]])", r"\1", t)
    t = re.sub(r"\s+([:;,.])(?=\s|$)", r"\1", t)
    return clean(t)


def dated_lines(text: str) -> list[dict[str, Any]]:
    """The dated headings, table rows and list items of a note."""
    out: list[dict[str, Any]] = []
    fence = ""
    header: list[str] = []
    for no, line in enumerate(text.splitlines(), 1):
        mark = re.match(r"\s*(```|~~~)", line)
        if mark and (not fence or fence == mark[1]):
            fence = "" if fence else mark[1]
            continue
        if fence:
            continue
        row = ROW.match(line)
        if not row:
            header = []
        h = HEAD.match(line)
        if h:
            d = re.search(rf"\b({DATE})\b", h[1])
            if d:
                out.append({"date": d[1], "text": _without(h[1], d[1]), "detail": "", "line": no})
        elif row:
            cells = [clean(c) for c in re.split(r"(?<!\\)\|", row[1])]
            if not header:
                header = [c.lower() for c in cells]
                continue
            d = re.match(rf"^({DATE})\b", cells[0]) if cells else None
            if not d:
                continue
            rest = list(range(1, len(cells)))
            # What was decided is the action; what led to it is why.
            lead = next((i for i in rest if i < len(header) and header[i] in ("decision", "action", "what was done")),
                        rest[0] if rest else 0)
            why = [cells[i] for i in rest if i != lead and cells[i] not in ("", "-")
                   and not (i < len(header) and header[i] in ("step", "ref", "before"))]
            refs = re.findall(r"\b[SAO]\d+\b", " ".join(cells[i] for i in rest
                                                        if i < len(header) and header[i] in ("step", "ref")))
            if rest and cells[lead]:
                out.append({"date": d[1], "text": cells[lead], "detail": " — ".join(why), "line": no, "refs": refs})
        else:
            d = ITEM.match(line)
            if d:
                body = _without(re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", line), d[1])
                # The first sentence is what was done; the note has the rest.
                first = clean(re.split(r"(?<=[.!?])\s", body)[0])
                out.append({"date": d[1], "text": first, "detail": "", "line": no})
    for e in out:
        e["text"] = e["text"][:280]
        e["detail"] = e["detail"][:400]
    return [e for e in out if e["text"]]


#: A change, as a result states one: "0.575 to 0.645", "42% → 48%", "+20pp".
_NUM = r"(?:\d+\s*h\s+)?(?:[-+−]?\d[\d.,]*\d|\d)\s*(?:%|(?:pp|pts?|s|ms|min|h|px|m|GB|MB|x)\b)?"
CHANGE = re.compile(rf"{_NUM}\s*(?:to\b|→|->)\s*{_NUM}|(?<![\w.+])\+\d[\d.]*\s*(?:%|pp\b|pts?\b|points\b|x\b)?")


def _metric(o: TNode | None) -> tuple[str, float, str, bool] | None:
    m = (o.payload or {}).get("primary_metric") if o is not None else None
    if not isinstance(m, dict) or not isinstance(m.get("name"), str):
        return None
    v = m.get("value")
    # Without a direction a difference is only a difference.
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not isinstance(m.get("higher_is_better"), bool):
        return None
    return m["name"], float(v), m.get("unit") if isinstance(m.get("unit"), str) else "", m["higher_is_better"]


def _gain(a: TNode, obs: dict[str, TNode], by_id: dict[str, TNode]) -> dict[str, Any] | None:
    """What this step gained, where the record can carry the claim.

    Measured: its key metric beat the last step back along its own line with
    the same one. Stated: it worked, and its result says what changed. A number
    with a plus in front, in a step that failed or was not judged, is neither.
    """
    o = obs.get(a.node_id)
    if o is None or o.status in ("dead_end", "pending"):
        return None
    now = _metric(o)
    cur, seen = by_id.get(a.parent), {a.node_id}
    while now and cur is not None and cur.parent and cur.parent not in seen:
        prev = by_id.get(cur.parent)
        if prev is None:
            break
        seen.add(prev.node_id)
        was = _metric(obs.get(prev.node_id))
        if was and was[0] == now[0] and was[2] == now[2]:
            if now[1] != was[1] and (now[1] > was[1]) == now[3]:
                return {"kind": "measured", "name": now[0].replace("_", " "), "from": was[1], "to": now[1],
                        "unit": now[2], "vs": prev.node_id, "spans": []}
            break   # the last one like it is the one to beat
        cur = by_id.get(prev.parent)
    spans = [m[0].strip() for m in CHANGE.finditer(o.title)] if o.status == "success" else []
    return {"kind": "stated", "spans": spans} if spans else None


def _told(a: TNode) -> tuple[str, str, str] | None:
    """`action.happened`: when it was done, kept apart from when it was logged."""
    h = (a.payload or {}).get("happened")
    at = h.get("at") if isinstance(h, dict) else None
    if not isinstance(at, str) or not re.match(DATE, at):
        return None
    to, said = h.get("to"), h.get("note")
    bits = [f"{at} to {to}"] if isinstance(to, str) and to and to != at else []
    bits += [said] if isinstance(said, str) and said else []
    return at, "at" if "T" in at else "day", ", ".join(bits)


def _steps(db: Session, p: Project) -> list[dict[str, Any]]:
    nodes = db.scalars(select(TNode).where(TNode.project_id == p.id, TNode.kind != "registry")).all()
    obs: dict[str, TNode] = {}
    for n in nodes:
        if n.kind == "observation":
            obs[n.parent] = n
    actions = [n for n in nodes if n.kind == "action"]
    together = Counter(a.created_at for a in actions)
    by_id = {n.node_id: n for n in nodes}
    out = []
    for a in actions:
        o = obs.get(a.node_id)
        at, when, note = a.created_at, "at", ""
        told = _told(a)
        m = None if told else HAPPENED.search(f"{o.summary if o else ''}\n{a.summary}")
        if told:
            at, when, note = told
        elif m:
            # As the record puts it, down to its doubts; but not how it was filed.
            at, when, note = m[2], "day", re.sub(r"\s*\((?:day only|local time)\)", "", m[1]).strip().rstrip(".")
            note = "" if note == m[2] else note
        elif together[a.created_at] > 1:
            when = "logged"   # several at one moment: that is when they were written down
        out.append({"at": at, "when": when, "note": note, "source": "step", "text": a.title,
                    "detail": o.title if o else "", "status": o.status if o else a.status, "refs": [a.node_id],
                    "path": "", "line": 0, "gain": _gain(a, obs, by_id)})
    return out


def _notes(db: Session, p: Project) -> list[dict[str, Any]]:
    card = repo_sync._card(db.get(RepoSync, p.id))
    out: list[dict[str, Any]] = []
    for n in repo_sync._items(card or {}, "notes"):
        kind, rel = repo_sync._text(n.get("kind")), repo_sync._text(n.get("path"))
        if kind in SKIP_KINDS:
            continue
        try:
            text = repo_sync.note(db, p, rel)["text"]
        except OSError:
            continue
        for e in dated_lines(text):
            out.append({"at": e["date"], "when": "day", "note": "", "text": e["text"], "detail": e["detail"],
                        "source": "decision" if kind == "decisions" else "note", "status": "",
                        "refs": e.get("refs") or [], "path": rel, "line": e["line"],
                        "title": repo_sync._text(n.get("title")) or rel})
    return out


def _commits(root: Path) -> list[dict[str, Any]]:
    if not repo.is_git_repo(root):
        return []
    try:
        r = subprocess.run(["git", "-C", str(root), "log", f"-n{COMMITS}", "--no-merges", "--pretty=%h%x1f%aI%x1f%s"],
                           capture_output=True, text=True, timeout=10, errors="replace")
    except (OSError, subprocess.SubprocessError):
        return []
    out = []
    for line in r.stdout.splitlines() if r.returncode == 0 else []:
        h, at, subject = (line.split("\x1f") + ["", ""])[:3]
        out.append({"at": at, "when": "at", "note": "", "source": "commit", "text": subject, "detail": "", "status": "",
                    "refs": [], "path": h, "line": 0})
    return out


def entries(db: Session, p: Project) -> dict[str, Any]:
    root = repo_sync.folder_of(p)
    steps = _steps(db, p)
    known = set(db.scalars(select(TNode.node_id).where(TNode.project_id == p.id)).all())
    rows = steps + (_notes(db, p) + _commits(root) if root is not None else [])
    seen: set[tuple] = set()
    out = []
    for e in rows:
        key = (e["source"], e["at"], e["text"])
        if key in seen:
            continue
        seen.add(key)
        e["refs"] = [r for r in e["refs"] if r in known]
        out.append(e)
    return {"entries": out, "bound": root is not None, "commit_limit": COMMITS}
