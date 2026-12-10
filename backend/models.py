"""The workbench data model.

Three layers, deliberately kept separate:

  Library   Paper / Note / Annotation / Tag    — what you have read
  Knowledge Analysis / PaperLink / ClusterRun  — what the literature says, parsed
  Work      Project / TNode / TEdge / Idea / Discussion — what you are doing about it

A Paper is global (one copy of a PDF, one set of highlights) and is linked into
any number of Projects. A Project owns its own S->A->O trajectory, mirroring the
mcts-trajectory plugin schema so `.ai_trajectory.json` round-trips cleanly.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import (
    JSON,
    Column,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Table,
    Text,
    UniqueConstraint,
)
from sqlalchemy import event as sa_event
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Mapped, Session, mapped_column, relationship

from .db import Base, new_id


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# --------------------------------------------------------------------------
# association tables
# --------------------------------------------------------------------------

paper_tags = Table(
    "paper_tags",
    Base.metadata,
    Column("paper_id", String, ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True),
    Column("tag_id", String, ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True),
)

node_papers = Table(
    "node_papers",
    Base.metadata,
    Column("node_id", String, ForeignKey("t_nodes.id", ondelete="CASCADE"), primary_key=True),
    Column("paper_id", String, ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True),
)


class ProjectPaper(Base):
    """Membership of a paper in a project, with project-local reading state."""

    __tablename__ = "project_papers"
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True)
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True)
    relevance: Mapped[int] = mapped_column(Integer, default=0)  # -1 rejected, 0 unset, 1..3 core
    role: Mapped[str] = mapped_column(String, default="")  # e.g. "baseline", "method", "survey"
    added_at: Mapped[str] = mapped_column(String, default=utcnow)


class Impression(Base):
    """A paper a search put in front of you that you may not have added.

    Recorded when "what's new" (or pre-capture) shows a paper, so the next list
    can say "you have seen this one" instead of presenting it as news. Keyed by
    the same identities the library dedupes on, since the same paper comes back
    under an arXiv id one week and a conference DOI the next.
    """

    __tablename__ = "impressions"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=new_id)
    doi: Mapped[str] = mapped_column(String, default="", index=True)
    arxiv: Mapped[str] = mapped_column(String, default="", index=True)
    title_norm: Mapped[str] = mapped_column(String, default="", index=True)
    title: Mapped[str] = mapped_column(Text, default="")
    source: Mapped[str] = mapped_column(String, default="")
    project_id: Mapped[str] = mapped_column(String, default="")
    first_seen: Mapped[str] = mapped_column(String, default=utcnow)
    last_seen: Mapped[str] = mapped_column(String, default=utcnow)
    times: Mapped[int] = mapped_column(Integer, default=1)


# --------------------------------------------------------------------------
# Work layer
# --------------------------------------------------------------------------


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("prj"))
    key: Mapped[str] = mapped_column(String, unique=True)  # slug, e.g. "my-project"
    name: Mapped[str] = mapped_column(String)
    description: Mapped[str] = mapped_column(Text, default="")
    kind: Mapped[str] = mapped_column(String, default="research")  # research | engineering | mixed | reading | your own word
    repo_path: Mapped[str] = mapped_column(String, default="")  # optional local repo to sync with
    status: Mapped[str] = mapped_column(String, default="active")  # active | parked | done
    accent: Mapped[str] = mapped_column(String, default="cyan")
    current_state: Mapped[str] = mapped_column(String, default="")  # node_id of the live S node
    counters: Mapped[dict] = mapped_column(JSON, default=lambda: {"S": 0, "A": 0, "O": 0})
    # Derived things that belong to the project as a whole rather than to any
    # one paper — currently the consolidated concept patterns.
    meta: Mapped[dict] = mapped_column("meta_json", JSON, default=dict)
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    def to_dict(self, extra: dict | None = None) -> dict[str, Any]:
        d = {
            "id": self.id,
            "key": self.key,
            "name": self.name,
            "description": self.description,
            "kind": self.kind,
            "repo_path": self.repo_path,
            "status": self.status,
            "accent": self.accent,
            "current_state": self.current_state,
            "counters": self.counters or {"S": 0, "A": 0, "O": 0},
            # The project's README: what it is, in your words (markdown).
            "readme": (self.meta or {}).get("readme", ""),
            # Whether the weekly Discover feed looks for new papers near it.
            "discover": not (self.meta or {}).get("discover_off"),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
        if extra:
            d.update(extra)
        return d


class PaperPair(Base):
    """How one paper compares with another, seen from the first.

    Written once by a model and kept: what two papers share does not change
    with the weather, and the list they appear in is recomputed for nothing.
    """

    __tablename__ = "paper_pairs"

    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True)
    other_id: Mapped[str] = mapped_column(
        ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True, index=True)
    relation: Mapped[str] = mapped_column(String, default="")
    #: The comparison in a sentence. Empty on a pair nobody has compared yet.
    gist: Mapped[str] = mapped_column(Text, default="")
    same: Mapped[str] = mapped_column(Text, default="")
    differs: Mapped[str] = mapped_column(Text, default="")
    #: Side by side: [{"axis", "this", "other"}].
    axes: Mapped[list] = mapped_column(JSON, default=list)
    read_if: Mapped[str] = mapped_column(Text, default="")
    model: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)


class ModelReply(Base):
    """A reply kept against exactly what was asked, so that it is not asked again.

    The key covers the model and every word of the question. Nothing expires: a
    paper, or a prompt, that changes is a different question.
    """

    __tablename__ = "model_replies"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    task: Mapped[str] = mapped_column(String, default="")
    provider: Mapped[str] = mapped_column(String, default="")
    model: Mapped[str] = mapped_column(String, default="")
    reply: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)


class PaperTie(Base):
    """What one line on the papers map stands for, in a few words.

    About two papers wherever they are filed, so there is one per pair, its
    ends in order.
    """

    __tablename__ = "paper_ties"

    a: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True)
    b: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True, index=True)
    kind: Mapped[str] = mapped_column(String, default="shares")   # develops | shares | contrasts
    #: Which of the two took it further. Empty unless `kind` is develops.
    later: Mapped[str] = mapped_column(String, default="")
    concept: Mapped[str] = mapped_column(String, default="")
    developed: Mapped[str] = mapped_column(String, default="")
    differs: Mapped[str] = mapped_column(String, default="")
    # Part by part, in the app's six parts: {"same": [...], "differ": [...]}.
    parts: Mapped[dict] = mapped_column(JSON, default=dict)
    #: What it was read from, so that a pair whose papers changed is read again.
    inputs: Mapped[str] = mapped_column(String, default="")
    model: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {"kind": self.kind, "later": self.later, "concept": self.concept,
                "developed": self.developed, "differs": self.differs,
                "same": list((self.parts or {}).get("same") or []),
                "differ": list((self.parts or {}).get("differ") or []), "model": self.model}


class RepoSync(Base):
    """What was last loaded from a project's repo.

    The repo holds the record and the workbench displays it, so this is the
    display's side of that bargain: which bytes are being shown, the last good
    copy of them, and what went wrong if newer ones could not be read. A table
    of its own rather than columns on the project, so that loading a file does
    not count as the project having been edited.
    """

    __tablename__ = "repo_sync"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True)
    #: sha256 of the trajectory file on screen; "" — nothing loaded yet.
    traj_hash: Mapped[str] = mapped_column(String, default="")
    traj_loaded_at: Mapped[str] = mapped_column(String, default="")
    #: That file, verbatim. An export is written over it, so a field the
    #: workbench has no column for survives.
    traj_raw: Mapped[str] = mapped_column(Text, default="", deferred=True)
    #: The database's tree as it was just after loading; differs once a step
    #: has been logged here.
    db_digest: Mapped[str] = mapped_column(String, default="")
    traj_error: Mapped[str] = mapped_column(Text, default="")

    card_hash: Mapped[str] = mapped_column(String, default="")  # .research/project.json
    card_loaded_at: Mapped[str] = mapped_column(String, default="")
    card_raw: Mapped[str] = mapped_column(Text, default="")
    card_error: Mapped[str] = mapped_column(Text, default="")

    allow_log: Mapped[int] = mapped_column(Integer, default=0)
    allow_export: Mapped[int] = mapped_column(Integer, default=0)
    #: Steps a reload took away, with the row id and papers they carried, so a
    #: step that comes back (a branch switched and switched again) gets its
    #: links back.
    removed: Mapped[list] = mapped_column(JSON, default=list)


class TNode(Base):
    """A node of a project's trajectory: State, Action or Observation.

    `node_id` is the human-facing id ("S12", "A7") and is unique per project.
    Kind-specific fields live in `payload` so the shape can grow without a
    migration: hypothesis/commands/actioned for actions, metrics/verdict for
    observations, artifacts/known_issues for states.
    """

    __tablename__ = "t_nodes"
    __table_args__ = (UniqueConstraint("project_id", "node_id", name="uq_node_per_project"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("nd"))
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    node_id: Mapped[str] = mapped_column(String, index=True)
    kind: Mapped[str] = mapped_column(String)  # state | action | observation
    title: Mapped[str] = mapped_column(String)
    summary: Mapped[str] = mapped_column(Text, default="")
    parent: Mapped[str] = mapped_column(String, default="")  # node_id of parent (S->A->O chain)
    status: Mapped[str] = mapped_column(String, default="default")
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    papers: Mapped[list["Paper"]] = relationship(secondary=node_papers, lazy="selectin")

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "project_id": self.project_id,
            "node_id": self.node_id,
            "kind": self.kind,
            "title": self.title,
            "summary": self.summary,
            "parent": self.parent,
            "status": self.status,
            "payload": self.payload or {},
            "created_at": self.created_at,
            "paper_ids": [p.id for p in self.papers],
        }


class TEdge(Base):
    __tablename__ = "t_edges"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    src: Mapped[str] = mapped_column(String)  # node_id
    dst: Mapped[str] = mapped_column(String)  # node_id
    kind: Mapped[str] = mapped_column(String, default="executes")  # executes|yields|transitions|depends
    note: Mapped[str] = mapped_column(String, default="")  # what the file says of the link, e.g. "informed by"

    def to_dict(self) -> dict[str, Any]:
        return {"src": self.src, "dst": self.dst, "kind": self.kind, "note": self.note}


class Idea(Base):
    """A research idea in flight. Promotable into an Action node once committed.

    Deliberately not paper-shaped: most ideas arrive as a line and three bullets
    at the wrong moment, and a form that demands a hypothesis and a method up
    front is a form that does not get filled in. `spark` is the cheap capture;
    it grows into a `proposal` when it earns the effort.
    """

    __tablename__ = "ideas"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("idea"))
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String, default="spark")  # spark | proposal
    title: Mapped[str] = mapped_column(String)
    body: Mapped[str] = mapped_column(Text, default="")  # markdown; bullets are fine

    # The same joints an Analysis has, in the conditional. A paper records what
    # was done and measured; an idea records what would be done and what it
    # predicts. Keeping the shape identical is deliberate — it is the same kind
    # of object, at a different stage of confidence — but the tense is not, and
    # nothing here should ever be read as evidence.
    starts_from: Mapped[str] = mapped_column(Text, default="")   # the state it builds on
    hypothesis: Mapped[str] = mapped_column(Text, default="")    # what it would test
    problem: Mapped[str] = mapped_column(Text, default="")       # the exact setting it is posed in
    method: Mapped[str] = mapped_column(Text, default="")        # what would actually be run
    expected_signal: Mapped[str] = mapped_column(Text, default="")  # what result means what
    rationale: Mapped[str] = mapped_column(Text, default="")     # why it follows from the papers
    risk: Mapped[str] = mapped_column(Text, default="")          # the likeliest way it fails

    parent_id: Mapped[str] = mapped_column(String, default="")  # built on another idea
    # Where it sits on the roadmap: the trajectory step (a node id, "S66") or
    # the planned idea (an idea id) it is meant to come after. Empty: not yet
    # planned — a spark still floating on the board.
    after: Mapped[str] = mapped_column(String, default="")
    tags: Mapped[list] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String, default="seed")  # seed|exploring|committed|dropped
    novelty: Mapped[int] = mapped_column(Integer, default=0)  # 0..5, your call not the model's
    effort: Mapped[str] = mapped_column(String, default="")  # e.g. "2 days", "1 GPU-week"
    source_paper_ids: Mapped[list] = mapped_column(JSON, default=list)
    # How the idea was reached by analogy — see services/analogy.py. {} when
    # it was not, or was made before this existed.
    analogy: Mapped[dict] = mapped_column(JSON, default=dict)
    origin: Mapped[str] = mapped_column(String, default="manual")  # manual|llm|discussion
    origin_ref: Mapped[str] = mapped_column(String, default="")
    promoted_node: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "project_id": self.project_id,
            "kind": self.kind or "spark",
            "title": self.title,
            "body": self.body,
            "starts_from": self.starts_from,
            "hypothesis": self.hypothesis,
            "problem": self.problem or "",
            "method": self.method,
            "expected_signal": self.expected_signal,
            "rationale": self.rationale,
            "risk": self.risk,
            "parent_id": self.parent_id,
            "after": self.after or "",
            "tags": self.tags or [],
            "status": self.status,
            "novelty": self.novelty,
            "effort": self.effort,
            "source_paper_ids": self.source_paper_ids or [],
            "analogy": self.analogy if isinstance(self.analogy, dict) else {},
            "origin": self.origin,
            "origin_ref": self.origin_ref,
            "promoted_node": self.promoted_node,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class IdeaEntry(Base):
    """One dated line in the life of an idea. Append-only.

    An idea is the slowest-moving object here: it is written on one day, doubted
    on another, sharpened after a paper and committed a month later. `updated_at`
    flattened all of that into the most recent touch, and an edit erased the
    wording it replaced. These rows keep both, with the text.

    It is not the `events` table, because that one is mirrored to disk for a
    model to read and must never hold a sentence you wrote. This one is nothing
    but sentences you wrote.
    """

    __tablename__ = "idea_entries"

    #: captured  the idea was first written down
    #: note      something you added along the way
    #: edited    its wording changed; `changes` holds what it said before
    #: status    it moved on the board
    KINDS = ("captured", "note", "edited", "status")

    # An integer, not a `new_id`: two entries written in the same second (an
    # edit and a status change in one save) still have an order.
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    idea_id: Mapped[str] = mapped_column(ForeignKey("ideas.id", ondelete="CASCADE"), index=True)
    at: Mapped[str] = mapped_column(String, default=utcnow)
    kind: Mapped[str] = mapped_column(String, default="note")
    text: Mapped[str] = mapped_column(Text, default="")
    #: {field: {"from": ..., "to": ...}}
    changes: Mapped[dict] = mapped_column(JSON, default=dict)
    #: Rebuilt from an idea that predates the trace, so a reader can tell a
    #: recorded moment from an inferred one.
    inferred: Mapped[int] = mapped_column(Integer, default=0)

    # One-way on purpose: deleting an idea is left to the foreign key, so it
    # never has to load its history first.
    idea: Mapped["Idea"] = relationship()

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "at": self.at,
            "kind": self.kind,
            "text": self.text or "",
            "changes": self.changes or {},
            "inferred": bool(self.inferred),
        }


#: The fields whose wording is worth keeping when it is replaced.
IDEA_TEXT = ("title", "body", "starts_from", "hypothesis", "problem", "method",
             "expected_signal", "rationale", "risk", "effort")


@sa_event.listens_for(Session, "before_flush")
def _trace_ideas(session: Session, _ctx: Any, _instances: Any) -> None:
    """Write the trace wherever an idea is written.

    Ideas are created and moved from the board, the capture box, the CLI, the
    generator, the review room, a logged step and an import. Recording it here
    rather than in each of them means none of them can forget to.
    """
    traced = {e.idea for e in session.new if isinstance(e, IdeaEntry) and e.kind == "captured"}

    for idea in [o for o in session.new if isinstance(o, Idea)]:
        # Defaults land during the flush, which is after this; the entry needs
        # the same moment the idea gets.
        idea.created_at = idea.created_at or utcnow()
        if idea not in traced:  # an import brings its own history
            session.add(IdeaEntry(idea=idea, at=idea.created_at, kind="captured"))

    for idea in [o for o in session.dirty if isinstance(o, Idea)]:
        attrs = sa_inspect(idea).attrs

        def change(name: str) -> dict[str, Any] | None:
            h = attrs[name].history
            if not h.has_changes():
                return None
            was, now = (h.deleted or [""])[0] or "", (h.added or [""])[0] or ""
            return {"from": was, "to": now} if was != now else None

        edits = {f: c for f in IDEA_TEXT if (c := change(f))}
        if edits:
            session.add(IdeaEntry(idea=idea, kind="edited", at=utcnow(), changes=edits))
        moved = {f: c for f in ("status", "promoted_node") if (c := change(f))}
        if moved:
            session.add(IdeaEntry(idea=idea, kind="status", at=utcnow(), changes=moved))


class Discussion(Base):
    __tablename__ = "discussions"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("disc"))
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    topic: Mapped[str] = mapped_column(Text)
    paper_ids: Mapped[list] = mapped_column(JSON, default=list)
    personas: Mapped[list] = mapped_column(JSON, default=list)
    axes: Mapped[list] = mapped_column(JSON, default=list)  # review axes to audit
    rounds: Mapped[int] = mapped_column(Integer, default=2)
    # The idea under test, when the review is a stress-test of one. Its next
    # actions come back as ideas built on it.
    idea_id: Mapped[str] = mapped_column(String, default="", index=True)
    # "evolve": a proposer, a challenger and a judge sharpen the idea round by
    # round; "review": the panel of reviewers audits it axis by axis.
    mode: Mapped[str] = mapped_column(String, default="review")
    # The run this one continues: an audit of a sharpened version, or a
    # sharpening of what an audit found weak.
    parent_id: Mapped[str] = mapped_column(String, default="", index=True)
    # Weak points handed over from an audit, attacked first: [{axis, objection}].
    seed: Mapped[list] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String, default="running")  # running|done|error
    synthesis: Mapped[dict] = mapped_column(JSON, default=dict)
    model: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    turns: Mapped[list["DiscussionTurn"]] = relationship(
        back_populates="discussion", cascade="all, delete-orphan", lazy="selectin",
        order_by="DiscussionTurn.seq",
    )

    def to_dict(self, with_turns: bool = True) -> dict[str, Any]:
        d = {
            "id": self.id,
            "project_id": self.project_id,
            "topic": self.topic,
            "paper_ids": self.paper_ids or [],
            "personas": self.personas or [],
            "axes": self.axes or [],
            "rounds": self.rounds,
            "idea_id": self.idea_id or "",
            "mode": self.mode or "review",
            "parent_id": self.parent_id or "",
            "seed": self.seed or [],
            "status": self.status,
            "synthesis": self.synthesis or {},
            "model": self.model,
            "created_at": self.created_at,
        }
        if with_turns:
            d["turns"] = [t.to_dict() for t in self.turns]
        return d


class DiscussionTurn(Base):
    __tablename__ = "discussion_turns"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    discussion_id: Mapped[str] = mapped_column(ForeignKey("discussions.id", ondelete="CASCADE"), index=True)
    seq: Mapped[int] = mapped_column(Integer, default=0)
    round: Mapped[int] = mapped_column(Integer, default=1)
    agent: Mapped[str] = mapped_column(String)  # persona key
    axis: Mapped[str] = mapped_column(String, default="")  # which review axis this turn tests
    verdict: Mapped[str] = mapped_column(String, default="")  # sound | weak | broken
    content: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    discussion: Mapped["Discussion"] = relationship(back_populates="turns")

    def to_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "round": self.round,
            "agent": self.agent,
            "axis": self.axis,
            "verdict": self.verdict,
            "content": self.content,
            "created_at": self.created_at,
        }


# --------------------------------------------------------------------------
# Library layer
# --------------------------------------------------------------------------


class Job(Base):
    """A unit of background work: parse this paper, re-cluster that project.

    Persisted rather than held in memory so the activity feed survives a restart
    and a failure leaves a record you can read and retry.
    """

    __tablename__ = "jobs"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("job"))
    kind: Mapped[str] = mapped_column(String, index=True)
    label: Mapped[str] = mapped_column(String, default="")
    project_id: Mapped[str] = mapped_column(String, default="", index=True)
    # Set for jobs that should not pile up — a second one with the same key
    # while the first is still pending is dropped instead of queued.
    coalesce_key: Mapped[str] = mapped_column(String, default="", index=True)
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String, default="queued", index=True)  # queued|running|done|error|skipped
    detail: Mapped[str] = mapped_column(Text, default="")
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    started_at: Mapped[str] = mapped_column(String, default="")
    finished_at: Mapped[str] = mapped_column(String, default="")
    # Set on a queued job that is being held for cheaper hours: the UTC time it
    # is let go. Empty for everything that runs as soon as a slot is free.
    run_after: Mapped[str] = mapped_column(String, default="", index=True)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "label": self.label,
            "project_id": self.project_id,
            # Lifted out of the payload because it is the one thing a waiting
            # view needs before the job has a result: which paper this is for.
            # Read off a finished job it is in the result already; read off a
            # running one there is nowhere else to get it.
            "paper_id": (self.payload or {}).get("paper_id") or "",
            "status": self.status,
            "detail": self.detail,
            "result": self.result or {},
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "run_after": self.run_after,
            # Let go together at the start of an off-peak window; announced as
            # one batch, not one toast each.
            "batch": (self.payload or {}).get("batch") or "",
        }


class Notice(Base):
    """A message the workbench leaves for you: work it did while you were away.

    Toasts are for what happens while you watch. Off-peak work happens at night
    and on weekends, so what it did is kept here until you have read it.
    """

    __tablename__ = "notices"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("ntc"))
    kind: Mapped[str] = mapped_column(String, default="")  # offpeak_start | offpeak_done | sweep | held
    title: Mapped[str] = mapped_column(String, default="")
    body: Mapped[str] = mapped_column(Text, default="")
    # Where it points, as an app path (e.g. /paper/{id}); "" for none.
    link: Mapped[str] = mapped_column(String, default="")
    items: Mapped[list] = mapped_column(JSON, default=list)  # [{label, status, detail, link}]
    read: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[str] = mapped_column(String, default=utcnow, index=True)

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "kind": self.kind, "title": self.title, "body": self.body, "link": self.link,
                "items": self.items or [], "read": bool(self.read), "created_at": self.created_at}


class FeedItem(Base):
    """A paper the weekly discover feed brought to a project, and what you made of it.

    The feed looks for recent, well-placed work close to the project's thread
    and your best-scored papers in it (services/discover). Each find is kept
    here, once per project, with its stage:

        new        found, not yet looked at
        seen       shown to you, not yet decided
        kept       you took it: it is in the library and the project, to read
        dismissed  you passed: it is never brought back to this project

    Kept rather than recomputed so a dismissal sticks and a find you have not
    decided on yet is still there next week.
    """

    __tablename__ = "feed_items"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("fd"))
    project_id: Mapped[str] = mapped_column(String, index=True)
    # Stable identity of the work (doi:/arxiv:/title:), so a re-run never
    # brings the same paper twice; `ref` is what /papers/add resolves.
    key: Mapped[str] = mapped_column(String, index=True, default="")
    ref: Mapped[str] = mapped_column(String, default="")
    title: Mapped[str] = mapped_column(Text, default="")
    authors: Mapped[list] = mapped_column(JSON, default=list)
    year: Mapped[int] = mapped_column(Integer, default=0)
    date: Mapped[str] = mapped_column(String, default="")
    venue: Mapped[str] = mapped_column(String, default="")
    url: Mapped[str] = mapped_column(String, default="")
    abstract: Mapped[str] = mapped_column(Text, default="")
    # Why it is here: outside signals (venue, labs, citations), closeness to
    # your best papers, and the parts of its score.
    signals: Mapped[dict] = mapped_column(JSON, default=dict)
    score: Mapped[dict] = mapped_column(JSON, default=dict)
    # The screen's one line on what it does for the topic, and the model's
    # quick comment to you on whether and why to read it.
    why: Mapped[str] = mapped_column(Text, default="")
    comment: Mapped[str] = mapped_column(Text, default="")
    model: Mapped[str] = mapped_column(String, default="")
    stage: Mapped[str] = mapped_column(String, default="new", index=True)
    paper_id: Mapped[str] = mapped_column(String, default="")  # once kept
    run_at: Mapped[str] = mapped_column(String, default=utcnow, index=True)
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow)

    STAGES = ("new", "seen", "kept", "dismissed")

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "project_id": self.project_id, "ref": self.ref, "title": self.title,
                "authors": self.authors or [], "year": self.year or None, "date": self.date, "venue": self.venue,
                "url": self.url, "abstract": self.abstract, "signals": self.signals or {},
                "score": self.score or {}, "why": self.why, "comment": self.comment, "model": self.model,
                "stage": self.stage, "paper_id": self.paper_id, "run_at": self.run_at,
                "updated_at": self.updated_at}


class Usage(Base):
    """One model call, and what it cost.

    Recorded per call rather than aggregated, so the same rows can answer
    "what has this project spent", "how much of that was the local box", and
    "which model actually served that request" without deciding up front which
    question matters.
    """

    __tablename__ = "usage"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("use"))
    project_id: Mapped[str] = mapped_column(String, default="", index=True)
    provider: Mapped[str] = mapped_column(String, default="", index=True)
    model: Mapped[str] = mapped_column(String, default="", index=True)
    task: Mapped[str] = mapped_column(String, default="")  # summarize | analyze | discussion | …
    is_local: Mapped[int] = mapped_column(Integer, default=0)
    prompt_tokens: Mapped[int] = mapped_column(Integer, default=0)
    completion_tokens: Mapped[int] = mapped_column(Integer, default=0)
    # The part of prompt_tokens the provider served from its cache, at its
    # cached-input rate. Counted inside prompt_tokens, not beside it.
    cached_tokens: Mapped[int] = mapped_column(Integer, default=0)
    # True when the provider did not report usage and the counts are inferred.
    estimated: Mapped[int] = mapped_column(Integer, default=0)
    cost_usd: Mapped[float] = mapped_column(Float, default=0.0)
    seconds: Mapped[float] = mapped_column(Float, default=0.0)
    created_at: Mapped[str] = mapped_column(String, default=utcnow, index=True)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "project_id": self.project_id,
            "provider": self.provider,
            "model": self.model,
            "task": self.task,
            "is_local": bool(self.is_local),
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "total_tokens": self.prompt_tokens + self.completion_tokens,
            "estimated": bool(self.estimated),
            "cost_usd": self.cost_usd,
            "seconds": self.seconds,
            "created_at": self.created_at,
        }


class Tag(Base):
    __tablename__ = "tags"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("tag"))
    name: Mapped[str] = mapped_column(String, unique=True)
    color: Mapped[str] = mapped_column(String, default="")

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "color": self.color}


class Paper(Base):
    __tablename__ = "papers"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("pap"))
    title: Mapped[str] = mapped_column(String, index=True)
    authors: Mapped[list] = mapped_column(JSON, default=list)  # ["Silver, D.", ...]
    year: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    venue: Mapped[str] = mapped_column(String, default="")
    abstract: Mapped[str] = mapped_column(Text, default="")
    doi: Mapped[str] = mapped_column(String, default="", index=True)
    arxiv_id: Mapped[str] = mapped_column(String, default="", index=True)
    url: Mapped[str] = mapped_column(String, default="")
    pdf_url: Mapped[str] = mapped_column(String, default="")
    pdf_path: Mapped[str] = mapped_column(String, default="")  # relative to files/
    page_count: Mapped[int] = mapped_column(Integer, default=0)
    fulltext: Mapped[str] = mapped_column(Text, default="")
    citation_count: Mapped[int] = mapped_column(Integer, default=0)
    source: Mapped[str] = mapped_column(String, default="manual")  # arxiv|doi|zotero|pdf|bibtex|manual
    source_ref: Mapped[str] = mapped_column(String, default="")  # zotero key, etc.
    status: Mapped[str] = mapped_column(String, default="unread")  # unread (undecided) | to_read (planned) | reading | paused | read
    rating: Mapped[int] = mapped_column(Integer, default=0)  # 0..5
    # A shelf mark, not a score. `rating` says how good a paper turned out to
    # be, which is a thing you only know afterwards; this says you want it
    # within reach *now*, and is set before reading as often as after. Global,
    # like the rating beside it: a paper you starred is starred wherever it is
    # filed, because the reason you starred it does not belong to one project.
    starred: Mapped[int] = mapped_column(Integer, default=0)  # 0|1
    # A paper the reader knows well, used to explain new ones by analogy.
    anchor: Mapped[int] = mapped_column(Integer, default=0)  # 0|1
    meta: Mapped[dict] = mapped_column("meta_json", JSON, default=dict)
    added_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    tags: Mapped[list["Tag"]] = relationship(secondary=paper_tags, lazy="selectin")
    notes: Mapped[list["Note"]] = relationship(
        back_populates="paper", cascade="all, delete-orphan", lazy="selectin"
    )
    annotations: Mapped[list["Annotation"]] = relationship(
        back_populates="paper", cascade="all, delete-orphan", lazy="selectin"
    )

    def short_authors(self) -> str:
        a = self.authors or []
        if not a:
            return ""
        first = str(a[0]).split(",")[0].strip()
        return first if len(a) == 1 else f"{first} et al."

    def surnames(self) -> list[str]:
        """Each author's family name: "Moreau, Ada" and "Ada Moreau"
        are both Huang."""
        out = []
        for a in self.authors or []:
            a = str(a).strip()
            if not a:
                continue
            out.append(a.split(",")[0].strip() if "," in a else a.split()[-1])
        return out

    def cite_tag(self) -> str:
        """The paper as other papers cite it: "Huang et al., 2025"."""
        names = self.surnames()
        who = (names[0] if len(names) == 1 else f"{names[0]} and {names[1]}" if len(names) == 2
               else f"{names[0]} et al." if names else "")
        if not who:
            return ""
        return f"{who}, {self.year}" if self.year else who

    def ai_state(self) -> str:
        """How far a machine has got with this paper, in one word.

        Three states a reader actually acts on: a paper that has been *read* —
        story, chunks, route and beacons — one where the read ran but the
        argument walk failed and the margin is empty, and one nothing has
        touched. A failure that left nothing stored cannot be seen from here and
        reads as untouched, which is the honest answer: there is nothing to open.
        """
        guide = (self.meta or {}).get("guide") or {}
        if not guide:
            return ""
        if guide.get("outline_error") or not guide.get("beacons"):
            return "partial"
        return "read"

    def _has_stored_text(self) -> bool:
        """Whether text is stored, without dragging it out of the database.

        A library list defers `fulltext` because it is megabytes across a
        collection and no list ever shows it; reading the attribute here would
        undo that one row at a time, which is the classic way a deferred column
        becomes slower than an eager one. When the column has not been loaded
        the caller is expected to supply the answer through `extra` — the page
        count is only the fallback for anyone who does not.
        """
        state = sa_inspect(self)
        if "fulltext" in state.unloaded:
            return bool(self.page_count)
        return bool(self.fulltext)

    def _standing(self) -> dict[str, Any] | None:
        from .services import standing  # services import models; not the reverse at load time

        return standing.summary(self)

    def to_dict(self, *, full: bool = False, extra: dict | None = None) -> dict[str, Any]:
        d = {
            "id": self.id,
            "title": self.title,
            "authors": self.authors or [],
            "author_line": self.short_authors(),
            "year": self.year,
            "venue": self.venue,
            "doi": self.doi,
            "arxiv_id": self.arxiv_id,
            "url": self.url,
            "pdf_url": self.pdf_url,
            "has_pdf": bool(self.pdf_path),
            "page_count": self.page_count,
            "citation_count": self.citation_count,
            "source": self.source,
            "status": self.status,
            "rating": self.rating,
            "starred": bool(self.starred),
            "anchor": bool(self.anchor),
            "tags": [t.name for t in self.tags],
            "added_at": self.added_at,
            "updated_at": self.updated_at,
            "note_count": len(self.notes),
            "annotation_count": len(self.annotations),
            "has_fulltext": self._has_stored_text(),
            "ai": self.ai_state(),
            "standing": self._standing(),
        }
        if full:
            d["abstract"] = self.abstract
            d["meta"] = self.meta or {}
            d["notes"] = [n.to_dict() for n in self.notes]
            d["annotations"] = [a.to_dict() for a in self.annotations]
        else:
            d["abstract"] = (self.abstract or "")[:400]
        if extra:
            d.update(extra)
        return d


class Note(Base):
    __tablename__ = "notes"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("note"))
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[str] = mapped_column(String, default="")
    # manual|ask|thread|one_pager|deep_dive|story|critique — `ask` and `thread`
    # are kept out of the reader's conversation with a model, one exchange or
    # the whole of it.
    kind: Mapped[str] = mapped_column(String, default="manual")
    title: Mapped[str] = mapped_column(String, default="")
    content: Mapped[str] = mapped_column(Text, default="")  # markdown
    model: Mapped[str] = mapped_column(String, default="")
    pinned: Mapped[int] = mapped_column(Integer, default=0)
    # The page this note is *about*. 1-based, because that is the number
    # printed on the page, the number the toolbar shows and the number
    # `?page=` takes; 0 means the note is about the paper rather than a place
    # in it, which is also what every note written before this existed gets.
    #
    # Stored on the note rather than as a mark on the page, because the two are
    # different claims: a mark says "this passage", a note says "what I thought
    # while I was there". Notes were already losing that second half — a week
    # later "the estimator is doing the work here" is unusable if *here* is
    # gone.
    anchor_page: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    paper: Mapped["Paper"] = relationship(back_populates="notes")

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "paper_id": self.paper_id,
            "project_id": self.project_id,
            "kind": self.kind,
            "title": self.title,
            "content": self.content,
            "model": self.model,
            "pinned": bool(self.pinned),
            "anchor_page": self.anchor_page,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class Annotation(Base):
    """One mark on a PDF page — text ink, freehand ink, a region, or a pin.

    Geometry is normalised to the page box ([0..1] x/y/w/h), so a mark survives
    zoom changes and re-rendering at any scale. Text marks (highlight/underline/
    strike) all store the *same* thing: one rect per covered text line. `kind`
    decides how that geometry is painted, which is why recolouring or switching
    a highlight to an underline never has to re-derive the selection.

    Freehand ink lives in `strokes` instead: one flat `[x0,y0,x1,y1,...]` array
    per stroke. Flat beats `[{x,y}]` here — a single brush stroke is hundreds of
    points and the dict form triples the stored JSON for no gain.

    `tags` are free strings shared across the whole library. They are what makes
    recall work: one tag gathers every place it was used, in this paper and in
    every other one.
    """

    __tablename__ = "annotations"
    # `text` is a box of the reader's own words placed on the page: the rect
    # says where, `comment` holds what it says. No new columns — a text box is
    # a mark that happens to be read rather than drawn.
    #
    # `bookmark` is a place to come back to: the rect is a flag at the left
    # edge of the page whose top is the line that was being read, and
    # `comment` is its name when it has one. No new columns either, for the
    # same reason — it is a mark that happens to be gone *to* rather than read.
    KINDS = ("highlight", "underline", "strike", "box", "ink", "pin", "text", "bookmark")
    # What a mark is *for*, when a model made it. The set is the shape of an
    # empirical paper, which is what makes it useful as a map: a reader who has
    # seen the motivation, the method and the result has the argument, and can
    # decide what else is worth their time.
    # Two ontologies share one column, because a beacon is a beacon whatever
    # kind of paper it sits in — and because the four roles they have in common
    # then recall together across the library. `method`/`result` belong to a
    # paper that makes a contribution; `approach`/`pattern`/`comparison` to one
    # that surveys other people's. See guide.ROLE_SETS.
    ROLES = ("motivation", "problem", "hypothesis", "method", "result", "limitation",
             "approach", "pattern", "comparison")

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("ann"))
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), index=True)
    page: Mapped[int] = mapped_column(Integer, default=0)  # 0-based
    kind: Mapped[str] = mapped_column(String, default="highlight")
    rects: Mapped[list] = mapped_column(JSON, default=list)  # [{x,y,w,h}, ...]
    strokes: Mapped[list] = mapped_column(JSON, default=list)  # [[x,y,x,y,...], ...]
    width: Mapped[float] = mapped_column(Float, default=0.004)  # ink width, as a fraction of page width
    color: Mapped[str] = mapped_column(String, default="yellow")
    quote: Mapped[str] = mapped_column(Text, default="")
    comment: Mapped[str] = mapped_column(Text, default="")
    tags: Mapped[list] = mapped_column(JSON, default=list)  # ["method", "baseline"]
    # Who put it there. Machine marks are navigation aids, not the reader's own
    # judgement, and the reader has to be able to tell at a glance which is
    # which — so this drives how they are drawn, not just how they are filtered.
    origin: Mapped[str] = mapped_column(String, default="human")  # human|ai
    role: Mapped[str] = mapped_column(String, default="")  # one of ROLES, for ai marks
    # The papers an AI note on the abstract says to compare with: [{"title",
    # "paper_id"}], paper_id "" when the work is not in the library.
    refs: Mapped[list] = mapped_column(JSON, default=list)
    # Where its comment card was dragged to, as page fractions {x, y} of the
    # card's top-left; {} when it sits in the margin where it was laid out.
    slip: Mapped[dict] = mapped_column(JSON, default=dict)
    #: Your mark's number within its paper, #1, #2, … in the order made — given
    #: once and never reused, so "#3" keeps naming the same comment. 0 for the
    #: AI read's marks, which are not yours to cite by number.
    seq: Mapped[int] = mapped_column(Integer, default=0)
    # The edition of the paper it was made on: "" the original, "zh" its
    # Chinese edition. Same pages, different words, so marks are kept apart.
    edition: Mapped[str] = mapped_column(String, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    paper: Mapped["Paper"] = relationship(back_populates="annotations")

    def tag_list(self) -> list[str]:
        """Tags, defensively — the column predates this feature, so rows written
        before it exist hold whatever the ADD COLUMN backfill left behind."""
        raw = self.tags
        return [str(t) for t in raw if str(t).strip()] if isinstance(raw, list) else []

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "paper_id": self.paper_id,
            "page": self.page,
            # Marks made before `kind` existed were all highlights, and the
            # migration backfills columns with a type-appropriate empty value
            # rather than the model default — so read through the fallbacks.
            "kind": self.kind or "highlight",
            "rects": self.rects or [],
            "strokes": self.strokes or [],
            "width": self.width or 0.004,
            "color": self.color or "yellow",
            "quote": self.quote,
            "comment": self.comment,
            "tags": self.tag_list(),
            "origin": self.origin or "human",
            "role": self.role or "",
            "slip": self.slip if isinstance(self.slip, dict) else {},
            "seq": self.seq or 0,
            "refs": self.refs if isinstance(self.refs, list) else [],
            "edition": self.edition or "",
            "created_at": self.created_at,
            "updated_at": self.updated_at or self.created_at,
        }


# --------------------------------------------------------------------------
# Knowledge layer
# --------------------------------------------------------------------------


class Analysis(Base):
    """The S -> A -> O reading of a single paper.

    A paper is treated as one move in the search: it starts from a `prior_state`
    of the field, takes an `action` (its method), records an `observation`
    (its results), and leaves the field in a `new_state`.
    """

    __tablename__ = "analyses"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("anl"))
    paper_id: Mapped[str] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), index=True)
    prior_state: Mapped[str] = mapped_column(Text, default="")
    problem: Mapped[str] = mapped_column(Text, default="")
    action: Mapped[str] = mapped_column(Text, default="")
    observation: Mapped[str] = mapped_column(Text, default="")
    new_state: Mapped[str] = mapped_column(Text, default="")
    key_advance: Mapped[str] = mapped_column(Text, default="")
    deltas: Mapped[list] = mapped_column(JSON, default=list)  # concrete diffs vs prior work
    limitations: Mapped[list] = mapped_column(JSON, default=list)
    open_questions: Mapped[list] = mapped_column(JSON, default=list)
    methods: Mapped[list] = mapped_column(JSON, default=list)
    datasets: Mapped[list] = mapped_column(JSON, default=list)
    metrics: Mapped[dict] = mapped_column(JSON, default=dict)
    keywords: Mapped[list] = mapped_column(JSON, default=list)
    builds_on_raw: Mapped[list] = mapped_column(JSON, default=list)  # as the model named them
    model: Mapped[str] = mapped_column(String, default="")
    source: Mapped[str] = mapped_column(String, default="llm")  # llm | manual
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "paper_id": self.paper_id,
            "prior_state": self.prior_state,
            "problem": self.problem,
            "action": self.action,
            "observation": self.observation,
            "new_state": self.new_state,
            "key_advance": self.key_advance,
            "deltas": self.deltas or [],
            "limitations": self.limitations or [],
            "open_questions": self.open_questions or [],
            "methods": self.methods or [],
            "datasets": self.datasets or [],
            "metrics": self.metrics or {},
            "keywords": self.keywords or [],
            "builds_on_raw": self.builds_on_raw or [],
            "model": self.model,
            "source": self.source,
            "created_at": self.created_at,
        }


class PaperLink(Base):
    """A directed advance edge: `src` is the earlier work, `dst` advances past it.

    `dst_title` carries references the library does not contain yet, so the
    lineage forest can still show the frontier beyond what you have collected.
    """

    __tablename__ = "paper_links"
    __table_args__ = (Index("ix_link_src_dst", "src_paper_id", "dst_paper_id"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("lnk"))
    src_paper_id: Mapped[str | None] = mapped_column(
        ForeignKey("papers.id", ondelete="CASCADE"), nullable=True, index=True
    )
    dst_paper_id: Mapped[str | None] = mapped_column(
        ForeignKey("papers.id", ondelete="CASCADE"), nullable=True, index=True
    )
    src_title: Mapped[str] = mapped_column(String, default="")  # set when src is outside the library
    delta: Mapped[str] = mapped_column(Text, default="")
    relation: Mapped[str] = mapped_column(String, default="advances")
    confidence: Mapped[float] = mapped_column(Float, default=0.0)
    source: Mapped[str] = mapped_column(String, default="llm")  # llm|manual|reference
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "src_paper_id": self.src_paper_id,
            "dst_paper_id": self.dst_paper_id,
            "src_title": self.src_title,
            "delta": self.delta,
            "relation": self.relation,
            "confidence": self.confidence,
            "source": self.source,
        }


class ClusterRun(Base):
    __tablename__ = "cluster_runs"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("clr"))
    project_id: Mapped[str] = mapped_column(String, default="")
    scope: Mapped[str] = mapped_column(String, default="all")  # all | project
    method: Mapped[str] = mapped_column(String, default="tfidf")
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    k: Mapped[int] = mapped_column(Integer, default=0)
    silhouette: Mapped[float] = mapped_column(Float, default=0.0)
    clusters: Mapped[list] = mapped_column(JSON, default=list)  # [{id,label,terms,size}]
    points: Mapped[list] = mapped_column(JSON, default=list)  # [{paper_id,x,y,cluster}]
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "project_id": self.project_id,
            "scope": self.scope,
            "method": self.method,
            "params": self.params or {},
            "k": self.k,
            "silhouette": self.silhouette,
            "clusters": self.clusters or [],
            "points": self.points or [],
            "created_at": self.created_at,
        }


# --------------------------------------------------------------------------
# Trace layer
# --------------------------------------------------------------------------


class Event(Base):
    """One thing that happened, in a vocabulary small enough to reason over.

    The job queue already records what the *workbench* did. Half the trajectory
    was missing: the half where somebody sits with a paper for forty minutes,
    puts down eleven highlights and walks away without finishing it. That half
    is where reading efficiency actually lives, and none of it was written down.

    So: one append-only stream, both lanes in it, and a deliberately small set
    of verbs — see `services/trace.VERBS`. Small because the point of this table
    is that a model can be handed a slice of it and reason about it without a
    schema tour. A hundred bespoke event names would be a vocabulary; twenty is
    a language.

    Two fields carry the weight and are worth naming:

      ms   how long, for the verbs that take time. The reader's attention is
           the scarce resource this whole app exists to spend well, and it is
           the only quantity here that cannot be reconstructed after the fact.
      n    how many — pages turned, marks placed, papers touched. Whatever the
           verb counts.

    Everything else is context you might want to group by. `meta` is for the
    structural leftovers (which page, which colour, which model) and never for
    free text: this table is mirrored to disk for a model to read, and the
    mirror is anonymised by dropping exactly the fields that could carry a
    title, a query or a sentence out of a paper.
    """

    __tablename__ = "events"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("evt"))
    at: Mapped[str] = mapped_column(String, default=utcnow, index=True)

    # One continuous stretch at the desk. Minted by whoever is emitting — the
    # browser tab for your events, the server process for the workbench's — so
    # that "what happened in one sitting" is a group-by rather than a guess at
    # which gaps were long enough to count as leaving.
    session_id: Mapped[str] = mapped_column(String, default="", index=True)

    actor: Mapped[str] = mapped_column(String, default="you", index=True)  # you | workbench
    verb: Mapped[str] = mapped_column(String, default="", index=True)
    object_type: Mapped[str] = mapped_column(String, default="")  # paper | query | project | …
    object_id: Mapped[str] = mapped_column(String, default="", index=True)

    project_id: Mapped[str] = mapped_column(String, default="", index=True)
    # Denormalised out of object_id because almost every question asked of this
    # table is "per paper", including for the events whose object is something
    # else entirely (a question asked *about* a paper, a page dwelt on).
    paper_id: Mapped[str] = mapped_column(String, default="", index=True)
    surface: Mapped[str] = mapped_column(String, default="")  # reader | library | search | …

    ms: Mapped[int] = mapped_column(Integer, default=0)
    n: Mapped[int] = mapped_column(Integer, default=0)
    meta: Mapped[dict] = mapped_column(JSON, default=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "at": self.at,
            "session_id": self.session_id,
            "actor": self.actor,
            "verb": self.verb,
            "object_type": self.object_type,
            "object_id": self.object_id,
            "project_id": self.project_id,
            "paper_id": self.paper_id,
            "surface": self.surface,
            "ms": self.ms,
            "n": self.n,
            "meta": self.meta or {},
        }


Index("ix_events_at_actor", Event.at, Event.actor)
Index("ix_events_paper_at", Event.paper_id, Event.at)


# --------------------------------------------------------------------------
# Understanding layer — the notebook
# --------------------------------------------------------------------------


class ThoughtProject(Base):
    """A note filed under a project — the note's version of `ProjectPaper`.

    A note, like a paper, can matter to more than one piece of work, so its
    filing is a many-to-many rather than one column. `Thought.project_id` is
    kept as the note's *home* (the first project it was filed under, blank
    when it is filed nowhere) so older code that only asks "is it unfiled?"
    still reads correctly; this table is what says where it lives.
    """

    __tablename__ = "thought_projects"
    thought_id: Mapped[str] = mapped_column(ForeignKey("thoughts.id", ondelete="CASCADE"), primary_key=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True)
    added_at: Mapped[str] = mapped_column(String, default=utcnow)


class Thought(Base):
    """Something you worked out, in your words.

    Everywhere else a thought could go in this app is fastened to exactly one
    object: a mark is about a passage, a note is about a paper, an idea is
    about a project, and a concept was derived by a model rather than written
    by anybody. That covers reading and it covers planning, and it leaves out
    the part in between — the part where you understand something, usually by
    noticing that it is a version of something you already knew.

    Two decisions define this table.

    `paper_id` is absent, not nullable. A thought that arrived while reading a
    paper is anchored to it, and an anchor is a row of its own; making a paper
    a property here would quietly re-create the thing that is missing, because
    the interesting thoughts are the ones with two ends.

    `kind` names the move, not the topic. Which move you were making is the one
    piece of metadata that is genuinely free at capture time — you know whether
    you are noting something, doubting something, or seeing a resemblance — and
    it is the one that makes the pile searchable later. Topic is what tags and
    anchors are for.
    """

    __tablename__ = "thoughts"

    #: insight     something clicked, and here it is in my own words
    #: question    something did not, and here is the shape of the hole
    #: metaphor    this is *like* that — the analogy, and where it breaks
    #: synthesis   several things, said as one thing
    #: objection   I do not believe this, and here is why
    KINDS = ("insight", "question", "metaphor", "synthesis", "objection")

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("thg"))
    # Blank is the normal case and means "mine, not this project's". A thought
    # about how attention works does not belong to whichever project happened
    # to be open when it arrived, and filing it there is how it gets lost.
    project_id: Mapped[str] = mapped_column(String, default="", index=True)
    kind: Mapped[str] = mapped_column(String, default="insight", index=True)
    title: Mapped[str] = mapped_column(String, default="")
    body: Mapped[str] = mapped_column(Text, default="")  # markdown

    #: The drawing, when there is one: `{w, h, strokes, blocks, edges}`.
    #: Strokes are the same flat `[x0,y0,x1,y1,…]` arrays a mark uses, so the
    #: reader's pen and this canvas share `components/reader/ink.ts` outright.
    #: A block may name an anchor, which is what makes the picture the link
    #: structure rather than a picture of it.
    sketch: Mapped[dict] = mapped_column(JSON, default=dict)

    tags: Mapped[list] = mapped_column(JSON, default=list)

    #: 0–5, and yours. Not a score the app computed: the point of writing this
    #: down is to find out how well you actually have it, and a number you set
    #: honestly at the moment of writing is the only reading of that worth
    #: keeping. Drives which thoughts come back, and how soon.
    confidence: Mapped[int] = mapped_column(Integer, default=0)

    # --- coming back round ------------------------------------------------
    # Capture is half the loop. Restating something from memory a week later is
    # the half that actually moves it, so the schedule lives with the thought.
    recalled_at: Mapped[str] = mapped_column(String, default="")
    recall_count: Mapped[int] = mapped_column(Integer, default=0)
    due_at: Mapped[str] = mapped_column(String, default="", index=True)
    #: How steeply this one's interval grows. Starts middling and is nudged by
    #: how each recall went — see `services/recall.py`.
    ease: Mapped[float] = mapped_column(Float, default=2.3)
    interval_days: Mapped[float] = mapped_column(Float, default=0.0)

    #: Retired from the rotation without being deleted. Something can be
    #: thoroughly learnt, or turn out to be wrong, and neither is a reason to
    #: lose what you wrote.
    archived: Mapped[int] = mapped_column(Integer, default=0)

    #: Starred and anchored as papers are: a note of your own is a first-class
    #: thing on the shelf, kept in front (★) or held as one the project stands
    #: on (⚓).
    starred: Mapped[int] = mapped_column(Integer, default=0)
    anchor: Mapped[int] = mapped_column(Integer, default=0)

    #: For a question: the thought that closed it.
    #:
    #: An open question is not an inbox item, it is working state — the thing
    #: that stays live at the back of your head and makes an unrelated paper
    #: suddenly relevant six weeks later. So closing one is recorded rather
    #: than deleted: the question keeps its place as the *lineage* of the
    #: answer, which is usually the more interesting half. What was worth
    #: asking is easier to forget than what turned out to be true.
    answered_by: Mapped[str] = mapped_column(String, default="", index=True)

    #: "global" makes it a project note even when it is tied to one paper —
    #: a paper note turned into a project note, or one started from a paper.
    #: "paper" makes it a paper note even when it names other papers too — a
    #: kept AI answer that cites a few, or a project note turned into a paper
    #: note: it is `home_paper`'s own note.
    #: Blank: its papers decide (one → a paper note; none or several → global).
    scope: Mapped[str] = mapped_column(String, default="")
    #: With scope "paper": the paper whose own note it is.
    home_paper: Mapped[str] = mapped_column(String, default="")

    #: The original file a note was imported from, kept as it is when its
    #: format is the content (a PDF): {name, path (under files/), type, pages,
    #: bytes}. {} for a note that is only words.
    file: Mapped[dict] = mapped_column(JSON, default=dict)

    created_at: Mapped[str] = mapped_column(String, default=utcnow, index=True)
    updated_at: Mapped[str] = mapped_column(String, default=utcnow, onupdate=utcnow)

    anchors: Mapped[list["Anchor"]] = relationship(
        back_populates="thought", cascade="all, delete-orphan", lazy="selectin"
    )
    filings: Mapped[list["ThoughtProject"]] = relationship(
        cascade="all, delete-orphan", lazy="selectin", order_by="ThoughtProject.added_at"
    )

    @staticmethod
    def filed_in(project_id: str):
        """SQL: the notes filed under this project."""
        from sqlalchemy import select as _select

        return Thought.id.in_(
            _select(ThoughtProject.thought_id).where(ThoughtProject.project_id == project_id))

    @staticmethod
    def seen_in(project_id: str):
        """SQL: the notes a project shows — its own, and the unfiled ones,
        which belong to you rather than to any one piece of work."""
        from sqlalchemy import or_ as _or

        return _or(Thought.project_id.in_(["", project_id]), Thought.filed_in(project_id))

    def file_under(self, project_ids: list[str]) -> None:
        """Set where this note is filed, keeping the home column in step."""
        want = list(dict.fromkeys(p for p in project_ids if p))
        self.filings = [f for f in self.filings if f.project_id in want] + [
            ThoughtProject(project_id=p) for p in want
            if p not in {f.project_id for f in self.filings}]
        self.project_id = want[0] if want else ""

    def to_dict(self, *, with_anchors: bool = True) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.id,
            "project_id": self.project_id,
            "projects": [f.project_id for f in self.filings],
            "kind": self.kind or "insight",
            "title": self.title,
            "body": self.body,
            "sketch": self.sketch or {},
            "tags": self.tags or [],
            "confidence": self.confidence or 0,
            "starred": bool(self.starred),
            "anchor": bool(self.anchor),
            "recalled_at": self.recalled_at,
            "recall_count": self.recall_count or 0,
            "due_at": self.due_at,
            "ease": self.ease,
            "interval_days": self.interval_days,
            "archived": bool(self.archived),
            "answered_by": self.answered_by,
            "scope": self.scope or "",
            "home_paper": self.home_paper or "",
            "file": {k: v for k, v in (self.file or {}).items() if k != "path"},
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
        if with_anchors:
            out["anchors"] = [a.to_dict() for a in self.anchors]
        return out


@sa_event.listens_for(Session, "before_flush")
def _file_thoughts(session: Session, _ctx: Any, _instances: Any) -> None:
    """A note given a home project is filed there, however it was given one.

    The composer, Studio, the CLI and imports all set `project_id` on a new
    note; the membership table is what every list reads. Keeping the two in
    step here means none of those writers has to know the table exists.
    """
    for t in [o for o in (*session.new, *session.dirty) if isinstance(o, Thought)]:
        pid = t.project_id or ""
        if pid and pid not in {f.project_id for f in t.filings}:
            # A home naming no project (an import, a stale id) is left as it
            # was written rather than failing the save.
            with session.no_autoflush:
                if session.get(Project, pid) is not None:
                    t.filings.append(ThoughtProject(project_id=pid))


class Anchor(Base):
    """A claim, and where it was recorded.

    This started as "one end of a thought" — the thought was always the left
    side and this row named the right. That was wrong, and the UI showed it:
    a row rendered as `PAPER generalises Paper A` reads as the paper doing
    the generalising, because the only noun before the verb was a category.

    Two separate faults were hiding in that. The subject was never drawn, so a
    directional verb could be read either way round. And the subject could not
    be *chosen*: the most ordinary claim a reader makes while reading — "beam
    search is an instance of best-first search" — has the note as neither end.
    The note is where the claim was written down, not a party to it.

    So both ends are named here, and `from_*` is optional. Left empty it means
    the thought itself, which is the common case and the one that has to stay
    frictionless; filled in, the claim stands between two arbitrary things and
    the thought merely holds it.

    This table is the point of the whole feature, so it is worth being explicit
    about what it is not: it is not a foreign key with a label on it. `relation`
    and `why` carry content, because the relation *is* the content — noticing
    that beam search is a breadth-limited MCTS without a value network is the
    understanding; recording that the two are "related" is a filing decision
    and teaches nobody anything.

    Hence also `outside`. Half of what a new idea attaches to is not in the
    library and never will be: something from a course, a job, a different
    field, an argument you had once. Every other table here can only reference
    what this app happens to store, which means the most valuable half of your
    own knowledge graph has nowhere to be written down. An outside anchor is
    just a name you chose, matched to other anchors by that name — enough to
    collect everything you have ever hung off "control theory" without
    pretending the app knows what control theory is.
    """

    __tablename__ = "anchors"
    __table_args__ = (
        Index("ix_anchor_target", "target_kind", "target_id"),
        Index("ix_anchor_from", "from_kind", "from_id"),
    )

    #: What the far end is. `outside` is the one that does not resolve to a row.
    TARGETS = ("paper", "mark", "thought", "idea", "node", "outside")

    #: How the two are related, from the thought's side. Small on purpose: a
    #: vocabulary you can hold in your head is one you will actually use, and
    #: every one of these is a different way of understanding something.
    RELATIONS = (
        "about",        # plainly, this is what it concerns
        "like",         # the analogy — the metaphor's own relation
        "unlike",       # the contrast, which is often the sharper tool
        "because",      # this follows from that
        "contradicts",  # these two cannot both be right
        "generalises",  # this is the wider case of that
        "instance_of",  # this is a particular case of that
        "prompted_by",  # that is merely where it occurred to me
        "answers",      # this settles a question you had left open
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("anc"))
    thought_id: Mapped[str] = mapped_column(
        ForeignKey("thoughts.id", ondelete="CASCADE"), index=True
    )

    # --- the left side ----------------------------------------------------
    # Empty is not "unknown", it is "the thought this belongs to". That is the
    # overwhelming majority of claims and it must cost nothing to make, so the
    # composer never asks unless you tell it the claim is about something else.
    from_kind: Mapped[str] = mapped_column(String, default="")
    from_id: Mapped[str] = mapped_column(String, default="", index=True)
    from_label: Mapped[str] = mapped_column(String, default="")

    # --- the right side ---------------------------------------------------
    target_kind: Mapped[str] = mapped_column(String, default="paper")
    #: Empty for `outside`, which has no row to point at.
    target_id: Mapped[str] = mapped_column(String, default="", index=True)
    #: What to call it. Carried for every kind, not only `outside`: a paper
    #: that is later deleted should leave a legible edge behind rather than a
    #: dangling id, and the title as it was when you wrote the thought is a
    #: better record than the title as it is now.
    label: Mapped[str] = mapped_column(String, default="")
    relation: Mapped[str] = mapped_column(String, default="about")
    why: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    thought: Mapped["Thought"] = relationship(back_populates="anchors")

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "thought_id": self.thought_id,
            "from_kind": self.from_kind,
            "from_id": self.from_id,
            "from_label": self.from_label,
            "target_kind": self.target_kind,
            "target_id": self.target_id,
            "label": self.label,
            "relation": self.relation or "about",
            "why": self.why,
            "created_at": self.created_at,
        }


Index("ix_thoughts_due", Thought.archived, Thought.due_at)


class CoreConcept(Base):
    """One entry in the library's shared vocabulary of core concepts.

    A paper rests on a few general ideas — "verifiable reward", "self-play
    curriculum" — that other papers rest on too. Each paper's read names its
    own words for them, which is why a map built from those names never joins
    up. This is the one name everybody uses: a paper's core concepts point here
    (paper.meta["core"]), the reader's ◆ concepts are matched here, and the
    concept map is drawn from these.
    """

    __tablename__ = "core_concepts"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=lambda: new_id("cc"))
    key: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    gist: Mapped[str] = mapped_column(Text, default="")
    #: Other names it has been given, by papers or by merging.
    aliases: Mapped[list] = mapped_column(JSON, default=list)
    #: ai — named by a paper's read; mine — from a ◆ concept you marked.
    origin: Mapped[str] = mapped_column(String, default="ai")
    created_at: Mapped[str] = mapped_column(String, default=utcnow)

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "key": self.key, "name": self.name, "gist": self.gist,
                "aliases": self.aliases or [], "origin": self.origin}
