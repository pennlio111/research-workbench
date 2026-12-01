"""Highlights and marks: placing, tagging, recalling, and finding them."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..models import Annotation, Paper
from ..services import guide
from ..services import findany
from ..services.llm import LLMError, complete, complete_json
from .papers import EDITIONS, get_paper

router = APIRouter(tags=["marks"])


# --------------------------------------------------------------------------
# highlights
# --------------------------------------------------------------------------


class AnnotationIn(BaseModel):
    page: int
    kind: str = "highlight"
    rects: list[dict[str, float]] = Field(default_factory=list)
    strokes: list[list[float]] = Field(default_factory=list)
    width: float = 0.004
    color: str = "yellow"
    quote: str = ""
    comment: str = ""
    tags: list[str] = Field(default_factory=list)
    # Undo restores a deleted mark under its original id, so every reference the
    # client still holds — the undo stack, the recall view, the active selection
    # — keeps pointing at the same thing instead of silently going stale.
    id: str = ""
    # Which edition of the paper it was made on: "" the original, "zh" Chinese.
    edition: str = ""
    # Labelled as it is made (the selection bar's claim, challenge, compare,
    # example): one of the roles a patch may set.
    role: str = ""


CONCEPT_MAX = 120  # characters in a concept's name (tag `concept:<name>`)


def _clean_tags(tags: list[str]) -> list[str]:
    """Trim, lowercase-fold for dedup, keep first-seen spelling, cap the count."""
    out: list[str] = []
    seen: set[str] = set()
    for t in tags:
        t = " ".join(str(t).split())
        # A concept tag carries the concept's whole name; any other tag is a word.
        t = t[:8 + CONCEPT_MAX] if t.startswith("concept:") else t[:48]
        if not t or t.lower() in seen:
            continue
        seen.add(t.lower())
        out.append(t)
    return out[:12]


def _number_marks(paper: Paper) -> bool:
    """Give your marks on a paper that have no number one, in the order they
    were made, after the highest already given. True if any was numbered."""
    todo = sorted((a for a in paper.annotations if a.origin != "ai" and not a.seq), key=lambda a: a.created_at or "")
    top = max([a.seq or 0 for a in paper.annotations] + [0])
    for a in todo:
        top += 1
        a.seq = top
    return bool(todo)


@router.get("/papers/{pid}/annotations")
def list_annotations(pid: str, ed: str = Query("", description="the edition the marks were made on"),
                     db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """The marks made on one edition. A mark is made on the words in front of
    you, and the Chinese edition's words are not the original's: a highlight
    over one would sit on whatever the other has at that place."""
    paper = get_paper(db, pid)
    if _number_marks(paper):
        db.commit()
        db.refresh(paper)
    if not ed:
        try:
            from ..services import ideas as ideas_svc

            if ideas_svc.mark_sent_passages(db, paper):
                db.refresh(paper)
        except Exception:  # catching up old sparks must never cost the reader its marks
            db.rollback()
    return [a.to_dict() for a in sorted(paper.annotations,
                                        key=lambda a: (a.page, a.created_at))
            if (a.edition or "") == ed]


@router.post("/papers/{pid}/annotations", status_code=201)
def add_annotation(pid: str, body: AnnotationIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    p = get_paper(db, pid)
    if body.kind not in Annotation.KINDS:
        raise HTTPException(400, f"unknown mark kind '{body.kind}'")
    if body.id and db.get(Annotation, body.id) is not None:
        raise HTTPException(409, f"annotation '{body.id}' already exists")
    fields = dict(
        paper_id=p.id, page=body.page, kind=body.kind, rects=body.rects,
        strokes=body.strokes, width=body.width, color=body.color,
        quote=body.quote, comment=body.comment, tags=_clean_tags(body.tags),
        edition=body.edition if body.edition in EDITIONS else "",
    )
    if body.role:
        if body.role not in _YOUR_ROLES:
            raise HTTPException(400, f"a mark can be a claim, a challenge or a comparison, not '{body.role}'")
        fields["role"] = body.role
    ann = Annotation(id=body.id, **fields) if body.id else Annotation(**fields)
    _number_marks(p)
    ann.seq = max([a.seq or 0 for a in p.annotations] + [0]) + 1
    db.add(ann)
    # Marking a page is reading it: an untouched paper, or one put down, is in hand again.
    if p.status in ("unread", "to_read", "paused"):
        p.status = "reading"
    db.commit()
    return ann.to_dict()


class AnnotationPatch(BaseModel):
    kind: str | None = None
    color: str | None = None
    comment: str | None = None
    quote: str | None = None
    tags: list[str] | None = None
    #: What the passage points at: a paper, an idea, a web link, or another
    #: mark (one of yours, by id) —
    #: [{"title", "paper_id"?, "idea_id"?, "project_key"?, "url"?, "mark_id"?}].
    refs: list[dict[str, Any]] | None = None
    #: The comment card's place on the page, {x, y} as fractions; {} resets.
    slip: dict[str, float] | None = None
    #: What your note does, as the AI's front notes do (claim, challenge,
    #: dig = compare), or an example / result from the paper;
    #: dig (compare), or "" for a plain comment.
    role: str | None = None


_YOUR_ROLES = ("", "claim", "challenge", "dig", "example")


@router.patch("/annotations/{aid}")
def patch_annotation(aid: str, body: AnnotationPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    ann = db.get(Annotation, aid)
    if ann is None:
        raise HTTPException(404, f"no annotation '{aid}'")
    changes = body.model_dump(exclude_none=True)
    if "kind" in changes and changes["kind"] not in Annotation.KINDS:
        raise HTTPException(400, f"unknown mark kind '{changes['kind']}'")
    if "tags" in changes:
        changes["tags"] = _clean_tags(changes["tags"])
    if "role" in changes and changes["role"] not in _YOUR_ROLES:
        raise HTTPException(400, f"a mark can be a claim, a challenge or a comparison, not '{changes['role']}'")
    if "slip" in changes:
        changes["slip"] = {k: min(1.0, max(0.0, float(v))) for k, v in changes["slip"].items() if k in ("x", "y")}
    if "refs" in changes:
        keep = ("title", "paper_id", "idea_id", "project_key", "url", "mark_id")
        changes["refs"] = [{k: str(r.get(k) or "")[:500] for k in keep if r.get(k)}
                           for r in changes["refs"] if isinstance(r, dict) and r.get("title")][:20]
    # 💡 taken off: the idea sent from it goes back, and the mark stops pointing at it.
    if "tags" in changes and "idea" in (ann.tags or []) and "idea" not in changes["tags"]:
        from ..services import ideas as idea_svc

        idea_svc.unsend(db, ann.id)
        changes["refs"] = [r for r in (changes.get("refs", ann.refs) or []) if not (isinstance(r, dict) and r.get("idea_id"))]
    for k, v in changes.items():
        setattr(ann, k, v)
    db.commit()
    return ann.to_dict()


class TightenIn(BaseModel):
    #: The note as it stands in the box, saved or not; the stored one if empty.
    text: str = ""


_MD_LINK = re.compile(r"\[[^\]]+\]\((?:#/|https?://)[^)\s]+\)")


TIGHTEN_SYSTEM = (
    "You edit a researcher's margin note on a passage of a paper. Rewrite the note so it is "
    "concise and to the point, and clearly about the marked passage: keep the researcher's own "
    "thought, stance and voice (first person if they used it), and their language (Chinese stays "
    "Chinese, English stays English). Cut filler and repetition; do not add claims, praise or "
    "facts the note does not make. Keep every Markdown link of the form [label](address) exactly "
    "as written, character for character, placed where it still reads naturally. One to three "
    "sentences unless the note is a list. Reply with the rewritten note only — no preface, no quotes."
)


@router.post("/annotations/{aid}/tighten")
def tighten_annotation(aid: str, body: TightenIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your note on a passage, rewritten by the app's model: shorter, sharper,
    and about the words it is on. Only suggested — nothing is saved here."""
    ann = db.get(Annotation, aid)
    if ann is None:
        raise HTTPException(404, f"no annotation '{aid}'")
    text = (body.text or ann.comment or "").strip()
    if not text:
        raise HTTPException(422, "nothing to rewrite: the note is empty")
    paper = db.get(Paper, ann.paper_id)
    head = ""
    if paper is not None:
        head = f"Paper: {paper.title}\n"
        if paper.abstract:
            head += f"Abstract (for context): {' '.join(paper.abstract.split())[:900]}\n"
    prompt = (
        f"{head}\nMarked passage (page {ann.page + 1}):\n\"{' '.join((ann.quote or '').split())[:1500]}\"\n\n"
        f"The researcher's note on it:\n{text}\n\nRewrite the note."
    )
    try:
        res = complete(prompt, system=TIGHTEN_SYSTEM, task="analyze", temperature=0.2, max_tokens=600)
    except LLMError as e:
        raise HTTPException(502, f"the model could not rewrite it: {e}") from e
    out = res.text.strip().strip('"').strip()
    # The links are the note's ties; any the model dropped go back on the end.
    lost = [l for l in _MD_LINK.findall(text) if l not in out]
    if lost:
        out = f"{out} {' '.join(lost)}"
    return {"text": out, "model": res.model}


TIGHTEN_LINES_SYSTEM = (
    "You edit a researcher's point-by-point notes on a paper. Each line is one point. Rewrite every line "
    "so it is concise, clear and grammatical — fix typos, cut filler — while keeping the researcher's own "
    "judgement, stance and voice, and their language (Chinese stays Chinese, English stays English). "
    "Strict rules: keep the SAME number of lines in the SAME order; keep each line's leading marker exactly "
    "(+, =, -, *, •, a number like '1.', or none) followed by one space; keep blank lines blank; do not merge, "
    "split, add or drop points; do not add claims or facts the line does not make. Keep every Markdown link "
    "of the form [label](address) exactly as written. Reply with the rewritten lines only — no preface."
)

_MARKER = re.compile(r"^(\s*(?:[-+=*•]|\d+[.)])\s+)")


def keep_lines(before: str, after: str) -> str:
    """The rewrite held to the original's shape: point for point, each with
    the marker it was written with (+ good, = so-so, - not good …). When the
    model merged or split points the count no longer matches, and its text is
    returned as it is rather than forced onto the wrong signs."""
    src = before.split("\n")
    new = [x for x in after.strip().split("\n") if x.strip()]
    if len(new) != sum(1 for x in src if x.strip()):
        return after.strip()
    it = iter(new)
    out = []
    for line in src:
        if not line.strip():
            out.append("")
            continue
        m = _MARKER.match(line)
        body = _MARKER.sub("", next(it), count=1).strip()
        out.append(f"{m.group(1)}{body}" if m else body)
    return "\n".join(out)


class TightenTextIn(BaseModel):
    text: str
    paper_id: str = ""


@router.post("/tighten")
def tighten_text(body: TightenTextIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Point-by-point notes (a take, a list) rewritten by the app's model —
    each point tighter, the list's shape and its +/=/- signs kept. Only
    suggested; nothing is saved here."""
    text = (body.text or "").strip("\n")
    if not text.strip():
        raise HTTPException(422, "nothing to rewrite: the notes are empty")
    head = ""
    paper = db.get(Paper, body.paper_id) if body.paper_id else None
    if paper is not None:
        head = f"Paper: {paper.title}\n"
        if paper.abstract:
            head += f"Abstract (for context): {' '.join(paper.abstract.split())[:900]}\n"
    try:
        res = complete(f"{head}\nThe notes, {len(text.splitlines())} lines:\n{text}\n\nRewrite them.",
                       system=TIGHTEN_LINES_SYSTEM, task="analyze", temperature=0.2, max_tokens=1200)
    except LLMError as e:
        raise HTTPException(502, f"the model could not rewrite it: {e}") from e
    out = keep_lines(text, res.text.strip().strip("`").strip())
    lost = [l for l in _MD_LINK.findall(text) if l not in out]
    if lost:
        out = f"{out} {' '.join(lost)}"
    return {"text": out, "model": res.model}


STAMP_SYSTEM = (
    "You condense a researcher's verdict on a paper into the few points stamped on its cover, "
    "for recalling the paper at a glance months later. Use only what the researcher wrote; add nothing.\n"
    "Return JSON: {\"points\": [{\"sign\": \"+\"|\"=\"|\"-\", \"text\": \"...\"}]}\n"
    "How to read the verdict: a note line starting + is good, = is so-so, - is not good; lines under "
    "'Weak spots' are not good. A claim marked ✓ holds or ✓ survives is good, ✗ is not good, ◐ partly or ? is so-so; "
    "the text after 'because' or 'my answer' is the researcher's reason.\n"
    "- 3 or 4 points: keep the researcher's sign. Give at least one + when anything was judged good, "
    "and at least one - when anything was judged not good. Put + points first, then =, then -.\n"
    "- Each text at most 9 words, plain words, no citations, no links, no Markdown, no ending period.\n"
    "- Keep the researcher's judgement, not the paper's own claims restated.\n"
    "- Fix grammar; keep technical names (method, model, metric) as written."
)


class StampIn(BaseModel):
    body: str = ""


@router.post("/papers/{pid}/take-stamp")
def take_stamp(pid: str, body: StampIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your take on a paper, condensed by the app's model to the few + / = / -
    points stamped on its cover. Cached on the paper against the take's text,
    so it is only rewritten when the take changes."""
    import hashlib

    from sqlalchemy.orm.attributes import flag_modified

    paper = db.get(Paper, pid)
    if paper is None:
        raise HTTPException(404, f"no paper '{pid}'")
    text = (body.body or "").strip()
    if not text:
        return {"points": []}
    key = hashlib.sha1(text.encode()).hexdigest()[:16]
    meta = dict(paper.meta or {})
    cached = meta.get("take_stamp") or {}
    if cached.get("key") == key and cached.get("points"):
        return {"points": cached["points"], "cached": True}
    plain = _MD_LINK.sub("", text)
    plain = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", plain)
    prompt = f"Paper: {paper.title}\n\nThe researcher's verdict (Markdown):\n{plain[:6000]}\n\nCondense it."
    try:
        data, res = complete_json(prompt, system=STAMP_SYSTEM, task="analyze", temperature=0.2, max_tokens=400)
    except LLMError as e:
        raise HTTPException(502, f"the model could not condense it: {e}") from e
    points = []
    for p in (data.get("points") or [])[:4]:
        sign = str(p.get("sign", "=")).strip()
        sign = "-" if sign in ("-", "−", "–") else sign if sign in ("+", "=") else "="
        t = " ".join(str(p.get("text", "")).split()).rstrip(".")
        if t:
            points.append({"sign": sign, "text": t[:90]})
    meta["take_stamp"] = {"key": key, "points": points, "model": res.model}
    paper.meta = meta
    flag_modified(paper, "meta")
    db.commit()
    return {"points": points, "cached": False}


@router.delete("/annotations/{aid}")
def delete_annotation(aid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    ann = db.get(Annotation, aid)
    if ann is None:
        raise HTTPException(404, f"no annotation '{aid}'")
    from ..services import ideas as idea_svc

    # An idea sent from this passage goes with it (one you have worked on stays).
    unsent = idea_svc.unsend(db, aid)
    db.delete(ann)
    db.commit()
    return {"deleted": aid, "unsent": unsent}


# --------------------------------------------------------------------------
# mark tags and recall
#
# A tag is not owned by a paper. The whole point is that one tag gathers every
# place it was used — across pages, and across the library — so both endpoints
# take an optional `paper` scope and default to the wider view.
# --------------------------------------------------------------------------


def _tagged(db: Session, tags: list[str], paper_id: str = "") -> list[Annotation]:
    """Annotations carrying any of `tags`.

    The JSON column is TEXT in SQLite, so the LIKE is only a cheap prefilter to
    keep the scan small; membership is decided in Python, where the parsed list
    is authoritative and "state" cannot match "state-value".
    """
    q = select(Annotation)
    if paper_id:
        q = q.where(Annotation.paper_id == paper_id)
    if tags:
        q = q.where(or_(*[Annotation.tags.like(f'%"{t}"%') for t in tags]))
    return list(db.execute(q).scalars())


@router.get("/find")
def find_anything(q: str = "", kinds: str = "", project: str = "", limit: int = Query(10, ge=1, le=40),
                  exclude: str = "", near: str = "", deep: bool = False, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Papers, your marks and concepts, notes, ideas and projects, by any way
    you would type the name: as written, type-ahead, pinyin, or fuzzily. See
    services/findany.py."""
    want = tuple(k for k in kinds.split(",") if k in findany.KINDS) or findany.KINDS
    return {"results": findany.find(db, q, kinds=want, project_id=project, limit=limit, exclude=exclude, near=near, deep=deep)}


class RelatedIn(BaseModel):
    text: str
    project: str = ""
    exclude: list[str] = Field(default_factory=list)


@router.post("/find/related")
def find_related(body: RelatedIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """What a passage of writing is about — papers, your concepts and notes,
    ideas — for suggesting what to tie a note to. No model involved."""
    return {"results": findany.related(db, body.text, project_id=body.project, exclude=tuple(body.exclude))}


@router.get("/marks/search")
def search_marks(q: str = "", limit: int = Query(8, ge=1, le=40), exclude: str = "",
                 db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your own marks — highlights, notes on passages, concepts — by their words.

    Every mark has a lasting id, so it can be found and cited from anywhere: a
    note, another mark, a concept that builds on an earlier one. Matched on
    the passage, your note on it and its tags; the AI read's marks are left out.
    """
    words = [w for w in q.lower().split() if w]
    if not words:
        return {"marks": []}
    stmt = select(Annotation).where(Annotation.origin != "ai")
    for w in words[:4]:
        like = f"%{w}%"
        stmt = stmt.where(Annotation.quote.ilike(like) | Annotation.comment.ilike(like)
                          | Annotation.tags.ilike(like))
    rows = [a for a in db.scalars(stmt.order_by(Annotation.created_at.desc()).limit(limit * 3)).all()
            if a.id != exclude and (a.quote or a.comment)][:limit]
    titles = {p.id: p.title for p in db.scalars(select(Paper).where(Paper.id.in_({a.paper_id for a in rows})))}
    out = []
    for a in rows:
        concept = next((t[len("concept:"):] for t in (a.tags or []) if str(t).startswith("concept:")), "")
        out.append({"id": a.id, "paper_id": a.paper_id, "paper_title": titles.get(a.paper_id, ""),
                    "page": a.page, "quote": (a.quote or "")[:200], "comment": (a.comment or "")[:200],
                    "concept": concept, "color": a.color})
    return {"marks": out}


@router.get("/marks/tags")
def mark_tags(paper: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Every tag in use, with how many marks and how many papers carry it.

    `paper` does not filter — it decides what `here` counts. The pair is the
    point: `count` is what an idea has accumulated across everything you have
    read, `here` is what the paper in front of you contributed, and a tag whose
    two numbers diverge is a thread running through the literature rather than a
    note about one paper. Scoping the whole query to `paper` would collapse them
    into the same number and throw that away.
    """
    counts: dict[str, dict[str, Any]] = {}
    for ann in db.execute(select(Annotation)).scalars():
        for t in ann.tag_list():
            # `ai:*` is bookkeeping — which marks the AI read laid — not a tag
            # anyone chose, so it is never offered or listed as one.
            if t.startswith("ai:"):
                continue
            slot = counts.setdefault(t, {"name": t, "count": 0, "papers": set(), "here": 0})
            slot["count"] += 1
            slot["papers"].add(ann.paper_id)
            if paper and ann.paper_id == paper:
                slot["here"] += 1
    out = [{"name": v["name"], "count": v["count"], "papers": len(v["papers"]), "here": v["here"]}
           for v in counts.values()]
    out.sort(key=lambda t: (-t["count"], t["name"].lower()))
    return {"tags": out}


@router.get("/marks/tag-papers")
def tag_papers(tag: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Which papers carry one tag, and how much of it each holds.

    The question a tag raises once it has been used twice is *where else does
    this idea live* — and neither endpoint above answers it. `/marks/tags` knows
    how many papers carry a tag but not which; `/marks/recall` knows which, but
    only by shipping every mark it finds, freehand strokes and all, to be
    counted on the other side. Reading a thread's shape should not cost a
    megabyte of ink. This is the census and nothing else.
    """
    want = tag.strip().lower()
    if not want:
        return {"tag": tag, "count": 0, "papers": []}

    per: dict[str, int] = {}
    for ann in _tagged(db, [tag.strip()]):
        if any(t.lower() == want for t in ann.tag_list()):
            per[ann.paper_id] = per.get(ann.paper_id, 0) + 1

    known = {p.id: p for p in db.execute(
        select(Paper).where(Paper.id.in_(per.keys()))
    ).scalars()} if per else {}
    out = []
    for pid, n in per.items():
        src = known.get(pid)
        out.append({
            "id": pid,
            "title": src.title if src else "(deleted paper)",
            "author_line": src.short_authors() if src else "",
            "year": src.year if src else None,
            "count": n,
        })
    # Heaviest first: where an idea lives *most* is the paper worth opening.
    out.sort(key=lambda p: (-p["count"], (p["title"] or "").lower()))
    return {"tag": tag.strip(), "count": sum(per.values()), "papers": out}


class TagRename(BaseModel):
    name: str
    to: str


@router.post("/marks/tags/rename")
def rename_mark_tag(body: TagRename, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Rename a tag across the library — which is also how two tags are merged.

    Renaming onto a name already in use is not a second operation. Every mark
    carrying `name` comes to carry `to`, and the marks that already carried both
    end up holding one of it, because `_clean_tags` folds duplicates. That *is*
    a merge, and a separate endpoint for it would only be a second way to get
    the same thing subtly wrong.

    What the call promises is how the library *reads* afterwards: it spells the
    tag exactly `to`. So marks already carrying the target under some other
    capitalisation are brought onto the chosen spelling too — otherwise merging
    "alpha" into "BETA" leaves the untouched "beta"s standing beside it, and the
    panel shows two rows for what was just declared to be one idea.

    Library-wide and in one transaction, deliberately. A tag is not owned by a
    paper, so a client renaming it a mark at a time is one request per mark over
    a set it has to gather first — and a failure part-way leaves both spellings
    of one idea in the library for good, which is the exact condition renaming
    exists to end.
    """
    src = body.name.strip()
    dst = _clean_tags([body.to])
    if not src:
        raise HTTPException(400, "no tag named")
    if not dst:
        raise HTTPException(400, "a tag cannot be renamed to nothing — delete it instead")

    target = dst[0]
    low, want = src.lower(), target.lower()
    touched = merged = 0
    for ann in _tagged(db, [src, target]):
        cur = ann.tag_list()
        held = {t.lower() for t in cur}
        if low not in held and want not in held:
            continue  # the LIKE prefilter is loose; this is the real test
        # A merge is two ideas becoming one. Re-spelling a tag as itself in
        # different capitals is not that, however much it looks like it here.
        if low != want and low in held and want in held:
            merged += 1
        # Rewritten in place rather than removed and appended, so the tag keeps
        # its position on the mark instead of jumping to the end of the row.
        after = _clean_tags([target if t.lower() in (low, want) else t for t in cur])
        if after == cur:
            continue
        ann.tags = after
        touched += 1
    db.commit()
    return {"from": src, "to": target, "marks": touched, "merged": merged}


@router.delete("/marks/tags")
def delete_mark_tag(name: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Take a tag off every mark carrying it, everywhere.

    The marks themselves stay. Deleting a tag ends a thread, and losing the
    passages it ran through would be a far larger act than the one being asked
    for — a mistagged highlight is still a highlight.

    Named by query rather than by path because a tag is free text: `_clean_tags`
    only trims and caps it, so "value/policy" is a perfectly ordinary tag and a
    path segment cannot carry it.
    """
    low = name.strip().lower()
    if not low:
        raise HTTPException(400, "no tag named")
    touched = 0
    for ann in _tagged(db, [name.strip()]):
        cur = ann.tag_list()
        kept = [t for t in cur if t.lower() != low]
        if len(kept) == len(cur):
            continue
        ann.tags = kept
        touched += 1
    db.commit()
    return {"name": name.strip(), "marks": touched}


@router.get("/marks/recall")
def recall_marks(
    tags: str = "",
    mode: str = Query("any", pattern="^(any|all)$"),
    paper: str = "",
    scope: str = Query("library", pattern="^(paper|library)$"),
    limit: int = Query(300, ge=1, le=2000),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Gather every mark carrying these tags, newest paper context included.

    This is what the reader collapses down to: the passages themselves, pulled
    out of wherever they live and stacked in one column.
    """
    want = _clean_tags([t for t in tags.split(",") if t.strip()])
    if not want:
        return {"tags": [], "mode": mode, "scope": scope, "count": 0, "hits": []}

    scoped_paper = paper if scope == "paper" else ""
    if scope == "paper" and not paper:
        raise HTTPException(400, "scope=paper needs a paper id")

    wanted = {t.lower() for t in want}
    hits: list[dict[str, Any]] = []
    for ann in _tagged(db, want, scoped_paper):
        have = {t.lower() for t in ann.tag_list()}
        if not (wanted <= have if mode == "all" else wanted & have):
            continue
        hits.append(ann.to_dict())

    # Reading order — a recall list is a document, not a feed.
    papers = {p.id: p for p in db.execute(
        select(Paper).where(Paper.id.in_({h["paper_id"] for h in hits}))
    ).scalars()} if hits else {}
    for h in hits:
        src = papers.get(h["paper_id"])
        h["paper"] = {
            "id": h["paper_id"],
            "title": src.title if src else "(deleted paper)",
            "author_line": src.short_authors() if src else "",
            "year": src.year if src else None,
        }
    hits.sort(key=lambda h: ((h["paper"]["title"] or "").lower(), h["page"],
                             (h["rects"][0]["y"] if h["rects"] else 0.0)))
    return {"tags": want, "mode": mode, "scope": scope,
            "count": len(hits), "hits": hits[:limit]}


class RecalledIn(BaseModel):
    paper_id: str
    key: str
    got_it: bool


@router.get("/recall-set")
def recall_set(project: str = "", limit: int = Query(12, ge=1, le=60),
               exclude_paper: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Chunks to try to remember, mixed across the project's papers."""
    return guide.recall_set(db, project_id=project, limit=limit, exclude_paper=exclude_paper)


@router.post("/recall-set/mark")
def mark_recalled(body: RecalledIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        return guide.mark_recalled(db, body.paper_id, body.key, body.got_it)
    except ValueError as e:
        raise HTTPException(404, str(e))


# --------------------------------------------------------------------------
# links in: what other papers' marks say about this one
# --------------------------------------------------------------------------

@router.get("/papers/{pid}/cited-by")
def cited_by(pid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your marks on other papers whose comment cites this one with @ — the
    other end of a link made from there. A tie between two papers is one
    thought, and it should be findable from either side."""
    get_paper(db, pid)
    needle = f"#/paper/{pid}"
    rows = db.scalars(select(Annotation).where(Annotation.paper_id != pid, Annotation.origin != "ai",
                                               Annotation.comment.contains(needle))).all()
    # A paper id is a prefix of nothing else, but the address must end there.
    rows = [a for a in rows if re.search(re.escape(needle) + r"(?=[?)#\s])", a.comment or "")]
    titles = {p.id: p.title for p in db.scalars(select(Paper).where(Paper.id.in_({a.paper_id for a in rows}))).all()}
    out = [{"id": a.id, "paper_id": a.paper_id, "paper_title": titles.get(a.paper_id, ""), "page": a.page,
            "quote": a.quote or "", "comment": a.comment or "", "role": a.role or ""}
           for a in sorted(rows, key=lambda a: (titles.get(a.paper_id, ""), a.page))]
    return {"links": out}
