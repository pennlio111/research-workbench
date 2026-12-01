"""Translate one PDF in a process of its own.

The layout and the writing are PyMuPDF work, which holds Python's interpreter
lock for seconds at a time. Run on a thread of the server, a long translation
left every page of the app waiting behind it — the project overview spun until
a chunk finished. In its own process it cannot: the server only waits on it.

    python -m backend.services.translate_worker '<json args>'

Progress goes to the file named in the args, which the server relays to the
button; the result is printed as one JSON line at the end.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path


def main() -> int:
    args = json.loads(sys.argv[1])
    from . import translate

    progress_file = Path(args["progress_file"])

    def write_progress(pid: str, **kw) -> None:  # noqa: ARG001
        try:
            now = json.loads(progress_file.read_text("utf-8")) if progress_file.exists() else {}
        except (OSError, ValueError):
            now = {}
        now.update(kw)
        tmp = progress_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(now), "utf-8")
        tmp.replace(progress_file)

    translate._set_progress = write_progress  # type: ignore[assignment]
    fake = None
    if os.environ.get("WB_TRANSLATE_FAKE"):  # tests: exercise the plumbing without the model
        def fake(items, retry):  # noqa: ARG001
            return {k: "测试 " + " ".join(re.findall(r"\{v\d+\}", src)) for k, src in items}
    out = translate.translate_pdf(
        Path(args["path"]), title=args["title"], provider=args.get("provider") or None, translator=fake,
        pid=args.get("pid", ""), again=bool(args.get("again")), workers=int(args.get("workers") or 8),
    )
    print("RESULT " + json.dumps(out), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
