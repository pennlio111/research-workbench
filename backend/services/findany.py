"""Find anything you made or collected, by any of the ways you would type it.

Behind every picker that names an artifact — @ in a note, ⛓ link on a mark —
one ranked search over papers, your marks (highlights, notes on passages,
concepts), notebook notes, ideas and projects. A name is matched the way it is
remembered:

    as typed        "curriculum"            substring, whole words ahead
    type-ahead      "adap cur"              each word a prefix of a word in order
    pinyin          "jiegouhua", "jghbc",   full pinyin, initials, or any mix of
                    "jiegou bc"             the two, syllable by syllable
    fuzzy           "fnt" → FooNet,          letters in order, and small typos
                    "curiculum"

Pinyin is worked out once per distinct text and kept; everything else is cheap
enough to do per keystroke on a personal library.
"""

from __future__ import annotations

import difflib
import re
from functools import lru_cache
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from ..models import Annotation, Idea, Paper, Project

try:  # pinyin for Chinese text; without it Chinese still matches by its characters
    from pypinyin import Style, lazy_pinyin
except ImportError:  # pragma: no cover
    lazy_pinyin = None  # type: ignore[assignment]

_HAN = re.compile(r"[㐀-鿿豈-﫿]")
_WORD = re.compile(r"[a-z0-9]+|[㐀-鿿豈-﫿]")

KINDS = ("mark", "paper", "note", "idea", "project")


@lru_cache(maxsize=20000)
def _syllables(text: str) -> tuple[str, ...]:
    """The text's Chinese characters as pinyin syllables, in order ("" when none)."""
    if lazy_pinyin is None or not _HAN.search(text):
        return ()
    han = "".join(_HAN.findall(text))[:80]
    return tuple(s.lower() for s in lazy_pinyin(han, style=Style.NORMAL, errors="ignore") if s)


def _pinyin_tokens(q: str, syl: tuple[str, ...]) -> bool:
    """Space-separated pinyin pieces, each spelling a run of syllables, in
    order, with syllables allowed between them: "jiegou bc" names 结构化编程
    (jie gou · hua · bian cheng)."""
    parts = [re.sub(r"[^a-z]", "", x) for x in q.split()]
    parts = [x for x in parts if x]
    if len(parts) < 2:
        return False
    j = 0
    for part in parts:
        hit = next((k for k in range(j, len(syl)) if _pinyin_match(part, syl[k:], anchored=True)), -1)
        if hit < 0:
            return False
        # Move past the syllables this piece used: at least one.
        used = _pinyin_span(part, syl[hit:])
        j = hit + max(1, used)
    return True


def _pinyin_span(q: str, syl: tuple[str, ...]) -> int:
    """How many syllables, from the start, `q` spells (fewest that work)."""
    for n in range(1, len(syl) + 1):
        if _pinyin_match(q, syl[:n], anchored=True, whole=True):
            return n
    return 1


def _pinyin_match(q: str, syl: tuple[str, ...], *, anchored: bool = False, whole: bool = False) -> bool:
    """Can `q` be spelled by a run of consecutive syllables, taking from each a
    prefix of at least one letter? That covers full pinyin ("jiegou"), initials
    ("jg") and every mix ("jiegoubc", "jghuabc")."""
    if not q or not syl:
        return False

    @lru_cache(maxsize=None)
    def from_(i: int, j: int) -> bool:  # q[i:] spelled starting at syllable j
        if i == len(q):
            return True
        if j == len(syl):
            return False
        s = syl[j]
        for k in range(min(len(s), len(q) - i), 0, -1):
            if q[i:i + k] == s[:k] and from_(i + k, j + 1):
                return True
        return False

    if whole:
        @lru_cache(maxsize=None)
        def exact(i: int, j: int) -> bool:  # q[i:] spelled by exactly syl[j:]
            if j == len(syl):
                return i == len(q)
            s = syl[j]
            return any(q[i:i + k] == s[:k] and exact(i + k, j + 1) for k in range(min(len(s), len(q) - i), 0, -1))
        return exact(0, 0)
    starts = [0] if anchored else range(len(syl))
    return any(from_(0, j) for j in starts if syl[j][:1] == q[:1])


def _subsequence(q: str, text: str) -> int:
    """How tightly `q`'s letters sit in order inside `text` (0 = not at all)."""
    pos, start = 0, -1
    for ch in q:
        pos = text.find(ch, pos)
        if pos < 0:
            return 0
        if start < 0:
            start = pos
        span = pos - start
    # Letters spread across a paragraph are a coincidence, not a match: only
    # a tight run counts ("ntw" in "network", not g…p…a over forty words).
    gaps = span - len(q)
    if gaps > max(2, len(q) // 2):
        return 0
    return 30 - 5 * gaps


def score(query: str, text: str) -> float:
    """How well `query` names `text`; 0 when it does not."""
    q = query.strip().lower()
    t = (text or "").lower()
    if not q or not t:
        return 0.0
    if q in t:
        at = t.find(q)
        word_start = at == 0 or not t[at - 1].isalnum()
        return 100 + (10 if at == 0 else 6 if word_start else 0) - min(len(t), 200) / 100
    words = _WORD.findall(t)
    qt = _WORD.findall(q)
    # Type-ahead: every word typed is the start of a word in the text, in order.
    if qt and words:
        i = 0
        for w in qt:
            while i < len(words) and not words[i].startswith(w):
                i += 1
            if i == len(words):
                break
            i += 1
        else:
            return 85 - min(len(words), 40) / 10
    # Pinyin: the query in Latin letters against the text's Chinese.
    syl = _syllables(text)
    if syl:
        compact = re.sub(r"[^a-z]", "", q)
        if compact and _pinyin_match(compact, syl):
            whole = "".join(syl)
            return 80 if whole.startswith(compact) or compact == "".join(s[0] for s in syl) else 74
        if _pinyin_tokens(q, syl):
            return 72
    # Fuzzy: letters in order, then near-miss spellings of a word.
    compact = q.replace(" ", "")
    tight = _subsequence(compact, t.replace(" ", "")) if len(compact) >= 2 else 0
    if tight:
        return 40 + tight
    if len(q) >= 4 and words:
        best = max(difflib.SequenceMatcher(None, q, w).ratio() for w in words if abs(len(w) - len(q)) <= 3) \
            if any(abs(len(w) - len(q)) <= 3 for w in words) else 0
        if best >= 0.78:
            return 30 + 20 * best
    return 0.0


def _best(query: str, *texts: str) -> float:
    return max((score(query, x) for x in texts if x), default=0.0)


def _age_days(at: str) -> float:
    from datetime import datetime, timezone
    try:
        t = datetime.fromisoformat((at or "").replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return max(0.0, (datetime.now(timezone.utc) - t).total_seconds() / 86400)
    except ValueError:
        return 365.0


def _nearness(db: Session, near: str) -> dict[str, float]:
    """How close each artifact is to the paper being read, as a bonus by id:
    your comments on it and notes tied to it first, then the papers it grew
    out of, then the papers it shares a project with."""
    from ..models import PaperLink, ProjectPaper
    try:
        from ..models import Anchor, Thought  # noqa: F401
    except ImportError:  # pragma: no cover
        Anchor = None  # type: ignore[assignment]
    bonus: dict[str, float] = {}
    marks = set(db.scalars(select(Annotation.id).where(Annotation.paper_id == near)))
    for m in marks:
        bonus[m] = 14
    if Anchor is not None:
        for tid, kind, target in db.execute(select(Anchor.thought_id, Anchor.target_kind, Anchor.target_id)):
            if (kind == "paper" and target == near) or (kind == "mark" and target in marks):
                bonus[tid] = max(bonus.get(tid, 0), 12)
    for src in db.scalars(select(PaperLink.src_paper_id).where(PaperLink.dst_paper_id == near)):
        if src:
            bonus[src] = max(bonus.get(src, 0), 8)
    projects = set(db.scalars(select(ProjectPaper.project_id).where(ProjectPaper.paper_id == near)))
    if projects:
        for pid in db.scalars(select(ProjectPaper.paper_id).where(ProjectPaper.project_id.in_(projects))):
            bonus[pid] = max(bonus.get(pid, 0), 3)
    bonus.pop(near, None)
    return bonus


def find(db: Session, q: str, *, kinds: tuple[str, ...] = KINDS, project_id: str = "",
         limit: int = 10, exclude: str = "", near: str = "", deep: bool = False) -> list[dict[str, Any]]:
    """The artifacts `q` names best, across `kinds`, best first.

    Ties between equally good names go to what is nearer the paper being read
    (`near`) and to what is newer. With nothing typed, that is the whole
    ranking: what is nearest and newest, so the first thing offered is a
    comment on this paper rather than the library's first paper.
    """
    q = (q or "").strip()
    if not q and not near:
        near_bonus: dict[str, float] = {}
    else:
        near_bonus = _nearness(db, near) if near else {}

    def match(*texts: str) -> float:
        return _best(q, *texts) if q else 1.0

    projects = list(db.scalars(select(Project)).all())
    key_of = {p.id: (p.key or p.id) for p in projects}
    here_key = key_of.get(project_id, "")
    out: list[dict[str, Any]] = []

    if "paper" in kinds:
        # When you last opened or worked on each paper: recency is when you
        # were last in it, not only when it came in.
        from sqlalchemy import func

        from ..models import Event
        touched = dict(db.execute(select(Event.object_id, func.max(Event.at)).where(
            Event.actor == "you", Event.object_type == "paper").group_by(Event.object_id)).all())
        ql = q.lower()
        for p in db.scalars(select(Paper)):
            if p.id == near:
                continue
            short = (p.title or "").split(":")[0]
            cite = p.cite_tag()
            # Found by its reference tag too, as the paper itself cites it:
            # "huang 2025", "huang et al", or any author's name and the year.
            s = match(p.title or "", short, p.arxiv_id or "", cite,
                      f"{' '.join(p.surnames())} {p.year or ''}")
            # Asked to look deeper (⌘K): a paper whose abstract has the word,
            # below every title that names it, above a loose fuzzy match.
            if deep and ql and len(ql) >= 3 and s < 60 and re.search(rf"(?<![a-z0-9]){re.escape(ql)}", (p.abstract or "").lower()):
                s = 60
            if s:
                out.append({"kind": "paper", "id": p.id, "title": p.title, "href": f"#/paper/{p.id}", "cite": cite,
                            "sub": cite or str(p.year or ""),
                            "score": s + (4 if s >= 100 else 0),
                            "at": max(p.added_at or "", touched.get(p.id) or "")})
    if "mark" in kinds:
        titles = {}
        # The AI read's notes count too, on the paper being read: a verdict
        # answers its Claims and Challenges by citing them.
        mine_or_here = Annotation.origin != "ai"
        if near:
            mine_or_here = or_(mine_or_here, (Annotation.paper_id == near) & (Annotation.comment != ""))
        for a in db.scalars(select(Annotation).where(mine_or_here)):
            if a.id == exclude or not (a.quote or a.comment):
                continue
            concept = next((t[len("concept:"):] for t in (a.tags or []) if str(t).startswith("concept:")), "")
            if not q and not (a.comment or concept):
                continue  # with nothing typed, only what you wrote something on
            s = match(concept, a.comment or "", a.quote or "", " ".join(t for t in (a.tags or []) if not str(t).startswith("concept:")))
            # "#3" (or "3") is your mark number 3 on the paper being read.
            num = re.fullmatch(r"#?(\d{1,4})", q)
            if num and a.paper_id == near and a.seq and int(num.group(1)) == a.seq:
                s = 300
            elif num and not s:
                continue
            if not s:
                continue
            if a.paper_id not in titles:
                paper = db.get(Paper, a.paper_id)
                titles[a.paper_id] = paper.title if paper else ""
            ai_word = {"claim": "AI claim", "challenge": "AI challenge", "dig": "AI compare"}.get(a.role or "", "AI note")
            kind = (ai_word if a.origin == "ai" else
                    "your concept" if concept else "your comment" if a.comment else "your highlight")
            where = "this paper" if a.paper_id == near else titles[a.paper_id].split(':')[0][:30]
            out.append({"kind": "mark", "id": a.id, "paper_id": a.paper_id, "seq": a.seq or 0,
                        "title": concept or a.comment or a.quote, "concept": concept,
                        "href": f"#/paper/{a.paper_id}?mark={a.id}",
                        "sub": f"{f'#{a.seq} · ' if a.seq else ''}{kind} · {where} p{a.page + 1}",
                        # Your own concepts are what a new one most often cites.
                        "score": s + (6 if concept else 3), "at": a.created_at or ""})
    if "idea" in kinds:
        stmt = select(Idea)
        if project_id:
            stmt = stmt.where(Idea.project_id == project_id)
        for i in db.scalars(stmt):
            s = match(i.title or "", i.hypothesis or "")
            if s:
                out.append({"kind": "idea", "id": i.id, "title": i.title,
                            "href": f"#/p/{key_of.get(i.project_id, '')}/studio?idea={i.id}",
                            "sub": "idea", "score": s - 2, "at": i.updated_at or i.created_at or ""})
    if "note" in kinds:
        try:
            from ..models import Thought
        except ImportError:  # pragma: no cover
            Thought = None  # type: ignore[assignment]
        if Thought is not None:
            for n in db.scalars(select(Thought).where(Thought.archived == 0)):
                title = n.title or (n.body or "")[:80]
                s = match(n.title or "", (n.body or "")[:300])
                if s:
                    out.append({"kind": "note", "id": n.id, "title": title,
                                "href": f"#/p/{key_of.get(n.project_id, here_key)}/notebook?t={n.id}",
                                "sub": "note" + (" · on this paper" if near_bonus.get(n.id, 0) >= 12 else ""),
                                "score": s - 3, "at": n.updated_at or n.created_at or ""})
    if "project" in kinds and q:
        for p in projects:
            s = _best(q, p.name or "", p.key or "")
            if s:
                out.append({"kind": "project", "id": p.id, "title": p.name,
                            "href": f"#/p/{p.key or p.id}", "sub": "project", "score": s - 4, "at": ""})

    # Nearer and newer win ties: up to +14 for what is on the paper in front
    # of you, up to +8 for what was made in the last days.
    for r in out:
        r["score"] += near_bonus.get(r["id"], 0) + 8 / (1 + _age_days(r.pop("at")) / 14)
    out.sort(key=lambda r: -r["score"])
    return out[:limit]


_STOP = set("""a an the and or but if then than that this these those with without into onto from for
of to in on at by as is are was were be been being it its it's we our you your they their them he she
his her not no can could would should may might will shall do does did done have has had having also
such very more most much many some any each every other another same about over under between while
which what when where who whom whose why how all both either neither only just still even very paper
papers work method methods result results approach model models using use used show shows shown new
task tasks near rate like based large learning training data language well good better best make makes
made into here there thing things think seems seem where also really just quite rather
first second third success successful without within across around""".split())


def _terms(text: str) -> list[str]:
    """The distinctive words of a passage: Latin words of four letters or more
    that are not filler, and each pair of adjacent Chinese characters."""
    t = (text or "").lower()
    words = [w for w in re.findall(r"[a-z][a-z0-9\-]{3,}", t) if w not in _STOP]
    han = "".join(_HAN.findall(t))
    return words + [han[i:i + 2] for i in range(len(han) - 1)]


def related(db: Session, text: str, *, project_id: str = "", limit: int = 6,
            exclude: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    """What a note is about, for tying it: the papers, your marks and concepts,
    notes and ideas that share its distinctive words — weighted by how rare
    each word is across them, so "curriculum" counts and "learning" barely."""
    import math

    want = set(_terms(text))
    if not want:
        return []
    projects = {p.id: (p.key or p.id) for p in db.scalars(select(Project))}
    cands: list[dict[str, Any]] = []
    for p in db.scalars(select(Paper)):
        cands.append({"kind": "paper", "id": p.id, "title": p.title, "href": f"#/paper/{p.id}",
                      "sub": " · ".join(x for x in [p.short_authors(), str(p.year or "")] if x),
                      "text": f"{p.title} {p.title} {(p.abstract or '')[:600]}"})
    for a in db.scalars(select(Annotation).where(Annotation.origin != "ai")):
        concept = next((t[len("concept:"):] for t in (a.tags or []) if str(t).startswith("concept:")), "")
        if not (a.comment or concept):
            continue
        cands.append({"kind": "mark", "id": a.id, "paper_id": a.paper_id, "title": concept or a.comment[:80],
                      "concept": concept, "href": f"#/paper/{a.paper_id}?mark={a.id}",
                      "sub": "your concept" if concept else "your note on a passage",
                      "text": f"{concept} {concept} {a.comment or ''} {a.quote or ''}"})
    try:
        from ..models import Thought
        for n in db.scalars(select(Thought).where(Thought.archived == 0)):
            cands.append({"kind": "note", "id": n.id, "title": n.title or (n.body or "")[:60],
                          "href": f"#/p/{projects.get(n.project_id, '')}/notebook?t={n.id}", "sub": "note",
                          "text": f"{n.title} {n.title} {(n.body or '')[:600]}"})
    except ImportError:  # pragma: no cover
        pass
    stmt = select(Idea)
    if project_id:
        stmt = stmt.where(Idea.project_id == project_id)
    for i in db.scalars(stmt):
        cands.append({"kind": "idea", "id": i.id, "title": i.title,
                      "href": f"#/p/{projects.get(i.project_id, '')}/studio?idea={i.id}", "sub": "idea",
                      "text": f"{i.title} {i.hypothesis or ''}"})
    bags = [set(_terms(c["text"])) for c in cands]
    df: dict[str, int] = {}
    for b in bags:
        for w in b & want:
            df[w] = df.get(w, 0) + 1
    n = max(1, len(cands))
    out = []
    for c, b in zip(cands, bags):
        if c["id"] in exclude:
            continue
        shared = b & want
        if not shared:
            continue
        s = sum(math.log(1 + n / df[w]) for w in shared)
        if s < 4.0 and len(shared) < 2:
            continue
        c.pop("text")
        out.append({**c, "score": round(s, 2), "because": sorted(shared, key=lambda w: df[w])[:3]})
    out.sort(key=lambda r: -r["score"])
    return out[:limit]
