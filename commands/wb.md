---
description: Research workbench — set this repo up, see where it stands, log a step, capture an idea
argument-hint: "[here | setup | did <what happened> | capture <paper|idea> | know <topic> | open | sync]"
allowed-tools: Bash(wb:*), Bash(launchctl:*), Bash(open:*)
---

The user's research workbench runs as a local service and `wb` talks to it from
any repo. Their request: **$ARGUMENTS**

Work out which of these they meant and run it. Do not make them repeat
themselves in a different form, and never ask which project — `wb` knows from
the directory.

| They want | Run |
|---|---|
| nothing / "here" / where am I | `wb here` |
| to connect this repo | `wb init` (then `wb sync --hook`, only if it has no `.ai_trajectory.json`) |
| to log what just happened | `wb did "<their words>"`, or the trajectory CLI if the repo has an `.ai_trajectory.json` |
| a paper or an idea kept | `wb capture "<the id, url, or idea>"` |
| what they already know | `wb know "<topic>"` |
| to see it | `wb open` (add `lineage`, `library`, `clusters`, `trajectory`, `studio`) |
| commits folded into the log | `wb sync` |

Start with `wb here`. If it says the directory is not bound to a project, run
`wb init` — it needs nothing from them, taking the name from the folder and the
opening state from the README, or loading the trajectory the repo already has.
Offer `wb sync --hook` only when it has none: a repo that keeps its own
trajectory is displayed here, not logged to.

If `wb here` says the repo has no roadmap, or lists roadmap advice, offer to
write or fix `.research/roadmap.json` (the research-workbench skill, "The
roadmap"), drafted from the README, the trajectory and what the user says the
goal is — and ask them for the north star's metric and target rather than
inventing them.

If `wb` reports the workbench is down, tell the user and let them start it —
`make quickstart` in their research-workbench checkout, or the Workbench app —
rather than starting a stray copy by hand.

Report what came back in the user's terms — where the project stands, what is
open, what you logged. Do not paste the raw table unless they asked to see it.
