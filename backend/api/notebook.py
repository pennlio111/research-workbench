"""The notebook: thoughts you wrote, and what they are tied to.

Everything here is the reader's own output. Nothing in this module calls a
model, and that is a design decision rather than an omission — the point of
the notebook is the generation effect, and a surface that will finish your
sentence for you is a surface that quietly removes the part that does the
learning. Models are one click away in the reader, in Ask, and in Studio.
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import settings
from ..db import get_db
from ..models import Anchor, Annotation, Idea, Paper, Project, TNode, Thought, utcnow

router = APIRouter(prefix="/notebook", tags=["notebook"])


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def _get(db: Session, tid: str) -> Thought:
    t = db.get(Thought, tid)
    if not t:
        raise HTTPException(status_code=404, detail="no such thought")
    return t


def papers_of(db: Session, thoughts: list[Thought]) -> dict[str, list[str]]:
    """The papers each note is about: those it names, and those holding a
    passage it links. A note on exactly one is that paper's own note (local);
    one on none, or several, is a project-level note (global)."""
    marks = list({a.target_id for t in thoughts for a in t.anchors
                  if a.target_kind == "mark" and a.target_id})
    where = (dict(db.execute(select(Annotation.id, Annotation.paper_id)
                             .where(Annotation.id.in_(marks))).all()) if marks else {})
    out: dict[str, list[str]] = {}
    for t in thoughts:
        ids: list[str] = []
        for a in t.anchors:
            pid = (a.target_id if a.target_kind == "paper"
                   else where.get(a.target_id, "") if a.target_kind == "mark" else "")
            if pid and pid not in ids:
                ids.append(pid)
        out[t.id] = ids
    return out


def home_of(t: Thought, papers: list[str]) -> str:
    """The paper whose own note this is (a ▤ paper note), or "" for a ◎
    project note. Pinned by scope "paper" (to `home_paper`) or "global";
    otherwise one paper makes it that paper's note and none or several don't."""
    if t.scope == "global":
        return ""
    if t.scope == "paper":
        return t.home_paper if t.home_paper in papers else (papers[0] if papers else "")
    return papers[0] if len(papers) == 1 else ""


def _with_papers(db: Session, thoughts: list[Thought]) -> list[dict[str, Any]]:
    on = papers_of(db, thoughts)
    pids = list({p for ids in on.values() for p in ids})
    # Columns, not rows: a Paper row drags its notes and marks along.
    titles = dict(db.execute(select(Paper.id, Paper.title).where(Paper.id.in_(pids))).all()) if pids else {}
    return [{**t.to_dict(), "paper_ids": on[t.id], "home_paper_id": home_of(t, on[t.id]),
             "papers": [{"id": p, "title": titles.get(p, "")} for p in on[t.id]]} for t in thoughts]


def _clean_kind(kind: str) -> str:
    return kind if kind in Thought.KINDS else "insight"


def _clean_relation(rel: str) -> str:
    return rel if rel in Anchor.RELATIONS else "about"


def _clean_target(kind: str) -> str:
    if kind not in Anchor.TARGETS:
        raise HTTPException(status_code=400, detail=f"unknown anchor target '{kind}'")
    return kind


def _resolve_label(db: Session, target_kind: str, target_id: str, given: str) -> str:
    """What to call the far end.

    A label supplied by the caller wins — for an outside anchor it is the only
    thing there is, and for the rest it is what the reader saw when they made
    the link. Otherwise it is looked up once and frozen, so the edge stays
    legible after the thing it points at is renamed or deleted.
    """
    if given.strip():
        return given.strip()
    if not target_id:
        return ""
    if target_kind == "paper":
        p = db.get(Paper, target_id)
        return p.title if p else ""
    if target_kind == "mark":
        m = db.get(Annotation, target_id)
        return (m.quote or m.comment or "a mark")[:180] if m else ""
    if target_kind == "thought":
        t = db.get(Thought, target_id)
        return t.title if t else ""
    if target_kind == "idea":
        i = db.get(Idea, target_id)
        return i.title if i else ""
    if target_kind == "node":
        n = db.get(TNode, target_id)
        return n.title if n else ""
    return ""



def _end(db: Session, kind: str, target_id: str, label: str, *, side: str) -> tuple[str, str, str]:
    """Validate and normalise one end of a claim.

    Both ends obey the same rules, which is the point: once the left side can
    be something other than the thought, there is nothing special about either
    of them.
    """
    kind = _clean_target(kind)
    if kind == "outside":
        if not label.strip():
            raise HTTPException(status_code=400, detail=f"the {side} of this needs a name")
        return kind, "", label.strip()
    if not target_id:
        raise HTTPException(status_code=400, detail=f"the {side} of this needs a {kind} to point at")
    return kind, target_id, _resolve_label(db, kind, target_id, label)


# --------------------------------------------------------------------------
# thoughts
# --------------------------------------------------------------------------

class AnchorIn(BaseModel):
    #: The left side. Left blank it is the thought itself, which is what keeps
    #: the ordinary case free to write.
    from_kind: str = ""
    from_id: str = ""
    from_label: str = ""

    target_kind: str = "paper"
    target_id: str = ""
    label: str = ""
    relation: str = "about"
    why: str = ""


class ThoughtIn(BaseModel):
    title: str = ""
    body: str = ""
    kind: str = "insight"
    project_id: str = ""
    tags: list[str] = Field(default_factory=list)
    confidence: int = 0
    sketch: dict[str, Any] = Field(default_factory=dict)
    #: Anchors can be made in the same request as the thought, because that is
    #: how they actually arrive: you write something down *because* of the
    #: passage you were reading, and a second round trip to say so is a second
    #: chance to not bother.
    anchors: list[AnchorIn] = Field(default_factory=list)
    #: "paper" makes it a paper note (on `home_paper`, else its first paper)
    #: even when it names others; "global" a project note; "" its papers decide.
    scope: str = ""
    home_paper: str = ""


@router.get("/thoughts")
def list_thoughts(
    project: str = "",
    kind: str = "",
    tag: str = "",
    q: str = "",
    target_kind: str = "",
    target_id: str = "",
    archived: bool = False,
    limit: int = 200,
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    stmt = select(Thought).where(Thought.archived == (1 if archived else 0))
    # A verdict is your take on a paper, kept with the paper (the Guide, the
    # library's take column) — not a note. Asked for by its tag only.
    if tag != "verdict":
        stmt = stmt.where(Thought.tags.notlike('%"verdict"%'))
    if project:
        # Unfiled thoughts come back for every project, and that is the whole
        # point of leaving `project_id` blank: a thought about how attention
        # works is not the property of whichever project happened to be open
        # when it arrived. Filtering it out here — while the rail counts it —
        # is what made the notebook look empty next to a badge saying 3.
        stmt = stmt.where(Thought.seen_in(project))
    if kind:
        stmt = stmt.where(Thought.kind == kind)
    if q.strip():
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(Thought.title.ilike(like), Thought.body.ilike(like)))
    if target_kind:
        sub = select(Anchor.thought_id).where(Anchor.target_kind == target_kind)
        if target_id:
            sub = sub.where(Anchor.target_id == target_id)
        stmt = stmt.where(Thought.id.in_(sub))

    rows = db.scalars(stmt.order_by(Thought.created_at.desc()).limit(max(1, min(limit, 1000)))).all()
    # Tag filtering is done here rather than in SQL: tags are a JSON array and
    # the library is small enough that a scan costs nothing next to the
    # complexity of json_each in a portable query.
    if tag:
        rows = [t for t in rows if tag in (t.tags or [])]
    return {"thoughts": _with_papers(db, list(rows)), "total": len(rows)}


@router.get("/by-paper")
def notes_by_paper(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Each paper's own notes — the ones about it and no other paper — by
    paper id, for listing under the paper wherever it is shown. Verdicts are
    left out: the library already puts your take in front of the paper."""
    rows = db.scalars(select(Thought).where(
        Thought.archived == 0,
        Thought.id.in_(select(Anchor.thought_id).where(Anchor.target_kind.in_(["paper", "mark"]))),
    ).order_by(Thought.anchor.desc(), Thought.starred.desc(), Thought.updated_at.desc())).all()
    rows = [t for t in rows if "verdict" not in (t.tags or [])]
    on = papers_of(db, rows)
    out: dict[str, list[dict[str, Any]]] = {}
    for t in rows:
        home = home_of(t, on[t.id])
        if home:
            out.setdefault(home, []).append({
                "id": t.id, "title": t.title, "gist": (t.body or "")[:200], "kind": t.kind,
                "tags": t.tags or [], "starred": bool(t.starred), "anchor": bool(t.anchor),
                "projects": [f.project_id for f in t.filings], "updated_at": t.updated_at,
            })
    return out


# --- images in notes ---------------------------------------------------------
# Pasted, dropped or picked into a note, or a picture imported as a note. Kept
# by their content (the same picture twice is one file), so a note being
# written — with no id yet — can hold one, and two notes can share it. Only
# raster formats, known by their first bytes: an SVG served from here could
# run script in the app's own origin.
IMAGE_KINDS = {
    b"\x89PNG\r\n\x1a\n": ("png", "image/png"),
    b"\xff\xd8\xff": ("jpg", "image/jpeg"),
    b"GIF87a": ("gif", "image/gif"),
    b"GIF89a": ("gif", "image/gif"),
}
IMAGE_MAX = 20_000_000


def _image_kind(data: bytes) -> tuple[str, str] | None:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ("webp", "image/webp")
    return next((k for sig, k in IMAGE_KINDS.items() if data.startswith(sig)), None)


def _keep_image(data: bytes) -> str:
    """Store a picture; its URL. Refuses anything not a PNG, JPEG, GIF or WebP."""
    import hashlib

    if len(data) > IMAGE_MAX:
        raise HTTPException(413, "that image is too large (20 MB at most)")
    kind = _image_kind(data)
    if kind is None:
        raise HTTPException(400, "not an image this can keep — PNG, JPEG, GIF or WebP")
    name = f"{hashlib.sha256(data).hexdigest()[:24]}.{kind[0]}"
    folder = settings.files_dir() / "note-images"
    folder.mkdir(parents=True, exist_ok=True)
    if not (folder / name).is_file():
        (folder / name).write_bytes(data)
    return f"/api/notebook/images/{name}"


@router.post("/images", status_code=201)
async def upload_image(file: UploadFile = File(...)) -> dict[str, Any]:
    return {"url": _keep_image(await file.read())}


@router.get("/images/{name}")
def note_image(name: str):
    from fastapi.responses import FileResponse

    m = re.fullmatch(r"([0-9a-f]{24})\.(png|jpg|gif|webp)", name)
    path = settings.files_dir() / "note-images" / name if m else None
    if not path or not path.is_file():
        raise HTTPException(404, "no such image")
    media = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}[m.group(2)]
    return FileResponse(path, media_type=media, headers={"Cache-Control": "public, max-age=31536000, immutable"})


@router.post("/import", status_code=201)
async def import_note(file: UploadFile = File(...), project_id: str = Form(""),
                      db: Session = Depends(get_db)) -> dict[str, Any]:
    """A file made into a note: text and markdown as they are; PDF, EPUB,
    Word, OpenDocument and HTML read for their text (services/note_import)."""
    from ..services import note_import

    data = await file.read()
    if len(data) > 40_000_000:
        raise HTTPException(413, "that file is too large to import as a note")
    name = file.filename or "note"
    if _image_kind(data) is not None:
        # A picture is a note that shows it, titled by its file name.
        stem = re.sub(r"[-_]+", " ", name.rsplit(".", 1)[0]).strip() or "Image"
        t = Thought(title=stem[:200], body=f"# {stem}\n\n![{stem}]({_keep_image(data)})\n", kind="insight",
                    project_id=project_id)
        db.add(t)
        db.commit()
        db.refresh(t)
        return _with_papers(db, [t])[0]
    if name.lower().endswith(".pdf"):
        # A PDF's layout is its content — formulas, figures, pages drawn as
        # shapes with no text at all. It is kept as it is and shown as itself;
        # the note's words start empty, for yours.
        try:
            pages = note_import.pdf_pages(data)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, f"could not open {name} as a PDF: {e}")
        stem = name[:-4].strip() or "PDF"
        t = Thought(title=stem[:200], body="", kind="insight", project_id=project_id)
        db.add(t)
        db.flush()
        folder = settings.files_dir() / "notes" / t.id
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "original.pdf").write_bytes(data)
        t.file = {"name": name, "path": f"notes/{t.id}/original.pdf", "type": "pdf",
                  "pages": pages, "bytes": len(data)}
        db.commit()
        db.refresh(t)
        return _with_papers(db, [t])[0]
    try:
        title, body = note_import.read(name, data)
    except note_import.ImportError_ as e:
        raise HTTPException(400, str(e))
    t = Thought(title=title, body=body, kind="insight", project_id=project_id)
    db.add(t)
    db.commit()
    db.refresh(t)
    return _with_papers(db, [t])[0]


@router.get("/thoughts/{tid}/file")
def note_file(tid: str, download: bool = False, db: Session = Depends(get_db)):
    """The file a note was imported from, exactly as it came in."""
    from fastapi.responses import FileResponse

    t = _get(db, tid)
    rel = (t.file or {}).get("path")
    path = settings.files_dir() / rel if rel else None
    if not path or not path.is_file():
        raise HTTPException(404, "this note keeps no file")
    return FileResponse(path, media_type="application/pdf", filename=(t.file or {}).get("name") or "note.pdf",
                        content_disposition_type="attachment" if download else "inline")


@router.get("/import/formats")
def import_formats() -> dict[str, Any]:
    from ..services import note_import

    return {"accept": note_import.ACCEPT}


class FromPaperIn(BaseModel):
    paper_id: str
    project_id: str = ""


@router.post("/thoughts/from-paper", status_code=201)
def note_from_paper(body: FromPaperIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """A project note started from a paper: the paper linked at the top, then
    what is already known about it — your take, the advance its parse found,
    the app's brief — for you to cut down and build on. A project note from
    the start (scope "global"), though it names one paper."""
    from ..models import Analysis, Note

    paper = db.get(Paper, body.paper_id)
    if paper is None:
        raise HTTPException(404, "no such paper")
    name = paper.title.split(":")[0].strip()[:80] or paper.title[:80]
    parts = [f"# Notes on {name}", "", f"[@{paper.cite_tag() or name}](#/paper/{paper.id})"]
    take = db.scalars(select(Thought).join(Anchor, Anchor.thought_id == Thought.id)
                      .where(Anchor.target_kind == "paper", Anchor.target_id == paper.id)
                      .order_by(Thought.updated_at.desc())).all()
    verdict = next((t for t in take if "verdict" in (t.tags or [])), None)
    if verdict and verdict.body.strip():
        parts += ["", "## My take", verdict.body.strip()]
    advance = db.scalar(select(Analysis.key_advance).where(Analysis.paper_id == paper.id))
    if advance:
        parts += ["", "## The advance", advance.strip()]
    brief = db.scalar(select(Note.content).where(Note.paper_id == paper.id, Note.kind == "story"))
    if brief:
        parts += ["", "## The app's brief", brief.strip()[:2500]]
    elif paper.abstract:
        parts += ["", "## Abstract", paper.abstract.strip()[:1500]]
    t = Thought(title=f"Notes on {name}", body="\n".join(parts) + "\n", kind="insight",
                project_id=body.project_id, scope="global")
    db.add(t)
    db.flush()
    db.add(_make_anchor(db, t.id, AnchorIn(target_kind="paper", target_id=paper.id)))
    db.commit()
    db.refresh(t)
    return _with_papers(db, [t])[0]


class FilingIn(BaseModel):
    ids: list[str]
    project_id: str
    #: "add" files it under the project too, "remove" takes it out, "move"
    #: makes the project its only one.
    op: str = "add"


@router.post("/thoughts/file")
def file_thoughts(body: FilingIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """File notes under a project, take them out, or move them there — the
    notes' version of filing papers, one note or a selection at once."""
    if body.op not in ("add", "remove", "move"):
        raise HTTPException(status_code=400, detail="op is add, remove or move")
    if body.op != "remove" and not db.get(Project, body.project_id):
        raise HTTPException(status_code=404, detail="no such project")
    rows = db.scalars(select(Thought).where(Thought.id.in_(body.ids))).all()
    for t in rows:
        now = [f.project_id for f in t.filings]
        t.file_under(
            [body.project_id] if body.op == "move"
            else [p for p in now if p != body.project_id] if body.op == "remove"
            else [*now, body.project_id])
    db.commit()
    return {"thoughts": _with_papers(db, list(rows))}


@router.get("/verdicts")
def verdicts(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Your verdict on each paper that has one, by paper id — for putting your
    take in front of the paper wherever it is listed."""
    rows = db.execute(select(Thought, Anchor.target_id).join(Anchor, Anchor.thought_id == Thought.id)
                      .where(Anchor.target_kind == "paper", Thought.archived == 0)
                      .order_by(Thought.updated_at.desc())).all()
    out: dict[str, Any] = {}
    for t, pid in rows:
        if "verdict" in (t.tags or []) and pid not in out:
            out[pid] = {"id": t.id, "body": t.body, "updated_at": t.updated_at}
    return out


@router.post("/thoughts", status_code=201)
def create_thought(body: ThoughtIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    if not body.title.strip() and not body.body.strip() and not body.sketch:
        raise HTTPException(status_code=400, detail="a thought needs words or a drawing")

    t = Thought(
        title=body.title.strip(),
        body=body.body,
        kind=_clean_kind(body.kind),
        project_id=body.project_id,
        tags=[s for s in (x.strip() for x in body.tags) if s],
        confidence=max(0, min(5, body.confidence)),
        sketch=body.sketch or {},
    )
    db.add(t)
    db.flush()
    for a in body.anchors:
        db.add(_make_anchor(db, t.id, a))
    db.flush()
    db.refresh(t)
    _set_scope(db, t, body.scope, body.home_paper, strict=False)
    db.commit()
    db.refresh(t)
    return t.to_dict()


def _set_scope(db: Session, t: Thought, scope: str, home: str = "", strict: bool = True) -> None:
    """Make a note a ◎ project note ("global"), a ▤ paper note ("paper", on
    `home` — linked to it first if it is not already — or on its first paper),
    or let its papers decide (""). A paper note with no paper to be on stays a
    project note."""
    if scope == "global":
        t.scope, t.home_paper = "global", ""
        return
    if scope != "paper":
        t.scope, t.home_paper = "", ""
        return
    papers = papers_of(db, [t])[t.id]
    if home and home not in papers:
        if db.get(Paper, home) is None:
            raise HTTPException(404, "no such paper")
        db.add(_make_anchor(db, t.id, AnchorIn(target_kind="paper", target_id=home)))
        db.flush()
        db.refresh(t)
        papers = [*papers, home]
    if not papers:
        if not strict:  # written with no paper after all: its papers decide
            t.scope, t.home_paper = "", ""
            return
        raise HTTPException(400, "a paper note needs a paper — pick the one it is on")
    t.scope, t.home_paper = "paper", home or papers[0]


class ThoughtPatch(BaseModel):
    title: str | None = None
    body: str | None = None
    kind: str | None = None
    project_id: str | None = None
    tags: list[str] | None = None
    confidence: int | None = None
    sketch: dict[str, Any] | None = None
    archived: bool | None = None
    starred: bool | None = None
    anchor: bool | None = None
    #: "global" to make it a project note; "paper" a paper note (on
    #: `home_paper`, linked to it if need be); "" to let its papers decide.
    scope: str | None = None
    home_paper: str = ""


@router.get("/thoughts/{tid}")
def read_thought(tid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return _with_papers(db, [_get(db, tid)])[0]


@router.patch("/thoughts/{tid}")
def update_thought(tid: str, body: ThoughtPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    t = _get(db, tid)
    if body.title is not None:
        t.title = body.title.strip()
    if body.body is not None:
        t.body = body.body
    if body.kind is not None:
        t.kind = _clean_kind(body.kind)
    if body.project_id is not None:
        # Setting the one project is a move: blank unfiles it everywhere.
        t.file_under([body.project_id])
    if body.tags is not None:
        t.tags = [s for s in (x.strip() for x in body.tags) if s]
    if body.sketch is not None:
        t.sketch = body.sketch
    if body.archived is not None:
        t.archived = 1 if body.archived else 0
    if body.confidence is not None:
        t.confidence = max(0, min(5, body.confidence))
    if body.starred is not None:
        t.starred = 1 if body.starred else 0
    if body.anchor is not None:
        t.anchor = 1 if body.anchor else 0
    if body.scope is not None:
        _set_scope(db, t, body.scope, body.home_paper)
    db.commit()
    db.refresh(t)
    return _with_papers(db, [t])[0]


@router.delete("/thoughts/{tid}")
def delete_thought(tid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    import shutil

    t = _get(db, tid)
    keeps = (t.file or {}).get("path")
    db.delete(t)
    db.commit()
    if keeps:
        shutil.rmtree(settings.files_dir() / "notes" / tid, ignore_errors=True)
    return {"ok": True}


# --------------------------------------------------------------------------
# anchors
# --------------------------------------------------------------------------

def _make_anchor(db: Session, thought_id: str, a: AnchorIn) -> Anchor:
    to_kind, to_id, to_label = _end(db, a.target_kind, a.target_id, a.label, side="far end")
    from_kind, from_id, from_label = (
        _end(db, a.from_kind, a.from_id, a.from_label, side="subject")
        if a.from_kind
        else ("", "", "")
    )
    return Anchor(
        thought_id=thought_id,
        from_kind=from_kind,
        from_id=from_id,
        from_label=from_label,
        target_kind=to_kind,
        target_id=to_id,
        label=to_label,
        relation=_clean_relation(a.relation),
        why=a.why,
    )


@router.post("/thoughts/{tid}/anchors", status_code=201)
def add_anchor(tid: str, body: AnchorIn, response: Response, db: Session = Depends(get_db)) -> dict[str, Any]:
    t = _get(db, tid)
    # A passage is either held by a note or it is not. Linking one twice would
    # list it twice and step to it twice, and says nothing the first link did
    # not — so the link that already exists is the answer.
    if body.target_kind == "mark" and body.target_id and not body.from_kind:
        same = db.scalars(select(Anchor).where(
            Anchor.thought_id == tid, Anchor.target_kind == "mark",
            Anchor.target_id == body.target_id, Anchor.from_kind == "",
        )).first()
        if same:
            response.status_code = 200
            return same.to_dict()
    a = _make_anchor(db, tid, body)
    db.add(a)
    # Holding one more passage is a change to the note, and "the notes you have
    # been working in" is ordered by exactly that.
    t.updated_at = utcnow()
    db.commit()
    db.refresh(a)
    return a.to_dict()


class AnchorPatch(BaseModel):
    relation: str | None = None
    why: str | None = None
    label: str | None = None


@router.patch("/anchors/{aid}")
def update_anchor(aid: str, body: AnchorPatch, db: Session = Depends(get_db)) -> dict[str, Any]:
    a = db.get(Anchor, aid)
    if not a:
        raise HTTPException(status_code=404, detail="no such anchor")
    if body.relation is not None:
        a.relation = _clean_relation(body.relation)
    if body.why is not None:
        a.why = body.why
    if body.label is not None and body.label.strip():
        a.label = body.label.strip()
    a.thought.updated_at = utcnow()
    db.commit()
    db.refresh(a)
    return a.to_dict()


@router.delete("/anchors/{aid}")
def delete_anchor(aid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    a = db.get(Anchor, aid)
    if not a:
        raise HTTPException(status_code=404, detail="no such anchor")
    db.delete(a)
    db.commit()
    return {"ok": True}


@router.get("/backlinks")
def backlinks(kind: str, id: str = "", label: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """Every claim one thing takes part in — as either end.

    Either end matters now that both are nameable. Opening a paper should show
    "X is an instance of this paper" as readily as "this note is about that
    paper"; searching only the far end would hide exactly the claims the reader
    took the trouble to phrase precisely.

    `side` comes back with each row so the caller can render the sentence the
    right way round: a claim found by its subject reads forwards, one found by
    its object reads inverted.
    """
    kind = _clean_target(kind)
    if kind == "outside":
        if not label:
            raise HTTPException(status_code=400, detail="which outside name?")
        needle = label.strip().lower()
        far = (Anchor.target_kind == kind) & (func.lower(Anchor.label) == needle)
        near = (Anchor.from_kind == kind) & (func.lower(Anchor.from_label) == needle)
    else:
        far = (Anchor.target_kind == kind) & (Anchor.target_id == id)
        near = (Anchor.from_kind == kind) & (Anchor.from_id == id)

    found = db.scalars(select(Anchor).where(or_(far, near))).all()
    if not found:
        return {"thoughts": []}

    # A thought can hold more than one claim about the same thing; the first is
    # enough to explain why it turned up.
    by_thought: dict[str, tuple[Anchor, str]] = {}
    for a in found:
        matched_far = a.target_kind == kind and (
            (a.target_id == id) if kind != "outside" else a.label.strip().lower() == label.strip().lower()
        )
        by_thought.setdefault(a.thought_id, (a, "object" if matched_far else "subject"))

    thoughts = db.scalars(select(Thought).where(Thought.id.in_(list(by_thought)))).all()
    thoughts.sort(key=lambda t: t.created_at, reverse=True)
    return {
        "thoughts": [
            {
                **t.to_dict(with_anchors=False),
                "via": by_thought[t.id][0].to_dict(),
                "side": by_thought[t.id][1],
            }
            for t in thoughts
        ]
    }


def _mark_top(m: Annotation) -> float:
    """How far down its page a mark begins, which is where a jump to it lands.

    The same answer the reader's `markBox` gives: the rects where there are
    any, and otherwise the highest point of the ink.
    """
    rects = m.rects or []
    if rects:
        return min(float(r.get("y") or 0) for r in rects)
    ys = [float(s[i]) for s in (m.strokes or []) for i in range(1, len(s), 2)]
    return min(ys) if ys else 0.0


@router.get("/linked")
def linked_notes(paper: str = "", limit: int = 40, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Notes that hold passages, and where each of those passages is.

    A linked note is nothing new in the schema — it is a thought with anchors
    on marks, which is what lets one idea be tied to every place it turns up.
    What is new is the question the reader asks of it, which the thought
    endpoints cannot answer in one go: *which notes reach into this paper, and
    where exactly is every passage they hold?* An anchor knows a mark's id; the
    reader needs the paper, the page, how far down, and what it says.

    With `paper`: every note holding at least one passage in it, with all of
    each note's passages wherever they are — a note tying p3 here to p12 of
    another paper is the one most worth seeing whole. Without: the notes most
    recently linked into anywhere, for the picker that offers "link this to…"
    in a paper a note has not reached yet.

    A passage whose mark has since been deleted comes back `alive: false`,
    carrying the words it was linked with. The link is left standing on
    purpose: undo restores a mark under its original id, and the passage comes
    back with it.
    """
    holding = select(Anchor.thought_id).where(Anchor.target_kind == "mark", Anchor.target_id != "")
    if paper:
        holding = holding.where(
            Anchor.target_id.in_(select(Annotation.id).where(Annotation.paper_id == paper)))
        # And notes about the paper as a whole — written on the paper rather
        # than on a passage of it (the paper's own notes, before they moved
        # into the notebook, were these).
        holding = holding.union(select(Anchor.thought_id).where(
            Anchor.target_kind == "paper", Anchor.target_id == paper))
    stmt = (select(Thought)
            .where(Thought.id.in_(holding), Thought.archived == 0,
                   Thought.tags.notlike('%"verdict"%'))  # a take is not a note
            .order_by(Thought.updated_at.desc()))
    if not paper:
        stmt = stmt.limit(max(1, min(limit, 200)))
    thoughts = db.scalars(stmt).all()

    wanted = list({a.target_id for t in thoughts for a in t.anchors
                   if a.target_kind == "mark" and a.target_id})
    marks = ({m.id: m for m in db.scalars(select(Annotation).where(Annotation.id.in_(wanted)))}
             if wanted else {})
    pids = list({m.paper_id for m in marks.values()})
    # Columns, not rows: a Paper row drags every note and mark it has along
    # with it, and all this needs is what to call it.
    titles = dict(db.execute(select(Paper.id, Paper.title).where(Paper.id.in_(pids))).all()) if pids else {}

    def passage(a: Anchor) -> dict[str, Any]:
        m = marks.get(a.target_id)
        return {
            "anchor_id": a.id,
            "mark_id": a.target_id,
            "relation": a.relation or "about",
            "why": a.why,
            "label": a.label,
            "alive": m is not None,
            "paper_id": m.paper_id if m else "",
            "paper_title": titles.get(m.paper_id, "") if m else "",
            "page": m.page if m else 0,
            "y": round(_mark_top(m), 4) if m else 0.0,
            "kind": (m.kind or "highlight") if m else "",
            "color": (m.color or "yellow") if m else "",
            "quote": (m.quote or "")[:600] if m else "",
            "comment": (m.comment or "")[:300] if m else "",
            "origin": (m.origin or "human") if m else "",
            "role": (m.role or "") if m else "",
            "created_at": a.created_at,
        }

    out = []
    for t in thoughts:
        held = [passage(a) for a in t.anchors if a.target_kind == "mark" and a.target_id]
        # The paper asked about first, then the others by title, each in
        # reading order; passages that are gone go last.
        held.sort(key=lambda p: (not p["alive"], p["paper_id"] != paper,
                                 p["paper_title"].lower(), p["page"], p["y"]))
        out.append({**t.to_dict(with_anchors=False), "passages": held})
    return {"notes": out}


@router.get("/outside")
def outside_names(db: Session = Depends(get_db)) -> dict[str, Any]:
    """Everything you have hung a thought off that is not in the library.

    Doubles as the autocomplete for the anchor picker, which matters more than
    it sounds: matching is by name, so an offered spelling is what keeps
    "control theory" and "Control Theory" from becoming two nodes in a graph
    that is supposed to be joining things up.
    """
    counts: dict[str, int] = {}
    for label, in db.execute(select(Anchor.label).where(Anchor.target_kind == "outside", Anchor.label != "")):
        counts[label.strip().lower()] = counts.get(label.strip().lower(), 0) + 1
    for label, in db.execute(select(Anchor.from_label).where(Anchor.from_kind == "outside", Anchor.from_label != "")):
        counts[label.strip().lower()] = counts.get(label.strip().lower(), 0) + 1

    # Case is folded for matching but the spelling you used first is what comes
    # back, because it is what you will recognise in the list.
    spelling: dict[str, str] = {}
    for label, in db.execute(select(Anchor.label).where(Anchor.target_kind == "outside", Anchor.label != "")):
        spelling.setdefault(label.strip().lower(), label.strip())
    for label, in db.execute(select(Anchor.from_label).where(Anchor.from_kind == "outside", Anchor.from_label != "")):
        spelling.setdefault(label.strip().lower(), label.strip())

    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return {"names": [{"label": spelling.get(k, k), "count": n} for k, n in ordered]}


@router.get("/tags")
def notebook_tags(db: Session = Depends(get_db)) -> dict[str, Any]:
    counts: dict[str, int] = {}
    for (tags,) in db.execute(select(Thought.tags).where(Thought.archived == 0)):
        for tag in tags or []:
            counts[tag] = counts.get(tag, 0) + 1
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return {"tags": [{"name": t, "count": n} for t, n in ordered]}


# --------------------------------------------------------------------------
# the graph
# --------------------------------------------------------------------------

@router.get("/graph")
def graph(project: str = "", db: Session = Depends(get_db)) -> dict[str, Any]:
    """The notebook as nodes and edges, for drawing.

    Outside targets become nodes keyed by their lowercased name, which is what
    collects everything you have ever tied to one piece of prior knowledge into
    a single point on the map — the thing the whole feature is for.
    """
    stmt = select(Thought).where(Thought.archived == 0)
    if project:
        stmt = stmt.where(Thought.seen_in(project))
    thoughts = db.scalars(stmt).all()
    if not thoughts:
        return {"nodes": [], "edges": []}

    ids = {t.id for t in thoughts}
    anchors = db.scalars(select(Anchor).where(Anchor.thought_id.in_(list(ids)))).all()

    nodes: dict[str, dict[str, Any]] = {
        t.id: {"id": t.id, "kind": "thought", "sub": t.kind, "label": t.title or "untitled",
               "confidence": t.confidence, "n": 0}
        for t in thoughts
    }
    edges: list[dict[str, Any]] = []

    def key_for(kind: str, ident: str, label: str) -> str | None:
        if kind == "outside":
            name = label.strip().lower()
            return f"out:{name}" if name else None
        return f"{kind}:{ident}" if ident else None

    for a in anchors:
        to_key = key_for(a.target_kind, a.target_id, a.label)
        if not to_key:
            continue
        node = nodes.setdefault(
            to_key, {"id": to_key, "kind": a.target_kind, "sub": "", "label": a.label or to_key, "n": 0}
        )
        node["n"] += 1

        # The claim's subject: whatever was named, or the note that holds it.
        from_key = key_for(a.from_kind, a.from_id, a.from_label) if a.from_kind else a.thought_id
        if a.from_kind and from_key:
            src = nodes.setdefault(
                from_key,
                {"id": from_key, "kind": a.from_kind, "sub": "", "label": a.from_label or from_key, "n": 0},
            )
            src["n"] += 1

        edges.append({
            "id": a.id, "from": from_key, "to": to_key,
            "relation": a.relation, "why": a.why,
            # Which note recorded it, so an edge is clickable even when the
            # note is not one of its ends.
            "via": a.thought_id,
        })

    return {"nodes": list(nodes.values()), "edges": edges}


# --------------------------------------------------------------------------
# open questions
# --------------------------------------------------------------------------

@router.get("/questions")
def open_questions(project: str = "", limit: int = 50, db: Session = Depends(get_db)) -> dict[str, Any]:
    """The questions you have not answered yet.

    Working state, not an archive. An open question is the thing that stays
    live at the back of your head and makes an unrelated paper suddenly
    relevant six weeks later — which only happens if it is in front of you
    while you read, so this is what the reader hangs its own panel off.
    """
    stmt = select(Thought).where(
        Thought.kind == "question", Thought.archived == 0, Thought.answered_by == ""
    )
    if project:
        stmt = stmt.where(Thought.seen_in(project))
    rows = db.scalars(stmt.order_by(Thought.created_at.desc()).limit(max(1, min(limit, 200)))).all()
    return {"questions": [t.to_dict() for t in rows], "total": len(rows)}


class AnswerIn(BaseModel):
    #: What you now think. A new note is written rather than the question being
    #: edited into an answer: the question keeps its place as the lineage of
    #: the answer, and what was worth asking is easier to forget than what
    #: turned out to be true.
    body: str = ""
    title: str = ""
    confidence: int = 0
    #: Or close it by pointing at something already written.
    thought_id: str = ""


@router.post("/questions/{qid}/answer")
def answer_question(qid: str, body: AnswerIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    q = _get(db, qid)
    if q.kind != "question":
        raise HTTPException(status_code=400, detail="only a question can be answered")
    if q.answered_by:
        raise HTTPException(status_code=409, detail="that one is already answered")

    if body.thought_id:
        answer = _get(db, body.thought_id)
    else:
        if not body.body.strip() and not body.title.strip():
            raise HTTPException(status_code=400, detail="an answer needs words")
        answer = Thought(
            title=body.title.strip() or body.body.strip().split("\n")[0][:90],
            body=body.body,
            kind="insight",
            project_id=q.project_id,
            tags=list(q.tags or []),
            confidence=max(0, min(5, body.confidence)),
        )
        db.add(answer)
        db.flush()

    db.add(Anchor(
        thought_id=answer.id,
        target_kind="thought",
        target_id=q.id,
        label=q.title,
        relation="answers",
        why="",
    ))
    q.answered_by = answer.id
    db.commit()
    db.refresh(answer)
    return {"question": q.to_dict(), "answer": answer.to_dict()}


@router.post("/questions/{qid}/reopen")
def reopen_question(qid: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Because an answer that stops satisfying you is the most useful signal
    a notebook can give, and burying it would be the wrong instinct."""
    q = _get(db, qid)
    q.answered_by = ""
    db.commit()
    db.refresh(q)
    return q.to_dict()
