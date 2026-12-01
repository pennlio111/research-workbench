"""Chat provider layer.

One interface, three back-ends. DeepSeek and OpenAI share the OpenAI wire
format; Anthropic gets its own adapter so it can be dropped in later without
touching any caller.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

import httpx

from .. import settings
from . import usage


def _join(messages: list[dict[str, str]]) -> str:
    return "\n".join(m.get("cache_prefix", "") + m.get("content", "") for m in messages)


# The smallest prefix worth marking as cacheable. Anthropic will not cache a
# block below roughly a thousand tokens and charges a small premium for writing
# one, so marking a short prompt costs money and saves none.
MIN_CACHE_CHARS = 4_000


def with_cache_prefix(prompt: str, prefix: str) -> dict[str, str]:
    """A user message split into the part worth caching and the part that varies.

    The guide reads one paper two or three times — once for the story, once for
    the argument outline, sometimes again for the route — and every pass sends
    the entire paper. The document is byte-identical across them and the
    instructions are not, so the document is declared as a cache prefix and the
    later passes stop paying to re-read it.

    The split is done by prefix match rather than by rebuilding the prompt,
    because the prompt builders already lead with the document and the one thing
    that must never happen is the two halves drifting apart.
    """
    if prefix and len(prefix) >= MIN_CACHE_CHARS and prompt.startswith(prefix):
        return {"role": "user", "content": prompt[len(prefix):], "cache_prefix": prefix}
    return {"role": "user", "content": prompt}

TIMEOUT = httpx.Timeout(connect=15.0, read=300.0, write=60.0, pool=15.0)


class LLMError(RuntimeError):
    pass


class NotJSON(LLMError):
    """The model answered, and what it said could not be read as JSON."""


@dataclass
class ChatResult:
    text: str
    model: str
    provider: str
    usage: dict = field(default_factory=dict)
    #: Kept from the last time this was asked; nothing was spent on it now.
    cached: bool = False
    #: What this reply is kept under, where it is.
    key: str = ""


@dataclass
class Chunk:
    """One piece of a streamed reply.

    `kind` is "content" — the answer itself — or "thought", the scratchpad a
    reasoning model writes before it. The two are kept apart rather than
    concatenated because only one of them is the answer, and both are handed to
    the caller because a reader waiting half a minute deserves to see which one
    is happening. "restart" says everything streamed before it was abandoned.
    """

    text: str
    kind: str = "content"


# A message is text and, optionally, the pictures it is about: a list of
# `{"media_type": "image/png", "data": "<base64>"}`. Each back-end turns those
# into whatever its own wire format calls an image, so nothing above this layer
# has to know which one it is talking to.
Message = dict[str, Any]

# Some servers inline a reasoning model's scratchpad in the content instead of
# putting it in its own field. It is never part of the answer.
_THINK = re.compile(r"<(think|thinking|reasoning)>.*?</\1>", re.S | re.I)


def strip_thinking(text: str) -> str:
    return _THINK.sub("", text or "").strip()


def _image_parts(images: list[dict], text: str) -> list[dict]:
    """A message as an OpenAI content array: the pictures, then the question.

    That order because the question is almost always *about* the pictures, and
    a model reads its context forwards — "what is wrong with this plot?" put
    before the plot is a question it cannot yet look at. Every vision model's
    own prompt format leads with the image, so this matches it.
    """
    parts: list[dict] = [
        {"type": "image_url",
         "image_url": {"url": f"data:{i.get('media_type') or 'image/png'};base64,{i['data']}"}}
        for i in images if i.get("data")
    ]
    if text or not parts:
        parts.append({"type": "text", "text": text})
    return parts

# base_url -> model id, so a local server is only interrogated once per process.
_LOCAL_MODEL_CACHE: dict[str, str] = {}


class ChatProvider:
    kind = "base"

    def __init__(self, name: str, cfg: dict):
        self.name = name
        self.cfg = cfg
        self.model = cfg.get("model") or ""
        self.base_url = (cfg.get("base_url") or "").rstrip("/")
        self.is_local = bool(cfg.get("local"))
        # Reasoning models spend tokens thinking before they write anything, and
        # that spend comes out of max_tokens. Without headroom the answer gets
        # truncated to nothing and the call looks like it silently failed.
        self.headroom = int(cfg.get("reasoning_headroom") or 0)
        # Self-hosted servers ignore the bearer token but most still want the
        # header present, so send a placeholder rather than demanding a key.
        self.api_key = cfg.get("api_key") or ("local" if self.is_local else "")
        if self.is_local and not self.base_url:
            raise LLMError(
                f"Provider '{name}' has no server URL. Point it at your box in Settings "
                f"(e.g. http://localhost:11434/v1) or set LOCAL_LLM_BASE_URL."
            )
        if not self.is_local and not (cfg.get("api_key") or ""):
            raise LLMError(
                f"No API key for provider '{name}'. Add one in Settings → Providers, "
                f"or set {name.upper()}_API_KEY."
            )

    def chat(self, messages: list[Message], **kw) -> ChatResult:  # pragma: no cover - abstract
        raise NotImplementedError

    def stream(self, messages: list[Message], **kw) -> Iterator[Chunk]:  # pragma: no cover
        raise NotImplementedError


class OpenAICompatProvider(ChatProvider):
    """DeepSeek, OpenAI, and anything else speaking /chat/completions."""

    kind = "openai"

    def _resolve_model(self) -> str:
        """A self-hosted server usually has exactly one model loaded, so asking
        it beats making you type the name after every swap."""
        if self.model:
            return self.model
        if not self.is_local:
            raise LLMError(f"provider '{self.name}' has no model configured")
        cached = _LOCAL_MODEL_CACHE.get(self.base_url)
        if cached:
            self.model = cached
            return cached
        try:
            found = list_models(self.name)
        except LLMError as e:
            raise LLMError(
                f"No model set for '{self.name}' and {self.base_url} did not answer: {e}"
            ) from e
        if not found:
            raise LLMError(f"{self.base_url} reports no loaded models — start one, then retry")
        _LOCAL_MODEL_CACHE[self.base_url] = found[0]
        self.model = found[0]
        return self.model

    @staticmethod
    def _flatten(messages):
        """Back to plain strings, document first.

        There is no cache_control on this wire format. Servers that cache do it
        by longest common prefix — DeepSeek automatically, vLLM and SGLang with
        prefix caching on — so what matters here is only that the invariant part
        comes first, which is exactly where the split put it.
        """
        out = []
        for m in messages:
            text = (m.get("cache_prefix") or "") + (m.get("content") or "")
            # A message carrying pictures is the one exception to "back to plain
            # strings": a content array is the only shape this wire format has
            # for an image, so such a message gets one.
            if m.get("images"):
                out.append({"role": m["role"], "content": _image_parts(m["images"], text)})
            else:
                out.append({"role": m["role"], "content": text})
        return out

    def _payload(self, messages, temperature, max_tokens, json_mode, stream):
        body = {
            "model": self._resolve_model(),
            "messages": self._flatten(messages),
            "temperature": temperature,
            "max_tokens": max_tokens + self.headroom,
            "stream": stream,
        }
        if json_mode:
            body["response_format"] = {"type": "json_object"}
        # Fields this wire format has no common name for — DeepSeek's `thinking`
        # switch, vLLM's `chat_template_kwargs` — passed through from config.
        body.update(self.cfg.get("extra_body") or {})
        return body

    def chat(self, messages, *, temperature=0.3, max_tokens=3000, json_mode=False, model=None) -> ChatResult:
        # A reasoning model can spend its whole allowance thinking and return an
        # empty answer. That is a budget problem, not a refusal, so it gets one
        # more attempt with room to finish before anyone is told it failed.
        budget = max_tokens
        for attempt in (0, 1):
            res, why = self._chat_once(messages, temperature, budget, json_mode, model)
            if res is not None:
                return res
            if attempt == 0 and self.headroom:
                budget = min(budget * 2, 16000)
                continue
            raise LLMError(why)
        raise LLMError(f"{self.name}: no answer")  # unreachable, keeps the type honest

    def _chat_once(self, messages, temperature, max_tokens, json_mode, model):
        """One round trip. Returns (result, None) or (None, why it was empty)."""
        body = self._payload(messages, temperature, max_tokens, json_mode, False)
        if model:
            body["model"] = model
        started = time.monotonic()
        try:
            r = httpx.post(
                f"{self.base_url}/chat/completions",
                headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                json=body,
                timeout=TIMEOUT,
            )
        except httpx.HTTPError as e:
            raise LLMError(f"{self.name}: request failed — {e}") from e
        if r.status_code >= 400:
            raise LLMError(f"{self.name}: HTTP {r.status_code} — {r.text[:400]}")
        data = r.json()
        try:
            choice = data["choices"][0]
            message = choice["message"]
            text = strip_thinking(message.get("content") or "")
        except (KeyError, IndexError) as e:
            raise LLMError(f"{self.name}: unexpected response shape — {str(data)[:300]}") from e
        served = data.get("model", body["model"])
        u = data.get("usage") or {}
        thought = message.get("reasoning") or message.get("reasoning_content") or ""
        # Charged before the answer is judged: a call that thought itself out of
        # a reply still spent the tokens, and a ledger that quietly drops the
        # failures understates what the work actually cost.
        usage.record(
            provider=self.name, model=served, is_local=self.is_local,
            prompt_tokens=u.get("prompt_tokens") or usage.approx_tokens(_join(messages)),
            completion_tokens=u.get("completion_tokens") or usage.approx_tokens(text + thought),
            cached_tokens=usage.cached_tokens(u),
            estimated=not u.get("prompt_tokens"),
            seconds=time.monotonic() - started,
        )
        if not text.strip() and (thought or choice.get("finish_reason") == "length"):
            return None, (
                f"{self.name} ({body['model']}) used its whole token budget on reasoning and "
                f"returned no answer, twice. Raise 'reasoning_headroom' for this provider in "
                f"Settings, or send this job to a different model."
            )
        return ChatResult(text=text, model=served, provider=self.name, usage=u), None

    def stream(self, messages, *, temperature=0.6, max_tokens=3000, model=None) -> Iterator[Chunk]:
        body = self._payload(messages, temperature, max_tokens, False, True)
        if model:
            body["model"] = model
        # Ask for a final usage frame; providers that ignore it fall back to an
        # estimate rather than reporting nothing.
        body["stream_options"] = {"include_usage": True}
        started = time.monotonic()
        produced: list[str] = []
        thought: list[str] = []
        counted: dict[str, int] = {}
        served = {"model": body["model"]}
        # A reader who closes the tab mid-answer still spent whatever had been
        # generated by then, so the ledger entry is written on the way out
        # however the stream ends — but only if the call actually produced
        # something. A rejected request costs nothing and records nothing.
        try:
            yield from self._stream_frames(body, produced, thought, counted, served)
            if not "".join(produced).strip() and thought:
                yield from self._answer_without_thinking(body, produced, thought, counted, served)
        finally:
            if produced or thought or counted:
                usage.record(
                    provider=self.name, model=served["model"], is_local=self.is_local,
                    prompt_tokens=counted.get("prompt_tokens") or usage.approx_tokens(_join(messages)),
                    # Thinking is billed like anything else, and on the models
                    # that do it worst it is most of the bill.
                    completion_tokens=counted.get("completion_tokens")
                    or usage.approx_tokens("".join(produced) + "".join(thought)),
                    cached_tokens=counted.get("cached_tokens", 0),
                    estimated=not counted.get("prompt_tokens"),
                    seconds=time.monotonic() - started,
                )

    def _answer_without_thinking(self, body: dict, produced: list[str], thought: list[str],
                                 counted: dict, served: dict) -> Iterator[Chunk]:
        """Second attempt for a model that reasoned until the budget ran out.

        Nothing about that looks like a failure on the wire — the stream just
        ends — so left alone it hands back a blank answer and calls it success.
        Ollama honours `reasoning_effort: "none"` on the models that overthink
        worst (qwen3.5 will spend six thousand tokens deciding how to say hello),
        so the recovery is to ask again with thinking switched off.
        """
        yield Chunk("", kind="restart")
        thought.clear()
        yield from self._stream_frames(dict(body, reasoning_effort="none"),
                                       produced, thought, counted, served)
        if not "".join(produced).strip():
            raise LLMError(
                f"{self.name} ({served['model']}) spent its whole {body['max_tokens']}-token "
                f"budget reasoning and never wrote an answer, with thinking both on and off. "
                f"Raise 'reasoning_headroom' for this provider in Settings, or ask a "
                f"different model."
            )

    def _stream_frames(self, body: dict, produced: list[str], thought: list[str],
                       counted: dict, served: dict) -> Iterator[Chunk]:
        """The wire loop. Kept apart so `stream` owns the accounting alone."""
        seen: dict[str, int] = {}
        try:
            with httpx.stream(
                "POST",
                f"{self.base_url}/chat/completions",
                headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                json=body,
                timeout=TIMEOUT,
            ) as r:
                if r.status_code >= 400:
                    raise LLMError(f"{self.name}: HTTP {r.status_code} — {r.read().decode('utf-8', 'replace')[:400]}")
                for line in r.iter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if chunk == "[DONE]":
                        break
                    try:
                        frame = json.loads(chunk)
                    except json.JSONDecodeError:
                        continue
                    if frame.get("model"):
                        served["model"] = frame["model"]
                    if frame.get("usage"):
                        seen.clear()
                        seen.update(frame["usage"])
                    try:
                        delta = frame["choices"][0].get("delta", {})
                    except (KeyError, IndexError):
                        continue
                    piece = delta.get("content")
                    if piece:
                        produced.append(piece)
                        yield Chunk(piece)
                    # A reasoning model writes its scratchpad to its own field
                    # and nothing else for as long as it takes. Passing it on is
                    # what turns a thirty-second dead spinner into visible work —
                    # and what gives the caller something to interrupt.
                    musing = delta.get("reasoning") or delta.get("reasoning_content")
                    if musing:
                        thought.append(musing)
                        yield Chunk(musing, kind="thought")
        except httpx.HTTPError as e:
            # Without this the panel shows "ReadTimeout: timed out", which says
            # nothing about which model, on which box, or what to do next. The
            # common cause is benign and self-correcting — a local model being
            # pulled into VRAM for the first time takes longer than any sensible
            # read timeout — and the second most common one is a runner that has
            # stopped answering, which needs a person. The message has to leave
            # room for both.
            raise LLMError(
                f"{self.name} ({body.get('model')}) did not answer — {e}. A local model can "
                f"take minutes to load the first time it is asked, so this is worth one retry; "
                f"if it keeps happening the model is not serving and another one will have to "
                f"take the question."
            ) from e
        finally:
            # Per attempt, added up: a retry does not make the first one free.
            for k in ("prompt_tokens", "completion_tokens"):
                if seen.get(k):
                    counted[k] = counted.get(k, 0) + seen[k]
            if seen:
                counted["cached_tokens"] = counted.get("cached_tokens", 0) + usage.cached_tokens(seen)


class AnthropicProvider(ChatProvider):
    kind = "anthropic"

    @staticmethod
    def _split(messages: list[Message]) -> tuple[str, list[Message]]:
        """System text out, and the rest turned into content blocks.

        Anthropic is the one back-end that will not cache a prefix unless it is
        told to, so this is where the split actually earns anything: the
        document becomes its own block carrying `cache_control`, and every later
        pass over the same paper reads it from the cache instead of paying for
        the prefill again.
        """
        system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
        rest: list[Message] = []
        for m in messages:
            if m["role"] == "system":
                continue
            prefix = m.get("cache_prefix")
            images = m.get("images") or []
            text = m.get("content", "")
            if not prefix and not images:
                rest.append({"role": m["role"], "content": text})
                continue
            blocks: list[dict] = [
                {"type": "image", "source": {"type": "base64",
                                             "media_type": i.get("media_type") or "image/png",
                                             "data": i["data"]}}
                for i in images if i.get("data")
            ]
            if prefix:
                blocks.append({"type": "text", "text": prefix,
                               "cache_control": {"type": "ephemeral"}})
            # An empty text block is rejected outright, so a picture asked about
            # in silence still needs a word beside it.
            if text or not blocks:
                blocks.append({"type": "text", "text": text or "Look at this."})
            rest.append({"role": m["role"], "content": blocks})
        return system, rest

    @staticmethod
    def _uncached(messages: list[Message]) -> list[Message]:
        """The same call with nothing marked — the fallback when a deployment
        rejects `cache_control` rather than ignoring it."""
        return [{"role": m["role"],
                 "content": m.get("cache_prefix", "") + m.get("content", ""),
                 **({"images": m["images"]} if m.get("images") else {})}
                for m in messages]

    def chat(self, messages, *, temperature=0.3, max_tokens=3000, json_mode=False, model=None) -> ChatResult:
        system, rest = self._split(messages)
        body = {"model": model or self.model, "max_tokens": max_tokens,
                "temperature": temperature, "messages": rest}
        if system:
            body["system"] = system
        started = time.monotonic()
        try:
            r = httpx.post(
                f"{self.base_url}/v1/messages",
                headers={
                    "x-api-key": self.api_key,
                    "anthropic-version": "2023-06-01",
                    "Content-Type": "application/json",
                },
                json=body,
                timeout=TIMEOUT,
            )
        except httpx.HTTPError as e:
            raise LLMError(f"{self.name}: request failed — {e}") from e
        if r.status_code >= 400:
            # A deployment that does not know about prompt caching should cost
            # the caller a slower call, never a failed one.
            if "cache_control" in r.text and any("cache_prefix" in m for m in messages):
                return self.chat(self._uncached(messages), temperature=temperature,
                                 max_tokens=max_tokens, json_mode=json_mode, model=model)
            raise LLMError(f"{self.name}: HTTP {r.status_code} — {r.text[:400]}")
        data = r.json()
        text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        u = data.get("usage") or {}
        served = data.get("model", body["model"])
        usage.record(
            provider=self.name, model=served, is_local=self.is_local,
            prompt_tokens=(u.get("input_tokens", 0)
                           + u.get("cache_read_input_tokens", 0)
                           + u.get("cache_creation_input_tokens", 0))
                          or usage.approx_tokens(_join(messages)),
            completion_tokens=u.get("output_tokens") or usage.approx_tokens(text),
            cached_tokens=usage.cached_tokens(u),
            estimated=not u.get("input_tokens"),
            seconds=time.monotonic() - started,
        )
        return ChatResult(text=text, model=served, provider=self.name, usage=u)

    def stream(self, messages, *, temperature=0.6, max_tokens=3000, model=None) -> Iterator[Chunk]:
        system, rest = self._split(messages)
        body = {"model": model or self.model, "max_tokens": max_tokens,
                "temperature": temperature, "messages": rest, "stream": True}
        if system:
            body["system"] = system
        with httpx.stream(
            "POST",
            f"{self.base_url}/v1/messages",
            headers={"x-api-key": self.api_key, "anthropic-version": "2023-06-01",
                     "Content-Type": "application/json"},
            json=body,
            timeout=TIMEOUT,
        ) as r:
            if r.status_code >= 400:
                raise LLMError(f"{self.name}: HTTP {r.status_code} — {r.read().decode('utf-8', 'replace')[:400]}")
            for line in r.iter_lines():
                if not line or not line.startswith("data:"):
                    continue
                try:
                    evt = json.loads(line[5:].strip())
                except json.JSONDecodeError:
                    continue
                if evt.get("type") == "content_block_delta":
                    d = evt.get("delta") or {}
                    if d.get("text"):
                        yield Chunk(d["text"])
                    if d.get("thinking"):
                        yield Chunk(d["thinking"], kind="thought")


_KINDS = {"openai": OpenAICompatProvider, "anthropic": AnthropicProvider}


def get_provider(name: str | None = None, *, task: str | None = None) -> ChatProvider:
    """Resolve a provider by explicit name, else by task routing, else default."""
    if name is None and task:
        name = settings.provider_for_task(task)
    name, cfg = settings.provider_config(name)
    cls = _KINDS.get(cfg.get("kind", "openai"), OpenAICompatProvider)
    return cls(name, cfg)


# --------------------------------------------------------------------------
# context windows
# --------------------------------------------------------------------------
#
# How much document a model can be given is a property of the model, not a
# constant. Getting this wrong in either direction is a real failure: too small
# and the reader's question about page 18 is answered from a context that
# stopped at page 12, and the model — with no way to tell "not sent" from "does
# not exist" — reports the paper as ending there; too large and a local server
# with a 4k window silently drops the front of the prompt or refuses the call.
#
# Matched longest-prefix-first against the model id, lowercased.
_CONTEXT_TOKENS: tuple[tuple[str, int], ...] = (
    ("deepseek-reasoner", 64_000),
    ("deepseek-chat", 64_000),
    ("deepseek-flash", 1_000_000),
    ("deepseek-v4", 1_000_000),
    ("deepseek", 64_000),
    ("claude-", 200_000),
    ("gpt-4o", 128_000),
    ("gpt-4.1", 1_000_000),
    ("gpt-5", 400_000),
    ("o3", 200_000),
    ("o4", 200_000),
    ("gpt-4-turbo", 128_000),
    ("gpt-4", 8_192),
    ("gpt-3.5", 16_385),
    ("qwen3", 32_768),
    ("qwen2.5", 32_768),
    ("qwen", 32_768),
    ("llama-3.1", 131_072),
    ("llama3.1", 131_072),
    ("llama-3", 8_192),
    ("llama3", 8_192),
    ("mistral", 32_768),
    ("mixtral", 32_768),
    ("gemma", 8_192),
    ("phi", 16_384),
)

# A self-hosted server's advertised window is not the served one: Ollama
# defaults to a 4k `num_ctx` regardless of what the weights support, so an
# unrecognised local model is assumed small until told otherwise.
_DEFAULT_LOCAL_TOKENS = 8_192
_DEFAULT_CLOUD_TOKENS = 32_000

# English prose runs about 4 chars per token; 3.6 leaves the estimate on the
# safe side of a hard limit rather than the expensive side.
_CHARS_PER_TOKEN = 3.6


def context_tokens(name: str | None = None, model: str | None = None) -> int:
    """The usable context window, in tokens, for a provider/model pair.

    An explicit `context_tokens` in the provider's config always wins — it is
    the only thing that can know a local server was started with `num_ctx`
    raised, and it is the escape hatch when this table is out of date.
    """
    try:
        _n, cfg = settings.provider_config(name)
    except KeyError:
        cfg = {}
    override = cfg.get("context_tokens")
    if override:
        try:
            return max(2_000, int(override))
        except (TypeError, ValueError):
            pass
    mid = (model or cfg.get("model") or "").lower()
    best = ""
    found = 0
    for prefix, size in _CONTEXT_TOKENS:
        if prefix in mid and len(prefix) > len(best):
            best, found = prefix, size
    if cfg.get("local"):
        # What the weights support and what the server serves are different
        # numbers, and only the second one matters. Ollama in particular caps
        # `num_ctx` at 4k unless it was started otherwise, so a local box is
        # held to the conservative floor until the config says it was raised.
        return min(found or _DEFAULT_LOCAL_TOKENS, _DEFAULT_LOCAL_TOKENS)
    return found or _DEFAULT_CLOUD_TOKENS


def context_chars(name: str | None = None, model: str | None = None, *,
                  reserve_tokens: int = 3_000) -> int:
    """The window as a character budget for prompt text.

    `reserve_tokens` is what the answer and the rest of the prompt need to live
    on; the caller subtracts its own fixed blocks from what comes back.
    """
    usable = max(1_000, context_tokens(name, model) - reserve_tokens)
    return int(usable * _CHARS_PER_TOKEN)


# --------------------------------------------------------------------------
# what a model can see
# --------------------------------------------------------------------------
#
# Handing a picture to a text-only model is not an error anywhere on the wire.
# Ollama quietly drops the image parts and answers from the words alone; the
# hosted APIs mostly reject the shape with a complaint that says nothing about
# what actually went wrong. The first of those is the dangerous one: the reader
# gets a confident answer about a figure that nobody looked at, and there is
# nothing in it to say so.
#
# So "can this model see?" is asked before the call rather than discovered
# after it. Matched as substrings against the lowercased model id, the same way
# the context table above works, and overridable per provider with
# `"vision": true` for a model this list has not heard of yet. The override is
# for a one-model back-end; a box serving several is better left to the list,
# which can tell them apart.
_VISION_MODELS: tuple[str, ...] = (
    # weights you can run yourself
    # Qwen 3.5 is multimodal at every size (its Ollama builds report "vision").
    "qwen3.5", "qwen3-vl", "qwen2.5-vl", "qwen2-vl", "qwen-vl", "llava", "llama3.2-vision",
    "llama-3.2-vision", "minicpm-v", "pixtral", "internvl", "moondream", "gemma3",
    "granite3.2-vision", "mistral-small3.1", "mistral-small3.2", "glm-4v", "glm-4.1v",
    "deepseek-vl", "deepseek-ocr",
    # hosted
    "gpt-4o", "gpt-4.1", "gpt-4-turbo", "gpt-5", "o3", "o4-mini", "claude-", "gemini-",
    "deepseek-flash",
)


def can_see(name: str | None = None, model: str | None = None) -> bool:
    """Whether this provider/model pair can be handed a picture."""
    try:
        _n, cfg = settings.provider_config(name)
    except KeyError:
        cfg = {}
    if "vision" in cfg:
        return bool(cfg["vision"])
    mid = (model or cfg.get("model") or "").lower()
    return any(v in mid for v in _VISION_MODELS)


# base_url -> (when, models). Routing may have to ask a local box what it is
# serving, and that is a network call on the reader's critical path; the answer
# only changes when something is pulled.
_SERVED_CACHE: dict[str, tuple[float, list[str]]] = {}
_SERVED_TTL = 120.0


def _served(name: str) -> list[str]:
    try:
        _n, cfg = settings.provider_config(name)
    except KeyError:
        return []
    base = (cfg.get("base_url") or "").rstrip("/")
    if not base:
        return []
    hit = _SERVED_CACHE.get(base)
    now = time.monotonic()
    if hit and now - hit[0] < _SERVED_TTL:
        return hit[1]
    try:
        found = list_models(name)
    except LLMError:
        found = []
    _SERVED_CACHE[base] = (now, found)
    return found


def vision_models(name: str) -> list[str]:
    """Which of the models this provider serves can read an image.

    Used by the panel to say so before anything is sent — knowing that the
    model in the picker cannot see is worth more before the question than
    after it.
    """
    seen = []
    cfg_model = ""
    try:
        _n, cfg = settings.provider_config(name)
        cfg_model = (cfg.get("model") or "").strip()
    except KeyError:
        cfg = {}
    for m in ([cfg_model] if cfg_model else []) + _served(name):
        if m and m not in seen and can_see(name, m):
            seen.append(m)
    return seen


def vision_route(name: str | None = None, model: str | None = None) -> tuple[str, str, str]:
    """The provider and model that can actually look at the picture, and why.

    The third value is empty when the reader's own choice was kept, and
    otherwise says what was swapped for what. It is not optional: an answer
    written by a different model than the one showing in the picker is
    something the reader has to be told rather than left to work out from the
    tone of the prose.

    Order of preference is the least surprising one — what was asked for, then
    whatever the *Pictures* routing points at, then another model on the same
    box (no new dependency, same cost), then anything else set up here.
    """
    if can_see(name, model):
        return (name or ""), (model or ""), ""

    cfg = settings.load_config()
    order: list[str] = []
    for cand in [settings.provider_for_task("vision"), name] + list(cfg.get("providers") or {}):
        if cand and cand not in order:
            order.append(cand)

    for cand in order:
        if not provider_ready(cand):
            continue
        for served in vision_models(cand):
            was = model or name or "the default model"
            return cand, served, f"{was} cannot read images — the picture went to {served}"

    raise LLMError(
        "None of the models set up here can read a picture. Point Settings → Routing → "
        "Pictures at one that can — a local box can pull qwen3-vl — or ask without the "
        "screenshot."
    )


def provider_ready(name: str | None = None) -> bool:
    try:
        _n, cfg = settings.provider_config(name)
    except KeyError:
        return False
    if cfg.get("local"):
        return bool(cfg.get("base_url"))
    return bool(cfg.get("api_key"))


def list_models(name: str) -> list[str]:
    """Ask an OpenAI-compatible server what it is serving.

    The main use is discovering what the local box currently has loaded —
    vLLM, Ollama and LM Studio all answer GET /models.
    """
    _n, cfg = settings.provider_config(name)
    if cfg.get("kind") == "anthropic":
        return []
    base = (cfg.get("base_url") or "").rstrip("/")
    if not base:
        return []
    key = cfg.get("api_key") or ("local" if cfg.get("local") else "")
    try:
        r = httpx.get(
            f"{base}/models",
            headers={"Authorization": f"Bearer {key}"} if key else {},
            timeout=httpx.Timeout(10.0),
        )
    except httpx.HTTPError as e:
        raise LLMError(f"{name}: cannot reach {base} — {e}") from e
    if r.status_code >= 400:
        raise LLMError(f"{name}: HTTP {r.status_code} from {base}/models")
    data = r.json()
    items = data.get("data") if isinstance(data, dict) else data
    out = []
    for it in items or []:
        mid = it.get("id") if isinstance(it, dict) else str(it)
        if mid:
            out.append(mid)
    return out


def check_provider(name: str) -> dict:
    """One-shot reachability probe used by the Settings panel."""
    try:
        models = list_models(name)
    except LLMError as e:
        models = []
        list_err = str(e)
    else:
        list_err = ""
    try:
        p = get_provider(name)
        res = p.chat(
            [{"role": "user", "content": "Reply with the single word: ready"}],
            temperature=0.0,
            # Generous on purpose: a reasoning model needs room to think before
            # it can say one word, and a stingy probe reports a false failure.
            max_tokens=512,
        )
        return {"ok": True, "provider": name, "model": res.model, "reply": res.text.strip()[:40],
                "models": models}
    except LLMError as e:
        return {"ok": False, "provider": name, "error": str(e), "models": models,
                "models_error": list_err}


# --------------------------------------------------------------------------
# convenience wrappers
# --------------------------------------------------------------------------


def complete(prompt: str, *, system: str = "", provider: str | None = None,
             task: str | None = None, temperature: float = 0.3,
             max_tokens: int = 3000, cache_prefix: str = "") -> ChatResult:
    p = get_provider(provider, task=task)
    msgs: list[Message] = []
    if system:
        msgs.append({"role": "system", "content": system})
    msgs.append(with_cache_prefix(prompt, cache_prefix))
    return p.chat(msgs, temperature=temperature, max_tokens=max_tokens)


_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.S)


def _mend(text: str) -> str:
    """JSON with the slips models make in it put right, where they can be told
    for certain; anything else is left as it is, to be refused.

    DeepSeek closes the whole object a brace early and carries on with its next
    key, about two guided reads in five of one paper: the reply is all there,
    with one brace too many. Formulas bring in backslashes that escape nothing.
    """
    for _ in range(40):
        try:
            json.loads(text, strict=False)
            return text
        except json.JSONDecodeError as e:
            rest = text[e.pos:]
            if e.msg == "Extra data" and re.match(r',\s*"(?:[^"\\]|\\.)*"\s*:', rest):
                closed = text[: e.pos].rstrip()
                if not closed.endswith("}"):
                    return text
                text = closed[:-1] + rest
            elif e.msg.startswith("Invalid \\escape") and rest.startswith("\\"):
                text = text[: e.pos] + "\\" + rest
            else:
                return text
    return text


def extract_json(text: str) -> dict:
    """Pull the first JSON object out of a model response.

    Models wrap JSON in prose or fences often enough that a bare json.loads
    is not worth attempting first.
    """
    candidates: list[str] = []
    m = _FENCE.search(text)
    if m:
        candidates.append(m.group(1))
    candidates.append(text)
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        candidates.append(text[start : end + 1])
    why = ""
    for c in candidates:
        c = _mend(c.strip())
        if not c:
            continue
        try:
            val = json.loads(c, strict=False)
        except json.JSONDecodeError as e:
            why = why or f"{e.msg} at {e.pos} of {len(c)}, near {c[max(0, e.pos - 60):e.pos + 40]!r}"
            continue
        if isinstance(val, dict):
            return val
    raise NotJSON(f"model did not return JSON ({why or 'no object in it'}): {text[:200]}")


def asked(provider: str | None, task: str | None, model: str | None = None) -> str:
    """Who a question would go to, or "" when nobody is set up to answer it."""
    try:
        p = get_provider(provider or None, task=task)
    except Exception:  # noqa: BLE001
        return ""
    return f"{p.name}|{model or p.model}"


def read_key(about: str, *, system: str = "", asked: str = "") -> str:
    """The identity of a question: what was asked, and of whom."""
    return hashlib.sha256("\x1f".join([asked, system, about]).encode()).hexdigest()[:32]


def _recall(key: str) -> tuple[dict, ChatResult] | None:
    from ..db import SessionLocal
    from ..models import ModelReply

    db = SessionLocal()
    try:
        row = db.get(ModelReply, key)
        if row is None:
            return None
        return extract_json(row.reply), ChatResult(text=row.reply, model=row.model, provider=row.provider, cached=True, key=key)
    except NotJSON:
        return None
    finally:
        db.close()


def forget(res: Any) -> None:
    """A reply that could be read and not used is asked for again, not given back."""
    from ..db import SessionLocal
    from ..models import ModelReply

    key = getattr(res, "key", "")
    if not key:
        return
    db = SessionLocal()
    try:
        row = db.get(ModelReply, key)
        if row is not None:
            db.delete(row)
            db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()
    finally:
        db.close()


def _keep_reply(key: str, task: str, res: ChatResult) -> None:
    from ..db import SessionLocal
    from ..models import ModelReply, utcnow

    db = SessionLocal()
    try:
        db.merge(ModelReply(key=key, task=task, provider=res.provider, model=res.model, reply=res.text, created_at=utcnow()))
        db.commit()
    except Exception:  # noqa: BLE001 — a reply that cannot be kept is still the answer
        db.rollback()
    finally:
        db.close()


def complete_json(prompt: str, *, system: str = "", provider: str | None = None,
                  task: str | None = None, temperature: float = 0.2,
                  max_tokens: int = 4000, model: str | None = None,
                  cache_prefix: str = "", remember: bool | str = False,
                  again: bool = False) -> tuple[dict, ChatResult]:
    """`remember` keeps the reply and gives it back when the same thing is asked
    of the same model. A string is what counts as the same, where the prompt
    also carries something that moves by itself; True is the whole prompt.
    `again` asks regardless, and keeps the new answer.

    `model` overrides what the provider is configured with — one server often
    serves several, and which one is a per-job decision rather than a setting.

    `cache_prefix` is the leading run of the prompt that several calls share —
    typically the paper. Marked once, read from cache thereafter."""
    p = get_provider(provider, task=task)
    msgs: list[Message] = []
    if system:
        msgs.append({"role": "system", "content": system})
    msgs.append(with_cache_prefix(prompt, cache_prefix))
    key = ""
    if remember:
        key = read_key(remember if isinstance(remember, str) else prompt, system=system, asked=asked(provider, task, model))
        kept = None if again else _recall(key)
        if kept is not None:
            return kept
    # Now and then a reply cannot be read, and the same question answered again
    # can. Asked once more before giving up; the prompt is in the cache by then.
    for attempt in (0, 1):
        try:
            res = p.chat(msgs, temperature=temperature, max_tokens=max_tokens, json_mode=True, model=model)
        except LLMError:
            # Not every deployment honours response_format; retry without it.
            res = p.chat(msgs, temperature=temperature, max_tokens=max_tokens, json_mode=False, model=model)
        try:
            data = extract_json(res.text)
            if key:
                _keep_reply(key, task or "", res)
                res.key = key
            return data, res
        except NotJSON:
            if attempt:
                raise
    raise LLMError("no answer")  # unreachable, keeps the type honest
