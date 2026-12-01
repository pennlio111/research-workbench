#!/usr/bin/env python
"""Set, change, or clear the passcode that guards the remote address.

Typed rather than passed as an argument, because an argument ends up in the
shell history of the one machine that has everything else on it too — and in
the scrollback of whatever is watching that shell.

That rules out more than it looks. There is no `--passcode` flag here on
purpose, and when this cannot get a terminal of its own it stops and says so
rather than falling back to reading an echoed line: a passcode typed in the
clear in front of a transcript is not a passcode.
"""

from __future__ import annotations

import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.api.auth import MIN_LENGTH  # noqa: E402
from backend.services import auth  # noqa: E402


NO_TERMINAL = """
  This needs a terminal it can turn echo off on, and it has not got one —
  which happens inside editors, task runners, and agent shells.

  Two ways round it, both of which keep the passcode off your screen:

    1.  Run the same command from Terminal.app:

            cd {root}
            make passcode

    2.  Or set it inside the app, which is already allowed to because it is
        being asked from the machine itself:

            make serve                       # then open the address it prints
            Settings → Access → Set a passcode

  Nothing has been changed.
"""


def main() -> int:
    already = auth.is_locked()
    print()
    print("  A passcode already set." if already else "  No passcode set yet.")
    print("  Leave it empty to take the lock off entirely.")
    print()

    if not sys.stdin.isatty():
        print(NO_TERMINAL.format(root=Path(__file__).resolve().parent.parent))
        return 1

    try:
        first = getpass.getpass("  passcode: ")
    except (KeyboardInterrupt, EOFError):
        print("\n  unchanged.")
        return 1

    if not first.strip():
        auth.set_passcode("")
        print("\n  Lock removed. Anything that can reach the port is now inside.\n")
        return 0

    if len(first.strip()) < MIN_LENGTH:
        print(f"\n  Too short — use at least {MIN_LENGTH} characters.\n")
        return 1

    again = getpass.getpass("     again: ")
    if first != again:
        print("\n  Those did not match. Nothing changed.\n")
        return 1

    auth.set_passcode(first.strip())
    print()
    print("  Set. Every device that was already signed in has been signed out —")
    print("  changing the passcode is also how you evict a lost tablet.")
    print()
    print("  Now:  make remote")
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
