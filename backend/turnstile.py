"""Validate the upload CAPTCHA without sending file data or the client IP."""

import json
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request as ProviderRequest, build_opener

from fastapi import HTTPException, Request

from .config import TURNSTILE_TEST_SECRETS

SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def verify_turnstile(request: Request, token: str | None) -> None:
    settings = request.app.state.settings
    if not settings.turnstile_secret:
        return
    if not token:
        raise HTTPException(403, "Complete the upload verification.")
    provider_request = ProviderRequest(
        SITEVERIFY,
        data=urlencode({"secret": settings.turnstile_secret, "response": token}).encode("ascii"),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        with build_opener(NoRedirect()).open(provider_request, timeout=8) as response:
            result = json.loads(response.read(8192))
    except (URLError, OSError, ValueError):
        raise HTTPException(503, "Upload verification is temporarily unavailable.") from None

    if not isinstance(result, dict) or result.get("success") is not True:
        raise HTTPException(403, "Upload verification failed. Complete a new challenge.")
    # Cloudflare's public test secrets return a fixed hostname and omit action.
    if not settings.production and settings.turnstile_secret in TURNSTILE_TEST_SECRETS:
        return
    if result.get("action") != "upload" or result.get("hostname") != urlsplit(settings.app_origin).hostname:
        raise HTTPException(403, "Upload verification failed. Complete a new challenge.")
