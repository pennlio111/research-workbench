"""Reading the links a reader pastes into a question.

"Here is the repo — how large is the MLP?" is a question about a page the
model has never seen. So before the model answers, every link in the question
is fetched and handed over as context, the way the paper itself is:

  github.com/<owner>/<repo>   the README, then the source and config files
                              most likely to hold the answer — ranked by how
                              well their paths and contents match the question
  github.com/.../blob/...     that one file
  anything else               the page, as text

It reads; it does not search. A link the reader gave is a page they chose,
which is a very different thing from a model choosing pages off the web.
"""

from __future__ import annotations

import ipaddress
import re
import socket
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urlparse

from . import metadata

MAX_LINKS = 3
PAGE_CHARS = 24_000
REPO_CHARS = 48_000
FILE_CHARS = 14_000
MAX_FILES = 10
CANDIDATES = 30
EXCERPT_CHARS = 6_000

URL_RE = re.compile(r"https?://[^\s<>()\"'`]+", re.I)

# Where a repo keeps what a question about it is usually after.
_CODE_EXT = (".py", ".yaml", ".yml", ".json", ".toml", ".cfg", ".ini", ".sh", ".md", ".txt",
             ".js", ".ts", ".rs", ".go", ".java", ".c", ".cc", ".cpp", ".h", ".jl", ".r", ".m")
_SKIP = re.compile(r"(^|/)(\.github|node_modules|vendor|third_party|dist|build|__pycache__|\.git)/|"
                   r"(^|/)(package-lock\.json|yarn\.lock|poetry\.lock|LICENSE)", re.I)
_ARCH = re.compile(r"model|net|arch|config|module|layer|mlp|encoder|decoder|head|train|policy|"
                   r"agent|score|embed|controller|actor|critic|main", re.I)
# A question's words, widened to how code spells the same thing.
_EXPAND = {
    "mlp": ["mlp", "linear", "hidden", "sequential", "dense", "feedforward", "ffn"],
    "size": ["dim", "hidden", "size", "width", "layers"],
    "large": ["dim", "hidden", "size", "width", "layers", "params"],
    "layers": ["layers", "num_layers", "n_layers", "depth"],
    "learning": ["lr", "learning_rate"],
    "batch": ["batch_size", "batch"],
    "loss": ["loss", "criterion"],
    "optimizer": ["optim", "adam", "sgd", "lr"],
    "dataset": ["dataset", "dataloader", "data"],
    "embedding": ["embed", "embedding", "dim"],
}
_STOP = {"the", "and", "for", "this", "that", "with", "what", "how", "does", "check", "out",
         "about", "from", "into", "are", "is", "was", "can", "you", "please", "tell", "show"}


def urls_in(text: str) -> list[str]:
    out: list[str] = []
    for m in URL_RE.findall(text or ""):
        u = m.rstrip(".,;:!?)]}")
        if u not in out:
            out.append(u)
    return out[:MAX_LINKS]


def _public(url: str) -> bool:
    """Only the open web. This runs on the reader's machine, and a pasted link
    must not be a way to read whatever else is listening on it."""
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return False
    try:
        for info in socket.getaddrinfo(p.hostname, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                return False
    except (socket.gaierror, ValueError):
        return False
    return True


def terms(question: str) -> list[str]:
    words = [w.lower() for w in re.findall(r"[A-Za-z_][A-Za-z0-9_]{2,}", question)]
    words = [w for w in words if w not in _STOP and not w.startswith("http")]
    out: list[str] = []
    for w in words:
        for t in [w, *_EXPAND.get(w, [])]:
            if t not in out:
                out.append(t)
    return out


# --------------------------------------------------------------------------
# GitHub
# --------------------------------------------------------------------------

_GH = re.compile(r"^https?://(?:www\.)?github\.com/([^/]+)/([^/#?]+)(?:/(tree|blob)/([^/]+)(?:/(.*))?)?", re.I)


def _gh_json(path: str) -> Any:
    r = metadata._get(f"https://api.github.com{path}", headers={
        **metadata.UA, "Accept": "application/vnd.github+json"})
    if r.status_code == 403 and "rate limit" in r.text.lower():
        raise RuntimeError("GitHub's anonymous rate limit is used up for the hour")
    if r.status_code >= 400:
        raise RuntimeError(f"GitHub HTTP {r.status_code}")
    return r.json()


def _raw(owner: str, repo: str, ref: str, path: str) -> str:
    r = metadata._get(f"https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}")
    if r.status_code >= 400:
        return ""
    return r.text


def _read_github(m: re.Match, question: str) -> dict[str, Any]:
    owner, repo, kind, ref, sub = m.group(1), m.group(2).removesuffix(".git"), m.group(3), m.group(4), m.group(5) or ""
    label = f"github.com/{owner}/{repo}"
    if kind == "blob" and ref and sub:
        text = _raw(owner, repo, ref, sub)
        if not text:
            return {"url": m.group(0), "label": f"{label}/{sub}", "error": "that file could not be fetched"}
        return {"url": m.group(0), "label": f"{label}/{sub}", "files": [sub],
                "text": f"### {sub}\n```\n{text[:FILE_CHARS]}\n```"}

    meta = _gh_json(f"/repos/{owner}/{repo}")
    ref = ref or meta.get("default_branch") or "main"
    tree = _gh_json(f"/repos/{owner}/{repo}/git/trees/{ref}?recursive=1").get("tree") or []
    blobs = [t for t in tree if t.get("type") == "blob" and (t.get("size") or 0) < 120_000
             and t["path"].lower().endswith(_CODE_EXT) and not _SKIP.search(t["path"])
             and (not sub or t["path"].startswith(sub.rstrip("/") + "/"))]

    want = terms(question)
    readme = next((t["path"] for t in blobs if re.fullmatch(r"readme(\.\w+)?", t["path"], re.I)), "")

    def path_score(p: str) -> float:
        low = p.lower()
        s = sum(3 for t in want if t in low) + (2 if _ARCH.search(low) else 0)
        s += 1 if low.endswith((".py", ".yaml", ".yml", ".json", ".toml")) else 0
        s -= low.count("/") * 0.3
        s -= 2 if re.search(r"test|example|docs?/|notebook", low) else 0
        return s

    # Wide by path, then narrowed by what is actually inside: a repo calls its
    # network a "controller" as often as a "model", and only the code says so.
    ranked = sorted((t["path"] for t in blobs if t["path"] != readme), key=path_score, reverse=True)[:CANDIDATES]
    with ThreadPoolExecutor(max_workers=10) as pool:
        texts = dict(zip(ranked, pool.map(lambda p: _raw(owner, repo, ref, p), ranked)))

    def hits(p: str) -> int:
        low = texts.get(p, "").lower()
        return sum(min(8, low.count(t)) for t in want)

    chosen = sorted((p for p in ranked if texts.get(p)), key=lambda p: (hits(p), path_score(p)), reverse=True)
    parts = [f"Repository {label} (branch {ref}) — {meta.get('description') or 'no description'}.",
             "Files: " + ", ".join(t["path"] for t in blobs[:150]) + (" …" if len(blobs) > 150 else "")]
    used: list[str] = []
    budget = REPO_CHARS
    if readme:
        body = _raw(owner, repo, ref, readme)[:6000]
        if body:
            parts.append(f"### {readme}\n{body}")
            used.append(readme)
            budget -= len(body)
    for p in chosen[:MAX_FILES]:
        if budget <= 500 or (used and not hits(p)):
            break
        body = excerpt(texts[p], want)[:min(FILE_CHARS, budget)]
        parts.append(f"### {p}\n```\n{body}\n```")
        used.append(p)
        budget -= len(body)
    return {"url": m.group(0), "label": label, "files": used, "text": "\n\n".join(parts)}


def excerpt(text: str, want: list[str], *, around: int = 12) -> str:
    """A file, or — when it is long — the parts of it the question is about.

    A 100 KB trainer would spend the whole budget on one file. Instead each
    line that mentions a question term brings the lines around it, numbered,
    so the answer can quote and place them.
    """
    if len(text) <= EXCERPT_CHARS or not want:
        return text
    lines = text.splitlines()
    rx = re.compile("|".join(re.escape(t) for t in want), re.I)
    keep: set[int] = set(range(min(15, len(lines))))  # imports and the top say what this is
    for i, line in enumerate(lines):
        if rx.search(line):
            keep.update(range(max(0, i - around // 2), min(len(lines), i + around)))
    out, prev = [], -2
    for i in sorted(keep):
        if i != prev + 1:
            out.append("    ...")
        out.append(f"{i + 1:>5}| {lines[i]}")
        prev = i
        if sum(len(x) for x in out) > FILE_CHARS:
            break
    return "\n".join(out)


# --------------------------------------------------------------------------
# anything else
# --------------------------------------------------------------------------

class _Text(HTMLParser):
    SKIP = {"script", "style", "nav", "footer", "header", "noscript", "svg", "form", "aside"}

    def __init__(self) -> None:
        super().__init__()
        self.depth = 0
        self.title = ""
        self._in_title = False
        self.out: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.depth += 1
        if tag == "title":
            self._in_title = True
        if tag in ("p", "br", "div", "li", "h1", "h2", "h3", "h4", "tr", "pre"):
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.depth:
            self.depth -= 1
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self.depth:
            self.out.append(data)


def _read_page(url: str) -> dict[str, Any]:
    r = metadata._get(url)
    if r.status_code >= 400:
        return {"url": url, "label": urlparse(url).netloc, "error": f"HTTP {r.status_code}"}
    ctype = r.headers.get("content-type", "")
    if "pdf" in ctype:
        return {"url": url, "label": urlparse(url).netloc,
                "error": "that link is a PDF — /search it, or add it to the library, to read it"}
    if "html" not in ctype and "text" not in ctype:
        return {"url": url, "label": urlparse(url).netloc, "error": f"not a page ({ctype or 'unknown type'})"}
    if "html" in ctype:
        p = _Text()
        p.feed(r.text)
        text = re.sub(r"\n\s*\n+", "\n\n", re.sub(r"[ \t]+", " ", "".join(p.out))).strip()
        title = " ".join(p.title.split())
    else:
        text, title = r.text, ""
    label = urlparse(url).netloc + urlparse(url).path.rstrip("/")
    return {"url": url, "label": title or label, "text": text[:PAGE_CHARS]}


def read(url: str, question: str = "") -> dict[str, Any]:
    """One link, as context: {url, label, text, files?} or {url, label, error}."""
    if not _public(url):
        return {"url": url, "label": url, "error": "not a public web address"}
    try:
        m = _GH.match(url)
        if m:
            return _read_github(m, question)
        return _read_page(url)
    except Exception as e:  # one bad link must not sink the answer
        return {"url": url, "label": urlparse(url).netloc or url, "error": str(e)[:200]}


def read_all(question: str) -> list[dict[str, Any]]:
    links = urls_in(question)
    if not links:
        return []
    with ThreadPoolExecutor(max_workers=MAX_LINKS) as pool:
        return list(pool.map(lambda u: read(u, question), links))


def as_context(pages: list[dict[str, Any]]) -> str:
    """What the model is given: each link, read, or why it could not be."""
    blocks = []
    for p in pages:
        if p.get("error"):
            blocks.append(f"[web: {p['url']}] could not be read — {p['error']}.")
        else:
            blocks.append(f"[web: {p['url']}]\n{p['text']}")
    return ("Links the reader included in their question, fetched just now:\n\n"
            + "\n\n---\n\n".join(blocks))
