"""A content-proximity network over a project's papers.

The lineage forest answers "what advanced past what", which is the right
question and a narrow one: it can only draw an edge where a paper's parsed
reference actually resolved to another paper *in the same project*. In a
working project that is rare — a reading list of forty papers typically shares
four such edges, and the map degenerates into a single row of unattached
cards that says nothing.

This builds the other map: what sits *near* what, and why. Three independent
notions of nearness, blended and — crucially — kept separable so an edge can
explain itself:

  topic     cosine similarity over TF-IDF of title + abstract + the parsed
            advance record (problem, action, key advance, keywords, methods).
  concepts  overlap of the *named* things each paper works with — its methods,
            datasets and keywords — weighted so a concept two papers share and
            nobody else does counts far more than one everybody shares.
  cited     an actual resolved reference between the two, carried over from the
            lineage links so the citation spine stays visible inside the
            similarity picture rather than living on a separate page.

The result is a graph where every paper has neighbours, every edge can say
which shared ideas put it there, and the layout is deterministic.
"""

from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from typing import Any

import numpy as np
from sklearn.decomposition import TruncatedSVD
from sklearn.preprocessing import normalize

from . import embed, structure

# How many nearest neighbours each paper proposes. Small on purpose: a k-NN
# graph with k=8 over forty papers is a hairball, and the point of the map is
# that the strongest relationship of each paper is legible at a glance.
DEFAULT_KNN = 3
# Below this a "neighbour" is two papers that both said "language model".
DEFAULT_MIN_SCORE = 0.055

TEXT_WEIGHT = 0.62
CONCEPT_WEIGHT = 0.38
# What a recorded citation adds when ranking one paper's neighbours.
LINK_BONUS = 0.08

# Concepts so generic that sharing one says nothing about two papers being
# related. These are dropped before the overlap is scored; the idf weighting
# below would discount them anyway, but only within a library that happens to
# be broad — a project entirely about LLM agents needs the floor.
GENERIC_CONCEPTS = {
    "deep learning", "machine learning", "neural network", "neural networks",
    "transformer", "transformers", "large language model", "large language models",
    "llm", "llms", "language model", "language models", "supervised learning",
    "benchmark", "benchmarks", "evaluation", "dataset", "datasets", "baseline",
    "baselines", "fine-tuning", "finetuning", "training", "inference", "ablation",
    "ablation study", "prompting", "prompt", "accuracy", "gpt-4", "gpt-3.5",
}

# Tags that describe the *filing* of a paper rather than its content. They are
# shared by half a library and would otherwise dominate every overlap: two
# papers both filed under "Computer Science - Artificial Intelligence" and both
# marked "To Read" would score as a strong conceptual match while having
# nothing in common at all.
BOOKKEEPING_TAGS = {
    "to read", "unread", "read", "reading", "skimmed", "important", "todo",
    "favorite", "favourite", "starred", "inbox", "archive", "reference", "misc",
}
_SUBJECT_TAG = re.compile(
    r"^(computer science|statistics|mathematics|electrical engineering|"
    r"quantitative biology|quantitative finance|physics|economics|condensed matter)\b",
    re.I,
)
# Workbench-internal markers: shouty snake case, never a concept name.
_INTERNAL_TAG = re.compile(r"^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$")


def _is_bookkeeping(tag: str) -> bool:
    t = (tag or "").strip()
    return bool(
        not t
        or t.lower() in BOOKKEEPING_TAGS
        or _SUBJECT_TAG.match(t)
        or _INTERNAL_TAG.match(t)
        or t.lower().startswith("cs.")
    )


_PUNCT = re.compile(r"[^a-z0-9+\- ]+")
_SPACE = re.compile(r"\s+")


_ARXIV_YYMM = re.compile(r"(?:^|arxiv[./:]|abs/|pdf/)(\d{2})(\d{2})\.\d{4,5}", re.I)


def when_of(paper) -> float | None:
    """When a paper appeared, as a fractional year: 2026.04 is January 2026.

    The year alone puts every paper of a year in one column, which on a reading
    list of recent work is most of them; an arXiv id says the month, so the id
    is read wherever it is written. Trusted only when it agrees with the year on
    record. When they differ by a year or two the preprint wins: the journal
    version of a 2025 preprint is dated 2026, but the idea appeared in 2025,
    and the map is about when ideas appeared.
    """
    year = paper.year
    for text in (paper.arxiv_id, paper.doi, paper.pdf_url, getattr(paper, "url", "")):
        m = _ARXIV_YYMM.search(text or "")
        if not m:
            continue
        y, mo = 2000 + int(m.group(1)), int(m.group(2))
        if 1 <= mo <= 12 and (not year or abs(year - y) <= 2):
            return round(y + (mo - 0.5) / 12, 3)
    return float(year) + 0.5 if year else None


def norm_concept(s: str) -> str:
    """Fold a named method/dataset/keyword to a comparable key.

    The parses are model-written, so the same idea arrives as "Chain-of-Thought
    prompting", "chain of thought (CoT)" and "CoT prompting". Lowercasing,
    stripping punctuation and dropping a trailing generic head noun gets those
    three to the same string often enough to be worth doing, and never merges
    two things that were genuinely different.
    """
    t = _PUNCT.sub(" ", (s or "").lower())
    t = _SPACE.sub(" ", t).strip()
    for tail in (" prompting", " method", " methods", " algorithm", " approach",
                 " technique", " model", " models", " framework", " benchmark"):
        if t.endswith(tail) and len(t) > len(tail) + 3:
            t = t[: -len(tail)]
    return t.strip()


def concepts_of(paper, analysis) -> dict[str, str]:
    """The named things a paper works with: key -> the nicest surface form."""
    out: dict[str, str] = {}
    def add(items):
        for raw in items or []:
            s = str(raw).strip()
            if not (2 < len(s) < 60):
                continue
            key = norm_concept(s)
            if not key or len(key) < 3 or key in GENERIC_CONCEPTS:
                continue
            # Keep the shortest surface form: it is usually the name rather
            # than the name plus a parenthetical gloss.
            if key not in out or len(s) < len(out[key]):
                out[key] = s
    if analysis is not None:
        add(analysis.methods)
        add(analysis.datasets)
        add(analysis.keywords)
    add([t.name for t in getattr(paper, "tags", []) or [] if not _is_bookkeeping(t.name)])
    return out


def _concept_similarity(
    concept_sets: list[dict[str, str]],
) -> tuple[np.ndarray, dict[str, float], list[set[str]]]:
    """Overlap of named concepts, weighted by how rare each concept is.

    Plain Jaccard treats "self-consistency", shared by two papers, the same as
    "reasoning", shared by thirty. Weighting each shared concept by its inverse
    document frequency and normalising by the weight the pair *could* have
    shared keeps the first and discounts the second, which is the difference
    between an edge that means something and one that does not.
    """
    n = len(concept_sets)
    keys = [set(c) for c in concept_sets]
    df: Counter[str] = Counter()
    for s in keys:
        df.update(s)
    idf = {c: math.log((n + 1) / (df[c] + 0.5)) for c in df}
    # A concept a third of the library shares is a description of the library,
    # not of a relationship between two of its papers.
    for c, f in df.items():
        if f >= max(3, int(n * 0.34)):
            idf[c] = 0.0

    weight = [sum(idf.get(c, 0.0) for c in s) for s in keys]
    sim = np.zeros((n, n), dtype=float)
    # Inverted index: concept -> papers, so this is O(sum df^2) not O(n^2 * |c|).
    holders: dict[str, list[int]] = defaultdict(list)
    for i, s in enumerate(keys):
        for c in s:
            holders[c].append(i)
    for c, rows in holders.items():
        w = idf.get(c, 0.0)
        if w <= 0 or len(rows) < 2:
            continue
        for a_i in range(len(rows)):
            for b_i in range(a_i + 1, len(rows)):
                sim[rows[a_i], rows[b_i]] += w
                sim[rows[b_i], rows[a_i]] += w
    for i in range(n):
        for j in range(i + 1, n):
            denom = min(weight[i], weight[j])
            v = sim[i, j] / denom if denom > 1e-9 else 0.0
            sim[i, j] = sim[j, i] = min(1.0, v)
    np.fill_diagonal(sim, 0.0)
    return sim, idf, keys


def _shared_terms(tfidf, features, i: int, j: int, top: int = 4) -> list[str]:
    """The vocabulary actually responsible for a topical edge."""
    a = tfidf[i].toarray().ravel()
    b = tfidf[j].toarray().ravel()
    prod = a * b
    idx = prod.argsort()[::-1][:top * 3]
    out, seen = [], set()
    for x in idx:
        if prod[x] <= 0:
            break
        term = features[x]
        root = term.split()[0][:6]
        if root in seen:
            continue
        seen.add(root)
        out.append(term)
        if len(out) >= top:
            break
    return out


def ranked(papers: list, analyses: dict, target_id: str, *, linked: set[str] | None = None,
           top: int = 5) -> list[dict[str, Any]]:
    """The papers nearest one paper, by the same measure the map is drawn with.

    A recorded citation between the two counts for a little on top: it is
    evidence of kinship that neither wording nor named concepts can carry.
    """
    n = len(papers)
    idx = next((i for i, p in enumerate(papers) if p.id == target_id), None)
    if idx is None or n < 2:
        return []
    try:
        vec = embed._vectorizer(n)
        tfidf = normalize(vec.fit_transform([embed.doc_for(p, analyses.get(p.id)) for p in papers]))
    except ValueError:
        return []
    text = (tfidf @ tfidf[idx].T).toarray().ravel()
    sets = [concepts_of(p, analyses.get(p.id)) for p in papers]
    conc, idf, keys = _concept_similarity(sets)
    score = TEXT_WEIGHT * text + CONCEPT_WEIGHT * conc[idx]
    for i, p in enumerate(papers):
        if p.id in (linked or set()):
            score[i] += LINK_BONUS
    score[idx] = -1.0
    out = []
    features = vec.get_feature_names_out()
    for i in np.argsort(-score, kind="stable")[:top]:
        i = int(i)
        if score[i] < DEFAULT_MIN_SCORE:
            break
        shared = sorted(keys[idx] & keys[i], key=lambda c: -idf.get(c, 0.0))
        names = [sets[idx][c] for c in shared if idf.get(c, 0.0) > 0][:4]
        out.append({"paper": papers[i], "score": round(float(score[i]), 4),
                    "shared": names or _shared_terms(tfidf, features, idx, i, top=3)})
    return out


# ---------------------------------------------------------------------------
# layout
# ---------------------------------------------------------------------------

def _force_layout(
    pos: np.ndarray,
    edges: list[tuple[int, int, float]],
    groups: np.ndarray,
    *,
    n: int,
    iterations: int = 420,
    seed: int = 0,
) -> np.ndarray:
    """Spring layout, started from the projection rather than from noise.

    A force simulation seeded randomly gives a different picture every time,
    which is useless for a map you are trying to memorise. Seeding it from the
    deterministic 2-D projection of the same vectors — and running a fixed
    number of cooled iterations — keeps the global arrangement stable across
    reloads while letting the edges pull genuinely-related papers together.
    """
    if n <= 1:
        return pos
    rng = np.random.default_rng(seed)
    pos = pos.astype(float).copy()
    # Break exact ties (identical documents land on the same point).
    pos += rng.normal(0, 1e-3, pos.shape)

    area = float(n) * 1.0
    k = math.sqrt(area / n)  # Fruchterman-Reingold ideal distance == 1.0
    temp = 0.55
    cool = temp / (iterations + 1)

    src = np.array([e[0] for e in edges], dtype=int) if edges else np.zeros(0, int)
    dst = np.array([e[1] for e in edges], dtype=int) if edges else np.zeros(0, int)
    w = np.array([e[2] for e in edges], dtype=float) if edges else np.zeros(0, float)

    # Group centroids pull weakly, so a theme reads as one region even where
    # its members share no single strong edge.
    gids = sorted(set(int(g) for g in groups))
    gmask = {g: (groups == g) for g in gids}

    for _ in range(iterations):
        delta = pos[:, None, :] - pos[None, :, :]
        dist = np.sqrt((delta ** 2).sum(-1)) + 1e-9
        # repulsion, capped so distant pairs stop dominating the sum
        rep = (k * k) / dist
        np.fill_diagonal(rep, 0.0)
        disp = (delta / dist[:, :, None] * rep[:, :, None]).sum(axis=1)

        if len(src):
            d = pos[dst] - pos[src]
            dl = np.sqrt((d ** 2).sum(-1)) + 1e-9
            att = ((dl * dl) / k * w)[:, None] * (d / dl[:, None])
            np.add.at(disp, src, att)
            np.add.at(disp, dst, -att)

        for g in gids:
            m = gmask[g]
            if m.sum() < 2:
                continue
            centre = pos[m].mean(axis=0)
            disp[m] -= (pos[m] - centre) * 0.045

        disp -= pos * 0.012  # keep the whole thing near the origin

        length = np.sqrt((disp ** 2).sum(-1))[:, None] + 1e-9
        pos += disp / length * np.minimum(length, temp)
        temp -= cool

    return pos


def _relax_overlap(pos: np.ndarray, rx: float, ry: float, rounds: int = 90) -> np.ndarray:
    """Push apart anything closer than one label box, in pixel space.

    Readability is the whole point of this map, so the last word on position
    belongs to the size of the thing being drawn, not to the simulation.
    """
    n = len(pos)
    if n < 2:
        return pos
    p = pos.copy()
    for _ in range(rounds):
        moved = False
        for i in range(n):
            for j in range(i + 1, n):
                dx = p[j, 0] - p[i, 0]
                dy = p[j, 1] - p[i, 1]
                ox = rx - abs(dx)
                oy = ry - abs(dy)
                if ox <= 0 or oy <= 0:
                    continue
                moved = True
                # Resolve along the axis with the smaller overlap: it moves
                # things least, so the arrangement the forces found survives.
                if ox / rx < oy / ry:
                    shift = ox / 2 * (1 if dx >= 0 else -1)
                    p[i, 0] -= shift
                    p[j, 0] += shift
                else:
                    shift = oy / 2 * (1 if dy >= 0 else -1)
                    p[i, 1] -= shift
                    p[j, 1] += shift
        if not moved:
            break
    return p


# ---------------------------------------------------------------------------
# the map
# ---------------------------------------------------------------------------

def build(
    papers: list,
    analyses: dict,
    links: list | None = None,
    *,
    knn: int = DEFAULT_KNN,
    min_score: float = DEFAULT_MIN_SCORE,
    use_fulltext: bool = False,
    k: int | None = None,
    cell_w: float = 232.0,
    cell_h: float = 96.0,
    seed: int = 0,
) -> dict[str, Any]:
    """Build the proximity network for a set of papers."""
    n = len(papers)
    if n < 3:
        raise embed.NotEnoughData(f"a map needs at least 3 papers, got {n}")

    index = {p.id: i for i, p in enumerate(papers)}
    docs = [embed.doc_for(p, analyses.get(p.id), use_fulltext=use_fulltext) for p in papers]
    vec = embed._vectorizer(n)
    try:
        tfidf = normalize(vec.fit_transform(docs))
    except ValueError as e:
        raise embed.NotEnoughData(f"not enough distinct text to map: {e}") from e
    if tfidf.shape[1] < 2:
        raise embed.NotEnoughData("these papers share almost no vocabulary — add abstracts first")
    features = vec.get_feature_names_out()

    text_sim = (tfidf @ tfidf.T).toarray()
    np.fill_diagonal(text_sim, 0.0)

    concept_sets = [concepts_of(p, analyses.get(p.id)) for p in papers]
    conc_sim, idf, concept_keys = _concept_similarity(concept_sets)
    df_all: Counter[str] = Counter()
    for s in concept_keys:
        df_all.update(s)

    score = TEXT_WEIGHT * text_sim + CONCEPT_WEIGHT * conc_sim

    # --- clustering, on the same vectors, so themes and positions agree ------
    dims = int(min(64, max(2, min(tfidf.shape[1] - 1, n - 1))))
    X = normalize(TruncatedSVD(n_components=dims, random_state=seed).fit_transform(tfidf))
    k_max = max(2, min(10, math.floor(math.sqrt(n)) + 1, n - 1))
    if k and 2 <= k <= max(2, n - 1):
        from sklearn.cluster import KMeans
        labels = KMeans(n_clusters=k, n_init=10, random_state=seed).fit_predict(X)
        chosen_k, sil = k, 0.0
        try:
            from sklearn.metrics import silhouette_score
            sil = float(silhouette_score(X, labels, metric="cosine")) if len(set(labels)) > 1 else 0.0
        except ValueError:
            pass
    else:
        chosen_k, sil, labels = embed._choose_k(X, 2, k_max, seed)
    labels = np.asarray(labels)

    # --- edges --------------------------------------------------------------
    cited: dict[tuple[int, int], dict] = {}
    for l in links or []:
        if not l.src_paper_id or not l.dst_paper_id:
            continue
        a, b = index.get(l.src_paper_id), index.get(l.dst_paper_id)
        if a is None or b is None or a == b:
            continue
        key = (min(a, b), max(a, b))
        prev = cited.get(key)
        # A real advance outranks a bare citation when both were recorded.
        if prev is None or (prev["relation"] == "cites" and l.relation != "cites"):
            cited[key] = {"relation": l.relation, "delta": l.delta or "",
                          "forward": (a, b), "link_id": l.id}

    keep: dict[tuple[int, int], float] = {}
    order = np.argsort(-score, axis=1)
    for i in range(n):
        taken = 0
        for j in order[i]:
            j = int(j)
            if j == i:
                continue
            if score[i, j] < min_score:
                break
            keep[(min(i, j), max(i, j))] = float(score[i, j])
            taken += 1
            if taken >= knn:
                break
        # Nothing may float: the single best neighbour is always drawn, even
        # when it is weak. An isolated dot on a map of relationships is a
        # question the reader cannot answer, and usually a parse that failed.
        if taken == 0:
            j = int(order[i][0]) if int(order[i][0]) != i else int(order[i][1])
            if score[i, j] > 0:
                keep[(min(i, j), max(i, j))] = float(score[i, j])
    for key in cited:
        keep.setdefault(key, float(score[key[0], key[1]]))

    # The same pair, part by part — the app's six parts of a paper
    # (services/structure.py). Whole-paper nearness says two papers are alike;
    # this says *where*: the same problem met by different methods, the same
    # method aimed at different problems. Arithmetic, like the rest of the score.
    part_texts = [structure.part_texts(p, analyses.get(p.id)) for p in papers]
    part_sim: dict[str, np.ndarray] = {}
    for key in structure.KEYS:
        texts = [t[key] for t in part_texts]
        if sum(1 for t in texts if t) < 2:
            continue
        try:
            M = embed._vectorizer(n, 1).fit_transform([t or " " for t in texts])
        except ValueError:  # nothing left after stop words
            continue
        part_sim[key] = (M @ M.T).toarray()

    edges: list[dict[str, Any]] = []
    for (i, j), s in sorted(keep.items(), key=lambda kv: -kv[1]):
        shared_keys = concept_keys[i] & concept_keys[j]
        shared = sorted(
            ((idf.get(c, 0.0), concept_sets[i].get(c) or concept_sets[j].get(c, c)) for c in shared_keys),
            key=lambda t: -t[0],
        )
        shared_names = [name for w, name in shared if w > 0][:4]
        terms = _shared_terms(tfidf, features, i, j)
        link = cited.get((i, j))
        # The kinds are ordered by how much they tell you. A resolved citation
        # is a fact. Two named things both papers work on — the same benchmark,
        # the same algorithm — is nearly as good, and is the answer to "why are
        # these next to each other". Vocabulary alone is the weakest claim, so
        # it only gets to speak when nothing better is true.
        if link:
            kind = "cited"
        elif len(shared_names) >= 2:
            kind = "concept"
        else:
            kind = "topic"
        e: dict[str, Any] = {
            "id": f"{papers[i].id}~{papers[j].id}",
            "a": papers[i].id,
            "b": papers[j].id,
            "kind": kind,
            "score": round(float(s), 4),
            "topic": round(float(text_sim[i, j]), 4),
            "concept": round(float(conc_sim[i, j]), 4),
            "shared": shared_names,
            "terms": terms,
            "cross": bool(labels[i] != labels[j]),
            # Only parts both papers state: an unknown part is not a difference.
            "parts": {key: round(float(m[i, j]), 3) for key, m in part_sim.items()
                      if part_texts[i][key] and part_texts[j][key]},
        }
        if link:
            e["relation"] = link["relation"]
            e["delta"] = link["delta"]
            e["src"] = papers[link["forward"][0]].id
            e["dst"] = papers[link["forward"][1]].id
        edges.append(e)

    # --- layout -------------------------------------------------------------
    seed_pos = embed._scale(embed._project_2d(X, seed))
    sim_edges = [(i, j, min(1.6, 0.35 + 2.4 * s)) for (i, j), s in keep.items()]
    pos = _force_layout(seed_pos, sim_edges, labels, n=n, seed=seed)
    # Into pixels: constant density, so a big library gets a big canvas rather
    # than a denser one.
    span = float(np.abs(pos).max()) or 1.0
    scale = math.sqrt(n) * cell_w * 0.62 / span
    pos = pos * scale
    pos = _relax_overlap(pos, cell_w * 0.92, cell_h)
    pos -= pos.min(axis=0)
    width = float(pos[:, 0].max()) + cell_w
    height = float(pos[:, 1].max()) + cell_h

    # --- per-node facts the map draws --------------------------------------
    degree = Counter()
    crossing = Counter()
    reaches: dict[int, set[int]] = defaultdict(set)
    for (i, j) in keep:
        degree[i] += 1
        degree[j] += 1
        if labels[i] != labels[j]:
            crossing[i] += 1
            crossing[j] += 1
            reaches[i].add(int(labels[j]))
            reaches[j].add(int(labels[i]))

    # Where two lines of work meet. Judged by rank rather than by a threshold:
    # when the grouping is weak — and on short parsed records it often is —
    # almost every edge crosses a theme boundary, and any fixed rule marks the
    # whole map. Taking the best-connected few keeps the marker meaning "these
    # ones, particularly", which is the only thing it is useful for.
    connector = sorted(
        (i for i in range(n) if len(reaches[i]) >= 2),
        key=lambda i: (-len(reaches[i]), -crossing[i], papers[i].title),
    )
    bridges = set(connector[: max(2, round(n * 0.1))])

    def concept_labels(i: int, limit: int = 10) -> list[str]:
        """The concepts worth showing for one paper.

        Ranking by rarity alone puts the paper's hapaxes on top — the one
        method only it names, spelled out in full — which is precisely what
        cannot connect it to anything. What a reader wants from a map is the
        opposite: the named things this paper shares with something else,
        rarest of those first, because that is what an edge is made of. The
        rest follow, so a paper that shares nothing still says what it is.
        """
        keys = concept_keys[i]
        shared = sorted((c for c in keys if df_all[c] >= 2), key=lambda c: (-idf.get(c, 0.0), c))
        solo = sorted((c for c in keys if df_all[c] < 2), key=lambda c: (-len(c), c))
        return [concept_sets[i][c] for c in (shared + solo)][:limit]

    nodes = []
    for i, p in enumerate(papers):
        a = analyses.get(p.id)
        nodes.append({
            "id": p.id,
            "title": p.title,
            "author_line": p.short_authors(),
            "year": p.year,
            "when": when_of(p),
            "venue": p.venue,
            "status": p.status,
            "rating": p.rating,
            "starred": bool(p.starred),
            "has_pdf": bool(p.pdf_path),
            "analyzed": a is not None,
            "key_advance": (a.key_advance if a else "") or "",
            "problem": (a.problem if a else "") or "",
            "concepts": concept_labels(i),
            "theme": int(labels[i]),
            "degree": int(degree[i]),
            # A paper with a real foot in another theme is where two lines of
            # work meet — usually the most interesting thing on the map.
            "bridge": i in bridges,
            "reaches": sorted(reaches[i]),
            "x": round(float(pos[i][0]), 1),
            "y": round(float(pos[i][1]), 1),
        })

    themes = []
    for cid in range(int(chosen_k)):
        rows = [i for i in range(n) if labels[i] == cid]
        if not rows:
            continue
        terms = embed._top_terms(tfidf, features, rows)
        centroid = X[rows].mean(axis=0)
        rep = rows[int(np.argmin([float(np.linalg.norm(X[i] - centroid)) for i in rows]))]
        years = [papers[i].year for i in rows if papers[i].year]
        # What this theme works with that the rest of the map does not: a
        # concept shared inside it *and* rare outside it. Frequency alone
        # returns whatever the whole library happens to talk about.
        inside = Counter()
        for i in rows:
            for c in concept_keys[i]:
                inside[c] += 1
        outside_n = max(1, n - len(rows))
        ranked = []
        for c, cnt in inside.items():
            if cnt < 2:
                continue
            lift = cnt / len(rows) - (df_all.get(c, 0) - cnt) / outside_n
            if lift > 0.12:
                ranked.append((lift, cnt, c))
        ranked.sort(reverse=True)
        top_concepts = [
            next((concept_sets[i][c] for i in rows if c in concept_sets[i]), c)
            for _lift, _cnt, c in ranked[:6]
        ]
        themes.append({
            "id": cid,
            "label": ", ".join(terms[:3]) or f"theme {cid}",
            "terms": terms,
            "concepts": top_concepts,
            "size": len(rows),
            "exemplar_paper_id": papers[rep].id,
            "exemplar_title": papers[rep].title,
            "year_range": [min(years), max(years)] if years else None,
            "cx": round(float(np.mean([pos[i][0] for i in rows])), 1),
            "cy": round(float(np.mean([pos[i][1] for i in rows])), 1),
        })
    themes.sort(key=lambda t: -t["size"])

    return {
        "nodes": nodes,
        "edges": edges,
        "themes": themes,
        "size": {"w": round(width, 1), "h": round(height, 1)},
        "cell": {"w": cell_w, "h": cell_h},
        "stats": {
            "papers": n,
            "analyzed": sum(1 for p in papers if p.id in analyses),
            "edges": len(edges),
            "cited_edges": len(cited),
            "concept_edges": sum(1 for e in edges if e["kind"] == "concept"),
            "bridges": sum(1 for x in nodes if x["bridge"]),
            "k": int(chosen_k),
            "silhouette": round(float(sil), 4),
            "isolated": sum(1 for x in nodes if x["degree"] == 0),
        },
        "params": {"knn": knn, "min_score": min_score, "use_fulltext": use_fulltext, "seed": seed},
    }
