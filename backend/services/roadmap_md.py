"""A roadmap written in markdown, turned into steps on the project's roadmap.

The roadmap in this app is ideas hung after a step of the trajectory, each
after the one before. So a roadmap file becomes exactly that: one planned
idea per item, in order, the first after the project's starting state.

What counts as an item: the document's headings (any level but a single
top `#` title) when it has them, else its top-level list items. Whatever
sits under an item, up to the next, is that item's notes.
"""

from __future__ import annotations

import re

from sqlalchemy.orm import Session

from ..models import Idea, Project

MAX_ITEMS = 40
_HEAD = re.compile(r"^(#{1,6})\s+(.*\S)\s*$")
_ITEM = re.compile(r"^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$")


def parse(md: str) -> list[tuple[str, str]]:
    lines = (md or "").replace("\r\n", "\n").split("\n")
    heads = [(i, len(m.group(1)), m.group(2)) for i, l in enumerate(lines) if (m := _HEAD.match(l))]
    # A lone `# Title` on top names the document, not a step.
    if heads and heads[0][1] == 1 and sum(1 for h in heads if h[1] == 1) == 1 and len(heads) > 1:
        heads = heads[1:]
    if heads:
        marks = [(i, t) for i, _, t in heads]
    else:
        marks = [(i, m.group(1)) for i, l in enumerate(lines) if (m := _ITEM.match(l))]
    out: list[tuple[str, str]] = []
    for n, (i, title) in enumerate(marks[:MAX_ITEMS]):
        end = marks[n + 1][0] if n + 1 < len(marks) else len(lines)
        body = "\n".join(lines[i + 1:end]).strip("\n")
        # Notes indented under a list item read as its own paragraph.
        body = "\n".join(l[2:] if l.startswith("  ") else l for l in body.split("\n")).strip()
        title = re.sub(r"[*_`]+", "", title).strip()[:200]
        if title:
            out.append((title, body))
    return out


def add(db: Session, project: Project, md: str) -> int:
    """Hang the roadmap's items on the project, in order, after its current
    state. Returns how many."""
    after = project.current_state or "S1"
    n = 0
    for title, body in parse(md):
        idea = Idea(project_id=project.id, title=title, body=body, after=after,
                    status="seed", origin="import", origin_ref="roadmap")
        db.add(idea)
        db.flush()
        after = idea.id
        n += 1
    return n
