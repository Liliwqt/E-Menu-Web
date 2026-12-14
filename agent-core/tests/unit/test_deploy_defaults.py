"""Zero-config Railway defaults: environment autodetection and production CORS tightening."""

from __future__ import annotations

from touchorders_core.settings import FIREBASE_HOSTING_ORIGINS, Settings, clear_settings_cache


def _clear_env(monkeypatch) -> None:
    for name in ("TOUCHORDERS_ENVIRONMENT", "ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT", "RAILWAY_PROJECT_ID", "TOUCHORDERS_CORS_ORIGINS", "CORS_ORIGINS"):
        monkeypatch.delenv(name, raising=False)
    clear_settings_cache()


def test_environment_defaults_to_development_off_railway(monkeypatch) -> None:
    _clear_env(monkeypatch)
    assert Settings().environment == "development"


def test_environment_autodetected_from_railway_metadata(monkeypatch) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "production")
    assert Settings().environment == "production"


def test_unknown_railway_environment_treated_as_production(monkeypatch) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "pr-preview-42")
    assert Settings().environment == "production"


def test_explicit_environment_wins_over_railway(monkeypatch) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "production")
    monkeypatch.setenv("TOUCHORDERS_ENVIRONMENT", "staging")
    assert Settings().environment == "staging"


def test_deployed_cors_preflight_defaults_to_hosted_portal_only(monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from touchorders_core.api.app import create_app

    _clear_env(monkeypatch)
    allowed = ("https://touch-menu-web.online", *FIREBASE_HOSTING_ORIGINS)
    for env in ("production", "staging"):
        client = TestClient(create_app(Settings(environment=env)))
        for origin in (*allowed, "http://localhost:5173", "https://other.example"):
            response = client.options("/api/orders", headers={
                "Origin": origin, "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type,x-firebase-appcheck",
            })
            assert response.status_code == (200 if origin in allowed else 400)
            assert response.headers.get("access-control-allow-origin") == (origin if origin in allowed else None)


def test_production_mixed_wildcard_cannot_open_all_origins(monkeypatch) -> None:
    _clear_env(monkeypatch)
    settings = Settings(environment="production", cors_allow_origins="https://ops.example.com, *")
    assert settings.cors_origins_list == ["https://ops.example.com"]


def test_explicit_cors_override_is_respected_in_production(monkeypatch) -> None:
    _clear_env(monkeypatch)
    settings = Settings(environment="production", cors_allow_origins="https://ops.example.com")
    assert settings.cors_origins_list == ["https://ops.example.com"]


def test_development_keeps_wildcard_cors(monkeypatch) -> None:
    _clear_env(monkeypatch)
    assert Settings(environment="development").cors_origins_list == ["*"]
