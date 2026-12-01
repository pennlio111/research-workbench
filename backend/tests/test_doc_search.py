"""Find-in-paper snippets are the hit's own sentence — not the other column,
not the glyph fragments of the line above."""

from __future__ import annotations

import fitz

from backend.services import pdf


def _two_column_pdf(tmp_path):
    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    # Same baseline, two columns: the band under one hit runs straight into the other.
    page.insert_text((50, 100), "FooNet selects a small set of skills.", fontsize=10)
    page.insert_text((330, 100), "Unrelated words in the right column.", fontsize=10)
    page.insert_text((50, 113), "They are applied in one pass.", fontsize=10)
    path = tmp_path / "two-col.pdf"
    doc.save(str(path))
    return path


def test_snippet_stays_in_its_own_column(tmp_path):
    hits = pdf.search_doc(_two_column_pdf(tmp_path), "a small")
    assert len(hits) == 1
    snip = hits[0]["snippet"]
    assert "FooNet selects a small set of skills." in snip
    assert "right column" not in snip
