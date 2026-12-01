"""⌘F across the workbench: exact, exhaustive, and it says where."""

from __future__ import annotations

import pytest

from backend.services import grep


def test_patterns_mean_what_the_toggles_say():
    assert grep.pattern("a.b").search("axb") is None          # literal by default
    assert grep.pattern("a.b", regex=True).search("axb")
    assert grep.pattern("FooNet").search("foonet")             # case-insensitive by default
    assert grep.pattern("FooNet", case=True).search("foonet") is None
    assert grep.pattern("net", word=True).search("FooNet") is None
    assert grep.pattern("net", word=True).search("a net here")
    with pytest.raises(ValueError):
        grep.pattern("(", regex=True)


def test_a_match_comes_back_with_its_line_and_place(client):
    made = client.post("/api/notebook/thoughts", json={"title": "BarEnv idea",
                                                       "body": "first line\nthe BarEnv reward is sparse\nlast"}).json()
    r = client.get("/api/grep", params={"q": "barenv reward"}).json()
    hit = next(g for g in r["groups"] if g["ref_id"] == made["id"])
    assert hit["kind"] == "thought" and hit["n"] == 1
    line = hit["lines"][0]
    assert line["text"] == "the BarEnv reward is sparse"
    assert line["text"][line["at"]:line["at"] + line["len"]] == "BarEnv reward"
    # Case-sensitive: the lower-case query no longer matches.
    assert not any(g["ref_id"] == made["id"] for g in
                   client.get("/api/grep", params={"q": "barenv reward", "case": True}).json()["groups"])
    assert client.get("/api/grep", params={"q": "(", "regex": True}).status_code == 400
