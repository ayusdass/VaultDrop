"""Accept rate-limited reports without collecting contact details or keys."""

import secrets

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, ValidationError
from sqlalchemy.dialects.postgresql import insert
from starlette.concurrency import run_in_threadpool

from .auth import FILE_ID_PATTERN
from .models import AbuseReport, ShareManagement, SharedFile
from .security import client_key, utc_day
from .uploads import content_type, read_body

router = APIRouter(prefix="/api/reports")
REASONS = {"spam", "malware", "harassment", "illegal-content", "other"}


class Report(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    file_id: str
    reason: str


def record_report(request: Request, data: Report) -> None:
    with request.app.state.sessions.begin() as db:
        if db.get(SharedFile, data.file_id) is None and db.get(ShareManagement, data.file_id) is None:
            return
        day = utc_day()
        db.execute(insert(AbuseReport).values(
            id=secrets.token_hex(16), file_id=data.file_id, day=day,
            reporter=client_key(request, "abuse-report", day), reason=data.reason,
        ).on_conflict_do_nothing(index_elements=[AbuseReport.file_id, AbuseReport.reporter, AbuseReport.day]))


@router.post("", status_code=202)
async def report(request: Request):
    if content_type(request) != "application/json":
        raise HTTPException(415, "Send the report as JSON.")
    try:
        data = Report.model_validate_json(await read_body(request, 256))
    except ValidationError:
        raise HTTPException(400, "Invalid abuse report.") from None
    if FILE_ID_PATTERN.fullmatch(data.file_id) is None or data.reason not in REASONS:
        raise HTTPException(400, "Invalid abuse report.")
    await run_in_threadpool(record_report, request, data)
    return Response(status_code=202)
