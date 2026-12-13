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
from .envelope import (
    BUNDLE_MANIFEST_BYTES, BUNDLE_VERSION, ENVELOPE_VERSION, bundle_part_size, chunk_count,
    envelope_size, member_chunks, member_size, part_key, part_size, read_file_size,
)
from .notifications import valid_email, valid_webhook
from .security import reserve_upload
from .turnstile import verify_turnstile
from .models import ShareManagement, SharedFile, UploadSession

router = APIRouter(prefix="/api/uploads")
OCTET_STREAM = "application/octet-stream"
MAX_VIEW_BYTES = 32 * 1024 * 1024


class CreateUpload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    file_size: int | None = Field(None, ge=0)
    member_sizes: list[int] | None = Field(None, min_length=2, max_length=20)
    expiry_hours: int = 24
    download_limit: int = Field(1, ge=1, le=100)
    view_only: bool = False
    turnstile_token: str | None = Field(None, max_length=2048)
    notify_email: str | None = Field(None, max_length=254)
    notify_webhook: str | None = Field(None, max_length=2048)


class UploadStatus(BaseModel):
    upload_id: str
    received_parts: int
    total_parts: int
    completed: bool


def data_parts(upload: UploadSession) -> int:
    if upload.bundle:
        return sum(member_chunks(item["bytes"]) for item in upload.bundle)
    return chunk_count(upload.file_size)


def session_status(upload: UploadSession) -> UploadStatus:
    return UploadStatus(
        upload_id=upload.id,
        received_parts=upload.received_parts,
        total_parts=1 + data_parts(upload),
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
    layout = None
    if options.member_sizes:
        layout = [{"id": secrets.token_hex(16), "bytes": size} for size in options.member_sizes]
        # V2 keeps only the sum of the encrypted member lengths here. V1
        # retains its original file_size semantics for compatibility.
        size = sum(options.member_sizes)
        required = BUNDLE_MANIFEST_BYTES + size
    else:
        size = options.file_size
        required = envelope_size(size)
    with request.app.state.sessions.begin() as db:
        reserve_upload(db, request, required)
        upload = UploadSession(
            id=upload_id,
            token_hash=token_hash(token),
            manage_token_hash=token_hash(manage_token),
            file_size=size,
            bundle=layout,
            expiry_hours=options.expiry_hours,
            download_limit=options.download_limit,
            view_only=options.view_only,
            notify_email=options.notify_email or None,
            notify_webhook=options.notify_webhook or None,
            received_parts=0,
            completed=False,
        )
        count = data_parts(upload)
        db.add(upload)
    return {
        "upload_id": upload_id,
        "upload_token": token,
        "manage_token": manage_token,
        "total_parts": 1 + count,
        **({"member_ids": [item["id"] for item in layout]} if layout else {}),
    }


@router.post("", status_code=201)
async def start_upload(request: Request):
    if content_type(request) != "application/json":
        raise HTTPException(415, "Send the file size as JSON.")
    body = await read_body(request, 2800)
    try:
        load = CreateUpload.model_validate_json(body)
    except ValidationError:
        raise HTTPException(400, "Send a valid file size.") from None
    if load.expiry_hours not in (1, 24, 168):
        raise HTTPException(400, "Invalid expiry option.")
    if (load.member_sizes is None) == (load.file_size is None) or (load.member_sizes and load.view_only):
        raise HTTPException(400, "Choose one file or a normal multi-file share.")
    try:
        size = sum(map(member_size, load.member_sizes)) if load.member_sizes else load.file_size
    except ValueError:
        raise HTTPException(400, "Invalid encrypted member length.") from None
    if load.notify_email and (not request.app.state.settings.brevo_api_key or not valid_email(load.notify_email)):
        raise HTTPException(400, "Enter a valid notification email address.")
    if load.notify_webhook and not valid_webhook(load.notify_webhook):
        raise HTTPException(400, "Use a public HTTPS webhook URL.")
    if size > request.app.state.settings.max_file_bytes:
        raise HTTPException(413, "File exceeds the upload size limit.")
    if load.view_only and size > MAX_VIEW_BYTES:
        raise HTTPException(413, "File exceeds the view-only size limit.")
    await run_in_threadpool(verify_turnstile, request, load.turnstile_token)
    return await run_in_threadpool(create_session, request, load)


@router.get("/{upload_id}")
def get_status(request: Request, upload_id: str) -> UploadStatus:
    with request.app.state.sessions() as db:
        return session_status(authenticate(db, request, upload_id))


def check_part(upload: UploadSession, index: int) -> None:
    if not 0 <= index <= data_parts(upload):
        raise HTTPException(400, "Invalid part index.")
    if index > upload.received_parts:
        raise HTTPException(409, "Upload the earlier parts first.")


def expected_part(request: Request, upload_id: str, index: int) -> tuple[int | None, int]:
    with request.app.state.sessions() as db:
        upload = authenticate(db, request, upload_id)
        check_part(upload, index)
        if upload.bundle:
            return None, bundle_part_size(upload.bundle, index)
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

    if part_index == 0 and file_size is not None:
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
        count = data_parts(upload)
        if upload.received_parts != count + 1:
            raise HTTPException(409, "Upload the remaining parts first.")
        if not upload.completed:
            controlled = upload.manage_token_hash is not None
            db.add(SharedFile(
                id=upload.id,
                size_bytes=(BUNDLE_MANIFEST_BYTES + upload.file_size if upload.bundle else envelope_size(upload.file_size)),
                envelope_version=BUNDLE_VERSION if upload.bundle else ENVELOPE_VERSION,
                chunk_count=count,
                view_only=upload.view_only,
                expires_at=func.clock_timestamp() + timedelta(hours=upload.expiry_hours) if controlled else None,
                download_limit=upload.download_limit if controlled else None,
            ))
            if controlled:
                db.add(ShareManagement(file_id=upload.id, token_hash=upload.manage_token_hash))
            upload.completed = True
    return {"file_id": upload_id, "share_path": f"/f/{upload_id}"}
