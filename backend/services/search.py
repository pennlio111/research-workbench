"""Search across the whole library — the corpus as one thing, not 137 papers.

Everything else in the app is scoped to a single paper: the reader, the guide,
the grounded chat. That is the right unit for reading and the wrong one for
*using* a collection, because the question you actually have mid-task — "what
do I already know about calibration?" — is asked of all of it at once.

The index is SQLite's own FTS5, which ships with the database already here and
needs no key, no model and no download. It holds five kinds of row:

    page      one page of a paper's text, so a hit carries the page it is on
    abstract  the paper's own summary, for papers with no PDF stored
    note      a note, yours or the model's
    mark      a highlight and whatever you wrote against it
    advance   the parsed S -> A -> O record

The page granularity is the important one. A hit that can only say "somewhere in
this 40-page survey" sends you back to reading the survey, which is the thing
you were trying to avoid; a hit that says p17 and quotes the line is an answer.
It is also what lets a cross-paper answer cite its sources properly — see
`passages`, which is the retrieval half of that.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from ..models import Analysis, Paper, utcnow
from . import ingest, pdf

# Kinds, in the order a mixed result list should prefer them when the same
# paper matches several ways. Your own words first: a note you wrote is a
# stronger signal of what you know than a page you scrolled past.
KINDS = ("note", "mark", "advance", "abstract", "page")

_SCHEMA = (
    """
    CREATE VIRTUAL TABLE IF NOT EXISTS corpus_fts USING fts5(
        body,
        title,
        kind UNINDEXED,
        paper_id UNINDEXED,
        ref_id UNINDEXED,
        page UNINDEXED,
        tokenize = 'porter unicode61'
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS corpus_doc (
        paper_id   TEXT PRIMARY KEY,
        stamp      TEXT NOT NULL,
        rows       INTEGER DEFAULT 0,
        indexed_at TEXT DEFAULT ''
    )
    """,
)

# A page of a long paper can be 6k characters; more than this in one row makes
# snippets vague without making the match any better.
MAX_ROW_CHARS = 8_000


def ensure(db: Session) -> None:
    for stmt in _SCHEMA:
        db.execute(text(stmt))
    db.commit()


# --------------------------------------------------------------------------
# keeping it current
# --------------------------------------------------------------------------


def _stamps(db: Session) -> dict[str, str]:
    """What each paper's indexed content should look like right now.

    Cheap enough to run on every search: five aggregates over indexed columns.
    A paper whose stamp still matches is skipped without opening its PDF, which
    is the whole point — re-extracting 137 PDFs to discover nothing changed is
    the cost this avoids.
    """
    rows = db.execute(text("""
        SELECT p.id,
               p.updated_at,
               (SELECT COUNT(*) FROM notes n WHERE n.paper_id = p.id),
               (SELECT COALESCE(MAX(n.updated_at), '') FROM notes n WHERE n.paper_id = p.id),
               (SELECT COUNT(*) FROM annotations a WHERE a.paper_id = p.id),
               (SELECT COALESCE(MAX(a.updated_at), '') FROM annotations a WHERE a.paper_id = p.id),
               (SELECT COALESCE(MAX(x.created_at), '') FROM analyses x WHERE x.paper_id = p.id)
        FROM papers p
    """)).all()
    return {r[0]: "|".join(str(x) for x in r[1:]) for r in rows}


def _indexed(db: Session) -> dict[str, str]:
    rows = db.execute(text("SELECT paper_id, stamp FROM corpus_doc")).all()
    return {r[0]: r[1] for r in rows}


def stale(db: Session) -> list[str]:
    """Papers whose indexed form no longer matches what is stored."""
    ensure(db)
    want, have = _stamps(db), _indexed(db)
    gone = [pid for pid in have if pid not in want]
    for pid in gone:
        _drop(db, pid)
    if gone:
        db.commit()
    return [pid for pid, s in want.items() if have.get(pid) != s]


def _drop(db: Session, paper_id: str) -> None:
    db.execute(text("DELETE FROM corpus_fts WHERE paper_id = :p"), {"p": paper_id})
    db.execute(text("DELETE FROM corpus_doc WHERE paper_id = :p"), {"p": paper_id})


def _clean(s: str) -> str:
    return re.sub(r"[ \t]*\n[ \t]*", "\n", (s or "").strip())


def index_paper(db: Session, paper: Paper, *, stamp: str = "") -> int:
    """Rewrite every row this paper owns. Returns how many rows it now has."""
    ensure(db)
    _drop(db, paper.id)
    title = paper.title or ""
    rows: list[tuple[str, str, str, int]] = []  # (kind, ref_id, body, page)

    path = ingest.pdf_abs_path(paper)
    if path is not None:
        try:
            pages, _total = pdf.page_texts(path)
        except Exception:
            pages = []  # a PDF that will not parse still has an abstract worth indexing
        for n, body in pages:
            body = _clean(body)[:MAX_ROW_CHARS]
            if len(body) > 40:
                rows.append(("page", f"p{n}", body, n))

    # The abstract earns its own row even when the full text is indexed: it is
    # the paper's own compression of itself and matches differently from the
    # page it happens to sit on.
    if paper.abstract:
        rows.append(("abstract", "abstract", _clean(paper.abstract)[:MAX_ROW_CHARS], 1))

    for note in paper.notes:
        body = _clean(getattr(note, "content", "") or "")[:MAX_ROW_CHARS]
        if body:
            rows.append(("note", note.id, f"{note.title}\n{body}" if note.title else body, 0))

    for ann in paper.annotations:
        # The quote, what you wrote against it, and the tags you filed it under
        # — a mark is searchable by any of the three.
        bits = [ann.quote or "", ann.comment or "", " ".join(ann.tag_list())]
        body = _clean("\n".join(b for b in bits if b.strip()))[:MAX_ROW_CHARS]
        if body:
            rows.append(("mark", ann.id, body, (ann.page or 0) + 1))

    analysis = db.scalar(
        text("SELECT id FROM analyses WHERE paper_id = :p ORDER BY created_at DESC LIMIT 1")
        .bindparams(p=paper.id)
    )
    if analysis:
        a = db.get(Analysis, analysis)
        if a is not None:
            body = _clean("\n".join(x for x in [
                a.prior_state, a.problem, a.action, a.observation, a.new_state, a.key_advance,
                "; ".join(a.limitations or []), "; ".join(a.open_questions or []),
                "; ".join(str(m) for m in (a.methods or [])),
                "; ".join(str(d) for d in (a.datasets or [])),
                "; ".join(str(k) for k in (a.keywords or [])),
            ] if x))[:MAX_ROW_CHARS]
            if body:
                rows.append(("advance", a.id, body, 0))

    for kind, ref, body, page in rows:
        db.execute(
            text("INSERT INTO corpus_fts (body, title, kind, paper_id, ref_id, page) "
                 "VALUES (:b, :t, :k, :pid, :r, :pg)"),
            {"b": body, "t": title, "k": kind, "pid": paper.id, "r": ref, "pg": page},
        )
    db.execute(
        text("INSERT OR REPLACE INTO corpus_doc (paper_id, stamp, rows, indexed_at) "
             "VALUES (:p, :s, :n, :at)"),
        {"p": paper.id, "s": stamp or _stamps(db).get(paper.id, ""), "n": len(rows), "at": utcnow()},
    )
    db.commit()
    return len(rows)


def sync(db: Session, *, budget: int = 6) -> dict[str, Any]:
    """Bring the index up to date, at most `budget` papers at a time.

    Bounded on purpose. A first build re-reads every PDF in the library, which
    is seconds of work — fine in a job, not fine inside the request that asked
    a question. So a search indexes a few papers itself and says how many are
    still waiting; the caller queues the rest and answers from what is there.
    """
    todo = stale(db)
    if not todo:
        return {"indexed": 0, "remaining": 0}
    want = _stamps(db)
    done = 0
    for pid in todo[:budget]:
        paper = db.get(Paper, pid)
        if paper is None:
            continue
        try:
            index_paper(db, paper, stamp=want.get(pid, ""))
            done += 1
        except Exception:
            db.rollback()  # one unreadable paper must not stall the whole index
    return {"indexed": done, "remaining": max(0, len(todo) - done)}


def stats(db: Session) -> dict[str, Any]:
    ensure(db)
    rows = db.execute(text("SELECT COUNT(*) FROM corpus_fts")).scalar() or 0
    docs = db.execute(text("SELECT COUNT(*) FROM corpus_doc")).scalar() or 0
    papers = db.execute(text("SELECT COUNT(*) FROM papers")).scalar() or 0
    return {"rows": rows, "papers_indexed": docs, "papers": papers,
            "pending": max(0, papers - docs)}


# --------------------------------------------------------------------------
# asking it something
# --------------------------------------------------------------------------

_TERM = re.compile(r'"[^"]+"|[^\s"]+')
_WORD = re.compile(r"[0-9A-Za-z][0-9A-Za-z\-_]*")

# Words that carry no retrieval signal. This matters far more than it looks:
# a question is a sentence, and ANDing "how", "is", "of" and "and" across the
# corpus throws away most of what actually answers it. Dropped only when
# something else survives, so searching for the word "how" still works.
_NOISE = {
    "a", "an", "the", "and", "or", "but", "of", "in", "on", "for", "to", "is", "are",
    "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those",
    "what", "which", "who", "whom", "how", "why", "when", "where", "can", "could",
    "would", "should", "do", "does", "did", "you", "your", "my", "me", "i", "we", "us",
    "our", "they", "them", "their", "he", "she", "his", "her", "with", "from", "by",
    "as", "at", "into", "about", "any", "some", "all", "more", "most", "than", "then",
    "there", "here", "so", "if", "not", "no", "such", "own", "just", "also", "very",
    "much", "many", "get", "got", "say", "says", "said", "tell", "explain", "describe",
    "please", "papers", "paper", "library", "know",
}


def fts_expr(q: str, *, mode: str = "all") -> str:
    """A user's words as an FTS5 expression that cannot be a syntax error.

    FTS5's query language treats `-`, `*`, `:`, `(` and `NEAR` as operators, so
    a plain paste of "self-attention (Vaswani)" is not a query, it is a 500.
    Every term is therefore quoted; a quoted phrase in the input stays one.

    Function words are dropped before the terms are joined. A search box gets
    two or three deliberate words and ANDing them is right; `ask` and the
    synthesis writer get a whole question, and ANDing *its* words means the
    corpus must contain a passage holding "how" and "is" and "of" alongside the
    thing actually being asked about. That is not a stricter search, it is a
    different and much worse one.
    """
    terms: list[str] = []
    kept_content = False
    for raw in _TERM.findall(q or ""):
        if raw.startswith('"'):
            inner = " ".join(_WORD.findall(raw))
            if inner:
                terms.append(f'"{inner}"')
                kept_content = True
        else:
            for w in _WORD.findall(raw):
                if len(w) > 1:
                    terms.append(f'"{w}"')
                    if w.lower() not in _NOISE:
                        kept_content = True
    if not terms:
        return ""
    if kept_content:
        pruned = [t for t in terms if t.strip('"').lower() not in _NOISE]
        if pruned:
            terms = pruned
    return (" AND " if mode == "all" else " OR ").join(terms)


def _scope_clause(project_id: str) -> tuple[str, dict[str, Any]]:
    if not project_id:
        return "", {}
    return (" AND f.paper_id IN (SELECT paper_id FROM project_papers WHERE project_id = :prj)",
            {"prj": project_id})


def _hits(db: Session, expr: str, *, project_id: str, kinds: tuple[str, ...],
          limit: int, snippet_tokens: int = 16) -> list[dict[str, Any]]:
    scope_sql, scope_args = _scope_clause(project_id)
    kind_sql = ""
    args: dict[str, Any] = {"q": expr, "lim": limit, **scope_args}
    if kinds:
        names = []
        for i, k in enumerate(kinds):
            names.append(f":k{i}")
            args[f"k{i}"] = k
        kind_sql = f" AND f.kind IN ({', '.join(names)})"
    sql = f"""
        SELECT f.kind, f.paper_id, f.ref_id, f.page,
               snippet(corpus_fts, 0, '<<', '>>', ' … ', {int(snippet_tokens)}) AS snip,
               bm25(corpus_fts, 1.0, 4.0) AS score
        FROM corpus_fts f
        WHERE corpus_fts MATCH :q{scope_sql}{kind_sql}
        ORDER BY score
        LIMIT :lim
    """
    out = []
    for r in db.execute(text(sql), args).all():
        out.append({"kind": r[0], "paper_id": r[1], "ref_id": r[2], "page": r[3],
                    "snippet": r[4], "score": float(r[5])})
    return out


def search(db: Session, q: str, *, project_id: str = "", kinds: tuple[str, ...] = (),
           limit: int = 60, sync_budget: int = 4) -> dict[str, Any]:
    """What the library says about this, grouped by paper.

    Tries every word first and falls back to any of them. An AND that returns
    nothing is not a useful answer to "calibration under distribution shift" —
    the three papers matching two of those words are exactly what was wanted.
    """
    ensure(db)
    progress = sync(db, budget=sync_budget)

    expr = fts_expr(q, mode="all")
    if not expr:
        return {"query": q, "papers": [], "total": 0, "matched": "", **progress}

    # `limit` counts papers, which is what the caller means and what the list
    # shows. Rows are fetched well past it because a single paper can hold
    # twenty of them — truncating rows first would report three papers for a
    # word that is in thirty-five, which is the failure this whole index exists
    # to fix.
    row_limit = min(4_000, max(limit * 12, 200))
    rows = _hits(db, expr, project_id=project_id, kinds=kinds, limit=row_limit)
    matched = "all"
    if not rows:
        expr = fts_expr(q, mode="any")
        rows = _hits(db, expr, project_id=project_id, kinds=kinds, limit=row_limit)
        matched = "any" if rows else ""

    by_paper: dict[str, dict[str, Any]] = {}
    for hit in rows:
        g = by_paper.setdefault(hit["paper_id"], {"paper_id": hit["paper_id"], "hits": [],
                                                  "score": 0.0, "kinds": set()})
        g["hits"].append(hit)
        g["score"] += -hit["score"]
        g["kinds"].add(hit["kind"])

    papers = ({p.id: p for p in db.scalars(
        select(Paper).where(Paper.id.in_(list(by_paper)))).all()} if by_paper else {})

    out = []
    for pid, g in by_paper.items():
        p = papers.get(pid)
        if p is None:
            continue
        g["hits"].sort(key=lambda h: (KINDS.index(h["kind"]) if h["kind"] in KINDS else 9,
                                      h["score"]))
        out.append({
            "paper_id": pid,
            "title": p.title,
            "author_line": p.short_authors(),
            "year": p.year,
            "venue": p.venue,
            "has_pdf": bool(p.pdf_path),
            "status": p.status,
            "score": round(g["score"], 3),
            "kinds": sorted(g["kinds"], key=lambda k: KINDS.index(k) if k in KINDS else 9),
            "n_hits": len(g["hits"]),
            "hits": g["hits"][:6],
        })
    out.sort(key=lambda r: -r["score"])
    # `total` is how many papers matched, not how many are being shown — a
    # searcher deciding whether to narrow the words needs the first number.
    return {"query": q, "matched": matched, "total": len(out),
            "shown": min(len(out), limit), "papers": out[:limit], **progress}


def passages(db: Session, q: str, *, project_id: str = "", paper_ids: tuple[str, ...] = (),
             limit: int = 20, per_paper: int = 3, chars: int = 1800) -> list[dict[str, Any]]:
    """The retrieval half of a cross-paper answer: real passages, with pages.

    Returns whole indexed rows rather than snippets, because a model asked to
    reason across papers needs the passage, and a reader checking its work needs
    the page it came from. `per_paper` stops one verbose survey from crowding
    out the other nine papers that answer the question.
    """
    ensure(db)
    # Every word, then any of them — and the second *tops up* the first rather
    # than replacing it only when it came back empty. A strict AND that happens
    # to match six passages is not evidence that six is all there is; it is
    # evidence that one rare word co-occurred with the rest six times. The
    # precise hits stay in front, because they are ordered first.
    rows: list[dict[str, Any]] = []
    seen_rows: set[tuple[str, str]] = set()
    for mode_expr in (fts_expr(q, mode="all"), fts_expr(q, mode="any")):
        if not mode_expr or len(rows) >= limit * 4:
            continue
        scope_sql, scope_args = _scope_clause(project_id)
        args: dict[str, Any] = {"q": mode_expr, "lim": limit * 4, **scope_args}
        pid_sql = ""
        if paper_ids:
            names = []
            for i, pid in enumerate(paper_ids):
                names.append(f":p{i}")
                args[f"p{i}"] = pid
            pid_sql = f" AND f.paper_id IN ({', '.join(names)})"
        sql = f"""
            SELECT f.kind, f.paper_id, f.ref_id, f.page, f.body,
                   bm25(corpus_fts, 1.0, 4.0) AS score
            FROM corpus_fts f
            WHERE corpus_fts MATCH :q{scope_sql}{pid_sql}
            ORDER BY score
            LIMIT :lim
        """
        for r in db.execute(text(sql), args).all():
            key = (r[1], r[2])
            if key in seen_rows:
                continue
            seen_rows.add(key)
            rows.append({"kind": r[0], "paper_id": r[1], "ref_id": r[2], "page": r[3],
                         "body": r[4], "score": float(r[5])})

    seen: dict[str, int] = {}
    picked: list[dict[str, Any]] = []
    for r in rows:
        n = seen.get(r["paper_id"], 0)
        if n >= per_paper:
            continue
        seen[r["paper_id"]] = n + 1
        r["body"] = r["body"][:chars]
        picked.append(r)
        if len(picked) >= limit:
            break
    return picked
