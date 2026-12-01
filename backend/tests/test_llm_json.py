"""Reading JSON out of what models actually send."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.services import llm

GOOD = {"kind": "innovation", "skeleton": [{"role": "r", "flow": []}], "key_figure": {"where": "Fig 2"}, "chunks": [{"name": "a"}]}


def test_an_object_closed_a_brace_early_is_read_whole():
    # What DeepSeek sends: the top object shut after `skeleton`, then its next key.
    bad = json.dumps(GOOD).replace('}], "key_figure"', '}]}, "key_figure"')
    with pytest.raises(json.JSONDecodeError):
        json.loads(bad)
    assert llm.extract_json(bad) == GOOD


def test_closed_early_twice():
    bad = json.dumps(GOOD).replace('}], "key_figure"', '}]}, "key_figure"').replace('"}, "chunks"', '"}}, "chunks"')
    assert llm.extract_json(bad) == GOOD


def test_a_formula_does_not_break_it():
    assert llm.extract_json(r'{"say": "loss \sigma(z) and \\log", "n": 1}') == {"say": r"loss \sigma(z) and \log", "n": 1}
    assert llm.extract_json('{"say": "two\nlines"}') == {"say": "two\nlines"}


def test_text_that_looks_like_a_slip_inside_a_string_is_left_alone():
    d = {"a": 'he wrote }, "b": 1 here', "c": "x\\y"}
    assert llm.extract_json(json.dumps(d)) == d
    assert llm.extract_json("Sure:\n```json\n" + json.dumps(d) + "\n```") == d


@pytest.mark.parametrize("bad", ['{"a": 1', '{"a": [1, 2}', '{"a": 1} {"b": 2}', "no object", '{"a": 1}, 5}'])
def test_what_cannot_be_told_for_certain_is_refused(bad):
    with pytest.raises(llm.NotJSON):
        llm.extract_json(bad)


def ask(monkeypatch, *replies):
    said = []

    def chat(msgs, **kw):
        said.append(1)
        return SimpleNamespace(text=replies[len(said) - 1], model="m")

    monkeypatch.setattr(llm, "get_provider", lambda *a, **k: SimpleNamespace(chat=chat))
    return said


def test_an_unreadable_reply_is_asked_for_once_more(monkeypatch):
    said = ask(monkeypatch, "{", '{"ok": 1}')
    assert llm.complete_json("q")[0] == {"ok": 1} and len(said) == 2
    said = ask(monkeypatch, "{", "{", '{"ok": 1}')
    with pytest.raises(llm.NotJSON) as e:
        llm.complete_json("q")
    assert len(said) == 2 and "near" in str(e.value)
