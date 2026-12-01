"""The passcode gate.

What these check is the handful of places a lock like this usually turns out
to be decorative: that it is actually in front of the data, that a proxied
request cannot claim to be local, that changing the passcode signs the old
cookies out, and that guessing gets slower.
"""

from __future__ import annotations

import json

import pytest

from backend.services import auth


@pytest.fixture()
def locked():
    """Put a passcode on for the duration of one test, and take it off after."""
    auth.set_passcode("open-sesame")
    try:
        yield "open-sesame"
    finally:
        auth.set_passcode("")


def test_unlocked_by_default(client):
    assert client.get("/api/auth/status").json()["locked"] is False
    assert client.get("/api/health").status_code == 200


def test_locked_api_is_refused(client, locked):
    client.cookies.clear()
    r = client.get("/api/health")
    assert r.status_code == 401
    assert r.json()["locked"] is True


def test_shell_is_still_served_when_locked(client, locked):
    """A 401 with no way to type anything into it is a locked-out user."""
    client.cookies.clear()
    assert client.get("/").status_code == 200


def test_docs_are_not_a_way_round_it(client, locked):
    client.cookies.clear()
    assert client.get("/openapi.json").status_code == 401


def test_login_opens_the_door(client, locked):
    client.cookies.clear()
    assert client.post("/api/auth/login", json={"passcode": "nope"}).status_code == 401
    assert client.post("/api/auth/login", json={"passcode": locked}).status_code == 200
    assert client.get("/api/health").status_code == 200
    client.cookies.clear()


def test_changing_the_passcode_signs_other_devices_out(client, locked):
    client.cookies.clear()
    client.post("/api/auth/login", json={"passcode": locked})
    stale = dict(client.cookies)

    client.put("/api/auth/passcode", json={"passcode": "second-one", "current": locked})

    client.cookies.clear()
    client.cookies.update(stale)
    assert client.get("/api/health").status_code == 401
    client.cookies.clear()


def test_a_proxied_request_is_not_local():
    """`tailscale serve` arrives on loopback. It must not inherit loopback's trust."""
    direct = {"client": ("127.0.0.1", 51000), "headers": []}
    proxied = {"client": ("127.0.0.1", 51000), "headers": [(b"x-forwarded-for", b"100.64.0.4")]}
    assert auth.is_local(direct) is True
    assert auth.is_local(proxied) is False


def test_guessing_gets_slower():
    addr = "203.0.113.9"
    auth.note_success(addr)
    assert auth.throttle_delay(addr) == 0.0
    delays = [auth.note_failure(addr) for _ in range(8)]
    assert delays[-1] >= 4.0, delays
    assert auth.throttle_delay(addr) > 0
    auth.note_success(addr)
    assert auth.throttle_delay(addr) == 0.0


def test_token_survives_nothing_it_should_not():
    auth.set_passcode("a-passcode")
    try:
        token = auth.mint_token()
        assert auth.valid_token(token)
        assert not auth.valid_token(token[:-1] + ("0" if token[-1] != "0" else "1"))
        assert not auth.valid_token("not-a-token")
        assert not auth.valid_token(None)
        assert not auth.valid_token(f"{2 ** 31}.deadbeef")
    finally:
        auth.set_passcode("")


def test_the_door_key_never_reaches_the_browser(client, locked):
    """`/config` hands the whole configuration to the UI. The signing secret is
    not a credential to be masked — it *is* the lock, and it must not be in
    there under any name."""
    from backend import settings

    client.cookies.clear()
    client.post("/api/auth/login", json={"passcode": locked})
    body = client.get("/api/config").json()

    assert body["server"] == {"locked": True}
    blob = json.dumps(body)
    stored = settings.load_config()["server"]
    assert stored["secret"] and stored["secret"] not in blob
    assert stored["passcode_hash"] and stored["passcode_hash"] not in blob
    assert "passcode" not in blob.lower().replace('"locked"', "")
    client.cookies.clear()
