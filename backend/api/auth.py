"""Setting the passcode, and trading it for a session.

Four routes, and the only one that is interesting is `login`. The rest exist
so the browser can find out what it is looking at before it draws anything:
whether a passcode has been set, and whether this device already holds a good
cookie.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..services import auth

router = APIRouter(prefix="/auth", tags=["auth"])

#: Short enough to type on a tablet, long enough to be worth the throttle.
MIN_LENGTH = 4


def _addr(request: Request) -> str:
    """Who to count failures against.

    Behind `tailscale serve` every request shares one loopback address, so the
    forwarded address is preferred where there is one — otherwise a single
    device fumbling its passcode would lock out the tablet in the next room.
    """
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()
    return (request.client.host if request.client else "?") or "?"


def _authed(request: Request) -> bool:
    return auth.valid_token(request.cookies.get(auth.COOKIE))


def _state(request: Request) -> dict[str, Any]:
    local = auth.is_local(request.scope)
    locked = auth.is_locked()
    return {
        "locked": locked,
        "local": local,
        # The question the UI actually asks: do I draw the app, or the lock?
        "authed": (not locked) or local or _authed(request),
        "secure": auth.is_secure(request.scope),
    }


@router.get("/status")
def status(request: Request) -> dict[str, Any]:
    return _state(request)


class Login(BaseModel):
    passcode: str = ""


@router.post("/login")
async def login(body: Login, request: Request, response: Response) -> dict[str, Any]:
    if not auth.is_locked():
        return {"ok": True, **_state(request)}

    addr = _addr(request)
    # Paid before the comparison rather than after it, so the wait is the
    # guesser's to serve and not a number they can choose to ignore.
    wait = auth.throttle_delay(addr)
    if wait > 0:
        await asyncio.sleep(min(wait, auth.MAX_DELAY))

    if not auth.verify_passcode(body.passcode, auth.passcode_hash()):
        delay = auth.note_failure(addr)
        detail = "that passcode is not right"
        if delay >= 1:
            detail += f" — the next try will be answered in {int(delay)}s"
        raise HTTPException(status_code=401, detail=detail)

    auth.note_success(addr)
    _set_cookie(response, request, auth.mint_token())
    return {"ok": True, "locked": True, "authed": True, "local": auth.is_local(request.scope)}


@router.post("/logout")
def logout(request: Request, response: Response) -> dict[str, Any]:
    response.delete_cookie(auth.COOKIE, path="/")
    return {"ok": True, "locked": auth.is_locked(), "authed": auth.is_local(request.scope)}


class PasscodeIn(BaseModel):
    passcode: str = Field(default="", description="empty takes the lock off")
    current: str = ""


@router.put("/passcode")
def set_passcode(body: PasscodeIn, request: Request, response: Response) -> dict[str, Any]:
    """Set, change, or remove the passcode.

    Allowed from the machine itself, or from a device that is already through
    the door and can quote the current passcode. The second condition is what
    stops a borrowed unlocked tablet from being used to change the lock.
    """
    local = auth.is_local(request.scope)
    if auth.is_locked() and not local:
        if not _authed(request):
            raise HTTPException(status_code=401, detail="unlock first")
        if not auth.verify_passcode(body.current, auth.passcode_hash()):
            raise HTTPException(status_code=403, detail="the current passcode is needed to change it")

    fresh = body.passcode.strip()
    if fresh and len(fresh) < MIN_LENGTH:
        raise HTTPException(status_code=400, detail=f"use at least {MIN_LENGTH} characters")

    auth.set_passcode(fresh)
    # Rotating the secret signed every existing session out, this one included.
    # Hand back a new cookie so whoever just set it is not thrown out of the
    # app for having successfully locked it.
    if fresh:
        _set_cookie(response, request, auth.mint_token())
    else:
        response.delete_cookie(auth.COOKIE, path="/")
    return {"ok": True, "locked": bool(fresh), "authed": True, "local": local}


def _set_cookie(response: Response, request: Request, token: str) -> None:
    response.set_cookie(
        auth.COOKIE,
        token,
        max_age=auth.SESSION_DAYS * 86_400,
        httponly=True,
        samesite="lax",
        # Never over plain http: the browser would refuse to store it and the
        # iPad would be asked for the passcode again on the very next request.
        secure=auth.is_secure(request.scope),
        path="/",
    )
