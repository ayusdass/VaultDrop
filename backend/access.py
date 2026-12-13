"""Store only coarse access details. The source IP and raw agent stay in memory."""

import re
import secrets
from ipaddress import ip_address

from fastapi import Request
from maxminddb import InvalidDatabaseError
from sqlalchemy import func
from sqlalchemy.orm import Session

from .models import AccessEvent
from .security import client_address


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
