"""✦ tighten on point-by-point notes keeps the points and their signs."""

from types import SimpleNamespace

from backend.api import marks


def test_keep_lines_restores_signs_and_blanks():
    before = "+ Find a enginering way to\n\n- too costly , not clear\n= ok i guess"
    after = "Find an engineering way to\n- Too costly and unclear\n* So-so result"
    assert marks.keep_lines(before, after) == (
        "+ Find an engineering way to\n\n- Too costly and unclear\n= So-so result")


def test_keep_lines_leaves_a_reshaped_rewrite_alone():
    assert marks.keep_lines("+ a\n- b", "merged a and b") == "merged a and b"


def test_endpoint_keeps_shape_and_links(client, monkeypatch):
    link = "[@FooNet](#/paper/pap_x)"
    monkeypatch.setattr(marks, "complete", lambda *a, **k: SimpleNamespace(
        text="+ FooNet is fast\n- Costly", model="fake"))
    r = client.post("/api/tighten", json={"text": f"+ {link} is fast i think\n- it costs alot"})
    assert r.status_code == 200
    body = r.json()["text"]
    assert body.startswith("+ FooNet is fast\n- Costly") and link in body
