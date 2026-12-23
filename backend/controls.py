"""Authorize reads, manage links, and lease ciphertext during active transfers."""

import logging
import secrets
from datetime import timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import and_, case, delete, func, or_, select, update
from sqlalchemy.orm import Session

from .access import record_access
from .auth import FILE_ID_PATTERN, bearer_hash, token_hash
from .envelope import BUNDLE_VERSION, ENVELOPE_VERSION, approximate_file_bytes, part_key
from .notifications import notify, target_for
from .models import AccessEvent, BundleClaim, DownloadLease, ShareManagement, SharedFile

manage_router = APIRouter(prefix="/api/manage")
log = logging.getLogger(__name__)
LEASE_DURATION = timedelta(minutes=2)
LEASE_HEARTBEAT_SECONDS = 30
LOG_PAGE_SIZE = 50
MAX_LIFETIME = timedelta(days=30)


def available_now():
    return and_(
        SharedFile.envelope_version.in_((ENVELOPE_VERSION, BUNDLE_VERSION)),
        SharedFile.revoked_at.is_(None),
        or_(SharedFile.expires_at.is_(None), SharedFile.expires_at > func.clock_timestamp()),
        or_(SharedFile.download_limit.is_(None), SharedFile.downloads_used < SharedFile.download_limit),
    )


def first_key(share: SharedFile) -> str:
    return part_key(share.id, 0) if share.chunk_count is not None else share.id


def published_share(request: Request, file_id: str) -> SharedFile | None:
    # Read-only: opening the page (or a chat app's link preview) is not an access.
    if FILE_ID_PATTERN.fullmatch(file_id) is None:
        return None
    with request.app.state.sessions(expire_on_commit=False) as db:
        return db.scalar(select(SharedFile).where(SharedFile.id == file_id, available_now()))


def admit_download(request: Request, file_id: str, *, view_only: bool = False, signed: bool = False):
    if FILE_ID_PATTERN.fullmatch(file_id) is None:
        return None
    state = request.app.state
    transfer_token = secrets.token_urlsafe(32) if signed else None
    lease_id = token_hash(transfer_token)[:16].hex() if transfer_token is not None else secrets.token_hex(16)
    source = None
    alert = None
    try:
        with state.sessions(expire_on_commit=False) as db, db.begin():
            # PostgreSQL rechecks these predicates after waiting for a concurrent
            # update. Only the successful UPDATE can grant a download and a lease.
            share = db.scalars(
                update(SharedFile)
                .where(SharedFile.id == file_id, available_now(), SharedFile.view_only == view_only,
                       SharedFile.envelope_version == ENVELOPE_VERSION)
                .values(downloads_used=case(
                    (SharedFile.download_limit.is_(None), SharedFile.downloads_used),
                    else_=SharedFile.downloads_used + 1,
                ))
                .returning(SharedFile)
            ).one_or_none()
            if share is None:
                return None

            # Opening the first object in this transaction rolls the admission
            # back if ciphertext is already missing. Subsequent failures count.
            if signed:
                state.storage.require_object(first_key(share))
            else:
                source = state.storage.open(first_key(share))
            db.add(DownloadLease(
                id=lease_id, file_id=share.id,
                expires_at=func.clock_timestamp() + LEASE_DURATION,
            ))
            if share.download_limit is not None:
                action = "viewed" if view_only else "downloaded"
                country = record_access(db, request, share.id, action)
                alert = (target_for(db, share.id), share.id, action, country,
                         share.downloads_used, share.download_limit)
    except BaseException:
        if source is not None:
            source.close()
        raise
    if alert:
        # Only after commit: a rolled-back admission must not notify.
        notify(state.settings, *alert)
    return share, source, transfer_token if transfer_token is not None else lease_id


def renew_lease(sessions, file_id: str, lease_id: str) -> None:
    with sessions.begin() as db:
        # Serialize a renewal with cleanup's exclusive share lock. Cleanup must
        # see a renewal that began just before the old lease expired.
        share_id = db.scalar(
            select(SharedFile.id).where(SharedFile.id == file_id)
            .with_for_update(read=True, key_share=True)
        )
        if share_id is None:
            raise RuntimeError("Active download lost its storage lease.")
        renewed = db.scalar(
            update(DownloadLease)
            .where(
                DownloadLease.id == lease_id, DownloadLease.file_id == file_id,
                DownloadLease.expires_at > func.clock_timestamp(),
            )
            .values(expires_at=func.clock_timestamp() + LEASE_DURATION)
            .returning(DownloadLease.id)
        )
        if renewed is None:
            raise RuntimeError("Active download lost its storage lease.")


def release_lease(sessions, lease_id: str) -> None:
    with sessions.begin() as db:
        db.execute(delete(DownloadLease).where(DownloadLease.id == lease_id))


def require_owner(db: Session, request: Request, file_id: str) -> None:
    candidate = bearer_hash(request)
    if candidate is None or FILE_ID_PATTERN.fullmatch(file_id) is None:
        raise HTTPException(404, "Manage link unavailable.")
    owner = db.get(ShareManagement, file_id)
    if owner is None or not secrets.compare_digest(owner.token_hash, candidate):
        raise HTTPException(404, "Manage link unavailable.")


@manage_router.get("/{file_id}")
def manage_details(request: Request, file_id: str, offset: Annotated[int, Query(ge=0)] = 0):
    with request.app.state.sessions() as db:
        require_owner(db, request, file_id)
        result = db.execute(
            select(SharedFile, available_now().label("available")).where(SharedFile.id == file_id)
        ).one_or_none()
        share, available = result if result else (None, False)
        bundle = share is not None and share.envelope_version == BUNDLE_VERSION
        active_claim = bundle and share.revoked_at is None and db.scalar(select(
            select(BundleClaim).where(
                BundleClaim.file_id == file_id, BundleClaim.expires_at > func.clock_timestamp(),
            ).exists()
        ))
        events = db.scalars(
            select(AccessEvent)
            .where(AccessEvent.file_id == file_id)
            .order_by(AccessEvent.occurred_at.desc(), AccessEvent.id.desc())
            .offset(offset)
            .limit(LOG_PAGE_SIZE + 1)
        ).all()
        return {
            "available": available,
            "bundle": bundle,
            "active_claim": active_claim,
            "view_only": share.view_only if share is not None else None,
            "expires_at": share.expires_at if share is not None else None,
            "downloads_used": share.downloads_used if share is not None else None,
            "download_limit": share.download_limit if share is not None else None,
            "size_bytes": approximate_file_bytes(share.size_bytes, share.envelope_version) if share is not None else None,
            "events": [
                {
                    "timestamp": event.occurred_at,
                    "country": event.country,
                    "browser": event.browser,
                    "device": event.device,
                    "action": event.action,
                }
                for event in events[:LOG_PAGE_SIZE]
            ],
            "next_offset": offset + LOG_PAGE_SIZE if len(events) > LOG_PAGE_SIZE else None,
        }


class ShareLimits(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    expiry_hours: Literal[1, 24, 168] | None = None  # Counted from now.
    download_limit: int | None = Field(None, ge=1, le=100)


@manage_router.post("/{file_id}/limits", status_code=204)
def change_limits(request: Request, file_id: str, limits: ShareLimits):
    changes = {}
    if limits.expiry_hours is not None:
        changes["expires_at"] = func.least(
            func.clock_timestamp() + timedelta(hours=limits.expiry_hours), SharedFile.created_at + MAX_LIFETIME,
        )
    if limits.download_limit is not None:
        changes["download_limit"] = limits.download_limit
    if not changes:
        raise HTTPException(400, "Choose a new expiry or limit.")
    with request.app.state.sessions.begin() as db:
        require_owner(db, request, file_id)
        # An ended link stays ended: its files may already be deleted.
        share = db.scalar(select(SharedFile).where(SharedFile.id == file_id, available_now()).with_for_update())
        if share is None:
            raise HTTPException(409, "This share link has already ended.")
        if limits.download_limit is not None and limits.download_limit <= share.downloads_used:
            raise HTTPException(400, "The limit must be higher than the number already used.")
        db.execute(update(SharedFile).where(SharedFile.id == file_id).values(**changes))
    return Response(status_code=204)


@manage_router.post("/{file_id}/revoke", status_code=204)
def revoke(request: Request, file_id: str):
    with request.app.state.sessions.begin() as db:
        require_owner(db, request, file_id)
        db.execute(
            update(SharedFile)
            .where(SharedFile.id == file_id, SharedFile.revoked_at.is_(None))
            .values(revoked_at=func.clock_timestamp())
        )
    return Response(status_code=204)
