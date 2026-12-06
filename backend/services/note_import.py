"""A file made into a note: its words, whatever the format.

Plain text and markdown (and the other text formats — reStructuredText, Org,
LaTeX, CSV…) come in as they are. The rest are read for their text:

  PDF, EPUB          PyMuPDF, page by page
  Word (.docx)       its paragraphs, headings kept as markdown headings
  OpenDocument (.odt) its paragraphs
  HTML               its text, block by block, headings as markdown

The title is the document's first heading when it has one, else its file name.
A PDF's text is the text layer: a scanned page with none comes in empty and is
refused, rather than making an empty note.
"""

from __future__ import annotations

import re
import tempfile
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree as ET

MAX_CHARS = 200_000

TEXT = {".md", ".markdown", ".txt", ".text", ".rst", ".org", ".tex", ".csv", ".tsv", ".json",
        ".yaml", ".yml", ".log", ".adoc", ".textile"}
DOCS = {".pdf", ".epub", ".docx", ".odt", ".html", ".htm"}
IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
ACCEPT = sorted(TEXT | DOCS | IMAGES)


class ImportError_(ValueError):
    pass


def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "gb18030", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _pdf(data: bytes, suffix: str) -> str:
    import pymupdf

    with tempfile.NamedTemporaryFile(suffix=suffix) as f:
        f.write(data)
        f.flush()
        with pymupdf.open(f.name) as doc:
            return "\n\n".join(page.get_text("text").strip() for page in doc).strip()


_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _docx(data: bytes) -> str:
    with tempfile.TemporaryFile() as f:
        f.write(data)
        f.seek(0)
        with zipfile.ZipFile(f) as z:
            root = ET.fromstring(z.read("word/document.xml"))
    out = []
    for p in root.iter(f"{_W}p"):
        text = "".join(t.text or "" for t in p.iter(f"{_W}t")).strip()
        if not text:
            continue
        style = p.find(f"{_W}pPr/{_W}pStyle")
        name = (style.get(f"{_W}val") if style is not None else "") or ""
        m = re.match(r"(?i)heading\s*(\d)|title", name)
        level = int(m.group(1)) if m and m.group(1) else (1 if m else 0)
        out.append(f"{'#' * level} {text}" if level else text)
    return "\n\n".join(out)


def _odt(data: bytes) -> str:
    with tempfile.TemporaryFile() as f:
        f.write(data)
        f.seek(0)
        with zipfile.ZipFile(f) as z:
            root = ET.fromstring(z.read("content.xml"))
    ns = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"
    out = []
    for el in root.iter():
        if el.tag in (f"{ns}h", f"{ns}p"):
            text = "".join(el.itertext()).strip()
            if text:
                lvl = int(el.get(f"{ns}outline-level") or 1) if el.tag == f"{ns}h" else 0
                out.append(f"{'#' * lvl} {text}" if lvl else text)
    return "\n\n".join(out)


class _Html(HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "section", "article", "blockquote", "pre"}
    SKIP = {"script", "style", "head", "nav", "footer"}

    def __init__(self) -> None:
        super().__init__()
        self.out: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):  # noqa: ANN001
        if tag in self.SKIP:
            self.skip += 1
        elif re.fullmatch(r"h[1-6]", tag):
            self.out.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "li":
            self.out.append("\n- ")
        elif tag in self.BLOCK:
            self.out.append("\n\n")

    def handle_endtag(self, tag):  # noqa: ANN001
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        elif re.fullmatch(r"h[1-6]", tag):
            self.out.append("\n\n")

    def handle_data(self, data):  # noqa: ANN001
        if not self.skip:
            self.out.append(data)


def _html(data: bytes) -> str:
    p = _Html()
    p.feed(_decode(data))
    text = "".join(p.out)
    text = re.sub(r"[ \t]+", " ", text)
    return re.sub(r"\n\s*\n\s*\n+", "\n\n", text).strip()


def pdf_pages(data: bytes) -> int:
    import pymupdf

    with pymupdf.open(stream=data, filetype="pdf") as doc:
        return doc.page_count


def read(name: str, data: bytes) -> tuple[str, str]:
    """(title, body) for a file. Raises ImportError_ with what went wrong."""
    suffix = Path(name).suffix.lower()
    try:
        if suffix in (".pdf", ".epub"):
            body = _pdf(data, suffix)
        elif suffix == ".docx":
            body = _docx(data)
        elif suffix == ".odt":
            body = _odt(data)
        elif suffix in (".html", ".htm"):
            body = _html(data)
        elif suffix in TEXT or not suffix:
            body = _decode(data)
        else:
            raise ImportError_(f"{suffix} files cannot be read as a note — try text, markdown, PDF, Word or HTML")
    except ImportError_:
        raise
    except Exception as e:  # noqa: BLE001 - a broken file is said, not raised
        raise ImportError_(f"could not read {name}: {e}") from e
    body = body.strip()
    if not body:
        raise ImportError_(f"{name} has no text to import" + (" (a scanned PDF has none)" if suffix == ".pdf" else ""))
    if len(body) > MAX_CHARS:
        body = body[:MAX_CHARS].rstrip() + "\n\n… (cut here: the file is longer than a note holds)"
    head = re.search(r"^\s*#{1,3}\s+(.+)$", body, re.M)
    title = (head.group(1).strip() if head else Path(name).stem.replace("_", " ").replace("-", " ")).strip()[:200]
    return title, body
