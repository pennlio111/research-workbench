"""Links in a question are read before the model answers — the open web only,
and a long file reduced to the parts the question is about."""

from __future__ import annotations

from backend.services import webread


def test_links_are_found_and_trailing_punctuation_dropped():
    q = "see https://github.com/a/b, and (https://example.org/x.html). how large is the MLP?"
    assert webread.urls_in(q) == ["https://github.com/a/b", "https://example.org/x.html"]


def test_local_addresses_are_never_fetched():
    for u in ["http://127.0.0.1:8420/api/health", "http://localhost/", "http://192.168.1.1/", "file:///etc/passwd"]:
        out = webread.read(u)
        assert out.get("error") == "not a public web address", u


def test_a_long_file_is_cut_to_what_the_question_is_about():
    body = "\n".join(f"x{i} = {i}" for i in range(3000))
    body = body.replace("x1500 = 1500", "self.mlp = nn.Linear(hidden_dim, 256)")
    out = webread.excerpt(body, webread.terms("how large is the MLP"))
    assert "nn.Linear(hidden_dim, 256)" in out and "1501|" in out
    assert len(out) < len(body) / 5


def test_question_terms_widen_to_how_code_spells_them():
    t = webread.terms("how large is the MLP")
    assert "mlp" in t and "linear" in t and "hidden" in t and "how" not in t


def test_a_link_in_the_question_reaches_the_model(client, db, monkeypatch):
    from backend.models import Paper
    from backend.services import guide

    p = Paper(title="Paper with a repo", year=2026)
    db.add(p)
    db.commit()
    pages = [{"url": "https://github.com/a/b", "label": "github.com/a/b", "files": ["model.py"],
              "text": "### model.py\nhidden_dim = 256"}]
    msgs, _ = guide.ask_messages(db, p, [{"role": "user", "content": "https://github.com/a/b mlp size?"}],
                                 web=webread.as_context(pages))
    assert any("[web: https://github.com/a/b]" in m["content"] and "hidden_dim = 256" in m["content"]
               for m in msgs if m["role"] == "system")


def test_search_refuses_a_link_with_a_question_instead_of_inventing_a_paper(client):
    out = client.post("/api/papers/lookup", json={
        "query": "https://github.com/example-org/FooNet check this out how large is the MLP"}).json()
    assert out["results"] == [] and "links in a question are opened" in out["error"]
