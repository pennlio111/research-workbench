"""The notebook: thoughts, and what they are tied to.

The tests worth having here are about the two things this feature exists for
and nothing else does: that an anchor can point at something the library does
not contain, and that the graph joins thoughts through it.
"""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def _empty_notebook(db):
    """Start every test with an empty notebook.

    The suite shares one database for the session, and half of what is asserted
    here is a count — how many thoughts hang off one outside name, how many
    edges land on one node. Without this the file passes or fails depending on
    which order it ran in, which is the least useful kind of test there is.
    """
    from backend.models import Thought

    db.query(Thought).delete()
    db.commit()
    yield
    db.query(Thought).delete()
    db.commit()


@pytest.fixture()
def thought(client, paper) -> dict:
    r = client.post("/api/notebook/thoughts", json={
        "title": "MCTS backprop is a bucket brigade",
        "body": "Values are handed up the chain, each node keeping a running mean.",
        "kind": "metaphor",
        "confidence": 3,
        "tags": ["search"],
        "anchors": [
            {"target_kind": "paper", "target_id": paper, "relation": "prompted_by",
             "why": "section 3, the backup rule"},
            {"target_kind": "outside", "label": "bucket brigade", "relation": "like",
             "why": "each pair only ever talks to its neighbour; no one holds the whole line"},
        ],
    })
    assert r.status_code == 201, r.text
    return r.json()


def test_a_thought_belongs_to_no_paper(client, thought):
    """The whole point: it is anchored to a paper, not owned by one."""
    assert "paper_id" not in thought
    assert {a["target_kind"] for a in thought["anchors"]} == {"paper", "outside"}


def test_an_anchor_can_point_outside_the_library(client, thought):
    outside = next(a for a in thought["anchors"] if a["target_kind"] == "outside")
    assert outside["target_id"] == ""
    assert outside["label"] == "bucket brigade"
    # And the relation carries content, which is the actual understanding.
    assert "neighbour" in outside["why"]


def test_outside_names_collect_by_name(client, thought):
    client.post("/api/notebook/thoughts", json={
        "title": "Beam search is the same brigade with a narrower corridor",
        "kind": "insight",
        "anchors": [{"target_kind": "outside", "label": "Bucket Brigade", "relation": "like"}],
    })
    names = client.get("/api/notebook/outside").json()["names"]
    # Case folded, so one piece of prior knowledge is one node and not two.
    brigade = [n for n in names if n["label"].lower() == "bucket brigade"]
    assert len(brigade) == 1 and brigade[0]["count"] == 2


def test_a_paper_knows_what_you_made_of_it(client, thought, paper):
    back = client.get("/api/notebook/backlinks", params={"kind": "paper", "id": paper}).json()
    assert [t["id"] for t in back["thoughts"]] == [thought["id"]]
    assert back["thoughts"][0]["via"]["relation"] == "prompted_by"


def test_an_anchor_needs_something_to_point_at(client, thought):
    blank = client.post(f"/api/notebook/thoughts/{thought['id']}/anchors",
                        json={"target_kind": "outside", "label": "  "})
    assert blank.status_code == 400
    nowhere = client.post(f"/api/notebook/thoughts/{thought['id']}/anchors",
                          json={"target_kind": "paper", "target_id": ""})
    assert nowhere.status_code == 400


def test_a_label_is_frozen_when_the_link_is_made(client, thought, paper, db):
    """A renamed paper must not silently rewrite what an old edge says."""
    anchor = next(a for a in thought["anchors"] if a["target_kind"] == "paper")
    assert anchor["label"] == "A Test Paper"


def test_the_graph_joins_two_thoughts_through_one_outside_name(client, thought):
    client.post("/api/notebook/thoughts", json={
        "title": "Beam search, narrower",
        "anchors": [{"target_kind": "outside", "label": "bucket brigade", "relation": "like"}],
    })
    g = client.get("/api/notebook/graph").json()
    brigade = [n for n in g["nodes"] if n["id"] == "out:bucket brigade"]
    assert len(brigade) == 1, [n["id"] for n in g["nodes"]]
    assert brigade[0]["n"] == 2  # both thoughts land on the same node


def test_a_thought_needs_something_in_it(client):
    assert client.post("/api/notebook/thoughts", json={"title": " ", "body": ""}).status_code == 400


def test_deleting_a_thought_takes_its_anchors(client, thought, db):
    from backend.models import Anchor
    tid = thought["id"]
    assert db.query(Anchor).filter(Anchor.thought_id == tid).count() == 2
    client.delete(f"/api/notebook/thoughts/{tid}")
    db.expire_all()
    assert db.query(Anchor).filter(Anchor.thought_id == tid).count() == 0


def test_an_unfiled_thought_shows_up_under_every_project(client):
    """The normal case. Leaving a thought unfiled means it is yours rather than
    a project's, which has to mean it appears when that project is open — the
    rail counts it either way, and a list that disagrees with its own badge is
    a list nobody will trust."""
    client.post("/api/notebook/thoughts", json={"title": "unfiled", "body": "mine"})
    client.post("/api/notebook/thoughts", json={"title": "filed", "body": "theirs",
                                                "project_id": "prj_somewhere"})

    here = client.get("/api/notebook/thoughts", params={"project": "prj_somewhere"}).json()
    titles = {t["title"] for t in here["thoughts"]}
    assert titles == {"unfiled", "filed"}

    # A different project sees the unfiled one and not the other project's.
    other = client.get("/api/notebook/thoughts", params={"project": "prj_elsewhere"}).json()
    assert {t["title"] for t in other["thoughts"]} == {"unfiled"}


def test_a_claim_can_stand_between_two_things_that_are_not_the_note(client):
    """The note is where a claim was written down, not necessarily a party to
    it. "Beam search is an instance of best-first search" has the note at
    neither end, and that is the ordinary shape of a thing you work out."""
    made = client.post("/api/notebook/thoughts", json={
        "title": "where beam search sits",
        "body": "It is not its own family.",
        "anchors": [{
            "from_kind": "outside", "from_label": "beam search",
            "target_kind": "outside", "label": "best-first search",
            "relation": "instance_of",
            "why": "the score is the heuristic; the beam width is the only thing added",
        }],
    }).json()
    a = made["anchors"][0]
    assert a["from_label"] == "beam search"
    assert a["label"] == "best-first search"
    assert a["relation"] == "instance_of"


def test_the_subject_defaults_to_the_thought(client, paper):
    """And costs nothing to leave alone — most claims really are about the
    thing you just wrote."""
    made = client.post("/api/notebook/thoughts", json={
        "title": "x", "body": "y",
        "anchors": [{"target_kind": "paper", "target_id": paper, "relation": "about"}],
    }).json()
    assert made["anchors"][0]["from_kind"] == ""


def test_both_ends_are_validated_the_same_way(client):
    bad_subject = client.post("/api/notebook/thoughts", json={
        "title": "x", "body": "y",
        "anchors": [{"from_kind": "outside", "from_label": "  ",
                     "target_kind": "outside", "label": "something"}],
    })
    assert bad_subject.status_code == 400
    assert "subject" in bad_subject.json()["detail"]


def test_a_thing_is_found_at_either_end_of_a_claim(client):
    """Opening "best-first search" must show the claim that named it as the
    object, not only the ones that named it as the subject."""
    client.post("/api/notebook/thoughts", json={
        "title": "where beam search sits",
        "anchors": [{
            "from_kind": "outside", "from_label": "beam search",
            "target_kind": "outside", "label": "best-first search",
            "relation": "instance_of",
        }],
    })

    as_object = client.get("/api/notebook/backlinks",
                           params={"kind": "outside", "label": "best-first search"}).json()
    assert len(as_object["thoughts"]) == 1
    assert as_object["thoughts"][0]["side"] == "object"

    as_subject = client.get("/api/notebook/backlinks",
                            params={"kind": "outside", "label": "beam search"}).json()
    assert len(as_subject["thoughts"]) == 1
    assert as_subject["thoughts"][0]["side"] == "subject"


def test_the_graph_draws_the_claim_between_its_own_ends(client):
    client.post("/api/notebook/thoughts", json={
        "title": "where beam search sits",
        "anchors": [{
            "from_kind": "outside", "from_label": "beam search",
            "target_kind": "outside", "label": "best-first search",
            "relation": "instance_of",
        }],
    })
    g = client.get("/api/notebook/graph").json()
    edge = next(e for e in g["edges"] if e["relation"] == "instance_of")
    assert edge["from"] == "out:beam search"
    assert edge["to"] == "out:best-first search"
    # The note is not an end, but it is still how you get back to the reasoning.
    assert edge["via"].startswith("thg_")


# --------------------------------------------------------------------------
# open questions
# --------------------------------------------------------------------------

def test_a_question_stays_open_until_it_is_answered(client):
    q = client.post("/api/notebook/thoughts", json={
        "title": "Why does UCT need the log term?", "kind": "question", "tags": ["bandits"]}).json()
    assert [t["id"] for t in client.get("/api/notebook/questions").json()["questions"]] == [q["id"]]

    got = client.post(f"/api/notebook/questions/{q['id']}/answer",
                      json={"body": "It falls out of the regret bound.", "confidence": 3}).json()

    assert got["question"]["answered_by"] == got["answer"]["id"]
    assert client.get("/api/notebook/questions").json()["questions"] == []


def test_the_answer_keeps_the_question_as_its_lineage(client):
    """What was worth asking is easier to forget than what turned out to be
    true, so closing a question links to it rather than editing it away."""
    q = client.post("/api/notebook/thoughts",
                    json={"title": "why log?", "kind": "question", "tags": ["bandits"]}).json()
    answer = client.post(f"/api/notebook/questions/{q['id']}/answer",
                         json={"body": "the regret bound"}).json()["answer"]

    full = client.get(f"/api/notebook/thoughts/{answer['id']}").json()
    tie = full["anchors"][0]
    assert tie["relation"] == "answers"
    assert tie["target_kind"] == "thought" and tie["target_id"] == q["id"]
    # And it inherits where the question was filed, so it does not land nowhere.
    assert full["tags"] == ["bandits"]


def test_an_answer_can_be_something_already_written(client):
    q = client.post("/api/notebook/thoughts", json={"title": "q", "kind": "question"}).json()
    prior = client.post("/api/notebook/thoughts", json={"title": "written last week", "body": "x"}).json()
    got = client.post(f"/api/notebook/questions/{q['id']}/answer",
                      json={"thought_id": prior["id"]}).json()
    assert got["answer"]["id"] == prior["id"]


def test_a_question_can_be_reopened(client):
    q = client.post("/api/notebook/thoughts", json={"title": "q", "kind": "question"}).json()
    client.post(f"/api/notebook/questions/{q['id']}/answer", json={"body": "maybe"})
    assert client.get("/api/notebook/questions").json()["total"] == 0
    client.post(f"/api/notebook/questions/{q['id']}/reopen")
    assert client.get("/api/notebook/questions").json()["total"] == 1


def test_only_a_question_can_be_answered(client):
    t = client.post("/api/notebook/thoughts", json={"title": "not a question", "body": "x"}).json()
    r = client.post(f"/api/notebook/questions/{t['id']}/answer", json={"body": "y"})
    assert r.status_code == 400
