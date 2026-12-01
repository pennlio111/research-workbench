"""Papers follow your concepts; without the embedding model, concepts group by the papers they share."""

from backend.services import concept_space


def _c(key, marked=(), linked=(), names=()):
    return {"key": key, "name": key, "marks": [], "marked": list(marked), "linked": list(linked), "names": list(names)}


def test_papers_go_where_their_concepts_point_most():
    cs = [_c("a", marked=["p1"]), _c("b", marked=["p1"], names=["p2"]), _c("c", marked=["p2"])]
    groups = [["a", "b"], ["c"]]
    where = concept_space.papers_into(groups, cs)
    assert where == {"p1": 0, "p2": 1}   # p2: marked by c (1.0) beats named by b (0.4)


def test_without_the_model_concepts_join_through_shared_papers(monkeypatch):
    monkeypatch.setattr(concept_space, "embed", lambda texts: None)
    cs = [_c("a", marked=["p1"]), _c("b", linked=["p1"]), _c("c", marked=["p9"])]
    out = concept_space.group(cs)
    assert out["by_meaning"] is False
    assert sorted(map(sorted, out["groups"])) == [["a", "b"], ["c"]]
