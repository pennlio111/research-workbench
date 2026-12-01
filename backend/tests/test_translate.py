"""The Chinese edition: prose translated in place, everything else left as drawn.

No model is called here: a stand-in translator returns Chinese that keeps (or,
on purpose, loses) the formula tokens, and the tests look at what the written
PDF holds.
"""

from __future__ import annotations

import re
from pathlib import Path

import pymupdf
import pytest

from backend import settings
from backend.models import Paper
from backend.services import translate as T


def _line(page, y: float, pieces: list[tuple[str, str]], size: float = 11, x: float = 72) -> None:
    """One line of mixed fonts: (text, fontname) pieces set side by side."""
    for text, font in pieces:
        page.insert_text((x, y), text, fontname=font, fontsize=size)
        x += pymupdf.get_text_length(text, fontname=font, fontsize=size)


def _paper(path: Path, *, references: bool = False) -> Path:
    doc = pymupdf.open()
    pg = doc.new_page()
    _line(pg, 100, [("We minimise the expected loss over the parameter ", "tiro"), ("a", "symb"),
                    (" for every input", "tiro")])
    _line(pg, 114, [("in the training set, and report the error on held-out data.", "tiro")])
    _line(pg, 160, [("A second paragraph explains the experimental setup in detail.", "tiro")])
    if references:
        _line(pg, 220, [("References", "hebo")], size=14)
        _line(pg, 245, [("[1] A. Author. A paper about something important. In Proc. Venue, 2020.", "tiro")])
        _line(pg, 260, [("[2] B. Writer. Another paper that is cited in the text. Journal, 2021.", "tiro")])
    doc.save(str(path))
    return path


def _stub(drop_tokens: bool = False):
    def tr(items, _again):
        out = {}
        for k, src in items:
            toks = re.findall(r"\{v\d+\}", src)
            zh = "我们在每个输入上最小化期望损失。" if not toks else f"我们对参数 {toks[0]} 最小化期望损失。"
            if "second paragraph" in src:
                zh = "第二段详细说明了实验设置。"
            if drop_tokens:
                zh = re.sub(r"\{v\d+\}", "", zh)
            out[k] = zh
        return out
    return tr


def test_formula_becomes_a_token_and_prose_is_kept(tmp_path):
    passages, style = T.plan(_paper(tmp_path / "p.pdf"))
    first = passages[0]
    assert "{v0}" in first.source
    assert "α" not in first.source and "loss over the parameter" in first.source
    # Two lines of one paragraph read as one sentence.
    assert "for every input in the training set" in first.source
    assert len(first.tokens) == 1
    assert any("second paragraph" in p.source for p in passages)


def test_written_pdf_has_the_chinese_and_the_formula_as_drawn(tmp_path):
    src = _paper(tmp_path / "p.pdf")
    out = T.translate_pdf(src, title="t", translator=_stub(), workers=1)
    assert out["untranslated"] == 0 and out["formulas"] == 1
    text = pymupdf.open(out["path"])[0].get_text()
    assert "最小化期望损失" in text and "第二段" in text
    assert "expected loss" not in text and "second paragraph" not in text
    # The symbol is copied from the original page, not re-typed: the glyph is there.
    assert "α" in text or "a" in text.replace("\n", "")


def test_a_reply_that_loses_a_formula_is_left_in_english(tmp_path):
    src = _paper(tmp_path / "p.pdf")
    out = T.translate_pdf(src, title="t", translator=_stub(drop_tokens=True), workers=1)
    assert out["untranslated"] == 1
    text = pymupdf.open(out["path"])[0].get_text()
    assert "expected loss" in text  # kept as it was, rather than shown without its formula
    assert "第二段" in text


def test_tokens_must_match_exactly():
    assert T._tokens_ok("a {v1} b {v2}", "甲 {v2} 乙 {v1}")
    assert not T._tokens_ok("a {v1} b {v2}", "甲 {v1}")
    assert not T._tokens_ok("a {v1}", "甲 {v1} {v1}")


def test_chinese_and_latin_are_spaced():
    assert T._spaced("在ImageNet上的{v3}结果") == "在 ImageNet 上的 {v3} 结果"
    assert T._spaced("（Ho et al., 2020）") == "（Ho et al., 2020）"


def test_reference_list_is_not_translated(tmp_path):
    passages, _ = T.plan(_paper(tmp_path / "p.pdf", references=True))
    sources = " ".join(p.source for p in passages)
    assert "A. Author" not in sources and "B. Writer" not in sources


# --------------------------------------------------------------------------
# the API
# --------------------------------------------------------------------------


@pytest.fixture()
def with_pdf(client, db, tmp_path) -> str:
    p = Paper(title="A Paper To Translate", authors=["Tester, T."], year=2026)
    db.add(p)
    db.commit()
    dest = settings.paper_dir(p.id) / "paper.pdf"
    _paper(dest)
    p.pdf_path = str(dest.relative_to(settings.files_dir()))
    db.commit()
    return p.id


def test_state_before_and_after(client, with_pdf):
    r = client.get(f"/api/papers/{with_pdf}/translation").json()
    assert r["state"] == "none" and r["has_pdf"] and not r["ready"]
    assert client.get(f"/api/papers/{with_pdf}/pdf/zh").status_code == 404

    src = settings.paper_dir(with_pdf) / "paper.pdf"
    T.translate_pdf(src, title="t", translator=_stub(), workers=1)
    r = client.get(f"/api/papers/{with_pdf}/translation").json()
    assert r["state"] == "ready" and not r["stale"]
    got = client.get(f"/api/papers/{with_pdf}/pdf/zh")
    assert got.status_code == 200 and got.content.startswith(b"%PDF")
    assert got.headers["content-disposition"].startswith("inline")


def test_translate_needs_a_pdf(client, paper):
    r = client.post(f"/api/papers/{paper}/translate", json={})
    assert r.status_code == 400


def test_a_formula_may_cross_a_page_break_with_its_sentence(tmp_path):
    """"…the guidance strength w on our | 64x64 model…": Chinese puts w after
    the break. The pair together keeps every formula, so both are used, and w
    is copied from the page it was on."""
    doc = pymupdf.open()
    for i, (head, sym, tail) in enumerate([("We sweep the guidance strength ", "w", " on our"),
                                           ("large model and report the results in full detail", "", "")]):
        pg = doc.new_page()
        _line(pg, 100, [(head, "tiro")] + ([(sym, "symb"), (tail, "tiro")] if sym else []))
    src = tmp_path / "p.pdf"
    doc.save(str(src))

    def tr(items, _again):
        out = {}
        for k, s in items:
            out[k] = "我们在我们的" if "{v0}" in s else "大模型上扫描引导强度 {v0}，并完整报告结果。"
        return out

    out = T.translate_pdf(src, title="t", translator=tr, workers=1)
    assert out["untranslated"] == 0
    got = pymupdf.open(out["path"])
    assert "扫描引导强度" in got[1].get_text()
    assert "sweep" not in got[0].get_text()


def test_the_chinese_edition_reads_like_the_paper_with_marks_of_its_own(client, with_pdf):
    src = settings.paper_dir(with_pdf) / "paper.pdf"
    assert client.get(f"/api/papers/{with_pdf}/doc?ed=zh").status_code == 404  # not made yet
    T.translate_pdf(src, title="t", translator=_stub(), workers=1)

    doc = client.get(f"/api/papers/{with_pdf}/doc?ed=zh").json()
    assert doc["page_count"] == 1
    assert client.get(f"/api/papers/{with_pdf}/pdf?ed=zh").content.startswith(b"%PDF")
    hits = client.get(f"/api/papers/{with_pdf}/search", params={"q": "第二段", "ed": "zh"}).json()
    assert hits["count"] == 1
    assert client.get(f"/api/papers/{with_pdf}/search", params={"q": "第二段"}).json()["count"] == 0
    words = client.get(f"/api/papers/{with_pdf}/words/0?ed=zh").json()["words"]
    assert any("第二段" in w["t"] for w in words)
    assert client.get(f"/api/papers/{with_pdf}/doc?ed=fr").status_code == 400

    mark = {"page": 0, "rects": [{"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.02}], "color": "yellow"}
    client.post(f"/api/papers/{with_pdf}/annotations", json={**mark, "quote": "英文"}).raise_for_status()
    made = client.post(f"/api/papers/{with_pdf}/annotations", json={**mark, "quote": "第二段", "edition": "zh"}).json()
    assert made["edition"] == "zh"
    zh = client.get(f"/api/papers/{with_pdf}/annotations?ed=zh").json()
    en = client.get(f"/api/papers/{with_pdf}/annotations").json()
    assert [m["quote"] for m in zh] == ["第二段"] and [m["quote"] for m in en] == ["英文"]
