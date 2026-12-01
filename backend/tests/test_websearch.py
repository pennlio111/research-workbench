"""Search by description: DeepSeek's web search, a model's guess, the indexes."""

from backend.services import lookup, metadata, websearch


def test_query_keeps_to_the_api_limit():
    q = websearch._query("word " * 80, websearch.SITES[1])
    assert len(q) <= websearch.MAX_QUERY and q.endswith(websearch.SITES[1])


def test_refs_from_any_arxiv_host_and_paper_sites():
    refs = websearch.refs_of([
        {"url": "https://export.arxiv.org/pdf/2101.00001#3"},
        {"url": "https://ar5iv.labs.arxiv.org/html/2101.00001"},   # same paper, once
        {"url": "https://openreview.net/pdf?id=AbC-12#1"},
        {"url": "https://aclanthology.org/2025.acl-long.7/"},
        {"url": "https://example.com/blog"},
    ])
    assert refs == ["2101.00001", "https://openreview.net/forum?id=AbC-12",
                    "https://aclanthology.org/2025.acl-long.7"]


def test_find_batches_arxiv_and_keeps_search_order(monkeypatch):
    monkeypatch.setattr(websearch, "search_web", lambda t, count=12: [
        {"url": "https://arxiv.org/abs/2101.00002"}, {"url": "https://arxiv.org/abs/2101.00001"}])
    calls = []

    def oa(ids):
        calls.append(ids)
        return {"2101.00001": {"title": "Older Thing", "arxiv_id": "2101.00001", "year": 2021}}

    monkeypatch.setattr(metadata, "openalex_by_arxiv", oa)
    monkeypatch.setattr(metadata, "from_arxiv_many", lambda ids: [
        {"title": "Newer Thing", "arxiv_id": f"{i}v1", "year": 2021} for i in ids])
    got = websearch.find("a thing")
    assert [h["title"] for h in got] == ["Newer Thing", "Older Thing"]
    assert all(h["via"] == "web" for h in got) and len(calls) == 1


def test_guess_keeps_only_names_the_index_confirms(monkeypatch):
    from backend.services import llm

    monkeypatch.setattr(llm, "complete_json", lambda *a, **k: (
        {"papers": [{"title": "Sparse Widgets at Scale"}, {"title": "A Paper That Does Not Exist"}]}, None))
    monkeypatch.setattr(metadata, "search_openalex", lambda q, n=3: [
        {"title": "Sparse Widgets at Scale", "year": 2020}] if "Widgets" in q else [
        {"title": "Something else entirely", "year": 2019}])
    got = websearch.guess("widgets, but sparse")
    assert [h["title"] for h in got] == ["Sparse Widgets at Scale"] and got[0]["via"] == "ai"


def test_described_search_orders_close_title_then_ai_then_web(monkeypatch):
    monkeypatch.setattr(lookup, "_search_indexes", lambda q: (
        [{"title": "Loose Match"}, {"title": "Sparse Widgets"}], ""))
    monkeypatch.setattr(websearch, "find", lambda q: [{"title": "Web Find", "via": "web"}])
    monkeypatch.setattr(websearch, "guess", lambda q: [{"title": "Model Pick", "via": "ai"}])
    hits, note = lookup._search_described("Sparse Widgets")
    assert [h["title"] for h in hits] == ["Sparse Widgets", "Model Pick", "Web Find", "Loose Match"]
    assert note == ""


def test_described_search_says_when_the_web_was_skipped(monkeypatch):
    monkeypatch.setattr(lookup, "_search_indexes", lambda q: ([], ""))
    monkeypatch.setattr(websearch, "guess", lambda q: [])

    def down(q):
        raise websearch.SearchUnavailable("DeepSeek search: 402 Insufficient Balance")

    monkeypatch.setattr(websearch, "find", down)
    hits, note = lookup._search_described("anything")
    assert hits == [] and "402" in note
