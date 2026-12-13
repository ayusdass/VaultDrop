"""Remove unavailable ciphertext and retire private owner logs."""

import logging
from datetime import timedelta
from time import time

from anyio import sleep
from sqlalchemy import delete, exists, func, or_, select, update
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from .envelope import part_key
from .models import AbuseReport, BundleClaim, DownloadLease, RateWindow, ShareManagement, SharedFile, UploadQuota, UploadSession
from .security import utc_day
from .storage.base import StorageError

log = logging.getLogger(__name__)
AUDIT_RETENTION = timedelta(days=7)
CLEANUP_BATCH_SIZE = 20
ABANDONED_UPLOAD = timedelta(days=1)


def retired():
    return or_(
        SharedFile.expires_at <= func.clock_timestamp(),
        SharedFile.revoked_at.is_not(None),
        SharedFile.downloads_used >= SharedFile.download_limit,
    )


def active_lease():
    return or_(
        exists().where(DownloadLease.file_id == SharedFile.id, DownloadLease.expires_at > func.clock_timestamp()),
        SharedFile.revoked_at.is_(None) & (SharedFile.expires_at > func.clock_timestamp()) & exists().where(
            BundleClaim.file_id == SharedFile.id, BundleClaim.expires_at > func.clock_timestamp(),
        ),
    )


def cleanup_once(sessions, storage) -> int:
    with sessions() as db:
        candidates = db.scalars(
            select(SharedFile.id)
            .where(retired(), ~active_lease())
            .order_by(SharedFile.created_at)
            .limit(CLEANUP_BATCH_SIZE)
        ).all()

    removed = 0
    for file_id in candidates:
        try:
            with sessions.begin() as db:
                share = db.scalar(
                    select(SharedFile)
                    .where(SharedFile.id == file_id, retired())
                    .with_for_update(skip_locked=True)
                )
                if share is None:
                    continue
                # Recheck after locking the share. A concurrent admission might
                # have inserted a lease after the cleanup candidate scan.
                if db.scalar(select(active_lease()).select_from(SharedFile).where(SharedFile.id == file_id)):
                    continue
                keys = (
                    (file_id,) if share.chunk_count is None
                    else (part_key(file_id, index) for index in range(share.chunk_count + 1))
                )
                for key in keys:
                    storage.delete(key)
                db.execute(delete(UploadSession).where(UploadSession.id == file_id))
                db.execute(
                    update(ShareManagement).where(ShareManagement.file_id == file_id)
                    .values(purged_at=func.clock_timestamp())
                )
                db.delete(share)
            removed += 1
        except (SQLAlchemyError, StorageError):
            # Keep the retired row so a later pass can retry idempotent deletions.
            log.warning("VaultDrop could not clean up a retired share.")

    cleanup_abandoned_uploads(sessions, storage)

    with sessions.begin() as db:
        db.execute(delete(ShareManagement).where(
            ShareManagement.purged_at <= func.clock_timestamp() - AUDIT_RETENTION
        ))
        db.execute(delete(BundleClaim).where(BundleClaim.expires_at <= func.clock_timestamp()))
        db.execute(delete(RateWindow).where(RateWindow.window < int(time() // 60) - 2))
        db.execute(delete(UploadQuota).where(UploadQuota.day < utc_day() - 1))
        db.execute(delete(AbuseReport).where(
            AbuseReport.created_at <= func.clock_timestamp() - timedelta(days=30)
        ))
    return removed


def cleanup_abandoned_uploads(sessions, storage) -> None:
    stale = (
        UploadSession.completed.is_(False)
        & (UploadSession.last_activity <= func.clock_timestamp() - ABANDONED_UPLOAD)
    )
    with sessions() as db:
        candidates = db.scalars(
            select(UploadSession.id).where(stale).order_by(UploadSession.last_activity).limit(CLEANUP_BATCH_SIZE)
        ).all()
    for upload_id in candidates:
        try:
            with sessions.begin() as db:
                upload = db.scalar(
                    select(UploadSession).where(UploadSession.id == upload_id, stale)
                    .with_for_update(skip_locked=True)
                )
                if upload is None:
                    continue
                # Include the next index in case the worker stored it but did not commit.
                for index in range(upload.received_parts + 1):
                    storage.delete(part_key(upload_id, index))
                db.delete(upload)
        except (SQLAlchemyError, StorageError):
            log.warning("VaultDrop will retry cleanup of an abandoned upload.")


def cleanup_all(sessions, storage, max_passes: int = 50) -> int:
    """Drain the backlog in batches, for the scheduled job that runs while the web app sleeps."""
    removed = 0
    for _ in range(max_passes):
        batch = cleanup_once(sessions, storage)
        removed += batch
        if batch < CLEANUP_BATCH_SIZE:
            break
    return removed


async def cleanup_loop(sessions, storage, interval: int) -> None:
    while True:
        await sleep(interval)
        try:
            await run_in_threadpool(cleanup_once, sessions, storage)
        except SQLAlchemyError:
            log.warning("VaultDrop cleanup will retry after a database error.")
