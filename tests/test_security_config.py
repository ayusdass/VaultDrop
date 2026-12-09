"""Configuration safeguards independent of cloud credentials."""

import pytest

from backend.config import Settings, load_database_url


def test_production_database_must_verify_cert_and_host(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("DATABASE_URL", "postgresql://runtime@db.example.test/db?sslmode=require")
    monkeypatch.delenv("DATABASE_MIGRATION_URL", raising=False)
    with pytest.raises(RuntimeError, match="verify-full"):
        load_database_url()
    monkeypatch.setenv("DATABASE_URL", "postgresql://runtime@db.example.test/db?sslmode=verify-full&sslrootcert=system")
    assert load_database_url().query["sslmode"] == "verify-full"
    with pytest.raises(RuntimeError, match="separate DATABASE_MIGRATION_URL"):
        load_database_url("DATABASE_MIGRATION_URL")
    monkeypatch.setenv("DATABASE_MIGRATION_URL", "postgresql://migrator@db.example.test/db?sslmode=verify-full&sslrootcert=system")
    assert load_database_url("DATABASE_MIGRATION_URL").username == "migrator"


def test_production_refuses_turnstile_test_credentials(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("APP_ORIGIN", "https://vault.example.test")
    monkeypatch.setenv("STORAGE_BACKEND", "r2")
    monkeypatch.setenv("SECURITY_HMAC_KEY", "aa" * 32)
    monkeypatch.setenv("TURNSTILE_SITE_KEY", "1x00000000000000000000BB")
    monkeypatch.setenv("TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA")
    with pytest.raises(RuntimeError, match="test credentials"):
        Settings.from_env()
