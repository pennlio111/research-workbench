"""Clustering over the library.

Default is TF-IDF -> truncated SVD -> KMeans, with k chosen by silhouette. That
needs no API and no model download, and on a few hundred papers it produces
groupings that hold up. A pure term-frequency mode is also available when you
want groups defined by literal vocabulary rather than latent structure.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from typing import Any

import numpy as np
from sklearn.cluster import KMeans
from sklearn.decomposition import PCA, TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.manifold import TSNE
from sklearn.metrics import silhouette_score
from sklearn.preprocessing import normalize

# Words that are everywhere in ML papers and therefore discriminate nothing.
DOMAIN_STOPWORDS = {
    "paper", "papers", "method", "methods", "approach", "approaches", "propose",
    "proposed", "proposes", "novel", "new", "results", "result", "show", "shows",
    "shown", "demonstrate", "demonstrates", "state", "art", "performance",
    "experiments", "experimental", "experiment", "using", "used", "use", "based",
    "model", "models", "task", "tasks", "work", "works", "study", "studies",
    "framework", "achieve", "achieves", "achieved", "significantly", "improve",
    "improves", "improvement", "training", "train", "trained", "dataset",
    "datasets", "data", "learning", "learn", "neural", "network", "networks",
    "algorithm", "algorithms", "problem", "problems", "present", "presents",
    "introduce", "introduces", "evaluate", "evaluation", "existing", "prior",
    "recent", "recently", "large", "small", "high", "low", "better", "best",
}


class NotEnoughData(RuntimeError):
    pass


def doc_for(paper, analysis=None, *, use_fulltext: bool = False) -> str:
    """The text that represents a paper for clustering.

    Title is repeated because it carries the most signal per token; the parsed
    advance record, when present, is denser than the abstract.
    """
    bits = [paper.title or "", paper.title or "", paper.abstract or ""]
    if analysis is not None:
        bits += [
            analysis.key_advance or "",
            analysis.problem or "",
            analysis.action or "",
            " ".join(analysis.keywords or []),
            " ".join(analysis.methods or []),
            " ".join(analysis.datasets or []),
        ]
    bits.append(" ".join(t.name for t in getattr(paper, "tags", []) or []))
    if use_fulltext and paper.fulltext:
        bits.append(paper.fulltext[:20000])
    return "\n".join(b for b in bits if b)


def _vectorizer(n_docs: int, ngram_max: int = 2) -> TfidfVectorizer:
    stop = list(set(TfidfVectorizer(stop_words="english").get_stop_words()) | DOMAIN_STOPWORDS)
    return TfidfVectorizer(
        stop_words=stop,
        ngram_range=(1, ngram_max),
        max_features=40000,
        min_df=1 if n_docs < 12 else 2,
        max_df=0.85 if n_docs >= 8 else 1.0,
        sublinear_tf=True,
        strip_accents="unicode",
        token_pattern=r"(?u)\b[a-zA-Z][a-zA-Z\-]{2,}\b",
    )


def _choose_k(X: np.ndarray, k_min: int, k_max: int, seed: int = 0) -> tuple[int, float, np.ndarray]:
    best = (k_min, -1.0, None)
    for k in range(k_min, k_max + 1):
        km = KMeans(n_clusters=k, n_init=10, random_state=seed)
        labels = km.fit_predict(X)
        if len(set(labels)) < 2:
            continue
        try:
            score = float(silhouette_score(X, labels, metric="cosine"))
        except ValueError:
            continue
        if score > best[1]:
            best = (k, score, labels)
    if best[2] is None:
        km = KMeans(n_clusters=k_min, n_init=10, random_state=seed)
        return k_min, 0.0, km.fit_predict(X)
    return best


def _project_2d(X: np.ndarray, seed: int = 0) -> np.ndarray:
    n = X.shape[0]
    if n < 4:
        pts = np.zeros((n, 2))
        for i in range(n):
            pts[i] = [math.cos(2 * math.pi * i / max(n, 1)), math.sin(2 * math.pi * i / max(n, 1))]
        return pts
    if n < 10:
        return PCA(n_components=2, random_state=seed).fit_transform(X)
    perp = max(5.0, min(30.0, (n - 1) / 3.0))
    ts = TSNE(n_components=2, perplexity=perp, init="pca", random_state=seed,
              metric="cosine", max_iter=800)
    return ts.fit_transform(X)


def _scale(pts: np.ndarray) -> np.ndarray:
    """Normalise to [-1, 1] on both axes so the frontend never rescales."""
    if len(pts) == 0:
        return pts
    out = pts.astype(float).copy()
    for dim in (0, 1):
        col = out[:, dim]
        lo, hi = float(col.min()), float(col.max())
        span = hi - lo
        out[:, dim] = np.zeros_like(col) if span < 1e-9 else (col - lo) / span * 2 - 1
    return out


def _top_terms(tfidf, feature_names, member_rows: list[int], n: int = 8) -> list[str]:
    if not member_rows:
        return []
    sub = tfidf[member_rows]
    means = np.asarray(sub.mean(axis=0)).ravel()
    idx = means.argsort()[::-1][: n * 3]
    terms, seen = [], set()
    for i in idx:
        t = feature_names[i]
        root = t.split()[0][:6]
        if root in seen:  # avoid "policy", "policy gradient", "policy optimization"
            continue
        seen.add(root)
        terms.append(t)
        if len(terms) >= n:
            break
    return terms


def cluster(
    papers: list,
    analyses: dict | None = None,
    *,
    method: str = "tfidf",
    k: int | None = None,
    use_fulltext: bool = False,
    seed: int = 0,
) -> dict[str, Any]:
    """Group papers and lay them out in 2D.

    method="tfidf"   latent structure via SVD; the default
    method="keyword" literal shared vocabulary, no dimensionality reduction
    """
    analyses = analyses or {}
    n = len(papers)
    if n < 3:
        raise NotEnoughData(f"clustering needs at least 3 papers, got {n}")

    docs = [doc_for(p, analyses.get(p.id), use_fulltext=use_fulltext) for p in papers]
    vec = _vectorizer(n)
    try:
        tfidf = vec.fit_transform(docs)
    except ValueError as e:
        raise NotEnoughData(f"not enough distinct text to cluster: {e}") from e
    if tfidf.shape[1] < 2:
        raise NotEnoughData("papers share almost no vocabulary — add abstracts first")
    features = vec.get_feature_names_out()

    if method == "keyword":
        X = normalize(tfidf).toarray()
    else:
        dims = int(min(64, max(2, min(tfidf.shape[1] - 1, n - 1))))
        X = normalize(TruncatedSVD(n_components=dims, random_state=seed).fit_transform(tfidf))

    # Roughly sqrt(n) groups, capped at 12 and at n-1. Silhouette alone will
    # happily split a small library into singletons, which reads as noise.
    k_max = max(2, min(12, math.floor(math.sqrt(n)) + 2, n - 1))
    if k and 2 <= k <= max(2, n - 1):
        km = KMeans(n_clusters=k, n_init=10, random_state=seed)
        labels = km.fit_predict(X)
        try:
            sil = float(silhouette_score(X, labels, metric="cosine")) if len(set(labels)) > 1 else 0.0
        except ValueError:
            sil = 0.0
        chosen_k = k
    else:
        chosen_k, sil, labels = _choose_k(X, 2, k_max, seed)

    pts = _scale(_project_2d(X, seed))

    clusters = []
    for cid in range(chosen_k):
        rows = [i for i, lb in enumerate(labels) if lb == cid]
        if not rows:
            continue
        terms = _top_terms(tfidf, features, rows)
        centroid = X[rows].mean(axis=0)
        # The member closest to the centroid is the readable stand-in for the cluster.
        dists = [float(np.linalg.norm(X[i] - centroid)) for i in rows]
        rep = rows[int(np.argmin(dists))]
        years = [p.year for i, p in enumerate(papers) if i in rows and p.year]
        clusters.append({
            "id": cid,
            "label": ", ".join(terms[:3]) or f"cluster {cid}",
            "terms": terms,
            "size": len(rows),
            "exemplar_paper_id": papers[rep].id,
            "exemplar_title": papers[rep].title,
            "year_range": [min(years), max(years)] if years else None,
        })

    points = [
        {"paper_id": p.id, "x": float(pts[i][0]), "y": float(pts[i][1]), "cluster": int(labels[i])}
        for i, p in enumerate(papers)
    ]
    return {
        "method": method,
        "k": chosen_k,
        "silhouette": round(sil, 4),
        "clusters": sorted(clusters, key=lambda c: -c["size"]),
        "points": points,
        "params": {"use_fulltext": use_fulltext, "seed": seed, "n": n},
    }


# --------------------------------------------------------------------------
# similarity, used for "more like this" and duplicate detection
# --------------------------------------------------------------------------


def nearest(papers: list, target_id: str, analyses: dict | None = None, top: int = 8) -> list[dict]:
    analyses = analyses or {}
    if len(papers) < 2:
        return []
    docs = [doc_for(p, analyses.get(p.id)) for p in papers]
    vec = _vectorizer(len(papers))
    try:
        tfidf = normalize(vec.fit_transform(docs))
    except ValueError:
        return []
    idx = next((i for i, p in enumerate(papers) if p.id == target_id), None)
    if idx is None:
        return []
    sims = (tfidf @ tfidf[idx].T).toarray().ravel()
    order = sims.argsort()[::-1]
    out = []
    for i in order:
        if i == idx or sims[i] <= 0.01:
            continue
        out.append({"paper_id": papers[i].id, "title": papers[i].title,
                    "year": papers[i].year, "score": round(float(sims[i]), 4)})
        if len(out) >= top:
            break
    return out


_WORD = re.compile(r"[a-z][a-z\-]{2,}")


def keyword_profile(papers: list, top: int = 40) -> list[dict]:
    """Plain term frequency across the set — the 'word count' view of a library."""
    stop = set(TfidfVectorizer(stop_words="english").get_stop_words()) | DOMAIN_STOPWORDS
    counts: Counter[str] = Counter()
    doc_freq: Counter[str] = Counter()
    for p in papers:
        text = f"{p.title} {p.abstract or ''}".lower()
        words = [w for w in _WORD.findall(text) if w not in stop]
        counts.update(words)
        doc_freq.update(set(words))
    return [
        {"term": t, "count": c, "papers": doc_freq[t]}
        for t, c in counts.most_common(top)
    ]
