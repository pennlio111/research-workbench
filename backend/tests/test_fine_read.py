"""The fine read: compress, then retell — held to shape here.

The guarantees the panel leans on: the story keeps the digest's sections and
pages even when the second pass drifts, and every key concept is in bold where
it first appears, whether or not the model remembered to bold it.
"""

from __future__ import annotations

from backend.db import SessionLocal
from backend.models import Paper
from backend.services import fine_read, llm


def test_each_concept_is_bolded_once_where_it_first_appears():
    secs = [{"text": "FooNet reads the map. Then FooNet acts."},
            {"text": "It beats **BarEnv** baselines, and BarEnv again."},
            {"text": "The foonetwork is not FooNet's cousin."}]
    out = fine_read.embolden(secs, ["FooNet", "BarEnv", "missing term"])
    assert out[0]["text"] == "**FooNet** reads the map. Then FooNet acts."
    assert out[1]["text"] == "It beats **BarEnv** baselines, and BarEnv again."  # already bold: left alone
    assert out[2]["text"] == "The foonetwork is not FooNet's cousin."


def test_two_passes_keep_the_papers_sections_and_pages(client, monkeypatch):
    calls = []

    def fake(prompt, **kw):
        calls.append(kw["system"])
        if len(calls) == 1:
            return ({"concepts": ["FooNet"], "sections": [
                {"heading": "1 Introduction", "level": 1, "page": 1, "paragraphs": ["FooNet is new."]},
                {"heading": "2 Method", "level": 1, "page": 3, "paragraphs": ["It stacks bars."]},
                {"heading": "", "paragraphs": ["no heading, dropped"]},
            ]}, llm.ChatResult(text="", model="m1", provider="p"))
        # The story lost the second section and renamed nothing.
        return ({"sections": [{"heading": "1 Introduction", "level": 1, "text": "Papers need FooNet, because..."}]},
                llm.ChatResult(text="", model="m2", provider="p"))

    monkeypatch.setattr(fine_read.llm, "complete_json", fake)
    monkeypatch.setattr(fine_read.guide, "_body_for", lambda p: "[[page 1]]\nFooNet is new.")
    db = SessionLocal()
    p = Paper(title="A paper about FooNet")
    db.add(p)
    db.commit()
    out = fine_read.generate(db, p)
    assert [s["heading"] for s in out["sections"]] == ["1 Introduction", "2 Method"]
    assert [s["page"] for s in out["sections"]] == [1, 3]
    assert out["sections"][0]["text"] == "Papers need **FooNet**, because..."
    assert out["sections"][1]["text"] == "It stacks bars."  # the digest stands in
    assert out["model"] == "m2" and out["concepts"] == ["FooNet"]
    db.refresh(p)
    assert fine_read.stored(p)["sections"][1]["heading"] == "2 Method"
    db.close()


def test_budgets_keep_background_small_and_fit_cuts_to_them():
    from backend.services import fine_read as fr

    secs = [
        {"heading": "Abstract", "level": 1, "paragraphs": ["a " * 40]},
        {"heading": "2 Related Work", "level": 1, "paragraphs": ["r " * 20]},
        {"heading": "Text optimizers", "level": 2, "paragraphs": ["t " * 60]},
        {"heading": "3 Method", "level": 1, "paragraphs": ["m " * 200]},
        {"heading": "4 Results", "level": 1, "paragraphs": ["x " * 100]},
    ]
    assert fr.is_background(secs) == [True, True, True, False, False]
    b = fr.section_budgets(secs, total=500)
    assert b[2] == 0 and b[0] + b[1] <= 110 and b[3] > b[4] > 0
    long = "One. " + "Two words here. " * 80
    out = fr.fit([{"heading": "3 Method", "level": 1, "text": long}], [20])
    assert len(out[0]["text"].split()) <= 24 and out[0]["text"].startswith("One.")
