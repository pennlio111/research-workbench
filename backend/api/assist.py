"""Rewrite and tighten: a hand with your own words, in a text box.

Offered on the long text boxes (a project's description and README, a
roadmap, a note, an idea…). It works on what you wrote and nothing else:
same meaning, same language, same markdown, no facts added. The result is
shown beside yours and only replaces it when you say so.

Light work, so it goes to the local model when there is one — or wherever
Settings › Routing points the "rewrite" task.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import settings
from ..services import llm, usage

router = APIRouter(prefix="/assist", tags=["assist"])

MAX_CHARS = 12_000

_MODES = {
    "rewrite": ("Rewrite the text so it reads clearly and well: fix grammar and awkward phrasing, "
                "order the points sensibly, keep the author's voice. Keep every point and detail."),
    "tighten": ("Tighten the text: cut repetition, filler and hedging, and say each point in fewer "
                "words. Keep every point that carries meaning; drop none of the specifics "
                "(names, numbers, links). Aim for roughly half the length or less."),
}

_SYSTEM = (
    "You edit a researcher's own writing. Return only the edited text — no preface, no notes, "
    "no quotation marks around it. Keep the same language as the input (Chinese stays Chinese; "
    "mixed stays mixed). Keep markdown structure (headings, lists, links, code, formulas) and "
    "every link and citation exactly. Do not add facts, claims, examples or sections that are "
    "not in the text."
)


class RewriteIn(BaseModel):
    text: str
    mode: str = "rewrite"
    #: What the box is, for tone: "project description", "README", "note"…
    what: str = ""


def _provider() -> str | None:
    """The routed provider for "rewrite", else the first local one, else the default."""
    chosen = settings.provider_for_task("rewrite")
    if chosen:
        return chosen
    for name, cfg in (settings.load_config().get("providers") or {}).items():
        if (cfg or {}).get("local") or str((cfg or {}).get("base_url", "")).find(":11434") > 0:
            return name
    return None


@router.post("/rewrite")
def rewrite(body: RewriteIn) -> dict[str, Any]:
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "nothing to rewrite")
    if len(text) > MAX_CHARS:
        raise HTTPException(400, f"too long to rewrite in one go ({len(text)} characters; {MAX_CHARS} at most)")
    if body.mode not in _MODES:
        raise HTTPException(400, "mode is rewrite or tighten")
    what = f"The text is a {body.what.strip()}.\n" if body.what.strip() else ""
    prompt = f"{_MODES[body.mode]}\n{what}\nText:\n<<<\n{text}\n>>>"
    try:
        with usage.track("", task="rewrite"):
            p = llm.get_provider(_provider(), task="rewrite")
            if p.is_local:
                # Editing needs no deliberation, and a small local model that
                # thinks by default (qwen3.5) spends its whole budget doing it.
                # Ollama honours this; asked with it, the answer is instant.
                p.cfg = {**p.cfg, "extra_body": {**(p.cfg.get("extra_body") or {}), "reasoning_effort": "none"}}
            res = p.chat([{"role": "system", "content": _SYSTEM}, {"role": "user", "content": prompt}],
                         temperature=0.2, max_tokens=max(600, len(text) // 2 + 400))
    except Exception as e:  # noqa: BLE001 - say what happened, in the box
        raise HTTPException(502, f"the model did not answer — {e}")
    out = llm.strip_thinking(res.text or "").strip()
    # Models sometimes echo the fences or wrap the whole reply in quotes.
    out = out.removeprefix("<<<").removesuffix(">>>").strip()
    if len(out) > 2 and out[0] == out[-1] and out[0] in "\"'“":
        out = out[1:-1].strip()
    if not out:
        raise HTTPException(502, "the model returned nothing")
    return {"text": out, "model": res.model, "provider": res.provider}
