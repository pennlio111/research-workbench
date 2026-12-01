"""Links to names a PDF never defines are found in its text."""

import pymupdf

from backend.services.pdf import _DestGuess


def _doc():
    d = pymupdf.open()
    p = d.new_page()
    p.insert_text((72, 100), "4.2 Results on BarEnv")
    p.insert_text((72, 300), "Figure 3: FooNet beats the baseline.")
    r = d.new_page()
    r.insert_text((72, 80), "References")
    r.insert_text((72, 120), "[12] Ann Smith. FooNet: fast ranking.")
    r.insert_text((72, 134), "In Proc. of Things, 2020.")
    r.insert_text((72, 160), "[13] Bob Jones. BarEnv. 2021.")
    return d


def test_numbered_citation_by_link_text():
    g = _DestGuess(_doc())
    page, y, _ = g.find("cite.smith2020foonet", "[12]")
    assert page == 1 and 0.12 < y < 0.2


def test_author_year_with_year_on_next_line():
    g = _DestGuess(_doc())
    assert g.find("cite.smith2020foonet")[0] == 1
    assert g.find("cite.jones2021barenv")[0] == 1
    assert g.find("cite.nobody1999x") is None


def test_figures_and_sections():
    g = _DestGuess(_doc())
    assert g.find("figure.caption.7", "3")[0] == 0
    assert g.find("figure.caption.7") is None  # a counter, not the figure's number
    assert g.find("subsection.4.2", "4.2)")[0] == 0
    assert g.find("appendix.D", "D") is None
