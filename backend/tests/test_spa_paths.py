"""The page fallback serves the built app and nothing past it."""

from __future__ import annotations


def test_dotdot_does_not_leave_the_build(client):
    r = client.get("/..%2F..%2Fbackend%2Fsettings.py")
    assert "text/x-python" not in r.headers.get("content-type", "")
    assert b"Filesystem layout" not in r.content
