"""One atomic admission per bundle, with no per-member download counters."""

import secrets
from contextlib import closing
from datetime import timedelta

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from .access import record_access
from .auth import FILE_ID_PATTERN, bearer_hash, token_hash
from .controls import available_now
from .envelope import BUNDLE_MANIFEST_BYTES, BUNDLE_VERSION, bundle_part_size, bundle_parts, part_key
from .notifications import notify, target_for
from .models import BundleClaim, SharedFile, UploadSession
from .storage.base import ObjectNotFound

router = APIRouter()
CLAIM_DURATION = timedelta(minutes=15)


def unavailable() -> HTTPException:
    return HTTPException(404, "This link is no longer available")


def deliver(request: Request, file_id: str, index: int, length: int) -> Response:
    storage = request.app.state.storage
    key = part_key(file_id, index)
    try:
        if request.app.state.settings.production:
            if index == 0:
                storage.require_object(key)
            return JSONResponse({"url": storage.presign(key)})
        with closing(storage.open(key)) as source:
            data = source.read(length + 1)
    except ObjectNotFound:
        raise unavailable() from None
    if len(data) != length:
        raise unavailable()
    return Response(data, media_type="application/octet-stream")


@router.post("/api/files/{file_id}/claim")
def claim_bundle(file_id: str, request: Request):
    if not FILE_ID_PATTERN.fullmatch(file_id):
        raise unavailable()
    token = secrets.token_urlsafe(32)
    with request.app.state.sessions.begin() as db:
        # The last available use, claim, and audit event commit together.
        # A missing manifest rolls everything back, including the increment.
        share = db.scalar(
            update(SharedFile)
            .where(SharedFile.id == file_id, SharedFile.envelope_version == BUNDLE_VERSION,
                   SharedFile.view_only.is_(False), available_now())
            .values(downloads_used=SharedFile.downloads_used + 1)
            .returning(SharedFile)
        )
        if share is None:
            raise unavailable()
        response = deliver(request, file_id, 0, BUNDLE_MANIFEST_BYTES)
        now = db.scalar(select(func.clock_timestamp()))
        deadline = min(share.expires_at, now + CLAIM_DURATION)
        if deadline <= now:
            raise unavailable()
        db.add(BundleClaim(token_hash=token_hash(token), file_id=file_id, expires_at=deadline))
        country = record_access(db, request, file_id, "viewed")
        alert = (target_for(db, file_id), file_id, "opened", country, share.downloads_used, share.download_limit)
        response.headers["X-Bundle-Claim"] = token
        response.headers["X-Claim-Seconds"] = str(int((deadline - now).total_seconds()))
    notify(request.app.state.settings, *alert)
    return response


def authorize(db: Session, request: Request, file_id: str) -> None:
    candidate = bearer_hash(request)
    if candidate is None or not FILE_ID_PATTERN.fullmatch(file_id):
        raise unavailable()
    # An exhausted link can still have a valid claim. Never renew its deadline.
    claim = db.scalar(
        select(BundleClaim).join(SharedFile)
        .where(BundleClaim.token_hash == candidate, BundleClaim.file_id == file_id,
               BundleClaim.expires_at > func.clock_timestamp(),
               SharedFile.envelope_version == BUNDLE_VERSION, SharedFile.revoked_at.is_(None),
               SharedFile.expires_at > func.clock_timestamp())
        .with_for_update(of=SharedFile, read=True)
    )
    if claim is None or not secrets.compare_digest(candidate, claim.token_hash):
        raise unavailable()


@router.get("/api/transfers/{file_id}/manifest")
def retry_manifest(file_id: str, request: Request):
    with request.app.state.sessions.begin() as db:
        authorize(db, request, file_id)
        return deliver(request, file_id, 0, BUNDLE_MANIFEST_BYTES)


@router.get("/api/transfers/{file_id}/members/{member_id}/{index}")
def member_part(file_id: str, member_id: str, index: int, request: Request):
    with request.app.state.sessions.begin() as db:
        authorize(db, request, file_id)
        layout = db.scalar(select(UploadSession.bundle).where(UploadSession.id == file_id))
        for item, first, count in bundle_parts(layout or []):
            if item["id"] == member_id and 0 <= index < count:
                part = first + index
                return deliver(request, file_id, part, bundle_part_size(layout, part))
        raise unavailable()
