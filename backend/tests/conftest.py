"""Test fixtures.

The one rule here is that a test run must never be able to see the real
workbench. `RESEARCH_WORKBENCH_HOME` is redirected to a throwaway directory
*before* anything imports the backend, because the engine is built once and
cached on first use — set it late and the suite would open the database the
user is actually working in.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

import pytest

_TMP_HOME = Path(tempfile.mkdtemp(prefix="workbench-tests-"))
os.environ["RESEARCH_WORKBENCH_HOME"] = str(_TMP_HOME)
os.environ["WORKBENCH_NO_AUTO_LOOKUP"] = "1"  # no OpenAlex calls from paper adds

from backend import settings  # noqa: E402
from backend.db import SessionLocal  # noqa: E402
from backend.models import Paper  # noqa: E402

# Belt and braces: if the redirect ever stops working, fail loudly rather than
# quietly writing test rows into someone's library.
assert str(settings.db_path()).startswith(str(_TMP_HOME)), "tests would hit the real database"


@pytest.fixture(scope="session")
def client():
    from fastapi.testclient import TestClient

    from backend.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture()
def db():
    s = SessionLocal()
    try:
        yield s
    finally:
        s.close()


@pytest.fixture()
def paper(client, db) -> str:
    """A paper to hang marks off. Created straight through the ORM — the add
    endpoints go and fetch metadata off the network, which a test must not."""
    p = Paper(title="A Test Paper", authors=["Tester, T."], year=2026)
    db.add(p)
    db.commit()
    return p.id
