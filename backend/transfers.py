"""Issue just-in-time, scoped R2 URLs after one atomic admission."""

from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .auth import FILE_ID_PATTERN, bearer_hash
from .controls import LEASE_DURATION
from .envelope import part_key
from .models import DownloadLease, SharedFile

router = APIRouter(prefix="/api/transfers")


def transfer_id(request: Request, file_id: str) -> str:
    candidate = bearer_hash(request)
    if not request.app.state.settings.production or candidate is None or FILE_ID_PATTERN.fullmatch(file_id) is None:
        raise HTTPException(404, "Transfer unavailable.")
    return candidate[:16].hex()


def authorized_share(db: Session, lease_id: str, file_id: str) -> tuple[DownloadLease, SharedFile]:
    result = db.execute(
        select(DownloadLease, SharedFile)
        .join(SharedFile, SharedFile.id == DownloadLease.file_id)
        .where(DownloadLease.id == lease_id, SharedFile.id == file_id,
               DownloadLease.expires_at > func.clock_timestamp(), SharedFile.revoked_at.is_(None))
        .with_for_update(of=SharedFile, read=True)
    ).one_or_none()
    if result is None:
        raise HTTPException(404, "Transfer unavailable.")
    lease, share = result
    return lease, share


@router.get("/{file_id}/parts/{index}")
def part_url(file_id: str, index: int, request: Request):
    lease_id = transfer_id(request, file_id)
    with request.app.state.sessions.begin() as db:
        lease, share = authorized_share(db, lease_id, file_id)
        if not 0 <= index <= (share.chunk_count or 0):
            raise HTTPException(404, "Transfer unavailable.")
        lease.expires_at = func.clock_timestamp() + LEASE_DURATION
        key = part_key(file_id, index) if share.chunk_count is not None else file_id
        return {"url": request.app.state.storage.presign(key)}


@router.put("/{file_id}", status_code=204)
def keep_transfer(file_id: str, request: Request):
    lease_id = transfer_id(request, file_id)
    with request.app.state.sessions.begin() as db:
        lease, _ = authorized_share(db, lease_id, file_id)
        lease.expires_at = func.clock_timestamp() + LEASE_DURATION
    return Response(status_code=204)


@router.delete("/{file_id}", status_code=204)
def finish_transfer(file_id: str, request: Request):
    lease_id = transfer_id(request, file_id)
    with request.app.state.sessions.begin() as db:
        db.execute(delete(DownloadLease).where(DownloadLease.id == lease_id, DownloadLease.file_id == file_id))
    return Response(status_code=204)
