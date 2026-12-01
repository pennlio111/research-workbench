#!/usr/bin/env python3
"""Refuse to ship a package that carries anything of yours.

Run by `make dist` on the zip it just built, before it says the zip is ready.
Two kinds of check:

  files      nothing that is data rather than code — a database, a PDF, an
             env file, a key, a backup, Claude's local settings — whatever
             its name says about itself
  contents   no secret you actually hold (every key in your workbench config
             is looked for, verbatim), no path into your home directory, no
             e-mail address of yours, nothing shaped like an API key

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
            for s in secrets:
                if s in text:
                    problems.append(f"{name}: contains one of the keys in your workbench config")
            for what, value in ident.items():
                if value in text:
                    problems.append(f"{name}: contains {what}")
            for what, rx in SHAPES.items():
                if rx.search(text):
                    problems.append(f"{name}: contains something shaped like {what}")
    if problems:
        print("  Not shipping it — the package carries something of yours:\n")
        for p in problems:
            print(f"      {p}")
        print()
        return 1
    print(f"  ✓ privacy check: {len(secrets)} key(s) of yours, your home path and e-mail looked for; none found")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: privacy_check.py <package.zip>", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(main(sys.argv[1]))
