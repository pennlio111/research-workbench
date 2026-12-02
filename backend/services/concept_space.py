"""Your concepts, grouped by what they mean — and your papers by your concepts.

The concept map used to group concepts by the papers they share, which says
little while each concept sits on one or two papers. What a concept *means* is
the better guide: "credit assignment", "implicit credit assignment" and
"token-level credit assignment" belong together whether or not you marked them
in the same paper. So each concept is embedded — its name with your note on it
— by a local embedding model (bge-m3 by default: English and Chinese, run by
Ollama on this machine, no cost), and concepts close in meaning form a group.

Then the papers follow the concepts, not the other way round: a paper sits in
the group of the concepts that point to it most (marked or linked counts more
than merely naming it).

Vectors are kept on disk by text, so a concept is embedded once until its name
or note changes. When the model cannot be reached, grouping falls back to the
papers concepts share, and says so.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

import httpx

from .. import settings

# keep_alive: how long Ollama keeps the model in memory after the last call.
# Five minutes, then it unloads; never pinned ("-1") by the workbench.
DEFAULT = {"base_url": "http://127.0.0.1:11434", "model": "bge-m3", "keep_alive": "5m"}
# Concepts closer than this (cosine distance, average link) share a group.
# Tuned on short research phrases with bge-m3: 0.42 keeps "credit assignment"
# with its variants and apart from "meta-learning".
CUT = 0.42


def _cfg() -> dict[str, str]:
    c = settings.load_config().get("embedding") or {}
    return {"base_url": (c.get("base_url") or DEFAULT["base_url"]).rstrip("/").removesuffix("/v1"),
            "model": c.get("model") or DEFAULT["model"],
            "keep_alive": str(c.get("keep_alive") or DEFAULT["keep_alive"])}


def _cache_path():
    p = settings.home() / "cache"
    p.mkdir(parents=True, exist_ok=True)
    return p / "concept_vectors.json"


def _load() -> dict[str, list[float]]:
    try:
        return json.loads(_cache_path().read_text())
    except (OSError, ValueError):
        return {}


def embed(texts: list[str]) -> list[list[float]] | None:
    """Vectors for `texts`, from the cache or the model; None if the model
    cannot be reached."""
    cfg = _cfg()
    cache = _load()
    key = lambda t: hashlib.sha1(f"{cfg['model']}\n{t}".encode()).hexdigest()  # noqa: E731
    todo = [t for t in dict.fromkeys(texts) if key(t) not in cache]
    if todo:
        try:
            r = httpx.post(f"{cfg['base_url']}/api/embed", json={"model": cfg["model"], "input": todo, "keep_alive": cfg["keep_alive"]}, timeout=60)
            r.raise_for_status()
            for t, v in zip(todo, r.json()["embeddings"]):
                cache[key(t)] = v
            _cache_path().write_text(json.dumps(cache))
        except (httpx.HTTPError, KeyError, ValueError):
            return None
    return [cache[key(t)] for t in texts]


def _text(c: dict[str, Any]) -> str:
    """A concept as words to embed: its name, and what you wrote it is."""
    notes = " ".join([m.get("comment") or "" for m in c.get("marks") or []]
                     + [n.get("line") or "" for n in c.get("notes") or []])
    notes = re.sub(r"\[@?([^\]]*)\]\([^)]*\)", r"\1", notes)   # links as their names
    notes = re.sub(r"[#*_`>]", " ", notes)
    return " ".join(f"{c['name']}. {notes}".split())[:600]


def group(concepts: list[dict[str, Any]]) -> dict[str, Any]:
    """Groups of concept keys by meaning, best-connected first, each with the
    concept nearest its centre first; pairs close in meaning; and whether the
    meaning was used (False: fell back to shared papers)."""
    if not concepts:
        return {"groups": [], "near": [], "by_meaning": False}
    vecs = embed([_text(c) for c in concepts])
    keys = [c["key"] for c in concepts]
    if vecs is None or len(concepts) == 1:
        return {"groups": _by_papers(concepts) if vecs is None else [keys], "near": [], "by_meaning": vecs is not None}

    import numpy as np
    from sklearn.cluster import AgglomerativeClustering

    X = np.asarray(vecs, dtype=float)
    X /= np.linalg.norm(X, axis=1, keepdims=True) + 1e-9
    labels = AgglomerativeClustering(n_clusters=None, metric="cosine", linkage="average",
                                     distance_threshold=CUT).fit_predict(X)
    sims = X @ X.T
    groups: list[list[str]] = []
    for lab in sorted(set(labels), key=lambda l: -int((labels == l).sum())):
        idx = [i for i in range(len(keys)) if labels[i] == lab]
        centre = X[idx].mean(axis=0)
        idx.sort(key=lambda i: -float(X[i] @ centre))
        groups.append([keys[i] for i in idx])
    near = [[keys[i], keys[j], round(float(sims[i, j]), 3)]
            for i in range(len(keys)) for j in range(i + 1, len(keys)) if sims[i, j] >= 1 - CUT - 0.1]
    return {"groups": groups, "near": near, "by_meaning": True}


def _by_papers(concepts: list[dict[str, Any]]) -> list[list[str]]:
    """The fallback: concepts joined through the papers they share."""
    parent = {c["key"]: c["key"] for c in concepts}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    owner: dict[str, str] = {}
    for c in concepts:
        for pid in (c.get("marked") or []) + (c.get("linked") or []):
            if pid in owner:
                parent[find(c["key"])] = find(owner[pid])
            else:
                owner[pid] = c["key"]
    out: dict[str, list[str]] = {}
    for c in concepts:
        out.setdefault(find(c["key"]), []).append(c["key"])
    return sorted(out.values(), key=len, reverse=True)


def papers_into(groups: list[list[str]], concepts: list[dict[str, Any]]) -> dict[str, int]:
    """Each paper's group: the one whose concepts point to it most — marked
    or linked counts 1, merely naming it 0.4."""
    of = {k: i for i, g in enumerate(groups) for k in g}
    score: dict[str, dict[int, float]] = {}
    for c in concepts:
        g = of.get(c["key"])
        if g is None:
            continue
        for pid in (c.get("marked") or []) + (c.get("linked") or []):
            score.setdefault(pid, {}).setdefault(g, 0.0)
            score[pid][g] += 1.0
        for pid in c.get("names") or []:
            score.setdefault(pid, {}).setdefault(g, 0.0)
            score[pid][g] += 0.4
    return {pid: max(s, key=lambda g: (s[g], -g)) for pid, s in score.items()}
