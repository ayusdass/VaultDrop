"""Hash bearer credentials before they enter the database."""

import hashlib
import re

from fastapi import Request

FILE_ID_PATTERN = re.compile(r"[0-9a-f]{32}")
BEARER_PATTERN = re.compile(r"Bearer ([A-Za-z0-9_-]{43})")


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode("ascii")).digest()


def bearer_hash(request: Request) -> bytes | None:
    match = BEARER_PATTERN.fullmatch(request.headers.get("authorization", ""))
    return token_hash(match[1]) if match else None
