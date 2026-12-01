# Models

[← README](../README.md)

Any OpenAI-compatible endpoint works, including your own hardware.

| Provider | Notes |
|---|---|
| `deepseek` | Cheap and good for bulk work. `deepseek-flash` (V4.1 Flash): 1M context, reads images. Thinking is switched off in `extra_body`, since it is on by default. Paste your key in Settings → Providers, or set `DEEPSEEK_API_KEY`. |
| `local` | **vLLM, Ollama, LM Studio, llama.cpp.** No API key; point it at the box — a Tailscale address works (`http://100.x.y.z:11434/v1`). Leave the model blank and it asks the server what is loaded. Reasoning models get `reasoning_headroom` extra tokens so thinking does not eat the answer. |
| `openai` / `anthropic` | Standard. |

A paper is read two or three times in one guided read — once for the story, once
for the argument, sometimes again for the route — and every pass sends the same
document. It is declared as a cache prefix, so on a provider that caches, the
later passes stop paying to re-read it; on one that does not, the ordering still
puts the invariant part first, which is what automatic prefix caching keys on.

**Job routing** (Settings → Job routing) sends each kind of work to a different
back-end: bulk summarisation to the local box, the reasoning-heavy advance
parsing and review to a hosted model, or any mix. Every prompt the app uses is
readable in Settings → Prompts, and lives in `backend/services/prompts.py`.

## Off-peak: bulk work at half price

DeepSeek charges double on weekdays 01–04 and 06–10 UTC; every other hour —
nights, weekends, Chinese public holidays — is half price. The workbench keeps
work nobody is waiting on to those hours:

- **Automatic reads wait.** A new paper's parse and AI read, and the maps it
  updates, are held until peak ends. Ask for one yourself and it runs at once.
- **You choose, at peak.** Start something costly at peak — an AI read, a fine
  read, a translation of a long paper or a textbook — and it asks: run now, or
  wait for off-peak. Say "always" and it stops asking.
- **The sweep.** Settings → Automation → Off-peak sweep: off, daily, weekly or
  every two weeks — weekly by default, maps and the index only, so out of the
  box it spends only on what the library's changes call for. With it on, maps
  are refreshed there, on its schedule, rather than after every import. A paper is parsed and read **once** — the sweep never reads one
  again (Re-read in the reader is there for when you want it). What recurs is
  the summary of the library: a project's papers map, concept map and core
  concepts are queued for off-peak when the papers under them have changed
  since their last reading, and not otherwise. Optionally it gives papers never
  read their one read, at most N per sweep, and it keeps the search index current.
- **The inbox** (the bell). *Scheduled* lists everything held, with when it
  starts; run any of it now or cancel it. *Notices* say when a batch started,
  what landed and what failed, and what a sweep queued — one notice per batch,
  not a toast per paper at three in the morning.

Holidays move every year, so they are a list in the same settings card.
