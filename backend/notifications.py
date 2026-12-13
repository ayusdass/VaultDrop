"""Tell a sender that their share was used. Never send file data, names, keys, or links."""

import http.client
import json
import logging
import re
import socket
import ssl
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from ipaddress import ip_address
from threading import Lock
from time import monotonic
from urllib.parse import urlsplit

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import UploadSession

log = logging.getLogger(__name__)
BREVO_HOST = "api.brevo.com"
TIMEOUT_SECONDS = 5
PER_TARGET_PER_HOUR = 20
EMAIL_PATTERN = re.compile(r"[^@\s]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+")
# Sends run off the request path; two workers cap outbound work per process.
EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="notify")

_sent: dict[str, deque] = defaultdict(deque)
_lock = Lock()


def valid_email(value: str) -> bool:
    return len(value) <= 254 and EMAIL_PATTERN.fullmatch(value) is not None


def valid_webhook(value: str) -> bool:
    """Static checks at upload time. DNS is checked again at send time."""
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        return False
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.password is not None or port not in (None, 443) or parts.fragment):
        return False
    try:
        return ip_address(parts.hostname).is_global
    except ValueError:
        return "." in parts.hostname and not parts.hostname.endswith((".local", ".internal", ".localhost"))


def allow(target: str) -> bool:
    # shortcut: per-process window, fine for one Render instance; move to rate_windows if scaled out.
    now = monotonic()
    with _lock:
        sent = _sent[target.casefold()]
        while sent and sent[0] <= now - 3600:
            sent.popleft()
        if len(sent) >= PER_TARGET_PER_HOUR:
            return False
        sent.append(now)
        return True


def public_address(host: str) -> str:
    """Resolve once and connect to that address, so DNS cannot switch to an internal one."""
    addresses = {info[4][0] for info in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)}
    if not addresses or not all(ip_address(item.split("%")[0]).is_global for item in addresses):
        raise ValueError("Webhook host does not resolve to only public addresses.")
    return sorted(addresses)[0]


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host: str, address: str):
        super().__init__(host, 443, timeout=TIMEOUT_SECONDS, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        sock = socket.create_connection((self.address, 443), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def post(url: str, body: bytes, headers: dict, address: str | None = None) -> int:
    parts = urlsplit(url)
    connection = PinnedHTTPSConnection(parts.hostname, address or public_address(parts.hostname))
    try:
        # http.client never follows redirects, so a 3xx is just a failed delivery.
        connection.request("POST", (parts.path or "/") + (f"?{parts.query}" if parts.query else ""),
                           body=body, headers={"Content-Type": "application/json", **headers})
        response = connection.getresponse()
        response.read(4096)
        return response.status
    finally:
        connection.close()


def describe(event: dict) -> str:
    where = f" from {event['country']}" if event["country"] else ""
    uses = (f" {event['uses_spent']} of {event['uses_allowed']} uses are now spent."
            if event["uses_allowed"] else "")
    return (f"Your VaultDrop share {event['share_ref']}… was {event['action']}{where} at "
            f"{event['occurred_at']} UTC.{uses} Open your private manage link to see the activity "
            "log or revoke the link. VaultDrop cannot see the file, its name, or its key.")


def deliver(settings, email: str | None, webhook: str | None, event: dict) -> None:
    if webhook and allow(webhook):
        try:
            status = post(webhook, json.dumps({"event": "share.accessed", **event}).encode(),
                          {"User-Agent": "VaultDrop-Notifier"})
            if not 200 <= status < 300:
                log.warning("A download webhook answered with HTTP %s.", status)
        except (OSError, ValueError, http.client.HTTPException):
            log.warning("VaultDrop could not deliver a download webhook.")
    if email and settings.brevo_api_key and allow(email):
        message = {
            "sender": {"email": settings.notify_email_from, "name": "VaultDrop"},
            "to": [{"email": email}],
            "subject": f"Your VaultDrop share was {event['action']}",
            "textContent": describe(event),
        }
        try:
            status = post(f"https://{BREVO_HOST}/v3/smtp/email", json.dumps(message).encode(),
                          {"api-key": settings.brevo_api_key, "Accept": "application/json"})
            if not 200 <= status < 300:
                log.warning("The email provider answered with HTTP %s.", status)
        except (OSError, ValueError, http.client.HTTPException):
            log.warning("VaultDrop could not send a download email.")


def target_for(db: Session, file_id: str):
    return db.execute(
        select(UploadSession.notify_email, UploadSession.notify_webhook).where(UploadSession.id == file_id)
    ).one_or_none()


def notify(settings, target: tuple[str | None, str | None] | None, file_id: str, action: str,
           country: str | None, uses_spent: int, uses_allowed: int | None) -> None:
    if not target or not any(target):
        return
    event = {
        "action": action,
        # A prefix lets the sender match the share without exposing a usable file ID.
        "share_ref": file_id[:8],
        "occurred_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "country": country,
        "uses_spent": uses_spent,
        "uses_allowed": uses_allowed,
    }
    EXECUTOR.submit(deliver, settings, *target, event)
