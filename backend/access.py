"""Store only coarse access details. The source IP and raw agent stay in memory."""

import logging
import re
import secrets
from ipaddress import ip_address

from fastapi import Request
from maxminddb import InvalidDatabaseError
from sqlalchemy import func
from sqlalchemy.orm import Session

from .models import AccessEvent
from .security import client_address

log = logging.getLogger(__name__)
_diagnosed = False


def country_code(reader, host: str | None) -> str | None:
    if reader is None or host is None:
        return None
    try:
        address = ip_address(host)
        if not address.is_global:
            return None
        record = reader.get(str(address))
        country = record.get("country") if isinstance(record, dict) else None
        code = country.get("iso_code") if isinstance(country, dict) else None
    except (InvalidDatabaseError, TypeError, ValueError):
        return None
    return code if isinstance(code, str) and re.fullmatch(r"[A-Z]{2}", code) else None


def client_type(user_agent: str) -> tuple[str, str]:
    ua = user_agent[:512].lower()
    browser = "Unknown"
    for name, markers in (
        ("Edge", ("edg/", "edga/", "edgios/")),
        ("Opera", ("opr/", "opera/")),
        ("Samsung Internet", ("samsungbrowser/",)),
        ("Firefox", ("firefox/", "fxios/")),
        ("Chrome", ("chrome/", "chromium/", "crios/")),
        ("Safari", ("safari/",)),
    ):
        if any(marker in ua for marker in markers):
            browser = name
            break

    if any(marker in ua for marker in ("bot", "crawler", "spider", "preview")):
        device = "Bot"
    elif "ipad" in ua or "tablet" in ua or ("android" in ua and "mobile" not in ua):
        device = "Tablet"
    elif any(marker in ua for marker in ("mobile", "iphone", "android")):
        device = "Mobile"
    elif any(marker in ua for marker in ("windows", "macintosh", "x11", "linux")):
        device = "Desktop"
    else:
        device = "Unknown"
    return browser, device


def record_access(db: Session, request: Request, file_id: str, action: str) -> str | None:
    browser, device = client_type(request.headers.get("user-agent", ""))
    address = client_address(request)
    host = str(address) if address is not None else None
    country = country_code(request.app.state.country_reader, host)
    if country is None and request.app.state.country_reader is not None:
        log_unknown_country(request)
    db.add(AccessEvent(
        id=secrets.token_hex(16),
        file_id=file_id,
        action=action,
        occurred_at=func.clock_timestamp(),
        country=country,
        browser=browser,
        device=device,
    ))
    return country


def hop_kind(value: str, proxies) -> str:
    try:
        address = ip_address(value.strip())
    except ValueError:
        return "invalid"
    kind = "global" if address.is_global else f"private {address}"
    return f"{kind}, trusted" if any(address in proxy for proxy in proxies) else kind


def log_unknown_country(request: Request) -> None:
    """Once per process, describe the proxy chain without logging any public (visitor) address."""
    global _diagnosed
    if _diagnosed:
        return
    _diagnosed = True
    proxies = request.app.state.settings.trusted_proxies
    peer = request.client.host if request.client else ""
    hops = [hop_kind(value, proxies) for value in request.headers.get("x-forwarded-for", "").split(",")[:8] if value.strip()]
    log.warning(
        "Country lookup found no country. Peer: %s. X-Forwarded-For hops, left to right: %s. "
        "CF-Connecting-IP present: %s. Check TRUSTED_PROXY_CIDRS.",
        hop_kind(peer, proxies), hops or "none", "cf-connecting-ip" in request.headers,
    )
