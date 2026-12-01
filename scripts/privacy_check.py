#!/usr/bin/env python3
"""Refuse to ship a package that carries anything of yours.

Run by `make dist` on the zip it just built, before it says the zip is ready,
and by the pre-push hook (scripts/hooks/pre-push) on what a push would publish.
Three kinds of check:

  files      nothing that is data rather than code — a database, a PDF, an
             env file, a key, a backup, Claude's local settings — whatever
             its name says about itself
  contents   no secret you actually hold (every key in your workbench config
             is looked for, verbatim), no path into your home directory, no
             e-mail address of yours, nothing shaped like an API key, and
             nothing from ~/.research-workbench/privacy_terms.txt (one term a
             line: a real e-mail, a machine name, anything else of yours)
  library    nothing from your own library: a paper title, an author, a
             project name or an idea title from your workbench database —
             except what ships in the tutorial (backend/demo/tutorial.json)

It prints what it found and where, never the secret itself, and exits 1 on any
finding. It only reads; nothing it is given is changed.
"""

from __future__ import annotations

import fnmatch
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

FORBIDDEN = [
    "*.db", "*.db-*", "*.sqlite", "*.sqlite3", "*.pdf", "*.env", ".env*", "*.pem", "*.key",
    "*.p12", "id_rsa*", "*/.claude/*", ".claude/*", "*/config.json", "*/backups/*",
    "*/files/pap_*", "*/.research-workbench/*", "*.log", "*/build/*", "*/node_modules/*",
    "*/.venv/*", "*/frontend/dist/*",
]

SHAPES = {
    "an API key": re.compile(r"\b(sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|"
                             r"github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})"),
}

MAX_BYTES = 5 * 1024 * 1024


def secrets_you_hold() -> list[str]:
    """Every api_key/passcode value in the workbench config, as written there."""
    home = Path(os.environ.get("RESEARCH_WORKBENCH_HOME", Path.home() / ".research-workbench")).expanduser()
    out: list[str] = []

    def walk(node):
        if isinstance(node, dict):
            for k, v in node.items():
                if isinstance(v, str) and len(v) >= 8 and any(s in k.lower() for s in ("key", "secret", "token", "pass")):
                    out.append(v)
                else:
                    walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    for name in ("config.json", "auth.json"):
        try:
            walk(json.loads((home / name).read_text()))
        except (OSError, ValueError):
            pass
    return out


def _home() -> Path:
    return Path(os.environ.get("RESEARCH_WORKBENCH_HOME", Path.home() / ".research-workbench")).expanduser()


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s.lower()).strip()


def private_terms() -> list[str]:
    """Your own list of things never to publish, one a line (# for comments)."""
    try:
        lines = (_home() / "privacy_terms.txt").read_text("utf-8").splitlines()
    except OSError:
        return []
    return [t.strip() for t in lines if t.strip() and not t.strip().startswith("#")]


def your_library() -> dict[str, list[str]]:
    """What your library holds, as the strings that would give it away. Read
    only; empty when there is no database."""
    db_path = _home() / "workbench.db"
    if not db_path.exists():
        return {}
    import sqlite3
    out: dict[str, list[str]] = {"paper title": [], "author": [], "project": [], "idea": []}
    try:
        db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        for (t,) in db.execute("select title from papers"):
            if t and len(t.split()) >= 4:
                out["paper title"].append(_norm(t)[:60])
        for (a,) in db.execute("select authors from papers"):
            for n in re.findall(r'"([^"]{8,})"', a or ""):
                if len(n.split()) >= 2:
                    out["author"].append(_norm(n))
        for name, key in db.execute("select name, key from projects"):
            out["project"] += [_norm(x) for x in (name, key) if x and len(x) >= 6]
        for (t,) in db.execute("select title from ideas"):
            if t and len(t.split()) >= 5:
                out["idea"].append(_norm(t)[:50])
        db.close()
    except sqlite3.Error:
        return {}
    return {k: sorted(set(v)) for k, v in out.items()}


def library_problems(files: dict[str, str]) -> list[str]:
    """Which of `files` (name -> text) carry something from your library."""
    lib = your_library()
    if not lib:
        return []
    shipped = " ".join(_norm(t) for n, t in files.items() if n.endswith("demo/tutorial.json"))
    tut = Path("backend/demo/tutorial.json")
    if tut.exists():
        shipped += " " + _norm(tut.read_text("utf-8", "replace"))
    found = []
    for name, text in files.items():
        if name.endswith("demo/tutorial.json") or name.endswith("package-lock.json"):
            continue
        t = _norm(text)
        for kind, values in lib.items():
            for v in values:
                if v in shipped:
                    continue
                hit = re.search(r"\b" + re.escape(v) + r"\b", t) if kind in ("author", "project") else v in t
                if hit:
                    found.append(f"{name}: names a {kind} from your library ({v[:40]!r})")
    return found


def identity() -> dict[str, str]:
    """What would identify you: your home path, and your git e-mail."""
    found = {"your home directory path": str(Path.home())}
    try:
        email = subprocess.run(["git", "config", "user.email"], capture_output=True, text=True).stdout.strip()
        if email:
            found["your git e-mail"] = email
    except OSError:
        pass
    return found


def main(path: str) -> int:
    problems: list[str] = []
    secrets = secrets_you_hold()
    ident = identity()
    terms = private_terms()
    texts: dict[str, str] = {}
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            name = info.filename
            if name.endswith("/"):
                continue
            if any(fnmatch.fnmatch(name, pat) or fnmatch.fnmatch("/" + name, pat) for pat in FORBIDDEN):
                problems.append(f"{name}: a data file, not code")
                continue
            if info.file_size > MAX_BYTES:
                problems.append(f"{name}: {info.file_size // 1024} KB — too big to be code")
            data = z.read(info)
            if b"\0" in data[:4096]:
                continue  # an icon or other binary; nothing to read in it
            text = data.decode("utf-8", "replace")
            texts[name] = text
            for t in terms:
                if t.lower() in text.lower():
                    problems.append(f"{name}: contains a term from your privacy_terms.txt")
            for s in secrets:
                if s in text:
                    problems.append(f"{name}: contains one of the keys in your workbench config")
            for what, value in ident.items():
                if value in text:
                    problems.append(f"{name}: contains {what}")
            for what, rx in SHAPES.items():
                if rx.search(text):
                    problems.append(f"{name}: contains something shaped like {what}")
    problems += library_problems(texts)
    if problems:
        print("  Not shipping it — the package carries something of yours:\n")
        for p in problems:
            print(f"      {p}")
        print()
        return 1
    lib = your_library()
    print(f"  ✓ privacy check: {len(secrets)} key(s) of yours, your home path and e-mail, {len(terms)} private term(s)"
          f" and {sum(len(v) for v in lib.values())} things from your library looked for; none found")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: privacy_check.py <package.zip>", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(main(sys.argv[1]))
