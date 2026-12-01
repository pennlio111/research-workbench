"""The fine read as a short paper: a typeset PDF, kept on disk.

LaTeX when the machine has it (LuaLaTeX, Latin Modern — it reads like the
papers it retells, and handles any Unicode the model writes); otherwise
PyMuPDF lays the same text out on its own, so the button always gives a PDF.

The file is kept beside the paper's PDF (`<name>.fine-read.pdf`) or, for a
paper with none, in the exports folder; it is made again only when the fine
read it was made from has been rewritten.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from .. import settings
from ..models import Paper
from . import ingest

_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_BOLD = re.compile(r"\*\*(.+?)\*\*")
_ITAL = re.compile(r"(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])")
_HEAD = re.compile(r"^((?:[A-Z]|\d+)(?:\.\d+)*\.?)\s+(.+)$")


def path_for(paper: Paper) -> Path:
    src = ingest.pdf_abs_path(paper)
    if src is not None:
        return src.with_name(src.stem + ".fine-read.pdf")
    d = settings.exports_dir() / "fine-read"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{paper.id}.pdf"


def split_heading(h: str) -> tuple[str, str]:
    """'3.2 Proposer design' -> ('3.2', 'Proposer design'); 'Abstract' -> ('', 'Abstract')."""
    m = _HEAD.match(h.strip())
    return (m.group(1).rstrip("."), m.group(2)) if m else ("", h.strip())


def _authors(paper: Paper, most: int = 6) -> str:
    names = [str(a).strip() for a in (paper.authors or []) if str(a).strip()]
    # "Surname, Given" reads as "Given Surname" on a title page.
    names = [" ".join(reversed([x.strip() for x in n.split(",", 1)])) if "," in n else n for n in names]
    return ", ".join(names[:most]) + (" et al." if len(names) > most else "")


def _venue(paper: Paper) -> str:
    return ", ".join(x for x in [paper.venue or "", str(paper.year or "")] if x)


# --------------------------------------------------------------------------
# LaTeX
# --------------------------------------------------------------------------

_TEX = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_",
        "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}


def tex_escape(s: str) -> str:
    return "".join(_TEX.get(ch, ch) for ch in s)


def tex_inline(md: str) -> str:
    """The Markdown the fine read is written in (bold concepts, a rare
    italic, links) as LaTeX — everything else escaped, never interpreted."""
    s = _LINK.sub(r"\1", md)
    out, last = [], 0
    for m in re.finditer(r"\*\*(.+?)\*\*|(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])", s):
        out.append(tex_escape(s[last:m.start()]))
        if m.group(1) is not None:
            out.append(r"\textbf{" + tex_escape(m.group(1)) + "}")
        else:
            out.append(r"\emph{" + tex_escape(m.group(2)) + "}")
        last = m.end()
    out.append(tex_escape(s[last:]))
    return "".join(out).replace('"', "''")


def to_latex(paper: Paper, read: dict[str, Any]) -> str:
    body = []
    abstract = ""
    for s in read.get("sections") or []:
        num, name = split_heading(s.get("heading") or "")
        text = "\n\n".join(tex_inline(p) for p in re.split(r"\n\s*\n", s.get("text") or "") if p.strip())
        if name.lower() == "abstract" and not abstract:
            abstract = text
            continue
        page = int(s.get("page") or 0)
        where = rf"\hfill{{\normalfont\scriptsize\color{{gray}}p.\,{page}}}" if page else ""
        cmd = "section" if s.get("level", 1) == 1 else "subsection"
        label = (rf"{tex_escape(num)}\quad " if num else "") + tex_escape(name)
        body.append(rf"\{cmd}*{{{label}{where}}}" + "\n" + text)
    created = str(read.get("created_at") or "")[:10]
    words = int(read.get("words") or 0)
    return rf"""\documentclass[11pt]{{article}}
\usepackage[a4paper,margin=1in]{{geometry}}
\usepackage{{fontspec}}
\usepackage{{microtype}}
\usepackage{{xcolor}}
\usepackage[hidelinks]{{hyperref}}
\setlength{{\parindent}}{{1.4em}}
\setlength{{\parskip}}{{0pt}}
\linespread{{1.08}}
\pagestyle{{plain}}
\hypersetup{{pdftitle={{{tex_escape(paper.title or "")} — a fine read}}}}
\begin{{document}}
\begin{{center}}
{{\Large\bfseries {tex_escape(paper.title or "Untitled")}\par}}
\vspace{{8pt}}
{{\normalsize {tex_escape(_authors(paper))}\par}}
\vspace{{3pt}}
{{\small\itshape {tex_escape(_venue(paper))}\par}}
\vspace{{10pt}}
{{\footnotesize\color{{gray}} A fine read: the paper retold in its own order, {words:,} words. Written by {tex_escape(str(read.get("model") or "the model"))} on {created}.\par}}
\end{{center}}
\vspace{{6pt}}
{"\\begin{abstract}" + chr(10) + abstract + chr(10) + "\\end{abstract}" if abstract else ""}
{chr(10).join(body)}
\end{{document}}
"""


def _latex(paper: Paper, read: dict[str, Any], out: Path) -> bool:
    engine = shutil.which("lualatex") or shutil.which("xelatex")
    if not engine:
        for p in ("/Library/TeX/texbin/lualatex", "/Library/TeX/texbin/xelatex"):
            if Path(p).exists():
                engine = p
                break
    if not engine:
        return False
    with tempfile.TemporaryDirectory(prefix="wb-fine-") as d:
        tex = Path(d) / "fine.tex"
        tex.write_text(to_latex(paper, read), "utf-8")
        try:
            subprocess.run([engine, "-interaction=nonstopmode", "-halt-on-error", "-no-shell-escape", tex.name],
                           cwd=d, capture_output=True, timeout=120, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return False
        pdf = Path(d) / "fine.pdf"
        if not pdf.exists() or pdf.stat().st_size < 1000:
            return False
        shutil.copyfile(pdf, out)
        return True


# --------------------------------------------------------------------------
# PyMuPDF, when there is no LaTeX
# --------------------------------------------------------------------------

def _html_inline(md: str) -> str:
    import html

    s = html.escape(_LINK.sub(r"\1", md))
    s = _BOLD.sub(r"<b>\1</b>", s)
    return _ITAL.sub(r"<i>\1</i>", s)


def _plain(paper: Paper, read: dict[str, Any], out: Path) -> None:
    import html

    import pymupdf

    parts = [f"<h1>{html.escape(paper.title or 'Untitled')}</h1>",
             f"<p class='au'>{html.escape(_authors(paper))}</p>",
             f"<p class='ve'>{html.escape(_venue(paper))}</p>",
             f"<p class='me'>A fine read: the paper retold in its own order, {int(read.get('words') or 0):,} words.</p>"]
    for s in read.get("sections") or []:
        num, name = split_heading(s.get("heading") or "")
        tag = "h2" if s.get("level", 1) == 1 else "h3"
        parts.append(f"<{tag}>{html.escape((num + '  ' if num else '') + name)}</{tag}>")
        for p in re.split(r"\n\s*\n", s.get("text") or ""):
            if p.strip():
                parts.append(f"<p>{_html_inline(p)}</p>")
    css = ("body{font-family:serif;font-size:11pt;line-height:1.4;text-align:justify}"
           "h1{font-size:17pt;text-align:center;margin-bottom:4pt}.au,.ve,.me{text-align:center;margin:0}"
           ".ve{font-style:italic;font-size:10pt}.me{font-size:8pt;color:gray;margin-bottom:12pt}"
           "h2{font-size:12.5pt;margin:12pt 0 4pt}h3{font-size:11pt;margin:8pt 0 3pt}p{margin:0 0 5pt}")
    story = pymupdf.Story(html="".join(parts), user_css=css)
    writer = pymupdf.DocumentWriter(str(out))
    page = pymupdf.paper_rect("a4")
    where = page + (72, 72, -72, -72)
    more = True
    while more:
        dev = writer.begin_page(page)
        more, _ = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()


def build(paper: Paper, read: dict[str, Any], *, force: bool = False) -> tuple[Path, str]:
    """The PDF of this fine read, made if missing or older than the read.
    Returns (path, engine)."""
    out = path_for(paper)
    made = (read.get("pdf") or {})
    if not force and out.exists() and made.get("of") == read.get("created_at") and made.get("path") == str(out):
        return out, made.get("engine", "")
    out.parent.mkdir(parents=True, exist_ok=True)
    if _latex(paper, read, out):
        return out, "latex"
    _plain(paper, read, out)
    return out, "pymupdf"


def ensure(db, paper: Paper, *, force: bool = False) -> Path | None:
    """The fine read's PDF on disk, made if needed, and the paper told which
    read it was made from — so the next page asked of it is served, not made."""
    read = (paper.meta or {}).get("fine_read")
    if not read:
        return None
    out, engine = build(paper, read, force=force)
    if force or (read.get("pdf") or {}).get("of") != read.get("created_at") or (read.get("pdf") or {}).get("path") != str(out):
        meta = dict(paper.meta or {})
        meta["fine_read"] = {**read, "pdf": {"path": str(out), "of": read.get("created_at"), "engine": engine}}
        paper.meta = meta
        db.commit()
    return out
