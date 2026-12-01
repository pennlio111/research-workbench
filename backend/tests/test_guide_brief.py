"""The layered brief: what the model hands back is held to shape here.

These are the guarantees the panel leans on — three takeaways at most, the
skeleton in the paper's canonical order whatever order it arrived in, a flow
only where a mechanism is drawn — and the conversion that lets a guide written
in the old long format still open as a brief.
"""

from __future__ import annotations

from backend.services import guide


def test_skeleton_is_put_in_canonical_order_and_held_to_the_vocabulary():
    brief = guide._clean_brief({
        "takeaways": [{"stat": "+28 pts", "claim": "a", "where": "Table 1"},
                      {"claim": "b"}, "c", {"claim": "d"}],
        "skeleton": [
            {"role": "result", "headline": "it worked", "flow": ["x", "y"]},
            {"role": "method", "headline": "how", "flow": ["a", "b", "c"], "points": ["p"] * 5},
            {"role": "approach", "headline": "a survey word in a contribution"},
            {"role": "motivation", "headline": "why"},
            {"role": "method", "headline": "a second method is a repeat"},
        ],
    }, "innovation")

    assert [t["claim"] for t in brief["takeaways"]] == ["a", "b", "c"]
    assert [p["role"] for p in brief["skeleton"]] == ["motivation", "method", "result"]
    method = brief["skeleton"][1]
    assert method["headline"] == "how" and method["flow"] == ["a", "b", "c"]
    assert len(method["points"]) == 3
    assert brief["skeleton"][2]["flow"] == []  # a flow belongs to the mechanism only


def test_an_old_guide_opens_as_a_brief():
    saved = {
        "story": {"why": "Agents fail quietly. Nobody can see why.", "how": "Split it in four. Then loop."},
        "read_path": [{"where": "Table 1", "takeaway": "Accuracy rises 28 points. More detail.",
                       "because": "x"}],
    }
    brief = guide._legacy_brief(saved, "innovation")
    assert brief["takeaways"] == [{"stat": "", "claim": "Accuracy rises 28 points.", "where": "Table 1"}]
    assert [(p["role"], p["headline"]) for p in brief["skeleton"]] == [
        ("motivation", "Agents fail quietly."), ("method", "Split it in four.")]


def test_figure_clip_ignores_what_is_not_a_figure():
    assert guide.pdf.figure_clip("/nonexistent.pdf", "Section 3") is None


def test_anchors_are_held_to_shape():
    got = guide.clean_anchors({
        "question": "Can an agent learn from words alone?",
        "anchors": [{"q": f"q{i}", "bridge": "b", "answer": "a", "where": "§3"} for i in range(7)]
        + [{"answer": "no question is dropped"}, "a bare string is a question"],
    })
    assert got["question"] == "Can an agent learn from words alone?"
    assert [a["q"] for a in got["anchors"]] == ["q0", "q1", "q2", "q3", "q4"]
    assert got["anchors"][0] == {"q": "q0", "bridge": "b", "answer": "a", "part": "", "where": "§3"}
    assert guide.clean_anchors({}) == {"question": "", "anchors": []}


def test_the_prompts_ask_for_anchors():
    from backend.models import Paper

    p = Paper(title="T", authors=[], year=2024)
    assert '"anchors"' in guide.build_prompt(p, "body")
    a = guide.build_anchors_prompt(p, "body", [], {"one_line": "it works",
                                                   "skeleton": [{"role": "method", "headline": "how"}]})
    assert '"anchors"' in a and "exactly this): it works" in a and "method: how" in a
    assert '"part"' in a


def test_anchors_are_added_to_an_existing_guide(client, monkeypatch):
    from backend.db import SessionLocal
    from backend.models import Paper

    db = SessionLocal()
    try:
        p = Paper(title="Anchored", meta={"guide": {"v": guide.BRIEF_V, "one_line": "x",
                                                   "takeaways": [{"claim": "kept"}], "created_at": "2020"}})
        db.add(p)
        db.commit()

        class Res:
            model = "m"

        monkeypatch.setattr(guide, "_body_for", lambda paper: "body")
        monkeypatch.setattr(guide, "complete_json", lambda *a, **k: (
            {"question": "Q?", "anchors": [{"q": "first?", "answer": "yes", "where": "p2"}]}, Res()))
        guide.add_anchors(db, p)
        out = client.get(f"/api/papers/{p.id}/guide").json()
        assert out["question"] == "Q?" and out["anchors"][0]["q"] == "first?"
        assert out["takeaways"] == [{"claim": "kept"}]  # the rest of the read stands
    finally:
        db.close()


def test_front_notes_are_pinned_to_their_words(monkeypatch, tmp_path):
    from backend.db import SessionLocal
    from backend.models import Annotation, Paper

    db = SessionLocal()
    try:
        p = Paper(title="Front", abstract="x" * 300)
        db.add(p)
        db.commit()
        monkeypatch.setattr(guide.ingest, "pdf_abs_path", lambda paper: tmp_path / "p.pdf")

        def phrase(path, quote, pages=(0, 1)):
            if "missing" in quote:
                return None
            return {"page": 0, "rects": [{"x": 0.1, "y": 0.1 + len(quote) / 100, "w": 0.3, "h": 0.01}]}

        monkeypatch.setattr(guide.pdf, "locate_phrase", phrase)
        made = guide.place_front_notes(db, p, [
            {"kind": "claim", "quote": "we show it works", "note": "the claim"},
            {"kind": "dig", "quote": "beats the baseline", "note": "compare", "compare": ["Reflexion"]},
            {"kind": "challenge", "quote": "a missing phrase", "note": "dropped"},
            {"kind": "opinion", "quote": "an unknown kind", "note": "dropped"},
        ])
        db.commit()
        assert [(a.role, a.color) for a in made] == [("claim", "yellow"), ("dig", "cyan")]
        assert made[1].comment == "compare" and made[1].origin == "ai"
        assert made[1].refs == [{"title": "Reflexion", "paper_id": ""}]
        assert guide.has_front(db, p)
        # Placing again replaces them, and leaves the other machine marks alone.
        db.add(Annotation(paper_id=p.id, page=1, kind="highlight", rects=[], origin="ai", role="method"))
        db.commit()
        guide.place_front_notes(db, p, [{"kind": "challenge", "quote": "only one now", "note": "n"}])
        db.commit()
        roles = sorted(a.role for a in db.query(Annotation).filter_by(paper_id=p.id, origin="ai"))
        assert roles == ["challenge", "method"]
    finally:
        db.close()


def test_refs_match_the_library_by_title_or_short_name():
    from backend.db import SessionLocal
    from backend.models import Annotation, Paper

    db = SessionLocal()
    try:
        me = Paper(title="Front matter paper")
        foo = Paper(title="FooEnv: An Open-Ended Environment for Training Agents")
        db.add_all([me, foo])
        db.commit()
        refs = guide.resolve_refs(db, me, [
            "FooEnv",
            "FooEnv: An Open-Ended Environment for Training Agents (2026)",
            "BarLoop (not in your library)",
        ])
        assert [r["paper_id"] for r in refs] == [foo.id, foo.id, ""]
        assert refs[2]["title"] == "BarLoop"
        old = Annotation(paper_id=me.id, origin="ai", role="dig", rects=[],
                         comment="look here\nCompare: FooEnv; Something Else")
        db.add(old)
        db.commit()
        guide.backfill_refs(db, [old])
        assert old.comment == "look here" and old.refs[0]["paper_id"] == foo.id
    finally:
        db.close()
