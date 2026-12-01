#!/usr/bin/env python3
"""wb — talk to the research workbench from whatever repo you are in.

The workbench is a portfolio manager, so the moment you are actually working is
the moment you are somewhere else: in a repo, in a terminal, mid-thought. This
is the thin end of it. It knows which project you are in from the directory,
so nothing has to be selected.

    wb init                         connect this repo to the workbench (once)
    wb here                         where am I, and what is open
    wb sync                         fold new commits into the log
    wb capture "..."                a paper id, a URL, or just the idea
    wb know "calibration"           what my library already says about this
    wb papers "event detection"     search the library
    wb did "ran the ablation, no change"   log it; the workbench writes it up
    wb step -a "..." -o "..." -v success -s "..."
    wb ideas                        the board
    wb idea <id or words>           one idea in full, and how it got here
    wb idea <id> -n "..."           add a dated note to it
    wb log > NOTES.md               the whole research log
    wb open                         open the app on this project

Standard library only, so it runs anywhere python3 does — no venv, no install.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = os.environ.get("WORKBENCH_API", "http://127.0.0.1:8420")
TIMEOUT = float(os.environ.get("WORKBENCH_TIMEOUT", "600"))
# The checkout this file lives in — `wb` is a symlink into it, and resolve()
# follows the link, so the hint names wherever the user actually cloned it.
REPO = Path(__file__).resolve().parent.parent


# --------------------------------------------------------------------------
# plumbing
# --------------------------------------------------------------------------


class ApiDown(RuntimeError):
    pass


def call(path: str, method: str = "GET", body: dict | None = None, raw: bool = False):
    url = f"{API}/api{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            payload = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        try:
            detail = json.loads(detail).get("detail", detail)
        except json.JSONDecodeError:
            pass
        raise SystemExit(f"wb: {e.code} — {detail}")
    except urllib.error.URLError as e:
        raise ApiDown(
            f"cannot reach the workbench at {API} ({e.reason}).\n"
            f"     start it with:  cd {REPO} && make quickstart"
        ) from e
    return payload.decode("utf-8") if raw else json.loads(payload or b"{}")


def stream(path: str, body: dict):
    """Yield the events of a server-sent stream as they arrive.

    Written out by hand rather than pulled in from a library because `wb` is
    deliberately standard-library-only: it has to run in any repo, in any
    terminal, without a virtualenv.
    """
    req = urllib.request.Request(f"{API}/api{path}", data=json.dumps(body).encode(),
                                 method="POST")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            for raw in r:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                try:
                    yield json.loads(line[5:].strip())
                except json.JSONDecodeError:
                    continue
    except urllib.error.HTTPError as e:
        raise SystemExit(f"wb: {e.code} — {e.read().decode('utf-8', 'replace')[:300]}")
    except urllib.error.URLError as e:
        raise ApiDown(
            f"cannot reach the workbench at {API} ({e.reason}).\n"
            f"     start it with:  cd {REPO} && make quickstart"
        ) from e


def git(root: Path | None, *argv: str) -> str:
    """Run a git command, empty string on any failure — never raise at a caller
    that is only trying to enrich a log entry."""
    try:
        out = subprocess.run(
            ["git", "-C", str(root or Path.cwd()), *argv],
            capture_output=True, text=True, timeout=10,
        )
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def git_root(start: Path) -> Path | None:
    top = git(start, "rev-parse", "--show-toplevel")
    return Path(top) if top else None


def same_folder(a: str | Path, b: str | Path) -> bool:
    """One folder, however it is spelled: macOS does not mind ~/Github for ~/GitHub."""
    pa, pb = Path(a).expanduser(), Path(b).expanduser()
    try:
        return os.path.samefile(pa, pb)
    except OSError:
        return pa.resolve() == pb.resolve()


def detect_project(explicit: str = "") -> dict | None:
    """Which project is this directory? Repo binding first, then env, then the
    single-project case. Guessing wrong is worse than asking, so it stops there."""
    projects = call("/projects")
    if explicit:
        for p in projects:
            if explicit in (p["id"], p["key"]) or explicit.lower() in p["name"].lower():
                return p
        raise SystemExit(f"wb: no project matching '{explicit}'")

    env = os.environ.get("WORKBENCH_PROJECT")
    if env:
        for p in projects:
            if env in (p["id"], p["key"]):
                return p

    for cand in folder_candidates(Path.cwd()):
        for p in projects:
            if p.get("repo_path") and same_folder(p["repo_path"], cand):
                return p

    return projects[0] if len(projects) == 1 else None


def folder_candidates(cwd: Path) -> list[Path]:
    """Folders that may be bound, deepest first: this one and every one above
    it, so a sub-project folder (research-log/1.2) wins over its repo. Inside a
    linked git worktree the same place in the main checkout is tried too, since
    that is where the workbench reads the record."""
    cwd = cwd.resolve()
    out = [cwd, *cwd.parents]
    top = git_root(cwd)
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if top and common:
        main = Path(common).parent
        if not same_folder(main, top):
            try:
                rel = cwd.relative_to(top.resolve())
            except ValueError:
                rel = None
            if rel is not None:
                twin = main / rel
                out += [twin, *[q for q in twin.parents if q.is_relative_to(main)]]
    return out


def bind_target(here: bool = False) -> Path:
    """The folder `init`/`bind` connect: the git root, unless this folder is a
    sub-project (its own .research/project.json) or --here says so."""
    cwd = Path.cwd()
    if here or (cwd / ".research" / "project.json").is_file():
        return cwd
    return git_root(cwd) or cwd


def need_project(args) -> dict:
    p = detect_project(getattr(args, "project", "") or "")
    if p is None:
        listing = "\n".join(f"       {x['key']:24} {x.get('repo_path') or '—'}" for x in call("/projects"))
        raise SystemExit(
            "wb: this directory is not bound to a project.\n"
            f"     use --project <key>, set WORKBENCH_PROJECT, or bind it:\n"
            f"       wb bind <key>\n\n     projects:\n{listing}"
        )
    return p


# --------------------------------------------------------------------------
# output helpers
# --------------------------------------------------------------------------

BOLD, DIM, OFF = "\033[1m", "\033[2m", "\033[0m"
CYAN, GREEN, RED, YELLOW = "\033[36m", "\033[32m", "\033[31m", "\033[33m"


def plain(s: str) -> str:
    return s if sys.stdout.isatty() else ""


def head(text: str) -> None:
    print(f"\n{plain(BOLD)}{text}{plain(OFF)}")


def wrap(text: str, width: int = 92, indent: str = "  ") -> str:
    words, lines, cur = text.split(), [], ""
    for w in words:
        if len(cur) + len(w) + 1 > width:
            lines.append(cur)
            cur = w
        else:
            cur = f"{cur} {w}".strip()
    if cur:
        lines.append(cur)
    return "\n".join(indent + ln for ln in lines)


# --------------------------------------------------------------------------
# commands
# --------------------------------------------------------------------------


def acquire(path: Path, stale: float = 120.0) -> bool:
    """Exclusive-create a lock file. One retry, because the only lock we are
    willing to break is one a killed hook left behind."""
    for _ in range(2):
        try:
            fd = os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            return True
        except FileExistsError:
            try:
                if time.time() - path.stat().st_mtime < stale:
                    return False
                path.unlink()
            except OSError:
                return False
        except OSError:
            return False
    return False


def readme_summary(root: Path) -> str:
    """The repo's own words for what it is. A project whose first state says
    "Start" teaches nothing, and asking the user to retype their README at the
    moment they least want to is how a tool stops getting used."""
    for name in ("README.md", "README.rst", "README.txt", "README"):
        f = root / name
        if not f.is_file():
            continue
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        para: list[str] = []
        for line in text.splitlines():
            s = line.strip()
            if s.startswith("#") or s.startswith("![") or s.startswith("[!["):
                continue
            if not s:
                if para:
                    break
                continue
            para.append(s)
        if para:
            return " ".join(para)[:600]
    return ""


def cmd_init(args) -> int:
    """Stand a project up for this repo, in one command.

    Everything here is derivable from the directory, so nothing is asked: the
    name comes from the folder, the opening state from the README, the binding
    from the git root. Override any of it with a flag if the guess is wrong.
    """
    root = bind_target(getattr(args, "here", False))

    for p in call("/projects"):
        if p.get("repo_path") and same_folder(p["repo_path"], root):
            print(f"{plain(GREEN)}✓{plain(OFF)} already connected: {p['name']} {plain(DIM)}({p['key']}){plain(OFF)}")
            print(f"  {plain(DIM)}wb here{plain(OFF)} for where it stands")
            return 0

    name = " ".join(args.name).strip() or root.name.replace("_", " ").replace("-", " ").strip().title()
    summary = args.summary or readme_summary(root)
    r = call("/projects", "POST", {
        "name": name,
        "kind": args.kind,
        "repo_path": str(root),
        "start_title": args.state or "Where this repo stands today",
        "start_summary": summary or f"Opened from {root}. Nothing recorded yet.",
    })

    print(f"\n{plain(GREEN)}✓{plain(OFF)} {plain(BOLD)}{r['name']}{plain(OFF)}  {plain(DIM)}{r['key']}{plain(OFF)}")
    print(f"  bound to {root}")
    if r.get("loaded"):
        n = r["loaded"]
        print(f"  loaded its trajectory: {n['state']} states, {n['action']} actions, "
              f"{n['observation']} observations")
        print(f"  {plain(DIM)}the repo keeps the record; the workbench shows it and reloads when it changes{plain(OFF)}")
        print(f"\n  {plain(CYAN)}wb here{plain(OFF)}          where this stands\n")
        return 0
    if summary:
        print(f"  {plain(DIM)}opening state taken from your README{plain(OFF)}")
    print(f"\n  {plain(CYAN)}wb did \"...\"{plain(OFF)}   log what just happened")
    print(f"  {plain(CYAN)}wb here{plain(OFF)}          where this stands")
    print(f"  {plain(CYAN)}wb sync --hook{plain(OFF)}   fold commits in automatically\n")
    return 0


def cmd_sync(args) -> int:
    """Fold commits made since the last sync into the log.

    The marker only moves when something is actually logged, so a run that
    declines to log (too few commits for --every) leaves them pending rather
    than dropping them. That is what makes the git hook safe to fire on every
    single commit without turning the trajectory into a commit list.
    """
    root = git_root(Path.cwd())
    if root is None:
        raise SystemExit("wb: not a git repo — nothing to sync")
    try:
        p = detect_project(getattr(args, "project", "") or "")
    except ApiDown:
        if not args.hook:   # installing the hook needs no server
            raise
        p = None
    if p is not None and not p.get("log_here", True):
        # Not an error from a hook: the marker stays where it is, so nothing is
        # lost if logging is turned on later.
        if not args.quiet:
            print(f"wb: {p['name']} is read-only here — its repo keeps the record, and the next "
                  f"reload would erase this.\n     log it with the trajectory CLI in {p['repo_path']}")
        return 0 if args.quiet else 1
    if args.hook:
        print(f"{plain(GREEN)}✓{plain(OFF)} {install_hook(root, args.every)}")
        print(f"  {plain(DIM)}every {args.every} commits, one line in the log{plain(OFF)}")
        return 0
    p = need_project(args)

    # `git commit` x3 in a second fires three backgrounded hooks at once; without
    # this they all read the same pending set and log it three times over.
    lock = root / ".git" / "wb-sync.lock"
    if not acquire(lock):
        if not args.quiet:
            print(f"{plain(DIM)}another sync is already running{plain(OFF)}")
        return 0
    try:
        return _sync(args, p, root)
    finally:
        try:
            lock.unlink()
        except OSError:
            pass


def _sync(args, p: dict, root: Path) -> int:
    marker = root / ".git" / "wb-sync"
    last = marker.read_text(encoding="utf-8").strip() if marker.is_file() else ""
    # A rebase or a fresh clone can leave a sha this repo no longer has.
    if last and git(root, "rev-parse", "--verify", "--quiet", f"{last}^{{commit}}") == "":
        last = ""

    span = f"{last}..HEAD" if last else "HEAD"
    subjects = git(root, "log", span, "--no-merges", "--pretty=%s")
    commits = [s for s in subjects.splitlines() if s.strip()]
    head = git(root, "rev-parse", "HEAD")
    if not head:
        raise SystemExit("wb: no commits yet")

    if not commits:
        if not args.quiet:
            print(f"{plain(DIM)}up to date — no new commits{plain(OFF)}")
        return 0
    if len(commits) < args.every:
        if not args.quiet:
            print(f"{plain(DIM)}{len(commits)} pending, waiting for {args.every}{plain(OFF)}")
        return 0

    branch = git(root, "rev-parse", "--abbrev-ref", "HEAD") or "HEAD"
    base = last or git(root, "rev-parse", "--verify", "--quiet", f"{head}~{len(commits)}")
    stat = git(root, "diff", "--shortstat", base, head) if base else ""
    listing = "\n".join(f"- {c}" for c in commits[:40])

    if args.write_up:
        note = (f"{len(commits)} commits on {branch} since I last logged. {stat}\n{listing}\n\n"
                "Write this up as one step: what I did, what it changed, where it leaves the project.")
        call("/jobs", "POST", {
            "kind": "log_step",
            "payload": {"project_id": p["id"], "note": note, "provider": args.model or ""},
            "label": f"sync · {len(commits)} commits on {branch}",
            "project_id": p["id"],
        })
        made = "handed to the model — it lands shortly"
    else:
        call(f"/projects/{p['id']}/advance", "POST", {
            "action_title": f"{len(commits)} commit{'s' if len(commits) > 1 else ''} on {branch}",
            "observation_title": stat or "committed",
            "observation_summary": listing,
            "verdict": "neutral",
            "metrics": {},
            "new_state_title": "",   # code moving is not on its own a new state
            "from_state": "",
        })
        made = f"logged {len(commits)} commit{'s' if len(commits) > 1 else ''}"

    marker.write_text(head + "\n", encoding="utf-8")
    if not args.quiet:
        print(f"{plain(GREEN)}✓{plain(OFF)} {made}")
    return 0


HOOK = """#!/bin/sh
# Keep the research workbench in step with this repo. Batched: it only writes
# when {every} commits have piled up, so the trajectory stays readable.
command -v wb >/dev/null 2>&1 || exit 0
wb sync --quiet --every {every} >/dev/null 2>&1 &
exit 0
"""


def install_hook(root: Path, every: int) -> str:
    hooks = Path(git(root, "rev-parse", "--git-path", "hooks") or (root / ".git" / "hooks"))
    if not hooks.is_absolute():
        hooks = root / hooks
    hooks.mkdir(parents=True, exist_ok=True)
    path = hooks / "post-commit"
    body = HOOK.format(every=every)
    if path.is_file():
        existing = path.read_text(encoding="utf-8", errors="replace")
        if "wb sync" in existing:
            return f"already installed: {path}"
        path.write_text(existing.rstrip("\n") + "\n\n" + body.split("\n", 1)[1], encoding="utf-8")
    else:
        path.write_text(body, encoding="utf-8")
    path.chmod(0o755)
    return f"installed: {path}"


def show_roadmap(p: dict) -> None:
    """The road to the north star, as the repo's .research/roadmap.json has it,
    and what would make it clearer. Missing, it says how to start one."""
    try:
        r = call(f"/projects/{p['id']}/roadmap")
    except SystemExit:
        return
    src = r.get("source")
    if src == "missing":
        head("roadmap")
        print(f"  {plain(YELLOW)}!{plain(OFF)} no .research/roadmap.json — start the road to the north star:")
        print('    trajectory roadmap init --title "<end goal>" --metric "<how measured>" --target "<what counts>"')
        print(f"    {plain(DIM)}then `trajectory roadmap set <ID> ...` per item (research-workbench skill, “The roadmap”){plain(OFF)}")
        return
    if src == "error":
        head("roadmap")
        print(f"  {plain(RED)}✗{plain(OFF)} .research/roadmap.json: {r.get('error')}")
        return
    if src != "file":
        return
    nodes = r.get("nodes", [])
    count = {s: sum(1 for n in nodes if n["status"] == s) for s in ("done", "active", "blocked", "planned")}
    open_n = sum(1 for n in nodes if n["status"] != "rejected")
    head(f"roadmap  {count['done']}/{open_n} done · {count['active']} active · {count['blocked']} blocked"
         f"  {plain(DIM)}updated {r.get('updated') or '?'}{plain(OFF)}")
    print(f"  ★ {r['north_star']['title'][:100]}")
    for n in nodes:
        if n["status"] in ("active", "blocked"):
            mark = f"{plain(CYAN)}●{plain(OFF)}" if n["status"] == "active" else f"{plain(YELLOW)}■{plain(OFF)}"
            print(f"  {mark} {n['id']:<5} {n['title'][:80]}")
            if n.get("next"):
                print(f"          {plain(DIM)}next: {n['next'][:90]}{plain(OFF)}")
    for x in r.get("problems", []):
        print(f"  {plain(RED)}✗{plain(OFF)} {x}")
    for a in r.get("advice", []):
        print(f"  {plain(YELLOW)}→{plain(OFF)} {a['text']}")


def cmd_here(args) -> int:
    p = need_project(args)
    d = call(f"/digest?project={p['id']}")
    counts = d["counts"]

    print(f"\n{plain(BOLD)}{p['name']}{plain(OFF)}  {plain(DIM)}{p['key']}{plain(OFF)}")
    if p.get("repo_path"):
        print(f"{plain(DIM)}{p['repo_path']}{plain(OFF)}")
    print(
        f"  at {plain(CYAN)}{p['current_state'] or '—'}{plain(OFF)}"
        f"  ·  {counts['papers']} papers ({counts.get('unparsed', 0)} unread by the model)"
        f"  ·  {counts.get('open_ideas', 0)} open ideas"
        f"  ·  {counts['nodes']} logged steps"
    )

    if d["nudges"]:
        head("what would help most")
        for n in d["nudges"]:
            print(f"  {plain(CYAN)}→{plain(OFF)} {n['text']}")
            print(f"    {plain(DIM)}{n['why']}{plain(OFF)}")

    if p.get("repo_path"):
        show_roadmap(p)

    ideas = call(f"/ideas?project={p['id']}")
    live = [i for i in ideas if i["status"] in ("seed", "exploring")]
    if live:
        head(f"open ideas ({len(live)})")
        for i in live[:8]:
            mark = "◇" if i["kind"] == "spark" else "◈"
            print(f"  {mark} {i['title'][:88]}")

    if d["loose_ends"]:
        head(f"loose ends ({len(d['loose_ends'])})")
        for l in d["loose_ends"][:6]:
            print(f"  ? {l['text'][:88]}")
            print(f"    {plain(DIM)}{l['source']}{plain(OFF)}")
    print()
    return 0


def cmd_capture(args) -> int:
    p = need_project(args)
    text = " ".join(args.text).strip() or sys.stdin.read().strip()
    if not text:
        raise SystemExit("wb: nothing to capture")

    # Same rule as the app's capture box: an identifier is a paper, anything
    # else is an idea. One box, no mode to choose.
    import re

    first = text.split("\n")[0].strip()
    is_paper = "\n" not in text and (
        re.match(r"^(arxiv[:/])?\d{4}\.\d{4,5}(v\d+)?$", first, re.I)
        or re.search(r"\b10\.\d{4,9}/\S+", first)
        or re.match(r"^https?://\S+$", first, re.I)
    )

    if is_paper:
        r = call("/papers/add", "POST", {"ref": first, "project_id": p["id"]})
        state = "queued for reading" if r.get("queued") else "already in the library"
        print(f"{plain(GREEN)}✓{plain(OFF)} {r['paper']['title'][:80]}  {plain(DIM)}({state}){plain(OFF)}")
    else:
        lines = text.split("\n")
        r = call("/ideas", "POST", {
            "project_id": p["id"],
            # The whole line: the workbench takes a heading from it and keeps the rest.
            "title": lines[0].lstrip("-*• ").strip(),
            "body": "\n".join(lines[1:]).strip(),
            "kind": "spark",
        })
        print(f"{plain(GREEN)}✓{plain(OFF)} idea captured: {r['title'][:80]}")
    return 0


_KIND_LABEL = {"page": "p", "note": "note", "mark": "highlight",
               "advance": "parsed", "abstract": "abstract"}


def _where(hit: dict) -> str:
    kind = hit.get("kind", "")
    if kind == "page":
        return f"p{hit.get('page') or '?'}"
    if kind == "mark":
        return f"your highlight p{hit.get('page') or '?'}"
    return _KIND_LABEL.get(kind, kind)


def cmd_know(args) -> int:
    """What does my library already say about this? The question you actually
    have mid-task, answered without leaving the terminal.

    Searches the text of the papers — every page, plus your own notes and
    highlights and the parsed records — rather than their titles and abstracts.
    The difference is not marginal: a paper that spends its fifth section on
    calibration and never says the word up front is exactly the paper you were
    trying to remember owning.
    """
    p = detect_project(getattr(args, "project", "") or "")
    q = " ".join(args.query)
    scope = f"&project={p['id']}" if p and not args.all else ""
    res = call(f"/search?q={urllib.parse.quote(q)}{scope}&limit={args.limit}")

    if not res.get("papers"):
        print(f"nothing in the library matches {q!r}.")
        if res.get("remaining"):
            print(f"{plain(DIM)}({res['remaining']} papers still being indexed — try again "
                  f"in a moment){plain(OFF)}")
        print(f"{plain(DIM)}try:  wb find {q!r}   to search arXiv instead{plain(OFF)}")
        return 0

    loose = " (any of those words)" if res.get("matched") == "any" else ""
    head(f"{res['total']} in the library matching {q!r}{loose}")
    for paper in res["papers"]:
        print(f"\n  {plain(BOLD)}{paper['title'][:88]}{plain(OFF)}")
        print(f"  {plain(DIM)}{paper['author_line']}, {paper['year'] or 'n.d.'} · "
              f"{paper['n_hits']} match{'es' if paper['n_hits'] != 1 else ''}{plain(OFF)}")
        for hit in paper["hits"][:2]:
            snip = " ".join(hit["snippet"].split())
            snip = snip.replace("<<", plain(YELLOW)).replace(">>", plain(OFF))
            print(f"    {plain(CYAN)}{_where(hit):>16}{plain(OFF)}  {snip[:120]}")
    if res.get("remaining"):
        print(f"\n{plain(DIM)}{res['remaining']} papers still being indexed in the "
              f"background{plain(OFF)}")
    print()
    return 0


def cmd_ask(args) -> int:
    """Ask the library a question and get an answer that cites its sources."""
    p = detect_project(getattr(args, "project", "") or "")
    q = " ".join(args.query)
    body = {"messages": [{"role": "user", "content": q}],
            "project_id": "" if args.all else (p["id"] if p else "")}
    if args.model:
        body["provider"] = args.model

    head(q)
    sources: list[dict] = []
    for event in stream("/ask", body):
        kind = event.get("type")
        if kind == "sources":
            sources = event.get("sources") or []
            print(f"{plain(DIM)}reading {len(sources)} passages from "
                  f"{event.get('papers', 0)} papers{plain(OFF)}\n")
        elif kind == "delta":
            sys.stdout.write(event.get("text", ""))
            sys.stdout.flush()
        elif kind == "error":
            print(f"\n{plain(RED)}{event.get('error')}{plain(OFF)}")
            return 1
        elif kind == "done":
            cited = event.get("cited") or sources
            print(f"\n\n{plain(DIM)}sources{plain(OFF)}")
            for s in cited[:12]:
                loc = f"p{s['page']}" if s.get("page") else s.get("kind", "")
                print(f"  {plain(CYAN)}[{s['tag']}]{plain(OFF)} {s['title'][:66]} "
                      f"{plain(DIM)}{loc}{plain(OFF)}")
            print()
    return 0


def cmd_next(args) -> int:
    """Which paper you already own is worth reading next, and why."""
    p = need_project(args)
    res = call(f"/reading-queue?project={p['id']}&limit={args.limit}")
    if not res.get("queue"):
        print(res.get("reason") or "nothing queued.")
        return 0
    head(f"what to read next in {p['name']}")
    for i, item in enumerate(res["queue"], 1):
        pages = f"{item['pages']}p" if item["pages"] else ""
        flag = "" if item["guided"] else f" {plain(YELLOW)}·not read yet{plain(OFF)}"
        print(f"\n  {plain(BOLD)}{i}. {item['title'][:80]}{plain(OFF)}")
        print(f"     {plain(DIM)}{item['author_line']}, {item['year'] or 'n.d.'} "
              f"{pages}{plain(OFF)}{flag}")
        print(f"     {item['why']}")
    print(f"\n{plain(DIM)}ranked against: {', '.join(res.get('sources') or [])}{plain(OFF)}\n")
    return 0


def cmd_find(args) -> int:
    q = " ".join(args.query)
    res = call(f"/papers/search?q={urllib.parse.quote(q)}&limit={args.limit}")
    head(f"arXiv — {q!r}")
    for r in res["results"]:
        print(f"  {plain(CYAN)}{r.get('arxiv_id', ''):14}{plain(OFF)} {r['title'][:78]}")
    print(f"\n{plain(DIM)}add one with:  wb capture <id>{plain(OFF)}\n")
    return 0


def cmd_step(args) -> int:
    p = need_project(args)
    metrics: dict[str, object] = {}
    for m in args.metric or []:
        if "=" in m:
            k, v = m.split("=", 1)
            try:
                metrics[k.strip()] = float(v)
            except ValueError:
                metrics[k.strip()] = v.strip()
    r = call(f"/projects/{p['id']}/advance", "POST", {
        "action_title": args.action,
        "hypothesis": args.hypothesis or "",
        "observation_title": args.observation or "",
        "observation_summary": args.detail or "",
        "verdict": args.verdict,
        "metrics": metrics,
        "new_state_title": args.state or "",
        "from_state": args.From or "",
        "spent": {"human_h": args.human_h, "agent_h": args.agent_h, "machine_h": args.machine_h},
    })
    made = r["created"]
    print(f"{plain(GREEN)}✓{plain(OFF)} logged " + " → ".join(f"{k} {v}" for k, v in made.items()))
    print(f"  now at {plain(CYAN)}{r['current_state']}{plain(OFF)}")
    return 0


def cmd_did(args) -> int:
    """Log what just happened in one sentence.

    `wb step` wants the fields; this wants the sentence. It hands the note to
    the workbench, which writes it up as action → observation → state while you
    carry on. Nothing to fill in, which is the only reason a log survives a
    long project.
    """
    p = need_project(args)
    note = " ".join(args.text).strip() or sys.stdin.read().strip()
    if not note:
        raise SystemExit("wb: nothing to log")
    r = call("/jobs", "POST", {
        "kind": "log_step",
        "payload": {"project_id": p["id"], "note": note, "provider": args.model or ""},
        "label": f"log · {note.splitlines()[0][:56]}",
        "project_id": p["id"],
    })
    if not r.get("queued"):
        raise SystemExit("wb: the workbench would not take it")
    print(f"{plain(GREEN)}✓{plain(OFF)} handed over — it lands in the log shortly")
    print(f"  {plain(DIM)}wb jobs{plain(OFF)} to watch it")
    return 0


def cmd_ideas(args) -> int:
    p = need_project(args)
    ideas = call(f"/ideas?project={p['id']}")
    if args.status:
        ideas = [i for i in ideas if i["status"] == args.status]
    head(f"{len(ideas)} ideas · {p['name']}")
    for i in ideas:
        mark = {"seed": "◇", "exploring": "◈", "committed": "✓", "dropped": "×"}.get(i["status"], "·")
        col = {"committed": GREEN, "dropped": DIM}.get(i["status"], "")
        print(f"  {plain(col)}{mark} {i['title'][:86]}{plain(OFF)}")
        if i["hypothesis"]:
            print(f"    {plain(DIM)}{i['hypothesis'][:86]}{plain(OFF)}")
        n = len(i.get("notes") or [])
        print(f"    {plain(DIM)}{i['id']}  ·  {_local(i['created_at'])}"
              + (f"  ·  {n} note{'' if n == 1 else 's'}" if n else "") + plain(OFF))
    print()
    return 0


def _local(iso: str) -> str:
    """A stored UTC moment, in the clock on this machine's wall."""
    from datetime import datetime

    try:
        return datetime.fromisoformat(iso).astimezone().strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return iso


def cmd_idea(args) -> int:
    p = need_project(args)
    want = " ".join(args.which).strip()
    board = call(f"/ideas?project={p['id']}")
    hits = [i for i in board if i["id"] == want] or [
        i for i in board
        if want.lower() in "\n".join([i["title"], i["body"], i["hypothesis"],
                                      *(n["text"] for n in i.get("notes") or [])]).lower()]
    if not hits:
        raise SystemExit(f"wb: no idea matching '{want}' in {p['name']}")
    if len(hits) > 1:
        head(f"{len(hits)} ideas match")
        for i in hits:
            print(f"  {i['id']}  {i['title'][:70]}")
        print()
        return 1

    iid = hits[0]["id"]
    if args.note:
        call(f"/ideas/{iid}/notes", "POST", {"text": args.note})
    i = call(f"/ideas/{iid}")
    head(i["title"])
    print(f"  {plain(DIM)}{i['id']}  ·  {i['status']}{plain(OFF)}\n")
    for label, key in (("", "body"), ("starts from", "starts_from"), ("tests", "hypothesis"),
                       ("would run", "method"), ("would mean", "expected_signal"),
                       ("follows because", "rationale"), ("may fail because", "risk")):
        if i.get(key):
            print((f"{plain(DIM)}{label}{plain(OFF)}\n" if label else "") + f"{i[key]}\n")
    for e in i.get("trace") or []:
        moved = (e["changes"].get("status") or {}).get("to", "")
        what = {"captured": "written down", "edited": "reworded: " + ", ".join(e["changes"]),
                "status": f"now {moved}" if moved else "moved", "branched": f"branched: {e['text']}",
                "observed": f"result: {e['text']}"}.get(e["kind"], e["text"])
        print(f"  {plain(DIM)}{'~' if e['inferred'] else ' '}{_local(e['at'])}{plain(OFF)}  {what}")
    print()
    return 0


def cmd_jobs(args) -> int:
    r = call("/jobs?limit=15")
    head(f"{r['active']} running")
    for j in r["jobs"][:12]:
        col = {"done": GREEN, "error": RED, "running": CYAN}.get(j["status"], YELLOW)
        print(f"  {plain(col)}{j['status']:8}{plain(OFF)} {j['label'][:60]}")
        if j["detail"]:
            print(f"           {plain(DIM)}{j['detail'][:80]}{plain(OFF)}")
    print()
    return 0


def cmd_log(args) -> int:
    p = need_project(args)
    sys.stdout.write(call(f"/export/log?project={p['id']}", raw=True))
    return 0


def cmd_bind(args) -> int:
    """Point a project at this repo, so `wb here` works from inside it."""
    projects = call("/projects")
    match = next((p for p in projects if args.key in (p["id"], p["key"])), None)
    if match is None:
        raise SystemExit(f"wb: no project '{args.key}'")
    root = bind_target(getattr(args, "here", False))
    r = call(f"/projects/{match['id']}/bind", "POST", {"repo_path": str(root)})
    print(f"{plain(GREEN)}✓{plain(OFF)} {match['name']} ↔ {r['repo_path']}")
    if r.get("loaded"):
        n = r["loaded"]
        print(f"  loaded its trajectory: {n['state']} states, {n['action']} actions, "
              f"{n['observation']} observations")
    return 0


def cmd_open(args) -> int:
    p = detect_project(getattr(args, "project", "") or "")
    url = f"{API}/#/{args.view}"
    if p:
        # The app reads the active project from localStorage; nudge it via the
        # hash so the right project is showing when the window appears.
        url = f"{API}/#/{args.view}?project={p['key']}"
    subprocess.run(["open" if sys.platform == "darwin" else "xdg-open", url], check=False)
    print(url)
    return 0


def cmd_status(args) -> int:
    h = call("/health")
    ready = [k for k, v in h["providers_ready"].items() if v]
    print(f"workbench   {API}  {plain(GREEN)}up{plain(OFF)}")
    print(f"home        {h['home']}")
    print(f"models      {', '.join(ready) or 'none configured'}  (default: {h['chat_provider']})")
    print(f"library     {h['counts']['papers']} papers · {h['counts']['analyses']} parsed · "
          f"{h['counts']['projects']} projects")
    return 0


# --------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="wb", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", "-p", default="", help="project key (default: from this directory)")
    sub = ap.add_subparsers(dest="cmd")

    n = sub.add_parser("init", help="connect this repo to the workbench (once)")
    n.add_argument("name", nargs="*", help="project name (default: the folder name)")
    n.add_argument("--kind", default="research", choices=["research", "software"])
    n.add_argument("--state", default="", help="title of the opening state")
    n.add_argument("--summary", default="", help="opening state (default: your README)")
    n.add_argument("--here", action="store_true",
                   help="bind this folder, not the git root (a sub-project folder is bound anyway)")
    n.set_defaults(fn=cmd_init)

    y = sub.add_parser("sync", help="fold new commits into the log")
    y.add_argument("--hook", action="store_true", help="install a post-commit hook and stop")
    y.add_argument("--every", type=int, default=1, help="wait until this many commits are pending")
    y.add_argument("--write-up", "-w", action="store_true", help="have a model write it up")
    y.add_argument("--model", default="", help="provider for --write-up, e.g. local")
    y.add_argument("--quiet", "-q", action="store_true")
    y.set_defaults(fn=cmd_sync)

    sub.add_parser("here", help="where am I, and what is open").set_defaults(fn=cmd_here)
    sub.add_parser("status", help="is the workbench up, and what is configured").set_defaults(fn=cmd_status)
    sub.add_parser("jobs", help="background work").set_defaults(fn=cmd_jobs)

    c = sub.add_parser("capture", help="a paper id, a URL, or just the idea")
    c.add_argument("text", nargs="*")
    c.set_defaults(fn=cmd_capture)

    k = sub.add_parser("know", help="what my library already says about this")
    k.add_argument("query", nargs="+")
    k.add_argument("--all", action="store_true", help="search every project, not just this one")
    k.add_argument("--limit", type=int, default=8)
    k.set_defaults(fn=cmd_know)

    a = sub.add_parser("ask", help="ask the library, with citations")
    a.add_argument("query", nargs="+")
    a.add_argument("--all", action="store_true", help="every project, not just this one")
    a.add_argument("--model", default="", help="provider, e.g. local")
    a.set_defaults(fn=cmd_ask)

    n = sub.add_parser("next", help="what to read next, and why")
    n.add_argument("--limit", type=int, default=5)
    n.set_defaults(fn=cmd_next)

    f = sub.add_parser("find", help="search arXiv for things I do not have")
    f.add_argument("query", nargs="+")
    f.add_argument("--limit", type=int, default=10)
    f.set_defaults(fn=cmd_find)

    s = sub.add_parser("step", help="log an action → observation → state")
    s.add_argument("--action", "-a", required=True)
    s.add_argument("--hypothesis", "-y", default="")
    s.add_argument("--observation", "-o", default="")
    s.add_argument("--detail", "-d", default="")
    s.add_argument("--verdict", "-v", default="success",
                   choices=["success", "dead_end", "insight", "neutral", "pending"])
    s.add_argument("--state", "-s", default="", help="title of the resulting state")
    s.add_argument("--metric", "-m", action="append", help="name=value, repeatable")
    s.add_argument("--human-h", type=float, default=None, help="hours of people's time, if noted; never a guess")
    s.add_argument("--agent-h", type=float, default=None, help="hours agents worked on it")
    s.add_argument("--machine-h", type=float, default=None, help="hours devices ran for it, summed")
    s.add_argument("--from", dest="From", default="", help="branch from this state instead of the current one")
    s.set_defaults(fn=cmd_step)

    d = sub.add_parser("did", help="log what just happened, in one sentence")
    d.add_argument("text", nargs="*")
    d.add_argument("--model", default="", help="provider to write it up with, e.g. local")
    d.set_defaults(fn=cmd_did)

    i = sub.add_parser("ideas", help="the idea board")
    i.add_argument("--status", default="", choices=["", "seed", "exploring", "committed", "dropped"])
    i.set_defaults(fn=cmd_ideas)

    one = sub.add_parser("idea", help="one idea in full, with its trace")
    one.add_argument("which", nargs="+", help="its id, or words from it")
    one.add_argument("--note", "-n", default="", help="add a dated note first")
    one.set_defaults(fn=cmd_idea)

    sub.add_parser("log", help="the whole research log as markdown").set_defaults(fn=cmd_log)

    b = sub.add_parser("bind", help="bind a project to this repo")
    b.add_argument("key")
    b.add_argument("--here", action="store_true", help="bind this folder, not the git root")
    b.set_defaults(fn=cmd_bind)

    o = sub.add_parser("open", help="open the app here")
    o.add_argument("view", nargs="?", default="", choices=["", "library", "lineage", "clusters", "trajectory", "studio"])
    o.set_defaults(fn=cmd_open)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    if not getattr(args, "fn", None):
        ap.print_help()
        return 1
    try:
        return args.fn(args)
    except ApiDown as e:
        print(f"wb: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
