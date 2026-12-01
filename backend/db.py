"""SQLite engine + session plumbing."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

from sqlalchemy import create_engine, event
from sqlalchemy import types as sqltypes
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from . import settings


class Base(DeclarativeBase):
    pass


_engine = None
_SessionLocal = None


def engine():
    global _engine, _SessionLocal
    if _engine is None:
        settings.ensure_layout()
        _engine = create_engine(
            f"sqlite:///{settings.db_path()}",
            connect_args={"check_same_thread": False},
            future=True,
        )

        @event.listens_for(_engine, "connect")
        def _pragmas(dbapi_conn, _rec):  # noqa: ANN001
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA journal_mode=WAL")
            cur.execute("PRAGMA foreign_keys=ON")
            cur.execute("PRAGMA synchronous=NORMAL")
            # Background workers write concurrently; wait for the lock rather
            # than failing the job outright.
            cur.execute("PRAGMA busy_timeout=15000")
            cur.close()

        _SessionLocal = sessionmaker(bind=_engine, autoflush=False, expire_on_commit=False, future=True)
    return _engine


def SessionLocal() -> Session:
    engine()
    assert _SessionLocal is not None
    return _SessionLocal()


def init_db() -> None:
    from . import models  # noqa: F401  (registers mappers)

    Base.metadata.create_all(engine())
    _add_missing_columns()
    _file_old_thoughts()
    _rename_kinds()


def _rename_kinds() -> None:
    """The kind once called "dev" is called "engineering" now."""
    from sqlalchemy import text

    with engine().begin() as c:
        c.execute(text("UPDATE projects SET kind = 'engineering' WHERE kind = 'dev'"))


def _file_old_thoughts() -> None:
    """Notes from before a note could sit in several projects had one column
    saying where it lived; give each the membership row that now says so.
    Idempotent: a note's home is always one of its memberships."""
    from sqlalchemy import text

    with engine().begin() as c:
        c.execute(text(
            "INSERT OR IGNORE INTO thought_projects (thought_id, project_id, added_at) "
            "SELECT t.id, t.project_id, t.created_at FROM thoughts t "
            "JOIN projects p ON p.id = t.project_id WHERE t.project_id != ''"))


def _sql_type(col) -> str:
    """How this column lands in SQLite. Checked by type, not by class name —
    the model declares `String`, whose __name__ is "String" and never
    "VARCHAR", so name matching silently misses every text column."""
    if isinstance(col.type, sqltypes.Integer):
        return "INTEGER"
    if isinstance(col.type, sqltypes.Float):
        return "REAL"
    return "TEXT"  # String, Text and JSON all store as TEXT here


def _is_text(col) -> bool:
    # JSON is not a String subclass, but check it first regardless: the two
    # want opposite defaults and conflating them is what corrupted rows before.
    return not isinstance(col.type, sqltypes.JSON) and isinstance(col.type, sqltypes.String)


def _json_empty(col) -> str:
    """`[]` or `{}` for a JSON column, decided by what its default produces.

    SQLAlchemy wraps a callable default, so `default is list` never matches —
    the only reliable way to tell a list column from a dict column is to run it.
    """
    arg = getattr(col.default, "arg", None)
    if callable(arg):
        for attempt in ((None,), ()):
            try:
                return "'[]'" if isinstance(arg(*attempt), list) else "'{}'"
            except TypeError:
                continue
            except Exception:
                break
    return "'[]'" if isinstance(arg, list) else "'{}'"


def _column_default(col) -> str:
    """The SQL literal to backfill a newly added column with.

    A JSON column and a string column both land in SQLite as TEXT but need very
    different defaults: `{}` is an empty object for one and the literal
    two-character string "{}" for the other. Conflating them writes junk into
    every existing row, which then surfaces in the UI as `my {}`.
    """
    if isinstance(col.type, (sqltypes.Integer, sqltypes.Float)):
        return "0"
    if isinstance(col.type, sqltypes.JSON):
        return _json_empty(col)
    return "''"


def _add_missing_columns() -> None:
    """Bring an existing database up to the current model definitions.

    `create_all` only creates missing tables, so a column added to a model after
    the workbench has been in use would otherwise blow up at query time. SQLite
    supports ADD COLUMN, which covers every schema change made so far; anything
    that needs a table rewrite would want a real migration tool instead.
    """
    from sqlalchemy import inspect, text

    eng = engine()
    insp = inspect(eng)
    existing_tables = set(insp.get_table_names())
    added: list[tuple[str, str]] = []
    with eng.begin() as conn:
        for table in Base.metadata.sorted_tables:
            if table.name not in existing_tables:
                continue
            have = {c["name"] for c in insp.get_columns(table.name)}
            for col in table.columns:
                if col.name in have:
                    continue
                conn.execute(
                    text(
                        f'ALTER TABLE "{table.name}" ADD COLUMN "{col.name}" '
                        f"{_sql_type(col)} DEFAULT {_column_default(col)}"
                    )
                )
                added.append((table.name, col.name))

        # Repair rows written by the earlier version of this routine, which gave
        # every added column the literal string "{}" regardless of its type.
        for table in Base.metadata.sorted_tables:
            if table.name not in existing_tables:
                continue
            for col in table.columns:
                if _is_text(col):
                    fallback = getattr(col.default, "arg", None)
                    if not isinstance(fallback, str):
                        fallback = ""
                elif isinstance(col.type, sqltypes.JSON) and _json_empty(col) == "'[]'":
                    fallback = "[]"  # a list column holding {} decodes to the wrong shape
                else:
                    continue
                conn.execute(
                    text(f'UPDATE "{table.name}" SET "{col.name}" = :fb WHERE "{col.name}" = \'{{}}\''),
                    {"fb": fallback},
                )


# --------------------------------------------------------------------------
# transient write failures
#
# SQLite in WAL mode lets many readers run beside one writer, but a session
# that has already *read* cannot upgrade to a write once another connection has
# committed underneath it: SQLite answers SQLITE_BUSY immediately and the busy
# handler is never consulted, so `busy_timeout` does not save it. That is the
# shape of every "database is locked" this app has produced — a highlight being
# saved while a background parse commits — and the cost was the highlight.
#
# The same is true of two requests racing to create the same tag: both read no
# row, both insert, and the loser gets a UNIQUE violation. And of editing a
# mark that was deleted a moment earlier: the UPDATE matches nothing and the
# ORM raises StaleDataError.
#
# None of the three is a real conflict. All three are resolved by starting over
# with a fresh snapshot, which is what the retry middleware in `main` does.
# This is the predicate it asks.
# --------------------------------------------------------------------------

_TRANSIENT_TEXT = (
    "database is locked",
    "database table is locked",
    "unique constraint failed",
)


def is_transient(exc: BaseException) -> bool:
    """True when `exc` is a lost race that a fresh attempt would likely win."""
    from sqlalchemy.exc import IntegrityError, OperationalError
    from sqlalchemy.orm.exc import StaleDataError

    if isinstance(exc, StaleDataError):
        return True
    if isinstance(exc, (OperationalError, IntegrityError)):
        text = str(getattr(exc, "orig", exc)).lower()
        return any(t in text for t in _TRANSIENT_TEXT)
    return False


def transient_kind(exc: BaseException) -> str:
    """Which of the three it was — used to answer with an honest status."""
    from sqlalchemy.exc import IntegrityError
    from sqlalchemy.orm.exc import StaleDataError

    if isinstance(exc, StaleDataError):
        return "stale"
    if isinstance(exc, IntegrityError):
        return "conflict"
    return "locked"


def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def new_id(prefix: str) -> str:
    """Short, readable, stable identifiers: `pap_9f3c1a2b7e04`."""
    return f"{prefix}_{uuid.uuid4().hex[:12]}"
