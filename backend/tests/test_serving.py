"""The model status panel: free listing routes only, Ollama read when present."""

from backend.services import serving


def test_status_reads_ollama_and_flags_a_missing_model(client, monkeypatch):
    from backend import settings

    cfg = settings.load_config()
    cfg["chat_provider"] = "deepseek"
    cfg["task_providers"] = {"summarize": "local"}
    cfg["providers"] = {
        "deepseek": {"api_key": "test-key", "model": "deepseek-flash", "base_url": "https://api.deepseek.com/v1"},
        "local": {"base_url": "http://box.test:11434/v1", "model": "tiny-vl:4b", "local": True},
    }
    monkeypatch.setattr(settings, "load_config", lambda: cfg)

    answers = {
        "https://api.deepseek.com/v1/models": {"data": [{"id": "deepseek-flash"}]},
        "http://box.test:11434/v1/models": {"data": [{"id": "other:8b"}]},
        "http://box.test:11434/api/version": {"version": "0.9.9"},
        "http://box.test:11434/api/ps": {"models": [{"name": "other:8b", "size_vram": 6_100_000_000,
                                                     "context_length": 8192, "expires_at": ""}]},
        "http://box.test:11434/api/tags": {"models": [{"name": "other:8b", "size": 6_100_000_000,
                                                       "details": {"parameter_size": "8B", "quantization_level": "Q4"}}]},
    }
    monkeypatch.setattr(serving, "_get", lambda url, key="": (answers[url], 12.0) if url in answers else None)

    d = client.get("/api/providers/status").json()
    by = {p["name"]: p for p in d["providers"]}
    assert d["routes"]["summarize"] == "local"
    assert by["deepseek"]["up"] and by["deepseek"]["model_served"]
    local = by["local"]
    assert local["up"] and local["model_served"] is False
    assert local["ollama"]["version"] == "0.9.9"
    assert local["ollama"]["loaded"][0] == {"name": "other:8b", "vram_gb": 6.1, "context": 8192, "until": ""}
    assert "api_key" not in str(d)
