"""A mark citing another paper shows on that paper as a link in."""

from backend.models import Annotation, Paper


def test_cited_by_lists_marks_on_other_papers(client, db):
    a, b, c = Paper(title="FooNet"), Paper(title="BarEnv"), Paper(title="FooNet-2")
    db.add_all([a, b, c])
    db.flush()
    db.add_all([
        Annotation(paper_id=b.id, page=3, quote="we search", comment=f"close to [@FooNet](#/paper/{a.id})", origin="user"),
        Annotation(paper_id=b.id, page=4, quote="x", comment=f"see [@#2 y](#/paper/{a.id}?mark=ann_1)", origin="user"),
        Annotation(paper_id=b.id, page=5, quote="z", comment=f"[@FooNet-2](#/paper/{c.id})", origin="user"),
        Annotation(paper_id=a.id, page=1, quote="self", comment=f"[@FooNet](#/paper/{a.id})", origin="user"),
        Annotation(paper_id=b.id, page=6, quote="ai", comment=f"[@FooNet](#/paper/{a.id})", origin="ai"),
    ])
    db.commit()
    got = client.get(f"/api/papers/{a.id}/cited-by").json()["links"]
    assert [(x["paper_id"], x["page"]) for x in got] == [(b.id, 3), (b.id, 4)]
    assert got[0]["paper_title"] == "BarEnv"
