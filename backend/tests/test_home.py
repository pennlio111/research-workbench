"""The home page's one request answers every section, on an empty library too."""


def test_home_shape(client):
    r = client.get("/api/home", params={"tz": -300})
    assert r.status_code == 200
    d = r.json()
    assert set(d) == {"week", "resume", "projects", "added", "questions", "writing", "library", "system",
                      "queue", "queue_total", "tutorial"}
    assert len(d["week"]["days"]) == 14 and "read_ms" in d["week"]
    assert {"papers", "unfiled", "no_pdf", "unread_ai"} <= set(d["library"])
    assert {"spend_week", "held", "sweep", "peak"} <= set(d["system"])

