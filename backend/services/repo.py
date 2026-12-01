"""Everything needed to turn a folder on disk into a tracked project.

Setup that is split across a dialog, a terminal and a config file is setup
people abandon halfway, so the whole job lives here and runs from one call:
read the repo's own description, and wire its commits to the log.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

READMES = ("README.md", "README.rst", "README.txt", "README")

HOOK = """#!/bin/sh
# Keep the research workbench in step with this repo. Batched: one entry per
# {every} commits, so the trajectory does not turn into a commit list.
PATH="$HOME/.local/bin:$PATH"
command -v wb >/dev/null 2>&1 || exit 0
wb sync --quiet --every {every} >/dev/null 2>&1 &
exit 0
"""


def same_folder(a: str | Path, b: str | Path) -> bool:
    """Whether two paths are one folder, however they are spelled.

    macOS is case-insensitive and `Path.resolve()` keeps the spelling it was
    given, so ~/Github/x and ~/GitHub/x compare unequal as text.
    """
    if not str(a) or not str(b):
        return False
    pa, pb = Path(a).expanduser(), Path(b).expanduser()
    try:
        return os.path.samefile(pa, pb)
    except OSError:   # one of them is not there: text is all there is to go on
        return pa.resolve() == pb.resolve()


def real_spelling(path: str | Path) -> Path:
    """The path as the disk spells it, symlinks resolved."""
    p = Path(path).expanduser().resolve()
    out = Path(p.anchor)
    for part in p.parts[1:]:
        try:
            names = os.listdir(out)
        except OSError:
            names = [part]
        if part not in names:
            want = out / part
            part = next((n for n in names
                         if n.casefold() == part.casefold() and same_folder(out / n, want)), part)
        out = out / part
    return out


def readme_summary(root: Path, limit: int = 600) -> str:
    """The repo's own words for what it is.

    A project whose opening state reads "Start" teaches nothing and gives you
    nothing to branch from, and asking someone to retype their README at the
    moment they least want to is how a tool stops getting used.
    """
    for name in READMES:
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
            if s.startswith(("#", "![", "[![", "---", "===", ">")):
                continue
            if not s:
                if para:
                    break
                continue
            para.append(s)
        if para:
            return " ".join(para)[:limit]
    return ""


def pretty_name(root: Path) -> str:
    return root.name.replace("_", " ").replace("-", " ").strip().title() or root.name


def is_git_repo(root: Path) -> bool:
    return (root / ".git").exists()


def hooks_dir(root: Path) -> Path | None:
    """Honour core.hooksPath and worktrees rather than assuming .git/hooks."""
    try:
        out = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--git-path", "hooks"],
            capture_output=True, text=True, timeout=10,
        )
        if out.returncode != 0 or not out.stdout.strip():
            return None
        p = Path(out.stdout.strip())
        return p if p.is_absolute() else root / p
    except (OSError, subprocess.SubprocessError):
        return None


def start_repo(root: Path, name: str, description: str = "", readme: str = "", roadmap: str = "") -> None:
    """Make a new repo for a new project: the folder, `git init`, a README
    that says what the project is. Refuses a folder that already holds
    anything — that is an existing repo, and is used as one instead."""
    if root.exists() and (not root.is_dir() or any(root.iterdir())):
        raise ValueError(f"{root} already exists and is not empty — use it as an existing folder instead")
    root.mkdir(parents=True, exist_ok=True)
    text = readme.strip() + "\n" if readme.strip() else (
        f"# {name}\n" + (f"\n{description.strip()}\n" if description.strip() else ""))
    (root / "README.md").write_text(text, encoding="utf-8")
    if roadmap.strip():
        (root / "ROADMAP.md").write_text(roadmap.strip() + "\n", encoding="utf-8")
    try:
        subprocess.run(["git", "init", "-q"], cwd=root, check=True, capture_output=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        raise ValueError(f"could not run git init in {root}: {e}") from e


def hook_installed(root: Path) -> bool:
    """Whether commits in this repo fold into the log (our post-commit hook)."""
    hooks = hooks_dir(root) if is_git_repo(root) else None
    f = hooks / "post-commit" if hooks else None
    try:
        return bool(f and f.is_file() and "wb sync" in f.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return False


def install_commit_hook(root: Path, every: int = 3) -> str:
    """Add a post-commit hook that folds commits into the log.

    Never clobbers an existing hook: an unrelated one is appended to, and one
    of ours is left alone.
    """
    if not is_git_repo(root):
        return "no git repo — skipped"
    hooks = hooks_dir(root)
    if hooks is None:
        return "could not locate the hooks directory — skipped"
    try:
        hooks.mkdir(parents=True, exist_ok=True)
        path = hooks / "post-commit"
        body = HOOK.format(every=every)
        if path.is_file():
            existing = path.read_text(encoding="utf-8", errors="replace")
            if "wb sync" in existing:
                return "already installed"
            path.write_text(existing.rstrip("\n") + "\n\n" + body.split("\n", 1)[1], encoding="utf-8")
        else:
            path.write_text(body, encoding="utf-8")
        path.chmod(0o755)
    except OSError as e:
        return f"could not write the hook ({e.strerror}) — skipped"
    return f"installed · one entry per {every} commits"
