"""@-citations in an Ask question are read in as context."""

from backend.models import Annotation, Paper, Thought
from backend.services import cited


def test_refs_parse_every_kind():
    text = ("how does [@FooNet](#/paper/pap_a) compare, given [@#3 the claim](#/paper/pap_b?mark=ann_1) "
            "and [@my note](#/p/proj-a/notebook?t=th_1), [@idea](#/p/proj-a/studio?idea=idea_1), "
            "[@reward shaping](#/concepts?c=cc_1), [@Project A](#/p/proj-a), [@x](#/note/th_2) "
            "and again [@FooNet](#/paper/pap_a)")
    got = [(k, i) for k, i, _ in cited.refs(text)]
    assert got == [("paper", "pap_a"), ("mark", "ann_1"), ("note", "th_1"), ("idea", "idea_1"),
                   ("concept", "cc_1"), ("project", "proj-a"), ("note", "th_2")]


def test_context_reads_papers_comments_notes(client, db):
    a = Paper(title="FooNet: Fast Ranking", abstract="FooNet ranks quickly with a learned prior.",
              authors=["Doe, Jane"], year=2024)
    b = Paper(title="BarEnv", abstract="An environment.")
    db.add_all([a, b])
    db.flush()
    m = Annotation(paper_id=b.id, page=2, quote="the prior is fixed", comment="but why fixed?", origin="user")
    t = Thought(title="Prior thoughts", body="Priors should adapt.", kind="note")
    db.add_all([m, t])
    db.commit()
    q = (f"compare [@FooNet](#/paper/{a.id}) with this; see [@#1](#/paper/{b.id}?mark={m.id}) "
         f"and [@Prior thoughts](#/note/{t.id}); also [@gone](#/paper/pap_missing) "
         f"and this very [@BarEnv](#/paper/{b.id})")
    text, read = cited.context(db, [q], skip_paper=b.id)
    assert "learned prior" in text and "but why fixed?" in text and "Priors should adapt." in text
    assert [r["found"] for r in read] == [True, True, True, False]
    assert all(r["id"] != b.id for r in read)  # the open paper is in the context already
    assert cited.context(db, ["no citations here"]) == ("", [])
