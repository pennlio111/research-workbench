"""PDF handling: text extraction, page rendering, reference harvesting."""

from __future__ import annotations

import json

import os
import re
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

try:
    import pymupdf as fitz
except ImportError:  # pragma: no cover - surfaced as a clear API error instead
    fitz = None


class PDFUnavailable(RuntimeError):
    pass


def _require():
    if fitz is None:
        raise PDFUnavailable("PyMuPDF is not installed — run `make setup` in research-workbench/")


def open_doc(path: str | Path):
    _require()
    return fitz.open(str(path))


def info(path: str | Path) -> dict[str, Any]:
    with open_doc(path) as doc:
        meta = doc.metadata or {}
        sizes = []
        for i in range(min(doc.page_count, 3)):
            r = doc[i].rect
            sizes.append({"w": r.width, "h": r.height})
        return {
            "page_count": doc.page_count,
            "title": (meta.get("title") or "").strip(),
            "author": (meta.get("author") or "").strip(),
            "page_sizes": sizes,
        }


def page_sizes(path: str | Path) -> list[dict[str, float]]:
    with open_doc(path) as doc:
        return [{"w": p.rect.width, "h": p.rect.height} for p in doc]


def extract_text(path: str | Path, max_pages: int = 0) -> tuple[str, list[str]]:
    """Return (fulltext, per-page text)."""
    with open_doc(path) as doc:
        n = doc.page_count if max_pages <= 0 else min(doc.page_count, max_pages)
        pages = [doc[i].get_text("text") for i in range(n)]
    return "\n\n".join(pages), pages


def render_page(path: str | Path, page: int, scale: float = 2.0,
                clip: dict[str, float] | None = None) -> bytes:
    """A page as a PNG — or, with a page-normalised `clip`, just that region of it."""
    with open_doc(path) as doc:
        if page < 0 or page >= doc.page_count:
            raise IndexError(f"page {page} out of range (0..{doc.page_count - 1})")
        pg = doc[page]
        area = None
        if clip:
            W, H = pg.rect.width, pg.rect.height
            area = fitz.Rect(clip["x"] * W, clip["y"] * H,
                             (clip["x"] + clip["w"]) * W, (clip["y"] + clip["h"]) * H) & pg.rect
        pix = pg.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False, clip=area)
        return pix.tobytes("png")


def page_words(path: str | Path, page: int) -> list[dict[str, Any]]:
    """Word boxes normalised to the page, for building the selection layer."""
    with open_doc(path) as doc:
        if page < 0 or page >= doc.page_count:
            raise IndexError(f"page {page} out of range")
        p = doc[page]
        W, H = p.rect.width or 1.0, p.rect.height or 1.0
        out = []
        for x0, y0, x1, y1, word, block, line, wno in p.get_text("words"):
            out.append({
                "x": x0 / W, "y": y0 / H,
                "w": (x1 - x0) / W, "h": (y1 - y0) / H,
                "t": word, "b": block, "l": line, "n": wno,
            })
        return out


def _tok(t: str) -> str:
    return re.sub(r"[^0-9a-z%]+", "", t.lower())


def locate_phrase(path: str | Path, quote: str, *, pages: tuple[int, ...] = (0, 1),
                  min_tokens: int = 3) -> dict[str, Any] | None:
    """Find a quoted phrase word by word and return one rect per line it covers.

    For highlighting the words themselves — `locate_quote` answers with the
    whole paragraph, which is right for a beacon and wrong for "these six words
    are the claim". Matched on normalised words rather than raw text so a line
    break, a hyphenated word split across lines, or a ligature does not lose
    the phrase. When the whole quote is not there, the longest run of it that
    is (at least `min_tokens` words and most of the quote) is taken.
    """
    want = [w for w in (_tok(x) for x in (quote or "").split()) if w]
    if len(want) < min_tokens:
        return None
    with open_doc(path) as doc:
        best: tuple[int, int, list] | None = None  # (length, page, boxes)
        for pno in pages:
            if pno >= doc.page_count:
                continue
            pg = doc[pno]
            W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
            words = pg.get_text("words")
            toks: list[tuple[str, list[tuple]]] = []
            i = 0
            while i < len(words):
                x0, y0, x1, y1, w, b, ln, _n = words[i]
                box = [(x0, y0, x1, y1, b, ln)]
                # "evolu-" at a line end and "tion" on the next are one word.
                if w.endswith("-") and i + 1 < len(words) and words[i + 1][6] != ln:
                    nx = words[i + 1]
                    w = w[:-1] + nx[4]
                    box.append((nx[0], nx[1], nx[2], nx[3], nx[5], nx[6]))
                    i += 1
                t = _tok(w)
                if t:
                    toks.append((t, box))
                i += 1
            for s in range(len(toks)):
                k = 0
                while k < len(want) and s + k < len(toks) and toks[s + k][0] == want[k]:
                    k += 1
                if k and (best is None or k > best[0]):
                    best = (k, pno, [bx for _t, bxs in toks[s:s + k] for bx in bxs], W, H)
                if k == len(want):
                    break
            if best and best[0] == len(want):
                break
        if not best or best[0] < max(min_tokens, int(0.6 * len(want))):
            return None
        k, pno, boxes, W, H = best
        lines: dict[tuple, list] = {}
        for x0, y0, x1, y1, b, ln in boxes:
            lines.setdefault((b, ln), []).append((x0, y0, x1, y1))
        rects = []
        for parts in lines.values():
            x0 = min(p[0] for p in parts); y0 = min(p[1] for p in parts)
            x1 = max(p[2] for p in parts); y1 = max(p[3] for p in parts)
            rects.append({"x": x0 / W, "y": y0 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H})
        rects.sort(key=lambda r: (round(r["y"], 3), r["x"]))
        return {"page": pno, "rects": rects, "matched": k, "of": len(want)}


def outline(path: str | Path) -> list[dict[str, Any]]:
    with open_doc(path) as doc:
        return [{"level": lvl, "title": title, "page": max(0, pg - 1)} for lvl, title, pg in doc.get_toc()]


# --------------------------------------------------------------------------
# section structure
# --------------------------------------------------------------------------

# A paper's own sections are the order its argument is made in. Knowing where
# they start is what lets a machine-placed map be checked against the paper:
# the method is *established* in the method section, whatever the abstract
# announced on page one.

# Headings a paper may write without a number. Matched on the opening words, so
# "4 Experiments and Results" and "Experimental Setup" both land.
_HEAD_WORDS = (
    "abstract", "introduction", "background", "related work", "prior work",
    "preliminaries", "notation", "problem statement", "problem formulation",
    "problem setting", "motivation", "overview",
    "method", "methods", "methodology", "approach", "our approach", "our method",
    "model", "architecture", "framework", "algorithm", "training", "implementation",
    "experiment", "experiments", "experimental setup", "experimental results",
    "setup", "evaluation", "results", "analysis", "ablation", "ablations",
    "ablation study", "discussion", "limitations", "broader impact",
    "conclusion", "conclusions", "future work", "acknowledgment", "acknowledgement",
    "references", "bibliography", "appendix", "supplementary",
    # The sections a venue requires, which a paper writes unnumbered at the end
    # and which carry exactly the concessions a reader is looking for.
    "ethics", "ethics statement", "impact statement", "broader impacts",
    "reproducibility", "reproducibility statement", "author contributions",
    "data availability", "code availability",
)

# Numbered headings, including the glued form ("1.Introduction") that many PDFs
# produce once the space glyphs are dropped. The title must begin with a
# letter, which is what keeps "0.01 to warm up the training" and "7.54 (7.72)"
# out — a numbered line whose remainder is more arithmetic is not a section.
_BARE_NUM = re.compile(r"^(?:\d{1,2}(?:\.\d{1,2}){0,2}|[IVX]{1,5})\.?$")
_HEAD_NUM = re.compile(r"^(\d{1,2}(?:\.\d{1,2}){0,2})\.?\s*([A-Za-z]\S*.*)$")
_ROMAN = re.compile(r"^([IVX]{1,5})\.\s*([A-Za-z]\S*.*)$")
# Appendices are lettered where the body is numbered — "C. Prompts", "S2 Further
# Information". Read as unnumbered they are thrown out by the consistency rule
# below, which is how a paper's whole appendix disappears from its own outline.
_APPENDIX_NUM = re.compile(r"^([A-Z]|S\d{1,2})(?:\.\s*|\s+)([A-Z]\S*.*)$")


# Captions are set like headings, stand alone above or below their block, and
# are often the largest thing on the page — every signal a heading has. The word
# they open with is the only thing that separates them, so it is checked first.
_CAPTION = re.compile(
    r"^(?:fig(?:ure|s?\.)?|table|algorithm|alg\.|listing|eq(?:uation|\.)?|exhibit)\s*\d",
    re.I,
)

# The same names with every space and stop taken out. PDFs that set headings in
# small caps routinely lose the spaces between spans, and "PROBLEMSTATEMENT" has
# to be recognised as readily as "Problem Statement".
_HEAD_SQUASHED = tuple({re.sub(r"[^a-z0-9]", "", w) for w in _HEAD_WORDS})


# A bold lead-in opens a paragraph with the same words a heading uses —
# "Evaluation metrics. Because forecasting is un-", "Results are presented in
# Table 7" — and then keeps going. What gives it away is that it is a sentence:
# it runs to a full stop and carries on, breaks across the line, or ends on the
# kind of word no title ends on.
_RUNS_ON = re.compile(r"[.;] +\S")
_HANGING = {"in", "on", "of", "the", "a", "an", "to", "for", "and", "with", "by",
            "from", "as", "is", "are", "we", "that", "which", "at", "into", "our"}


def _named_head(text: str) -> bool:
    """Is this one of the names papers actually give their sections?"""
    t = " ".join((text or "").split())
    if len(t.split()) > 8 or len(t) > 60 or _CAPTION.match(t):
        return False
    if _RUNS_ON.search(t) or t.endswith("-") or t.split()[-1].lower() in _HANGING:
        return False
    low = t.lower().strip(" .:")
    if any(low == w or low.startswith(w + " ") or low.startswith(w + ":") for w in _HEAD_WORDS):
        return True
    # The squashed forms are matched whole and never as a prefix: without the
    # spaces there is nothing to say where the first word ends, so "algorithmic"
    # would pass as "algorithm" and "models" as "model".
    return re.sub(r"[^a-z0-9]", "", low) in _HEAD_SQUASHED


def _head_kind(text: str) -> tuple[str, str, int] | None:
    """(number, title, level) when a line reads as a heading, else None."""
    t = " ".join((text or "").split())
    if not (2 <= len(t) <= 90) or t.endswith((",", ";")):
        return None
    if _CAPTION.match(t):
        return None
    m = _HEAD_NUM.match(t) or _ROMAN.match(t) or _APPENDIX_NUM.match(t)
    if m:
        num, rest = m.group(1), m.group(2).strip(" .")
        # A heading's title is short, names something, and does not run to a
        # full stop; a sentence that opens with a number does the opposite, and
        # a table cell ("1.3 B") names nothing.
        if len(rest) > 64 or len(rest.split()) > 11 or rest.endswith("."):
            return None
        if not any(len(w) >= 3 and w.isalpha() for w in re.split(r"\W+", rest)):
            return None
        return num, rest, num.count(".") + 1
    if _named_head(t):
        return "", t.strip(" .:"), 1
    return None


def _numbering_ok(num: str, last_top: int) -> bool:
    """Does this number continue the paper's own sequence?

    Sections count up, and they count up from the front. Numbered lines that do
    not — a step list in an appendix restarting at 1, a learning rate opening a
    sentence — are the bulk of what a pattern match on "digits then words"
    otherwise drags in.
    """
    head = num.split(".")[0]
    if not head.isdigit():  # roman numerals: judged on typesetting alone
        return True
    top = int(head)
    if not 1 <= top <= 40:
        return False
    if last_top == 0:
        return top <= 3
    return last_top <= top <= last_top + 2


def _span_text(spans: list[dict[str, Any]]) -> str:
    """The words of a line, with the spaces the PDF dropped put back.

    A heading set in small caps is emitted as several spans, and the space
    between two of them frequently has no glyph of its own — join them naively
    and "PROBLEM STATEMENT" comes out as "PROBLEMSTATEMENT", which no longer
    matches anything and reads as noise wherever it is shown. The gap between
    the boxes is the evidence the glyph is missing.
    """
    out: list[str] = []
    prev: dict[str, Any] | None = None
    for sp in spans:
        if prev is not None:
            gap = sp["bbox"][0] - prev["bbox"][2]
            if gap > 0.2 * max(sp.get("size", 10), 1) and not sp["text"].startswith(" ") \
                    and not out[-1].endswith(" "):
                out.append(" ")
        out.append(sp["text"])
        prev = sp
    return " ".join("".join(out).split())


# An affiliation or footnote marker: set small, raised, and glued to the front
# of the words it marks. Read as text it is indistinguishable from a section
# number — "1UC Berkeley" is exactly the shape of "1 Introduction" — and taking
# six of them for sections one to six on the title page is enough to push every
# real section of the paper out of sequence.
_SUP_MARK = re.compile(r"^\d{1,2}(?:\s*,\s*\d{1,2})*$")


def sections(path: str | Path, max_lines: int = 60) -> list[dict[str, Any]]:
    """Where each section of the paper begins, in document order.

    Two signals, and both are needed: a line *reads* like a heading (numbered,
    or one of the names papers actually use) and it is *set* like one (bolder or
    larger than the body). Either alone is noisy — "3.4 times faster" opens a
    sentence, and a bold lead-in opens a paragraph.

    Anything repeated across pages is a running header, not a section.
    """
    lines: list[dict[str, Any]] = []
    weight: dict[float, int] = {}
    with open_doc(path) as doc:
        for i in range(doc.page_count):
            pg = doc[i]
            W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
            for block in pg.get_text("dict").get("blocks", []):
                if block.get("type") != 0:
                    continue
                raw = block.get("lines", [])
                skip = -1
                for li, line in enumerate(raw):
                    if li == skip:
                        continue
                    # Rotated text is furniture — the arXiv stamp down the
                    # margin of page one is set larger than any real heading.
                    if abs(line.get("dir", (1, 0))[1]) > 0.01:
                        continue
                    spans = [sp for sp in line.get("spans", []) if sp.get("text", "").strip()]
                    if not spans:
                        continue
                    text = _span_text(spans)
                    # Conference templates set the section number in its own
                    # line, hanging in the margin beside the title. Read line by
                    # line that is a bare "3" followed by an unnumbered title,
                    # and both halves fail every test a heading has to pass.
                    if _BARE_NUM.match(text) and li + 1 < len(raw):
                        nxt = [sp for sp in raw[li + 1].get("spans", []) if sp.get("text", "").strip()]
                        if nxt:
                            text = text.rstrip(".") + " " + _span_text(nxt)
                            spans = spans + nxt
                            skip = li + 1
                    size = round(max(sp.get("size", 0) for sp in spans), 1)
                    # A number set smaller than the words after it is raised
                    # above the line, not numbering it.
                    if spans[0].get("size", 0) < size - 0.5 and _SUP_MARK.match(spans[0]["text"].strip()):
                        text = re.sub(r"^\d{1,2}(?:\s*,\s*\d{1,2})*\s*", "", text)
                    weight[size] = weight.get(size, 0) + len(text)
                    x0, y0, x1, y1 = line["bbox"]
                    lines.append({
                        "page": i, "y": y0 / H, "x": x0 / W, "text": text, "size": size,
                        "first": li == 0,
                        # bit 4 of the span flags is the synthetic/actual bold bit;
                        # the font name carries it for the fonts that do not set it.
                        "bold": any(sp.get("flags", 0) & 16 or "bold" in str(sp.get("font", "")).lower()
                                    for sp in spans),
                    })
    if not lines:
        return []

    body_size = max(weight.items(), key=lambda kv: kv[1])[0]
    seen_text: dict[str, int] = {}
    for ln in lines:
        seen_text[ln["text"].lower()] = seen_text.get(ln["text"].lower(), 0) + 1

    out: list[dict[str, Any]] = []
    last_top = 0
    for ln in lines:
        if ln["y"] < 0.04 or ln["y"] > 0.95:  # running head or folio
            continue
        if seen_text[ln["text"].lower()] > 2:  # repeated on every page
            continue
        # Bibliography lines are set like nothing else in the paper and
        # occasionally pass every other test; a URL or an arXiv id in a line is
        # proof it is a reference and not a heading.
        low_text = ln["text"].lower()
        if "http" in low_text or "arxiv" in low_text or low_text.startswith("doi:"):
            continue
        if ln["size"] < body_size - 0.6:  # figure furniture and footnotes
            continue
        set_apart = ln["bold"] or ln["size"] >= body_size + 0.4 or ln["text"].isupper()
        kind = _head_kind(ln["text"])
        if kind is None:
            # Nothing in the wording says heading — but a short line set well
            # above the body face, alone at the top of its block, is one anyway.
            # This is how unnumbered section titles ("Model Architecture") get
            # found in the templates that do not number them.
            big = ln["size"] >= body_size + 1.0 or (ln["bold"] and ln["size"] >= body_size + 0.3)
            t = ln["text"]
            # Never on the first page: everything set large there is the title,
            # the authors and their affiliations, and the sections that do start
            # on page one are the ones that carry recognisable names anyway.
            if not (big and ln["first"] and ln["page"] > 0 and not t.endswith((".", ",", ";"))
                    and 2 <= len(t.split()) <= 9) or _CAPTION.match(t):
                continue
            kind = ("", t.strip(" .:"), 1)
        num, title, level = kind
        # A heading is allowed to be set in the body face — many two-column
        # templates do exactly that — but then it has to at least stand at the
        # head of its own block, which is where a section title sits and a
        # sentence continuing a paragraph does not.
        if not set_apart and not ln["first"]:
            continue
        if num and not _numbering_ok(num, last_top):
            continue
        if out and out[-1]["title"].lower() == title.lower() and out[-1]["page"] == ln["page"]:
            continue
        if num and num.split(".")[0].isdigit():
            last_top = int(num.split(".")[0])
        out.append({"number": num, "title": title, "level": level,
                    "page": ln["page"], "y": round(ln["y"], 4)})
        if len(out) >= max_lines:
            break
    return _drop_contents_page(_one_style(out))


def _one_style(secs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A paper is consistent about how it names its own sections.

    Where it numbers them, an unnumbered line is a section only if it carries
    one of the names that never take a number — the abstract, the references,
    the appendix. Everything else set like a heading in such a paper is
    something else wearing the typography: the title of a boxed prompt, a
    bolded lead-in, an author line in the bibliography. Left in, each one
    becomes the heading every mark after it is filed under.
    """
    if sum(1 for s in secs if s["number"]) < 3:
        return secs
    return [s for s in secs if s["number"] or _named_head(s["title"])]


def _drop_contents_page(secs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A page that is nothing but section titles is a table of contents.

    Left in, it is worse than a miss: every beacon on the following pages gets
    filed under whichever heading the contents page listed last.
    """
    per_page: dict[int, int] = {}
    for sec in secs:
        per_page[sec["page"]] = per_page.get(sec["page"], 0) + 1
    listing = {pg for pg, n in per_page.items() if n >= 5}
    return [s for s in secs if s["page"] not in listing] if listing else secs


def section_at(secs: list[dict[str, Any]], page: int, y: float) -> int:
    """Index of the section a point on the page falls inside; -1 before the first."""
    found = -1
    for i, sec in enumerate(secs):
        if (sec["page"], sec["y"]) <= (page, y):
            found = i
        else:
            break
    return found


# --------------------------------------------------------------------------
# in-document search
# --------------------------------------------------------------------------

def _snippet(page, rect, needle: str, width: int = 150, words: list | None = None) -> str:
    """The sentence a hit sits in, from the words of its own line.

    It used to clip the page to the hit's horizontal band and take whatever
    text fell in it. On a two-column paper that band crosses the other column
    ("…a small set ofi No"), and on many PDFs it catches the descenders of the
    line above as stray glyphs ("p y g p y a small set…"). The PDF already
    knows which words make up which line of which block, so the snippet is
    built from that: the hit's own line, in its own column, with the line
    before or after it when one line is too short to read on its own.
    """
    words = words if words is not None else page.get_text("words")
    # (x0, y0, x1, y1, text, block, line, word)
    on = [w for w in words if fitz.Rect(w[:4]).intersects(rect)]
    if not on:
        return needle
    block, line = on[0][5], on[0][6]
    hit_h = rect.y1 - rect.y0

    def line_text(b: int, ln: int) -> str:
        ws = [w for w in words if w[5] == b and w[6] == ln
              # Glyph fragments are far smaller than the text they sit beside.
              and (w[3] - w[1]) > hit_h * 0.5]
        return " ".join(w[4] for w in sorted(ws, key=lambda w: w[7]))

    def bbox(b: int, ln: int) -> fitz.Rect:
        r = fitz.Rect()
        for w in words:
            if w[5] == b and w[6] == ln:
                r |= fitz.Rect(w[:4])
        return r

    text = line_text(block, line)
    if len(text) < width * 0.6:
        # Context is the line directly above or below *in the same column*:
        # a line in the same block can still be the other column's, sitting at
        # the same height, and a short line must not borrow from it.
        here = bbox(block, line)
        lh = max(here.height, 1.0)

        def neighbour(above: bool) -> str:
            best, gap = None, None
            for ln in {w[6] for w in words if w[5] == block} - {line}:
                r = bbox(block, ln)
                dy = here.y0 - r.y1 if above else r.y0 - here.y1
                overlaps = min(r.x1, here.x1) - max(r.x0, here.x0) > 0
                if overlaps and -0.5 * lh <= dy <= 1.5 * lh and (gap is None or dy < gap):
                    best, gap = ln, dy
            return line_text(block, best) if best is not None else ""

        text = " ".join(x for x in (neighbour(True), text, neighbour(False)) if x)
    text = " ".join(text.split()).replace("- ", "-") if text else needle
    if len(text) <= width:
        return text
    lo = text.lower().find(needle.lower())
    if lo < 0:
        return text[:width] + "\u2026"
    start = max(0, lo - (width - len(needle)) // 2)
    out = text[start : start + width]
    return ("\u2026" if start > 0 else "") + out + ("\u2026" if start + width < len(text) else "")


def search_doc(path: str | Path, needle: str, limit: int = 400) -> list[dict[str, Any]]:
    """Every occurrence of `needle`, with page-normalised rects and context.

    Hyphenated line breaks are joined before matching, so searching "gradient"
    still finds a word the typesetter split as "gra-\ndient".
    """
    needle = needle.strip()
    if len(needle) < 2:
        return []
    flags = getattr(fitz, "TEXT_DEHYPHENATE", 0)
    out: list[dict[str, Any]] = []
    with open_doc(path) as doc:
        for pno in range(doc.page_count):
            if len(out) >= limit:
                break
            page = doc[pno]
            try:
                rects = page.search_for(needle, flags=flags) or []
            except TypeError:  # older PyMuPDF without the flags kwarg
                rects = page.search_for(needle) or []
            if not rects:
                continue
            W, H = page.rect.width or 1.0, page.rect.height or 1.0
            words = page.get_text("words")  # once per page, not once per hit
            for r in rects:
                if len(out) >= limit:
                    break
                out.append({
                    "page": pno,
                    "rect": {"x": r.x0 / W, "y": r.y0 / H,
                             "w": (r.x1 - r.x0) / W, "h": (r.y1 - r.y0) / H},
                    "snippet": _snippet(page, r, needle, words=words),
                })
    return out


# --------------------------------------------------------------------------
# reading a paper's own front matter
# --------------------------------------------------------------------------

_STAMP = re.compile(r"^\s*(arxiv:|doi:|preprint|under review|submitted to|published as|workshop|"
                    r"proceedings of|copyright|\d{1,2}(st|nd|rd|th)\s)", re.I)
_HAS_CLASS = re.compile(r"\[(cs|stat|math|eess|q-bio|physics)\.", re.I)
_DOI_IN_TEXT = re.compile(r"\b(10\.\d{4,9}/[-._;()/:a-zA-Z0-9]+?)(?=[\s,;)\]]|$)")
_ARXIV_IN_TEXT = re.compile(r"arxiv[:\s]*([0-9]{4}\.[0-9]{4,5})(?:v\d+)?", re.I)
_EMAIL = re.compile(r"[\w.\-+]+@[\w.\-]+")
_AFFIL = re.compile(r"\b(universit|institut|laborator|college|school|department|research|inc\.|llc|"
                    r"corp|gmbh|academy|centre|center|hospital|google|microsoft|meta|openai|deepmind)\b", re.I)


def _open(source: str | Path | bytes):
    _require()
    if isinstance(source, bytes):
        return fitz.open(stream=source, filetype="pdf")
    return fitz.open(str(source))


def front_matter(source: str | Path | bytes) -> dict[str, Any]:
    """Guess a paper's title, authors and identifiers from the PDF itself.

    For a PDF with no landing page there is nowhere else to look, and the file
    already says what it is — in its typography. The title is the largest run of
    horizontal text near the top: papers are set that way almost without
    exception, and font size survives the layout differences that defeat
    position-only rules.

    Deliberately not trusted on its own. The title it finds is a *query*: the
    caller looks it up in the open catalogues and takes the authoritative record
    when one matches, falling back to this only when nothing does.
    """
    with _open(source) as doc:
        if doc.page_count == 0:
            return {"title": "", "authors": [], "doi": "", "arxiv_id": "", "first_page": ""}

        page = doc[0]
        H = page.rect.height or 1.0
        lines: list[dict[str, Any]] = []
        for block in page.get_text("dict").get("blocks", []):
            if block.get("type") != 0:
                continue  # an image
            for line in block.get("lines", []):
                # Skip rotated text: that is the arXiv stamp down the margin,
                # which is often the largest thing on the page.
                direction = line.get("dir", (1.0, 0.0))
                if abs(direction[0]) < 0.99:
                    continue
                spans = line.get("spans", [])
                text = "".join(sp.get("text", "") for sp in spans).strip()
                if not text or not spans:
                    continue
                lines.append({
                    "text": " ".join(text.split()),
                    "size": round(max(sp.get("size", 0.0) for sp in spans), 1),
                    "y": line["bbox"][1] / H,
                })
        lines.sort(key=lambda ln: ln["y"])

        head = [ln for ln in lines if ln["y"] < 0.55]
        title, title_end = _pick_title(head)
        authors = _pick_authors(head, title_end)

        text = "\n".join(doc[i].get_text("text") for i in range(min(doc.page_count, 2)))
        embedded = (doc.metadata or {}).get("title") or ""

    # An embedded title beats a guess when the guess found nothing, but not the
    # other way round: exporters routinely leave "Microsoft Word - final.docx".
    if not title and embedded and not embedded.lower().endswith((".doc", ".docx", ".tex", ".pdf")):
        title = " ".join(embedded.split())

    doi = ""
    m = _DOI_IN_TEXT.search(text)
    if m:
        doi = m.group(1).rstrip(".,;")
    arxiv = ""
    m = _ARXIV_IN_TEXT.search(text)
    if m:
        arxiv = m.group(1)

    return {"title": title, "authors": authors, "doi": doi, "arxiv_id": arxiv,
            "first_page": text[:20_000]}


def _pick_title(head: list[dict[str, Any]]) -> tuple[str, int]:
    """The largest horizontal run near the top, joined across its wrapped lines."""
    usable = [
        ln for ln in head
        if len(ln["text"]) >= 4
        and not _STAMP.match(ln["text"])
        and not _HAS_CLASS.search(ln["text"])
        and not _EMAIL.search(ln["text"])
    ]
    if not usable:
        return "", 0
    top = max(ln["size"] for ln in usable)
    # A title usually wraps; take the contiguous block set at that size.
    run: list[str] = []
    end = 0
    for i, ln in enumerate(head):
        if ln in usable and ln["size"] >= top - 0.6:
            run.append(ln["text"])
            end = i + 1
        elif run:
            break
    title = " ".join(run).strip()
    # Hyphenation survives the line join; a real title never has "- " in it.
    title = re.sub(r"(?<=[a-z])-\s+(?=[a-z])", "", title)
    return (title if 4 <= len(title) <= 400 else ""), end


def _pick_authors(head: list[dict[str, Any]], start: int) -> list[str]:
    """The lines between the title and the abstract, split into names.

    Stops at the first affiliation, email or abstract heading — bylines run
    title → authors → affiliations, so the first of those marks the end.
    """
    names: list[str] = []
    for ln in head[start : start + 8]:
        t = ln["text"]
        low = t.lower()
        if low.startswith("abstract") or _EMAIL.search(t) or _AFFIL.search(t):
            break
        if len(t) < 3 or t[0].isdigit():
            continue
        for part in re.split(r"\s*(?:,|;|\band\b|&|\u2217|\*|\u2020)\s*", t):
            part = re.sub(r"[\d\u2217*\u2020\u2021\u00a7\u00b6]+", "", part).strip()
            # Two to four capitalised words is what a name looks like; anything
            # else here is a subtitle, a date or a footnote marker.
            words = part.split()
            if 2 <= len(words) <= 4 and all(w[:1].isupper() for w in words if w):
                names.append(part)
        if len(names) >= 30:
            break
    seen: set[str] = set()
    out: list[str] = []
    for n in names:
        if n.lower() not in seen:
            seen.add(n.lower())
            out.append(n)
    return out[:30]


# --------------------------------------------------------------------------
# anchoring a quotation back to the page
# --------------------------------------------------------------------------

# A beacon should cover the paragraph that carries the claim, not the whole
# column — past this the marker stops being a pointer and becomes a highlight
# over everything.
_MAX_REGION_H = 0.40


def page_blocks(path: str | Path, page: int) -> list[dict[str, Any]]:
    """Paragraph-level text blocks, page-normalised."""
    with open_doc(path) as doc:
        if page < 0 or page >= doc.page_count:
            return []
        pg = doc[page]
        W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
        out = []
        for x0, y0, x1, y1, text, _no, btype in pg.get_text("blocks"):
            if btype != 0 or not text.strip():
                continue
            out.append({
                "rect": {"x": x0 / W, "y": y0 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H},
                "text": " ".join(text.split()),
            })
        return out


def _union(rects: list[dict[str, float]]) -> dict[str, float]:
    x0 = min(r["x"] for r in rects)
    y0 = min(r["y"] for r in rects)
    x1 = max(r["x"] + r["w"] for r in rects)
    y1 = max(r["y"] + r["h"] for r in rects)
    return {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}


def locate_quote(path: str | Path, quote: str, *, page_hint: int | None = None,
                 window: int = 2) -> dict[str, Any] | None:
    """Find a quoted passage and return the *block* that contains it.

    A language model cannot give coordinates, but it can quote — so a quotation
    is the handle by which anything it says gets pinned to the page. The rect
    returned is the enclosing paragraph rather than the matched words: the point
    of a beacon is "the argument is made here", and a marker drawn around six
    words reads as a highlight of those six words.

    Searched near the model's own page guess first, since that is usually right
    and scanning the whole document invites a false match on a repeated phrase.
    """
    from . import matching  # local: matching imports nothing from here

    quote = " ".join((quote or "").split())
    if len(quote) < 8:
        return None

    with open_doc(path) as doc:
        n = doc.page_count
        order: list[int] = []
        if page_hint is not None and 0 <= page_hint < n:
            order = [p for p in range(max(0, page_hint - window), min(n, page_hint + window + 1))]
        order += [p for p in range(n) if p not in order]

        # Exact first. A verbatim hit is unambiguous and costs one call.
        needle = quote if len(quote) <= 90 else quote[:90]
        for pno in order:
            pg = doc[pno]
            try:
                hits = pg.search_for(needle) or []
            except Exception:
                hits = []
            if not hits:
                continue
            W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
            found = [{"x": r.x0 / W, "y": r.y0 / H, "w": (r.x1 - r.x0) / W, "h": (r.y1 - r.y0) / H}
                     for r in hits]
            span = _union(found)
            return {"page": pno, "rect": _expand(doc[pno], span), "how": "exact", "score": 1.0}

    # The model paraphrased, or the typesetter's ligatures defeated the search.
    # Fall back to the best-matching paragraph, which is the granularity we
    # wanted anyway.
    best: dict[str, Any] | None = None
    for pno in order:
        for block in page_blocks(path, pno):
            sc = matching.score(quote, block["text"][:400])
            if best is None or sc > best["score"]:
                best = {"page": pno, "rect": block["rect"], "how": "fuzzy", "score": sc}
    if best and best["score"] >= 0.34:
        best["rect"] = _clamp(best["rect"])
        return best
    return None


def _expand(page, span: dict[str, float]) -> dict[str, float]:
    """Grow a matched span out to the text block(s) it sits inside."""
    W, H = page.rect.width or 1.0, page.rect.height or 1.0
    touching: list[dict[str, float]] = []
    for x0, y0, x1, y1, text, _no, btype in page.get_text("blocks"):
        if btype != 0 or not text.strip():
            continue
        r = {"x": x0 / W, "y": y0 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H}
        overlaps = not (r["x"] > span["x"] + span["w"] or r["x"] + r["w"] < span["x"]
                        or r["y"] > span["y"] + span["h"] or r["y"] + r["h"] < span["y"])
        if overlaps:
            touching.append(r)
    return _clamp(_union(touching) if touching else span)


_FIG_LABEL = re.compile(r"^\s*(fig(?:ure|\.)?|tab(?:le|\.)?)\s*(\d+)", re.I)


def figure_clip(path: str | Path, where: str, *, page_hint: int | None = None,
                caption: str = "") -> dict[str, Any] | None:
    """Find a figure or table on the page and return the region it occupies.

    The model names the figure ("Fig 2") and quotes a few words of its caption;
    neither is a coordinate. The caption is the handle: it is text, so it can be
    found, and a figure sits directly above its caption while a table sits
    directly below its own. The graphics on the page — raster images and
    clustered vector drawings — are then taken on that side of the caption, in
    the caption's column, and the caption is kept in the crop so the picture
    still says what it is.

    Returns `{"page", "clip"}` with the clip page-normalised, or None when no
    caption can be found — a crop of the wrong figure is worse than none.
    """
    m = _FIG_LABEL.match(where or "")
    if not m:
        return None
    is_table = m.group(1).lower().startswith("tab")
    num = m.group(2)
    labels = (["Table", "TABLE", "Tab."] if is_table else ["Figure", "Fig.", "FIGURE", "Fig"])

    with open_doc(path) as doc:
        n = doc.page_count
        order: list[int] = []
        if page_hint is not None and 0 <= page_hint < n:
            order = [p for p in (page_hint, page_hint + 1, page_hint - 1) if 0 <= p < n]
        order += [p for p in range(n) if p not in order]

        # A printed caption puts punctuation after the number ("Figure 2:",
        # "Fig. 2."); a paragraph that happens to open on the figure ("Fig. 5
        # presents ...") does not. Strict everywhere first, then loose, for the
        # house styles that print "Figure 3 Overview" bare.
        for strict, pno in [(True, p) for p in order] + [(False, p) for p in order]:
            pg = doc[pno]
            W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
            cap = None
            # A caption is the block that *starts* with the label. The same
            # label mid-paragraph is a mention ("as Fig. 2 shows"), not it.
            # Every other caption on the page is kept too: it is where the
            # neighbouring figure begins, so the crop must stop short of it.
            others: list[Any] = []
            for x0, y0, x1, y1, text, _no, btype in pg.get_text("blocks"):
                if btype != 0:
                    continue
                head = " ".join(text.split())[:40]
                tail = r"\s*[:.|]" if strict else r"\b"
                if cap is None and any(re.match(rf"{re.escape(lab)}\s*{num}{tail}", head) for lab in labels):
                    cap = fitz.Rect(x0, y0, x1, y1)
                elif _FIG_LABEL.match(head) and re.match(r"^\S+\s*\d+\s*[:.|]", head):
                    others.append(fitz.Rect(x0, y0, x1, y1))
            if cap is None and not strict and caption and len(caption) >= 12:
                hits = pg.search_for(" ".join(caption.split())[:60]) or []
                if hits:
                    cap = hits[0]
            if cap is None:
                continue

            # The caption's column: a full-width caption owns the page width, a
            # column caption owns its half — figures in the other column are
            # someone else's.
            full = cap.width > W * 0.55
            cx0, cx1 = (W * 0.04, W * 0.96) if full else (
                (W * 0.04, W * 0.52) if cap.x0 < W * 0.45 else (W * 0.48, W * 0.96))

            graphics: list[Any] = []
            for info in pg.get_image_info() or []:
                graphics.append(fitz.Rect(info["bbox"]))
            try:
                graphics += list(pg.cluster_drawings())
            except Exception:
                pass
            graphics = [g for g in graphics
                        if g.width * g.height > W * H * 0.004 and g.x1 > cx0 and g.x0 < cx1
                        and g.height < H * 0.9]

            floor = max([o.y1 for o in others if o.y1 <= cap.y0] or [0.0])
            ceiling = min([o.y0 for o in others if o.y0 >= cap.y1] or [H])
            graphics = [g for g in graphics if g.y0 >= floor - 2 and g.y1 <= ceiling + 2]

            if is_table:
                below = [g for g in graphics if g.y0 >= cap.y0 - 2 and g.y0 < cap.y1 + H * 0.5]
                body = fitz.Rect(cap)
                for g in below:
                    body |= g
                if body.height < H * 0.08:  # rule-less table: take what follows
                    body |= fitz.Rect(cx0, cap.y1, cx1, min(ceiling - 2, cap.y1 + H * 0.28))
            else:
                above = [g for g in graphics if g.y1 <= cap.y0 + 6 and g.y1 > cap.y0 - H * 0.7]
                if above:
                    nearest = max(above, key=lambda g: g.y1)
                    body = fitz.Rect(nearest)
                    # Panels of one figure stack; pull in whatever sits between
                    # the nearest graphic and the caption, or beside it.
                    for g in above:
                        if g.y1 >= body.y0 - H * 0.03:
                            body |= g
                    body |= cap
                else:
                    body = fitz.Rect(cx0, max(floor + 2, cap.y0 - H * 0.35), cx1, cap.y1)

            body = fitz.Rect(max(0, body.x0 - 4), max(floor, body.y0 - 4),
                             min(W, body.x1 + 4), min(ceiling, body.y1 + 4))
            return {"page": pno, "clip": {"x": body.x0 / W, "y": body.y0 / H,
                                          "w": body.width / W, "h": body.height / H}}
    return None


def _clamp(rect: dict[str, float]) -> dict[str, float]:
    r = dict(rect)
    r["x"] = max(0.0, min(1.0, r["x"]))
    r["y"] = max(0.0, min(1.0, r["y"]))
    r["w"] = max(0.01, min(1.0 - r["x"], r["w"]))
    r["h"] = max(0.006, min(_MAX_REGION_H, min(1.0 - r["y"], r["h"])))
    return r


# Extracting a paper's text costs 70-120ms and the answer never changes while
# the file on disk does not. Every chat turn, every guide pass and every
# indexing run asked for it again, so it is remembered here — keyed on the
# file's identity rather than its name, so a replaced PDF is re-read rather
# than answered from the version it displaced.
_TEXT_CACHE: "OrderedDict[tuple[str, int, int], tuple[list[tuple[int, str]], int]]" = OrderedDict()
_TEXT_CACHE_MAX = 24
_TEXT_LOCK = threading.Lock()


def _file_key(path: str | Path) -> tuple[str, int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (str(path), int(st.st_mtime_ns), int(st.st_size))


def page_texts(path: str | Path) -> tuple[list[tuple[int, str]], int]:
    """Every page that has text, as (1-based page number, text), and the page
    count of the whole document.

    Kept separate from `paged_text` because choosing *which* pages a model gets
    is a decision the caller has to make with the question in hand; this is the
    raw material for it. The count comes back alongside because a page that
    extracts as empty — a full-page figure, a scan — is still a page of the
    paper, and a caller reporting coverage has to count it.

    Cached: a reader asking six questions of one paper should pay for the
    extraction once, not six times.
    """
    key = _file_key(path)
    if key is not None:
        with _TEXT_LOCK:
            hit = _TEXT_CACHE.get(key)
            if hit is not None:
                _TEXT_CACHE.move_to_end(key)
                return hit

    out: list[tuple[int, str]] = []
    with open_doc(path) as doc:
        total = doc.page_count
        for i in range(total):
            body = doc[i].get_text("text").strip()
            if body:
                out.append((i + 1, body))

    if key is not None:
        with _TEXT_LOCK:
            _TEXT_CACHE[key] = (out, total)
            _TEXT_CACHE.move_to_end(key)
            while len(_TEXT_CACHE) > _TEXT_CACHE_MAX:
                _TEXT_CACHE.popitem(last=False)
    return out, total


def render_pages(pages: list[tuple[int, str]], total: int) -> str:
    """Chosen pages with page markers, and an explicit marker for every gap.

    The gap markers are the point. A model handed a prefix of a paper with no
    sign that it is a prefix will report the paper as ending there — it has no
    way to distinguish "page 18 was not sent" from "there is no page 18" — and
    then answers a question about the appendix by denying the appendix exists.
    Naming the omission converts a wrong answer into an accurate one.
    """
    parts: list[str] = []
    prev = 0
    for n, body in pages:
        if n > prev + 1:
            gap_lo, gap_hi = prev + 1, n - 1
            span = f"page {gap_lo}" if gap_lo == gap_hi else f"pages {gap_lo}-{gap_hi}"
            parts.append(f"\n\n[[{span} of {total} not loaded into this context]]")
        parts.append(f"\n\n[[page {n}]]\n{body}")
        prev = n
    if total > prev:
        span = f"page {prev + 1}" if prev + 1 == total else f"pages {prev + 1}-{total}"
        parts.append(f"\n\n[[{span} of {total} not loaded into this context]]")
    return "".join(parts).strip()


def paged_text(path: str | Path, max_chars: int = 90_000) -> str:
    """The document as text with page markers, so a model can cite a page.

    The markers are what make the model's page guess usable: without them it
    guesses from section numbering and is routinely a page or two out, which
    turns a cheap targeted search into a whole-document scan.

    Pages are kept whole: a budget is met by dropping trailing pages and saying
    so, never by cutting a page off mid-sentence and leaving the model to infer
    that the paper simply stopped.
    """
    pages, total = page_texts(path)
    if not pages:
        return ""
    kept: list[tuple[int, str]] = []
    used = 0
    for n, body in pages:
        cost = len(body) + 16
        if kept and used + cost > max_chars:
            break
        kept.append((n, body))
        used += cost
    return render_pages(kept, total)


# --------------------------------------------------------------------------
# internal links
# --------------------------------------------------------------------------

_REF_KIND = (
    ("cite.", "citation"),
    ("figure", "figure"),
    ("table", "table"),
    ("footnote", "footnote"),
    ("equation", "equation"),
    ("section", "section"),
    ("appendix", "section"),
    ("theorem", "theorem"),
    ("lemma", "theorem"),
    ("algorithm", "algorithm"),
)


def _ref_kind(name: str) -> str:
    """Classify a LaTeX destination name, so a citation can look different from
    a figure reference without the reader having to parse anything."""
    low = (name or "").lower()
    for prefix, kind in _REF_KIND:
        if prefix in low:
            return kind
    return "link"


# --- addresses the typesetter never made clickable --------------------------
#
# Under hyperref a `\url{}` compiles to a real link annotation, and for a paper
# built that way there is nothing to do here. Plenty of papers are not built
# that way: the address is set in typewriter, printed, and left for the reader
# to copy out by hand — a fifth of this library has a bibliography full of
# arXiv numbers and not one of them clickable. So the address is found in the
# text as well, and given the annotation the file is missing.

_URL_IN_TEXT = re.compile(
    r"""(?xi)
    (?: https?://\S+
      | www\.\S+
      | arxiv:\s?(?: \d{4}\.\d{4,5}(?:v\d+)?
                   | [a-z-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)? )
      | doi:\s?10\.\d{4,9}/\S+ )
    """
)

# Trailing punctuation that belongs to the sentence, not to the address.
_SENTENCE_TAIL = ".,;:!?'\"“”‘’"
_CLOSERS = {")": "(", "]": "[", "}": "{", ">": "<"}

# A word that could be the rest of an address broken over a line end. No comma,
# no quote, no bracket — which is what rules out the next sentence starting.
_CONTINUATION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~:/?#@!$&'()*+;=%-]*$")
# ...and the shape of one that is more than a bare English word, which is what
# separates `2020.` continuing into `acl-main.382` from it continuing into the
# `URL` that begins the next field of the bibliography entry.
_URLISH = re.compile(r"[0-9/._-]")
# The characters `\url{}` is willing to break a long address after. Nothing
# else ends a line with one of these, so finding one at a line end is the
# signature of a broken address rather than a finished one.
#
# A full stop is the exception and is handled apart: it ends addresses and
# sentences as readily as it breaks them, and a bibliography that prints
# `doi: 10.18653/v1/P18-1152.` at a line end and `URL https://...` on the next
# will hand you `...P18-1152.URL` if you let it continue over any word at all.
# So a break on a stop is followed only into digits — which is the case it was
# needed for: `arxiv.org/abs/2206.` continuing into `08896`.
_BREAKS_AFTER = "/-_=?&#%~"

# `fi` and friends come back from the text layer as the single glyph the
# typesetter set, and a DOI reading `2020.ﬁndings-emnlp.171` resolves nowhere.
_LIGATURES = str.maketrans({"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "ft", "ﬆ": "st"})
# A host: something.something. Without this a bare `doi:` or a stray `http://`
# would be offered as a link that goes nowhere.
_HAS_HOST = re.compile(r"[a-z0-9-]+\.[a-z]{2,}", re.I)


def _trim_tail(s: str) -> str:
    """Drop the punctuation a sentence put after an address.

    Brackets are counted rather than stripped, because a Wikipedia article
    called `Foo_(bar)` ends in a bracket that is genuinely part of the address.
    """
    while s:
        c = s[-1]
        if c in _SENTENCE_TAIL:
            s = s[:-1]
        elif c in _CLOSERS and s.count(c) > s.count(_CLOSERS[c]):
            s = s[:-1]
        else:
            break
    return s


def _tidy_url(raw: str) -> str:
    """An address as a browser will take it, from one as a paper prints it."""
    s = _trim_tail(raw.strip()).replace(" ", "").translate(_LIGATURES)
    low = s.lower()
    if low.startswith("arxiv:"):
        return "https://arxiv.org/abs/" + s[6:]
    if low.startswith("doi:"):
        return "https://doi.org/" + s[4:]
    if low.startswith("www."):
        return "https://" + s
    return s


def _text_lines(page) -> list[dict[str, Any]]:
    """Every text line on the page as one string, with the box of each word.

    Word boxes rather than the line box, because an address is usually a few
    words into a sentence and the link should cover the address, not the line.
    """
    grouped: dict[tuple[int, int], list] = {}
    for x0, y0, x1, y1, word, bno, lno, wno in page.get_text("words"):
        grouped.setdefault((bno, lno), []).append((wno, x0, y0, x1, y1, word))
    lines: list[dict[str, Any]] = []
    for key in sorted(grouped):
        parts: list[str] = []
        spans: list[tuple[int, int, tuple[float, float, float, float]]] = []
        pos = 0
        for _, x0, y0, x1, y1, word in sorted(grouped[key]):
            if parts:
                parts.append(" ")
                pos += 1
            spans.append((pos, pos + len(word), (x0, y0, x1, y1)))
            parts.append(word)
            pos += len(word)
        lines.append({"block": key[0], "text": "".join(parts), "spans": spans})
    return lines


def _overlaps(rect: dict[str, float], others: list[dict[str, float]], frac: float = 0.5) -> bool:
    """Whether the typesetter already put a link over this much of the box."""
    area = rect["w"] * rect["h"]
    if area <= 0:
        return True
    for o in others:
        ox = min(rect["x"] + rect["w"], o["x"] + o["w"]) - max(rect["x"], o["x"])
        oy = min(rect["y"] + rect["h"], o["y"] + o["h"]) - max(rect["y"], o["y"])
        if ox > 0 and oy > 0 and ox * oy / area >= frac:
            return True
    return False


def _printed_urls(page, W: float, H: float, taken: list[dict[str, float]]) -> list[dict[str, Any]]:
    """Links for the addresses printed on this page that carry no annotation."""
    lines = _text_lines(page)
    found: list[dict[str, Any]] = []
    for i, line in enumerate(lines):
        for m in _URL_IN_TEXT.finditer(line["text"]):
            boxes = [sp[2] for sp in line["spans"] if sp[0] < m.end() and sp[1] > m.start()]
            if not boxes:
                continue
            url = m.group(0)

            # `\url{}` breaks a long address after a `/` or a `-`, and the rest
            # of it is the first word of the next line. Followed only from a
            # break character sitting at the very end of a line, which is the
            # one place ordinary prose never puts one — so a sentence that
            # merely ends on a URL does not swallow the word after it.
            j, tail_of_line = i, m.end() >= len(line["text"])
            while tail_of_line and j + 1 < len(lines) and j - i < 4:
                nxt = lines[j + 1]
                if nxt["block"] != line["block"] or not url:
                    break
                head = nxt["text"].split(" ")[0]
                if not _CONTINUATION.match(head):
                    break
                if url[-1] == ".":
                    if not _URLISH.search(head):
                        break
                elif url[-1] not in _BREAKS_AFTER:
                    break
                url += head
                boxes.append(nxt["spans"][0][2])
                j += 1
                tail_of_line = len(head) >= len(nxt["text"])

            clean = _tidy_url(url)
            # Still broken off mid-address: the continuation was not there to
            # be found, and half a URL is a link that goes nowhere.
            if not clean or clean[-1] in "-_=?&#%":
                continue
            if len(clean) > 400 or not _HAS_HOST.search(clean):
                continue
            for x0, y0, x1, y1 in boxes:
                rect = {"x": x0 / W, "y": y0 / H, "w": (x1 - x0) / W, "h": (y1 - y0) / H}
                if _overlaps(rect, taken):
                    continue
                taken.append(rect)
                found.append({"rect": rect, "kind": "uri", "url": clean, "ref": "external"})
    return found


_CITE_KEY = re.compile(r"^(?:cite\.)?([A-Za-z\u00C0-\u024F]+?)(?:etal)?[-_:]?((?:19|20)\d{2})", re.I)
_REF_HEAD = re.compile(r"^\s*(references|bibliography|literature cited)\s*$", re.I | re.M)


class _DestGuess:
    """Where a named destination points, read off the page when the PDF never
    defines it: `cite.smith2020foo` is the bibliography entry with Smith and
    2020 in it, `figure.3` the "Figure 3" caption, `section.4` / `subsection.4.2`
    the heading that starts with that number. Only a guess where the text
    agrees; anything else stays unlinked."""

    def __init__(self, doc: Any) -> None:
        self.doc = doc
        self._blocks: dict[int, list[tuple[float, float, str]]] = {}
        self._refs_from: int | None = None

    def blocks(self, i: int) -> list[tuple[float, float, str]]:
        if i not in self._blocks:
            pg = self.doc[i]
            W, H = pg.rect.width or 1.0, pg.rect.height or 1.0
            self._blocks[i] = [(b[0] / W, b[1] / H, " ".join(str(b[4]).split()))
                               for b in pg.get_text("blocks") if len(b) > 4 and str(b[4]).strip()]
        return self._blocks[i]

    def refs_from(self) -> int:
        if self._refs_from is None:
            self._refs_from = 0
            for i in range(self.doc.page_count - 1, -1, -1):
                if _REF_HEAD.search(self.doc[i].get_text("text") or ""):
                    self._refs_from = i
                    break
        return self._refs_from

    def _first(self, pages: range, test: Any, *, lift: float = 0.0) -> tuple[int, float, float] | None:
        for i in pages:
            for x, y, t in self.blocks(i):
                if test(t):
                    return i, max(0.0, y - lift), x
        return None

    def _entry(self, who: str, year: str) -> tuple[int, float, float] | None:
        """A bibliography entry by first author and year. An entry is often
        set one line per block, so the year is looked for in the next lines too."""
        for i in range(self.refs_from(), self.doc.page_count):
            bl = self.blocks(i)
            for k, (x, y, t) in enumerate(bl):
                if who not in t.lower()[:90]:
                    continue
                window = " ".join(b[2] for b in bl[k:k + 4])
                if year in window:
                    return i, y, x
        return None

    def find(self, name: str, label: str = "") -> tuple[int, float, float] | None:
        """`label` is the link's own text on the page ("116", "2", "4.2", "A"):
        when there is one it names the target better than the name does."""
        low = name.lower()
        lab = label.strip().strip("[](),.;: ")
        try:
            if low.startswith("cite."):
                refs = range(self.refs_from(), self.doc.page_count)
                if re.fullmatch(r"\d{1,4}", lab):
                    num = re.compile(rf"^\[{lab}\]|^{lab}\.\s")
                    hit = self._first(refs, lambda t: bool(num.match(t)))
                    if hit:
                        return hit
                m = _CITE_KEY.match(name)
                return self._entry(m.group(1).lower(), m.group(2)) if m else None
            pages = range(self.doc.page_count)
            if low.startswith(("figure.", "table.", "algorithm.")):
                word = {"f": r"(?:figure|fig\.)", "t": "table", "a": "algorithm"}[low[0]]
                n = lab if re.fullmatch(r"[A-Z]?\d+(?:\.\d+)?", lab) else (re.findall(r"\d+", name) or [""])[-1]
                if not n or (low.count(".") > 1 and not lab):
                    return None  # figure.caption.13 is a counter, not the figure's number
                cap = re.compile(rf"^{word}\s*{re.escape(n)}\s*[:.|]", re.I)
                return self._first(pages, lambda t: bool(cap.match(t)), lift=0.01)
            if low.startswith(("section.", "subsection.", "subsubsection.", "appendix.", "chapter.")):
                n = lab if re.fullmatch(r"[A-Z]|\d+(?:\.\d+)*|[A-Z](?:\.\d+)+", lab) else name.split(".", 1)[1]
                head = re.compile(rf"^{re.escape(n)}\.?\s+[A-Z]")
                return self._first(pages, lambda t: len(t) < 120 and bool(head.match(t)), lift=0.01)
            return None
        except Exception:  # a guess that fails is just no link
            return None


#: Bump when what `doc_links` returns changes shape, to drop the kept copies.
LINKS_V = 3
_links_mem: dict[str, tuple[str, list[dict[str, Any]]]] = {}


def doc_links(path: str | Path, limit: int = 8000) -> list[dict[str, Any]]:
    """The document's links — read once per file, then kept beside it.

    Reading them walks every page's annotations and text, which for a book is
    seconds of PyMuPDF holding the interpreter lock — and the reader asks on
    every open, so every switch back to a long paper stalled the whole app for
    as long (a translated 569-page book: 11.7 s). Kept on disk as
    `<name>.links.json`, keyed on the file's size and modification time, so a
    PDF that is re-fetched or re-translated is read afresh.
    """
    p = Path(path)
    try:
        st = p.stat()
    except OSError:
        return _read_links(p, limit)
    key = f"{LINKS_V}:{st.st_size}:{st.st_mtime_ns}:{limit}"
    hit = _links_mem.get(str(p))
    if hit and hit[0] == key:
        return hit[1]
    kept = p.with_name(p.stem + ".links.json")
    try:
        data = json.loads(kept.read_text("utf-8"))
        if data.get("key") == key:
            _links_mem[str(p)] = (key, data["links"])
            return data["links"]
    except (OSError, ValueError, KeyError):
        pass
    links = _read_links(p, limit)
    try:
        tmp = kept.with_suffix(".tmp")
        tmp.write_text(json.dumps({"key": key, "links": links}), "utf-8")
        tmp.replace(kept)
    except OSError:
        pass
    _links_mem[str(p)] = (key, links)
    if len(_links_mem) > 32:
        _links_mem.pop(next(iter(_links_mem)))
    return links


def _read_links(path: str | Path, limit: int = 8000) -> list[dict[str, Any]]:
    r"""Every clickable link in the document, in page-normalised coordinates.

    A paper's cross-references are already in the file — `\cite`, `\ref` and
    friends compile to real link annotations — so following one is a matter of
    surfacing what the typesetter put there, not of guessing. Web addresses are
    the exception: only some papers make those clickable, so where one is
    merely printed it is recognised in the text as well.

    One caveat worth stating, because it contradicts the PyMuPDF docs: the
    destination `to` point comes back in **PDF space**, measured from the bottom
    of the target page, not in PyMuPDF's usual top-left system. Checked against
    54 citation links in a paper whose destination names carry the cited
    author's surname: reading them bottom-up landed on the right bibliography
    entry 33 times, top-down 4. Hence the flip below.
    """
    out: list[dict[str, Any]] = []
    guess: _DestGuess | None = None
    with open_doc(path) as doc:
        heights = [(pg.rect.height or 1.0) for pg in doc]
        for i in range(doc.page_count):
            if len(out) >= limit:
                break
            page = doc[i]
            W = page.rect.width or 1.0
            H = page.rect.height or 1.0
            # Kept so a printed address sitting under a real annotation is not
            # offered twice.
            taken: list[dict[str, float]] = []
            for link in page.get_links():
                if len(out) >= limit:
                    break
                box = link.get("from")
                if box is None or box.is_empty:
                    continue
                rect = {"x": box.x0 / W, "y": box.y0 / H,
                        "w": (box.x1 - box.x0) / W, "h": (box.y1 - box.y0) / H}
                kind = link.get("kind")
                taken.append(rect)

                if kind == fitz.LINK_URI and link.get("uri"):
                    out.append({"page": i, "rect": rect, "kind": "uri",
                                "url": link["uri"], "ref": "external"})
                    continue

                if kind not in (fitz.LINK_GOTO, fitz.LINK_NAMED):
                    continue  # remote/launch targets are not ours to follow
                target_page = link.get("page", -1)
                name = str(link.get("nameddest", "") or "")
                if (target_page is None or target_page < 0) and name:
                    # A name the file never defines (some arXiv builds strip
                    # the destination table): found in the text instead.
                    if guess is None:
                        guess = _DestGuess(doc)
                    hit = guess.find(name, page.get_textbox(box) or "")
                    if hit is not None:
                        out.append({"page": i, "rect": rect, "kind": "goto",
                                    "target": {"page": hit[0], "y": hit[1], "x": hit[2]},
                                    "ref": _ref_kind(name), "guessed": True})
                    continue
                if target_page is None or target_page < 0:
                    continue  # a named destination this file never defines
                point = link.get("to")
                th = heights[target_page] if 0 <= target_page < len(heights) else H
                y = 1.0 - (point.y / th) if point is not None and th else 0.0
                tw = doc[target_page].rect.width or W if 0 <= target_page < doc.page_count else W
                # Where on the line it lands: in a two-column reference list,
                # which column — so the entry can be shown, not just the height.
                x = (point.x / tw) if point is not None and tw else 0.0
                out.append({
                    "page": i,
                    "rect": rect,
                    "kind": "goto",
                    "target": {"page": target_page, "y": min(1.0, max(0.0, y)), "x": min(1.0, max(0.0, x))},
                    "ref": _ref_kind(str(link.get("nameddest", ""))),
                })

            for extra in _printed_urls(page, W, H, taken):
                if len(out) >= limit:
                    break
                out.append({"page": i, **extra})
    return out


def region_text(path: str | Path, page: int, x: float, y: float, w: float, h: float) -> str:
    """The text under a dragged rectangle, given in normalised page coords.

    Used by the region tool so that boxing a figure caption or a table still
    carries quotable text into the mark, not just a picture of one.
    """
    with open_doc(path) as doc:
        if page < 0 or page >= doc.page_count:
            raise IndexError(f"page {page} out of range")
        p = doc[page]
        W, H = p.rect.width or 1.0, p.rect.height or 1.0
        clip = fitz.Rect(x * W, y * H, (x + w) * W, (y + h) * H)
        return " ".join((p.get_text("text", clip=clip) or "").split())


# --------------------------------------------------------------------------
# reference harvesting
# --------------------------------------------------------------------------

_REF_HEAD = re.compile(r"^\s*(references|bibliography|works cited)\s*$", re.I | re.M)
_NUMBERED = re.compile(r"^\s*\[\d{1,3}\]\s*")
_YEAR = re.compile(r"\b(19|20)\d{2}\b")


def split_references(fulltext: str, max_refs: int = 300) -> list[str]:
    """Best-effort split of a reference list into individual entries.

    Deliberately heuristic: this feeds fuzzy title matching, where a few
    malformed entries cost nothing.
    """
    matches = list(_REF_HEAD.finditer(fulltext))
    if not matches:
        idx = fulltext.lower().rfind("\nreferences")
        if idx == -1:
            return []
        tail = fulltext[idx + 1 :]
    else:
        tail = fulltext[matches[-1].end() :]

    tail = tail[:200_000]
    lines = [ln.strip() for ln in tail.splitlines()]

    entries: list[str] = []
    buf: list[str] = []
    numbered = sum(1 for ln in lines[:60] if _NUMBERED.match(ln)) >= 3

    def flush():
        if buf:
            s = " ".join(buf).strip()
            if len(s) > 25:
                entries.append(re.sub(r"\s+", " ", s))
            buf.clear()

    for ln in lines:
        if not ln:
            continue
        starts_entry = _NUMBERED.match(ln) if numbered else re.match(r"^[A-Z][A-Za-z\-']+,\s", ln)
        if starts_entry and buf:
            flush()
        buf.append(_NUMBERED.sub("", ln) if numbered else ln)
        if len(entries) >= max_refs:
            break
    flush()
    return entries[:max_refs]


def guess_title_from_reference(entry: str) -> str:
    """Pull the probable title out of a reference string.

    Most styles read: Authors. Title. Venue, Year. Take the longest sentence-ish
    chunk after the first year or the first period run.
    """
    s = re.sub(r"\s+", " ", entry).strip()
    parts = [p.strip(" .") for p in re.split(r"(?<=[a-z\)\]])\.\s+", s) if len(p.strip()) > 12]
    if not parts:
        return ""
    scored = []
    for i, p in enumerate(parts):
        if _YEAR.fullmatch(p.strip()):
            continue
        words = p.split()
        if len(words) < 3:
            continue
        # Titles sit in the middle, rarely first (authors) or last (venue/pages).
        pos_bonus = 1.0 if 0 < i < len(parts) - 1 else 0.4
        digit_penalty = 0.5 if sum(c.isdigit() for c in p) > len(p) * 0.15 else 1.0
        scored.append((len(words) * pos_bonus * digit_penalty, p))
    if not scored:
        return ""
    return max(scored)[1][:300]
