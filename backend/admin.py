"""Let the operator review abuse reports and revoke reported shares."""

import secrets

from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy import func, select, update

from .auth import FILE_ID_PATTERN, bearer_hash
from .controls import available_now
from .models import AbuseReport, SharedFile

router = APIRouter(prefix="/api/admin")
REPORT_PAGE_SIZE = 200


def require_admin(request: Request) -> None:
    expected = request.app.state.settings.admin_token_hash
    candidate = bearer_hash(request)
    # Without ADMIN_TOKEN_SHA256 the admin API does not exist.
    if not expected or candidate is None or not secrets.compare_digest(expected, candidate):
        raise HTTPException(404, "Not found.")


@router.get("/reports")
def list_reports(request: Request):
    require_admin(request)
    latest = func.max(AbuseReport.created_at)
    with request.app.state.sessions() as db:
        rows = db.execute(
            select(
                AbuseReport.file_id, func.count().label("reports"), latest.label("last_reported"),
                func.array_agg(AbuseReport.reason.distinct()).label("reasons"),
                SharedFile.revoked_at, available_now().label("available"), SharedFile.id.label("stored"),
            )
            .outerjoin(SharedFile, SharedFile.id == AbuseReport.file_id)
            .group_by(AbuseReport.file_id, SharedFile.id)
            .order_by(latest.desc())
            .limit(REPORT_PAGE_SIZE)
        ).all()
    return {"shares": [
        {
            "file_id": row.file_id,
            "reports": row.reports,
            "reasons": sorted(row.reasons),
            "last_reported": row.last_reported,
            "state": "removed" if row.stored is None else "revoked" if row.revoked_at is not None
            else "available" if row.available else "unavailable",
        }
        for row in rows
    ]}


@router.post("/shares/{file_id}/revoke", status_code=204)
def revoke_share(request: Request, file_id: str):
    require_admin(request)
    if FILE_ID_PATTERN.fullmatch(file_id) is None:
        raise HTTPException(404, "Not found.")
    with request.app.state.sessions.begin() as db:
        db.execute(
            update(SharedFile)
            .where(SharedFile.id == file_id, SharedFile.revoked_at.is_(None))
            .values(revoked_at=func.clock_timestamp())
        )
    return Response(status_code=204)
