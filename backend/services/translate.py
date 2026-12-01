"""A paper put into Chinese, on its own pages.

The translation is written back into the boxes the English came out of, so the
paper keeps its look: the same pages, the same columns, the figures where they
were. What is not prose is not touched:

* figures, tables, displayed equations, code and the reference list keep their
  original drawing — their text is never sent to the model and never removed;
* a formula *inside* a sentence is cut out of the sentence before it is
  translated and stood in for by a token, `{v3}`. When the Chinese is laid out,
  the formula's own region of the original page is copied back in at the
  token's place as vector content — the same glyphs, sub- and superscripts and
  fraction bars, never re-typed.

The model is asked for a faithful translation of each passage and nothing else:
no summarising, no notes, no reordering. A passage whose reply loses or invents
a formula token is asked again, then alone, and if it still comes back wrong it
is left in English rather than shown with a formula missing.
"""

from __future__ import annotations

import contextvars
import html
import json
import re
import threading
import unicodedata
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import pdf

try:
    import pymupdf as fitz
except ImportError:  # pragma: no cover
    fitz = None


# --------------------------------------------------------------------------
# progress, for the button to read while the job runs
# --------------------------------------------------------------------------

_progress: dict[str, dict[str, Any]] = {}
_plock = threading.Lock()


def progress(pid: str) -> dict[str, Any] | None:
    with _plock:
        p = _progress.get(pid)
        return dict(p) if p else None


def _set_progress(pid: str, **kw: Any) -> None:
    with _plock:
        _progress.setdefault(pid, {}).update(kw)


def clear_progress(pid: str) -> None:
    with _plock:
        _progress.pop(pid, None)


def output_path(src: Path) -> Path:
    return src.with_name(src.stem + ".zh.pdf")


# --------------------------------------------------------------------------
# what is mathematics
# --------------------------------------------------------------------------

_SUBSET = re.compile(r"^[A-Z]{6}\+")

# Fonts that only ever set mathematics. Matched on the family, case-insensitive.
_MATH_FONT = re.compile(
    r"^(cmmi|cmsy|cmex|cmmib|cmbsy|msam|msbm|lmmath|rsfs|eufm|eusm|euex|eurm|eurb|"
    r"txmi|txsy|txex|txsys|pxmi|pxsy|pxex|ntxmi|ntxsy|ntxex|newtxmi|newpxmi|zxmi|"
    r"mtmi|mtsy|mtex|mtsyn|symbol|mathematicalpi|euclid|esint|stmary|wasy|bbm|dsrom|"
    r"bbold|mathdesign|fourier-?math|stixmath|stixtwomath|stixsiz|stixint|stixvar|stixnonuni)",
    re.I,
)
# The Computer Modern / Latin Modern families: mathematics in a paper whose
# prose is set in something else, prose in a paper set in them.
_CM_FAMILY = re.compile(r"^(cm[a-z]*\d|lm[a-z]*\d|lmroman|lmsans|lmmono|sfrm|sfbx|sfti|sfit|sfsl|sfcc|sftt|"
                        r"cmr|cmbx|cmti|cmsl|cmss|cmtt|cmcsc|cmu)", re.I)
_MONO = re.compile(r"(mono|courier|consol|menlo|cmtt|sftt|lmmono|inconsolata|beramono|txtt|pcrr|nimbusmon)", re.I)

# Characters that are mathematics wherever they are set.
_MATH_CH = re.compile(
    "[Α-Ωα-ωϑϕϖϰϱϵ"  # Greek
    "←-⇿∀-⋿⌀-⏿⟀-⟯⟰-⟿⤀-⫿"
    "℀-⅏\U0001d400-\U0001d7ff′-‷±×÷¬‖]"
)
_PLAIN_SYMS = set("=<>+^_|~/*()[]{},.;:!'0123456789-− ")


def _font_name(span: dict) -> str:
    return _SUBSET.sub("", span.get("font") or "")


def _family(font: str) -> str:
    f = re.split(r"[-,]", font, maxsplit=1)[0]
    return re.sub(r"\d+$", "", f).lower()


def _is_bold(span: dict) -> bool:
    f = _font_name(span).lower()
    return bool(span.get("flags", 0) & 16) or any(k in f for k in ("bold", "medi", "black", "heavy", "semibold", "cmbx", "sfbx")) and not _MATH_FONT.match(f)


def _is_italic(span: dict) -> bool:
    f = _font_name(span).lower()
    return bool(span.get("flags", 0) & 2) or "ital" in f or "oblique" in f or f.startswith(("cmti", "sfti"))


@dataclass
class DocStyle:
    """What the prose of this paper is set in, so anything else can be told apart."""

    body_font: str = ""
    body_size: float = 10.0
    cm_body: bool = False


def doc_style(doc) -> DocStyle:
    fonts: Counter = Counter()
    sizes: Counter = Counter()
    for pg in doc:
        for b in pg.get_text("dict").get("blocks", []):
            for ln in b.get("lines", []):
                for sp in ln.get("spans", []):
                    n = len(sp.get("text", "").strip())
                    if n:
                        fonts[_family(_font_name(sp))] += n
                        sizes[round(sp.get("size", 0) * 2) / 2] += n
    body = fonts.most_common(1)[0][0] if fonts else ""
    size = sizes.most_common(1)[0][0] if sizes else 10.0
    return DocStyle(body_font=body, body_size=float(size), cm_body=bool(_CM_FAMILY.match(body)))


def _math_span(span: "Span", style: DocStyle, row_size: float, baseline: float) -> bool:
    core = span.text.strip()
    if not core:
        return False
    font = span.font
    if _MATH_FONT.match(font) or "math" in font.lower():
        return True
    if not style.cm_body and _CM_FAMILY.match(font):
        return True
    # Raised or lowered and set small: a sub- or superscript, a footnote mark.
    # Small letters on the line's own baseline are SMALL CAPS, not a subscript.
    if span.size < 0.85 * row_size:
        on_line = abs(span.origin_y - baseline) < 0.12 * row_size
        return not (on_line and re.fullmatch(r"[A-Za-z][A-Za-z\- ]+", core))
    # A lone italic letter is a variable — Times-set papers write $x$ in italic text.
    if span.italic and re.fullmatch(r"[A-Za-z](?:\d{0,2}|['\u2032]*)", core):
        return True
    if _MATH_CH.search(core) and all(c in _PLAIN_SYMS or _MATH_CH.match(c) or (c.isalpha() and len(core) <= 3) for c in core):
        return True
    return False


# --------------------------------------------------------------------------
# a page read into passages
# --------------------------------------------------------------------------


@dataclass
class Span:
    text: str
    rect: Any  # fitz.Rect over its visible characters
    size: float
    font: str
    bold: bool
    italic: bool
    color: int
    origin_y: float
    math: bool = False
    chars: list = field(default_factory=list)  # [(c, Rect)]


@dataclass
class Row:
    spans: list[Span]
    baseline: float
    top: float
    bottom: float


@dataclass
class Token:
    key: str
    clip: Any  # Rect on the original page
    baseline: float
    page: int = 0  # which page the clip is on — not always the passage's own


@dataclass
class Passage:
    page: int
    rect: Any
    rows: list[Row]
    source: str
    tokens: list[Token]
    size: float
    bold: bool
    color: int
    align: str
    indent: float
    leading: float
    kind: str = "text"  # text | heading
    translation: str = ""


def _span_of(raw: dict) -> Span | None:
    chars = [(c["c"], fitz.Rect(c["bbox"])) for c in raw.get("chars", [])]
    text = "".join(c for c, _ in chars)
    vis = [r for c, r in chars if c.strip() and not r.is_empty]
    if not vis:
        return None
    rect = fitz.Rect(vis[0])
    for r in vis[1:]:
        rect |= r
    return Span(
        text=text, rect=rect, size=float(raw.get("size", 0)), font=_font_name(raw),
        bold=_is_bold(raw), italic=_is_italic(raw), color=int(raw.get("color", 0)),
        origin_y=float(raw.get("origin", (0, rect.y1))[1]), chars=chars,
    )


def _overlap_y(a, b) -> float:
    return max(0.0, min(a.y1, b.y1) - max(a.y0, b.y0))


_BIG = 0.88


def _rows(spans: list[Span]) -> list[Row]:
    """Spans regrouped into visual lines.

    A PDF's own lines cannot be trusted with mathematics: a subscript is often a
    line of its own, sometimes a block of its own. The full-size spans make the
    lines; anything smaller is hung on the line it overlaps most.
    """
    if not spans:
        return []
    main = max(Counter(round(s.size) for s in spans for _ in s.text).items(), key=lambda kv: kv[1])[0]
    # Scripts run 0.7–0.81 of the text size (ACM sets 7.3 on 9), small caps 0.8.
    big = [s for s in spans if s.size >= _BIG * main]
    small = [s for s in spans if s.size < _BIG * main]
    rows: list[list[Span]] = []
    for s in sorted(big, key=lambda s: (s.rect.y0 + s.rect.y1) / 2):
        for r in rows:
            band = r[0].rect
            if _overlap_y(band, s.rect) >= 0.5 * min(band.height, s.rect.height):
                r.append(s)
                break
        else:
            rows.append([s])
    if not rows:
        rows = [[s] for s in small[:1]]
        small = small[1:]
    # A sub- or superscript belongs to the line whose middle it is nearest:
    # in tight leading a superscript overlaps the line above more than its own,
    # but its centre stays within half a line of home.
    for s in small:
        cy = (s.rect.y0 + s.rect.y1) / 2
        best = min(rows, key=lambda r: (abs(_mid_big(r, main) - cy), -_overlap_y(_band(r), s.rect)))
        best.append(s)
    out = []
    for r in rows:
        r.sort(key=lambda s: s.rect.x0)
        full = [s for s in r if s.size >= _BIG * main] or r
        base = Counter(round(s.origin_y, 1) for s in full for _ in s.text).most_common(1)[0][0]
        out.append(Row(spans=r, baseline=base, top=min(s.rect.y0 for s in r), bottom=max(s.rect.y1 for s in r)))
    out.sort(key=lambda r: r.baseline)
    return out


def _band(r: list[Span]):
    rect = fitz.Rect(r[0].rect)
    for s in r[1:]:
        rect |= s.rect
    return rect


def _mid_big(r: list[Span], main: float) -> float:
    big = [s for s in r if s.size >= _BIG * main] or r
    return _mid(big)


def _mid(r: list[Span]) -> float:
    b = _band(r)
    return (b.y0 + b.y1) / 2


def _union(rects):
    out = None
    for r in rects:
        out = fitz.Rect(r) if out is None else out | r
    return out


_REF_HEAD = re.compile(r"^\s*(?:[\dIVX]+\.?\s*)?(references|bibliography|works cited|literature cited)\s*$", re.I)
_CAPTION = re.compile(r"^\s*(fig\.?|figure|table|tab\.|algorithm|listing)\s*[\dA-Z]", re.I)


@dataclass
class _Block:
    rect: Any
    spans: list[Span]
    figure_free: bool = True
    caption: bool = False
    in_figure: bool = False


def _figure_rects(page) -> list:
    """Where pictures are: embedded images and clusters of vector drawing big
    enough to be a plot rather than a rule under a heading."""
    area = page.rect.width * page.rect.height
    out = []
    for info in page.get_image_info():
        r = fitz.Rect(info["bbox"]) & page.rect
        if r.width * r.height > 0.002 * area:
            out.append(r)
    try:
        clusters = page.cluster_drawings(x_tolerance=4, y_tolerance=4)
    except Exception:  # noqa: BLE001 — older builds
        clusters = []
    for r in clusters:
        if r.width > 40 and r.height > 30:
            out.append(fitz.Rect(r))
    return out


def _inside(rect, figs, margin: float = 4.0) -> bool:
    c = fitz.Point((rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2)
    return any(c in (f + (-margin, -margin, margin, margin)) for f in figs)


def _table_cells(blocks: list[_Block]) -> set[int]:
    """Blocks that sit three or more abreast on one baseline: cells of a table."""
    out: set[int] = set()
    firsts = []
    for i, b in enumerate(blocks):
        if b.spans:
            firsts.append((i, min(s.origin_y for s in b.spans if s.text.strip()) if any(s.text.strip() for s in b.spans) else 0))
    for i, y in firsts:
        mates = [j for j, y2 in firsts if j != i and abs(y2 - y) < 1.5]
        if len(mates) >= 2:
            out.add(i)
            out.update(mates)
    return out


def _merge_overlapping(blocks: list[_Block]) -> list[_Block]:
    """Blocks whose boxes overlap are one passage the PDF happened to cut up —
    usually a paragraph and the subscripts it dropped into a block of their own."""
    parent = list(range(len(blocks)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    shrunk = [b.rect + (0.8, 0.8, -0.8, -0.8) for b in blocks]
    for i in range(len(blocks)):
        for j in range(i + 1, len(blocks)):
            if shrunk[i].intersects(shrunk[j]):
                parent[find(j)] = find(i)
    groups: dict[int, list[int]] = {}
    for i in range(len(blocks)):
        groups.setdefault(find(i), []).append(i)
    out = []
    for root in sorted(groups):
        idx = groups[root]
        out.append(_Block(rect=_union(blocks[i].rect for i in idx),
                          spans=[s for i in idx for s in blocks[i].spans],
                          figure_free=all(blocks[i].figure_free for i in idx),
                          caption=any(blocks[i].caption for i in idx),
                          in_figure=all(blocks[i].in_figure for i in idx)))
    return out


_BULLET = re.compile(r"^[\u2022\u25e6\u25aa\u25cf\u25a0\u2023\u2043]\s")


def _tokenize(rows: list[Row], style: DocStyle, start: int, *, lines: bool = False) -> tuple[str, list[Token]]:
    """The passage as one string, each formula replaced by `{vN}`. With `lines`,
    each row stays a line of its own: an author block, an address."""
    tokens: list[Token] = []
    pieces: list[str] = []
    n = start
    right = max(max(s.rect.x1 for s in r.spans) for r in rows)
    ended = False  # the row before stopped short of the margin: a paragraph ended there
    for ri, row in enumerate(rows):
        row_size = Counter(round(s.size, 1) for s in row.spans for _ in s.text).most_common(1)[0][0]
        flags = [_math_span(s, style, row_size, row.baseline) for s in row.spans]
        # A space, a comma or a bracket between two pieces of mathematics is
        # part of the formula.
        for i, s in enumerate(row.spans):
            if not flags[i] and 0 < i < len(row.spans) - 1 and flags[i - 1] and flags[i + 1]:
                if len(s.text.strip()) <= 1 and all(c in _PLAIN_SYMS for c in s.text):
                    flags[i] = True
        # A list bullet is set in a symbol font, but it is the list, not mathematics.
        if row.spans and _BULLET.match(row.spans[0].text.strip() + " "):
            flags[0] = False
        for s, f in zip(row.spans, flags):
            s.math = f
        line: list[str] = []
        i = 0
        prev_x1 = None
        while i < len(row.spans):
            s = row.spans[i]
            if prev_x1 is not None and s.rect.x0 - prev_x1 > 0.18 * row_size and line and not line[-1].endswith(" "):
                line.append(" ")
            if not s.math:
                line.append(s.text)
                prev_x1 = s.rect.x1
                i += 1
                continue
            group = [s]
            j = i + 1
            # One formula runs on without a word-sized gap; past one, it is the
            # next formula — and a clip spanning both would copy what is between.
            while (j < len(row.spans) and row.spans[j].math
                   and row.spans[j].rect.x0 - group[-1].rect.x1 < 0.9 * row_size):
                group.append(row.spans[j])
                j += 1
            clip = _union(r for g in group for c, r in g.chars if c.strip() and not r.is_empty)
            key = f"{{v{n}}}"
            n += 1
            tokens.append(Token(key=key, clip=clip, baseline=row.baseline))
            lead = " " if group[0].text[:1].isspace() else ""
            trail = " " if group[-1].text[-1:].isspace() else ""
            line.append(lead + key + trail)
            prev_x1 = clip.x1
            i = j
        # NFKC undoes the typesetter's ligatures (ﬁ, ﬂ) — the formulas are
        # already out of the text, so nothing it would rewrite is mathematics.
        text = re.sub(r"\s+", " ", unicodedata.normalize("NFKC", "".join(line))).strip()
        if not pieces:
            pieces.append(text)
        elif lines or ended or _BULLET.match(text):
            pieces.append("\n" + text)
        elif re.search(r"[A-Za-z]-$", pieces[-1]) and re.match(r"[a-z]", text):
            pieces[-1] = pieces[-1][:-1] + text
        else:
            pieces.append(" " + text)
        ended = right - max(s.rect.x1 for s in row.spans) > 2.5 * row_size
    return "".join(pieces).strip(), tokens


def _tabular(rows: list[Row]) -> bool:
    """Rows with a column's gap inside them — wider than any space a justified
    line stretches to — are the rows of a table."""
    if len(rows) < 2:
        return False
    gapped = 0
    for r in rows:
        size = max(s.size for s in r.spans)
        xs = sorted(r.spans, key=lambda s: s.rect.x0)
        if any(b.rect.x0 - a.rect.x1 > 2.5 * size for a, b in zip(xs, xs[1:])):
            gapped += 1
    return gapped >= 0.5 * len(rows)


def _line_structured(rows: list[Row]) -> bool:
    """Lines that end where their content ends rather than at the margin — an
    author block, an affiliation, an address — are kept as lines."""
    if len(rows) < 2:
        return False
    ends = [max(s.rect.x1 for s in r.spans) for r in rows]
    starts = [r.spans[0].rect.x0 for r in rows]
    width = max(ends) - min(starts)
    short = sum(1 for e in ends[:-1] if max(ends) - e > 0.15 * width)
    return short > 0 and short >= 0.5 * (len(rows) - 1)


def _words(source: str) -> list[str]:
    return re.findall(r"[A-Za-z]{2,}", re.sub(r"\{v\d+\}", " ", source))


def read_page(page, pno: int, style: DocStyle, *, skip_zone: Callable[[int, float], bool],
              start: int = 0) -> list[Passage]:
    """The passages on one page worth translating, in reading order."""
    W = page.rect.width
    figs = _figure_rects(page)
    blocks: list[_Block] = []
    for b in page.get_text("rawdict", flags=fitz.TEXTFLAGS_RAWDICT & ~fitz.TEXT_PRESERVE_IMAGES).get("blocks", []):
        if b.get("type") != 0:
            continue
        spans: list[Span] = []
        for ln in b.get("lines", []):
            d = ln.get("dir", (1, 0))
            if abs(d[1]) > 0.01 or d[0] < 0:
                continue  # rotated: the arXiv stamp, a rotated table
            for raw in ln.get("spans", []):
                s = _span_of(raw)
                if s is not None:
                    spans.append(s)
        if spans:
            rect = _union(s.rect for s in spans)
            blocks.append(_Block(rect=rect, spans=spans))
    cells = _table_cells(blocks)
    for i, b in enumerate(blocks):
        b.figure_free = i not in cells
        b.caption = bool(_CAPTION.match("".join(s.text for s in b.spans[:6])))
        b.in_figure = not b.caption and _inside(b.rect, figs)
    blocks = _merge_overlapping(blocks)
    left = min((b.rect.x0 for b in blocks), default=0.0)
    right = max((b.rect.x1 for b in blocks), default=W)

    out: list[Passage] = []
    n = start
    for b in blocks:
        if not b.figure_free:
            continue
        rows = _rows(b.spans)
        if not rows:
            continue
        if _tabular(rows):
            continue  # a table the PDF did not cut into cells: columns stay columns
        lined = _line_structured(rows)
        source, tokens = _tokenize(rows, style, n, lines=lined)
        words = _words(source)
        if sum(len(w) for w in words) < 4:
            continue  # equation numbers, page numbers, a lone symbol
        if skip_zone(pno, rows[0].top):
            continue
        prose = [s for r in rows for s in r.spans if not s.math]
        sizes = Counter(round(s.size, 1) for s in prose for _ in s.text)
        size = sizes.most_common(1)[0][0] if sizes else style.body_size
        # Text standing on a picture is a label of the picture — an axis, a
        # legend, a box in a diagram — unless it reads as a passage: a framed
        # paragraph, or a footnote under an image whose box runs past its clip.
        if b.in_figure and (len(words) < 12 or size < 0.9 * style.body_size):
            continue
        mono = sum(len(s.text) for s in prose if _MONO.search(s.font))
        if mono > 0.5 * sum(len(s.text) for s in prose):
            continue  # code, an algorithm listing
        if len(re.findall(r"[\u4e00-\u9fff]", source)) > 0.3 * len(source):
            continue  # already Chinese
        if re.fullmatch(r"\s*(https?://|www\.)\S+\s*", source) or "@" in source and len(words) <= 4:
            continue
        n += len(tokens)
        for t in tokens:
            t.page = pno
        if len(rows) <= 2 and len(words) <= 16 and prose:
            size = max(size, max(s.size for s in prose))  # SMALL CAPS: the capitals' size
        bold = sum(len(s.text) for s in prose if s.bold) > 0.6 * max(1, sum(len(s.text) for s in prose))
        color = Counter(s.color for s in prose for _ in s.text).most_common(1)[0][0] if prose else 0
        rect = _union([r.spans[0].rect for r in rows] + [s.rect for r in rows for s in r.spans])
        pitches = [rows[i + 1].baseline - rows[i].baseline for i in range(len(rows) - 1)]
        leading = (sorted(pitches)[len(pitches) // 2] / size) if pitches else 1.25
        leading = min(max(leading, 1.2), 1.8)
        # Alignment: centred lines (a title, an author block, a short caption)
        # stay centred. Justified lines are centred too, on their column — what
        # tells them apart is a line that does not start at the left edge.
        starts = [r.spans[0].rect.x0 for r in rows]
        ends = [max(s.rect.x1 for s in r.spans) for r in rows]
        mids = [(a + e) / 2 for a, e in zip(starts, ends)]
        centre = (rect.x0 + rect.x1) / 2
        page_mid = (left + right) / 2
        if all(abs(m - centre) < 3 for m in mids) and (
            (len(rows) > 1 and max(starts) - min(starts) > 6 and len(rows) <= 4)
            or (len(rows) == 1 and abs(centre - page_mid) < 4 and rect.x0 > left + 15)
        ):
            align = "center"
        else:
            # Not justified: Chinese breaks between any two characters, so a
            # ragged edge is at most one character ragged, while justifying
            # stretches only the spaces around the Latin words.
            align = "left"
        indent = max(0.0, rows[0].spans[0].rect.x0 - rect.x0) if len(rows) > 1 and align == "left" and not lined else 0.0
        kind = "heading" if len(rows) <= 2 and (bold or size > style.body_size + 0.9) and len(words) <= 16 else "text"
        out.append(Passage(page=pno, rect=rect, rows=rows, source=source, tokens=tokens, size=size,
                           bold=bold, color=color, align=align, indent=indent, leading=leading, kind=kind))
    return out


def _skip_zones(path: Path) -> Callable[[int, float], bool]:
    """The reference list is left as it is: names, venues and years, nothing to
    translate and much to garble. It ends where the next top-level section — an
    appendix — begins."""
    try:
        secs = pdf.sections(path)
    except Exception:  # noqa: BLE001
        secs = []
    zones: list[tuple[tuple[int, float], tuple[int, float]]] = []
    for i, s in enumerate(secs):
        if _REF_HEAD.match(s.get("title", "")):
            nxt = next((t for t in secs[i + 1:] if t.get("level", 1) <= s.get("level", 1)), None)
            end = (nxt["page"], nxt["y"]) if nxt else (10 ** 6, 0.0)
            zones.append(((s["page"], s["y"]), end))
    sizes: dict[int, float] = {}

    def skip(pno: int, y: float) -> bool:
        if not zones:
            return False
        h = sizes.get(pno)
        if h is None:
            with pdf.open_doc(path) as d:
                h = sizes[pno] = d[pno].rect.height or 1.0
        at = (pno, y / h)
        # The heading itself is translated; what follows it is not.
        return any(a < at < b and not (at[0] == a[0] and abs(at[1] - a[1]) < 0.01) for a, b in zones)

    return skip


# --------------------------------------------------------------------------
# the model
# --------------------------------------------------------------------------

SYSTEM = """You are a senior translator of academic papers into Simplified Chinese, fluent in the paper's field.

Translate each English passage you are given into Simplified Chinese.

Faithfulness — the most important rule:
- Translate everything, sentence by sentence. Do not add, omit, summarise, explain, soften, or reorder content, and never add notes of your own.
- Keep the author's logic and claims exactly; hedges ("may", "roughly", "we believe") and emphasis stay as they are.

Formula tokens:
- Tokens like {v12} stand for formulas, symbols, or superscript marks. Copy every token exactly once, unchanged, at the grammatically right place in the Chinese sentence. Never translate, drop, merge, or invent a token.

Keep unchanged:
- Citations, copied character for character: [12], [3, 7], (Smith et al., 2020), Smith et al. (2020), (Ho & Salimans, 2021) — keep "et al.", "&", the year and the half-width brackets and commas exactly; do not write 等 or full-width brackets inside a citation.
- Person names; affiliations' proper names; URLs, e-mail addresses, code, file names.
- Numbers, units, and names of models, datasets, benchmarks, methods, libraries and metrics (e.g. GPT-4, ImageNet, ResNet-50, BLEU, Adam).
- Abbreviations and acronyms the paper defines (e.g. RL, KL, SGD).
- Numbering: Figure 3 → 图 3, Table 2 → 表 2, Section 4 → 第 4 节, Eq. (5) → 式 (5), Appendix A → 附录 A, Algorithm 1 → 算法 1; section headings keep their numbers ("3.1 Method" → "3.1 方法").

Style:
- Fluent, formal written Chinese academic prose (书面语), with natural Chinese word order rather than English word order; split or join clauses inside a sentence only where Chinese needs it.
- Use the field's standard Chinese terminology and the glossary below, consistently.
- Chinese full-width punctuation for Chinese sentences (，。：；“”（）); keep the original punctuation inside formulas and citations.

Passages are consecutive pieces of the paper, cut where the paper's layout cuts them: one may begin or end mid-sentence at a column or page break. Translate each passage on its own so that, read in order, they form fluent Chinese — do not move words from one passage to another. A heading is translated as a heading. A line break (\n) inside a passage separates lines that must stay separate (an author block, an address): keep the same line breaks.

Reply with JSON only: {"t": {"<id>": "<Chinese translation>", ...}} with exactly the ids you were given."""

GLOSSARY_SYSTEM = """You prepare terminology for translating an academic paper into Simplified Chinese.
From the paper's opening, list the key technical terms of its field and of the paper itself, each with the standard Chinese term a Chinese researcher in this field would use.
Leave out names of models, datasets, methods and people that stay in English. 15–40 terms.
Reply with JSON only: {"terms": [{"en": "...", "zh": "..."}]}"""


_TOKEN = re.compile(r"\{v\d+\}")


def _tokens_ok(src: str, out: str) -> bool:
    return Counter(_TOKEN.findall(src)) == Counter(_TOKEN.findall(out))


def _ask(prompt: str, system: str, provider: str | None, again: bool = False) -> dict:
    from . import llm

    data, _res = llm.complete_json(prompt, system=system, provider=provider, task="translate",
                                   temperature=0.3, max_tokens=8000, remember=True, again=again)
    return data


def glossary(title: str, opening: str, provider: str | None = None) -> list[dict[str, str]]:
    prompt = f"Title: {title}\n\nOpening of the paper:\n{opening[:7000]}"
    try:
        data = _ask(prompt, GLOSSARY_SYSTEM, provider)
    except Exception:  # noqa: BLE001 — a glossary helps; its absence is not a failure
        return []
    terms = data.get("terms") if isinstance(data, dict) else None
    return [t for t in (terms or []) if isinstance(t, dict) and t.get("en") and t.get("zh")][:60]


def _context(title: str, terms: list[dict[str, str]]) -> str:
    gl = "\n".join(f"- {t['en']} → {t['zh']}" for t in terms)
    return f"Paper: {title}\n\nGlossary:\n{gl or '(none)'}\n\n"


def translate_batch(items: list[tuple[str, str]], *, title: str, terms: list[dict[str, str]],
                    provider: str | None = None, again: bool = False) -> dict[str, str]:
    """{id: Chinese} for each (id, English) the model answered. Whether the
    formulas came back is checked by `translate_all`, which can see neighbours."""
    payload = json.dumps({k: v for k, v in items}, ensure_ascii=False, indent=0)
    prompt = _context(title, terms) + "Passages to translate (JSON, id → English):\n" + payload
    data = _ask(prompt, SYSTEM, provider, again=again)
    got = data.get("t") if isinstance(data.get("t"), dict) else data
    out = {}
    for k, src in items:
        zh = got.get(k) if isinstance(got, dict) else None
        if isinstance(zh, str) and zh.strip():
            out[k] = zh.strip()
    return out


def _batches(passages: list[Passage], limit: int = 3200) -> list[list[int]]:
    out: list[list[int]] = []
    cur: list[int] = []
    size = 0
    for i, p in enumerate(passages):
        n = len(p.source)
        # Never between two passages of one sentence (a column or page break):
        # a formula may move from one to the other in Chinese word order.
        open_end = cur and not re.search(r"[.!?:;)\]]\s*$", passages[cur[-1]].source)
        if cur and size + n > limit and not (open_end and size + n < 2 * limit):
            out.append(cur)
            cur, size = [], 0
        cur.append(i)
        size += n
    if cur:
        out.append(cur)
    return out


Translator = Callable[[list[tuple[str, str]], bool], dict[str, str]]


def translate_all(passages: list[Passage], translator: Translator, *, workers: int = 8,
                  on_step: Callable[[int, int], None] | None = None) -> int:
    """Fill each passage's translation. Returns how many were left in English."""
    batches = _batches(passages)
    done = 0
    lock = threading.Lock()

    def ask(items: list[tuple[str, str]], again: bool) -> dict[str, str]:
        # A reply is used only if every formula it was given comes back, once.
        src = dict(items)
        raw = {k: zh for k, zh in (translator(items, again) or {}).items()
               if k in src and isinstance(zh, str) and zh.strip()}
        ok = {k: zh for k, zh in raw.items() if _tokens_ok(src[k], zh)}
        # A sentence broken across a page keeps its formulas between its two
        # halves, but Chinese word order may carry one over the break: two
        # neighbours that together hold every formula once are both right.
        keys = [k for k, _ in items]
        for a, b in zip(keys, keys[1:]):
            if a in ok or b in ok or a not in raw or b not in raw or int(b) != int(a) + 1:
                continue
            if _tokens_ok(src[a] + " " + src[b], raw[a] + " " + raw[b]):
                ok[a], ok[b] = raw[a], raw[b]
        return ok

    def run(idx: list[int]) -> None:
        nonlocal done
        items = [(str(i), passages[i].source) for i in idx]
        got = ask(items, False)
        missing = [(k, s) for k, s in items if k not in got]
        if missing:
            got.update(ask(missing, True))
            missing = [(k, s) for k, s in items if k not in got]
        for k, s in missing if len(items) > 1 else []:
            got.update(ask([(k, s)], True))
        for k, zh in got.items():
            passages[int(k)].translation = zh
        with lock:
            done += 1
            if on_step:
                on_step(done, len(batches))

    with ThreadPoolExecutor(max_workers=max(1, workers), thread_name_prefix="wb-translate") as ex:
        futs = [ex.submit(contextvars.copy_context().run, run, b) for b in batches]
        errors = []
        for f in futs:
            try:
                f.result()
            except Exception as e:  # noqa: BLE001 — one batch failing leaves its passages in English
                errors.append(e)
    if errors and all(not p.translation for p in passages):
        raise errors[0]
    return sum(1 for p in passages if not p.translation)


# --------------------------------------------------------------------------
# writing it back
# --------------------------------------------------------------------------

_CJK = re.compile(r"([⺀-鿿　-〿＀-￯“”‘’]+)")
_PIXEL: bytes | None = None


def _pixel() -> bytes:
    global _PIXEL
    if _PIXEL is None:
        pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 1, 1), 0)
        pix.clear_with(255)
        _PIXEL = pix.tobytes("png")
    return _PIXEL


_CJK_CH = "\u2e80-\u2eff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"


def _spaced(text: str) -> str:
    """A space between Chinese and a Latin word or number, as Chinese
    typesetting does — the model leaves it out about half the time."""
    text = re.sub(rf"([{_CJK_CH}])([A-Za-z0-9\{{])", r"\1 \2", text)
    text = re.sub(rf"([A-Za-z0-9%\}}])([{_CJK_CH}])", r"\1 \2", text)
    return text


def _hex(color: int) -> str:
    return f"#{color:06x}"


def _html(p: Passage, registry: dict[str, Token]) -> str:
    """The translation as HTML: Chinese in the CJK face, Latin in a serif, and
    each formula token an empty box the size of the formula, to be filled in."""
    by_key = registry
    parts: list[str] = []
    for piece in re.split(r"(\{v\d+\}|\n)", _spaced(p.translation)):
        if piece == "\n":
            parts.append("<br/>")
            continue
        if not piece:
            continue
        t = by_key.get(piece)
        if t is not None:
            w = max(t.clip.width, 0.5)
            h = max(t.baseline - t.clip.y0, 0.5)
            parts.append(f'<img id="{piece[1:-1]}" src="px.png" style="width:{w:.2f}pt;height:{h:.2f}pt"/>')
            continue
        for run in _CJK.split(piece):
            if not run:
                continue
            if _CJK.fullmatch(run):
                parts.append(f'<span class="zh">{html.escape(run)}</span>')
            else:
                parts.append(html.escape(run))
    return "<p>" + "".join(parts) + "</p>"


def _css(p: Passage, leading: float | None = None) -> str:
    weight = "bold" if p.bold else "normal"
    indent = f"text-indent:{p.indent:.1f}pt;" if p.indent > 1 else ""
    return (
        f"body, p {{margin:0;padding:0;}}"
        f"p {{font-family:serif;font-size:{p.size:.2f}pt;line-height:{leading or p.leading:.2f};"
        f"color:{_hex(p.color)};font-weight:{weight};text-align:{p.align};{indent}}}"
        f".zh {{font-family:sans-serif;}}"
    )


def render_passage(page, p: Passage, src_doc, archive, registry: dict[str, Token] | None = None) -> float:
    """Lay the translation into the passage's box. Returns the scale it took to fit."""
    box = fitz.Rect(0, 0, p.rect.width + 1.5, p.rect.height + 1.0)
    registry = registry or {t.key: t for t in p.tokens}
    body = _html(p, registry)
    # Chinese runs shorter than the English it replaces, and that room is spent
    # on air between the lines — where the passage still fits at full size.
    for leading in ([1.5, 1.4] if p.leading < 1.4 and len(p.rows) > 1 else []) + [p.leading]:
        story = fitz.Story(body, user_css=_css(p, leading), archive=archive)
        fit = story.fit_scale(box, scale_min=1, scale_max=None)
        if fit.parameter <= 1.0001:
            break
    fit_rect = fitz.Rect(fit.rect)

    def rect_fn(_n, _filled):
        return fit_rect, fit_rect, None

    tmp = story.write_with_links(rect_fn)
    tpage = tmp[0]
    # Where each formula's box was actually drawn, in the order the boxes stand
    # in the text. (The story's own position report is off by a line's ascent.)
    order = [k[1:-1] for k in _TOKEN.findall(p.translation) if k in registry]
    drawn = [fitz.Rect(i["bbox"]) for i in tpage.get_image_info()]
    placed = dict(zip(order, drawn)) if len(drawn) == len(order) else {}
    for img in tpage.get_images(full=True):
        try:
            tpage.delete_image(img[0])
        except Exception:  # noqa: BLE001
            pass
    target = fitz.Rect(p.rect.x0, p.rect.y0, p.rect.x0 + box.width, p.rect.y0 + box.height)
    page.show_pdf_page(target, tmp, 0, keep_proportion=True, overlay=True)
    s = target.width / fit_rect.width if fit_rect.width else 1.0
    for key in order:
        t = registry[f"{{{key}}}"]
        at = placed.get(key)
        if at is None:
            continue
        x0 = target.x0 + at.x0 * s
        base = target.y0 + at.y1 * s
        dst = fitz.Rect(x0, base - (t.baseline - t.clip.y0) * s,
                        x0 + t.clip.width * s, base + (t.clip.y1 - t.baseline) * s)
        if dst.is_empty or t.clip.is_empty:
            continue
        page.show_pdf_page(dst, src_doc, t.page, clip=t.clip, keep_proportion=False, overlay=True)
    tmp.close()
    return s


def _erase(page, passages: list[Passage]) -> None:
    """Take the English, and the formulas that will be copied back, off the page —
    text only: pictures and rules stay."""
    for p in passages:
        if not p.translation:
            continue
        for row in p.rows:
            for s in row.spans:
                r = fitz.Rect(s.rect)
                dy = r.height * 0.2
                page.add_redact_annot(fitz.Rect(r.x0 + 0.2, r.y0 + dy, r.x1 - 0.2, r.y1 - dy), fill=False)
    page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE,
                          graphics=getattr(fitz, "PDF_REDACT_LINE_ART_NONE", 0),
                          text=getattr(fitz, "PDF_REDACT_TEXT_REMOVE", 0))


# --------------------------------------------------------------------------
# the whole paper
# --------------------------------------------------------------------------


def plan(path: Path, pages: range | None = None, *, style: DocStyle | None = None,
         skip: Callable[[int, float], bool] | None = None) -> tuple[list[Passage], DocStyle]:
    """The passages to translate — of the whole PDF, or of `pages`. A chunk is
    planned with the whole document's style and reference zones, passed in so
    they are worked out once."""
    skip = skip or _skip_zones(path)
    passages: list[Passage] = []
    with pdf.open_doc(path) as doc:
        style = style or doc_style(doc)
        n = 0
        for pno in (pages if pages is not None else range(doc.page_count)):
            got = read_page(doc[pno], pno, style, skip_zone=skip, start=n)
            n += sum(len(p.tokens) for p in got)
            passages.extend(got)
    return passages, style


def _formula_source(path: Path, tokens: list[Token]):
    """The original with only its formulas' text left in it.

    A formula is copied in as the original page shown through a clip, and a
    clip hides what is outside it only from the eye: a PDF reader building its
    text layer (pdf.js, the app's own reader) reads the whole page behind every
    clip, so each formula would bring an invisible copy of the English page
    into what you select and find. Every character outside a formula is taken
    out of the copy the clips are cut from; pictures and rules are left alone.
    """
    src = fitz.open(str(path))
    clips: dict[int, list] = {}
    for t in tokens:
        clips.setdefault(t.page, []).append(fitz.Rect(t.clip) + (-0.5, -0.5, 0.5, 0.5))
    for pno, rects in clips.items():
        page = src[pno]
        n = 0
        # One redaction per run of characters between formulas: a page holds
        # thousands of characters, and each redaction costs milliseconds.
        for b in page.get_text("rawdict").get("blocks", []):
            for ln in b.get("lines", []):
                run = None
                for sp in ln.get("spans", []) + [None]:
                    for c in (sp.get("chars", []) if sp else [None]):
                        r = fitz.Rect(c["bbox"]) if c else None
                        keep = r is None or r.is_empty or any(
                            fitz.Point((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2) in k for k in rects)
                        if not keep:
                            run = fitz.Rect(r) if run is None else run | r
                            continue
                        if run is not None:
                            dy = run.height * 0.3
                            page.add_redact_annot(fitz.Rect(run.x0 + 0.3, run.y0 + dy, run.x1 - 0.3, run.y1 - dy), fill=False)
                            n += 1
                            run = None
        if n:
            page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE,
                                  graphics=getattr(fitz, "PDF_REDACT_LINE_ART_NONE", 0),
                                  text=getattr(fitz, "PDF_REDACT_TEXT_REMOVE", 0))
    return src


def write(path: Path, passages: list[Passage], dest: Path, pages: range | None = None) -> dict[str, Any]:
    """The translated PDF, or — given `pages` — just those pages of it, which
    is how a long PDF is written a chunk at a time."""
    registry = {t.key: t for p in passages if p.translation for t in p.tokens}
    src_doc = _formula_source(path, list(registry.values()))
    doc = fitz.open(str(path))
    archive = fitz.Archive()
    archive.add(_pixel(), "px.png")
    shrunk = 0
    by_page: dict[int, list[Passage]] = {}
    for p in passages:
        by_page.setdefault(p.page, []).append(p)
    for pno, ps in by_page.items():
        page = doc[pno]
        _erase(page, ps)
        for p in ps:
            if not p.translation:
                continue
            try:
                if render_passage(page, p, src_doc, archive, registry) < 0.8:
                    shrunk += 1
            except Exception:  # noqa: BLE001 — one passage that will not lay out is not the paper
                continue
    if pages is not None:
        doc.select(list(pages))
    try:
        doc.subset_fonts()
    except Exception:  # noqa: BLE001
        pass
    tmp = dest.with_suffix(".part")
    doc.save(str(tmp), garbage=3, deflate=True)
    doc.close()
    src_doc.close()
    tmp.replace(dest)
    return {"shrunk": shrunk}


#: A long PDF is translated this many pages at a time, each chunk written to
#: disk as it finishes. Writing a whole 569-page book as one document — every
#: page's translation laid in, then fonts subset and saved in one go — took
#: 18 GB and froze the app (the job runs in its process); a chunk is a few
#: hundred MB. And a chunk on disk is never done twice: a failure, a restart
#: or a second press picks up at the first chunk not yet written.
CHUNK_PAGES = 30
#: Past this it is not a paper or a book but something else entirely.
MAX_PAGES = 2000


def too_long(path: Path) -> str:
    """Why this PDF will not be translated, or "" when it will."""
    try:
        with pdf.open_doc(path) as d:
            n = d.page_count
    except Exception:  # noqa: BLE001
        return ""
    if n > MAX_PAGES:
        return f"This PDF has {n} pages — more than the {MAX_PAGES} a translation is made for."
    return ""


def _chunk_dir(src: Path) -> Path:
    return src.with_name(src.stem + ".zh.chunks")


def translate_pdf(path: Path, *, title: str, provider: str | None = None, pid: str = "",
                  translator: Translator | None = None, workers: int = 8,
                  again: bool = False) -> dict[str, Any]:
    """Write `<name>.zh.pdf` beside the paper. Returns what was done.

    Replies are kept, so running it again — after a failure, or once the layout
    code improves — costs nothing for the passages already translated. `again`
    asks the model afresh. A PDF longer than `CHUNK_PAGES` is done a chunk at a
    time, each written to disk before the next starts, then joined."""
    if fitz is None:
        raise pdf.PDFUnavailable("PyMuPDF is not installed")
    path = Path(path)
    if (why := too_long(path)):
        raise ValueError(why)
    _set_progress(pid, stage="reading the layout", done=0, total=0)
    with pdf.open_doc(path) as d:
        n_pages = d.page_count
        style = doc_style(d)
    skip = _skip_zones(path)

    terms: list[dict[str, str]] = []

    def make_translator(opening: str) -> Translator:
        nonlocal terms
        if translator is not None:
            return translator
        if not terms:
            _set_progress(pid, stage="building the glossary")
            terms = glossary(title, opening, provider)

        def tr(items, retry):
            return translate_batch(items, title=title, terms=terms, provider=provider, again=again or retry)
        return tr

    if n_pages <= CHUNK_PAGES:
        passages, _style = plan(path, style=style, skip=skip)
        if not passages:
            raise ValueError("found no English prose in this PDF to translate (a scanned PDF has no text layer)")
        tr = make_translator("\n\n".join(p.source for p in passages[:40]))

        def step(done: int, total: int) -> None:
            _set_progress(pid, stage="translating", done=done, total=total)

        left = translate_all(passages, tr, workers=workers, on_step=step)
        _set_progress(pid, stage="writing the PDF")
        dest = output_path(path)
        info = write(path, passages, dest)
        return {"path": str(dest), "passages": len(passages), "untranslated": left,
                "formulas": sum(len(p.tokens) for p in passages), **info}

    # --- a long PDF, a chunk at a time ---------------------------------------
    cdir = _chunk_dir(path)
    if again and cdir.is_dir():
        for f in cdir.glob("p*.pdf"):
            f.unlink()
    cdir.mkdir(exist_ok=True)
    spans = [range(a, min(a + CHUNK_PAGES, n_pages)) for a in range(0, n_pages, CHUNK_PAGES)]
    (cdir / "chunks.json").write_text(json.dumps({"total": len(spans), "pages": n_pages}), "utf-8")
    gloss = cdir / "glossary.json"
    if translator is None and gloss.exists() and not again:
        try:
            terms = json.loads(gloss.read_text("utf-8"))
        except (OSError, ValueError):
            terms = []

    total_passages = total_left = total_formulas = shrunk = 0
    for i, pages in enumerate(spans):
        out = cdir / f"p{pages.start:05d}-{pages.stop - 1:05d}.pdf"
        label = f"part {i + 1} of {len(spans)} (pages {pages.start + 1}–{pages.stop})"
        if out.exists():
            continue  # written by an earlier run
        _set_progress(pid, stage=f"{label}: reading the layout", done=i, total=len(spans))
        passages, _style = plan(path, pages, style=style, skip=skip)
        if passages:
            tr = make_translator("\n\n".join(p.source for p in passages[:40]))
            if translator is None and terms and not gloss.exists():
                gloss.write_text(json.dumps(terms, ensure_ascii=False), "utf-8")

            def step(done: int, total: int, _label: str = label) -> None:
                _set_progress(pid, stage=f"{_label}: translating {done}/{total}", done=i, total=len(spans))

            total_left += translate_all(passages, tr, workers=workers, on_step=step)
        _set_progress(pid, stage=f"{label}: writing", done=i, total=len(spans))
        info = write(path, passages, out, pages=pages)
        # MuPDF keeps fonts and images it has decoded in a store shared by
        # every document; emptied after each chunk, or it grows chunk by chunk.
        try:
            fitz.TOOLS.store_shrink(100)
        except Exception:  # noqa: BLE001
            pass
        shrunk += info.get("shrunk", 0)
        total_passages += len(passages)
        total_formulas += sum(len(p.tokens) for p in passages)

    _set_progress(pid, stage="joining the parts", done=len(spans), total=len(spans))
    dest = output_path(path)
    joined = fitz.open()
    for pages in spans:
        part = fitz.open(str(cdir / f"p{pages.start:05d}-{pages.stop - 1:05d}.pdf"))
        joined.insert_pdf(part)
        part.close()
    tmp = dest.with_suffix(".part")
    # Every part carries its own subset of the same fonts; merging identical
    # objects keeps the joined file near the size of the original.
    joined.save(str(tmp), garbage=3, deflate=True)
    joined.close()
    tmp.replace(dest)
    # Joined and in place: the parts have done their job.
    for f in cdir.iterdir():
        f.unlink()
    cdir.rmdir()
    return {"path": str(dest), "passages": total_passages, "untranslated": total_left,
            "formulas": total_formulas, "shrunk": shrunk, "chunks": len(spans)}
