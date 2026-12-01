"""The papers most like the one being read, and how they compare."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.models import Analysis, Job, Paper, PaperLink, PaperPair
from backend.services import jobs, similar


@pytest.fixture()
def shelf(client, db):
    """Six papers on one subject, two on another."""
    db.query(Paper).delete()
    db.commit()
    out = []
    for i in range(8):
        coral = i < 6
        p = Paper(title=f"{'Coral action spotting' if coral else 'Protein folding'} study {i}", year=2020 + i,
                  abstract=("reef coral drone video action spotting goals camera" if coral
                            else "protein structure residue contact folding energy") + f" variant{i} " * 3)
        db.add(p)
        db.flush()
        db.add(Analysis(paper_id=p.id, problem="p", action="a", methods=["ReefNet head" if coral else "EvoFormer"],
                        datasets=["ReefNet-v2" if i in (0, 1) else f"set{i}"]))
        out.append(p.id)
    db.commit()
    yield out
    db.query(Paper).delete()
    db.commit()


def get(client, pid):
    r = client.get(f"/api/papers/{pid}/neighbours")
    assert r.status_code == 200, r.text
    return r.json()["neighbours"]


GOOD = {"relation": "extends", "gist": "THIS goes further than the OTHER paper.", "same": "s" * 20, "differs": "d" * 20,
        "side_by_side": [{"axis": "Data", "this": "a", "other": "b"}, {"axis": "Method", "this": "only one side"}, "junk"],
        "read_if": "r"}


def fake(monkeypatch, *answers):
    """Answers in order, the last one repeated."""
    calls = []

    def complete(prompt, **kw):
        a = answers[min(len(calls), len(answers) - 1)]
        calls.append(prompt)
        if isinstance(a, Exception):
            raise a
        return a, SimpleNamespace(model="m")

    monkeypatch.setattr("backend.services.llm.complete_json", complete)
    return calls


def test_five_nearest_and_never_itself(client, shelf):
    got = get(client, shelf[0])
    assert len(got) == 5
    assert shelf[0] not in [n["paper_id"] for n in got]
    assert {n["paper_id"] for n in got} == set(shelf[1:6])
    assert got[0]["paper_id"] == shelf[1]        # the one that shares a dataset too
    assert "ReefNet-v2" in got[0]["shared"]
    assert not any(n["gist"] for n in got)


def test_a_citation_brings_a_paper_nearer(client, db, shelf):
    before = {n["paper_id"]: n["score"] for n in get(client, shelf[0])}
    db.add(PaperLink(src_paper_id=shelf[4], dst_paper_id=shelf[0], relation="extends", delta="d"))
    db.commit()
    n = next(n for n in get(client, shelf[0]) if n["paper_id"] == shelf[4])
    assert n["score"] > before[shelf[4]] and n["lineage"] == "builds on it"
    assert next(x for x in get(client, shelf[4]) if x["paper_id"] == shelf[0])["lineage"] == "built on by it"


def test_compared_once_one_call_a_pair(client, db, shelf, monkeypatch):
    calls = fake(monkeypatch, GOOD, GOOD | {"relation": "made up"}, GOOD)
    paper = db.get(Paper, shelf[0])
    assert similar.explain(db, paper)["written"] == 5
    got = get(client, shelf[0])
    assert all(n["gist"] == "this paper goes further than the other paper." for n in got)
    assert got[0]["relation"] == "extends" and got[1]["relation"] == ""
    assert got[0]["axes"] == [{"axis": "Data", "this": "a", "other": "b"}]
    assert similar.explain(db, paper)["written"] == 0
    assert len(calls) == 5
    assert client.post(f"/api/papers/{shelf[0]}/neighbours/explain", json={}).json() == {"job_id": ""}


def test_the_short_ones_written_first_are_written_again(client, db, shelf, monkeypatch):
    first = get(client, shelf[0])[0]["paper_id"]
    db.add(PaperPair(paper_id=shelf[0], other_id=first, same="too short to help", differs="same"))
    db.commit()
    calls = fake(monkeypatch, GOOD)
    assert similar.explain(db, db.get(Paper, shelf[0]))["written"] == 5
    assert len(calls) == 5


def test_only_missing_pairs_are_asked_about(client, db, shelf, monkeypatch):
    first = get(client, shelf[0])[0]["paper_id"]
    db.add(PaperPair(paper_id=shelf[0], other_id=first, gist="kept", same="kept"))
    db.commit()
    calls = fake(monkeypatch, GOOD)
    assert similar.explain(db, db.get(Paper, shelf[0]))["written"] == 4
    assert len(calls) == 4 and get(client, shelf[0])[0]["gist"] == "kept"


def test_one_bad_pair_does_not_cost_the_rest(client, db, shelf, monkeypatch):
    fake(monkeypatch, GOOD, {}, GOOD)
    out = similar.explain(db, db.get(Paper, shelf[0]))
    assert out["written"] == 4 and "1 not" in out["detail"]


def test_a_model_that_is_down_is_asked_once(db, shelf, monkeypatch):
    calls = fake(monkeypatch, RuntimeError("no key"))
    with pytest.raises(RuntimeError, match="no key"):
        similar.explain(db, db.get(Paper, shelf[0]))
    assert len(calls) == 1
    assert db.query(PaperPair).filter_by(paper_id=shelf[0]).count() == 0


def test_the_prompt_carries_what_was_read_and_where_they_meet(db, shelf, monkeypatch):
    a, b = db.get(Paper, shelf[0]), db.get(Paper, shelf[1])
    b.title = "T-DEED: Precise spotting"
    b.meta = {"guide": {"one_line": "brief-of-b", "takeaways": [{"stat": "+3.1 mAP", "claim": "c"}]}}
    a.fulltext = ("We compare against T-DEED on the same split and find it slower. Unrelated sentence here.\n"
                  "References\nT-DEED: Precise spotting, a reference entry that is long enough to count. ")
    db.commit()
    calls = fake(monkeypatch, GOOD)
    similar.compare(db, a, b)
    assert "brief-of-b" in calls[0] and "+3.1 mAP" in calls[0]
    assert "find it slower" in calls[0] and "reference entry" not in calls[0]


def test_the_job_survives_a_deleted_paper(db):
    assert jobs._similar(db, Job(kind="similar"), {"paper_id": "gone"}) == {"detail": "paper was removed"}


def test_deleting_a_paper_takes_its_comparisons(client, db, shelf):
    db.add(PaperPair(paper_id=shelf[0], other_id=shelf[1], same="s"))
    db.commit()
    client.delete(f"/api/papers/{shelf[1]}")
    db.expire_all()
    assert db.query(PaperPair).filter_by(paper_id=shelf[0]).count() == 0


def test_an_empty_library_has_no_neighbours(client, db):
    db.query(Paper).delete()
    p = Paper(title="Alone")
    db.add(p)
    db.commit()
    assert get(client, p.id) == []
