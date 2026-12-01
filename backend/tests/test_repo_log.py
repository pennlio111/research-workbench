"""A project's log: what was done and when, and no date the record does not give."""

from __future__ import annotations

import subprocess

import pytest

from backend.services import repo_log
from backend.tests.test_repo_sync import CARD, card, folder, make, tree, write  # noqa: F401  (fixtures)

NOTE = """# Ledger

## Test 1d: line detector (2026-11-02, night)
Text with 2026-11-03 in a sentence is not an entry.
### 2026-06-20 — Reflection gate: stop chasing
- **2026-11-02, about 04:36 box time:** WSL went down. Cause unconfirmed.
- [2026-04-17](daily/x.md) — RL pipeline built
1. 2026-05-01: numbered
**2026-11-19: two games move to training** (user)
- plain item
## The bar raised (user, 2026-11-22): 98%
## Round 5 2026-11-21: misses
## No date here
## Bad date 2026-19-45

```
## 2026-01-01 in a code block
| 2026-01-02 | not | a row |
```

| Date | Before | What changed it | Decision | Step |
|---|---|---|---|---|
| 2026-07-21 | old belief | **7 of 14** visible | Build a reel | S1, S99 |
| 2026-08 | x | y | Month only | - |
| later | x | y | no date | - |

| When | Did | Result |
|---|---|---|
| 2026-04-15 | Built H | confirmed |
"""


def lines():
    return [(e["date"], e["text"], e["detail"]) for e in repo_log.dated_lines(NOTE)]


def test_dated_headings_rows_and_items_are_read():
    assert lines() == [
        ("2026-11-02", "Test 1d: line detector (night)", ""),
        ("2026-06-20", "Reflection gate: stop chasing", ""),
        ("2026-11-02", "about 04:36 box time: WSL went down", ""),
        ("2026-04-17", "RL pipeline built", ""),
        ("2026-05-01", "numbered", ""),
        ("2026-11-19", "two games move to training (user)", ""),
        ("2026-11-22", "The bar raised (user): 98%", ""),
        ("2026-11-21", "Round 5: misses", ""),
        ("2026-07-21", "Build a reel", "7 of 14 visible"),
        ("2026-08", "Month only", "y"),
        ("2026-04-15", "Built H", "confirmed"),
    ]


@pytest.mark.parametrize("text", ["", "|", "||", "| |\n|-|\n| 2026-01-01 |", "#", "```", "- ", "| 2026-01-01 |"])
def test_odd_notes_are_survived(text):
    repo_log.dated_lines(text)


def log(client, pid):
    r = client.get(f"/api/projects/{pid}/log")
    assert r.status_code == 200, r.text
    return r.json()


def test_steps_use_the_day_they_happened(client, make, folder):  # noqa: F811
    d = tree(4)
    d["observations"]["O1"]["summary"] = "x\n- Happened 2026-03-04 to 03-06 (ledger undated); backfilled 2026-11-22"
    d["observations"]["O2"]["summary"] = "Happened 2026-03-09 (day only); backfilled 2026-11-22 from n.md"
    d["actions"]["A3"]["created_at"] = "2026-05-05T10:00:00+00:00"
    write(folder, d)
    by = {e["refs"][0]: e for e in log(client, make(folder))["entries"]}
    assert (by["A1"]["at"], by["A1"]["when"], by["A1"]["note"]) == ("2026-03-04", "day", "2026-03-04 to 03-06 (ledger undated)")
    assert (by["A2"]["at"], by["A2"]["note"]) == ("2026-03-09", "")
    assert (by["A3"]["at"], by["A3"]["when"]) == ("2026-05-05T10:00:00+00:00", "at")
    assert by["A3"]["detail"] == "Saw 3" and by["A3"]["status"] == "pending"


def test_steps_written_down_together_say_so(client, make, folder):  # noqa: F811
    d = tree(4)
    for a in ("A1", "A2"):
        d["actions"][a]["created_at"] = "2026-11-22T21:34:25+00:00"
    write(folder, d)
    by = {e["refs"][0]: e["when"] for e in log(client, make(folder))["entries"]}
    assert by == {"A1": "logged", "A2": "logged", "A3": "at"}


def test_notes_decisions_and_commits(client, make, folder):  # noqa: F811
    write(folder, tree(2))
    (folder / "n.md").write_text(NOTE)
    (folder / "PROGRESS.md").write_text("## 2026-01-01 generated")
    (folder / "secret.md").write_text("## 2026-01-01 not listed")
    card(folder, CARD | {"notes": [
        {"title": "D", "path": "n.md", "kind": "decisions"}, {"title": "N", "path": "n.md", "kind": "ledger"},
        {"title": "P", "path": "PROGRESS.md", "kind": "summary"}, {"title": "I", "path": "n.md", "kind": "ideas"},
        {"title": "gone", "path": "gone.md", "kind": "notes"}, {"title": "out", "path": "../x.md", "kind": "notes"}]})
    subprocess.run(["git", "init", "-q", str(folder)], check=True)
    subprocess.run(["git", "-C", str(folder), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                    "--allow-empty", "-m", "did | a thing"], check=True)
    r = log(client, make(folder))
    kinds = [e["source"] for e in r["entries"]]
    assert (kinds.count("step"), kinds.count("decision"), kinds.count("note"), kinds.count("commit")) == (1, 11, 11, 1)
    assert not any("generated" in e["text"] or "not listed" in e["text"] for e in r["entries"])
    reel = next(e for e in r["entries"] if e["text"] == "Build a reel")
    assert reel["refs"] == ["S1"] and reel["path"] == "n.md"   # S99 is not in this tree
    assert next(e for e in r["entries"] if e["source"] == "commit")["text"] == "did | a thing"


def test_a_project_with_no_repo_logs_its_steps(client, make):  # noqa: F811
    pid = make()
    client.post(f"/api/projects/{pid}/advance", json={"action_title": "did it"})
    r = log(client, pid)
    assert [e["text"] for e in r["entries"]] == ["did it"] and r["bound"] is False


def test_a_missing_folder_still_has_its_steps(client, make, folder):  # noqa: F811
    write(folder, tree(3))
    pid = make(folder)
    folder.rename(folder.parent / "moved")
    assert len(log(client, pid)["entries"]) == 2


def gains(client, make, folder, metrics, verdicts, titles=None):  # noqa: F811
    d = tree(len(metrics) + 1)
    for i, (m, v) in enumerate(zip(metrics, verdicts), 1):
        o = d["observations"][f"O{i}"]
        o["verdict"] = v
        if m is not None:
            o["primary_metric"] = m
        if titles:
            o["title"] = titles[i - 1]
    write(folder, d)
    return {e["refs"][0]: e["gain"] for e in log(client, make(folder))["entries"]}


def m(value, name="f1", hib=True, unit="%"):
    return {"name": name, "value": value, "unit": unit, "higher_is_better": hib}


def test_a_measured_gain_beats_the_last_one_on_its_line(client, make, folder):  # noqa: F811
    g = gains(client, make, folder, [m(40), m(None, "other"), m(47), m(45), m(44), m(46)],
              ["success", "success", "insight", "neutral", "dead_end", "success"])
    assert g["A1"] is None                                          # nothing to beat
    assert (g["A3"]["kind"], g["A3"]["from"], g["A3"]["to"], g["A3"]["vs"]) == ("measured", 40, 47, "A1")
    assert g["A4"] is None and g["A5"] is None                      # worse
    assert (g["A6"]["from"], g["A6"]["vs"]) == (44, "A5")           # the last one like it, though it failed


def test_lower_can_be_better_and_no_direction_is_no_gain(client, make, folder):  # noqa: F811
    g = gains(client, make, folder, [m(0.9, "loss", False), m(0.8, "loss", False), m(0.85, "loss", False)], ["success"] * 3)
    assert g["A2"]["to"] == 0.8 and g["A3"] is None
    bare = {"name": "x", "value": 1}
    assert gains(client, make, folder, [bare, bare | {"value": 9}], ["neutral"] * 2)["A2"] is None


def test_units_must_match_and_a_failure_is_never_a_gain(client, make, folder):  # noqa: F811
    assert gains(client, make, folder, [m(1, unit="%"), m(2, unit="pp")], ["neutral"] * 2)["A2"] is None
    g = gains(client, make, folder, [m(1), m(9), m(9)], ["neutral", "dead_end", "pending"], ["x", "ev_uk +0.41 over SGA+", "F1 1 to 9"])
    assert g == {"A1": None, "A2": None, "A3": None}


def test_a_stated_gain_needs_a_step_that_worked(client, make, folder):  # noqa: F811
    t = ["F1 0.575 to 0.645", "P@R80 42% to 48%", "+20pp from hand_analysis; ceiling ~50%", "Φ 0.348→0.549; features",
         "adopted for 3 to a page", "2026 to come", "F1 0.5 to 0.6"]
    g = gains(client, make, folder, [None] * 7, ["success"] * 6 + ["neutral"], t)
    assert repo_log.CHANGE.findall("2163 s to 373 s a game") == ["2163 s to 373 s"]
    assert repo_log.CHANGE.findall("2 h 46 min to 29 min") == ["2 h 46 min to 29 min"]
    assert repo_log.CHANGE.findall("from 5 to us; S3 to S4; 1 to many") == []
    assert [g[f"A{i}"]["spans"] for i in (1, 2, 3, 4)] == [["0.575 to 0.645"], ["42% to 48%"], ["+20pp"], ["0.348→0.549"]]
    assert g["A5"] is None and g["A6"] is None and g["A7"] is None


def test_happened_is_the_record_and_beats_the_text(client, make, folder):  # noqa: F811
    d = tree(5)
    d["actions"]["A1"]["happened"] = {"at": "2026-03-04", "to": "2026-03-06", "note": "ledger undated"}
    d["observations"]["O1"]["summary"] = "Happened 2025-01-01; backfilled"
    d["actions"]["A2"]["happened"] = {"at": "2026-03-04T09:30:00-05:00"}
    d["actions"]["A3"]["happened"] = {"at": "soon"}
    d["actions"]["A4"]["happened"] = "2026-03-04"
    write(folder, d)
    by = {e["refs"][0]: (e["at"], e["when"], e["note"]) for e in log(client, make(folder))["entries"]}
    assert by["A1"] == ("2026-03-04", "day", "2026-03-04 to 2026-03-06, ledger undated")
    assert by["A2"] == ("2026-03-04T09:30:00-05:00", "at", "")
    assert by["A3"][1] == "at" and by["A4"][1] == "at"
