"""Research Workbench — local API server.

    uvicorn backend.main:app --reload --port 8420
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import settings
from .api import (assist, auth, concepts, corpus, digest, discover, documents, home, knowledge, marks, notebook, papers, people,
                  portability, projects, reading, studio, system, trace)
from .db import init_db, is_transient, transient_kind
from .services import auth as authsvc

app = FastAPI(title="Research Workbench", version="0.1.0")

log = logging.getLogger("workbench")


def _rejoin(buffered: bytes, receive):  # noqa: ANN001
    """Put already-read bytes back in front of the rest of the stream."""
    sent = False

    async def rx():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": buffered, "more_body": True}
        return await receive()

    return rx


class RetryTransientWrites:
    """Re-run a write that lost a race with another writer.

    Every "database is locked" this app has logged came from the same place: a
    request read something, a background job committed underneath it, and the
    request's write could then never be granted — SQLite refuses the upgrade
    outright rather than waiting, so the busy timeout never applies. The reader
    saw a red toast and lost the highlight they had just drawn.

    Nothing was committed when that happens, so simply doing the whole request
    again — new session, new snapshot — is safe, and it succeeds. The same move
    settles the other two lost races: two requests inventing the same tag at
    once, and editing a mark that was deleted a moment before.

    Only replayed for methods that change something; a GET has nothing to lose.
    The body is buffered so the second attempt can be given the same one, and a
    request is abandoned the moment any of the response has been sent, because
    from there it can no longer be taken back.
    """

    #: Deliberately short. These races are decided in milliseconds; anything
    #: still failing after this is a real conflict and should be told plainly.
    BACKOFF = (0.02, 0.06, 0.15)

    #: Replaying means holding the request in memory, so an upload is left
    #: alone: a PDF is megabytes, it would otherwise be buffered here instead
    #: of spooled to disk where it belongs, and the write it ends in is a
    #: single insert that does not race with anything.
    MAX_REPLAYABLE = 1 << 21  # 2 MB

    def __init__(self, app, attempts: int = 4) -> None:
        self.app = app
        self.attempts = attempts

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http" or scope.get("method", "") in ("GET", "HEAD", "OPTIONS"):
            await self.app(scope, receive, send)
            return

        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        content_type = headers.get(b"content-type", b"")
        if content_type.startswith(b"multipart/form-data"):
            await self.app(scope, receive, send)
            return
        try:
            if int(headers.get(b"content-length", b"0")) > self.MAX_REPLAYABLE:
                await self.app(scope, receive, send)
                return
        except ValueError:
            pass

        body = b""
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                await self.app(scope, receive, send)
                return
            body += message.get("body", b"")
            if len(body) > self.MAX_REPLAYABLE:
                # Bigger than it said it was. Hand over what we have and stop
                # trying to be clever about it.
                await self.app(scope, _rejoin(body, receive), send)
                return
            if not message.get("more_body"):
                break

        #: The buffered body is handed over once per attempt. What happens on
        #: the call *after* that is the whole of this comment: it must go back
        #: to the real transport and wait there.
        #:
        #: Returning the body again looks harmless — the app has what it needs,
        #: who would ask twice? A streaming response does, on every iteration:
        #: Starlette watches for the client hanging up with
        #: `while True: message = await receive()`, and a receive that answers
        #: instantly turns that watch into a hot loop. It pegs a core inside
        #: the event loop and starves every other request on the server, so the
        #: symptom is not "the stream is slow" but "the workbench stopped
        #: answering", minutes after an unrelated question was asked of a model.
        replayed = False

        async def replay():
            nonlocal replayed
            if replayed:
                return await receive()
            replayed = True
            return {"type": "http.request", "body": body, "more_body": False}

        for attempt in range(self.attempts):
            started = False
            replayed = False

            async def once(message):  # noqa: ANN001
                nonlocal started
                if message["type"] == "http.response.start":
                    started = True
                await send(message)

            try:
                await self.app(scope, replay, once)
                return
            except Exception as exc:
                last = attempt == self.attempts - 1
                if started or not is_transient(exc):
                    raise
                if not last:
                    log.info("retrying %s %s after %s", scope.get("method"),
                             scope.get("path"), type(exc).__name__)
                    await asyncio.sleep(self.BACKOFF[min(attempt, len(self.BACKOFF) - 1)])
                    continue
                # Out of attempts. Say what happened in the one term that
                # matters to whoever is holding the mouse: whether it saved.
                log.warning("gave up on %s %s: %s", scope.get("method"),
                            scope.get("path"), exc)
                kind = transient_kind(exc)
                status, detail = {
                    "stale": (404, "that was removed while you were editing it — nothing was saved"),
                    "conflict": (409, "something else created that first — nothing was saved, try again"),
                }.get(kind, (503, "the workbench was busy writing — nothing was saved, try again"))
                response = JSONResponse(status_code=status, content={"detail": detail})
                await response(scope, replay, send)
                return


class RequirePasscode:
    """The passcode gate, wrapped around everything else.

    Outermost on purpose. A request that has not proved who it is should not
    reach the retry middleware, the routers, or the database at all — the only
    work it is allowed to cause is the comparison that decides whether to let
    it in.

    Three things go through regardless, and each earns it:

    `/api/auth/*`  is how a device proves itself; gating it would lock the key
                   inside the box.
    `OPTIONS`      is a CORS preflight. Browsers send it without cookies by
                   design, so gating it fails every cross-origin request before
                   the real one is ever attempted. It carries nothing.
    static files   are the app shell — the bundle that draws the lock screen.
                   Refusing to serve it means a locked workbench renders a bare
                   401 with no way to type anything into it. It is the same
                   public bundle whether or not anyone is signed in; the data
                   it goes on to ask for is what is actually being protected.
    """

    #: Not under `/api`, and all three describe the shape of the API rather
    #: than the app, which is exactly the map a stranger would want.
    DOCS = ("/docs", "/redoc", "/openapi.json")

    def __init__(self, app) -> None:  # noqa: ANN001
        self.app = app

    def _open(self, scope) -> bool:  # noqa: ANN001
        path = scope.get("path", "")
        if scope.get("method") == "OPTIONS":
            return True
        if path.startswith("/api/auth/"):
            return True
        return not (path.startswith("/api/") or path in self.DOCS)

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http" or self._open(scope):
            await self.app(scope, receive, send)
            return
        if not authsvc.is_locked() or authsvc.is_local(scope):
            await self.app(scope, receive, send)
            return

        cookies = {}
        for key, value in scope.get("headers", []):
            if key.lower() == b"cookie":
                for part in value.decode("latin-1").split(";"):
                    name, _, val = part.partition("=")
                    cookies[name.strip()] = val.strip()
        if authsvc.valid_token(cookies.get(authsvc.COOKIE)):
            await self.app(scope, receive, send)
            return

        response = JSONResponse(status_code=401, content={"detail": "locked", "locked": True})
        await response(scope, receive, send)


# The Vite dev server runs on 5173; the built bundle is served from this app,
# same-origin, and needs none of this.
#
# The regex rather than a list because the dev server is now also opened from
# another device — the iPad reaches it at the tailnet name or the LAN address,
# and neither is knowable from here. It stays pinned to the one port Vite is
# told to use, so this widens who may talk to the dev server, not what.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://[A-Za-z0-9._\-]+(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.add_middleware(RetryTransientWrites)

# Added last, so it is the first thing every request meets.
app.add_middleware(RequirePasscode)

for router in (auth.router, system.router, digest.router, projects.router, papers.router, documents.router,
               marks.router, reading.router, concepts.router,
               knowledge.router, studio.router, portability.router, corpus.router,
               trace.router, notebook.router, home.router, people.router, discover.router, assist.router):
    app.include_router(router, prefix="/api")


def _unsend_orphan_ideas() -> None:
    """Ideas sent from marks deleted before deleting one un-sent its idea."""
    from .db import SessionLocal
    from .services import ideas as idea_svc

    db = SessionLocal()
    try:
        idea_svc.unsend_orphans(db)
    except Exception:  # a tidy-up must never stop the app starting
        db.rollback()
    finally:
        db.close()


@app.on_event("startup")
def _startup() -> None:
    settings.ensure_layout()
    init_db()
    _date_old_ideas()
    _release_orphans()
    _unsend_orphan_ideas()
    from .services import jobs as job_queue

    job_queue.start_release_loop()

    # The trace listens to the job queue rather than being written into it, so
    # the subscription has to be made somewhere that runs once. Here.
    from .services.trace import attach_to_jobs, sweep

    attach_to_jobs()
    sweep()


def _date_old_ideas() -> None:
    """Ideas written before the trace existed get the dates still known."""
    from .db import SessionLocal
    from .services import ideas

    db = SessionLocal()
    try:
        ideas.backfill(db)
    except Exception:  # noqa: BLE001 - history is not worth failing to start over
        db.rollback()
        log.exception("could not date older ideas")
    finally:
        db.close()


def _release_orphans() -> None:
    """Close out work that a restart cut off mid-flight.

    The queue lives in threads and the record of it lives in the database, so a
    stop leaves rows claiming to be running with nothing behind them. Left
    alone they read as "still working" forever. Marked, they show as
    interrupted and can be retried with one click.
    """
    from sqlalchemy import select

    from .db import SessionLocal
    from .models import Job, utcnow

    db = SessionLocal()
    try:
        # A job held for off-peak hours was never started, so a restart cut
        # nothing off: it stays queued, and the release loop lets it go.
        stuck = db.scalars(select(Job).where(
            Job.status.in_(["queued", "running"]),
            ~((Job.status == "queued") & (Job.run_after != "")),
        )).all()
        for j in stuck:
            j.status = "error"
            j.detail = "interrupted when the workbench restarted — retry when you like"
            j.finished_at = utcnow()
        if stuck:
            db.commit()
    finally:
        db.close()


@app.exception_handler(ValueError)
def _value_error(_request, exc: ValueError):
    return JSONResponse(status_code=400, content={"detail": str(exc)})


# --------------------------------------------------------------------------
# static frontend (present after `make build`)
# --------------------------------------------------------------------------

DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"

if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    # Asset filenames carry a content hash, so they can be cached forever.
    # `index.html` is the one file that cannot: it is what names those hashes,
    # and a cached copy after a rebuild points the browser at chunks that no
    # longer exist — the app then fails to load with nothing but a fetch error
    # in the console. Always revalidate it.
    _NO_STORE = {"Cache-Control": "no-store, must-revalidate"}

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        # Only files inside the build: `..` in the path never reaches past it.
        candidate = (DIST / full_path).resolve()
        if full_path and candidate.is_relative_to(DIST.resolve()) and candidate.is_file():
            headers = None if candidate.name == "index.html" else {"Cache-Control": "public, max-age=300"}
            return FileResponse(candidate, headers=headers or _NO_STORE)
        return FileResponse(DIST / "index.html", headers=_NO_STORE)
else:

    @app.get("/", include_in_schema=False)
    def dev_hint():
        return {
            "service": "research-workbench",
            "note": "Frontend bundle not built. Run `make dev` and open http://localhost:5173",
            "api_docs": "/docs",
        }
