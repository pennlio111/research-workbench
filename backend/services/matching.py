"""Fuzzy title matching, used to resolve extracted references against the library."""

from __future__ import annotations

import re
from difflib import SequenceMatcher

_PUNCT = re.compile(r"[^a-z0-9 ]+")
_WS = re.compile(r"\s+")
_STOP = {"a", "an", "the", "of", "for", "and", "with", "on", "in", "to", "via", "using"}


def norm(title: str) -> str:
    s = (title or "").lower()
    s = _PUNCT.sub(" ", s)
    return _WS.sub(" ", s).strip()


def tokens(title: str) -> set[str]:
    return {t for t in norm(title).split() if t not in _STOP and len(t) > 2}


def score(a: str, b: str) -> float:
    """Blend of token overlap and sequence similarity.

    Token overlap alone matches unrelated papers that share jargon; sequence
    similarity alone is brittle to subtitle differences. Together they behave.
    """
    na, nb = norm(a), norm(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return 0.0
    jaccard = len(ta & tb) / len(ta | tb)
    containment = len(ta & tb) / min(len(ta), len(tb))
    seq = SequenceMatcher(None, na, nb).ratio()
    return round(0.4 * jaccard + 0.3 * containment + 0.3 * seq, 4)


def best_match(title: str, candidates: list, *, threshold: float = 0.62) -> tuple[object | None, float]:
    """`candidates` are objects with `.title`. Returns (candidate, score)."""
    best, best_s = None, 0.0
    for c in candidates:
        s = score(title, getattr(c, "title", "") or "")
        if s > best_s:
            best, best_s = c, s
    if best_s >= threshold:
        return best, best_s
    return None, best_s

