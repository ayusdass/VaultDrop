"""Notification guards: no internal targets, no secrets in messages, bounded volume."""

import json
import socket

import pytest

from backend import notifications
from backend.config import Settings


@pytest.mark.parametrize("url,ok", [
    ("https://hooks.example.com/vaultdrop?x=1", True),
    ("https://8.8.8.8/hook", True),
    ("http://hooks.example.com/", False),
    ("https://user:pw@hooks.example.com/", False),
    ("https://hooks.example.com:8443/", False),
    ("https://127.0.0.1/", False),
    ("https://169.254.169.254/latest", False),
    ("https://[::1]/", False),
    ("https://10.0.0.5/", False),
    ("https://localhost/", False),
    ("https://db.internal/", False),
    ("https://hooks.example.com:99999/", False),
])
def test_webhook_urls_must_be_public_https(url, ok):
    assert notifications.valid_webhook(url) is ok


def test_dns_must_resolve_only_to_public_addresses(monkeypatch):
    def resolve(addresses):
        monkeypatch.setattr(socket, "getaddrinfo", lambda *_a, **_k: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", (item, 443)) for item in addresses
        ])

    resolve(["93.184.216.34"])
    assert notifications.public_address("hooks.example.com") == "93.184.216.34"
    for internal in (["127.0.0.1"], ["93.184.216.34", "10.1.2.3"], ["169.254.169.254"], []):
        resolve(internal)
        with pytest.raises(ValueError):
            notifications.public_address("rebind.example.com")


def test_each_target_is_rate_limited(monkeypatch):
    monkeypatch.setattr(notifications, "_sent", notifications.defaultdict(notifications.deque))
    results = [notifications.allow("Owner@Example.com") for _ in range(notifications.PER_TARGET_PER_HOUR + 1)]
    assert results[-2] is True and results[-1] is False
    assert notifications.allow("owner@example.COM") is False
    assert notifications.allow("other@example.com") is True


def test_messages_carry_no_file_id_link_or_key(monkeypatch):
    monkeypatch.setattr(notifications, "_sent", notifications.defaultdict(notifications.deque))
    file_id = "ab12cd34" + "e" * 24
    sent = []
    monkeypatch.setattr(notifications, "post", lambda url, body, headers: sent.append((url, body, headers)) or 202)
    monkeypatch.setattr(notifications.EXECUTOR, "submit", lambda fn, *args: fn(*args))
    settings = Settings(database_url=None, storage_backend="local", local_storage_dir=None, max_file_bytes=1,
                        brevo_api_key="key", notify_email_from="noreply@example.com")
    notifications.notify(settings, ("owner@example.com", "https://hooks.example.com/x"),
                         file_id, "downloaded", "DE", 1, 1)
    (hook_url, hook_body, _), (mail_url, mail_body, mail_headers) = sent
    assert hook_url == "https://hooks.example.com/x"
    assert mail_url == "https://api.brevo.com/v3/smtp/email" and mail_headers["api-key"] == "key"
    event = json.loads(hook_body)
    assert event["share_ref"] == "ab12cd34" and event["country"] == "DE" and event["action"] == "downloaded"
    for body in (hook_body, mail_body):
        assert file_id not in body.decode() and "/f/" not in body.decode()
    assert "from DE" in json.loads(mail_body)["textContent"]


def test_nothing_is_sent_without_opt_in(monkeypatch):
    monkeypatch.setattr(notifications.EXECUTOR, "submit", lambda *_: pytest.fail("Should not send."))
    notifications.notify(None, None, "0" * 32, "downloaded", None, 1, 1)
    notifications.notify(None, (None, None), "0" * 32, "downloaded", None, 1, 1)


def test_email_needs_both_brevo_settings(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/x")
    monkeypatch.setenv("BREVO_API_KEY", "key")
    monkeypatch.delenv("NOTIFY_EMAIL_FROM", raising=False)
    with pytest.raises(RuntimeError, match="BREVO_API_KEY"):
        Settings.from_env()
