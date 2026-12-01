"""The lock on the door, for when the workbench stops listening only to itself.

For as long as this app bound `127.0.0.1` there was nothing to protect: the
only process that could reach it was already running as you. Binding `0.0.0.0`
so an iPad can reach it changes that in one step — the library, the notes, and
a `PUT /api/config` that takes provider keys all become reachable by anything
that can route to the machine. A tailnet is a good boundary and this is not a
reason to distrust it; it is a reason not to make the boundary the *only*
thing standing there, because the same binding is what a cafe's Wi-Fi sees.

So: one passcode, held as a PBKDF2 digest, exchanged once for a cookie that
lasts long enough that the iPad never asks again in practice.

Two things about this are worth stating plainly, because both are places where
a lock like this usually turns out to be decorative.

**Loopback is not proof of locality.** `tailscale serve` terminates TLS and
proxies to localhost, so every tailnet request arrives claiming to be
127.0.0.1. Exempting loopback naively would exempt precisely the traffic the
lock exists for. What actually marks a request as local is loopback *and* the
absence of the forwarding headers a proxy adds, and that is what `is_local`
checks.

**A passcode is short.** Something short is worth guessing, so failures are
counted per address and answered progressively more slowly. The delay is
served before the comparison, so it costs the guesser real time rather than
being a number in a response they can ignore.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import time
from typing import Any

from .. import settings

#: Long enough that the iPad is not asked again on any normal cadence of use,
#: short enough that a tablet left in a seat pocket eventually forgets.
SESSION_DAYS = 90

COOKIE = "wb_session"

_ITERATIONS = 240_000
_SCHEME = "pbkdf2_sha256"


# --------------------------------------------------------------------------
# the passcode itself
# --------------------------------------------------------------------------

def hash_passcode(passcode: str, *, salt: bytes | None = None) -> str:
    salt = salt or os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", passcode.encode("utf-8"), salt, _ITERATIONS)
    return f"{_SCHEME}${_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_passcode(passcode: str, stored: str) -> bool:
    try:
        scheme, iterations, salt_hex, want = stored.split("$", 3)
    except ValueError:
        return False
    if scheme != _SCHEME:
        return False
    try:
        digest = hashlib.pbkdf2_hmac(
            "sha256", passcode.encode("utf-8"), bytes.fromhex(salt_hex), int(iterations)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(digest.hex(), want)


def server_config() -> dict[str, Any]:
    return settings.load_config().get("server") or {}


def passcode_hash() -> str:
    return str(server_config().get("passcode_hash") or "")


def is_locked() -> bool:
    """Whether a passcode has been set at all."""
    return bool(passcode_hash())


def set_passcode(passcode: str) -> None:
    """Set or clear the passcode. An empty string takes the lock off.

    Either way the signing secret is rotated, which is what makes a change of
    passcode also a sign-out of every device that was already holding a cookie
    — including, crucially, whichever one prompted the change.
    """
    patch = {"server": {"passcode_hash": hash_passcode(passcode) if passcode else "",
                        "secret": secrets.token_hex(32)}}
    settings.save_config(patch)


def _secret() -> str:
    """The key sessions are signed with, minted on first use."""
    have = str(server_config().get("secret") or "")
    if have:
        return have
    fresh = secrets.token_hex(32)
    settings.save_config({"server": {"secret": fresh}})
    return fresh


# --------------------------------------------------------------------------
# session tokens
# --------------------------------------------------------------------------

def _sign(payload: str) -> str:
    return hmac.new(_secret().encode(), payload.encode(), hashlib.sha256).hexdigest()


def mint_token(days: int = SESSION_DAYS) -> str:
    """A cookie value that says only when it expires, and proves it.

    The passcode digest is folded into the signature rather than the payload,
    so a new passcode makes every outstanding token fail to verify without any
    server-side list of sessions to keep.
    """
    expires = int(time.time()) + days * 86_400
    return f"{expires}.{_sign(f'{expires}.{passcode_hash()}')}"


def valid_token(token: str | None) -> bool:
    if not token:
        return False
    try:
        expires_s, sig = token.split(".", 1)
        expires = int(expires_s)
    except ValueError:
        return False
    if expires < time.time():
        return False
    return hmac.compare_digest(sig, _sign(f"{expires}.{passcode_hash()}"))


# --------------------------------------------------------------------------
# where a request came from
# --------------------------------------------------------------------------

_LOOPBACK = {"127.0.0.1", "::1", "localhost"}

#: Headers a reverse proxy adds. Their presence means the connection this
#: server sees is not the connection the client made, so its address proves
#: nothing about who is calling.
_FORWARDED = (b"x-forwarded-for", b"x-forwarded-host", b"x-forwarded-proto", b"forwarded")


def is_local(scope: dict) -> bool:
    """True only for a request that reached this process directly, from itself.

    `tailscale serve` and every other reverse proxy arrive on loopback, so the
    address on its own is not enough — see the note at the top of this module.
    """
    headers = {k.lower() for k, _ in scope.get("headers", [])}
    if headers.intersection(_FORWARDED):
        return False
    client = scope.get("client") or ()
    return bool(client) and client[0] in _LOOPBACK


def is_secure(scope: dict) -> bool:
    """Whether the browser reached us over https, proxy included.

    Only used to decide the cookie's `Secure` flag: setting it on a plain-http
    LAN address would make the cookie unstorable and the iPad would be asked
    for the passcode on every single request.
    """
    if scope.get("scheme") in ("https", "wss"):
        return True
    for k, v in scope.get("headers", []):
        if k.lower() == b"x-forwarded-proto" and v.split(b",")[0].strip() == b"https":
            return True
    return False


# --------------------------------------------------------------------------
# guess throttling
# --------------------------------------------------------------------------

#: address -> (consecutive failures, when another attempt will be answered)
_failures: dict[str, tuple[int, float]] = {}

#: Growth is deliberately steep and then flat: three fat-fingered entries cost
#: nothing worth noticing, and a script settles at a rate that will not finish.
_DELAYS = (0.0, 0.0, 0.0, 0.5, 1.0, 2.0, 4.0, 8.0)
MAX_DELAY = 30.0


def throttle_delay(addr: str) -> float:
    """How long this address must wait before its next guess is answered."""
    count, until = _failures.get(addr, (0, 0.0))
    if not count:
        return 0.0
    return max(0.0, until - time.monotonic())


def note_failure(addr: str) -> float:
    count, _ = _failures.get(addr, (0, 0.0))
    count += 1
    delay = _DELAYS[count] if count < len(_DELAYS) else MAX_DELAY
    _failures[addr] = (count, time.monotonic() + delay)
    return delay


def note_success(addr: str) -> None:
    _failures.pop(addr, None)
