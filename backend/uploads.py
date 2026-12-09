"""Resumable uploads of independently encrypted file parts."""

import re
import secrets
from datetime import timedelta
from io import BytesIO

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import func
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from .auth import FILE_ID_PATTERN, bearer_hash, token_hash
from .envelope import ENVELOPE_VERSION, chunk_count, envelope_size, part_key, part_size, read_file_size
from .security import reserve_upload
from .turnstile import verify_turnstile
from .models import ShareManagement, SharedFile, UploadSession

router = APIRouter(prefix="/api/uploads")
OCTET_STREAM = "application/octet-stream"
MAX_VIEW_BYTES = 32 * 1024 * 1024


class CreateUpload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    file_size: int
    expiry_hours: int = 24
    download_limit: int = Field(100, ge=1, le=100)
    view_only: bool = False
    turnstile_token: str | None = Field(None, max_length=2048)


class UploadStatus(BaseModel):
    upload_id: str
    received_parts: int
    total_parts: int
    completed: bool


def session_status(upload: UploadSession) -> UploadStatus:
    return UploadStatus(
        upload_id=upload.id,
        received_parts=upload.received_parts,
        total_parts=1 + chunk_count(upload.file_size),
        completed=upload.completed,
    )


def authenticate(db: Session, request: Request, upload_id: str, *, lock: bool = False) -> UploadSession:
    candidate = bearer_hash(request)
    if candidate is None or FILE_ID_PATTERN.fullmatch(upload_id) is None:
        raise HTTPException(404, "Upload session unavailable.")

    upload = db.get(UploadSession, upload_id, with_for_update=lock)
    if upload is None or not secrets.compare_digest(upload.token_hash, candidate):
        raise HTTPException(404, "Upload session unavailable.")
    return upload


def content_type(request: Request) -> str:
    return request.headers.get("content-type", "").split(";", 1)[0].strip().lower()


async def read_body(request: Request, limit: int) -> bytearray:
    declared = request.headers.get("content-length")
    if declared is not None:
        if not re.fullmatch(r"[0-9]{1,19}", declared):
            raise HTTPException(400, "Invalid Content-Length.")
        if int(declared) > limit:
            raise HTTPException(413, "Upload body exceeds its allowed size.")
    body = bytearray()
    try:
        async for block in request.stream():
            if len(body) + len(block) > limit:
                raise HTTPException(413, "Upload body exceeds its allowed size.")
            body.extend(block)
    except ClientDisconnect:
        raise HTTPException(400, "Upload interrupted.") from None
    if declared is not None and int(declared) != len(body):
        raise HTTPException(400, "Upload body is incomplete.")
    return body


def create_session(request: Request, options: CreateUpload) -> dict:
    upload_id = secrets.token_hex(16)
    token = secrets.token_urlsafe(32)
    manage_token = secrets.token_urlsafe(32)
    with request.app.state.sessions.begin() as db:
        reserve_upload(db, request, options.file_size)
        db.add(UploadSession(
            id=upload_id,
            token_hash=token_hash(token),
            manage_token_hash=token_hash(manage_token),
            file_size=options.file_size,
            expiry_hours=options.expiry_hours,
            download_limit=options.download_limit,
            view_only=options.view_only,
            received_parts=0,
            completed=False,
        ))
    return {
        "upload_id": upload_id,
        "upload_token": token,
        "manage_token": manage_token,
        "total_parts": 1 + chunk_count(options.file_size),
    }


@router.post("", status_code=201)
async def start_upload(request: Request):
    if content_type(request) != "application/json":
        raise HTTPException(415, "Send the file size as JSON.")
    body = await read_body(request, 2350)
    try:
        load = CreateUpload.model_validate_json(body)
    except ValidationError:
        raise HTTPException(400, "Send a valid file size.") from None
    if load.expiry_hours not in (1, 24, 168):
        raise HTTPException(400, "Invalid expiry option.")
    if load.file_size < 0:
        raise HTTPException(400, "Invalid file size.")
    if load.file_size > request.app.state.settings.max_file_bytes:
        raise HTTPException(413, "File exceeds the upload size limit.")
    if load.view_only and load.file_size > MAX_VIEW_BYTES:
        raise HTTPException(413, "File exceeds the view-only size limit.")
    await run_in_threadpool(verify_turnstile, request, load.turnstile_token)
    return await run_in_threadpool(create_session, request, load)


@router.get("/{upload_id}")
def get_status(request: Request, upload_id: str) -> UploadStatus:
    with request.app.state.sessions() as db:
        return session_status(authenticate(db, request, upload_id))


def check_part(upload: UploadSession, index: int) -> None:
    if not 0 <= index <= chunk_count(upload.file_size):
        raise HTTPException(400, "Invalid part index.")
    if index > upload.received_parts:
        raise HTTPException(409, "Upload the earlier parts first.")


def expected_part(request: Request, upload_id: str, index: int) -> tuple[int, int]:
    with request.app.state.sessions() as db:
        upload = authenticate(db, request, upload_id)
        check_part(upload, index)
        return upload.file_size, part_size(upload.file_size, index)


def store_part(request: Request, upload_id: str, index: int, body: bytearray) -> None:
    with request.app.state.sessions.begin() as db:
        upload = authenticate(db, request, upload_id, lock=True)
        check_part(upload, index)
        if index < upload.received_parts:
            # A retry after a lost response must leave the acknowledged ciphertext intact.
            return

        # Hold the row lock until the object is durable and the cursor advances.
        # A failed or ambiguous database commit leaves an unacknowledged part safe to retry.
        with BytesIO(body) as source:
            request.app.state.storage.put(part_key(upload_id, index), source)
        upload.received_parts += 1
        upload.last_activity = func.clock_timestamp()


@router.put("/{upload_id}/parts/{part_index}", status_code=204)
async def put_part(request: Request, upload_id: str, part_index: int):
    if content_type(request) != OCTET_STREAM:
        raise HTTPException(415, "Send the encrypted part as application/octet-stream.")
    file_size, length = await run_in_threadpool(expected_part, request, upload_id, part_index)
    body = await read_body(request, length)
    if len(body) != length:
        raise HTTPException(400, "Encrypted part is incomplete.")

    if part_index == 0:
        try:
            if read_file_size(body) != file_size:
                raise ValueError
        except ValueError:
            raise HTTPException(400, "Encrypted header does not match the upload session.") from None

    await run_in_threadpool(store_part, request, upload_id, part_index, body)
    return Response(status_code=204)


@router.post("/{upload_id}/complete")
def complete_upload(request: Request, upload_id: str):
    with request.app.state.sessions.begin() as db:
        upload = authenticate(db, request, upload_id, lock=True)
        count = chunk_count(upload.file_size)
        if upload.received_parts != count + 1:
            raise HTTPException(409, "Upload the remaining parts first.")
        if not upload.completed:
            controlled = upload.manage_token_hash is not None
            db.add(SharedFile(
                id=upload.id,
                size_bytes=envelope_size(upload.file_size),
                envelope_version=ENVELOPE_VERSION,
                chunk_count=count,
                view_only=upload.view_only,
                expires_at=func.clock_timestamp() + timedelta(hours=upload.expiry_hours) if controlled else None,
                download_limit=upload.download_limit if controlled else None,
            ))
            if controlled:
                db.add(ShareManagement(file_id=upload.id, token_hash=upload.manage_token_hash))
            upload.completed = True
    return {"file_id": upload_id, "share_path": f"/f/{upload_id}"}
